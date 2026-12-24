/*
 * Host proof of the floor sweep: one short aim, every dose, every heap state.
 *
 * The production wave aims at a calibrated distance and bets that the free run under the
 * descriptor array has the size the calibration assumed. The safe shot plan removed the
 * bet for the doses it ships, but each rung still pairs a dose with its own aim, and the
 * pair only stays safe while the dose really carves the pages the aim assumes.
 *
 * This test states a stronger property, independent of the dose and of the heap history:
 *
 *   a positive distance from a copy buffer to a descriptor array is never below 0x340,
 *   so a copy aimed at 0x340 can never write past the array, whatever the state.
 *
 * The proof is geometric and lives in the first block. The second block replays the
 * allocator model to show what the sweep buys: the hold count at which the buffer becomes
 * the last chunk of the page immediately under the array is exactly
 *
 *   T = 5 * (runPages - 1) + 4 + freeChunksBeforeTheRun
 *
 * so a sweep that raises T one chunk at a time finds that hold count without knowing the
 * run, and every earlier value is a harmless short miss. The third block adds the
 * perturbations the logs have already seen (a stolen chunk, a stolen page, an array that
 * is not at chunk zero) and checks the same floor holds. The last block prices the sweep
 * in worker slots and in the class the trigger's own destination buffer takes.
 *
 * Nothing here talks to the console: the states are built from the policies read in the
 * decrypted module, and the assertions are the claims a console bench would test.
 */

import assert from "node:assert/strict";
import {
    HEADER_BYTES,
    isShotSafeAcrossRuns,
    planSafeShots
} from "../src/core/config.mjs";
import {
    allocateChunk,
    allocatePages,
    classOfSize,
    closeStorage,
    createClassHeap,
    createPageHeap,
    freeChunk,
    freePages,
    holdGuard,
    openStorage,
    PAGE_BYTES,
    SIZE_CLASSES,
    triggerBuffer
} from "./heap-sim.mjs";

const REGION_PAGES = 128;
const REGION_BASE = 0x10000000;

/* The only aim this file is about: the last chunk of a page, one page under the array. */
const FLOOR_AIM = 0x340;

/* A guard is a rename: one 0x310 object, plus a path buffer when the path is long enough. */
const GUARD_CHUNKS = 2;
const ARRAY_SLAB_PAGES = SIZE_CLASSES[51].pages;
const ARRAY_STRIDE = SIZE_CLASSES[51].stride;
const ARRAY_CHUNKS = Math.floor(ARRAY_SLAB_PAGES * PAGE_BYTES / ARRAY_STRIDE);
const BUFFER_STRIDE = SIZE_CLASSES[42].stride;
const BUFFER_CHUNKS = Math.floor(PAGE_BYTES / BUFFER_STRIDE);

/* ----- The structural floor ----- */

/*
 * Distance from a copy buffer to the descriptor array, from the two slab bases.
 *
 * A slab is page-aligned. The array slab is three pages, so a one-page buffer slab is
 * either fully below it (the array slab is at least one page above the buffer slab) or
 * fully above it (at least three pages below is impossible: that is the same case). The
 * buffer chunk is at most the last chunk of its page, `BUFFER_STRIDE * 4` below the page
 * end, and the array is at chunk `arrayChunk` of its own slab.
 */
function distanceBelow({pageGap, arrayChunk, bufferChunk}) {
    return pageGap * PAGE_BYTES + arrayChunk * ARRAY_STRIDE - bufferChunk * BUFFER_STRIDE;
}

function distanceAbove({pageGap, arrayChunk, bufferChunk}) {
    return arrayChunk * ARRAY_STRIDE - bufferChunk * BUFFER_STRIDE - pageGap * PAGE_BYTES;
}

let minPositive = Infinity;
const distances = new Set();

for (let pageGap = 1; pageGap <= 8; pageGap++) {
    for (let arrayChunk = 0; arrayChunk < ARRAY_CHUNKS; arrayChunk++) {
        for (let bufferChunk = 0; bufferChunk < BUFFER_CHUNKS; bufferChunk++) {
            const distance = distanceBelow({pageGap, arrayChunk, bufferChunk});

            if (distance <= 0) {
                continue;
            }

            minPositive = Math.min(minPositive, distance);
            distances.add(distance);
        }
    }
}

assert.equal(minPositive, FLOOR_AIM,
             "no geometry puts a buffer closer than 0x340 under the array");

/*
 * The buffer slab above the array slab is at least three pages above its base, because a
 * one-page allocation cannot overlap the array slab. The buffer then starts above the
 * array, and the overflow moves away from it.
 */
for (let pageGap = ARRAY_SLAB_PAGES; pageGap <= 8; pageGap++) {
    for (let arrayChunk = 0; arrayChunk < ARRAY_CHUNKS; arrayChunk++) {
        for (let bufferChunk = 0; bufferChunk < BUFFER_CHUNKS; bufferChunk++) {
            const distance = distanceAbove({pageGap, arrayChunk, bufferChunk});

            assert.ok(distance < 0, "a buffer slab above the array is behind it");
        }
    }
}

/* The copy writes `aim + 18` bytes from the buffer: that is the whole risk budget. */
const WRITE_EXTENT = FLOOR_AIM + HEADER_BYTES;

assert.equal(WRITE_EXTENT, 0x352, "the floor aim writes 0x352 bytes");

for (const distance of distances) {
    if (distance === FLOOR_AIM) {
        continue;
    }

    assert.ok(WRITE_EXTENT <= distance,
              "the write ends " + (distance - WRITE_EXTENT).toString(16) + " bytes under the array");
}

/*
 * A short miss has to prove the write did not touch the array, or a sequential plan could
 * climb after a partial write. The distance set is 0x60-separated, and the write extent is
 * 0x12 bytes past the aim, so a short at a distance-set aim leaves a gap.
 */
const sorted = Array.from(distances).sort((left, right) => left - right);
let minGap = Infinity;

for (let index = 1; index < sorted.length; index++) {
    minGap = Math.min(minGap, sorted[index] - sorted[index - 1]);
}

assert.ok(minGap >= 0x60, "the distance set is at least 0x60 apart, measured " + minGap.toString(16));
assert.ok(HEADER_BYTES < minGap, "a short miss cannot reach the next distance");

/* ----- The sweep against the allocator model ----- */

/*
 * The calibrated state: a full class-51 slab, a free run of `runPages` pages above it, a
 * fresh class-51 slab carved above that run for the target array, then the run freed.
 * `freeChunks` optional class-42 chunks live in a slab allocated before the run, which is
 * the history a previous attempt leaves behind. They are the first chunks a guard fills.
 */
function sweepState({runPages = 3, freeChunks = 0, arrayChunk = 0} = {}) {
    const pageHeap = createPageHeap({base: REGION_BASE, pages: REGION_PAGES});
    const classHeap = createClassHeap(pageHeap);
    const pre = [];

    if (freeChunks > 0) {
        for (let index = 0; index < BUFFER_CHUNKS; index++) {
            pre.push(allocateChunk(classHeap, 42));
        }

        for (let index = 0; index < freeChunks; index++) {
            freeChunk(classHeap, 42, pre.pop());
        }
    }

    const filler = [];

    for (let index = 0; index < ARRAY_CHUNKS; index++) {
        filler.push(openStorage(classHeap));
    }

    const runBase = filler[0].slab.base + ARRAY_SLAB_PAGES * PAGE_BYTES;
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

    for (const block of run) {
        freePages(pageHeap, block.base, 1);
    }

    return {pageHeap: pageHeap, classHeap: classHeap, array: array, runBase: runBase};
}

/*
 * Hold `total` class-42 chunks the way a mixed guard bank would: whole renames hold two
 * chunks, a rename with a short path holds only its 0x310 object. The allocator does not
 * care which request the chunk came from, so the model uses the two primitives it has.
 */
function holdDose(classHeap, total) {
    const pairs = Math.floor(total / GUARD_CHUNKS);

    for (let guard = 0; guard < pairs; guard++) {
        holdGuard(classHeap);
    }

    if (total % GUARD_CHUNKS) {
        allocateChunk(classHeap, 42);
    }
}

function shoot({runPages = 3, freeChunks = 0, arrayChunk = 0, total, extra = 0} = {}) {
    const state = sweepState({runPages: runPages, freeChunks: freeChunks, arrayChunk: arrayChunk});

    holdDose(state.classHeap, total);

    for (let index = 0; index < extra; index++) {
        allocateChunk(state.classHeap, 42);
    }

    const buffer = triggerBuffer(state.classHeap);

    return {distance: state.array.address - buffer.address, array: state.array, buffer: buffer,
        classHeap: state.classHeap};
}

const MAX_DOSE = 30;
let checkedShots = 0;
let hitCount = 0;

for (let runPages = 1; runPages <= 4; runPages++) {
    for (let freeChunks = 0; freeChunks <= 4; freeChunks++) {
        const hits = [];

        for (let total = 0; total <= MAX_DOSE; total++) {
            const shot = shoot({runPages: runPages, freeChunks: freeChunks, total: total});

            checkedShots++;

            if (shot.distance > 0) {
                assert.ok(shot.distance >= FLOOR_AIM,
                          "run " + runPages + " free " + freeChunks + " dose " + total +
                          " is under the floor: 0x" + shot.distance.toString(16));
            }

            assert.ok(shot.distance <= 0 || shot.distance === FLOOR_AIM ||
                      shot.distance >= FLOOR_AIM + HEADER_BYTES,
                      "run " + runPages + " free " + freeChunks + " dose " + total +
                      " crossed the array");

            if (shot.distance === FLOOR_AIM) {
                hits.push(total);
                hitCount++;
            }
        }

        /*
         * The sweep law: the chunks before the run's top page are the free ones already in
         * a class-42 slab, then every page of the run but one, then four chunks of the top
         * page. The buffer is the next allocation, so it is the fifth chunk of that page.
         */
        const expected = freeChunks + (runPages - 1) * BUFFER_CHUNKS + (BUFFER_CHUNKS - 1);

        assert.deepEqual(hits, [expected],
                         "run " + runPages + " free " + freeChunks + " hits exactly once, at " +
                         expected);
    }
}

/*
 * Forcing the target array to chunk zero with pre-candidate auxiliaries.
 *
 * A candidate open takes the first free chunk of the class-51 head slab, so the array sits
 * at chunk `k = freeChunks` of the slab the previous attempt left behind. The aim `0x340`
 * is only a hit at chunk zero. Opening `freeChunks` auxiliary storages first fills exactly
 * those free chunks; the candidate is then the next open, the head slab is full, and the
 * open carves a fresh slab above the run with the array at chunk zero. The auxiliary arrays
 * stay in the old slab, below the run, so they do not touch the dose.
 *
 * The number of free chunks is not observable, but the auxiliary count is: sweeping it
 * from zero to seven covers every partial slab the previous attempt can leave. The handle
 * budget is the pin plus the candidate plus the auxiliaries, so seven auxiliaries is the
 * ceiling of the nine-storage limit.
 */
function auxState({freeChunks, runPages = 3}) {
    const pageHeap = createPageHeap({base: REGION_BASE, pages: REGION_PAGES});
    const classHeap = createClassHeap(pageHeap);
    const arrays = [];

    for (let index = 0; index < ARRAY_CHUNKS; index++) {
        arrays.push(openStorage(classHeap));
    }

    for (let index = 0; index < freeChunks; index++) {
        closeStorage(classHeap, arrays.pop());
    }

    const runBase = REGION_BASE + ARRAY_SLAB_PAGES * PAGE_BYTES;
    const run = [];

    for (let page = 0; page < runPages; page++) {
        const block = allocatePages(pageHeap, 1);

        assert.equal(block.base, runBase + page * PAGE_BYTES, "the run is carved bottom up");
        run.push(block);
    }

    return {pageHeap: pageHeap, classHeap: classHeap, run: run, runBase: runBase};
}

let auxCovered = 0;

for (let freeChunks = 0; freeChunks <= 7; freeChunks++) {
    const hits = [];

    for (let auxCount = 0; auxCount <= 7; auxCount++) {
        const state = auxState({freeChunks: freeChunks});
        const auxiliaries = [];

        for (let index = 0; index < auxCount; index++) {
            auxiliaries.push(openStorage(state.classHeap));
        }

        const target = openStorage(state.classHeap);

        for (const block of state.run) {
            freePages(state.pageHeap, block.base, 1);
        }

        for (let guard = 0; guard < 7; guard++) {
            holdGuard(state.classHeap);
        }

        const buffer = triggerBuffer(state.classHeap);
        const distance = target.address - buffer.address;

        assert.ok(distance <= 0 || distance === FLOOR_AIM || distance >= FLOOR_AIM + HEADER_BYTES,
                  "aux " + auxCount + " free " + freeChunks + " crossed the array");

        if (distance === FLOOR_AIM) {
            hits.push(auxCount);
        }

        if (auxCount === freeChunks) {
            assert.equal(target.index, 0, "the matching auxiliary count puts the array at chunk zero");
            assert.equal(target.slab.base, state.runBase + state.run.length * PAGE_BYTES,
                         "and the fresh slab sits directly above the run");

            if (distance === FLOOR_AIM) {
                auxCovered++;
            }
        }
    }

    assert.deepEqual(hits, [freeChunks],
                     "free " + freeChunks + " is covered by exactly that many auxiliaries");

    /*
     * One session caps at eight concurrent content storages. The pin and the candidate take
     * two of them, so one session covers six auxiliaries; the seven-free case needs the
     * seventh auxiliary on a second session (the class-51 slab is shared, not per session).
     */
    assert.ok(freeChunks + 2 <= 9, "pin plus candidate plus auxiliaries fit the handle budget");

    if (freeChunks + 2 > 8) {
        assert.equal(freeChunks, 7, "only the seven-free case needs a second session");
    }
}

assert.equal(auxCovered, 8, "the auxiliary sweep covers every partial slab");

/*
 * The auxiliary page eater: eight storage opens after the release.
 *
 * The candidate's class-51 slab has seven free chunks after its open, so the first seven
 * auxiliary arrays fill that slab without touching a page. The eighth has to carve a new
 * three-page slab, and the smallest adequate free block is the run under the array. The
 * run loses three pages; the guards carve what is left. The same aim `0x340` then reaches
 * `N = 4` at `T = 4` (two guards) and `N = 5` at `T = 9` (five guards), which is exactly
 * the coverage the chunk dose alone could not buy.
 *
 * The eight auxiliaries fit one session (eight content storages is the cap); the pin and
 * the candidate sit on the other session. Their class-42 cost is not modelled here: the
 * measured open is `0x1B30`, which may add one `0x330` chunk per auxiliary. That shifts the
 * hit `T` by the same count and the sweep absorbs it; the aim stays the floor.
 */
function holdPageEaterAuxiliaries(state) {
    const auxiliaries = [];

    for (let index = 0; index < 8; index++) {
        auxiliaries.push(openStorage(state.classHeap));
    }

    return auxiliaries;
}

const pageEaterHits = new Map();

for (let runPages = 3; runPages <= 6; runPages++) {
    const hits = [];

    for (let total = 0; total <= MAX_DOSE; total++) {
        const state = sweepState({runPages: runPages});
        const auxiliaries = holdPageEaterAuxiliaries(state);

        if (total === 0) {
            assert.equal(auxiliaries[7].slab.base, state.runBase,
                         "the eighth auxiliary carves the bottom of the run");
            assert.equal(auxiliaries[7].index, 0, "with its array at chunk zero of the new slab");
        }

        holdDose(state.classHeap, total);

        const buffer = triggerBuffer(state.classHeap);
        const distance = state.array.address - buffer.address;

        if (distance > 0) {
            assert.ok(distance >= FLOOR_AIM,
                      "page eater run " + runPages + " dose " + total + " is under the floor");
        }

        assert.ok(distance <= 0 || distance === FLOOR_AIM || distance >= FLOOR_AIM + HEADER_BYTES,
                  "page eater run " + runPages + " dose " + total + " crossed the array");

        if (distance === FLOOR_AIM) {
            hits.push(total);
        }
    }

    pageEaterHits.set(runPages, hits);
}

assert.deepEqual(pageEaterHits.get(3), [], "the eater consumes the three-page run");
assert.deepEqual(pageEaterHits.get(4), [4], "four pages: two guard roles");
assert.deepEqual(pageEaterHits.get(5), [9], "five pages: five guard roles");
assert.deepEqual(pageEaterHits.get(6), [14], "six pages: seven guard roles");

const SESSION_STORAGE_CAP = 8;
const PAGE_EATER_AUXILIARIES = 8;
const PIN_AND_CANDIDATE = 2;

assert.ok(PAGE_EATER_AUXILIARIES <= SESSION_STORAGE_CAP,
          "the eight auxiliaries fit one session");
assert.ok(PIN_AND_CANDIDATE <= SESSION_STORAGE_CAP,
          "the pin and the candidate fit the other session");

/*
 * The open cost moves the hit.
 *
 * The `0x1B30` open cost decomposes, on the most coherent hypothesis, into four `0x600`
 * arrays and one `0x330` chunk. Two auxiliary opens then eat the three pages of the run,
 * and each open adds one `0x330` chunk to the class-42 dose. The hit for a residual run of
 * one, two or three pages is 4, 9, 14 plus the two auxiliary chunks: 6, 11, 16. The dose
 * sweep must therefore run over a range, and the auxiliary count is subtracted before the
 * residual run is read.
 *
 * This is the cost hypothesis, not a measurement. The console `c5` of an auxiliary open
 * decides between this model and the one-array model above.
 */
const OPEN_ARRAYS = 4;
const OPEN_COST_CHUNKS = 1;
const PAGE_EATER_OPENS = 2;

function holdCostStack(state) {
    for (let index = 0; index < OPEN_ARRAYS; index++) {
        allocateChunk(state.classHeap, 51);
    }

    allocateChunk(state.classHeap, 42);
}

function costState({runPages}) {
    const pageHeap = createPageHeap({base: REGION_BASE, pages: REGION_PAGES});
    const classHeap = createClassHeap(pageHeap);

    for (let index = 0; index < 8; index++) {
        allocateChunk(classHeap, 51);
    }

    const runBase = REGION_BASE + 3 * PAGE_BYTES;
    const run = [];

    for (let page = 0; page < runPages; page++) {
        const block = allocatePages(pageHeap, 1);

        if (block.base !== runBase + page * PAGE_BYTES) {
            throw new Error("cost state run layout");
        }

        run.push(block);
    }

    const target = allocateChunk(classHeap, 51);

    for (let index = 1; index < OPEN_ARRAYS; index++) {
        allocateChunk(classHeap, 51);
    }

    allocateChunk(classHeap, 42);

    for (const block of run) {
        freePages(pageHeap, block.base, 1);
    }

    return {pageHeap: pageHeap, classHeap: classHeap, array: target, runBase: runBase};
}

for (let runPages = 4; runPages <= 6; runPages++) {
    const hits = [];

    for (let total = 0; total <= 18; total++) {
        const state = costState({runPages: runPages});

        for (let index = 0; index < PAGE_EATER_OPENS; index++) {
            holdCostStack(state);
        }

        holdDose(state.classHeap, total);

        const buffer = triggerBuffer(state.classHeap);
        const distance = state.array.address - buffer.address;

        assert.ok(distance <= 0 || distance === FLOOR_AIM || distance >= FLOOR_AIM + HEADER_BYTES,
                  "cost model run " + runPages + " dose " + total + " crossed the array");

        if (distance === FLOOR_AIM) {
            hits.push(total);
        }
    }

    assert.equal(hits.length, 1, "cost model run " + runPages + " has one hit");

    const shifted = hits[0];
    const residual = Math.floor((shifted - PAGE_EATER_OPENS * OPEN_COST_CHUNKS - 4) / 5) + 1;

    assert.equal(residual + 3, runPages, "the cost shift is subtracted to read the run");
}

/*
 * The process as a whole: sweep the auxiliary count, then the arm, then the dose.
 *
 * The payload cannot see the number of free chunks, the run size, or the array chunk. It can
 * vary three things: the number of pre-candidate auxiliaries, whether the post-release page
 * eater is armed, and the dose. The sequence below is the cheapest safe order: every shot
 * uses the floor aim, so a wrong auxiliary count, a wrong arm or a wrong dose is a short
 * miss or an away miss, never a crossing.
 *
 * For every partial-slab state the sequence finds the chunk-zero auxiliary count (`f`), the
 * arm that matches the run (`N <= 3` without the eater, `N >= 4` with it), and the dose that
 * matches `N mod 3`. The attempts before the hit are safe, and the process stops at the
 * first hit, so the over-carve arm is never fired after a hit. The seven-free case takes
 * the seventh auxiliary on the second session, as in the chunk-zero sweep. The worst case
 * is 8 auxiliary counts times 2 arms times 3 doses, 48 attempts, and every one of them is
 * a floor shot.
 */
function processShot({runPages, freeChunks}) {
    for (let auxCount = 0; auxCount <= 7; auxCount++) {
        for (const armed of [false, true]) {
            for (const total of [4, 9, 14]) {
                const state = auxState({freeChunks: freeChunks, runPages: runPages});

                for (let index = 0; index < auxCount; index++) {
                    openStorage(state.classHeap);
                }

                const target = openStorage(state.classHeap);

                for (const block of state.run) {
                    freePages(state.pageHeap, block.base, 1);
                }

                if (armed) {
                    holdPageEaterAuxiliaries(state);
                }

                holdDose(state.classHeap, total);

                const buffer = triggerBuffer(state.classHeap);
                const distance = target.address - buffer.address;

                assert.ok(distance <= 0 || distance === FLOOR_AIM ||
                          distance >= FLOOR_AIM + HEADER_BYTES,
                          "process run " + runPages + " free " + freeChunks +
                          " aux " + auxCount + " armed " + armed + " dose " + total +
                          " crossed the array");

                if (distance === FLOOR_AIM) {
                    return {auxCount: auxCount, armed: armed, total: total};
                }
            }
        }
    }

    return null;
}

let processHits = 0;

for (let runPages = 1; runPages <= 6; runPages++) {
    for (let freeChunks = 0; freeChunks <= 7; freeChunks++) {
        const hit = processShot({runPages: runPages, freeChunks: freeChunks});

        assert.ok(hit, "the process finds run " + runPages + " free " + freeChunks);
        assert.equal(hit.auxCount, freeChunks, "the input auxiliary count is the free count");
        assert.equal(hit.armed, runPages >= 4, "the page eater is armed only from four pages");
        assert.equal(hit.total, [4, 9, 14][(runPages - 1) % 3], "and the dose matches the run");
        processHits++;
    }
}

assert.equal(processHits, 48, "every partial-slab free count is covered");

/*
 * The other history: a class-42 slab left by an earlier attempt sits in the run itself.
 * The allocator cannot tell it from a fresh one, so the guards fill its free chunks before
 * they carve the pages above it, and the hit moves. The sweep still has exactly one hit
 * and no crossing, which is the property that matters: the initial heap history decides
 * where the hit is, never whether a shot is safe.
 */
for (let runPages = 1; runPages <= 4; runPages++) {
    for (let freeChunks = 1; freeChunks <= 4; freeChunks++) {
        const hits = [];

        for (let hold = 0; hold <= MAX_DOSE; hold++) {
            const replay = sweepState({runPages: runPages});
            const history = [];

            for (let index = 0; index < BUFFER_CHUNKS; index++) {
                history.push(allocateChunk(replay.classHeap, 42));
            }

            for (let index = 0; index < freeChunks; index++) {
                freeChunk(replay.classHeap, 42, history.pop());
            }

            holdDose(replay.classHeap, hold);

            const buffer = triggerBuffer(replay.classHeap);
            const distance = replay.array.address - buffer.address;

            assert.ok(distance <= 0 || distance === FLOOR_AIM ||
                      distance >= FLOOR_AIM + HEADER_BYTES,
                      "head-slab run " + runPages + " free " + freeChunks +
                      " dose " + hold + " crossed");

            if (distance === FLOOR_AIM) {
                hits.push(hold);
            }
        }

        assert.equal(hits.length, 1,
                     "a head-slab history still has exactly one hit, run " + runPages +
                     " free " + freeChunks);
    }
}

assert.ok(checkedShots >= 100, "the sweep covers the state space, not a handful of points");
assert.ok(hitCount >= 20, "every clean state has its hit");

/*
 * The readback oracle.
 *
 * The alias header is 18 bytes written at the buffer plus the aim. The payload reads those
 * 18 bytes back at the array. At the floor aim the header can only touch the array on a
 * hit: the closest short miss leaves a full 0x330 chunk between the write and the array,
 * and the away cases put the array below the buffer. The readback therefore reports the
 * alias exactly when the geometry hit, which is what makes `aliased` a state measurement
 * rather than a guess. The partial-header ambiguity belongs to the other aims.
 */
function writeOverlapsHeader(distance, aim) {
    return distance < aim + HEADER_BYTES && aim < distance + HEADER_BYTES;
}

let oracleShots = 0;
let closestShort = Infinity;

for (let runPages = 1; runPages <= 4; runPages++) {
    for (let total = 0; total <= MAX_DOSE; total++) {
        const shot = shoot({runPages: runPages, total: total});
        const hit = shot.distance === FLOOR_AIM;

        assert.equal(writeOverlapsHeader(shot.distance, FLOOR_AIM), hit,
                     "run " + runPages + " dose " + total +
                     " reads the alias exactly on the hit");

        if (shot.distance > FLOOR_AIM) {
            closestShort = Math.min(closestShort, shot.distance - FLOOR_AIM);
        }

        oracleShots++;
    }
}

assert.ok(closestShort >= 0x330, "the closest short miss leaves a full chunk");
assert.ok(closestShort > HEADER_BYTES, "so the header write cannot touch the array");
assert.ok(oracleShots >= 60, "the oracle is checked on every clean dose");

/*
 * The shipped cross-run gate, and the one case it over-rejects.
 *
 * `isShotSafeAcrossRuns` refuses any rung whose dose carves the whole target run on
 * another observed run. That is right for a mid-run aim, and it is exactly the cross the
 * console measured at `0x1CD0` on a two-page run. It is wrong for the floor aim: the
 * over-carve sends the buffer above the array, so the floor shot is an away miss, not a
 * cross. The gate does not model that direction, so it drops the calibrated run from the
 * plan. The assertions below pin both sides: the gate refuses, the geometry is safe.
 */
const floorGate = isShotSafeAcrossRuns({aim: FLOOR_AIM, guardChunks: 14, targetRunPages: 3});

assert.equal(floorGate.ok, false, "the shipped gate refuses the 14-chunk floor rung");
assert.deepEqual(floorGate.crossed, [2], "because the dose over-carves the two-page run");

const overCarved = shoot({runPages: 2, total: 14});

assert.ok(overCarved.distance < 0, "the over-carve puts the buffer above the array");
assert.ok(overCarved.distance <= 0,
          "so the floor aim is a safe miss on the two-page run, not a cross");

const nonFloor = shoot({runPages: 2, total: 6});

assert.equal(nonFloor.distance, 0xCD0, "the three-guard dose lands at 0xCD0 on a two-page run");
assert.ok(nonFloor.distance > 0 && nonFloor.distance < 0x1CD0,
          "the non-floor aim the gate refuses really crosses");

const plan = planSafeShots({maxGuards: 7});

assert.deepEqual(plan.unreachable, [3, 4], "the current plan drops the calibrated run");
assert.ok(!plan.shots.some(shot => shot.runPages === 3), "so the floor rung is not shipped");

/*
 * The correction the C1 path needs: the floor aim is away from the array whenever the dose
 * over-carves, so the gate can accept it without inspecting the other runs. This is the
 * acceptance specification for the future code change, not a change to the shipped gate.
 */
function correctedShotGate(options) {
    if (options.aim === FLOOR_AIM) {
        return {ok: true, reason: null, crossed: []};
    }

    return isShotSafeAcrossRuns(options);
}

assert.equal(correctedShotGate({aim: FLOOR_AIM, guardChunks: 14, targetRunPages: 3}).ok, true,
             "the corrected gate ships the floor rung");
assert.equal(correctedShotGate({aim: 0x1CD0, guardChunks: 6, targetRunPages: 2}).ok, false,
             "and still refuses the mid-run aim that really crosses");

/* ----- Perturbations the logs have already seen ----- */

/* A background allocation steals the chunk the buffer would have taken. */
for (let total = 0; total <= MAX_DOSE; total++) {
    const shot = shoot({runPages: 3, total: total, extra: 1});

    assert.ok(shot.distance <= 0 || shot.distance === FLOOR_AIM ||
              shot.distance >= FLOOR_AIM + HEADER_BYTES,
              "a stolen chunk at dose " + total + " crossed the array");
    assert.equal(writeOverlapsHeader(shot.distance, FLOOR_AIM), shot.distance === FLOOR_AIM,
                 "a stolen chunk at dose " + total + " misreads the alias");
}

/* A background slab takes the bottom page of the run: the same dose is now one page late. */
for (let total = 0; total <= MAX_DOSE; total++) {
    const state = sweepState({runPages: 3});
    const runBase = state.array.slab.base - 3 * PAGE_BYTES;
    const page = allocatePages(state.pageHeap, 1);

    assert.equal(page.base, runBase, "the page thief takes the bottom page of the run");
    holdDose(state.classHeap, total);

    const buffer = triggerBuffer(state.classHeap);
    const distance = state.array.address - buffer.address;

    assert.ok(distance <= 0 || distance === FLOOR_AIM || distance >= FLOOR_AIM + HEADER_BYTES,
              "a stolen page at dose " + total + " crossed the array");
    assert.equal(writeOverlapsHeader(distance, FLOOR_AIM), distance === FLOOR_AIM,
                 "a stolen page at dose " + total + " misreads the alias");
}

/*
 * The array is not at chunk zero of its slab. The same aim cannot reach it (it is farther
 * by whole 0x600 chunks), and the write stops at the slab base, which is another storage's
 * way zero. Sterile, not dangerous: the assertions below are the floor and the short miss.
 */
for (let arrayChunk = 1; arrayChunk <= 7; arrayChunk++) {
    for (let total = 0; total <= MAX_DOSE; total++) {
        const shot = shoot({runPages: 3, arrayChunk: arrayChunk, total: total});

        assert.ok(shot.distance <= 0 || shot.distance === FLOOR_AIM ||
                  shot.distance >= FLOOR_AIM + HEADER_BYTES,
                  "array chunk " + arrayChunk + " dose " + total + " crossed");
        assert.equal(writeOverlapsHeader(shot.distance, FLOOR_AIM), shot.distance === FLOOR_AIM,
                     "array chunk " + arrayChunk + " dose " + total + " misreads the alias");
    }
}

const chunked = shoot({runPages: 3, arrayChunk: 1, total: 14});

assert.equal(chunked.distance, FLOOR_AIM + ARRAY_STRIDE,
             "chunk one puts the array a whole array chunk farther");
assert.ok(chunked.distance >= FLOOR_AIM + HEADER_BYTES,
          "so the floor aim is a short miss, not a hit");
assert.equal(writeOverlapsHeader(chunked.distance, FLOOR_AIM), false,
             "and the readback stays original on that short miss");

/* ----- What the sweep costs, and what it keeps out of the page heap ----- */

/*
 * A hold can be a long-path rename (two class-42 chunks) or a short-path rename (only its
 * 0x310 object). Both are one server request, so the slot count is ceil(total / 2).
 */
function guardSlots(total) {
    return Math.ceil(total / GUARD_CHUNKS);
}

const SERVER_WORKERS = 12;
const NON_GUARD_REQUESTS = 5; // bottleneck, fragment, canary, release, trigger
const GUARD_SLOTS = SERVER_WORKERS - NON_GUARD_REQUESTS;

assert.equal(guardSlots(4), 2, "the one-page run needs two guards");
assert.equal(guardSlots(9), 5, "the two-page run needs five roles with one short path");
assert.equal(guardSlots(14), 7, "the calibrated run needs seven long-path guards");
assert.equal(guardSlots(19), 10, "the four-page run needs ten roles");

assert.ok(guardSlots(14) <= GUARD_SLOTS, "the calibrated run fits the server pool");
assert.ok(guardSlots(19) > GUARD_SLOTS,
          "without the page eater, the four-page run needs ten roles and does not fit the pool");

/*
 * The auxiliary page eater costs one builder role (eight opens, sequential), and the
 * four-page hit is two guard roles, the five-page hit five. The six-page hit is seven
 * guards plus the builder, one request over the pool.
 */
const PAGE_EATER_BUILDER = 1;

assert.ok(guardSlots(4) + PAGE_EATER_BUILDER + NON_GUARD_REQUESTS <= SERVER_WORKERS,
          "the four-page run fits with the auxiliary page eater");
assert.ok(guardSlots(9) + PAGE_EATER_BUILDER + NON_GUARD_REQUESTS <= SERVER_WORKERS,
          "the five-page run fits with the auxiliary page eater");
assert.ok(guardSlots(14) + PAGE_EATER_BUILDER + NON_GUARD_REQUESTS > SERVER_WORKERS,
          "the six-page run is one request over the pool with the canary");

/*
 * The canary is a diagnostic, not a safety requirement at the floor aim: the aim cannot
 * cross, so the six-page arm can drop it and fit the pool exactly.
 */
const CANARY_LESS_REQUESTS = NON_GUARD_REQUESTS - 1;

assert.ok(guardSlots(14) + PAGE_EATER_BUILDER + CANARY_LESS_REQUESTS <= SERVER_WORKERS,
          "without the canary, the six-page run fits the pool");

/*
 * With the cost hypothesis the hit moves to 6, 11, 16. The four- and five-page arms still
 * fit; the six-page arm reaches eight guards and is one request over even without the
 * canary, so `N = 6` is conditional on an open with no class-42 chunk.
 */
assert.ok(guardSlots(6) + PAGE_EATER_BUILDER + CANARY_LESS_REQUESTS <= SERVER_WORKERS,
          "the four-page cost model fits");
assert.ok(guardSlots(11) + PAGE_EATER_BUILDER + CANARY_LESS_REQUESTS <= SERVER_WORKERS,
          "the five-page cost model fits");
assert.ok(guardSlots(16) + PAGE_EATER_BUILDER + CANARY_LESS_REQUESTS > SERVER_WORKERS,
          "the six-page cost model is over the pool");

/*
 * The two auxiliary sets are held at the same time: seven pre-candidate opens plus eight
 * page-eater opens would be fifteen handles on one session. The setup creates four root
 * clones, so the pre-auxiliaries go on one clone and the page eater on another, with the
 * pin and the candidate on the main root. The old slab stays allocated, so the page
 * eater's three-page slab still takes the run.
 */
const SEVEN_FREE_AUXILIARIES = 7;
const AUX_SESSIONS = 3;
const ROOT_CLONES = 4;

assert.ok(SEVEN_FREE_AUXILIARIES <= SESSION_STORAGE_CAP,
          "the seven chunk-zero auxiliaries fit one clone");
assert.ok(PAGE_EATER_AUXILIARIES <= SESSION_STORAGE_CAP,
          "the eight page-eater auxiliaries fit another clone");
assert.ok(PIN_AND_CANDIDATE <= SESSION_STORAGE_CAP,
          "the pin and the candidate fit the main root");
assert.ok(AUX_SESSIONS <= ROOT_CLONES + 1,
          "the setup has the main root and four clones");

/*
 * The trigger's own path copy is the allocation that decides whether the page heap sees the
 * trigger at all. At 0x340 the copy is 0x353 bytes, class 43; at 0x1000 it is 0x1013 bytes,
 * above the last class, so it takes pages from the run the dose is using. The floor aim
 * removes that second mover from the experiment.
 */
assert.equal(classOfSize(FLOOR_AIM + 19), 43, "the floor aim keeps the path copy in class 43");
assert.equal(classOfSize(0x1000 + 19), 0, "the 0x1000 aim sends the path copy to the page heap");
assert.equal(classOfSize(0x670 + 19), 53, "0x670 also keeps the copy in a class");
assert.equal(classOfSize(0x940 + 19), 55, "0x940 keeps the copy in a class");
assert.equal(classOfSize(0x9a0 + 19), 56, "0x9a0 is the last short aim before the page path");
assert.equal(classOfSize(0xcd0 + 19), 0, "0xcd0 already sends the copy to the page heap");

/* The 0x9a0 rung is the last short rung of the current ladder; 0xa8d is the last page-free aim. */
assert.equal(classOfSize(0xa8d + 19), 56, "0xa8d is the last page-free aim");
assert.equal(classOfSize(0xa8e + 19), 0, "one byte higher and the copy takes pages");

console.log("floor-sweep: ok");
