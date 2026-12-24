/*
 * Host-side test for the multi-descriptor alias readback. The real FS cache only exists on
 * the console, so this test fakes the bytes every readback slot returns and checks the
 * verdicts: intact, moved, prime on another descriptor, and the single-slot cleanup read.
 */

import assert from "node:assert/strict";

const BUFFER = 0x8000n;
const memory = new Map();
const slotBytes = new Map();
let reads = 0;
let readOffsets = [];

function hexBytes(hex) {
    const bytes = [];

    for (let index = 0; index < hex.length; index += 2) {
        bytes.push(parseInt(hex.slice(index, index + 2), 16));
    }

    return bytes;
}

globalThis.__CIVSWITCH_CORE_API__ = {
    waitMs: () => Promise.resolve(),
    GADGET_MEMSET: 1n,
    allocPage: () => BUFFER,
    call_rop: (gadget, address, value, count) => {
        for (let index = 0; index < Number(count); index++) {
            memory.set(address + BigInt(index), Number(value) & 0xFF);
        }
    },
    ipcStorageRead: (handle, offset, length, target) => {
        reads++;
        readOffsets.push(offset);

        const bytes = slotBytes.get(offset);

        if (bytes === "error") {
            return {error: 0x5023};
        }

        if (!bytes) {
            return {error: 0};
        }

        for (let index = 0; index < length; index++) {
            memory.set(target + BigInt(index), bytes[index] ?? 0);
        }

        return {error: 0};
    },
    read8: address => BigInt(memory.get(address) ?? 0)
};

const {captureReadbackBaselines, headerLeavesEntryDirty, inspectCandidateCacheAlias} =
    await import("../src/core/helpers/cache.mjs");

const CONFIG = {
    ALIAS_OFFSET: 0x1400000,
    ALIAS_READBACK_SLOTS: 10,
    CONTROL_SIZE: 0x4000
};
const PRIME = "5000000000000000d046552801000000";
const ORIGINAL = "61df639c95ac6da473d636d2c17b888d";
const MOVED = "00112233445566778899aabbccddeeff";

function slotOffset(slot) {
    return CONFIG.ALIAS_OFFSET + slot * CONFIG.CONTROL_SIZE;
}

function slotHex(slot) {
    return ("000000000000000" + slot).slice(-16) + "aaaaaaaaaaaaaaaa";
}

/* Put readable bytes at every slot offset, with optional per-slot overrides. */
function fillSlots(overrides = {}) {
    slotBytes.clear();
    slotBytes.set(slotOffset(0), hexBytes(ORIGINAL));

    for (let slot = 1; slot < 10; slot++) {
        slotBytes.set(slotOffset(slot), hexBytes(slotHex(slot)));
    }

    for (const [slot, value] of Object.entries(overrides)) {
        slotBytes.set(slotOffset(Number(slot)), value === "error" ? "error" : hexBytes(value));
    }
}

function inspect(overrides = {}, extra = {}) {
    fillSlots(overrides);

    return inspectCandidateCacheAlias(0x100, {
        config: CONFIG,
        aliasControlHex: ORIGINAL,
        primeHex: PRIME,
        readbackBaselines: baselines,
        ...extra
    });
}

// ----- baselines: slots 1 to 9 are primed, slot 0 keeps the control read -----

fillSlots();
reads = 0;
readOffsets = [];
const baselines = captureReadbackBaselines(0x100, CONFIG, ORIGINAL);

assert.equal(baselines.length, 10);
assert.equal(baselines[0], ORIGINAL);
assert.equal(baselines[3], slotHex(3));
assert.equal(baselines[9], slotHex(9));
assert.equal(reads, 9);
assert.deepEqual(readOffsets, [1, 2, 3, 4, 5, 6, 7, 8, 9].map(slotOffset));

// ----- a single-descriptor readback primes nothing -----

reads = 0;
const singleBaselines = captureReadbackBaselines(0x100,
                                                 {...CONFIG, ALIAS_READBACK_SLOTS: 1}, ORIGINAL);

assert.deepEqual(singleBaselines, [ORIGINAL]);
assert.equal(reads, 0);

// ----- a failed prime leaves a hole instead of a wrong baseline -----

fillSlots({2: "error"});
const holedBaselines = captureReadbackBaselines(0x100, CONFIG, ORIGINAL);

assert.equal(holedBaselines[2], null);
assert.equal(holedBaselines[3], slotHex(3));

// ----- every slot intact: the alias did not land -----

reads = 0;
readOffsets = [];
const intact = inspect();

assert.equal(intact.state, "original");
assert.equal(intact.slot, null);
assert.equal(intact.readbackHex, ORIGINAL);
/* All nine primed descriptors survived: the copy never reached the array. */
assert.equal(intact.miss, "total");
assert.equal(reads, 10);
assert.deepEqual(intact.slots.map(entry => entry.state),
                 ["original", "intact", "intact", "intact", "intact",
                     "intact", "intact", "intact", "intact", "intact"]);

// ----- the copy changed descriptor 3: displaced, with the landing slot -----

const moved = inspect({3: MOVED});

assert.equal(moved.state, "displaced");
assert.equal(moved.miss, "band");
assert.equal(moved.slot, 3);
assert.equal(moved.primeSlot, null);
assert.equal(moved.readbackHex, MOVED);
assert.equal(moved.slots[3].state, "moved");
assert.equal(moved.slots[2].state, "intact");

// ----- the prime readable on descriptor 2: descending block layout -----

const primeAtTwo = inspect({2: PRIME});

assert.equal(primeAtTwo.state, "displaced");
assert.equal(primeAtTwo.slot, 2);
assert.equal(primeAtTwo.primeSlot, 2);
assert.equal(primeAtTwo.readbackHex, PRIME);

// ----- descriptor 0 shows the prime: still read every slot -----

reads = 0;
const aliased = inspect({0: PRIME});

assert.equal(aliased.state, "aliased");
assert.equal(aliased.miss, "hit");
assert.equal(aliased.slot, 0);
assert.equal(aliased.primeSlot, null);
assert.equal(aliased.readbackHex, PRIME);
assert.equal(reads, 10);
assert.deepEqual(aliased.slots.map(entry => entry.state),
                 ["aliased", "intact", "intact", "intact", "intact",
                     "intact", "intact", "intact", "intact", "intact"]);

// ----- slot 0 aliased but another slot holds the prime: name the landing -----

reads = 0;
const aliasedWithPrime = inspect({0: PRIME, 2: PRIME});

assert.equal(aliasedWithPrime.state, "aliased");
assert.equal(aliasedWithPrime.slot, 0);
assert.equal(aliasedWithPrime.primeSlot, 2);
assert.equal(aliasedWithPrime.readbackHex, PRIME);
assert.equal(reads, 10);
assert.equal(aliasedWithPrime.slots[2].state, "prime");

// ----- the cleanup check asks for one slot and must not scan -----

reads = 0;
const single = inspect({3: MOVED}, {readbackSlots: 1});

assert.equal(single.state, "original");
assert.equal(reads, 1);

// ----- a read error outside slot 0 is recorded, not promoted to a verdict -----

const errored = inspect({4: "error"});

assert.equal(errored.state, "original");
assert.equal(errored.slots[4].state, "error");

// ----- without a baseline the slot is reported as uncompared -----

const partialBaselines = baselines.slice();
partialBaselines[5] = null;
fillSlots();
const partial = inspectCandidateCacheAlias(0x100, {
    config: CONFIG,
    aliasControlHex: ORIGINAL,
    primeHex: PRIME,
    readbackBaselines: partialBaselines
});

assert.equal(partial.state, "original");
/* An uncompared slot is not evidence that the copy landed somewhere else. */
assert.equal(partial.miss, "total");
assert.equal(partial.slots[5].state, "uncompared");

// ----- the dirty byte at +0x11 decides how cleanup may retire the entry -----

const cleanCopy = [0, 0, 0x40, 1, 0, 0, 0, 0, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 1, 0];
assert.equal(headerLeavesEntryDirty(cleanCopy, false), false);
assert.equal(headerLeavesEntryDirty(cleanCopy, true), false);

const signedHeader = new Array(0x28).fill(0x41);
signedHeader[0x11] = 1;
assert.equal(headerLeavesEntryDirty(signedHeader, false), true);

const signedClean = new Array(0x28).fill(0x41);
signedClean[0x11] = 0;
assert.equal(headerLeavesEntryDirty(signedClean, true), false);

assert.equal(headerLeavesEntryDirty([0xC2, 0x80, 0x02, 0], true), true);
assert.equal(headerLeavesEntryDirty([0], false), false);

// ----- a missing baseline or a shared prime makes the verdict unavailable -----

fillSlots();
const noBaseline = inspectCandidateCacheAlias(0x100, {
    config: CONFIG,
    aliasControlHex: ORIGINAL,
    primeHex: ORIGINAL
});

assert.equal(noBaseline.state, "unavailable");
assert.equal(noBaseline.miss, "state");
assert.equal(noBaseline.slot, null);

console.log("alias readback: all checks passed");
