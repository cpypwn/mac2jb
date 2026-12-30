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
 * Coarse bucket of the counter-3 level: the 2026-12 corpus tracked sweep fertility against
 * `before-alias`, with the region at or above 0x1c0000 mostly fertile (32/36 FOUND), the
 * 0x80000..0x1c0000 middle split (5/10) and the low region mostly fertile too (59/82).
 * Observation only: no decision reads it.
 */
export function formatCounter3Band(counter) {
    if (counter === null || counter === undefined) {
        return "unavailable";
    }

    if (counter >= 0x1c0000) {
        return "high";
    }

    if (counter >= 0x80000) {
        return "mid";
    }

    return "low";
}

/**
 * `state=0x…` for a copy line: the content-cache buffer manager counter after the wave.
 * A missing snapshot adds nothing.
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
 * The non-zero slots of one snapshot as `c0=0x… c3=0x…`, in index order. The counter lines
 * used to print only c3/c5/c7/c9; the full vector is what could tell an anchor slab carved
 * from the front apart from one served out of an existing bin-3 block.
 */
export function formatCounterVector(counters) {
    if (!Array.isArray(counters)) {
        return "unavailable";
    }

    const tokens = [];

    for (let index = 0; index < counters.length; index++) {
        const value = heapCounterAt(counters, index);

        if (value === null) {
            return "unavailable";
        }

        if (value !== 0) {
            tokens.push("c" + index + "=0x" + value.toString(16));
        }
    }

    return tokens.length ? tokens.join(" ") : "zero";
}

/**
 * Every slot that moved between two snapshots as `cN=+0x…`, in index order, or `none`. The
 * per-open footprint prints c3 and c5 alone; this delta is the full sixteen-slot answer.
 */
export function formatCounterDeltaVector(before, after) {
    if (!Array.isArray(before) || !Array.isArray(after)) {
        return "unavailable";
    }

    const tokens = [];
    const count = Math.max(before.length, after.length);

    for (let index = 0; index < count; index++) {
        const delta = counterDelta(before, after, index);

        if (delta === null || delta === 0) {
            continue;
        }

        tokens.push("c" + index + "=" + signedHex(delta));
    }

    return tokens.length ? tokens.join(" ") : "none";
}

/**
 * One absolute counter snapshot for the post-copy trace: c3/c5/c7/c9 name the buffer manager,
 * the expHeap and the bufferPool at a stage boundary. The caller reads the vector once; this
 * formatter stays pure and prints `unavailable` for a failed read.
 */
export function formatHeapTraceLine(label, counters) {
    return "HEAP TRACE: " + String(label || "unknown") +
        " · c3=" + formatHeapCounter(heapCounterAt(counters, 3)) +
        " · c5=" + formatHeapCounter(heapCounterAt(counters, 5)) +
        " · c7=" + formatHeapCounter(heapCounterAt(counters, 6)) +
        " · c9=" + formatHeapCounter(heapCounterAt(counters, 9));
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

    line += " · delta=" + formatCounterDeltaVector(before, after);

    return line;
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
 * What a pin wave's own timing measured, printed on the wave that produced it: whether the pin
 * fit inside the canary span, and the three W9 probes that give the pin's own IPC duration, the
 * quantity a port compares with the reference. Pin waves only; a copy or warm-up wave has no
 * window to report.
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
     * here, not in the wave layout.
     */
    text += " · w9=" + durations.join("/") + "µs";

    /* The commit span is read from the W0 frame ticks already captured with the wave. */
    const commitUs = result?.roleTimings?.commit?.durationUs;

    if (Number.isFinite(commitUs)) {
        text += " · w0=" + Math.round(commitUs) + "µs";
    }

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
 * `p -> a` the release.
 */
export function formatWaveStateLine(stepLabel, waveIndex, accepted, rejections, counterVector, outcome) {
    let gate = "accepted";

    if (!accepted) {
        /*
         * Print every gate that failed: `pin-window` and `pin-1st` sit at the end of the
         * `checkWindow` key order, so a short list would hide the two verdicts a pin wave turns on.
         */
        const keys = (rejections || []).slice(0, 12);
        gate = keys.length ? keys.join(",") : "rejected";

        if ((rejections || []).length > keys.length) {
            gate += ",+" + ((rejections || []).length - keys.length);
        }
    }

    const extra = outcome ? " " + outcome : "";

    /*
     * Counters 3 and 9 report the buffer manager, 4 the manager peak, 5 the expHeap and 6 the
     * bufferPool. The four snapshots are already captured, so the extra fields cost no IPC and
     * no heap, only bytes. Counter 6 makes a pool drop visible at the wave itself instead of
     * only at the next attempt's baseline (the 0x5afa10 -> 0x5af810 family).
     */
    return "WAVE STATE: step=" + stepLabel + " wave=" + waveIndex + " gate=" + gate + extra +
        " c3=" + formatWaveCounters(counterVector, 3) +
        " c4=" + formatWaveCounters(counterVector, 4) +
        " c5=" + formatWaveCounters(counterVector, 5) +
        " c7=" + formatWaveCounters(counterVector, 6) +
        " c9=" + formatWaveCounters(counterVector, 9);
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
        " c3band=" + formatCounter3Band(heapCounterAt(attemptState.aliasEntryState, 3)) +
        " end=" + formatHeapCounter(heapCounterAt(attemptState.copyEndState, 3)) +
        " alias=" + aliasState +
        (attemptState.aliasSwapTarget ? " swap=" + attemptState.aliasSwapTarget : "") +
        " miss=" + (attemptState.aliasReadbackMiss || "-") +
        " canary=" + formatCanaryFlipWaves(attemptState) +
        " pinCost=" + pinCost +
        " group=" + groupDelta +
        " steps=" + (attemptState.aliasStepsCompleted || 0) +
        " waves=" + (attemptState.attemptWaves || 0) +
        formatBurstSuffix(attemptState.burstPages);
}

/** The class-2 pages this attempt held: the burst names the run size the aim was tried on. */
function formatBurstSuffix(burstPages) {
    if (!Number.isSafeInteger(burstPages) || burstPages < 0) {
        return "";
    }

    return " burst=" + burstPages;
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
        (state.aliasSwapTarget ? " swap=" + state.aliasSwapTarget : "") +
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
 * Root-stage split, measured by the identity helper and accumulated in the timing profile: the
 * chunk-buffer clears, the aliased IStorage::Read calls, the in-buffer scans, and the domain-table
 * lookup. The split decides whether a slow stage comes from the reads or from the scanning. Empty
 * when the profile never collected the pieces.
 */
function formatRootTimingSplit(profile) {
    if (!hasCompleteRootTiming(profile)) {
        return "";
    }

    const path = profile.rootCapturePath ? " path=" + profile.rootCapturePath : "";
    const measured = Number.isFinite(profile.rootTailMs) || Number.isFinite(profile.rootViewMs);
    const phases = measured
        ? " · phases tail=" + seconds(profile.rootTailMs || 0) + " view=" + seconds(profile.rootViewMs || 0)
        : "";

    return " · split clear=" + seconds(profile.rootClear) +
        " read=" + seconds(profile.rootRead) +
        " scan=" + seconds(profile.rootScan) +
        " lookup=" + seconds(profile.rootLookup) +
        " · chunks=" + profile.rootChunksRead +
        " · reads=" + profile.rootWordReads +
        path + phases;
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

        "Metadata: checks=" + address.metadataAnchorChecks + " · pages=" + address.metadataPageChecks +
            " · probes=" + address.metadataPageProbes + " · " + seconds(metadata + pages),

        "FSP root: " + rootStatus + " · candidates=" + address.rootCandidateScans +
            " · PID=" + (address.rootPidRead ? "read" : "not read") + " · scan=" + seconds(root) +
            formatRootTimingSplit(p) + " · total=" + seconds(elapsedMs)
    ];
}

// ----- Alias result -----

/**
 * The one line normal mode prints for the cache installation. A successful copy plan proves
 * only that its gates passed, not that the alias exists: the readback is that proof, so this
 * formatter stays silent on `aliasInstalled` and lets the readback verdict speak. The rejected
 * form names the reason without the per-step histogram, which stays on the verbose line.
 */
export function formatAliasInstallResult(alias) {
    if (alias?.aliasInstalled) {
        return "";
    }

    const stepsExpected = Number.isInteger(alias?.copyStepsExpected)
        ? alias.copyStepsExpected
        : 7;
    const stepsCompleted = alias?.copyStepsCompleted || 0;
    const waves = alias?.copyWavesTotal || 0;
    const reason = (alias?.copyFailureReason || "unknown").replace(/-/g, " ");

    return "Cache alias rejected · " + stepsCompleted + "/" + stepsExpected +
        " steps · " + waves + " total copy waves · reason=" + reason + ".";
}

/**
 * The normal-mode line for the class-page burst phase.
 *
 * A burst that reached its target is the geometry the copy plan assumes. A target of zero means
 * the arm asked for no page at all. A partial alignment already printed its own refusal and
 * alignment count, so this summary stays silent instead of claiming a success it cannot describe.
 * The pages are released before a rejected alias returns, so the line reports how many the burst
 * aligned rather than claiming they are still held.
 */
export function formatClassPageBurstSummary(target, held) {
    if (!Number.isInteger(target) || target <= 0) {
        return "CLASS PAGE: target=0 · no burst requested.";
    }

    if (!Number.isInteger(held) || held !== target) {
        return "";
    }

    return "CLASS PAGE: burst aligned · pages=" + held + ".";
}

/** The normal readback verdict, phrased as a result rather than an internal state. */
export function formatAliasReadbackVerdict(readback) {
    const state = readback?.state;

    if (state === "aliased") {
        return "CACHE ALIAS CONFIRMED: READBACK MATCHED THE COPIED DATA.";
    }

    if (state === "original") {
        return "Cache alias not confirmed: readback matched the original data.";
    }

    if (state === "displaced") {
        return "Cache alias readback=displaced";
    }

    return "Cache alias readback=failed";
}

/**
 * One aggregate line for a run that ended on a failed attempt. Success and a user stop return an
 * empty string, so the caller can emit the line unconditionally after the loop; the same applies
 * when there is no attempt to summarize.
 *
 * @param {object} runTotals Counters accumulated over the run (`aliasAttempts`, `aliasConfirmed`,
 *     `aliasOriginal`, `aliasDisplaced`, `aliasReadbackFailed`, `addressAttempts`, `addressQualified`,
 *     `pidPromotionVerified`).
 * @param {object} lastAttempt Attempt state of the last `runTrackedAttempt`, or null.
 * @param {number} attempts Number of attempts the loop ran.
 * @returns {string} The summary line, or an empty string.
 */
export function formatRunFailureSummary(runTotals, lastAttempt, attempts) {
    if (!lastAttempt || lastAttempt.permissionProven === true || lastAttempt.stoppedByUser === true) {
        return "";
    }

    const totals = runTotals || {};
    const attemptCount = Number.isSafeInteger(attempts) && attempts > 0
        ? attempts
        : Number(totals.aliasAttempts) || 0;
    const readbacks = [];

    if (totals.aliasConfirmed) {
        readbacks.push("aliased=" + totals.aliasConfirmed);
    }

    if (totals.aliasOriginal) {
        readbacks.push("original=" + totals.aliasOriginal);
    }

    if (totals.aliasDisplaced) {
        readbacks.push("displaced=" + totals.aliasDisplaced);
    }

    if (totals.aliasReadbackFailed) {
        readbacks.push("failed=" + totals.aliasReadbackFailed);
    }

    /*
     * A copy phase that ran without a verdict stopped before the readback; a phase that never
     * ran did not reach it. The distinction keeps "no readback" from reading as a hit.
     */
    let readbackSummary;

    if (readbacks.length) {
        readbackSummary = readbacks.join(" ");
    } else if (lastAttempt.aliasAttempted === true) {
        readbackSummary = "not completed";
    } else {
        readbackSummary = "not reached";
    }

    /*
     * The address verdict spans every attempt, not just the last one: an earlier attempt can
     * qualify the plan while the final one fails before reaching the stage again. The reason
     * suffix only makes sense when the last attempt is the check it describes.
     */
    const addressAttempts = Number(totals.addressAttempts) || 0;
    const addressQualified = Number(totals.addressQualified) || 0;
    let addressSummary;

    if (addressAttempts === 0) {
        addressSummary = "not reached";
    } else {
        let reasonSuffix = "";

        if (lastAttempt.addressAttempted === true && lastAttempt.addressQualified !== true &&
            lastAttempt.addressFailureReason) {
            reasonSuffix = " (" + String(lastAttempt.addressFailureReason).replace(/-/g, " ") + ")";
        }

        const checks = addressQualified + "/" + addressAttempts + " checks";

        if (addressQualified > 0) {
            addressSummary = "verified in " + checks + reasonSuffix;
        } else {
            addressSummary = "not verified in " + checks + reasonSuffix;
        }
    }

    let summary = "Run failed after " + attemptCount + " attempts · alias readbacks: " +
        readbackSummary + " · memory address: " + addressSummary;

    if ((Number(totals.pidPromotionVerified) || 0) > 0) {
        summary += " · PID promotion verified, user storage access not verified";
    }

    return summary + ".";
}

/**
 * Full copy-wave summary for a single alias installation, printed only in verbose mode.
 *
 * The label names what the copy plan proved: its steps completed. It cannot claim an alias before
 * the readback, so both the accepted and the rejected form say "copy plan" instead. The accepted
 * prefix stays compatible with tools/analyse-runs.mjs.
 */
export function formatAliasResult(alias) {
    const stepsExpected = alias.copyStepsExpected || 7;

    if (alias.aliasInstalled) {
        return "Cache copy plan complete · " + alias.copyStepsCompleted + "/" + stepsExpected +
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

    const failedSteps = (alias.copyStepFailures || []).map(step => {
        const groupAttempts = Number(step.groupAttempts) || 0;
        const waveAttempts = Number(step.attempts) || 0;
        const groupSuffix = groupAttempts > waveAttempts
            ? ", " + groupAttempts + " group tries" : "";

        return step.step + " (" + step.reason.replace(/-/g, " ") + ", " + step.attempts +
            " tries" + groupSuffix + ")";
    }).join(",") || "none";

    return "Cache copy plan rejected · " + alias.copyStepsCompleted + "/" + stepsExpected +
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

/** PID summary line normal mode prints, separate from the User storage test. */
export function formatPromotionPidSummary(outcome, promotionAttempted) {
    if (outcome?.promoted) {
        return "PID fields: verified.";
    }

    if (!promotionAttempted) {
        return "PID fields: not verified (promotion not attempted).";
    }

    return "PID fields: not verified.";
}

/** User storage test result: passed, failed, or not run. */
export function formatPromotionUserTestSummary(outcome, promotionAttempted) {
    if (!promotionAttempted || !outcome?.promoted) {
        return "User storage test: not run.";
    }

    if (outcome?.userStorageTestPassed) {
        return "User storage test: passed.";
    }

    return "User storage test: failed.";
}

/** Promotion report: PID state, User access, the directory listing and the restore state. */
export function formatPromotionResult(promotion, address, handles) {
    const outcome = promotion.promotionOutcome;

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

/** A swapped storage is already named `storage`; the other labels need the noun suffix. */
function formatRetirementStorageTail(handleLabel) {
    if (handleLabel === "storage") {
        return "storage";
    }

    return handleLabel + " storage";
}

/** One retirement verdict line: cache state, endpoint state and the handle left open. */
export function formatRetirementResult(retired, handleLabel = "candidate") {
    const label = capitalizeLabel(handleLabel);
    const storageTail = formatRetirementStorageTail(handleLabel);

    if (retired?.failureReason ===
        "candidate-cache-invalidation-unconfirmed") {
        return label + " cache invalidation was not confirmed; " + storageTail + " remains open.";
    }

    if (retired?.failureReason ===
        "candidate-cache-verification-unconfirmed") {
        return label + " cache readback was not confirmed; cache state remains unconfirmed.";
    }

    if (!retired?.ok || retired?.failureReason) {
        return "Endpoint retirement or close failed (reason=" +
            (retired?.failureReason || "cleanup-safety-not-verified") + "; close=" + formatCode(retired?.candidateCloseResult) + ").";
    }

    if (retired.addressCopy?.candidateCacheVerification ===
        "fresh-readback-original") {
        return label + " cache readback passed on a fresh storage; " + storageTail + " closed.";
    }

    if (retired.candidateCacheRetired) {
        return label + " cache retired and " + storageTail + " closed.";
    }

    if (!retired.candidateHandle) {
        return "Endpoint retirement was not needed; " + storageTail + " closed.";
    }

    return "Endpoint retirement is incomplete; " + storageTail + " remains open.";
}

/**
 * Name the storage that carries the alias. Without a swap it is the candidate; after a swap the
 * header lives on the pin, an absorber or the primary storage, and the retirement and status
 * lines say so instead of naming the handle the swap already closed.
 */
export function aliasStorageLabel(attemptState) {
    if (attemptState?.aliasSwapTarget === "pin") {
        return "pin";
    }

    if (attemptState?.aliasSwapTarget === "absorber") {
        return "absorber";
    }

    if (attemptState?.aliasSwapTarget === "storage") {
        return "storage";
    }

    return "candidate";
}

/** Capitalize a handle label for the start of a log sentence. */
export function capitalizeLabel(label) {
    const text = String(label || "candidate");

    return text.charAt(0).toUpperCase() + text.slice(1);
}
