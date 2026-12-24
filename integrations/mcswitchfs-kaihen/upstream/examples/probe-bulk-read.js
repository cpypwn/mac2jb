/*
 * Probe whether the root-scan chunks can be scanned from a JS typed array.
 *
 * Usage:
 *   npm run send -- --entry examples/probe-bulk-read.js <console-ip>
 *   npm run session -- --label bulk --entry probe-bulk-read \
 *       --clean-marker "PROBE BULK READ DONE" <console-ip>
 *
 * THE PRIZE. The root scan spends 1.4 s (measured: `FSP root: … scan=1.4s ·
 * chunks=31 · reads=634787`) reading 31 chunks of 160 KiB one qword at a time
 * through `read64`. The same predicate over a `Uint32Array` costs ~130 ms, so the
 * whole question is whether the payload can index native memory directly.
 *
 * WHAT WAS SETTLED ON 2026-12-13 (log 20261213-132238), so nobody re-runs it:
 *   - `get_backing_store` returns `[obj+0x30] + [obj+0x28]`, and on a real typed
 *     array the 8-byte read at +0x30 carries a neighbour field in its high half
 *     (`baseHigh=0x23b4`). The sum lands 0x23b4_0000_0000 above the buffer, which
 *     nothing can read or write: it killed the process three times.
 *   - The real data address is `[obj+0x28]` alone. `base_pointer` is 0 for a plain
 *     view (`baseLow=0`), and that value sits in the game heap beside `allocPage`
 *     buffers, so it is a normal address.
 *   - `IStorage::Read` cannot carry it anyway: a HIPC B descriptor encodes 39 bits
 *     (`src/core/ipc/storage.js:122`), and the kernel answers 0xd401 above that.
 *   - `addrof`, `addrof_compressed`, `addrof_unstable` and `cage_base` are all in
 *     scope in loader mode as well as in persist mode, because the payload is
 *     eval'd inside the core's function body (`payloads/core.js:1364`).
 *
 * What this probe does with that: it takes a throwaway `Uint32Array`, points its
 * external pointer at a buffer filled by `IStorage::Read`, verifies the view against
 * the same bytes through `read64`, times the scan, then restores the pointer. No
 * copy, no loader patch, no IPC buffer.
 *
 * Read-only on the filesystem: one content storage, read at offset 0.
 */

import coreRuntime from "../src/core/runtime.mjs";

const {
    allocPage,
    beginAllocationTracking,
    closeHandle,
    endAllocationTracking,
    freeTrackedAllocations,
    ipcStorageRead,
    log,
    openContentStorage,
    openFspSession,
    read64,
    write64
} = coreRuntime;

/* Same chunk shape the root capture uses: ROOT_CAPTURE_CHUNK and ROOT_CAPTURE_CHUNKS. */
const CHUNK_BYTES = 0x28000;
const CHUNK_COUNT = 31;

/* A full 16 KiB sample: long enough to time the read64 baseline, short enough to keep it quick. */
const NATIVE_SAMPLE_BYTES = 0x4000;

/* Qwords compared between the repointed view and the same buffer read through read64. */
const VERIFY_QWORDS = 64;

const SCAN_PASSES = 5;

/*
 * Date.now() counts milliseconds, and the JS pass over one chunk is faster than
 * that, so each timed pass repeats and divides.
 */
const TIMED_REPEATS = 20;

/* Words the production scan reads for one full capture, from the logs. */
const PRODUCTION_WORDS = 634787;

const CANONICAL_MIN = 0x100000000n;
const CANONICAL_MAX = 0x8000000000n;

export async function run() {
    await log("==========================");
    await log("Bulk-read probe (root scan)");
    await log("==========================");
    await log("Chunk=0x" + CHUNK_BYTES.toString(16) + " × " + CHUNK_COUNT + " · production reads=" +
        PRODUCTION_WORDS + " words. Read-only: one content storage, offset 0.");

    const tracker = beginAllocationTracking();

    if (!tracker) {
        await log("FATAL: another payload is using allocation tracking.");
        return;
    }

    let repointed = false;

    try {
        await reportPrimitives();

        const addrofProbe = await probeAddrof();
        const nativeBuffer = await withContentStorage(readNativeSample) || 0n;

        if (addrofProbe.usable && nativeBuffer) {
            repointed = await probeRepointAndScan(nativeBuffer);
        }

        if (repointed) {
            await log("VERDICT: the payload points its own Uint32Array at the capture buffer and scans it." +
                " No copy, no loader patch, no IPC buffer, same predicates and same order.");
        } else if (addrofProbe.usable) {
            await log("VERDICT: addrof works but the repointed view did not verify." +
                " Keep the read64 scan until the layout is re-measured.");
        } else {
            await log("VERDICT: addrof is not in scope in this mode; the read64 scan stays." +
                " A persisted core provides it if the fast path is ever needed there.");
        }
    } catch (error) {
        await log("PROBE ERROR: " + String(error?.message || error));
    } finally {
        if (endAllocationTracking(tracker)) {
            const freed = freeTrackedAllocations(tracker);

            await log("Allocations released: " + freed.callsCompleted + "/" + freed.attempted + ".");
        }

        await log("PROBE BULK READ DONE");
    }
}

/**
 * Report the primitives this payload can see, and the two loader anchors.
 *
 * `typeof` is safe on an identifier the core never declared, so this doubles as the
 * availability test for every route.
 */
export async function reportPrimitives() {
    const names = [
        {name: "get_backing_store", probe: () => typeof get_backing_store},
        {name: "read_buffer", probe: () => typeof read_buffer},
        {name: "write_buffer", probe: () => typeof write_buffer},
        {name: "addrof", probe: () => typeof addrof},
        {name: "cage_base", probe: () => typeof cage_base},
        {name: "main_base", probe: () => typeof main_base},
        {name: "sdk_base", probe: () => typeof sdk_base},
        {name: "malloc", probe: () => typeof malloc}
    ];
    const seen = [];

    for (const entry of names) {
        let kind;

        try {
            kind = entry.probe();
        } catch (error) {
            kind = "throws: " + String(error?.message || error);
        }

        seen.push(entry.name + "=" + kind);
    }

    await log("PRIMITIVES: " + seen.join(" · "));
    await log("ANCHORS: main_base=" + hexOrNone(anchorValue("main_base")) +
        " · sdk_base=" + hexOrNone(anchorValue("sdk_base")) +
        " · cage_base=" + hexOrNone(anchorValue("cage_base")) + ".");
}

/**
 * Does the payload's scope already hold `addrof`, and is the field layout usable?
 *
 * Only reads inside the V8 cage, at addresses `addrof` hands back, so nothing here
 * can fault on a data pointer. The decisive check is the delta between two views of
 * one `ArrayBuffer` taken at byteOffset 0 and 0x100: a data address that is decoded
 * correctly makes them exactly 0x100 apart, and that pins the layout without
 * writing anything.
 *
 * @returns {object} `{usable, dataAddress}`
 */
export async function probeAddrof() {
    await log("ADDROF: addrof=" + typeof addrof + " · addrof_compressed=" + typeof addrof_compressed +
        " · addrof_unstable=" + typeof addrof_unstable + " · cage_base=" + typeof cage_base);

    if (typeof addrof !== "function") {
        await log("ADDROF: not in scope; the fast path needs it from the core.");

        return {usable: false};
    }

    const shared = new ArrayBuffer(0x4000);
    const first = new Uint8Array(shared, 0);
    const second = new Uint8Array(shared, 0x100);
    const cageKnown = typeof cage_base === "bigint";
    const resolved = [];

    for (const entry of [{name: "offset0", view: first}, {name: "offset100", view: second}]) {
        const object = addrof(entry.view);
        const external = read64(object + 0x28n);
        const baseWord = read64(object + 0x30n);
        const baseLow = Number(baseWord & 0xFFFFFFFFn);
        const baseHigh = Number((baseWord >> 32n) & 0xFFFFFFFFn);

        /*
         * `base_pointer` is a 4-byte compressed field on a real typed array, so the
         * high half of the 8-byte read is another field entirely. A plain view over an
         * ArrayBuffer leaves it at zero, and then the external pointer is the address.
         */
        let data = external;

        if (baseLow !== 0 && baseLow !== 1) {
            data = (cageKnown ? cage_base : 0n) + BigInt(baseLow & ~1) + external;
        }

        await log("ADDROF " + entry.name + ": object=0x" + object.toString(16) +
            " · external=0x" + external.toString(16) +
            " · baseLow=0x" + baseLow.toString(16) + " · baseHigh=0x" + baseHigh.toString(16) +
            " · data=0x" + data.toString(16) + ".");

        resolved.push(data);
    }

    const delta = resolved[1] - resolved[0];
    const usable = resolved.every(address => address > 0n) && delta === 0x100n;

    await log("ADDROF: delta=0x" + delta.toString(16) + " (want 0x100) · usable=" + usable +
        (usable ? " · the fast path is available in this mode." :
            " · the formula or the layout needs work before any write."));

    return {usable, dataAddress: resolved[0]};
}

/**
 * Point a throwaway `Uint32Array` at the native buffer, verify it, and time the scan.
 *
 * This is the trick the loader plays on its own `fake_rop`: write the buffer address
 * into `external_pointer` and zero `base_pointer`. Here the payload does it for
 * itself, with `addrof` and the raw `read64` already in scope.
 *
 * The pointer is restored before returning. Leaving it would make V8 free a buffer
 * the payload does not own when the array is collected.
 *
 * @param {bigint} nativeBuffer A buffer filled by IStorage::Read.
 * @returns {boolean} Whether the repointed view read back the same bytes.
 */
export async function probeRepointAndScan(nativeBuffer) {
    const view = new Uint32Array(CHUNK_BYTES / 4);
    const object = addrof(view);
    const savedExternal = read64(object + 0x28n);
    const savedBase = read64(object + 0x30n);
    let verified = false;

    await log("REPOINT: view object=0x" + object.toString(16) + " · external=0x" +
        savedExternal.toString(16) + " · base=0x" + savedBase.toString(16) +
        " · target=0x" + nativeBuffer.toString(16) + ".");

    try {
        write64(object + 0x28n, nativeBuffer);
        write64(object + 0x30n, 0n);

        const mismatches = [];

        for (let index = 0; index < VERIFY_QWORDS; index++) {
            const fromJs = BigInt(view[index * 2]) | (BigInt(view[index * 2 + 1]) << 32n);

            if (fromJs !== read64(nativeBuffer + BigInt(index * 8))) {
                mismatches.push(index);

                if (mismatches.length >= 4) {
                    break;
                }
            }
        }

        verified = mismatches.length === 0;

        await log("REPOINT: " + VERIFY_QWORDS + " qwords compared · mismatches=" +
            (mismatches.length ? mismatches.join(",") : "none") + " · verified=" + verified + ".");

        if (verified) {
            await timeViews(view, nativeBuffer);
        }
    } finally {
        write64(object + 0x28n, savedExternal);
        write64(object + 0x30n, savedBase);

        await log("REPOINT: pointer restored, the array owns its own buffer again.");
    }

    return verified;
}

/**
 * Time the JS scan on the repointed view against the read64 loop on the same bytes.
 *
 * The JS pass indexes a `Uint32Array` at an 8-byte stride and decides on the high
 * word, which is the same decision `isCanonicalPointer` makes: 0x100000000 <= value
 * < 0x8000000000 and a multiple of 8. The native pass calls read64 once per qword,
 * exactly like the production scan.
 */
async function timeViews(view, nativeBuffer) {
    let jsBest = Infinity;
    let jsHits = 0;

    for (let pass = 0; pass < SCAN_PASSES; pass++) {
        const startedAt = Date.now();

        for (let repeat = 0; repeat < TIMED_REPEATS; repeat++) {
            jsHits = countCanonicalU32(view);
        }

        jsBest = Math.min(jsBest, (Date.now() - startedAt) / TIMED_REPEATS);
    }

    const qwords = view.length / 2;
    const jsPerChunkMs = Math.max(jsBest, 1 / TIMED_REPEATS) * (CHUNK_BYTES / 8 / qwords);
    const jsPerWordUs = jsPerChunkMs * 1000 / (CHUNK_BYTES / 8);

    await log("SCAN SPEED: u32 " + qwords + " qwords in " + jsBest.toFixed(2) + "ms (" + jsHits +
        " canonical) · " + jsPerWordUs.toFixed(4) + "us/word · full capture " +
        (jsPerChunkMs * CHUNK_COUNT).toFixed(0) + "ms.");

    const nativeWords = NATIVE_SAMPLE_BYTES / 8;
    let nativeBest = Infinity;
    let nativeHits = 0;

    for (let pass = 0; pass < SCAN_PASSES; pass++) {
        const startedAt = Date.now();
        const hits = countCanonicalNative(nativeBuffer, nativeWords);

        nativeBest = Math.min(nativeBest, Date.now() - startedAt);
        nativeHits = hits;
    }

    const nativePerWordUs = nativeBest * 1000 / nativeWords;
    const ratio = nativePerWordUs / Math.max(jsPerWordUs, 0.0001);

    await log("SCAN SPEED: read64 " + nativeWords + " qwords in " + nativeBest + "ms (" + nativeHits +
        " canonical) · " + nativePerWordUs.toFixed(4) + "us/word · full capture " +
        (nativePerWordUs * PRODUCTION_WORDS / 1000).toFixed(0) + "ms.");
    await log("SCAN SPEED: the repointed view is " + ratio.toFixed(1) + "x cheaper per word on this boot.");
}

/**
 * Read one sample from the content storage into a native buffer.
 *
 * The native buffer is how the payload already holds every read: `allocPage` memory,
 * which every primitive and every ROP call touches safely.
 *
 * @param {number} storage Content storage handle.
 * @returns {bigint} The buffer address, or 0n.
 */
async function readNativeSample(storage) {
    const buffer = allocPage(CHUNK_BYTES);

    if (!buffer) {
        await log("NATIVE SAMPLE: could not allocate 160 KiB.");
        return 0n;
    }

    const read = ipcStorageRead(storage, 0, NATIVE_SAMPLE_BYTES, buffer);

    if (read.error !== 0) {
        await log("NATIVE SAMPLE: read failed · error=0x" + Number(read.error).toString(16) + ".");
        return 0n;
    }

    await log("NATIVE SAMPLE: 0x" + NATIVE_SAMPLE_BYTES.toString(16) + " at 0x" +
        buffer.toString(16) + " · offset 0 of the content storage.");

    return buffer;
}

/** Open one content storage, run `work`, then close everything. */
async function withContentStorage(work) {
    const session = openFspSession();

    if (!session) {
        await log("STORAGE: could not open an fsp-srv session.");
        return null;
    }

    let storage = 0;

    try {
        storage = openContentStorage(session);

        if (!storage) {
            await log("STORAGE: could not open a content storage.");
            return null;
        }

        return await work(storage);
    } finally {
        if (storage) {
            closeHandle(storage);
        }

        closeHandle(session);
    }
}

/** Count the qwords that satisfy the production canonical-pointer test. */
function countCanonicalU32(words) {
    let hits = 0;

    for (let index = 0; index + 1 < words.length; index += 2) {
        const low = words[index];
        const high = words[index + 1];

        if (high === 0 || high > 0x7F || (low & 7) !== 0) {
            continue;
        }

        hits++;
    }

    return hits;
}

/** The same test through the arbitrary-read primitive, one call per qword. */
function countCanonicalNative(base, words) {
    let hits = 0;

    for (let index = 0; index < words; index++) {
        const value = read64(base + BigInt(index * 8));

        if (value < CANONICAL_MIN || value >= CANONICAL_MAX || value % 8n !== 0n) {
            continue;
        }

        hits++;
    }

    return hits;
}

/** Read a loader anchor without dereferencing it. */
function anchorValue(name) {
    if (name === "cage_base") {
        return typeof cage_base === "bigint" ? cage_base : null;
    }

    if (name === "main_base") {
        return typeof main_base === "bigint" ? main_base : null;
    }

    return typeof sdk_base === "bigint" ? sdk_base : null;
}

/** Print a BigInt or a placeholder. */
function hexOrNone(value) {
    return value === null || value === undefined ? "none" : "0x" + value.toString(16);
}
