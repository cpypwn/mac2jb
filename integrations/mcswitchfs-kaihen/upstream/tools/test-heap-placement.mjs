/*
 * Host tests for the placement model of the copy wave.
 *
 * These tests do not need a console: they replay the allocator policies read from the
 * decrypted fsp-srv module and assert the distance the payload aims at. Three things
 * are checked:
 *
 *   - the size-class tables, so a wrong stride fails here instead of on hardware;
 *   - the calibrated distances 0x2340 and 0x1340, produced by the model rather than
 *     assumed, so the model keeps explaining the measurements;
 *   - the dose rule, which is the new wave structure: how many class-42 chunks held
 *     before the trigger move the buffer by whole pages.
 *
 * A failing assertion here means the report's arithmetic no longer matches the code it
 * was derived from.
 */

import assert from "node:assert/strict";
import {predictMarkerOffset} from "../src/core/config.mjs";
import {
    allocateChunk,
    allocatePages,
    BUFFER_CLASS,
    classOfSize,
    createClassHeap,
    createPageHeap,
    freeChunk,
    freePages,
    freeRuns,
    holdGuard,
    openStorage,
    PAGE_BYTES,
    releaseHeld,
    runBelow,
    SIZE_CLASSES,
    slabsOf,
    triggerBuffer
} from "./heap-sim.mjs";

const REGION_PAGES = 64;
const REGION_BASE = 0x10000000;

function freshHeap() {
    const pageHeap = createPageHeap({base: REGION_BASE, pages: REGION_PAGES});
    return {pageHeap: pageHeap, classHeap: createClassHeap(pageHeap)};
}

/** Numbers stated in the report; they come from flat 0x269ad4, 0x269ad6 and 0x269a14. */
const TABLE_CASES = [
    {size: 0x301, classId: 42, stride: 0x330, pages: 1, chunks: 5},
    {size: 0x308, classId: 42, stride: 0x330, pages: 1, chunks: 5},
    {size: 0x310, classId: 42, stride: 0x330, pages: 1, chunks: 5},
    {size: 0x300, classId: 41, stride: 0x300, pages: 3, chunks: 16},
    {size: 0x5a0, classId: 51, stride: 0x600, pages: 3, chunks: 8},
    {size: 0x7f2, classId: 54, stride: 0x800, pages: 1, chunks: 2},
    {size: 0xd0, classId: 13, stride: 0xd0, pages: 3, chunks: 59}
];

for (const testCase of TABLE_CASES) {
    assert.equal(classOfSize(testCase.size), testCase.classId,
                 "size " + testCase.size.toString(16) + " has the wrong class");
    const spec = SIZE_CLASSES[testCase.classId];
    assert.equal(spec.stride, testCase.stride, "stride of class " + testCase.classId);
    assert.equal(spec.pages, testCase.pages, "pages of class " + testCase.classId);
    assert.equal(Math.floor(spec.pages * PAGE_BYTES / spec.stride), testCase.chunks,
                 "chunks per slab of class " + testCase.classId);
}

/* The class path stops above 0xbf0: FUN_00205860 sends the rest to the page allocator. */
assert.equal(classOfSize(0xbe0), 0, "0xbe0 must not take a slab class");
assert.equal(classOfSize(0xc00), 0, "0xc00 must not take a slab class");

/* ----- Page allocator policies (FUN_00208980, FUN_00209180) ----- */

{
    const heap = createPageHeap({base: REGION_BASE, pages: 8});
    const first = allocatePages(heap, 3);

    assert.deepEqual(first, {base: REGION_BASE, pages: 3}, "the carve takes the bottom");
    assert.deepEqual(freeRuns(heap), [{base: REGION_BASE + 3 * PAGE_BYTES, pages: 5}],
                     "the remainder stays free above the carve");

    const second = allocatePages(heap, 1);

    assert.equal(second.base, REGION_BASE + 3 * PAGE_BYTES, "the next carve takes the new bottom");
    assert.deepEqual(freeRuns(heap), [{base: REGION_BASE + 4 * PAGE_BYTES, pages: 4}],
                     "the split leaves one fewer page");

    freePages(heap, REGION_BASE, 3);
    assert.equal(freeRuns(heap).length, 2, "a free that cannot merge stays its own run");

    /* The one-page block sits between the two free runs, so its release joins them. */
    freePages(heap, second.base, 1);

    const merged = freeRuns(heap);

    assert.equal(merged.length, 1, "freeing the neighbours merges everything");
    assert.equal(merged[0].base, REGION_BASE, "the merged run starts at the lowest page");
    assert.equal(merged[0].pages, 8, "the merged run spans the region");
}

/* A block at or above the last bin is carved from its lowest address. */
{
    const heap = createPageHeap({base: 0x20000000, pages: 600});

    allocatePages(heap, 1);
    const big = allocatePages(heap, 300);

    assert.equal(big.base, 0x20000000 + PAGE_BYTES,
                 "a large request comes from the lowest big block");
}

/* ----- Calibrated geometry: 0x2340 with two guards ----- */

/*
 * Build the state the algebra describes: the target array opens a fresh 0x600 slab,
 * and a free run of `runPages` pages sits directly under that slab. Filling a whole
 * 0x600 slab first is what forces the next open to carve a new one, which is also what
 * puts the array at chunk 0 (see the uniqueness check below).
 */
function calibratedState({runPages = 3} = {}) {
    const {pageHeap, classHeap} = freshHeap();
    return calibratedStateOn(pageHeap, classHeap, {runPages: runPages});
}

function calibratedStateOn(pageHeap, classHeap, {runPages = 3} = {}) {
    const filler = [];

    for (let index = 0; index < 8; index++) {
        filler.push(openStorage(classHeap));
    }

    const runBase = filler[0].slab.base + filler[0].slab.pages * PAGE_BYTES;
    const run = allocatePages(pageHeap, runPages);

    assert.equal(run.base, runBase, "the run sits directly above the full slab");

    const array = openStorage(classHeap);

    assert.equal(array.index, 0, "the target array opens a fresh slab at chunk 0");
    assert.equal(array.slab.base, runBase + runPages * PAGE_BYTES,
                 "the target slab is carved above the run");

    freePages(pageHeap, run.base, run.pages);

    assert.equal(runBelow(pageHeap, array.slab.base), runPages,
                 "the freed run is what the class carve will use");
    return {pageHeap: pageHeap, classHeap: classHeap, array: array, filler: filler};
}

{
    const state = calibratedState();
    const held = holdGuard(state.classHeap).concat(holdGuard(state.classHeap));
    const buffer = triggerBuffer(state.classHeap);
    const distance = state.array.address - buffer.address;

    assert.equal(distance, 0x2340, "two guards put the buffer 0x2340 below the array");
    assert.equal(predictMarkerOffset({runPages: 3, guardChunks: 4}), 0x2340,
                 "the closed form matches the replay");
    assert.equal(buffer.index, 4, "the trigger takes the last chunk of the slab");

    releaseHeld(state.classHeap, held);
    releaseHeld(state.classHeap, [buffer]);

    assert.equal(slabsOf(state.classHeap, BUFFER_CLASS).length, 0,
                 "the emptied slab returns its page");
}

/*
 * The two measured distances alone prove the array sat at chunk 0: with the buffer on
 * chunk 4 of a one-page slab, d = N*0x1000 + k*0x600 - 0xCC0 has exactly one solution
 * for k in 0..7 and N in 1..8, and it is k = 0.
 */
for (const measured of [0x2340, 0x1340]) {
    const solutions = [];

    for (let arrayChunk = 0; arrayChunk < 8; arrayChunk++) {
        for (let runPages = 1; runPages <= 8; runPages++) {
            const distance = runPages * PAGE_BYTES + arrayChunk * SIZE_CLASSES[51].stride -
                4 * SIZE_CLASSES[42].stride;

            if (distance === measured) {
                solutions.push({arrayChunk: arrayChunk, runPages: runPages});
            }
        }
    }

    assert.deepEqual(solutions, [{arrayChunk: 0, runPages: measured === 0x2340 ? 3 : 2}],
                     "the measured distance has one solution at chunk 0: " +
                     measured.toString(16));
}

/* ----- The 0x1340 excursion: another slab takes one page of the run ----- */

{
    const state = calibratedState();
    const stray = allocatePages(state.pageHeap, 1);
    const runBase = state.array.slab.base - 3 * PAGE_BYTES;

    assert.equal(stray.base, runBase, "the stray page is the bottom of the run");
    assert.equal(runBelow(state.pageHeap, state.array.slab.base), 2, "the run lost a page");

    holdGuard(state.classHeap);
    holdGuard(state.classHeap);

    const buffer = triggerBuffer(state.classHeap);
    const distance = state.array.address - buffer.address;

    assert.equal(distance, 0x1340, "one page less in the run is one page less in the aim");
    assert.equal(predictMarkerOffset({runPages: 2, guardChunks: 4}), 0x1340,
                 "the closed form follows the run");
}

/* ----- The dose rule: whole pages first, then the chunk offset ----- */

for (const runPages of [1, 2, 3, 4, 5, 6]) {
    for (const guardCount of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
        const predicted = predictMarkerOffset({runPages: runPages, guardChunks: guardCount * 2});

        if (predicted <= 0) {
            continue;
        }

        const state = calibratedState({runPages: runPages});

        for (let held = 0; held < guardCount; held++) {
            holdGuard(state.classHeap);
        }

        const buffer = triggerBuffer(state.classHeap);

        assert.equal(state.array.address - buffer.address, predicted,
                     "run " + runPages + " with " + guardCount + " guards must replay the form");
    }
}

/* ----- Layout independence: the run matters, the address does not ----- */

for (const base of [0x10000000, 0x2a800000, 0x7fff0000]) {
    const pageHeap = createPageHeap({base: base, pages: REGION_PAGES});
    const classHeap = createClassHeap(pageHeap);
    const scenario = calibratedStateOn(pageHeap, classHeap);

    holdGuard(classHeap);
    holdGuard(classHeap);

    const buffer = triggerBuffer(classHeap);

    assert.equal(scenario.array.address - buffer.address, 0x2340,
                 "the distance does not depend on the region base " + base.toString(16));
}

/* ----- The precondition: a smaller adequate run elsewhere wins the carve ----- */

{
    const pageHeap = createPageHeap({base: REGION_BASE, pages: REGION_PAGES});
    const classHeap = createClassHeap(pageHeap);
    const filler = [];

    for (let index = 0; index < 8; index++) {
        filler.push(openStorage(classHeap));
    }

    /*
     * Three raw blocks above the full slab, with a live page between the two runs so
     * that freeing them does not merge them into one.
     */
    const elsewhere = allocatePages(pageHeap, 1);
    const spacer = allocatePages(pageHeap, 1);
    const belowRun = allocatePages(pageHeap, 2);
    const array = openStorage(classHeap);

    assert.equal(array.index, 0, "the target array opens a fresh slab at chunk 0");
    assert.ok(spacer.base > elsewhere.base, "the spacer separates the two runs");

    freePages(pageHeap, elsewhere.base, elsewhere.pages);
    freePages(pageHeap, belowRun.base, belowRun.pages);

    assert.equal(runBelow(pageHeap, array.slab.base), 2, "the run below the array is two pages");
    assert.ok(elsewhere.base < array.slab.base, "the smaller run lies below the array slab");

    holdGuard(classHeap);
    holdGuard(classHeap);

    const buffer = triggerBuffer(classHeap);

    assert.equal(buffer.slab.base, elsewhere.base,
                 "the allocator prefers the one-page run, not the two-page one below the array");
    assert.notEqual(array.address - buffer.address, 0x1340,
                    "the distance then no longer follows the run below the array");
}

/* ----- The candidate list the payload would ship ----- */

/*
 * The payload cannot see the run length, so it ships a list of (guards, aim) pairs and
 * tries them in order. Each pair must hit exactly one run length, and no pair may claim
 * a run it cannot reach: a false hit would put the header inside the array, which is the
 * one miss the design has to avoid.
 */
const CANDIDATES = [
    {guardCount: 7, aim: 0x340},
    {guardCount: 4, aim: 0x670},
    {guardCount: 9, aim: 0x670},
    {guardCount: 2, aim: 0x340},
    {guardCount: 12, aim: 0x340},
    {guardCount: 14, aim: 0x670}
];

for (const runPages of [1, 2, 3, 4, 5, 6]) {
    const hits = CANDIDATES.filter(candidate =>
        predictMarkerOffset({runPages: runPages, guardChunks: candidate.guardCount * 2}) === candidate.aim);

    assert.equal(hits.length, 1, "run " + runPages + " has exactly one candidate");
}

/* The calibrated run 3 is the first candidate, so the most likely boot pays one rung. */
assert.equal(predictMarkerOffset({runPages: 3, guardChunks: CANDIDATES[0].guardCount * 2}),
             CANDIDATES[0].aim, "the first candidate targets the calibrated run");

/* Every candidate stays inside the short-shot budget. */
for (const candidate of CANDIDATES) {
    assert.ok(candidate.aim + 18 <= 0x682, "candidate " + candidate.guardCount +
        " writes at most 0x682 bytes");
}

/* The production fallback stays last and keeps today's behaviour. */
assert.equal(predictMarkerOffset({runPages: 3, guardChunks: 4}), 0x2340,
             "the two-guard production rung is the fallback");

/* ----- Write extent: what a wave touches, hit or miss ----- */

function writeExtent(aim) {
    return aim + 18;
}

function freePageTotal(heap) {
    return freeRuns(heap).reduce((total, run) => total + run.pages, 0);
}

assert.equal(writeExtent(0x2340), 0x2352, "the production aim writes 0x2352 bytes");
assert.equal(writeExtent(0x340), 0x352, "the short aim writes 0x352 bytes");
assert.ok(writeExtent(0x340) * 10 < writeExtent(0x2340),
          "the short aim writes less than a tenth of the production aim");

/* ----- Slab mechanics: cursor order, move-to-front, page lifetime ----- */

{
    const {classHeap} = freshHeap();
    const chunks = [];

    for (let index = 0; index < 5; index++) {
        chunks.push(allocateChunk(classHeap, BUFFER_CLASS));
    }

    assert.deepEqual(chunks.map(chunk => chunk.index), [0, 1, 2, 3, 4],
                     "a fresh slab serves its chunks from the bottom up");
    assert.equal(slabsOf(classHeap, BUFFER_CLASS).length, 0,
                 "a full slab leaves the class list");

    freeChunk(classHeap, BUFFER_CLASS, chunks[2]);

    const slabs = slabsOf(classHeap, BUFFER_CLASS);

    assert.equal(slabs.length, 1, "the release puts the slab back at the head");
    assert.equal(slabs[0].free[0], 2, "the released chunk is the next one served");

    const recycled = allocateChunk(classHeap, BUFFER_CLASS);

    assert.equal(recycled.index, 2, "the cursor is LIFO for released chunks");
}

{
    const {pageHeap, classHeap} = freshHeap();
    const chunks = [];

    for (let index = 0; index < 5; index++) {
        chunks.push(allocateChunk(classHeap, BUFFER_CLASS));
    }

    const before = freePageTotal(pageHeap);

    for (let index = 4; index > 0; index--) {
        freeChunk(classHeap, BUFFER_CLASS, chunks[index]);
    }

    assert.equal(freePageTotal(pageHeap), before,
                 "the page stays allocated while one chunk is held");

    freeChunk(classHeap, BUFFER_CLASS, chunks[0]);

    assert.equal(freePageTotal(pageHeap), before + 1, "the last release returns the page");
}

console.log("heap-placement: ok");
