/*
 * Host tests for the safe shot plan.
 *
 * The plan replaces "aim at a calibrated distance and hope the run is the calibrated size"
 * with "aim at the shortest distance the launched dose can produce, so every other run size
 * is a harmless miss". Four things are checked here, none of which needs a console:
 *
 *   - the closed form for the distance, replayed against the allocator model for every run
 *     size, every descriptor-array chunk and every launchable dose;
 *   - the safety theorem, which is the whole claim: a dose that carves one page fewer than
 *     the run holds never drags filler across the descriptor array, whatever the run is;
 *   - the decision layer, so a readback can only ever advance the plan from a verdict that
 *     proves the array intact;
 *   - the attempt configuration, so a hit that left the address stage unqualified replays the
 *     same schedule index twice before the sweep moves on.
 *
 * A failure here means the plan's arithmetic and the allocator model disagree, which is the
 * one thing the payload cannot discover on the console before it writes.
 */

import assert from "node:assert/strict";
import {
    advanceShotPlan, classifyShotVerdict, COPY_CHUNK_BYTES,
    COPY_CHUNKS_PER_SLAB, createFspIdentityConfig, describeDose, HEADER_BYTES, isSafeDose,
    isShotSafeAcrossRuns, nextShotStreak, PAGE_BYTES, planAimLadder,
    planNextAttemptConfig,
    payloadBytesForAim, planSafeShots, planShotComposition, predictMarkerOffset,
    validateGuardPlan
} from "../src/core/config.mjs";
import {
    allocatePages,
    createClassHeap,
    createPageHeap,
    freePages,
    holdGuard,
    openStorage,
    runBelow,
    SIZE_CLASSES,
    triggerBuffer
} from "./heap-sim.mjs";

const REGION_PAGES = 128;
const REGION_BASE = 0x10000000;

/*
 * Build the state the algebra describes, for any run size and any descriptor-array chunk:
 * a full class-51 slab, a free run of `runPages` pages, the target's slab carved directly
 * above that run, and `arrayChunk` live arrays ahead of the target inside that slab.
 */
function shotState({runPages = 3, arrayChunk = 0} = {}) {
    const pageHeap = createPageHeap({base: REGION_BASE, pages: REGION_PAGES});
    const classHeap = createClassHeap(pageHeap);
    const filler = [];

    for (let index = 0; index < 8; index++) {
        filler.push(openStorage(classHeap));
    }

    const runBase = filler[0].slab.base + filler[0].slab.pages * PAGE_BYTES;
    const run = [];

    for (let page = 0; page < runPages; page++) {
        const block = allocatePages(pageHeap, 1);

        assert.equal(block.base, runBase + page * PAGE_BYTES, "the run is carved bottom up");
        run.push(block);
    }

    const arrays = [openStorage(classHeap)];

    for (let chunk = 1; chunk <= arrayChunk; chunk++) {
        arrays.push(openStorage(classHeap));
    }

    const array = arrays[arrays.length - 1];

    assert.equal(array.index, arrayChunk, "the target array sits at the requested chunk");
    assert.equal(array.slab.base, runBase + runPages * PAGE_BYTES,
                 "the target slab is carved directly above the run");

    for (const block of run) {
        freePages(pageHeap, block.base, 1);
    }

    assert.equal(runBelow(pageHeap, array.slab.base), runPages,
                 "the freed run is the block the class carve will use");

    return {pageHeap: pageHeap, classHeap: classHeap, array: array, runBase: runBase};
}

/** Fire one dose at one state and return where the copy buffer landed. */
function shoot({runPages, arrayChunk, guardCount}) {
    const state = shotState({runPages: runPages, arrayChunk: arrayChunk});

    for (let guard = 0; guard < guardCount; guard++) {
        holdGuard(state.classHeap);
    }

    const buffer = triggerBuffer(state.classHeap);

    return {distance: state.array.address - buffer.address, array: state.array, buffer: buffer};
}

/* ----- The closed form replays the allocator for every state ----- */

let replayCases = 0;

for (const runPages of [1, 2, 3, 4, 5, 6]) {
    for (const arrayChunk of [0, 1, 3, 7]) {
        for (let guardCount = 1; guardCount <= 10; guardCount++) {
            const guardChunks = guardCount * 2;

            /*
             * A dose that carves more pages than the run holds sends the buffer to another
             * free block, so the closed form does not apply to it and only the safety check
             * below reads it.
             */
            if (Math.floor(guardChunks / COPY_CHUNKS_PER_SLAB) > runPages - 1) {
                continue;
            }

            const shot = shoot({runPages: runPages, arrayChunk: arrayChunk,
                guardCount: guardCount});
            const predicted = predictMarkerOffset({runPages: runPages,
                guardChunks: guardChunks, arrayChunk: arrayChunk});

            assert.equal(shot.distance, predicted,
                         "run " + runPages + " chunk " + arrayChunk + " dose " +
                         guardChunks + " replays the form");
            replayCases++;
        }
    }
}

assert.ok(replayCases > 100, "the replay covers the geometry, not a handful of points");

/* ----- The safety theorem: a carved = run - 1 dose never crosses the array ----- */

const PLAN_CASES = [
    {plannedRun: 3, guardCount: 7},
    {plannedRun: 3, guardCount: 5},
    {plannedRun: 2, guardCount: 4},
    {plannedRun: 1, guardCount: 1}
];

let safeShots = 0;
let hitShots = 0;

for (const planned of PLAN_CASES) {
    const guardChunks = planned.guardCount * 2;
    const aim = predictMarkerOffset({runPages: planned.plannedRun, guardChunks: guardChunks});

    assert.ok(aim > 0, "the planned dose has a distance");
    assert.ok(isSafeDose({runPages: planned.plannedRun, guardChunks: guardChunks}),
              "the planned dose carves one page fewer than its run");

    for (const actualRun of [1, 2, 3, 4, 5, 6]) {
        /*
         * The formula only describes a dose that carves fewer pages than the run: at carve equal
         * to the run the buffer lands in the array's own page, the distance collapses to zero
         * and the write crosses. Those fits are disqualifying, not harmless, so they are checked
         * by the cross-run rule instead of replayed as geometry.
         */
        if (Math.floor(guardChunks / COPY_CHUNKS_PER_SLAB) >= actualRun) {
            assert.equal(isShotSafeAcrossRuns({aim: aim, guardChunks: guardChunks,
                targetRunPages: planned.plannedRun,
                runPageList: [planned.plannedRun, actualRun]}).ok, false,
                         "a dose that over-carves run " + actualRun + " is not a safe rung");
            continue;
        }

        for (const arrayChunk of [0, 1, 3, 7]) {
            const shot = shoot({runPages: actualRun, arrayChunk: arrayChunk,
                guardCount: planned.guardCount});

            /*
             * The aim is the distance for an array that opens its slab at chunk zero. Any
             * other chunk pushes the array further away by 0x600 each, which turns the
             * planned hit into a short miss and never into a crossing.
             */
            if (actualRun === planned.plannedRun && arrayChunk === 0) {
                assert.equal(shot.distance, aim,
                             "run " + actualRun + " chunk 0 is the planned hit");
                hitShots++;
            } else {
                assert.ok(shot.distance <= 0 || shot.distance === aim ||
                          shot.distance >= aim + HEADER_BYTES,
                          "run " + actualRun + " chunk " + arrayChunk + " must not cross " +
                          "(dose " + guardChunks + ", aim 0x" + aim.toString(16) + ")");
                safeShots++;
            }
        }
    }
}

assert.equal(hitShots, PLAN_CASES.length, "every planned run has its hit at chunk zero");
assert.ok(safeShots > 40, "every other run is measured, not assumed");

/* ----- The production aim is the bet the plan removes ----- */

{
    const productionAim = predictMarkerOffset({runPages: 3, guardChunks: 4});

    assert.equal(productionAim, 0x2340, "two guards still reproduce the calibrated aim");

    /* The production dose on a two-page run is the miss the plan has to remove. */
    const productionDose = shoot({runPages: 2, arrayChunk: 0, guardCount: 2});

    assert.equal(productionDose.distance, 0x1340, "two guards on a two-page run land at 0x1340");
    assert.ok(productionAim > productionDose.distance,
              "so the calibrated aim drags filler across the array");

    /* The same run, shot at its own safe dose: four guards, aim 0x670. */
    const safeDose = shoot({runPages: 2, arrayChunk: 0, guardCount: 4});

    assert.equal(safeDose.distance, 0x670, "four guards on a two-page run land at 0x670");
    assert.equal(safeDose.distance, 0x670, "which is the aim the plan arms for that run");
    assert.ok(productionAim > safeDose.distance,
              "and the calibrated aim would still cross it");
}

/* ----- The plan: one safe rung per run, shortest aim first inside a run ----- */

{
    const four = planSafeShots({maxRunPages: 4, maxGuards: 4});

    assert.deepEqual(four.shots.map(shot => shot.runPages), [2, 1],
                     "four guards shoot the two-page run, two guards the one-page run");
    assert.deepEqual(four.unreachable, [3, 4], "and the plan names the runs it cannot reach");
    assert.equal(four.shots[0].aim, 0x670, "two-page run, four guards: 0x670");
    assert.equal(planShotComposition({guardCount: four.shots[1].guardCount,
        aim: four.shots[1].aim}), null,
                 "the one-page rung cannot launch: it needs fewer guards than the gates read");

    const seven = planSafeShots({maxRunPages: 4, maxGuards: 7});

    /*
     * The three-page run has no safe rung at any guard budget: carving two pages for a
     * three-page run also carves a complete two-page run, and the measured layouts include
     * both. The plan names the run instead of betting on it.
     */
    assert.deepEqual(seven.unreachable, [3, 4], "no dose reaches the three-page run safely");
    assert.equal(seven.shots[0].runPages, 2, "so the two-page run leads");
    assert.equal(seven.shots[0].aim, 0x670, "at its own floor");
    assert.equal(seven.shots[1].runPages, 1, "and the one-page run follows");

    const fiveGuards = planSafeShots({maxRunPages: 4, maxGuards: 5});
    const floorRung = isShotSafeAcrossRuns({aim: 0x1000, guardChunks: 10, targetRunPages: 3});

    assert.equal(floorRung.ok, false, "the ten-chunk floor is not safe across the observed runs");
    assert.deepEqual(floorRung.crossed, [2], "because it over-carves the two-page run");
    assert.equal(fiveGuards.shots.some(shot => shot.aim === 0x1000), false,
                 "so the plan never arms it");

    const sixChunkRung = isShotSafeAcrossRuns({aim: 0xCD0, guardChunks: 6, targetRunPages: 2});

    assert.equal(sixChunkRung.ok, true, "six chunks at the two-page floor clear every other run");
    assert.equal(isShotSafeAcrossRuns({aim: 0xCD0, guardChunks: 6, targetRunPages: 2,
        runPageList: [1, 2, 3] }).ok, false, "a one-page run disqualifies it");

    for (const shot of seven.shots) {
        assert.ok(isSafeDose({runPages: shot.runPages, guardChunks: shot.guardChunks}),
                  "every planned rung is a safe dose");
        assert.equal(shot.aim, predictMarkerOffset({runPages: shot.runPages,
            guardChunks: shot.guardChunks}), "and its aim is the dose's distance");
    }
}

/* ----- The payload geometry follows the aim and keeps the multi-buffer path ----- */

assert.equal(payloadBytesForAim(0x340), 0x1000, "the shortest aim still spans two messages");
assert.equal(payloadBytesForAim(0x670), 0x1000, "0x670 also fits two");
assert.equal(payloadBytesForAim(0x1000), 0x1800, "0x1000 needs three");
assert.equal(payloadBytesForAim(0x1CD0), 0x2000, "0x1CD0 needs four");
assert.equal(payloadBytesForAim(0x2340), 0x2800, "the calibrated aim needs five");

/* ----- The composition: guards, path pieces and spare roles never overlap ----- */

for (const [guardCount, aim] of [[7, 0x340], [6, 0x9A0], [5, 0x1000], [4, 0x670]]) {
    const composition = planShotComposition({guardCount: guardCount, aim: aim});

    assert.ok(composition, "a " + guardCount + "-guard shot composes");
    assert.equal(composition.guardRoles.length, guardCount, "the dose lands in its slots");
    assert.equal(new Set(composition.guardRoles).size, guardCount, "no slot twice");

    const launched = [0, 1].concat(composition.fragmentRoles)
        .concat(composition.spareRoles).concat([6, 9])
        .concat(composition.guardRoles).concat([12]);

    assert.equal(launched.length, 13, "the composition still launches thirteen roles");
    assert.equal(new Set(launched).size, 13, "each slot exactly once");

    const plan = validateGuardPlan({guardRoles: composition.guardRoles,
        guardDelays: composition.guardRoles.map((role, index) => (index + 1) * 50000),
        workerRoles: launched,
        candidateReadInWave: false,
        candidateReadRole: 7,
        fragmentRoles: composition.fragmentRoles});

    assert.deepEqual(plan, {ok: true}, "the guard plan validates");
    assert.equal(composition.guardRoles[composition.guardRoles.length - 1], 11,
                 "slot 11 stays the last guard, which signals the trigger");
}

assert.equal(planShotComposition({guardCount: 9, aim: 0x340}), null,
             "a nine-guard dose has no room in the thirteen slots");
assert.equal(planShotComposition({guardCount: 2, aim: 0x340}), null,
             "a dose below the rename slots is refused: the gates read those slots");

/* ----- The verdict: only a proven short miss advances ----- */

assert.equal(classifyShotVerdict({state: "aliased"}), "hit");
assert.equal(classifyShotVerdict({state: "original", miss: "total"}), "short");
assert.equal(classifyShotVerdict({state: "original", miss: "band"}), "cross");
assert.equal(classifyShotVerdict({state: "displaced"}), "cross");
assert.equal(classifyShotVerdict({state: "unavailable"}), "unreadable");
assert.equal(classifyShotVerdict({state: "unexpected"}), "unreadable");
assert.equal(classifyShotVerdict(null), "unreadable");

{
    const shots = [{runPages: 3, aim: 0x340}, {runPages: 2, aim: 0x670}];

    assert.equal(advanceShotPlan({shots: shots, index: 0, verdict: "short"}).action, "advance");
    assert.equal(advanceShotPlan({shots: shots, index: 0, verdict: "short"}).index, 1);
    assert.equal(advanceShotPlan({shots: shots, index: 1, verdict: "short"}).action, "stop");
    assert.equal(advanceShotPlan({shots: shots, index: 0, verdict: "hit"}).action, "done");
    assert.equal(advanceShotPlan({shots: shots, index: 0, verdict: "cross"}).action, "abort");
    assert.equal(advanceShotPlan({shots: shots, index: 0, verdict: "unreadable"}).action, "abort");
}

/* ----- The attempt configuration: only a full short pays for one more held page ----- */

{
    /* A full short is the one proof the sweep climbs from. */
    assert.deepEqual(planNextAttemptConfig({configAttempt: 1, verdict: "short", copyComplete: true}),
                     {configAttempt: 2, replaysLeft: 0, armed: false});

    /* A short whose copy stopped before its last step is not that proof: the index stays. */
    assert.deepEqual(planNextAttemptConfig({configAttempt: 1, verdict: "short", copyComplete: false}),
                     {configAttempt: 1, replaysLeft: 0, armed: false});

    /* Neither is an attempt that read nothing, whatever the reason it gives. */
    assert.deepEqual(planNextAttemptConfig({configAttempt: 2, verdict: "unreadable"}),
                     {configAttempt: 2, replaysLeft: 0, armed: false});
    assert.deepEqual(planNextAttemptConfig({configAttempt: 2, verdict: null}),
                     {configAttempt: 2, replaysLeft: 0, armed: false});
    assert.deepEqual(planNextAttemptConfig({configAttempt: 2, verdict: "cross"}),
                     {configAttempt: 2, replaysLeft: 0, armed: false});

    /*
     * A short no wave carried the full dose on is not a proof either: under-delivery places the
     * buffer farther from the array, so the readback says the dose was small, not that the run is
     * big. It holds exactly like a mute.
     */
    assert.deepEqual(planNextAttemptConfig({configAttempt: 1, verdict: "short", copyComplete: true,
        doseProof: false}), {configAttempt: 1, replaysLeft: 0, armed: false});

    /*
     * A hit never reads the next entry: it lands when the run is exactly the dose, so one more
     * held page is the over-carve. The proven configuration is the one to fire again.
     */
    assert.deepEqual(planNextAttemptConfig({configAttempt: 2, verdict: "hit"}),
                     {configAttempt: 2, replaysLeft: 0, armed: false});

    /* The address-failed hit arms the quota once, and still holds the index when it is spent. */
    assert.deepEqual(planNextAttemptConfig({configAttempt: 2, verdict: "hit", hitNeedsReplay: true,
        replayLimit: 2}), {configAttempt: 2, replaysLeft: 2, armed: true});
    assert.deepEqual(planNextAttemptConfig({configAttempt: 2, verdict: "hit", replaysLeft: 2,
        hitNeedsReplay: true}), {configAttempt: 2, replaysLeft: 1, armed: false});
    assert.deepEqual(planNextAttemptConfig({configAttempt: 2, verdict: "hit", replaysLeft: 1,
        hitNeedsReplay: true}), {configAttempt: 2, replaysLeft: 0, armed: false});
    assert.deepEqual(planNextAttemptConfig({configAttempt: 2, verdict: "hit", hitNeedsReplay: true,
        replayLimit: 0}), {configAttempt: 2, replaysLeft: 0, armed: false});

    /* A replay that reads a full short does move on: the heap answered something new. */
    assert.deepEqual(planNextAttemptConfig({configAttempt: 2, verdict: "short", replaysLeft: 1}),
                     {configAttempt: 3, replaysLeft: 0, armed: false});
}

/* ----- The sweep cannot reach the over-carve one page at a time ----- */

{
    /*
     * The claim the schedule exists for, replayed over every run size the model places: with a
     * two-page dose, the burst sweep stops on the hit, so it never holds the page count that
     * leaves one page for the dose and writes above the descriptor array.
     *
     * `Z` is the free run under the array, `B` the pages the burst holds. The hit lands at
     * B = Z - 2 and the over-carve at B = Z - 1, which is the entry the plan must never read.
     */
    const schedule = [0, 1, 2, 3, 4, 5];
    const chunks = 8;

    for (let runPages = 2; runPages <= 9; runPages++) {
        const hitBurst = runPages - 2;
        const fired = [];

        for (const burst of schedule) {
            fired.push(burst);

            const distance = predictMarkerOffset({runPages: runPages - burst, guardChunks: chunks});

            if (burst < hitBurst) {
                assert.ok(distance >= 0x670 + HEADER_BYTES,
                          "run " + runPages + " reads short with " + burst + " pages held");
            } else if (burst === hitBurst) {
                assert.equal(distance, 0x670,
                             "run " + runPages + " hits with " + burst + " pages held");
                break;
            } else {
                assert.fail("run " + runPages + " fired the over-carve entry at " + burst);
            }
        }

        assert.ok(fired[fired.length - 1] <= Math.max(0, hitBurst),
                  "run " + runPages + " never fires the entry past its hit");
        assert.ok(predictMarkerOffset({
            runPages: runPages - hitBurst - 1, guardChunks: chunks}) <= 0,
                  "and the entry past the hit is the over-carve on run " + runPages);
    }
}

/* ----- Shipped config: the default wave is unchanged, a rung rewires it coherently ----- */

{
    const base = createFspIdentityConfig();

    /*
     * The bare config is the one the log and the floors read, and it ships the ladder: the
     * per-attempt marker schedule is empty because each rung carries its own aim.
     */
    assert.equal("SHOT_PLAN_MODE" in base, false, "the plan mode knob is gone");
    assert.equal(base.MARKER_OFFSET_SCHEDULE.length, 0, "the ladder empties the schedule");

    const rung = planSafeShots({maxRunPages: 4, maxGuards: 7}).shots[0];
    const composition = planShotComposition({guardCount: rung.guardCount, aim: rung.aim});
    const planned = createFspIdentityConfig({shot: {...rung, ...composition}});

    assert.equal(planned.MARKER_OFFSET, rung.aim, "the rung decides the aim");
    assert.equal(planned.PAYLOAD_BYTES, composition.payloadBytes, "and the path length");
    assert.deepEqual(planned.GUARD_ROLES, composition.guardRoles, "and the dose");
    assert.equal(planned.MARKER_OFFSET_SCHEDULE.length, 0, "no schedule can move a planned aim");
    assert.equal(planned.CANDIDATE_READ_IN_WAVE, false, "slot 7 belongs to the dose, not the read");
    assert.equal(planned.workerRoles.length, 13 - composition.spareRoles.length,
                 "the dynamic path layout launches no spare roles");
    assert.equal(planned.workerRoles.indexOf(12), planned.workerRoles.length - 1,
                 "the trigger stays the lowest priority");
    assert.deepEqual(planned.SPARE_PATH_ROLES, [], "the dynamic arm launches no spare");
    assert.equal(planned.OVERLAP_COUNT, planned.throughRoles.length + planned.heldRoles.length,
                 "the overlap count follows the lists");

    /*
     * The plan decides from the readback, so it cannot be armed on a readback that cannot see
     * a crossing: two primed slots are the minimum that turns a filled descriptor into a
     * verdict, and the plan forces them.
     */
    assert.equal(base.ALIAS_READBACK_SLOTS, 1, "the bare config keeps the single-descriptor readback");
    assert.ok(planned.ALIAS_READBACK_SLOTS >= 2, "a planned shot primes at least two slots");
    assert.equal(classifyShotVerdict({state: "original", miss: "total"}), "short",
                 "a clean miss is readable with two slots");
    assert.equal(classifyShotVerdict({state: "original", miss: "band"}), "cross",
                 "and a moved neighbour is not mistaken for a miss");

    for (const role of planned.GUARD_ROLES) {
        assert.ok(planned.workerRoles.indexOf(role) < planned.workerRoles.indexOf(12),
                  "guard " + role + " outranks the trigger");
    }

    assert.deepEqual(validateGuardPlan({guardRoles: planned.GUARD_ROLES,
        guardDelays: planned.guardDelays, workerRoles: planned.workerRoles,
        candidateReadInWave: planned.CANDIDATE_READ_IN_WAVE,
        candidateReadRole: planned.CANDIDATE_READ_ROLE,
        fragmentRoles: planned.FRAGMENT_ROLES}), {ok: true}, "and the shipped rung validates");
}

/* ----- The dose gate covers every guard, borrowed slots included ----- */

{
    const base = createFspIdentityConfig();
    /*
     * The ladder no longer arms a five-guard rung (see the cross-run rule below), but the
     * composition still has to be sound for the dose it names: the held list is what gates a
     * borrowed guard's span, so it is checked directly from an explicit shot.
     */
    const fiveGuards = {runPages: 3, guardCount: 5, guardChunks: 10, carvedPages: 2,
        chunkIndex: 0, aim: 0x1000};
    const planned = createFspIdentityConfig({shot: {...fiveGuards,
        ...planShotComposition({guardCount: fiveGuards.guardCount, aim: fiveGuards.aim})}});
    const borrowed = planned.GUARD_ROLES.filter(role => role >= 2 && role <= 5);

    assert.ok(borrowed.length > 0, "the five-guard rung borrows a path slot");
    assert.equal(base.overlapRoles.join(","), "commit,frag0,frag1,frag2,frag3,canary,filler1,guard0,guard1",
                 "the production overlap list is unchanged");

    for (const role of planned.GUARD_ROLES) {
        assert.ok(planned.heldRoles.indexOf(planned.roleLabels[role]) >= 0,
                  "guard " + role + " is held, so its span is gated");
    }

    assert.equal(planned.heldRoles.length, planned.GUARD_ROLES.length + 1,
                 "one held role per guard, plus the canary");
    assert.equal(planned.OVERLAP_COUNT, planned.throughRoles.length + planned.heldRoles.length,
                 "the overlap count follows the lists");
}

/* ----- The dose accounting reads liveness, not the configured count ----- */

{
    const timings = {
        guard0: {relStartUs: -420, relEndUs: 260, durationUs: 680},
        guard1: {relStartUs: -300, relEndUs: 180, durationUs: 480},
        frag2: {relStartUs: -700, relEndUs: -40, durationUs: 660},
        filler1: {relStartUs: 120, relEndUs: 400, durationUs: 280}
    };
    const dose = describeDose({roleTimings: timings,
        guardLabels: ["guard0", "guard1", "frag2", "filler1", "filler0"]});

    assert.equal(dose.guardCount, 5, "five guards configured");
    assert.equal(dose.liveCount, 2, "two still in flight at the copy");
    assert.equal(dose.chunks, 4, "each live guard holds two 0x330 chunks");
    assert.equal(dose.expectedChunks, 10, "the aim assumes the full ten");
    assert.deepEqual(dose.gone.map(entry => entry.label), ["frag2"], "a guard that finished early");
    assert.equal(dose.gone[0].atUs, -40, "and how long before the copy it ended");
    assert.deepEqual(dose.late.map(entry => entry.label), ["filler1"], "a guard that queued after it");
    assert.deepEqual(dose.unknown.map(entry => entry.label), ["filler0"], "a guard with no span");

    const full = describeDose({roleTimings: {
        guard0: {relStartUs: -1, relEndUs: 1}, guard1: {relStartUs: -1, relEndUs: 1}
    }, guardLabels: ["guard0", "guard1"]});

    assert.equal(full.liveCount, 2, "both live");
    assert.equal(full.chunks, full.expectedChunks, "the dose matches the aim");

    const boundary = describeDose({roleTimings: {
        guard0: {relStartUs: 0, relEndUs: 300}
    }, guardLabels: ["guard0"]});

    assert.equal(boundary.liveCount, 0, "a guard starting on the trigger's tick is late, not live");
    assert.deepEqual(boundary.late.map(entry => entry.label), ["guard0"], "and the gate agrees");

    const empty = describeDose({roleTimings: null, guardLabels: ["guard0"]});

    assert.equal(empty.liveCount, 0, "no timings means no measured dose");
    assert.equal(empty.chunks, 0, "and no counted chunks");
}

/* ----- The aim ladder: ascending rungs, each safe on the previous proof ----- */

{
    const rungs = planAimLadder({guardCount: 4, maxRunPages: 4});

    assert.deepEqual(rungs.map(rung => rung.runPages), [2, 3, 4],
                     "the one-page run has no positive distance at eight chunks");
    assert.deepEqual(rungs.map(rung => rung.aim), [0x670, 0x1670, 0x2670],
                     "each aim is its own run's distance");
    assert.equal(rungs.every(rung => rung.guardCount === 4 && rung.guardChunks === 8), true,
                 "the ladder keeps one dose and moves the aim");

    /*
     * The shipped ladder stops at the two-page run: 0x2670 has never aliased on this build and is
     * the only rung whose crossing against a one-page geometry lands on a way's block pointer.
     */
    const shipped = planAimLadder({guardCount: 4});

    assert.deepEqual(shipped.map(rung => rung.aim), [0x670, 0x1670],
                     "the shipped ladder has two rungs");
    assert.deepEqual(shipped.map(rung => rung.runPages), [2, 3],
                     "and stops before the four-page run the console has never aliased");

    for (const rung of rungs) {
        assert.equal(rung.aim, predictMarkerOffset({runPages: rung.runPages,
            guardChunks: rung.guardChunks}), "the rung aims at its own distance");

        /*
         * The proof each rung rests on: once the previous rung missed, the run is at least this
         * one, and every larger run is farther away than this aim, so the write stays below the
         * array. Anything else would be a crossing the ladder promised not to take.
         */
        for (let runPages = rung.runPages + 1; runPages <= 6; runPages++) {
            const distance = predictMarkerOffset({runPages: runPages,
                guardChunks: rung.guardChunks});

            assert.ok(rung.aim + HEADER_BYTES <= distance,
                      "rung " + rung.runPages + " stays short on run " + runPages);
        }
    }

    /*
     * Why the dose is eight chunks and not six: on a one-page run, eight chunks leave the buffer
     * 0x990 past the array start, beyond its 0x5A0 bytes, so a wrong rung cannot reach it. Six
     * chunks leave it 0x330 in, inside the array, where the copy damages descriptors while the
     * readback reports a clean miss.
     */
    const onePage = run => (1 - Math.floor(run.guardChunks / COPY_CHUNKS_PER_SLAB)) * PAGE_BYTES -
        (run.guardChunks % COPY_CHUNKS_PER_SLAB) * COPY_CHUNK_BYTES;

    /* The descriptor array is ten 0x90 entries; the config export was removed on 2026-12-14. */
    const descriptorArrayBytes = 0x5a0;

    assert.equal(onePage({guardChunks: 8}), -0x990, "eight chunks on one page");
    assert.ok(-onePage({guardChunks: 8}) > descriptorArrayBytes, "land past the ten descriptors");
    assert.equal(onePage({guardChunks: 6}), -0x330, "six chunks on one page");
    assert.ok(-onePage({guardChunks: 6}) < descriptorArrayBytes, "land inside them");
}

/* ----- A rung climbs only after the short repeats ----- */

{
    /* Run 7: one transient N=4 attempt made a one-short proof wrong and the next rung crossed. */
    const first = nextShotStreak({shorts: 0, verdict: "short", needed: 2});

    assert.deepEqual(first, {shorts: 1, confirmed: false}, "one short is one measurement");

    const second = nextShotStreak({shorts: first.shorts, verdict: "short", needed: 2});

    assert.deepEqual(second, {shorts: 2, confirmed: true}, "two shorts confirm the rung");

    const afterHit = nextShotStreak({shorts: 2, verdict: "hit", needed: 2});

    assert.deepEqual(afterHit, {shorts: 0, confirmed: false},
                     "a hit clears the streak instead of advancing on it");

    const afterCross = nextShotStreak({shorts: 2, verdict: "cross", needed: 2});

    assert.deepEqual(afterCross, {shorts: 0, confirmed: false}, "so does any other verdict");
    assert.equal(nextShotStreak({shorts: 0, verdict: "short", needed: 1}).confirmed, true,
                 "the production plan still climbs on one short");
}

/* ----- The header and the array chunk sizes are the module's, not a guess ----- */

assert.equal(HEADER_BYTES, 0x12, "eight-byte key, eight-byte range, flag, terminator");
assert.equal(SIZE_CLASSES[51].stride, 0x600, "the array's chunk");
assert.equal(0x5a0 < SIZE_CLASSES[51].stride, true, "ten 0x90 descriptors fit in one chunk");
assert.equal(COPY_CHUNK_BYTES, 0x330, "the copy buffer's chunk");
assert.equal(COPY_CHUNKS_PER_SLAB, 5, "five of them per page");

console.log("shot plan: " + replayCases + " replayed distances, " + hitShots + " planned hits, " +
    safeShots + " non-hit states, all safe.");
