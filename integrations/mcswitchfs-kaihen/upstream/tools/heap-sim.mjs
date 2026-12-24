/*
 * Host-side model of the fsp-srv heap, from the decrypted 23.0.1 module.
 *
 * Two levels, in the order the service stacks them:
 *
 *   page heap      free lists indexed by block size in pages, split at the bottom of
 *                  the chosen block, coalescing on free (FUN_00208980, FUN_00209180)
 *   class heap     slabs per size class, chunks served from a per-slab cursor and
 *                  pushed back LIFO (FUN_0020afc0, FUN_0020ba20)
 *
 * The model exists to test a placement claim, not to be a general emulator: it keeps
 * only the state a wave can observe through its effects (page runs, slab occupancy,
 * chunk order). Every policy below cites the function it copies.
 *
 * The arithmetic that turns a wave into a marker offset is not duplicated here: it lives
 * in `predictMarkerOffset` in `src/core/config.mjs`, so the tests compare the geometry
 * this model produces against the formula the payload would ship.
 *
 * Size classes come from the module's tables: stride at flat 0x269ad6 (u16, 4-byte
 * stride), pages per slab at flat 0x269ad4, and the size map at flat 0x269a14 (one
 * byte per 16 requested bytes). `fetchClassTables` regenerates them.
 */

export const PAGE_BYTES = 0x1000;

/* Largest request that the class path accepts: aligned size < 0xbf1 (FUN_00205860). */
export const CLASS_SIZE_LIMIT = 0xbf0;

/* Classes the exploit touches. Index is the real class id. */
export const SIZE_CLASSES = {
    13: {stride: 0xd0, pages: 3},
    41: {stride: 0x300, pages: 3},
    42: {stride: 0x330, pages: 1},
    46: {stride: 0x400, pages: 1},
    51: {stride: 0x600, pages: 3},
    54: {stride: 0x800, pages: 1},
    56: {stride: 0xaa0, pages: 2}
};

/* Upper bound of each class's size range, from the map at flat 0x269a14. */
export const SIZE_CLASS_RANGES = [
    [0x0010, 1], [0x0020, 2], [0x0030, 3], [0x0040, 4], [0x0050, 5],
    [0x0060, 6], [0x0070, 7], [0x0080, 8], [0x0090, 9], [0x00a0, 10],
    [0x00b0, 11], [0x00c0, 12], [0x00d0, 13], [0x00e0, 14], [0x00f0, 15],
    [0x0100, 16], [0x0110, 17], [0x0120, 18], [0x0130, 19], [0x0140, 20],
    [0x0150, 21], [0x0160, 22], [0x0170, 23], [0x0180, 24], [0x0190, 25],
    [0x01a0, 26], [0x01b0, 27], [0x01c0, 28], [0x01d0, 29], [0x01e0, 30],
    [0x0200, 31], [0x0210, 32], [0x0220, 33], [0x0240, 34], [0x0260, 35],
    [0x0270, 36], [0x0280, 37], [0x02a0, 38], [0x02d0, 39], [0x02e0, 40],
    [0x0300, 41], [0x0330, 42], [0x0360, 43], [0x0380, 44], [0x03b0, 45],
    [0x0400, 46], [0x0450, 47], [0x0490, 48], [0x04c0, 49], [0x0550, 50],
    [0x0600, 51], [0x0660, 52], [0x06d0, 53], [0x0800, 54], [0x0990, 55],
    [0x0aa0, 56]
];

/* Largest free-list index: sizes at or above it share one list, sorted by address. */
const BIN_LIMIT = 0xff;

/** Map a requested size to its slab class, or 0 when the request takes the page path. */
export function classOfSize(size) {
    if (!Number.isSafeInteger(size) || size <= 0) {
        return 0;
    }

    const rounded = size + 0xf & ~0xf;

    if (rounded > CLASS_SIZE_LIMIT) {
        return 0;
    }

    for (const [limit, classId] of SIZE_CLASS_RANGES) {
        if (rounded <= limit) {
            return classId;
        }
    }

    return 0;
}

/**
 * Create a page heap that behaves like the module's.
 *
 * `base` is the first page address, `pages` the region size. Free blocks live in one
 * list per size bin; a bin holds at most 255 pages of granularity and every larger
 * block lands in the last bin, which is why a carve of a small request can never pick
 * a large block unless no small block is free.
 */
export function createPageHeap({base = 0x10000000, pages}) {
    if (!Number.isSafeInteger(pages) || pages <= 1) {
        throw new Error("page heap needs at least two pages");
    }

    const heap = {base: base, pages: pages, bins: [], nextId: 0};

    for (let size = 0; size <= BIN_LIMIT; size++) {
        heap.bins.push([]);
    }

    insertBlock(heap, {id: heap.nextId++, base: base, pages: pages});
    return heap;
}

function binOf(pages) {
    if (pages >= BIN_LIMIT) {
        return BIN_LIMIT;
    }

    return pages;
}

function insertBlock(heap, block) {
    const bin = heap.bins[binOf(block.pages)];
    bin.push(block);
}

function removeBlock(heap, block) {
    const bin = heap.bins[binOf(block.pages)];
    const at = bin.indexOf(block);

    if (at < 0) {
        throw new Error("block " + block.base.toString(16) + " is not in its bin");
    }

    bin.splice(at, 1);
}

/**
 * Allocate `pages` pages.
 *
 * Selection: the smallest bin that can satisfy the request, then the most recently
 * inserted block of that bin, except in the last bin where the lowest address wins
 * (FUN_00209180 checks `uVar5 == 0xff` for that case). Split: the allocation takes the
 * bottom of the block and the remainder stays free above it (FUN_00208980, `param_2`
 * below 0x100).
 */
export function allocatePages(heap, pages) {
    if (!Number.isSafeInteger(pages) || pages <= 0) {
        throw new Error("invalid page request " + pages);
    }

    for (let size = binOf(pages); size <= BIN_LIMIT; size++) {
        const bin = heap.bins[size];

        if (!bin.length) {
            continue;
        }

        let chosen = bin[bin.length - 1];

        if (size === BIN_LIMIT) {
            chosen = null;

            for (const block of bin) {
                if (block.pages < pages) {
                    continue;
                }

                const better = chosen === null || block.pages < chosen.pages ||
                    (block.pages === chosen.pages && block.base < chosen.base);

                if (better) {
                    chosen = block;
                }
            }

            if (chosen === null) {
                continue;
            }
        }

        removeBlock(heap, chosen);

        if (chosen.pages > pages) {
            insertBlock(heap, {id: heap.nextId++, base: chosen.base + pages * PAGE_BYTES,
                pages: chosen.pages - pages});
        }

        return {base: chosen.base, pages: pages};
    }

    return null;
}

/**
 * Release a block and merge it with free neighbours.
 *
 * The real coalescing walks the per-page block table; the observable result is the
 * same: one free block spanning the merged run.
 */
export function freePages(heap, base, pages) {
    let lowBase = base;
    let lowPages = pages;
    let merged = true;

    while (merged) {
        merged = false;

        for (const bin of heap.bins) {
            for (const block of bin) {
                if (block.base + block.pages * PAGE_BYTES === lowBase) {
                    removeBlock(heap, block);
                    lowBase = block.base;
                    lowPages += block.pages;
                    merged = true;
                    break;
                }

                if (lowBase + lowPages * PAGE_BYTES === block.base) {
                    removeBlock(heap, block);
                    lowPages += block.pages;
                    merged = true;
                    break;
                }
            }

            if (merged) {
                break;
            }
        }
    }

    insertBlock(heap, {id: heap.nextId++, base: lowBase, pages: lowPages});
}

/** Snapshot of the free runs, sorted by address, for assertions and reports. */
export function freeRuns(heap) {
    const runs = [];

    for (const bin of heap.bins) {
        for (const block of bin) {
            runs.push({base: block.base, pages: block.pages});
        }
    }

    runs.sort((left, right) => left.base - right.base);
    return runs;
}

/** Size in pages of the free run that ends exactly at `base`, or 0. */
export function runBelow(heap, base) {
    for (const run of freeRuns(heap)) {
        if (run.base + run.pages * PAGE_BYTES === base) {
            return run.pages;
        }
    }

    return 0;
}

/**
 * Create a class heap on top of a page heap.
 *
 * Per class, `slabs` is the class list in service order: the allocation loop starts at
 * index 0 and unlinks full slabs as it meets them (FUN_0020afc0). A slab keeps
 * `free` as the stack of free chunk indices; the initial chain is ascending, and a
 * release pushes to the front, which is the LIFO cursor (FUN_0020ba20).
 */
export function createClassHeap(pageHeap) {
    return {pageHeap: pageHeap, classes: new Map()};
}

function classState(heap, classId) {
    let state = heap.classes.get(classId);

    if (!state) {
        const spec = SIZE_CLASSES[classId];

        if (!spec) {
            throw new Error("unknown class " + classId);
        }

        state = {spec: spec, slabs: []};
        heap.classes.set(classId, state);
    }

    return state;
}

function slabChunks(spec) {
    return Math.floor(spec.pages * PAGE_BYTES / spec.stride);
}

function carveSlab(heap, classId) {
    const state = classState(heap, classId);
    const spec = state.spec;
    const block = allocatePages(heap.pageHeap, spec.pages);

    if (!block) {
        return null;
    }

    const chunks = slabChunks(spec);
    const free = [];

    for (let index = 0; index < chunks; index++) {
        free.push(index);
    }

    const slab = {base: block.base, pages: spec.pages, chunks: chunks, used: 0, free: free};
    state.slabs.unshift(slab);
    return slab;
}

/**
 * Allocate one chunk of `classId`.
 *
 * Returns `{slab, index, address}`, or null when the page heap cannot carve a slab.
 * The slab list is scanned from the head; a slab whose free stack is empty is full and
 * is unlinked, which is what keeps the head meaningful.
 */
export function allocateChunk(heap, classId) {
    const state = classState(heap, classId);

    for (let at = 0; at < state.slabs.length; at++) {
        const slab = state.slabs[at];

        if (!slab.free.length) {
            state.slabs.splice(at, 1);
            at--;
            continue;
        }

        return serveChunk(state, slab);
    }

    const carved = carveSlab(heap, classId);

    if (!carved) {
        return null;
    }

    return serveChunk(state, carved);
}

function serveChunk(state, slab) {
    const index = slab.free.shift();

    slab.used++;

    /*
     * The real loop unlinks a slab as soon as its cursor runs out, so a full slab never
     * stays in the class list. Keeping that here matters: the next release into it takes
     * the move-to-front branch and the slab becomes the first one served again.
     */
    if (!slab.free.length) {
        const at = state.slabs.indexOf(slab);

        if (at >= 0) {
            state.slabs.splice(at, 1);
        }
    }

    return {slab: slab, index: index, address: slab.base + index * state.spec.stride};
}

/**
 * Release one chunk.
 *
 * A release into a full slab puts the slab back at the head of the class list before
 * pushing the chunk, so the next allocation of that class is served by it
 * (FUN_0020ba20, the move-to-front branch). A slab whose last chunk leaves returns its
 * pages to the page heap.
 */
export function freeChunk(heap, classId, chunk) {
    const state = classState(heap, classId);
    const slab = chunk.slab;

    if (!slab.free.length) {
        const at = state.slabs.indexOf(slab);

        if (at >= 0) {
            state.slabs.splice(at, 1);
        }

        state.slabs.unshift(slab);
    }

    slab.free.unshift(chunk.index);
    slab.used--;

    if (slab.used > 0) {
        return;
    }

    const at = state.slabs.indexOf(slab);

    if (at >= 0) {
        state.slabs.splice(at, 1);
    }

    freePages(heap.pageHeap, slab.base, slab.pages);
}

/** Service order of one class, for assertions. */
export function slabsOf(heap, classId) {
    return classState(heap, classId).slabs.map(slab => ({
        base: slab.base,
        used: slab.used,
        free: slab.free.slice()
    }));
}

/*
 * The wave, as far as placement is concerned.
 *
 * A storage open allocates its descriptor array through the same heap wrapper as the
 * path buffer (FUN_001bc1d0 calls FUN_000694c0), so both live in the class heap. The
 * guards' rename buffers are class 42, and the trigger's normalizer buffer is the
 * 0x301 request of FUN_0006be40.
 */
export const ARRAY_CLASS = 51;
export const BUFFER_CLASS = 42;

export function openStorage(heap) {
    return allocateChunk(heap, ARRAY_CLASS);
}

export function closeStorage(heap, array) {
    freeChunk(heap, ARRAY_CLASS, array);
}

/** One rename holds two class-42 chunks at the moment the trigger allocates. */
export function holdGuard(heap) {
    const first = allocateChunk(heap, BUFFER_CLASS);
    const second = allocateChunk(heap, BUFFER_CLASS);
    return [first, second];
}

export function releaseHeld(heap, chunks) {
    for (const chunk of chunks) {
        freeChunk(heap, BUFFER_CLASS, chunk);
    }
}

export function triggerBuffer(heap) {
    return allocateChunk(heap, BUFFER_CLASS);
}
