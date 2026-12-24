/*
 * The regime gate: read the buffer-manager level (counter 3) before the attempts, and when it
 * sits above the calibrated band, pull it down with bounded dirty-write cycles.
 *
 * The band is 0x4000: every production alias hit reads `before-alias` at that level, while no
 * veille-fat boot hits above it (ALLOC-84/85: the veille's stale partial slabs absorb the
 * class-2 demand). A grown pool can promote above the band, so an exhausted cap is a verdict
 * to log, not a reason to refuse the attempts.
 *
 * The drain cycle (PLACE-47) is one pre-allocated file, one dirty write, one commit, and no
 * per-cycle delete: with create-then-delete, each cycle's deferred returns serve the next
 * cycle's create and the net yield falls to zero. Without the delete, each cycle parks its
 * blocks in the buffer manager (region A, the domain of counter 3) and the level descends
 * monotonically, about 28 pages per 7 MiB cycle. Held storages displace the victim instead of
 * fixing the disposition (PLACE-37), so this arm never holds storages.
 *
 * Each cycle rides its own session clone: a session's object table does not return moved slots
 * on close, so the cycles rotate clones. The gate opens and closes its own sessions, and when
 * the cap is exhausted without reaching the band the attempts still run.
 */

import {formatHeapCounter} from "../log-format.mjs";
import {isVerboseLogging, log, verboseLog} from "../logger.mjs";

const REGIME_DIR = "/NS2_REGIME";

/**
 * Sleep the gate's poll interval without blocking the game: the wait lever works because the
 * game keeps running and consuming, so the sleep must yield the JS thread. Returns null when
 * the runtime has no timer, and the caller treats that as a named stop.
 */
function sleepMs(ms) {
    if (typeof globalThis.setTimeout !== "function") {
        return null;
    }

    return new Promise((resolve) => {
        globalThis.setTimeout(resolve, ms);
    });
}

/**
 * Run the regime gate: read the level, drain it into the band when it sits above, and name the
 * ending. A boot already in the band runs zero cycles.
 *
 * @param {object} input The gate's inputs.
 * @param {object} input.config Run configuration (REGIME_* knobs).
 * @returns {Promise<object>} `{ok, skipped?, level, cycles, drained, reachedBand, error?}`;
 *   `ok: false` only for setup failures the run should stop on, never for a level verdict.
 */
export async function runRegimeGate({config} = {}) {
    if (config.REGIME_GATE_ENABLED !== true) {
        return {ok: true, skipped: "off", level: null, cycles: 0, drained: 0, reachedBand: true};
    }

    const target = config.REGIME_TARGET_C3;

    if (!Number.isInteger(target) || target < 0) {
        return {ok: true, skipped: "bad-target", level: null, cycles: 0, drained: 0, reachedBand: true};
    }

    const rootSession = openFspSession();

    if (!rootSession) {
        return {ok: false, error: "fsp-session-open-failed", level: null, cycles: 0, drained: 0,
            reachedBand: false};
    }

    const pktBuf = allocPage(0x2000);

    if (!pktBuf) {
        closeHandle(rootSession);
        return {ok: false, error: "gate-packet-buffer", level: null, cycles: 0, drained: 0,
            reachedBand: false};
    }

    // Same mount as setup.mjs: MC has no "save" mount — writable user content
    // is under "user0" (verified live on this console by the foundation probe).
    // Overridable for benches via globalThis.__CIVSWITCHFS_MOUNT__.
    const saveMount = getMountHandle(globalThis.__CIVSWITCHFS_MOUNT__ || "user0");

    if (!saveMount) {
        closeHandle(rootSession);
        return {ok: false, error: "save-mount-unavailable", level: null, cycles: 0, drained: 0,
            reachedBand: false};
    }

    /* A run that died before its teardown leaves its drain files parked on the save across the
     * reboot, so the gate returns them before any band verdict: a fresh post-crash boot reads an
     * in-band level while its battery is still eaten. The returned pages are not in the pool,
     * and an absent directory answers the delete with a path error, the clean case. */
    const purgeSession = cloneObject(saveMount.handle, saveMount.objId);

    if (purgeSession) {
        const purge = ipcDeleteDirectoryRecursivelyChecked(purgeSession, REGIME_DIR);

        if (purge.transport === 0 && purge.result === 0) {
            const purgeCommit = ipcCommitChecked(purgeSession);

            if (isVerboseLogging()) {
                await verboseLog("REGIME GATE: purge commit=" +
                    (purgeCommit.transport === 0 && purgeCommit.result === 0 ? "0" :
                        purgeCommit.transport + "/" + purgeCommit.result) + ".");
            }
        }

        closeHandle(purgeSession);
    }

    const before = readAllocationCounters(rootSession, pktBuf);
    const levelStart = before ? Number(before[3]) : null;

    if (!Number.isFinite(levelStart)) {
        closeHandle(rootSession);
        return {ok: false, error: "counters-unavailable", level: null, cycles: 0, drained: 0,
            reachedBand: false};
    }

    if (levelStart <= target) {
        await log("The heap window already sits in the shot band; the attempts run unaided.");

        if (isVerboseLogging()) {
            await verboseLog("REGIME GATE: level=" + formatHeapCounter(levelStart) + " target=" +
                formatHeapCounter(target) + ", no phase to run.");
        }

        closeHandle(rootSession);
        return {ok: true, level: levelStart, cycles: 0, drained: 0, reachedBand: true};
    }

    await log("The heap window sits " + (levelStart - target) / 0x1000 +
        " pages above the shot band; closing it before the attempts.");

    if (isVerboseLogging()) {
        await verboseLog("REGIME GATE: level=" + formatHeapCounter(levelStart) + " target=" +
            formatHeapCounter(target) + ".");
    }

    /*
     * The read-fill phase runs first: its budget is the game's 4.7-GiB content storage rather
     * than the save's ~44 usable MiB, so a fat window's bulk belongs to the reads. The
     * write-park battery and the wait stay behind it as the closers when the reads' decaying
     * yield stalls short of the band.
     */
    let readFillBytes = 0;

    let readFillEnd = levelStart;

    if (config.REGIME_READFILL_ENABLED === true) {
        const phaseResult = await runReadFillPhase({rootSession, pktBuf, target, levelStart, config});

        readFillBytes = phaseResult.bytesRead;

        if (Number.isFinite(phaseResult.level)) {
            readFillEnd = phaseResult.level;
        }

        /*
         * The read-fill's landing is soft: its cache is evictable, and the game's traffic pushes
         * it back within seconds, so the gate polls the level until it stops moving (three
         * consecutive still polls) before anything trusts the landing. The settle runs whenever
         * the reads ran, band claimed or stalled: the two parkings live in the same cache arena,
         * and the bounce has to land before the pin starts or the battery re-parks ground the
         * reads already paid for. Every poll logs, so the stream never goes silent (PLAT-12).
         */
        if (readFillBytes > 0) {
            await log("Letting the window settle before pinning it...");

            let settleLevel = readFillEnd;
            let stillPolls = 0;

            for (let poll = 0; poll < 15; poll++) {
                const tick = sleepMs(1000);

                if (!tick) {
                    break;
                }

                await tick;

                const afterSettle = readAllocationCounters(rootSession, pktBuf);

                if (!afterSettle || !Number.isFinite(Number(afterSettle[3]))) {
                    break;
                }

                const nextSettle = Number(afterSettle[3]);
                const moved = Math.abs(nextSettle - settleLevel);

                settleLevel = nextSettle;

                if (isVerboseLogging()) {
                    await verboseLog("REGIME GATE: settle poll · level " +
                        formatHeapCounter(settleLevel) + ".");
                }

                if (moved < 0x1000) {
                    stillPolls++;

                    if (stillPolls >= 3) {
                        break;
                    }
                } else {
                    stillPolls = 0;
                }
            }

            readFillEnd = settleLevel;
        }
    }

    const writeBytes = Number.isInteger(config.REGIME_DRAIN_FILE_BYTES)
        ? config.REGIME_DRAIN_FILE_BYTES : 0;
    const writeBuf = writeBytes > 0 ? allocPage(writeBytes) : 0;
    const writePkt = allocPage(0x2000);

    if (!writeBuf || !writePkt) {
        closeHandle(rootSession);
        return {ok: false, error: "drain-buffers", level: levelStart, cycles: 0, drained: 0,
            reachedBand: false};
    }

    const maxCycles = Number.isInteger(config.REGIME_DRAIN_MAX_CYCLES)
        ? config.REGIME_DRAIN_MAX_CYCLES : 0;

    let level = readFillEnd;
    let cycles = 0;
    let error = null;
    let guardStop = false;

    for (; cycles < maxCycles && level > target && !guardStop; cycles++) {
        const session = cloneObject(saveMount.handle, saveMount.objId);

        if (!session) {
            error = "cycle-clone-failed";
            break;
        }

        const cycle = runDrainCycle({session, cycleIndex: cycles, writeBytes, writeBuf, writePkt});

        if (!cycle.ok) {
            closeHandle(session);
            error = "cycle-" + String(cycle.error);
            break;
        }

        const after = readAllocationCounters(rootSession, pktBuf);
        const next = after ? Number(after[3]) : null;

        if (!Number.isFinite(next)) {
            closeHandle(session);
            error = "counters-unavailable";
            break;
        }

        /*
         * Every cycle keeps its file, yield or not. A zero-yield cycle on a post-teardown boot
         * is served by the buffer manager's evictable stock (the deleted drain tree's clean
         * cache), and keeping the file spends that stock until the creates force fresh pool pages
         * again. Recycling the file instead hands its cache straight back to the stock (48 flat
         * cycles at 0x50000). The save-space guard bounds the spending on every cycle, so a floor
         * that never opens costs battery only, never the attempts' temp-save margin.
         */
        const space = ipcFreeSpace(session, "/");

        if (space.error !== 0 || space.bytes < config.REGIME_DRAIN_SAVE_GUARD_BYTES) {
            guardStop = true;
        }

        closeHandle(session);

        if (isVerboseLogging()) {
            await verboseLog("REGIME GATE: cycle " + (cycles + 1) + "/" + maxCycles + " level " +
                formatHeapCounter(level) + " -> " + formatHeapCounter(next) +
                (guardStop ? " parked, save-space guard" : " parked"));
        }

        level = next;
    }

    const drained = levelStart - level;
    const reachedBand = level <= target;

    if (reachedBand) {
        await log("The heap window is closed; the shot runs in its calibrated state.");

        if (isVerboseLogging()) {
            const readSuffix = readFillBytes > 0
                ? Math.round(readFillBytes / 0x100000) + " MiB of reads" : "";
            const middle = [readSuffix, String(cycles) + " cycle(s)"]
                .filter(part => part !== "").join(" + ");

            await verboseLog("REGIME GATE: reached the band at " + formatHeapCounter(level) +
                " after " + middle + ", drained " + formatHeapCounter(drained) + ".");
        }
    } else {
        const stopName = guardStop ? "save-space guard" : "cap exhausted";
        const stopSuffix = (error ? ", stop=" + String(error) : "") +
            (readFillBytes > 0 ? ", read-fill " + Math.round(readFillBytes / 0x100000) + " MiB" : "");

        await log("The window did not fully close (" + (level - target) / 0x1000 +
            " pages left); the attempts run anyway -- a miss is expected and harmless, and a reboot resets the state.");

        if (isVerboseLogging()) {
            await verboseLog("REGIME GATE: " + stopName + " at " + formatHeapCounter(level) + " after " +
                cycles + " cycle(s), drained " + formatHeapCounter(drained) + stopSuffix +
                ". A grown pool can still hit (logs/20261213-120418).");
        }
    }

    closeHandle(rootSession);
    return {ok: true, level, cycles, drained, reachedBand, error};
}

/**
 * The read-fill phase: park the game's own content in the buffer manager's cache by reading it,
 * the drain with no save budget and no evictable-stock opponent. The storage closes before the
 * phase returns, so nothing is held through a shot (PLACE-37).
 *
 * @param {object} input The phase's inputs.
 * @param {number} input.rootSession The gate's counter-reading session.
 * @param {number} input.pktBuf The counter packet buffer.
 * @param {number} input.target The band's level.
 * @param {number} input.levelStart The level the phase starts from.
 * @param {object} input.config Run configuration (REGIME_READFILL_* knobs).
 * @returns {Promise<object>} `{level, bytesRead, error}`: the level after the reads, the bytes
 *   read, and a named error when the storage or the reads failed to open at all.
 */
async function runReadFillPhase({rootSession, pktBuf, target, levelStart, config}) {
    const opened = openContentStorageDiagnostic(rootSession);

    if (!opened.handle) {
        await log("The read pass is unavailable (no content storage); the parked cycles close the window instead.");
        return {level: levelStart, bytesRead: 0, error: "open"};
    }

    const sized = ipcStorageGetSize(opened.handle);

    if (sized.error !== 0 || !Number.isFinite(sized.size) || sized.size <= 0) {
        closeHandle(opened.handle);
        await log("REGIME GATE: read-fill skipped, GetSize " + sized.error + ".");
        return {level: levelStart, bytesRead: 0, error: "size"};
    }

    const blockBytes = Number.isInteger(config.REGIME_READFILL_BLOCK_BYTES)
        ? config.REGIME_READFILL_BLOCK_BYTES : 0;
    const readBuf = blockBytes > 0 ? allocPage(blockBytes) : 0;

    if (!readBuf) {
        closeHandle(opened.handle);
        await log("REGIME GATE: read-fill skipped, no read buffer.");
        return {level: levelStart, bytesRead: 0, error: "buffer"};
    }

    const budget = Math.min(config.REGIME_READFILL_MAX_BYTES, sized.size);
    let readBytes = 0;
    let level = levelStart;
    let failures = 0;

    /* The marginal-yield guard: the reads' yield decays with the window. Four consecutive polls
     * without a page of movement mean the reads are done and the closers behind earn their turn. */
    let flatPolls = 0;

    while (readBytes < budget && level > target) {
        const block = Math.min(blockBytes, budget - readBytes);
        const result = ipcStorageRead(opened.handle, readBytes, block, readBuf);

        if (result.error !== 0) {
            failures++;

            if (failures >= 4) {
                await log("The read pass stopped early (four failed reads); pinning what remains.");
                break;
            }
        } else {
            failures = 0;
        }

        readBytes += block;

        /* Near the band the poll tightens: at the fat window's edge a 4-MiB step overshot the
         * target by 0x8000, so inside 0x10000 of it every MiB gets its own counter read. */
        const nearBand = level - target < 0x10000;
        const pollBytes = nearBand ? 0x100000 : config.REGIME_READFILL_POLL_BYTES;

        if (readBytes % pollBytes < blockBytes) {
            const after = readAllocationCounters(rootSession, pktBuf);
            const next = after ? Number(after[3]) : null;

            if (!Number.isFinite(next)) {
                await log("REGIME GATE: read-fill stopped, counters unavailable.");
                break;
            }

            if (level - next < 0x1000) {
                flatPolls++;
            } else {
                flatPolls = 0;
            }

            level = next;

            if (isVerboseLogging()) {
                await verboseLog("REGIME GATE: read-fill " + Math.floor(readBytes / 0x100000) +
                    " MiB · level " + formatHeapCounter(level));
            } else if (readBytes % 0x1000000 < config.REGIME_READFILL_POLL_BYTES) {
                /* The heartbeat keeps the stream warm through minutes of reads (PLAT-12):
                 * one functional line every 16 MiB in the normal mode. */
                const pagesLeft = (level - target) / 0x1000;

                if (pagesLeft > 0) {
                    await log("Closing the heap window: " + pagesLeft + " pages left.");
                }
            }

            if (flatPolls >= 4) {
                await log("The reads gave what they had; pinning what remains.");
                break;
            }
        }
    }

    closeHandle(opened.handle);

    return {level, bytesRead: readBytes, error: null};
}

/**
 * One drain cycle on its own session: create the scratch directory, pre-allocate the file,
 * dirty it with one write, flush it with a commit, then remove the tree. The pre-allocation
 * parks cache blocks in the buffer manager and the delete's page returns are deferred, so the
 * cycle's net effect on the window is consumption.
 *
 * @param {object} input The cycle's inputs.
 * @param {number} input.session Session handle for the cycle; closed by the caller.
 * @param {number} input.writeBytes Dirty file size in bytes.
 * @param {number} input.writeBuf Pre-filled buffer of at least `writeBytes` bytes.
 * @param {number} input.writePkt Packet buffer from `allocPage(0x2000)`.
 * @returns {object} `{ok: true}` or `{ok: false, error}`; the caller closes the clone whatever
 *   the ending.
 */
function runDrainCycle({session, cycleIndex, writeBytes, writeBuf, writePkt}) {
    const dirRc = ipcCreateDirectory(session, REGIME_DIR);

    if (dirRc !== 0 && (dirRc & 0x3FFFFF) !== 0x402) {
        return {ok: false, error: "mkdir=" + dirRc};
    }

    /* A distinct name per cycle: a create on an existing file answers nonzero, and the files
     * stay until the run's teardown returns them, so each cycle needs its own. */
    const filePath = REGIME_DIR + "/drain" + cycleIndex;
    const fileRc = ipcCreateFile(session, filePath, writeBytes);

    if (fileRc !== 0) {
        return {ok: false, error: "create=" + fileRc};
    }

    if (!writeDirtyData(session, filePath, writeBytes, writeBuf, writePkt)) {
        return {ok: false, error: "write"};
    }

    const commit = ipcCommitChecked(session);

    if (commit.transport !== 0 || commit.result !== 0) {
        return {ok: false, error: "commit=" + commit.transport + "/" + commit.result};
    }

    return {ok: true};
}


/**
 * Return the drain files to the save after the attempts, when the window level no longer
 * matters: one recursive delete and one commit on a session of its own. The deferred page
 * returns land in a finished run instead of feeding the next cycle's create, which is the
 * recycling the monotonic cycle exists to avoid.
 *
 * @param {object} input The teardown's inputs.
 * @param {object} input.config Run configuration (REGIME_* knobs).
 * @returns {Promise<void>} The verdict is logged, never thrown: a teardown failure leaves
 *   committed files on the save, which the next run's gate cleans by design.
 */
export async function cleanupRegimeDrain({config} = {}) {
    if (config.REGIME_GATE_ENABLED !== true) {
        return;
    }

    const rootSession = openFspSession();

    if (!rootSession) {
        await log("REGIME DRAIN: teardown skipped, no session for the save cleanup.");
        return;
    }

    // Same mount as setup.mjs: MC has no "save" mount — writable user content
    // is under "user0" (verified live on this console by the foundation probe).
    // Overridable for benches via globalThis.__CIVSWITCHFS_MOUNT__.
    const saveMount = getMountHandle(globalThis.__CIVSWITCHFS_MOUNT__ || "user0");

    if (!saveMount) {
        closeHandle(rootSession);
        await log("REGIME DRAIN: teardown skipped, no save mount.");
        return;
    }

    const session = cloneObject(saveMount.handle, saveMount.objId);

    if (session) {
        const deletion = ipcDeleteDirectoryRecursivelyChecked(session, REGIME_DIR);

        /* An absent directory is the no-op run's clean case, not a failure: nothing parked,
         * nothing to return, and saying so on every fresh run would be noise. */
        if (deletion.transport !== 0 || deletion.result !== 0) {
            const rc = deletion.transport !== 0 ? deletion.transport : deletion.result;

            if ((rc & 0x3FFFFF) !== 0x202) {
                await log("REGIME DRAIN: teardown delete answered " + deletion.transport + "/" +
                    deletion.result + ", the files stay for the next run's gate.");
            }
        } else {
            const commit = ipcCommitChecked(session);

            if (isVerboseLogging()) {
                await verboseLog("REGIME GATE: teardown commit=" +
                    (commit.transport === 0 && commit.result === 0 ? "0" :
                        commit.transport + "/" + commit.result) + ".");
            }

            await log("The drain's parked files were returned to the save.");
        }

        closeHandle(session);
    }

    closeHandle(rootSession);
}
