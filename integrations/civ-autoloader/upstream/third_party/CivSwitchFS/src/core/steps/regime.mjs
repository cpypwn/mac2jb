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
 *
 * A fresh boot usually starts in the band and the gate then plays no phase. The attempt loop
 * can replay the same pass between attempts (`runRetryDrain`) when an attempt readback did not
 * confirm the alias: the cache parking is one-time per boot, the save battery stays bounded by
 * its cap and the space guard, a retry pass names its files after its pass number so a create
 * never lands on an existing file, and it never purges the files an earlier pass parked.
 */

import {formatHeapCounter} from "../log-format.mjs";
import {isVerboseLogging, log, verboseLog} from "../logger.mjs";

const REGIME_DIR = "/NS2_REGIME";
const CACHE_DRAIN_DIR = "/NS2_CACHE_DRAIN";

/**
 * Run the regime gate: purge leftover drain files, read the level, drain it into the band
 * when it sits above, and name the ending. A boot already in the band runs zero cycles and
 * reports `played: false`, so the attempt loop knows the drain card is still unplayed.
 *
 * @param {object} input The gate's inputs.
 * @param {object} input.config Run configuration (REGIME_* knobs).
 * @returns {Promise<object>} `{ok, skipped?, level, cycles, cacheCycles, drained, reachedBand,
 *   played, error?}`; `ok: false` only for setup failures the run should stop on, never for a
 *   level verdict.
 */
export async function runRegimeGate({config} = {}) {
    return runDrainPass({config, retry: false});
}

/**
 * Drain the heap window mid-run, before a retry whose attempt readback did not confirm the
 * alias. Unlike the gate this pass never purges the drain files a previous pass parked on
 * the save: their pages are what holds the level down. Each retry pass names its files after
 * its pass number so a create never lands on an existing file.
 *
 * @param {object} input The pass's inputs.
 * @param {object} input.config Run configuration (REGIME_* knobs).
 * @param {number} input.pass The retry pass number (1-based).
 * @returns {Promise<object>} Same shape as the gate's verdict; `played` tells whether a drain
 *   phase actually ran.
 */
export async function runRetryDrain({config, pass} = {}) {
    const passNumber = Number.isInteger(pass) && pass > 0 ? pass : 1;

    return runDrainPass({config, retry: true, fileBase: "p" + passNumber + "-drain"});
}

/**
 * Shared drain pass: the boot gate runs it once before the attempts, the attempt loop runs it
 * again before a retry when the gate never played. The gate purges the leftover drain tree
 * first; the retry pass leaves the parked files in place. On a boot already in the band the
 * pass returns early with `played: false`.
 *
 * @param {object} input The pass's inputs.
 * @param {object} input.config Run configuration (REGIME_* knobs).
 * @param {boolean} input.retry True for the mid-run pass, false for the boot gate.
 * @param {string} [input.fileBase] Prefix of the save drain file names.
 * @returns {Promise<object>} `{ok, skipped?, level, cycles, cacheCycles, drained, reachedBand,
 *   played, error?}`.
 */
async function runDrainPass({config, retry, fileBase = "drain"}) {
    const target = config.REGIME_TARGET_C3;
    const prefix = retry ? "REGIME RETRY" : "REGIME GATE";
    const stage = retry ? "the retry" : "the attempts";

    if (!Number.isInteger(target) || target < 0) {
        return {ok: true, skipped: "bad-target", level: null, cycles: 0, cacheCycles: 0, drained: 0,
            reachedBand: true, played: false};
    }

    const rootSession = openFspSession();

    if (!rootSession) {
        return {ok: false, error: "fsp-session-open-failed", level: null, cycles: 0, cacheCycles: 0,
            drained: 0, reachedBand: false, played: false};
    }

    const pktBuf = allocPage(0x2000);

    if (!pktBuf) {
        closeHandle(rootSession);
        return {ok: false, error: "gate-packet-buffer", level: null, cycles: 0, cacheCycles: 0,
            drained: 0, reachedBand: false, played: false};
    }

    const saveMount = getMountHandle("save");

    if (!saveMount) {
        closeHandle(rootSession);
        return {ok: false, error: "save-mount-unavailable", level: null, cycles: 0, cacheCycles: 0,
            drained: 0, reachedBand: false, played: false};
    }

    /* A run that died before its teardown leaves its drain files parked on the save across the
     * reboot, so the gate returns them before any band verdict: a fresh post-crash boot reads an
     * in-band level while its battery is still eaten. The returned pages are not in the pool,
     * and an absent directory answers the delete with a path error, the clean case. A retry
     * pass never purges: the parked files still hold the pages it drained. */
    if (!retry) {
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
    }

    const before = readAllocationCounters(rootSession, pktBuf);
    const levelStart = before ? Number(before[3]) : null;

    if (!Number.isFinite(levelStart)) {
        closeHandle(rootSession);
        return {ok: false, error: "counters-unavailable", level: null, cycles: 0, cacheCycles: 0,
            drained: 0, reachedBand: false, played: false};
    }

    if (levelStart <= target) {
        if (!retry) {
            await log("The heap window already sits in the shot band; the attempts run unaided.");
        }

        if (isVerboseLogging()) {
            await verboseLog(prefix + ": level=" + formatHeapCounter(levelStart) + " target=" +
                formatHeapCounter(target) + (retry ? ", already in band." : ", no phase to run."));
        }

        closeHandle(rootSession);
        return {ok: true, level: levelStart, cycles: 0, cacheCycles: 0, drained: 0, reachedBand: true,
            played: false};
    }

    await log("The heap window sits " + (levelStart - target) / 0x1000 +
        " pages above the shot band; closing it before " + stage + ".");

    if (isVerboseLogging()) {
        await verboseLog(prefix + ": level=" + formatHeapCounter(levelStart) + " target=" +
            formatHeapCounter(target) + ".");
    }

    /*
     * The cache-mount pass runs first: its first 1 MiB transaction parks ~56-60 pages in
     * region A and the pages stay held after the tree is deleted, without touching the save.
     * The save write-park battery stays behind as the closer for a larger window.
     */
    let cacheCycles = 0;
    let levelAfterCache = levelStart;

    const cacheResult = await runCacheDrainPass({
        rootSession, pktBuf, target, levelStart, config
    });

    if (Number.isFinite(cacheResult.level)) {
        levelAfterCache = cacheResult.level;
    }

    cacheCycles = Number(cacheResult.cycles) || 0;

    const maxCycles = Number.isInteger(config.REGIME_DRAIN_MAX_CYCLES)
        ? config.REGIME_DRAIN_MAX_CYCLES : 0;

    let level = levelAfterCache;
    let cycles = 0;
    let error = null;
    let guardStop = false;

    if (level > target) {
        const writeBytes = Number.isInteger(config.REGIME_DRAIN_FILE_BYTES)
            ? config.REGIME_DRAIN_FILE_BYTES : 0;
        const writeBuf = writeBytes > 0 ? allocPage(writeBytes) : 0;
        const writePkt = allocPage(0x2000);

        if (!writeBuf || !writePkt) {
            closeHandle(rootSession);
            return {ok: false, error: "drain-buffers", level: levelStart, cycles: 0, cacheCycles,
                drained: 0, reachedBand: false, played: true};
        }

        for (; cycles < maxCycles && level > target && !guardStop; cycles++) {
            const session = cloneObject(saveMount.handle, saveMount.objId);

            if (!session) {
                error = "cycle-clone-failed";
                break;
            }

            const cycle = runDrainCycle({session, cycleIndex: cycles, fileBase, writeBytes, writeBuf, writePkt});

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
                await verboseLog(prefix + ": cycle " + (cycles + 1) + "/" + maxCycles + " level " +
                formatHeapCounter(level) + " -> " + formatHeapCounter(next) +
                (guardStop ? " parked, save-space guard" : " parked"));
            }

            level = next;
        }
    }

    const drained = levelStart - level;
    const reachedBand = level <= target;

    if (reachedBand) {
        await log("The heap window is closed; the shot runs in its calibrated state.");

        if (isVerboseLogging()) {
            const cacheSuffix = cacheCycles > 0 ? "cache " + cacheCycles + " cycle(s), " : "";
            await verboseLog(prefix + ": reached the band at " + formatHeapCounter(level) +
                " after " + cacheSuffix + cycles + " save cycle(s), drained " +
                formatHeapCounter(drained) + ".");
        }
    } else {
        const stopName = guardStop ? "save-space guard" : "cap exhausted";
        const stopSuffix = (error ? ", stop=" + String(error) : "") +
            (cacheCycles > 0 ? ", cache " + cacheCycles + " cycle(s)" : "");
        const runsSentence = retry ? "the retry runs anyway" : "the attempts run anyway";

        await log("The window did not fully close (" + (level - target) / 0x1000 +
            " pages left); " + runsSentence + " -- a miss is expected and harmless, and a reboot resets the state.");

        if (isVerboseLogging()) {
            await verboseLog(prefix + ": " + stopName + " at " + formatHeapCounter(level) + " after " +
                cycles + " save cycle(s), drained " + formatHeapCounter(drained) + stopSuffix +
                ". A grown pool can still hit (logs/20261213-120418).");
        }
    }

    closeHandle(rootSession);
    return {ok: true, level, cycles, cacheCycles, drained, reachedBand, error, played: true};
}

/**
 * Park pages in region A through the game's writable cache mount. The first 1 MiB
 * create+write+commit transaction carries the one-time parking; the files are deleted before
 * the pass returns and the pages stay held. The pass stops on the first refusal: larger writes
 * or commits can poison the cache mount until reboot.
 *
 * @param {object} input The pass's inputs.
 * @param {number} input.rootSession The gate's counter-reading session.
 * @param {number} input.pktBuf The counter packet buffer.
 * @param {number} input.target The band's level.
 * @param {number} input.levelStart The level the pass starts from.
 * @param {object} input.config Run configuration (REGIME_CACHE_* knobs).
 * @returns {Promise<object>} `{level, cycles, bytesWritten, error}`; a cache-mount failure is
 *   logged and leaves the save cycles to close the window.
 */
async function runCacheDrainPass({rootSession, pktBuf, target, levelStart, config}) {
    const cacheMount = getMountHandle("cache");

    if (!cacheMount) {
        if (isVerboseLogging()) {
            await verboseLog("REGIME CACHE: no cache mount; the save cycles close the window.");
        }

        return {level: levelStart, cycles: 0, bytesWritten: 0, error: "no-mount"};
    }

    const fileBytes = Number.isInteger(config.REGIME_CACHE_FILE_BYTES)
        ? config.REGIME_CACHE_FILE_BYTES : 0;

    if (fileBytes <= 0 || fileBytes > 0x100000) {
        await log("REGIME CACHE: refused file size " + fileBytes + "; the save cycles close the window.");
        return {level: levelStart, cycles: 0, bytesWritten: 0, error: "bad-size"};
    }

    const maxCycles = Number.isInteger(config.REGIME_CACHE_MAX_CYCLES)
        ? config.REGIME_CACHE_MAX_CYCLES : 0;
    const freeGuard = Number.isInteger(config.REGIME_CACHE_FREE_GUARD_BYTES)
        ? config.REGIME_CACHE_FREE_GUARD_BYTES : 0x800000;
    const writeBuf = allocPage(fileBytes);
    const writePkt = allocPage(0x2000);

    if (!writeBuf || !writePkt) {
        if (isVerboseLogging()) {
            await verboseLog("REGIME CACHE: buffers unavailable; the save cycles close the window.");
        }

        return {level: levelStart, cycles: 0, bytesWritten: 0, error: "buffers"};
    }

    /* A crashed run can leave its cache tree in place; the pages stay held either way, so
     * remove the leftover before creating our own files. */
    const purgeSession = cloneObject(cacheMount.handle, cacheMount.objId);

    if (purgeSession) {
        const purge = ipcDeleteDirectoryRecursivelyChecked(purgeSession, CACHE_DRAIN_DIR);

        if (purge.transport === 0 && purge.result === 0) {
            const purgeCommit = ipcCommitChecked(purgeSession);

            if (isVerboseLogging()) {
                await verboseLog("REGIME CACHE: purge commit=" +
                    (purgeCommit.transport === 0 && purgeCommit.result === 0 ? "0" :
                        purgeCommit.transport + "/" + purgeCommit.result) + ".");
            }
        }

        closeHandle(purgeSession);
    }

    const setupSession = cloneObject(cacheMount.handle, cacheMount.objId);

    if (!setupSession) {
        return {level: levelStart, cycles: 0, bytesWritten: 0, error: "clone-failed"};
    }

    const dirRc = ipcCreateDirectory(setupSession, CACHE_DRAIN_DIR);

    closeHandle(setupSession);

    if (dirRc !== 0 && (dirRc & 0x3FFFFF) !== 0x402) {
        await log("REGIME CACHE: mkdir refused (0x" + (dirRc >>> 0).toString(16) +
            "); the save cycles close the window.");
        return {level: levelStart, cycles: 0, bytesWritten: 0, error: "mkdir"};
    }

    if (isVerboseLogging()) {
        await verboseLog("REGIME CACHE: level=" + formatHeapCounter(levelStart) + " target=" +
            formatHeapCounter(target) + " · file=" + Math.floor(fileBytes / 0x100000) +
            " MiB · max=" + maxCycles + " cycle(s).");
    }

    let level = levelStart;
    let cycles = 0;
    let bytesWritten = 0;
    let error = null;
    let flatCycles = 0;

    while (cycles < maxCycles && level > target) {
        const session = cloneObject(cacheMount.handle, cacheMount.objId);

        if (!session) {
            error = "clone-failed";
            break;
        }

        const space = ipcFreeSpace(session, "/");

        if (space.error !== 0 || space.bytes < freeGuard) {
            closeHandle(session);
            error = "free-guard";
            break;
        }

        const filePath = CACHE_DRAIN_DIR + "/park" + cycles;
        const fileRc = ipcCreateFile(session, filePath, fileBytes);

        if (fileRc !== 0) {
            closeHandle(session);
            error = "create=0x" + (fileRc >>> 0).toString(16);
            break;
        }

        if (!writeDirtyData(session, filePath, fileBytes, writeBuf, writePkt)) {
            closeHandle(session);
            error = "write";
            break;
        }

        const commit = ipcCommitChecked(session);

        if (commit.transport !== 0 || commit.result !== 0) {
            closeHandle(session);
            error = "commit=" + commit.transport + "/" + commit.result;
            break;
        }

        closeHandle(session);
        cycles++;
        bytesWritten += fileBytes;

        const after = readAllocationCounters(rootSession, pktBuf);
        const next = after ? Number(after[3]) : null;

        if (!Number.isFinite(next)) {
            error = "counters-unavailable";
            break;
        }

        if (level - next < 0x1000) {
            flatCycles++;
        } else {
            flatCycles = 0;
        }

        if (isVerboseLogging()) {
            await verboseLog("REGIME CACHE: cycle " + cycles + "/" + maxCycles + " level " +
                formatHeapCounter(level) + " -> " + formatHeapCounter(next));
        }

        level = next;

        /* The first transaction carries the one-time parking; two flat cycles in a row mean
         * more files would only spend the mount's free space. */
        if (flatCycles >= 2) {
            break;
        }
    }

    const teardown = cloneObject(cacheMount.handle, cacheMount.objId);

    if (teardown) {
        const deletion = ipcDeleteDirectoryRecursivelyChecked(teardown, CACHE_DRAIN_DIR);
        let cleanupCommit = {transport: 0, result: 0};

        if (deletion.transport === 0 && deletion.result === 0) {
            cleanupCommit = ipcCommitChecked(teardown);
        }

        if (isVerboseLogging()) {
            await verboseLog("REGIME CACHE: teardown delete=" + deletion.transport + "/" +
                deletion.result + " commit=" + cleanupCommit.transport + "/" +
                cleanupCommit.result + ".");
        }

        closeHandle(teardown);
    } else if (error === null) {
        error = "teardown-clone-failed";
    }

    /* The teardown commit parks a little more on a clean mount, so sample after it. */
    const afterTeardown = readAllocationCounters(rootSession, pktBuf);
    const finalLevel = afterTeardown ? Number(afterTeardown[3]) : null;

    if (Number.isFinite(finalLevel)) {
        level = finalLevel;
    }

    if (error !== null) {
        await log("REGIME CACHE: stopped (" + error + ") at " + formatHeapCounter(level) + ".");
    } else if (cycles > 0) {
        await log("REGIME CACHE: " + cycles + " cycle(s), " + Math.floor(bytesWritten / 0x100000) +
            " MiB parked on the cache mount, level " + formatHeapCounter(levelStart) + " -> " +
            formatHeapCounter(level) + ".");
    }

    return {level, cycles, bytesWritten, error};
}

/**
 * One drain cycle on its own session: create the scratch directory, pre-allocate the file,
 * dirty it with one write, flush it with a commit, then remove the tree. The pre-allocation
 * parks cache blocks in the buffer manager and the delete's page returns are deferred, so the
 * cycle's net effect on the window is consumption.
 *
 * @param {object} input The cycle's inputs.
 * @param {number} input.session Session handle for the cycle; closed by the caller.
 * @param {number} input.cycleIndex Position of the cycle inside its pass.
 * @param {string} [input.fileBase] Prefix of the cycle's file name; a retry pass names its
 *   own files so a create never lands on a file a previous pass left parked.
 * @param {number} input.writeBytes Dirty file size in bytes.
 * @param {number} input.writeBuf Pre-filled buffer of at least `writeBytes` bytes.
 * @param {number} input.writePkt Packet buffer from `allocPage(0x2000)`.
 * @returns {object} `{ok: true}` or `{ok: false, error}`; the caller closes the clone whatever
 *   the ending.
 */
function runDrainCycle({session, cycleIndex, fileBase = "drain", writeBytes, writeBuf, writePkt}) {
    const dirRc = ipcCreateDirectory(session, REGIME_DIR);

    if (dirRc !== 0 && (dirRc & 0x3FFFFF) !== 0x402) {
        return {ok: false, error: "mkdir=" + dirRc};
    }

    /* A distinct name per cycle: a create on an existing file answers nonzero, and the files
     * stay until the run's teardown returns them, so each cycle needs its own. */
    const filePath = REGIME_DIR + "/" + fileBase + cycleIndex;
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
export async function cleanupRegimeDrain() {
    const rootSession = openFspSession();

    if (!rootSession) {
        await log("REGIME DRAIN: teardown skipped, no session for the save cleanup.");
        return;
    }

    const saveMount = getMountHandle("save");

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
