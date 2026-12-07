/*
 * Log formatting for the payload supervisor.
 *
 * Pure functions only: no IPC, no logging, no side effects. Each one turns a
 * result object into the string the stage log prints.
 */

// ----- Primitives -----

/**
 * Read one field out of a 16-field counter vector, or null when the vector or the field
 * is missing. Every state log goes through here so a failed read prints `unavailable`
 * rather than breaking a line.
 */
export function heapCounterAt(counters, index) {
    if (!Array.isArray(counters) || counters.length <= index) {
        return null;
    }

    const value = counters[index];

    return Number.isFinite(value) ? value : null;
}

export function formatHeapCounter(counter) {
    if (counter === null || counter === undefined) {
        return "unavailable";
    }

    return "0x" + counter.toString(16);
}

/**
 * `state=0x…` for a copy line: the content-cache buffer manager counter after the wave.
 * A missing snapshot adds nothing, so old and failed lines keep their shape.
 */
export function formatStepState(counters) {
    const state = heapCounterAt(counters, 3);

    if (state === null) {
        return "";
    }

    return " · state=0x" + state.toString(16);
}

/** `b0x8c000,h0x98000,p0x94000,a0x8c000` for one counter index, `-unavailable` when absent. */
export function formatWaveCounters(counterVector, index) {
    const snapshots = [["b", "before"], ["h", "held"], ["p", "pre"], ["a", "after"]];
    const parts = [];

    for (const [letter, key] of snapshots) {
        const value = heapCounterAt(counterVector ? counterVector[key] : null, index);
        const text = value === null ? "-unavailable" : "0x" + value.toString(16);

        parts.push(letter + text);
    }

    return parts.join(",");
}

function counterDelta(before, after, index) {
    const first = heapCounterAt(before, index);
    const second = heapCounterAt(after, index);

    return first === null || second === null ? null : second - first;
}

function signedHex(value) {
    return value < 0 ? "-0x" + (-value).toString(16) : "+0x" + value.toString(16);
}

/**
 * The page step between two counter snapshots. Counter 3 moves in whole pages, so a fresh
 * slab shows up as a page-sized step: three pages for the 0x600 class of a cache array, one
 * page for the 0x330 class of a path buffer. The sign is kept instead of guessing which
 * direction means "carved", and a step that is not a whole number of pages is named `none`
 * rather than rounded.
 */
function slabStep(before, after) {
    const pages = counterDelta(before, after, 3);

    if (pages === null || pages === 0 || pages % 0x1000 !== 0) {
        return "none";
    }

    return (pages > 0 ? "+" : "-") + Math.abs(pages / 0x1000) + "p";
}

/**
 * What one open cost the allocator, from the counters taken around it.
 *
 * Both deltas are `after - before`: counter 5 falls when an open consumes heap. A counter
 * that is missing prints `?`, and a step that is not a whole number of pages prints
 * `pages=none`. The absolute `state=` range closes the chain between traced spans: work
 * that no `OPEN:` line brackets still moves the absolute value, so it stays measurable by
 * difference. A snapshot without counter 3 adds no `state=` field rather than `unavailable`.
 */
export function isArrayClassSlabSignal(delta) {
    return Number.isFinite(delta) && Math.abs(delta) === 0x3000;
}

/**
 * Track depth and stop position from observed counter-3 deltas. Non-slab opens do not break
 * the event sequence; depth is the number of opens before the first signal.
 */
export function getArrayClassDrainProgress(deltas) {
    let depth = null;
    let slabEvents = 0;

    for (let index = 0; index < deltas.length; index++) {
        if (!isArrayClassSlabSignal(deltas[index])) {
            continue;
        }

        slabEvents++;

        if (depth === null) {
            depth = index;
        }

        if (slabEvents === 2) {
            return {opens: index + 1, depth, slabEvents, complete: true, verdict: "complete",
                candidateChunkIndex: 2};
        }
    }

    const verdict = slabEvents === 0 ? "no-slab-signal" : "slab-signal-incomplete";

    return {opens: deltas.length, depth, slabEvents, complete: false, verdict, candidateChunkIndex: null};
}

/** Resolve whether a drain failure blocks its caller under the selected mode. */
export function resolveDrainOutcome(mode, progress, failure) {
    if (progress?.complete) {
        return {ok: true, verdict: "complete", opens: progress.opens};
    }

    const verdict = failure || progress?.verdict || "unavailable";
    const toleratedFailures = [
        "storage-open-failed",
        "counter-unavailable",
        "no-slab-signal",
        "slab-signal-incomplete"
    ];

    const opens = Number.isInteger(progress?.opens) ? progress.opens : 0;

    return {ok: (mode === "best-effort" || mode === "transient" || mode === "held") && toleratedFailures.includes(verdict), verdict, opens};
}

function formatDrainCode(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) {
        return "unavailable";
    }

    return "0x" + (Number(value) >>> 0).toString(16);
}

/** Format the final diagnostic line for an exploratory array-class drain. */
export function formatDrainSummary(result) {
    const stateBefore = formatHeapCounter(result?.stateBefore);
    const stateAfter = formatHeapCounter(result?.stateAfter);
    const fields = [
        "DRAIN: mode=" + (result?.mode || "unavailable"),
        "opens=" + (Number.isFinite(result?.opens) ? result.opens : "unavailable"),
        "depth=" + (Number.isFinite(result?.depth) ? result.depth : "unavailable"),
        "slabs=" + (Number.isFinite(result?.slabEvents) ? result.slabEvents : "unavailable"),
        "state=" + stateBefore + "→" + stateAfter,
        "verdict=" + (result?.verdict || "unavailable"),
        "candidate-chunk=" + (Number.isInteger(result?.candidateChunkIndex)
            ? result.candidateChunkIndex : "-")
    ];

    if (Number.isInteger(result?.yielded) && result.yielded > 0) {
        fields.push("yielded=" + result.yielded);
    }

    if (result?.openError) {
        fields.push("open-error=transport " + formatDrainCode(result.openError.transport) +
            " · cmif " + formatDrainCode(result.openError.result));
    }

    if (result?.ok !== true) {
        const deltas = Array.isArray(result?.deltas) && result.deltas.length
            ? result.deltas.join(",") : "-";
        fields.push("deltas=" + deltas);
    }

    return fields.join(" · ");
}

export function formatOpenFootprint(before, after) {
    const pages = counterDelta(before, after, 3);
    const bytes = counterDelta(before, after, 5);
    const stateBefore = heapCounterAt(before, 3);
    const stateAfter = heapCounterAt(after, 3);

    let line = " · c3=" + (pages === null ? "?" : signedHex(pages)) +
        " · c5=" + (bytes === null ? "?" : signedHex(bytes)) +
        " · pages=" + slabStep(before, after);

    if (stateBefore !== null && stateAfter !== null) {
        line += " · state=" + formatHeapCounter(stateBefore) + "→" + formatHeapCounter(stateAfter);
    }

    return line;
}

/**
 * The warm-up span in absolute counters, plus the pages it moved. The absolute values say
 * which state the copy phase inherits; the page step says whether the warm-up carved a
 * fresh slab, which is the heap shaping the offset calibration depends on.
 */
export function formatWarmupLine(waves, before, after) {
    return "WARMUP: waves=" + waves +
        " · c3 " + formatHeapCounter(heapCounterAt(before, 3)) +
        "→" + formatHeapCounter(heapCounterAt(after, 3)) +
        " · c5 " + formatHeapCounter(heapCounterAt(before, 5)) +
        "→" + formatHeapCounter(heapCounterAt(after, 5)) +
        " · pages=" + slabStep(before, after);
}

/**
 * The gate input and the collateral witnesses of one wave: the `pre-release` distance,
 * the paths that moved, and the raw canary and trigger replies. Every field is already in
 * the `analyzeWave` result, so this adds no request and changes no decision.
 */
export function formatWaveOutcome(result) {
    const used = result?.preReleaseUsed;
    const changed = Array.isArray(result?.changedPaths) ? result.changedPaths : null;
    const canaryType = result?.canaryType;
    const canaryResult = result?.canaryResult;
    const trigger = result?.triggerCanonical;
    let changedText = "unavailable";

    if (changed) {
        changedText = changed.length ? changed.join(",") : "-";
    }

    let canaryText = "unavailable";

    if (Number.isFinite(canaryType)) {
        const resultText = Number.isFinite(canaryResult) ? "0x" + Number(canaryResult).toString(16) : "?";

        canaryText = Number(canaryType) + "/" + resultText;
    }

    return "pre=" + formatHeapCounter(Number.isFinite(used) ? used : null) +
        " changed=" + changedText +
        " canary=" + canaryText +
        " trigger=" + (Number.isFinite(trigger) ? "0x" + Number(trigger).toString(16) : "unavailable") +
        formatPinWaveWitness(result) +
        formatDoseSuffix(result?.dose);
}

/**
 * The dose the copy actually saw, as `live/total(chunks)`.
 *
 * A guard under-delivers its two 0x330 chunks when it queues after the trigger or finishes
 * before it, and no other gate notices: the aim keeps its ten-chunk value while the heap holds
 * eight. The suffix names the guard and when it missed, so a delay can be corrected without
 * another run.
 */
function formatDoseSuffix(dose) {
    if (!dose || !Number.isSafeInteger(dose.guardCount) || dose.guardCount <= 0) {
        return "";
    }

    const describe = (list) => list.map(entry => entry.label + "@" + Math.round(entry.atUs) + "µs");
    let text = " dose=" + dose.liveCount + "/" + dose.guardCount + "(" + dose.chunks + "ch)";

    if (dose.late?.length) {
        text += " late=" + describe(dose.late).join(",");
    }

    if (dose.gone?.length) {
        text += " gone=" + describe(dose.gone).join(",");
    }

    if (dose.unknown?.length) {
        text += " nospan=" + dose.unknown.map(entry => entry.label).join(",");
    }

    return text;
}

/**
 * What a pin wave's own timing measured, printed on the wave that produced it.
 *
 * The `Pin:` summary reports the last pin wave only, so a run whose earlier waves were
 * rejected lost their window and their round trips. Those figures are already computed: the
 * window says whether the pin fit inside the canary span, and the three W9 probes give the
 * pin's own IPC duration, which is the quantity a port has to compare with the reference.
 *
 * Pin waves only: a copy or warm-up wave creates nothing, so it has no window to report and
 * its line stays as short as it was.
 */
function formatPinWaveWitness(result) {
    const pin = result?.pinDiagnostics;

    if (pin?.created !== true) {
        return "";
    }

    let text = "";

    if (pin.windowMeasured === true && Number.isFinite(pin.endMarginUs)) {
        text += " · pin-window=" + (pin.windowOk ? "contained" : "missed") +
            "(start+" + Math.round(pin.startOffsetUs) +
            "µs, slack+" + Math.round(pin.endMarginUs) + "µs)";
    } else {
        text += " · pin-window=unmeasured";
    }

    const probes = result.w9Probes || {};
    const durations = [probes.pinUs, probes.clearUs, probes.preUs].map(value =>
        Number.isFinite(value) ? String(Math.round(value)) : "-");

    /*
     * The pin's own round trip is the figure to compare across consoles: the wave offsets are
     * identical everywhere, so a port whose pin does not fit inside the canary span differs
     * here, not in the schedule.
     */
    text += " · w9=" + durations.join("/") + "µs";

    /*
     * `shape` is a count of role spans, so its rejection names no culprit. The missing
     * roles do, and they are the difference between "the canary ran too fast" and "the
     * guard chain ran too late": both fail the same gate.
     */
    const missing = Array.isArray(result.shapeMissing) ? result.shapeMissing : [];

    if (missing.length) {
        text += " · span-missing=" + missing.join(",");
    }

    if (Number.isFinite(result.marginUsRaw)) {
        text += " · margin=" + Math.round(result.marginUsRaw) + "µs";
    }

    return text;
}

/**
 * One line per analysed wave, carrying the four counter snapshots the wave took anyway.
 * `b -> h` isolates the 59-reservation group, `h -> p` the pin and the concurrent churn,
 * `p -> a` the release: that chain is what a heap-grooming solver needs, and reading it
 * costs nothing because `analyzeWave` already captured it.
 */
export function formatWaveStateLine(stepLabel, waveIndex, accepted, rejections, counterVector, outcome) {
    let gate = "accepted";

    if (!accepted) {
        /*
         * Print every gate that failed, not the first three. `pin-window` and `pin-1st` sit
         * at the end of the `checkWindow` key order, so a truncated list hid exactly the two
         * verdicts a pin wave turns on, and a wave rejected on four gates read like a wave
         * rejected on three.
         */
        const keys = (rejections || []).slice(0, 12);
        gate = keys.length ? keys.join(",") : "rejected";

        if ((rejections || []).length > keys.length) {
            gate += ",+" + ((rejections || []).length - keys.length);
        }
    }

    const extra = outcome ? " " + outcome : "";

    /*
     * Counters 3, 4 and 9 all report the buffer manager, the heap that holds the 0x301 path
     * buffers and therefore the 0x330 slabs; only 3 was printed, so a step visible in 4 or 9
     * never reached the log. The four snapshots are already captured, so the extra fields cost
     * no IPC and no heap, only bytes.
     */
    return "WAVE STATE: step=" + stepLabel + " wave=" + waveIndex + " gate=" + gate + extra +
        " c3=" + formatWaveCounters(counterVector, 3) +
        " c4=" + formatWaveCounters(counterVector, 4) +
        " c5=" + formatWaveCounters(counterVector, 5) +
        " c9=" + formatWaveCounters(counterVector, 9);
}

/**
 * Progress marker inside one wave. A hang leaves the log at the last marker written, so
 * the four phases separate a block before any worker exists (dirty write, the 59
 * reservations) from one with eleven threads in flight, which is the dangerous case.
 */
export function formatWavePhaseLine(stepLabel, waveIndex, phase) {
    return "WAVE PHASE: step=" + stepLabel + " wave=" + waveIndex + " phase=" + phase;
}

/**
 * Canary flips over the copy waves of one attempt. The filler covers the whole span between the
 * write base and the copy position, so this counts the waves whose span reached a CacheEntry
 * type field: a span measurement, not a hazard.
 */
function formatCanaryFlipWaves(attemptState) {
    const flips = attemptState.canaryFlipWaves;
    const waves = attemptState.copyWaves;

    if (!Number.isFinite(flips) || !Number.isFinite(waves)) {
        return "-";
    }

    const text = flips + "/" + waves;
    const typeFlips = attemptState.canaryTypeFlipWaves;
    const readFails = attemptState.canaryReadFailWaves;

    if (!Number.isFinite(typeFlips) && !Number.isFinite(readFails)) {
        return text;
    }

    return text +
        " type=" + (Number.isFinite(typeFlips) ? typeFlips : "-") +
        " readfail=" + (Number.isFinite(readFails) ? readFails : "-");
}

/**
 * One line per attempt: the heap state at three points, the measured geometry and the
 * verdict. Collected over several launches it becomes the table that says which starting
 * state can still install an alias, and which of the three size constants moved.
 */
export function formatAttemptStateLine(attemptState, attemptNumber) {
    const aliasState = attemptState.aliasReadbackState || "none";
    const pinCost = Number.isFinite(attemptState.pinCost) ? attemptState.pinCost : "-";
    const groupDelta = Number.isFinite(attemptState.copyGroupDelta)
        ? "0x" + attemptState.copyGroupDelta.toString(16) : "-";

    return "ATTEMPT STATE: attempt=" + (attemptNumber || 0) +
        " warmup=" + (attemptState.warmupWaves || 0) +
        " marker=" + (Number.isSafeInteger(attemptState.markerOffset)
        ? "0x" + attemptState.markerOffset.toString(16) : "-") +
        " trigger=" + (Number.isSafeInteger(attemptState.triggerDelayUs)
        ? attemptState.triggerDelayUs + "µs" : "-") +
        " start=" + formatHeapCounter(heapCounterAt(attemptState.baselineVector, 3)) +
        " before-alias=" + formatHeapCounter(heapCounterAt(attemptState.aliasEntryState, 3)) +
        " end=" + formatHeapCounter(heapCounterAt(attemptState.copyEndState, 3)) +
        " alias=" + aliasState +
        " miss=" + (attemptState.aliasReadbackMiss || "-") +
        " canary=" + formatCanaryFlipWaves(attemptState) +
        " pinCost=" + pinCost +
        " group=" + groupDelta +
        " steps=" + (attemptState.aliasStepsCompleted || 0) +
        " waves=" + (attemptState.attemptWaves || 0) +
        formatShotRungSuffix(attemptState.shotRung);
}

/**
 * The safe shot rung this attempt fired, when the plan is armed. One token so a whole
 * campaign's aims stay greppable next to the verdict they produced.
 */
function formatShotRungSuffix(shotRung) {
    if (!shotRung || !Number.isSafeInteger(shotRung.aim)) {
        return "";
    }

    return " shot=run" + shotRung.runPages + "/" + shotRung.guardCount + "g/0x" +
        shotRung.aim.toString(16);
}

/**
 * The page step between two snapshots as a short token: `0p` when nothing moved, `?` when
 * a vector is missing or the step is not a whole number of pages. `slabStep` folds those
 * three cases into `none`, which is right for an open trace that already prints `c3=` and
 * wrong here, where the page step is the whole point of the field.
 */
function formatPageStep(before, after) {
    const step = slabStep(before, after);

    if (step !== "none") {
        return step;
    }

    return counterDelta(before, after, 3) === 0 ? "0p" : "?";
}

/**
 * Name the shape of the two page steps taken before the copy phase. A run that has to
 * carve fresh slabs for both opens is the one that misses; a run that reuses a block for
 * at least one of them is the one that lands. `?` keeps a missing vector from reading as
 * a reuse.
 */
function formatCarveShape(candidatePages, slotsPages) {
    const carved = [candidatePages, slotsPages].map(token => {
        if (token === "?") {
            return null;
        }

        return token !== "0p";
    });

    if (carved.includes(null)) {
        return "?";
    }

    const count = carved.filter(Boolean).length;

    if (count === 2) {
        return "both";
    }

    return count === 1 ? "one" : "none";
}

/**
 * One line per attempt: the heap signature that separates an attempt which installs the
 * alias from one that writes outside the array, on a single greppable row.
 *
 * The wave gates measure the reply timeline, and every one of them passes on attempts that
 * then miss: the content cache's pool state is what moves, and no gate reads it. This line
 * formats vectors that are already captured, so it adds no IPC, no `cmd 1009` read and no
 * wave. It is emitted with the attempt state, after cleanup, never inside a wave window.
 *
 * @param {object} attemptState Attempt record; reads `baselineVector`, `aliasEntryState`,
 *     `copyEndState`, `pinStateAfter`, `candidateOpenCounters`, `baselinesOpenCounters`,
 *     `aliasReadbackState` and `aliasReadbackMiss`.
 * @returns {string} The `REGIME:` line.
 */
export function formatRegimeLine(attemptState) {
    const state = attemptState || {};
    const candidate = state.candidateOpenCounters || null;
    const slots = state.baselinesOpenCounters || null;
    const candidatePages = candidate ? formatPageStep(candidate.before, candidate.after) : "?";
    const slotsPages = slots ? formatPageStep(slots.before, slots.after) : "?";

    return "REGIME: start=" + formatHeapCounter(heapCounterAt(state.baselineVector, 3)) +
        " before=" + formatHeapCounter(heapCounterAt(state.aliasEntryState, 3)) +
        " end=" + formatHeapCounter(heapCounterAt(state.copyEndState, 3)) +
        " pin=" + formatHeapCounter(heapCounterAt(state.pinStateAfter, 3)) +
        " · pages: candidate=" + candidatePages + " slots=" + slotsPages +
        " · carve=" + formatCarveShape(candidatePages, slotsPages) +
        " · alias=" + (state.aliasReadbackState || "none") +
        " miss=" + (state.aliasReadbackMiss || "-");
}

/**
 * One line per attempt: how many storage reads came back with an SFCO reply header.
 * The check is observation only, so a non-zero `missing` names the last read without
 * changing a decision.
 */
export function formatStorageReadProtocol(stats) {
    const attempts = Number(stats?.attempts) || 0;
    const replies = Number(stats?.replies) || 0;
    const sfco = Number(stats?.sfco) || 0;
    const missing = Number(stats?.missing) || 0;
    const transport = Number(stats?.transport) || 0;
    let line = "IPC PROTOCOL: attempts=" + attempts + " · replies=" + replies +
        " · sfco=" + sfco + " · missing=" + missing + " · transport=" + transport;

    if (missing > 0) {
        line += " · last=handle=0x" + (Number(stats.lastHandle) >>> 0).toString(16) +
            " offset=0x" + (Number(stats.lastOffset) >>> 0).toString(16) +
            " size=0x" + (Number(stats.lastSize) >>> 0).toString(16) +
            " magic=0x" + (Number(stats.lastMagic) >>> 0).toString(16);
    }

    return line;
}

export function formatCode(value) {
    if (value === null || value === undefined) {
        return "n/a";
    }

    return "0x" + (Number(value) >>> 0).toString(16).padStart(8, "0");
}

/**
 * One line for a cache groom: the fill and invalidate deltas, or the first failure.
 * A skipped groom returns null, so the caller can log unconditionally.
 */
export function formatGroomMessage(result) {
    if (!result || result.skipped) {
        return null;
    }

    if (!result.ok && result.error === "fill-failed") {
        const total = result.requested ?? (result.plan ? result.plan.count : 0);

        return "GROOM: fill failed at block " + (result.block + 1) + "/" + total +
            " error=" + formatCode(result.result) +
            " · handle-closed=1 · continuing without the groom";
    }

    if (!result.ok) {
        return "GROOM: " + result.error +
            " result=" + formatCode(result.result) +
            " · handle-closed=1 · continuing without the groom";
    }

    const plan = result.plan;
    const before = result.before;
    const afterFill = result.afterFill;
    const afterInvalidate = result.afterInvalidate;
    const invalidation = result.invalidation || {};

    return "GROOM: blocks=" + (result.requested ?? plan.count) + "/" + plan.count +
        " · size=" + formatHeapCounter(plan.range.size) +
        " · fill c3=" + formatHeapCounter(heapCounterAt(before, 3)) +
        "→" + formatHeapCounter(heapCounterAt(afterFill, 3)) +
        " c5=" + formatHeapCounter(heapCounterAt(before, 5)) +
        "→" + formatHeapCounter(heapCounterAt(afterFill, 5)) +
        " · invalidate c3=" + formatHeapCounter(heapCounterAt(afterFill, 3)) +
        "→" + formatHeapCounter(heapCounterAt(afterInvalidate, 3)) +
        " result=" + formatCode(invalidation.error) +
        " transport=" + formatCode(invalidation.transport) +
        " · handle-closed=1";
}

function seconds(ms) {
    return (ms / 1000).toFixed(1) + "s";
}

// ----- Simple formatters -----

/** One-line reason and detail suffix appended to a failed step result. */
export function formatFailureSuffix(result) {
    if (!result?.failureReason) {
        return "";
    }

    return " (reason=" + result.failureReason +
        (result.failureDetail ? "; detail=" + result.failureDetail : "") + ")";
}

/** Elapsed time, formatted as the suffix of the alias status line. */
export function formatAliasTiming(elapsedMs) {
    return " (elapsed " + seconds(elapsedMs) + ")";
}

// ----- Address qualification -----

/** The root-stage split is complete only when the identity helper measured all of it. */
function hasCompleteRootTiming(profile) {
    return Number.isFinite(profile.rootClear) &&
        Number.isFinite(profile.rootRead) &&
        Number.isFinite(profile.rootScan) &&
        Number.isFinite(profile.rootLookup) &&
        Number.isFinite(profile.rootChunksRead) &&
        Number.isFinite(profile.rootWordReads);
}

/**
 * Root-stage split, measured by the identity helper and accumulated in the timing profile:
 * the chunk-buffer clears, the aliased IStorage::Read calls, the in-buffer scans, and the
 * domain-table lookup. The stage total alone cannot say whether a slow scan comes from the
 * reads or from the scanning, and that split decides where any future speed-up belongs.
 * Empty when the profile never collected the pieces.
 */
function formatRootTimingSplit(profile) {
    if (!hasCompleteRootTiming(profile)) {
        return "";
    }

    return " · split clear=" + seconds(profile.rootClear) +
        " read=" + seconds(profile.rootRead) +
        " scan=" + seconds(profile.rootScan) +
        " lookup=" + seconds(profile.rootLookup) +
        " · chunks=" + profile.rootChunksRead +
        " · reads=" + profile.rootWordReads;
}

/** One verbose line per measured address-qualification stage. */
export function formatAddressResults(address, elapsedMs) {
    const p = address.timingProfile || {};
    const addressReads = p.addressReads || 0;
    const metadata = p.metadata || 0;
    const pages = p.pages || 0;
    const root = p.root || 0;
    const period = p.period || 0;

    const addressStatus = address.addressReadVerified ? "passed" : "rejected";
    let aliasStatus;

    if (address.addressAliasRequalified === null) {
        aliasStatus = "not run";
    } else if (address.addressAliasRequalified) {
        aliasStatus = "passed";
    } else {
        aliasStatus = "failed";
    }

    let periodStatus;

    if (address.bucketPeriodQualified === null) {
        periodStatus = "not run";
    } else if (address.bucketPeriodQualified) {
        periodStatus = "passed";
    } else {
        periodStatus = "failed";
    }

    let rootStatus;

    if (address.rootStageVerified) {
        rootStatus = "verified";
    } else if (address.addressReadVerified) {
        rootStatus = "not verified";
    } else {
        rootStatus = "not checked";
    }

    const failureParts = [];

    if (address.addressFailureReason) {
        failureParts.push("; reason=" +
            address.addressFailureReason.replace(/-/g, " "));
    }

    if (address.addressFailureDetail) {
        failureParts.push("; detail=" + address.addressFailureDetail);
    }

    if (address.storageSizeError !== null) {
        failureParts.push("; storageSizeError=" +
            formatCode(address.storageSizeError));
    }

    const failureInfo = failureParts.join("");

    return [
        "Address: " + addressStatus + " · candidates=" + address.addressCandidatesTested + " · valid plans=" + address.validAddressPlans +
            " · alias=" + aliasStatus + " · bucket period=" + periodStatus + " · " + seconds(addressReads + period) +
            failureInfo,

        "Metadata: anchors=" + address.metadataAnchorChecks + " · pages=" + address.metadataPageChecks +
            " · probes=" + address.metadataPageProbes + " · " + seconds(metadata + pages),

        "FSP root: " + rootStatus + " · candidates=" + address.rootCandidateScans +
            " · PID=" + (address.rootPidRead ? "read" : "not read") + " · scan=" + seconds(root) +
            formatRootTimingSplit(p) + " · total=" + seconds(elapsedMs)
    ];
}

// ----- Alias result -----

/** Full copy-wave summary for a single alias installation. */
export function formatAliasResult(alias) {
    const stepsExpected = alias.copyStepsExpected || 7;

    if (alias.aliasInstalled) {
        return "Cache alias installed · " + alias.copyStepsCompleted + "/" + stepsExpected +
            " steps · " + alias.copyWavesTotal + " total copy waves.";
    }

    const failureEntries = Object.entries(alias.copyFailureCounts || {})
        .sort((a, b) => b[1] - a[1]);
    const dominantFailure = failureEntries.length
        ? failureEntries[0][0]
        : (alias.copyFailureReason || "unknown");
    const reasons = failureEntries
        .slice(0, 2)
        .map(([reason, count]) => reason.replace(/-/g, " ") + " " + count)
        .join(", ") || "none";

    const failedSteps = (alias.copyStepFailures || []).map(step =>
        step.step + " (" + step.reason.replace(/-/g, " ") + ", " + step.attempts + " tries)")
        .join(",") || "none";

    return "Cache alias rejected · " + alias.copyStepsCompleted + "/" + stepsExpected +
        " steps · " + alias.copyWavesTotal + " total copy waves · workers=" +
        (alias.workerStateSafe ? "safe" : "unsafe") + " · most frequent rejection=" + dominantFailure.replace(/-/g, " ") +
        " · frequent failures=" + reasons + " · failed steps=" + failedSteps + ".";
}

/**
 * One line for the copy-header hunt, run only when the readback missed.
 *
 * A hit names the block and the byte inside it, plus the distance to the marker in bytes
 * and in descriptor slots; that distance is the calibration the miss could not give. A miss
 * names the window that was actually scanned, so an absent header reads as a measurement
 * over ten blocks instead of a silence.
 *
 * The label names the handle the hunt ran through: the candidate keeps the default, and the
 * held drains pass their own so one console log tells the pages apart.
 */
export function formatAliasPrefixProbe(result, label = "ALIAS PREFIX") {
    if (!result) {
        return label + ": probe did not run";
    }

    if (result.found) {
        let descriptors;

        if (Number.isInteger(result.descriptors)) {
            descriptors = signedHex(result.descriptors);
        } else {
            descriptors = "unaligned";
        }

        return label + ": found · block=" + result.block +
            " · offset=0x" + Number(result.offset).toString(16) +
            " · delta=" + signedHex(result.delta) +
            " · descriptors=" + descriptors +
            " · bytes=" + result.bytes;
    }

    if (result.reason === "read-failed") {
        return label + ": read-failed · block=" + result.block + "/" + result.blocks +
            " · error=" + formatCode(result.error);
    }

    return label + ": absent · blocks=" + (result.scanned ?? 0) + "/" + (result.blocks ?? 0);
}


// ----- Promotion result -----

/** Name the prerequisite that blocks promotion. It only labels the reason; it never decides whether promotion runs. */
export function promotionSkipReason(address, handles) {
    if (!address.addressReadVerified) {
        return "address-read-not-qualified";
    }

    if (!address.rootStageVerified) {
        return "root-identity-not-verified";
    }

    if (!address.verifiedIdentityTargets) {
        return "identity-targets-unavailable";
    }

    if (!handles.domainSession) {
        return "domain-session-unavailable";
    }

    if (!handles.candidateHandle) {
        return "candidate-storage-unavailable";
    }

    if (!address.addressPlan) {
        return "address-plan-unavailable";
    }

    return "promotion-precondition-failed";
}

function getPromotionPidStatus(promotion, outcome) {
    if (outcome?.promoted) {
        return "verified";
    }

    if (promotion.promotionAttempted) {
        return "failed";
    }

    return "skipped";
}

function getPromotionUserFsStatus(promotion, outcome) {
    if (!promotion.promotionAttempted || !outcome?.promoted) {
        return "not attempted";
    }

    if (outcome.openedUserFs) {
        return "opened";
    }

    return "failed";
}

function getPromotionListingStatus(outcome) {
    if (!outcome?.promoted || !outcome.openedUserFs) {
        return "not attempted";
    }

    if (outcome.listedUserRoot) {
        return "read";
    }

    return "failed";
}

function getPromotionRestoreStatus(promotion) {
    if (!promotion.promotionAttempted) {
        return "not needed";
    }

    if (promotion.promotionRestored) {
        return "verified";
    }

    /* A retained promotion keeps the elevated session on purpose; nothing was restored. */
    if (promotion.promotionRetained) {
        return "retained";
    }

    return "failed";
}

/** Promotion report: PID state, User access, the directory listing and the restore state. */
export function formatPromotionResult(promotion, address, handles) {
    const outcome = promotion.promotionOutcome;

    if (outcome?.prePromotionMode) {
        const checkStatus = outcome.prePromotionVerified ? "passed" : "incomplete";
        const identityStatus = promotion.promotionRestored ? "verified" : "unverified";
        let message = "Pre-promotion checks " + checkStatus +
            "; PID writes=none; User access=untested; identity snapshot=" + identityStatus;

        if (outcome.error) {
            message += "; reason=" + outcome.error;
        }

        return message;
    }

    const pidStatus = getPromotionPidStatus(promotion, outcome);
    const userFsStatus = getPromotionUserFsStatus(promotion, outcome);
    const listingStatus = getPromotionListingStatus(outcome);
    const restoreStatus = getPromotionRestoreStatus(promotion);

    let msg = "PID fields " + pidStatus + "; User filesystem " + userFsStatus + "; root listing " + listingStatus;

    if (outcome?.listedUserRoot) {
        msg += "(" + outcome.listCount + " entries)";
    }

    msg += "; restore=" + restoreStatus;

    if (!promotion.promotionAttempted) {
        msg += "; reason=" +
            promotionSkipReason(address, handles).replace(/-/g, " ");
    }

    if (outcome?.error) {
        msg += "; reason=" + outcome.error;
    }

    if (outcome && !promotion.promotionRestored &&
        outcome.restoreFailureDetails?.length) {
        msg += "; restoreFailures={" +
            outcome.restoreFailureDetails.join(",") + "}";
    }

    if (outcome?.openedUserFs && !outcome.listedUserRoot) {
        msg += "; listError=" + formatCode(outcome.listResult) + "; listTransport=" + formatCode(outcome.listTransport) +
            "; entriesRead=" + outcome.listEntriesRead;
    }

    if (promotion.promotionAttempted && outcome?.promoted &&
        !outcome?.openedUserFs) {
        msg += "; openError=" + outcome.error + "; transport=" + formatCode(outcome.openTransport) +
            "; result=" + formatCode(outcome.openResult) + "; objects=" + outcome.openObjects;
    }

    if (outcome?.fsCloseResult !== undefined &&
        outcome?.fsCloseResult !== 0) {
        msg += "; UserFS-closeError=" + formatCode(outcome.fsCloseResult);
    }

    return msg;
}


// ----- Cleanup and retirement -----

/** One cleanup verdict line: what was deleted, committed and closed. */
export function formatCleanupResult(cleanup, workerStateSafe) {
    const counts = "handlesClosed=" + cleanup.handlesClosed + "/" + cleanup.expectedHandles;

    if (cleanup.cleanupVerified) {
        return "Cleanup complete (" + counts + ").";
    }

    if (cleanup.skipped) {
        return "Cleanup skipped (worker state " +
            (workerStateSafe ? "safe" : "unsafe") + "; reason=" +
            (cleanup.skipReason || "unknown").replace(/-/g, " ") + "; " + counts + ").";
    }

    return "Cleanup failed (" + counts + "; deleteTransport=" + formatCode(cleanup.deleteTransport) +
        "; deleteResult=" + formatCode(cleanup.deleteResult) + "; commitTransport=" + formatCode(cleanup.commitTransport) +
        "; commitResult=" + formatCode(cleanup.commitResult) + "; closeErrors=" +
            ((cleanup.closeErrors || []).join(",") || "none") + "; errors=" +
            ((cleanup.errors || []).join(",") || "none") + ").";
}

/** One retirement verdict line: cache state, endpoint state and the handle left open. */
export function formatRetirementResult(retired) {
    if (retired?.failureReason ===
        "candidate-cache-invalidation-unconfirmed") {
        return "Candidate cache invalidation was not confirmed; candidate storage remains open.";
    }

    if (retired?.failureReason ===
        "candidate-cache-verification-unconfirmed") {
        return "Candidate cache readback was not confirmed; cache state remains unconfirmed.";
    }

    if (!retired?.ok || retired?.failureReason) {
        return "Endpoint retirement or close failed (reason=" +
            (retired?.failureReason || "cleanup-safety-not-verified") + "; close=" + formatCode(retired?.candidateCloseResult) + ").";
    }

    if (retired.addressCopy?.candidateCacheVerification ===
        "fresh-readback-original") {
        return "Candidate cache readback passed on a fresh storage; candidate storage closed.";
    }

    if (retired.candidateCacheRetired) {
        return "Candidate cache retired and candidate storage closed.";
    }

    if (!retired.candidateHandle) {
        return "Endpoint retirement was not needed; candidate storage closed.";
    }

    return "Endpoint retirement is incomplete; candidate storage remains open.";
}
