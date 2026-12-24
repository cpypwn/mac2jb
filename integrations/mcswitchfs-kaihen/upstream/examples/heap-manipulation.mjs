/*
 * Measure how the safe heap manipulations move the fsp-srv allocation counters.
 *
 * The sampler answers "what does the heap do on its own". This probe answers the next
 * question: what does each manipulation the payload can perform do to counter 3, and how
 * much of that change survives closing the handles. The exploit's copy waves are not
 * exercised here.
 *
 * Each trial runs in three phases:
 *   1. consume  - `cycles` sequential open/read/close rounds, to test lasting churn
 *   2. peak     - `hold` storages opened at once with `reads` blocks read each
 *   3. close    - every handle closed, then the counters read again
 *
 * Two numbers come out of each trial, and the second is the one the corpus never showed:
 *   consumed = before - peak   what the manipulation holds while it is in flight
 *   residual = before - after  what it leaves behind once every handle is closed
 *
 * SAFETY: the probe only issues cmd 200 (OpenContentStorage), cmd 0 (IStorage::Read)
 * and CloseHandle. It never writes through IStorage::Write, never invalidates a range,
 * never builds a path, and never fires a trigger, so no cache entry is ever dirty and
 * nothing reaches the NAND. Reads stay inside the size the storage reports.
 *
 * SIDE EFFECT: a trial that asks for more cache blocks than the pool has free grows the
 * pool, and closing the handles does not undo the growth. The baseline went 0xb8000 to
 * 0x12c000 across runs and stayed there for the rest of the game session. A run that must
 * start from a known baseline therefore needs a console reboot first, and any trial list
 * whose total held blocks exceed the starting c3 will move the baseline for the next run.
 *
 * Run it with `npm run example:heap-manipulation -- <console-ip>` after starting the log
 * receiver. It does not need the main exploit, only the loader, and it reboots nothing:
 * the worst case is heap churn that the next payload inherits, which is why the trial
 * list is short and bounded.
 */

import coreRuntime from "../src/core/runtime.mjs";

/* Milliseconds between the two baseline reads that open the run. */
const SAMPLE_INTERVAL_MS = 2000;
/* Quiet reads taken before the first trial. Three is enough to see drift. */
const BASELINE_SAMPLES = 3;
/* Pause after each trial so residual activity decays before the next `before` read. */
const SETTLE_MS = 3000;
/* How many times the whole trial list runs. Two gives one repeat per trial type. */
const ROUNDS = 2;
/* One content-cache block. Counter 3 moves in these units on the tested build. */
const BLOCK_BYTES = 0x4000;
/* Bytes per read. 16 matches the alias readback, which reads one block per slot. */
const READ_BYTES = 16;
/*
 * The pool starts at one block after a fresh boot, which is smaller than any trial, so every
 * trial would clamp and grow it instead of measuring. This phase pushes the pool up first by
 * asking for more blocks than it holds, then waits for the counters to settle. The trials
 * then run against enough headroom for `residual` and `consumed` to mean something.
 */
const GROW_TARGET_BLOCKS = 72;
const GROW_STORAGES = 2;
const GROW_READS_EACH = 30;
const GROW_MAX_ROUNDS = 4;
/* All reads share one buffer, sized for the widest single read the trial list asks for. */
const READ_BUFFER_BYTES = 0x40000;

/*
 * The trial list: one read per storage, a growing size.
 *
 * Measured answer, 2026-12-04: the block cost follows the number of IStorage::Read calls, not
 * the bytes. With the pool lifted to 0x110000, a single read cost 5 to 6 blocks whether it
 * asked for 16 bytes, 0x4000, 0x8000, 0x28000 or 0x40000. Combined with the earlier sweeps,
 * the law is `blocks = 5 + calls`, and a wide read is one call.
 *
 * That closes the wide-read idea. Shifting the pool by 30 blocks needs 25 calls at any size,
 * every call allocates its own 0x2000 packet in the payload arena, and moving the arena is
 * what broke the copy-wave trigger when the exploit tried this conditioning.
 */
const TRIALS = [
    {name: "one16", hold: 1, reads: 1, size: 0, cycles: 0},
    {name: "one0x4000", hold: 1, reads: 0, size: 0x4000, cycles: 0},
    {name: "one0x8000", hold: 1, reads: 0, size: 0x8000, cycles: 0},
    {name: "one0x28000", hold: 1, reads: 0, size: 0x28000, cycles: 0},
    {name: "one0x40000", hold: 1, reads: 0, size: 0x40000, cycles: 0}
];

const {
    allocPage,
    beginAllocationTracking,
    closeHandle,
    endAllocationTracking,
    freeTrackedAllocations,
    ipcStorageGetSize,
    ipcStorageRead,
    log,
    openContentStorageDiagnostic,
    openFspSession,
    readAllocationCounters,
    waitMs
} = coreRuntime;

const STATE_INDEX = 3;

export async function run() {
    const allocations = beginAllocationTracking();

    if (!allocations) {
        await log("Another payload is using allocation tracking.");
        return;
    }

    let session = 0;
    try {
        session = openFspSession();

        if (!session) {
            await log("Could not open an fsp-srv session.");
            return;
        }

        const countersPacket = allocPage(0x2000);
        const readBuffer = allocPage(READ_BUFFER_BYTES);
        const context = {countersPacket, readBuffer, session};

        await log("HEAP-MANIP: one read per storage, growing byte size · settle=" + SETTLE_MS +
            "ms · rounds=" + ROUNDS);
        await log("HEAP-MANIP: consumed = before-peak (held) · residual = before-after (left behind) · drift = before-run baseline");

        const baseline = await sampleBaseline(context);

        if (baseline === null) {
            return;
        }

        if (!await growPool(context)) {
            return;
        }

        const results = [];
        let trialNumber = 0;
        const total = TRIALS.length * ROUNDS;

        for (let round = 1; round <= ROUNDS; round++) {
            for (const trial of TRIALS) {
                trialNumber++;
                const result = await runTrial(context, trial, trialNumber, total, baseline);

                if (result === null) {
                    await log("HEAP-MANIP: counters unreadable at trial " + trialNumber +
                        "; stopping so the summary stays comparable.");
                    break;
                }

                results.push(result);
                await waitMs(SETTLE_MS);
            }
        }

        await logSummaries(results, baseline);
    } catch (error) {
        await log("Heap manipulation probe failed: " + String(error?.message || error));
    } finally {
        if (session) {
            closeHandle(session);
        }

        if (endAllocationTracking(allocations)) {
            freeTrackedAllocations(allocations);
        }
    }
}

/**
 * Raise the pool until it can absorb the widest trial without clamping.
 *
 * Asking for more blocks than the pool holds makes the pool grow, and closing does not undo
 * the growth. That is a side effect to avoid while measuring, but it is the tool here: one
 * round of wide reads lifts the baseline far enough that the trials measure a cost instead of
 * a ceiling.
 *
 * @param {object} context Session and buffers.
 * @returns {Promise<boolean>} True once the pool is large enough, false when it never got there.
 */
async function growPool(context) {
    const target = GROW_TARGET_BLOCKS * BLOCK_BYTES;
    const spec = {hold: GROW_STORAGES, reads: GROW_READS_EACH, size: 0};

    for (let round = 1; round <= GROW_MAX_ROUNDS; round++) {
        const counters = readAllocationCounters(context.session, context.countersPacket);

        if (!counters) {
            await log("HEAP-MANIP: counters unreadable during the grow phase.");
            return false;
        }

        if (stateOf(counters) >= target) {
            await log("HEAP-MANIP: pool ready at " + formatHex(stateOf(counters)) + " after " +
                (round - 1) + " growth rounds.");
            return true;
        }

        const live = new Set();

        try {
            const opened = await openStorages(context, spec, live);

            if (opened === null) {
                return false;
            }
        } finally {
            closeAll([...live], live);
        }

        await waitMs(SETTLE_MS);
    }

    const final = readAllocationCounters(context.session, context.countersPacket);

    await log("HEAP-MANIP: pool stopped at " + formatHex(stateOf(final)) + " after " +
        GROW_MAX_ROUNDS + " growth rounds, below the " + GROW_TARGET_BLOCKS + "-block target.");

    return true;
}

/**
 * Read the counters a few times before any manipulation, so the run states the quiet
 * level it started from and the spread that quiet level has.
 *
 * @param {object} context Session and buffers.
 * @returns {number[]|null} The last baseline vector, or null when a read failed.
 */
async function sampleBaseline(context) {
    const samples = [];

    for (let index = 1; index <= BASELINE_SAMPLES; index++) {
        const counters = readAllocationCounters(context.session, context.countersPacket);

        if (!counters) {
            await log("HEAP-MANIP: baseline read failed at sample " + index + ".");
            return null;
        }

        samples.push(counters);
        await log("HEAP-MANIP · baseline " + index + "/" + BASELINE_SAMPLES + " · " +
            formatFields(counters) +
            (index > 1 ? " · d3=" + formatDelta(stateOf(counters) - stateOf(samples[index - 2])) : ""));

        if (index < BASELINE_SAMPLES) {
            await waitMs(SAMPLE_INTERVAL_MS);
        }
    }

    return samples[samples.length - 1];
}

/**
 * Run one trial and log its three counter readings.
 *
 * @param {object} context Session and buffers.
 * @param {object} trial Trial description from TRIALS.
 * @param {number} trialNumber 1-based position in the run.
 * @param {number} total Planned number of trials.
 * @param {number[]} baseline Counter vector the run started from.
 * @returns {object|null} The trial result, or null when a counter read failed.
 */
async function runTrial(context, trial, trialNumber, total, baseline) {
    const before = readAllocationCounters(context.session, context.countersPacket);

    if (!before) {
        return null;
    }

    const live = new Set();
    let reads = 0;
    let storageSize = 0;

    try {
        for (let cycle = 0; cycle < trial.cycles; cycle++) {
            const round = await openStorages(context, trial, live);

            if (round === null) {
                return null;
            }

            closeAll(round.handles, live);
        }

        const held = await openStorages(context, trial, live);

        if (held === null) {
            return null;
        }

        reads = held.reads;
        storageSize = held.storageSize;

        const peak = readAllocationCounters(context.session, context.countersPacket);

        if (!peak) {
            return null;
        }

        closeAll(held.handles, live);

        const after = readAllocationCounters(context.session, context.countersPacket);

        if (!after) {
            return null;
        }

        const consumed = stateOf(before) - stateOf(peak);
        const residual = stateOf(before) - stateOf(after);
        const drift = stateOf(before) - stateOf(baseline);

        await log("HEAP-MANIP · trial " + trialNumber + "/" + total + " " + trial.name +
            " · c3 before=" + formatHex(stateOf(before)) +
            " peak=" + formatHex(stateOf(peak)) +
            " after=" + formatHex(stateOf(after)) +
            " · consumed=" + formatHex(consumed) + inBlocks(consumed) +
            " residual=" + formatHex(residual) + inBlocks(residual) +
            " drift=" + formatHex(drift) +
            " · opens=" + trial.hold + " reads=" + reads + " size=" + formatHex(storageSize) +
            " · c5=" + formatHex(numberAt(after, 5)));

        return {name: trial.name, consumed, residual, reads};
    } finally {
        /*
         * The finally clause covers the early returns: a trial that could not finish still
         * releases every handle it opened, because a leaked content storage keeps its
         * descriptor array alive and would corrupt the next trial's baseline.
         */
        closeAll([...live], live);
    }
}

/**
 * Open `trial.hold` content storages and read `trial.reads` blocks through each one.
 *
 * Handles registered in `live` are owned by the caller, which closes them in its own
 * finally clause. This function therefore returns the handles it opened instead of
 * closing them on a partial failure.
 *
 * @param {object} context Session and buffers.
 * @param {object} trial Trial description.
 * @param {Set<number>} live Open handles owned by the caller.
 * @returns {{handles: number[], reads: number, storageSize: number}|null} Handles, reads performed and reported size.
 */
async function openStorages(context, trial, live) {
    const handles = [];
    let reads = 0;
    let storageSize = 0;

    for (let index = 0; index < trial.hold; index++) {
        const diagnostic = openContentStorageDiagnostic(context.session);

        if (!diagnostic.handle) {
            await log("HEAP-MANIP: OpenContentStorage failed with result " +
                formatHex(diagnostic.result) + " and transport " + formatHex(diagnostic.transport) + ".");
            return null;
        }

        const handle = diagnostic.handle;
        handles.push(handle);
        live.add(handle);

        const size = ipcStorageGetSize(handle);
        storageSize = size.error === 0 ? size.size : 0;

        if (trial.size > 0) {
            const wide = readOnce(handle, trial.size, storageSize, context.readBuffer);

            if (!wide) {
                await log("HEAP-MANIP: wide read of " + formatHex(trial.size) + " failed.");
                return null;
            }

            reads += 1;
            continue;
        }

        reads += readBlocks(handle, trial.reads, storageSize, context.readBuffer);
    }

    return {handles, reads, storageSize};
}

/**
 * Read `size` bytes in a single IStorage::Read, bounded by the storage size.
 *
 * One call means one packet allocation on the payload side, which is the whole point: the
 * cache cost may follow the bytes while the arena cost follows the call count.
 *
 * @param {number} handle IStorage handle.
 * @param {number} size Byte count for the single read.
 * @param {number} storageSize Reported size in bytes, or 0 when unknown.
 * @param {bigint} buffer Destination buffer, at least `size` bytes.
 * @returns {boolean} True when the read was issued without an error.
 */
function readOnce(handle, size, storageSize, buffer) {
    if (storageSize > 0 && size > storageSize) {
        return false;
    }

    const read = ipcStorageRead(handle, 0, size, buffer);

    return Boolean(read) && read.error === 0;
}

/**
 * Read one 16-byte block per requested slot, stopping at the first offset that would
 * leave the storage.
 *
 * Offsets step by one content-cache block, so each read touches a different block and
 * costs one allocation. The alias readback uses the same stride, which is why ten slots
 * cost ten blocks.
 *
 * @param {number} handle IStorage handle.
 * @param {number} wanted Number of blocks to read.
 * @param {number} storageSize Reported size in bytes, or 0 when unknown.
 * @param {bigint} buffer Destination buffer.
 * @returns {number} How many reads were actually issued.
 */
function readBlocks(handle, wanted, storageSize, buffer) {
    let performed = 0;

    for (let slot = 0; slot < wanted; slot++) {
        const offset = slot * BLOCK_BYTES;

        if (storageSize > 0 && offset + READ_BYTES > storageSize) {
            break;
        }

        const read = ipcStorageRead(handle, offset, READ_BYTES, buffer);

        if (!read || read.error !== 0) {
            break;
        }

        performed++;
    }

    return performed;
}

function closeAll(handles, live) {
    for (const handle of handles) {
        closeHandle(handle);

        if (live) {
            live.delete(handle);
        }
    }
}

/**
 * Aggregate the run per trial name and print one block per shape.
 *
 * @param {object[]} results Trial results in run order.
 * @param {number[]} baseline Quiet vector the run started from.
 * @returns {Promise<void>} Resolves once the summary is logged.
 */
async function logSummaries(results, baseline) {
    if (!results.length) {
        await log("HEAP-MANIP SUMMARY · no completed trials");
        return;
    }

    const groups = new Map();

    for (const result of results) {
        const group = groups.get(result.name) || {count: 0, consumed: 0, residual: 0};

        group.count++;
        group.consumed += result.consumed;
        group.residual += result.residual;
        groups.set(result.name, group);
    }

    await log("HEAP-MANIP SUMMARY · trials=" + results.length + " · baseline c3=" +
        formatHex(stateOf(baseline)));

    for (const [name, group] of groups) {
        const consumedMean = Math.round(group.consumed / group.count);
        const residualMean = Math.round(group.residual / group.count);

        await log("  " + name + " · n=" + group.count +
            " consumedMean=" + formatHex(consumedMean) + inBlocks(consumedMean) +
            " residualMean=" + formatHex(residualMean) + inBlocks(residualMean));
    }
}

function stateOf(counters) {
    const value = numberAt(counters, STATE_INDEX);

    return value === null ? 0 : value;
}

function numberAt(counters, index) {
    if (!Array.isArray(counters)) {
        return null;
    }

    const value = counters[index];

    return Number.isFinite(value) ? Number(value) : null;
}

function formatFields(counters) {
    return ["c0", "c3", "c5", "c9"]
        .map((name, order) => name + "=" + formatHex(numberAt(counters, [0, 3, 5, 9][order])))
        .join(" ");
}

function formatHex(value) {
    if (value === null || value === undefined) {
        return "-";
    }

    const number = Number(value);
    const sign = number < 0 ? "-" : "";

    return sign + "0x" + Math.abs(number).toString(16);
}

function formatDelta(value) {
    if (value === 0) {
        return "0";
    }

    return (value > 0 ? "+" : "-") + "0x" + Math.abs(value).toString(16);
}

/* Counter 3 moves in whole blocks, so the block count is the number worth reading. */
function inBlocks(bytes) {
    if (!Number.isFinite(bytes) || bytes % BLOCK_BYTES !== 0) {
        return "";
    }

    return " (" + (bytes / BLOCK_BYTES) + "b)";
}
