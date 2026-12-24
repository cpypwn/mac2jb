/*
 * Host-side test for the window score. The real capture only exists on the console, so
 * this test drives the scorer over synthetic buffers with the known structure geometry:
 * a descriptor carries 0x4000 at +0x28, the owner carries 0x5A0 at +0x50, and block
 * pointers are aligned values in [2^32, 2^39).
 */

import assert from "node:assert/strict";

globalThis.__CIVSWITCH_CORE_API__ = {
    waitMs: () => Promise.resolve()
};

const {scoreCaptureWindow} = await import("../src/core/steps/discovery.mjs");

const STRIDE = 0x10;
const BASE = 0x100000n;

/** Build a reader over a sparse map of BigInt words. Unmapped words read as 0. */
function readerOf(words) {
    return offset => words.get(BASE + BigInt(offset)) ?? 0n;
}

function sparse(entries) {
    const words = new Map();

    for (const [offset, value] of entries) {
        words.set(BASE + BigInt(offset), value);
    }

    return words;
}

// ----- a barren window: nothing but file bytes -----

const barren = sparse([[0x10, 0x61df639c95ac6da4n], [0x20, 0xd046552801000000n]]);
const barrenScore = scoreCaptureWindow(readerOf(barren), 0, 0x100, STRIDE);

assert.deepEqual(barrenScore, {words: 16, caps: 0, tables: 0, ptrs: 0, blockPtrs: 0});

// ----- a window carrying the documented structures -----

const structured = sparse([
    [0x30, 0x4000n],             // descriptor block capacity, on the 16-byte grid
    [0x50, 0x5A0n],              // owner bucket table size
    [0x60, 0x5d75644000n],       // aligned block pointer
    [0x70, 0x5d7564c123n],       // canonical pointer, unaligned
    [0x80, 0x100000000n]         // first canonical value, aligned
]);
const structuredScore = scoreCaptureWindow(readerOf(structured), 0, 0x100, STRIDE);

assert.deepEqual(structuredScore,
                 {words: 16, caps: 1, tables: 1, ptrs: 3, blockPtrs: 2});

// ----- bounds and stride -----

const cost = {reads: 0};
const countingScore = scoreCaptureWindow(offset => {
    cost.reads++;

    return offset >= 0x20 ? 0x4000n : 0n;
}, 0, 0x40, 8);

assert.equal(countingScore.words, 8);
assert.equal(countingScore.caps, 4);
assert.equal(cost.reads, 8);

/* A word that does not fit the window is not read: the loop stops at the last full word. */
assert.equal(scoreCaptureWindow(() => 0n, 0, 0xC, 8).words, 1);

console.log("Window score tests passed.");
