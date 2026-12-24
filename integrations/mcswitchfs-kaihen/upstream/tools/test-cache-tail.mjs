/*
 * Host-side test for the cache tail guard. The primed readback fills the owned cache
 * array's slots 1 to 9, and promotion must still recognize the array: the guard accepts a
 * tail of clean descriptors next to the original empty or path-filled tail.
 *
 * The descriptor shape is the one the 2026-12-01 console probe showed: offset, size
 * 0x4000, flags 01 00 01 00, a tag at +0x18, and zeros at +0x20/+0x28. The dirty byte is
 * +0x11.
 */

import assert from "node:assert/strict";

const AnalysisBytes = {
    readU64LE(bytes, offset) {
        let value = 0n;

        for (let i = 7; i >= 0; i--) {
            value = (value << 8n) | BigInt(Number(bytes[offset + i] ?? 0));
        }

        return value;
    },
    toHex(bytes, start, end) {
        let out = "";

        for (let i = start; i < end; i++) {
            out += ("0" + Number(bytes[i] ?? 0).toString(16)).slice(-2);
        }

        return out;
    }
};

globalThis.__CIVSWITCH_CORE_API__ = {waitMs: () => Promise.resolve(), AnalysisBytes};

const {isSafeCacheTail, isSafeCacheTailOrCleanEntries} =
    await import("../src/core/helpers/util.mjs");

const ARRAY_SIZE = 0x5A0;
const STORAGE_SIZE = 0x1288ba0f8;
const TAIL = 0x30;
const ALIAS_OFFSET = 0x1400000;

function blankArray() {
    return new Array(ARRAY_SIZE).fill(0);
}

function writeU64(bytes, offset, value) {
    let word = BigInt.asUintN(64, BigInt(value));

    for (let i = 0; i < 8; i++) {
        bytes[offset + i] = Number(word & 0xFFn);
        word >>= 8n;
    }
}

function writeEntry(bytes, slot, overrides = {}) {
    const start = slot * 0x90;

    writeU64(bytes, start, overrides.offset ?? ALIAS_OFFSET + slot * 0x4000);
    writeU64(bytes, start + 8, overrides.size ?? 0x4000);
    bytes[start + 0x10] = overrides.state ?? 1;
    bytes[start + 0x11] = overrides.dirty ?? 0;
    bytes[start + 0x12] = 1;
    writeU64(bytes, start + 0x18, overrides.tag ?? 0x1d581);
}

function primeAllSlots(bytes) {
    for (let slot = 1; slot < 10; slot++) {
        writeEntry(bytes, slot);
    }
}

/* A contiguous known pathname through the whole tail, exactly what the old guard wants. */
function writePath(bytes) {
    for (let i = TAIL; i < ARRAY_SIZE - 1; i++) {
        bytes[i] = i % 9 === 0 ? 0x2F : 0x41;
    }

    bytes[ARRAY_SIZE - 1] = 0;
}

function check(bytes, expected, label) {
    assert.equal(isSafeCacheTailOrCleanEntries(bytes, TAIL, STORAGE_SIZE), expected, label);
}

// ----- the original shapes keep passing -----

const empty = blankArray();
assert.equal(isSafeCacheTail(empty, TAIL), true);
check(empty, true, "empty array");

const path = blankArray();
writePath(path);
assert.equal(isSafeCacheTail(path, TAIL), true);
check(path, true, "pathname tail");

// ----- a primed array with zero tails is the new shape -----

const primedZeros = blankArray();
primeAllSlots(primedZeros);
assert.equal(isSafeCacheTail(primedZeros, TAIL), false);
check(primedZeros, true, "primed with zero tails");

// ----- a primed array over a pathname keeps the path fragments -----

const primedPath = blankArray();
writePath(primedPath);
primeAllSlots(primedPath);
assert.equal(isSafeCacheTail(primedPath, TAIL), false);
check(primedPath, true, "primed over a pathname");

// ----- the observed console array: plan header then nine primed slots -----

const observed = blankArray();

for (const [index, byte] of [0x01, 0x01, 0x22, 0x03, 0x01, 0x05, 0xc2, 0x81,
    0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e].entries()) {
    observed[index] = byte;
}

observed[0x10] = 0;
observed[0x11] = 1;
observed[0x12] = 1;
observed[0x13] = 1;
observed[0x14] = 0x41;
observed[0x15] = 0x41;
observed[0x16] = 0x41;
observed[0x17] = 0x41;
primeAllSlots(observed);
check(observed, true, "observed console array");

// ----- each rejection keeps the guard strict -----

const dirty = blankArray();
primeAllSlots(dirty);
writeEntry(dirty, 4, {dirty: 1});
check(dirty, false, "dirty slot");

const wrongSize = blankArray();
primeAllSlots(wrongSize);
writeEntry(wrongSize, 2, {size: 0x2000});
check(wrongSize, false, "wrong block size");

const misaligned = blankArray();
primeAllSlots(misaligned);
writeEntry(misaligned, 7, {offset: ALIAS_OFFSET + 1});
check(misaligned, false, "misaligned offset");

const outside = blankArray();
primeAllSlots(outside);
writeEntry(outside, 5, {offset: STORAGE_SIZE});
check(outside, false, "offset outside the storage");

const badTail = blankArray();
primeAllSlots(badTail);
badTail[TAIL + 0x90 + 0x40] = 0x99;
check(badTail, false, "unexpected tail byte");

const badHead = blankArray();
primeAllSlots(badHead);
badHead[TAIL] = 0x99;
check(badHead, false, "unexpected head byte");

// ----- the storage size has to be usable -----

assert.equal(isSafeCacheTailOrCleanEntries(primedZeros, TAIL, 0), false);
assert.equal(isSafeCacheTailOrCleanEntries(primedZeros, TAIL, Number.NaN), false);

console.log("cache tail guard: all checks passed");
