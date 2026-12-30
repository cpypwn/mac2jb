// Memory helpers: allocation tracking and access to the IPC buffers.

var activeAllocationTracker = null;

function beginAllocationTracking() {
    if (activeAllocationTracker !== null) {
        return null;
    }

    activeAllocationTracker = [];
    return activeAllocationTracker;
}

function endAllocationTracking(tracker) {
    if (activeAllocationTracker !== tracker) {
        return false;
    }

    activeAllocationTracker = null;
    return true;
}

/*
 * Track raw game-heap allocations for a payload that owns one bounded allocation
 * scope. The pointer being tracked is the original malloc result, not the
 * page-aligned address allocPage returns for it.
 */
function allocRawTracked(bytes) {
    const raw = malloc(bytes);

    if (raw && activeAllocationTracker !== null) {
        activeAllocationTracker.push(raw);
    }

    return raw;
}

function freeTrackedAllocations(allocations) {
    var errors = [];
    var callsCompleted = 0;
    for (var i = allocations.length - 1; i >= 0; i--) {
        try {
            free(allocations[i]);
            callsCompleted++;
        } catch (error) {
            errors.push("allocation-" + i + ":" + String(error));
        }
    }

    /*
     * The target's C free() returns nothing, so this only reports that the ROP
     * call went through. It is not proof from the allocator that the block came
     * back.
     */
    return {ok: errors.length === 0, attempted: allocations.length,
        callsCompleted: callsCompleted, errors: errors};
}

// Page-aligned allocation, which the kernel requires for IPC buffers.
function allocPage(bytes) {
    const raw = allocRawTracked(bytes + 0x2000);
    return (raw + 0xFFFn) / 0x1000n * 0x1000n;
}

// Write a null-terminated string into a buffer.
function writeStr(buf, str) {
    for (let i = 0; i < str.length; i++) {
        write8(buf + BigInt(i), BigInt(str.charCodeAt(i)));
    }
    write8(buf + BigInt(str.length), 0n);
}

function write_bytes(addr, bytes) {
    // One write64 per 8 bytes instead of one write8 per byte: the loader's
    // write8 is a per-call hop, so a multi-megabyte write costs eight times
    // fewer calls. The tail uses write8 so any length is exact.
    let i = 0;
    for (; i + 8 <= bytes.length; i += 8) {
        let word = 0n;
        for (let j = 7; j >= 0; j--) {
            word = (word << 8n) | BigInt(bytes[i + j]);
        }
        write64(addr + BigInt(i), word);
    }
    for (; i < bytes.length; i++) {
        write8(addr + BigInt(i), BigInt(bytes[i]));
    }
}

// One read64 per 8 bytes, decomposed with shifts, instead of one read8 per
// byte: the loader's read8 is a per-call hop, and the chain's large reads
// are multi-megabyte. The tail uses read8 so any length is exact.
function read_bytes(addr, len) {
    const out = new Array(len);
    let i = 0;
    for (; i + 8 <= len; i += 8) {
        let word = read64(addr + BigInt(i));
        for (let j = 0; j < 8; j++) {
            out[i + j] = Number(word & 0xFFn);
            word >>= 8n;
        }
    }
    for (; i < len; i++) {
        out[i] = Number(read8(addr + BigInt(i)));
    }
    return out;
}

/* Read a byte range from console memory as a fresh byte array. */
function readMemoryBytes(addr, length) {
    return read_buffer(addr, length);
}

/*
 * Bulk write through a retargeted typed-array view.
 *
 * The loader gives memory as write64 words, one call per eight bytes: staging
 * the field-copy machine (about 1.9 MB of templates and program images) cost
 * ~235 000 calls, ~5 s on the console. A Uint8Array whose view pointers are
 * rewritten stores the bytes with plain V8 element stores instead. The layout
 * is the one scan.mjs proved on console (PLAT-10/PLAT-11): +0x28 external
 * pointer, +0x30 base pointer, per view; the view must read a marker back
 * before it is trusted, and the pointers are restored on every exit.
 */
const BULK_WRITE_MIN_BYTES = 0x1000;
const BULK_WRITE_VIEW_BYTES = 0x40000;
const BULK_WRITE_MARKER = 0x0f1e2d3c4b5a6978n;
const BULK_WRITE_MARKER_BYTES = Object.freeze([0x78, 0x69, 0x5a, 0x4b, 0x3c, 0x2d, 0x1e, 0x0f]);
let bulkWriteState = null;

function bulkWriteView() {
    if (bulkWriteState !== null) {
        return bulkWriteState;
    }

    if (typeof addrof !== "function") {
        bulkWriteState = false;

        return false;
    }

    bulkWriteState = {bytes: new Uint8Array(BULK_WRITE_VIEW_BYTES)};

    return bulkWriteState;
}

function bulkWriteChunk(view, address, chunk) {
    const object = addrof(view.bytes);
    const external = read64(object + 0x28n);
    const base = read64(object + 0x30n);

    write64(address, BULK_WRITE_MARKER);
    write64(object + 0x28n, address);
    write64(object + 0x30n, 0n);

    try {
        for (let index = 0; index < 8; index++) {
            if (view.bytes[index] !== BULK_WRITE_MARKER_BYTES[index]) {
                return false;
            }
        }

        view.bytes.set(chunk, 0);

        /*
         * The store uses the same pointer pair as the read, but a V8 that
         * cached the backing store would still store elsewhere; reading the
         * first bytes back decides it before the caller trusts the write.
         */
        for (let index = 0; index < Math.min(8, chunk.length); index++) {
            if (view.bytes[index] !== chunk[index]) {
                return false;
            }
        }

        return true;
    } finally {
        write64(object + 0x28n, external);
        write64(object + 0x30n, base);
    }
}

function bulkWriteBytes(addr, bytes) {
    const view = bulkWriteView();

    if (!view || typeof bytes.subarray !== "function") {
        return false;
    }

    const capacity = view.bytes.length;
    let offset = 0;

    while (offset < bytes.length) {
        const step = Math.min(capacity, bytes.length - offset);
        const chunk = offset === 0 && step === bytes.length ?
            bytes : bytes.subarray(offset, offset + step);

        if (!bulkWriteChunk(view, addr + BigInt(offset), chunk)) {
            return false;
        }

        offset += step;
    }

    return true;
}

/*
 * Write a byte array to console memory. Large arrays go through the retargeted
 * view; the rest (and any view that fails its marker check) go out as write64
 * words with the tail written byte by byte.
 */
function writeMemoryBytes(addr, bytes) {
    if (bytes.length >= BULK_WRITE_MIN_BYTES && bulkWriteBytes(addr, bytes)) {
        return;
    }

    let offset = 0;

    for (; offset + 8 <= bytes.length; offset += 8) {
        let value = 0n;

        for (let i = 7; i >= 0; i--) {
            value = (value << 8n) | BigInt(bytes[offset + i]);
        }

        write64(addr + BigInt(offset), value);
    }

    for (; offset < bytes.length; offset++) {
        write8(addr + BigInt(offset), BigInt(bytes[offset]));
    }
}
