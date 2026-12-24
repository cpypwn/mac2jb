/*
 * Host-side test for the root capture scan and its four-slot word ring.
 *
 * scanRootDomainChunkPrefiltered folds the owner scan into the domain pass and now
 * reuses the word it reads at +0x20 as the candidate's first word four iterations
 * later. This test freezes the pre-ring loop as a reference, feeds both the same
 * synthetic chunk, and compares every candidate, owner and array it finds. It also
 * pins the read budget: one qword per offset where the reference needs two.
 *
 * The payload reads native memory through read64/read32/read8. The test backs those
 * with a DataView over a synthetic chunk, so the scan code under test runs unchanged.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import {ROOT} from "./bundle.mjs";

const CHUNK = 0x28000;
const BASE = 0x7F000000000n;
const HEADER0 = 0x010142010105C281n;
const HEADER1 = 0x7E7E7E7E7E7E7E7En;
const OWNER_SIZE = 0x80000n;

/* The analysis files are classic payload scripts: they declare their object as a global. */
for (const file of ["bytes.js", "root-layout.js"]) {
    vm.runInThisContext(fs.readFileSync(path.join(ROOT, "src", "core", "analysis", file), "utf8"));
}

const chunk = new Uint8Array(CHUNK);
const view = new DataView(chunk.buffer);
let nativeReads = 0;

function offsetOf(pointer) {
    return Number(pointer - BASE);
}

function read64(pointer) {
    nativeReads++;
    return view.getBigUint64(offsetOf(pointer), true);
}

function read32(pointer) {
    nativeReads++;
    return view.getUint32(offsetOf(pointer), true);
}

function read8(pointer) {
    nativeReads++;
    return view.getUint8(offsetOf(pointer));
}

globalThis.__CIVSWITCH_CORE_API__ = {
    AnalysisBytes: globalThis.AnalysisBytes,
    RootLayout: globalThis.RootLayout,
    read8,
    read32,
    read64
};

const {recordRootDomainCandidate, scanRootDomainChunkPrefiltered, scanRootDomainChunkFromView,
    isWordEqual, isZeroWord, u32Low} =
    await import(new URL("../src/core/helpers/scan.mjs", import.meta.url).href);

// ----- 32-bit half comparison -----

/*
 * The retained-array and retained-owner predicates compare qwords as two 32-bit halves,
 * because a BigInt rebuild per candidate cost 9.7 ms per chunk. readU64LE stays the
 * reference: the two must take the same decision on the same bytes, so a transposed half
 * or a lost sign bit fails here instead of silently changing which records the scan keeps.
 */
let seed = 0x5EED;

function nextByte() {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed >>> 16) & 0xFF;
}

const halfProbe = new Uint8Array(64);

for (let round = 0; round < 256; round++) {
    for (let index = 0; index < halfProbe.length; index++) {
        if (round % 4 === 0) {
            halfProbe[index] = 0;
        } else if (round % 4 === 1) {
            halfProbe[index] = 0xFF;
        } else if (round % 4 === 2) {
            halfProbe[index] = index % 8 === 3 ? 0x80 : nextByte();
        } else {
            halfProbe[index] = nextByte();
        }
    }

    for (const offset of [0, 8, 16, 24, 32, 56]) {
        const qword = AnalysisBytes.readU64LE(halfProbe, offset);
        const low = Number(qword & 0xFFFFFFFFn);
        const high = Number(qword >> 32n);

        assert.equal(u32Low(halfProbe, offset), low, "low half matches the qword");
        assert.equal(u32Low(halfProbe, offset + 4), high, "high half matches the qword");
        assert.ok(isWordEqual(halfProbe, offset, low, high), "both halves equal the qword");
        assert.ok(!isWordEqual(halfProbe, offset, low, high ^ 1), "a flipped high half misses");
        assert.equal(isZeroWord(halfProbe, offset), qword === 0n, "zero test matches the qword");
    }
}

// ----- Synthetic chunk -----

const ROOT_VPTR = 0x200000000n;
const DOMAIN_FIRST = ROOT_VPTR + 0x28E0n;
const DOMAIN_SECOND = DOMAIN_FIRST + 0x58n;
const DOMAIN_MANAGER = 0x300000000n;

/* One full domain wrapper, one at the last offset the scan visits. */
const DOMAIN = 0x1000;
const DOMAIN_EDGE = CHUNK - 0x20;
const FALSE_POSITIVE = 0x4000;

/* One owner record. */
const OWNER = 0x2000;

/* One owned array, plus a header match too close to the chunk end to qualify. */
const ARRAY = 0x3000;
const ARRAY_TRUNCATED = 0x27E00;

function writeU64(offset, value) {
    view.setBigUint64(offset, BigInt(value), true);
}

function writeOwner(offset) {
    writeU64(offset + 0x20, OWNER_SIZE);
    writeU64(offset + 0x28, 0x4000n);
    writeU64(offset + 0x50, 0x5A0n);
    view.setUint32(offset + 0x58, 10, true);
    writeU64(offset + 0x60, 14n);
}

function writeDomain(offset) {
    writeU64(offset, DOMAIN_FIRST);
    writeU64(offset + 8, DOMAIN_SECOND);
    writeU64(offset + 0x18, DOMAIN_MANAGER);
}

writeDomain(DOMAIN);
writeDomain(DOMAIN_EDGE);
writeOwner(OWNER);

writeU64(ARRAY, HEADER0);
writeU64(ARRAY + 8, HEADER1);

/* First word matches the plan header but the second does not: the conditional +8 read. */
writeU64(FALSE_POSITIVE, HEADER0);
writeU64(FALSE_POSITIVE + 8, HEADER1 ^ 0x1n);

/* A real array header placed where its 0x5A0-byte record would overrun the chunk. */
writeU64(ARRAY_TRUNCATED, HEADER0);
writeU64(ARRAY_TRUNCATED + 8, HEADER1);

// ----- The pre-ring loop, frozen as the reference -----

function referenceScan(input) {
    const chunkLength = input.config.ROOT_CAPTURE_CHUNK;
    const candidates = input.candidates.slice();
    const seen = {...input.seen};
    const owners = [];
    const arrays = [];
    let hotReads = 0;

    for (let offset = 0; offset + 0x20 <= chunkLength; offset += 8) {
        const pointer = input.buffer + BigInt(offset);

        if (offset + 0x78 <= chunkLength) {
            hotReads++;

            if (read64(pointer + 0x20n) === input.retainedOwnerSize &&
                read64(pointer + 0x28n) === 0x4000n &&
                read64(pointer + 0x50n) === 0x5A0n &&
                read32(pointer + 0x58n) === 10 &&
                read64(pointer + 0x60n) === 14n) {
                owners.push((input.chunkAddress + offset).toString(16));
            }
        }

        hotReads++;
        const first = read64(pointer);
        let second;

        if (input.scanRetainedArrays && offset + 0x5A0 <= chunkLength &&
            first === input.retainedHeader0) {
            second = read64(pointer + 8n);

            if (second === input.retainedHeader1 &&
                read8(pointer + 0x10n) === 0 &&
                read64(pointer + 0x18n) === 0n &&
                read64(pointer + 0x20n) === 0n &&
                read64(pointer + 0x28n) === 0n) {
                arrays.push((input.chunkAddress + offset).toString(16));
            }
        }

        if (first < 0x28E0n || !RootLayout.isCanonicalPointer(first)) {
            continue;
        }

        if (second === undefined) {
            second = read64(pointer + 8n);
        }

        if (second - first !== 0x58n) {
            continue;
        }

        const rootVptr = first - 0x28E0n;

        if (!RootLayout.isCanonicalPointer(second) ||
            !RootLayout.isCanonicalPointer(rootVptr) ||
            rootVptr + 0x5880n >= 0x8000000000n) {
            continue;
        }

        const manager = read64(pointer + 0x18n);
        const candidate = recordRootDomainCandidate(input.chunkAddress + offset,
                                                    first, second, manager);

        if (!candidate) {
            continue;
        }

        const key = candidate.address.toString(16) + ":" +
            candidate.rootVptr.toString(16) + ":" + candidate.manager.toString(16);

        if (!seen[key]) {
            seen[key] = true;
            candidates.push(candidate);
        }
    }

    return {candidates, seen, owners, arrays, hotReads};
}

// ----- Shared input -----

function buildInput() {
    const input = {
        buffer: BASE,
        chunkAddress: Number(BASE),
        carry: null,
        candidates: [],
        seen: {},
        config: {ROOT_CAPTURE_CHUNK: CHUNK, CONTROL_SIZE: 0x4000},
        scanRetainedArrays: true,
        retainedHeader0: HEADER0,
        retainedHeader1: HEADER1,
        retainedOwnerSize: OWNER_SIZE,
        rememberRetainedArray: () => {},
        rememberRetainedOwner: () => {},
        copyNativeBytes: (pointer, length) =>
            Array.from(chunk.subarray(offsetOf(pointer), offsetOf(pointer) + length))
    };

    return input;
}

function collect(input) {
    const owners = [];
    const arrays = [];

    input.rememberRetainedOwner = (address) => owners.push(address.toString(16));
    input.rememberRetainedArray = (address) => arrays.push(address.toString(16));
    return {owners, arrays};
}

function fingerprint(candidates) {
    return candidates.map(candidate => [
        candidate.address.toString(16),
        candidate.first.toString(16),
        candidate.second.toString(16),
        candidate.rootVptr.toString(16),
        candidate.manager.toString(16)
    ].join("/")).sort();
}

// ----- Equivalence -----

const reference = referenceScan(buildInput());

const realInput = buildInput();
const collected = collect(realInput);
nativeReads = 0;
const real = scanRootDomainChunkPrefiltered(realInput);
const realNativeReads = nativeReads;

assert.deepEqual(fingerprint(real.candidates), fingerprint(reference.candidates),
                 "candidates differ from the pre-ring reference");
assert.deepEqual(collected.owners.slice().sort(), reference.owners.slice().sort(),
                 "owner records differ from the pre-ring reference");
assert.deepEqual(collected.arrays.slice().sort(), reference.arrays.slice().sort(),
                 "array records differ from the pre-ring reference");

/* Fixtures the comparison would be vacuous without. */
assert.equal(real.candidates.length, 2, "expected the two synthetic domain wrappers");
assert.equal(collected.owners.length, 1, "expected the one synthetic owner");
assert.equal(collected.arrays.length, 1, "expected the one array whose record fits the chunk");

// ----- Read budget -----

const offsets = Math.floor((CHUNK - 0x20) / 8) + 1;
const ownerOffsets = Math.floor((CHUNK - 0x78) / 8) + 1;

assert.equal(real.reads, offsets,
             "the ring must read exactly one qword per visited offset");
assert.equal(reference.hotReads, offsets + ownerOffsets,
             "the reference must read the first word and the owner word at every offset");

/*
 * The counter must match what the scan really read: the two hot words, plus the four
 * owner tail fields of the one owner, the five array-header reads, the false
 * positive's +8, the +8 and +0x18 of the two domain wrappers, and the two extra +8
 * reads the wrapper's canonical second word and manager trigger on their own offsets.
 */
const conditionalReads = 4 + 5 + 1 + 2 + 2 + 2;

assert.equal(realNativeReads, real.reads + conditionalReads,
             "the reported read count must match the native reads the scan performed");
assert.equal(reference.hotReads - real.reads, ownerOffsets,
             "the ring must save one read per reusable owner word");

// ----- The view pass must decide exactly what the native pass decides -----

/*
 * The payload can point one of its own Uint32Array at the capture buffer and index it,
 * which removes one read64 per offset (PLAT-10). That pass is a second implementation
 * of the same decisions, so it is held to the same result: same candidates, same owner
 * and array records, and strictly fewer native reads.
 */
const viewInput = buildInput();
viewInput.words = new Uint32Array(chunk.buffer);
const viewCollected = collect(viewInput);
nativeReads = 0;
const fromView = scanRootDomainChunkFromView(viewInput);
const viewNativeReads = nativeReads;

assert.deepEqual(fingerprint(fromView.candidates), fingerprint(real.candidates),
                 "the view pass finds different candidates than the native pass");
assert.deepEqual(viewCollected.owners.slice().sort(), collected.owners.slice().sort(),
                 "the view pass finds different owner records");
assert.deepEqual(viewCollected.arrays.slice().sort(), collected.arrays.slice().sort(),
                 "the view pass finds different array records");
assert.ok(viewNativeReads < realNativeReads,
          "the view pass must read less than the native pass (" + viewNativeReads +
          " vs " + realNativeReads + ")");

console.log("  ok    scan ring: " + real.reads + " hot reads vs " + reference.hotReads +
            " before, " + real.candidates.length + " candidates, " +
            collected.owners.length + " owner(s), " + collected.arrays.length + " array(s)" +
            "; view pass " + viewNativeReads + " native reads vs " + realNativeReads);
