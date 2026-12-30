/*
 * Read-only geometry snapshot of the fsp-srv class allocator, taken after the retained
 * endpoint is installed and before any PID write.
 *
 * The snapshot is deliberately taken after the copy wave and discovery, with the class-2
 * burst pages still held. Its labels are the inputs of the inverse calculation: V's chunk
 * index k, the free and mixed runs below V, the class-42/51/55 partial slabs, the bins,
 * the page map, and the wave parameters that created the temporary charges. The collector
 * never writes to fsp-srv memory and never throws; every refusal is kept in the result.
 */

const PAGE_BYTES = 0x1000;
const POOL_PAGES = 0x600;
const POOL_BYTES = 0x600000;
const STATE_OFFSET = 0xad9000;
const ROOT_VTABLE_OFFSET = 0x2b1420;
const STATE_BYTES = 0xa40;
const PAGE_TABLE_DELTA = 0xa40;
const CLASS_MAP_DELTA = 0x3a40;
const BINS_OFFSET = 0x58;
const EXACT_BINS = 255;
const OVERFLOW_BIN_OFFSET = 0x850;
const BITMAP_OFFSET = 0x858;
const BITMAP_WORDS = 4;
const CLASS_HEADS_OFFSET = 0x878;
const CLASS_COUNT = 57;
const SLAB_NODE_BYTES = 0x50;
const MAX_SLAB_NODES = 64;
const MAX_BIN_BLOCKS = 256;
const BLOCK_BYTES = 0x4000;
const MAX_CACHED_BLOCKS = 128;
const ARRAY_STRIDE = 0x600;
const ARRAY_SLAB_PAGES = 3;
const ARRAY_SLAB_BYTES = ARRAY_SLAB_PAGES * PAGE_BYTES;
const ARRAY_CHUNKS = ARRAY_SLAB_BYTES / ARRAY_STRIDE;
const ARRAY_DESCRIPTOR_BYTES = 0x30;
const MIN_CANONICAL = 0x100000000;
const MAX_CANONICAL = 0x8000000000;
const MAX_STATE_PAGES = 0x40000;
const MAX_SLAB_BYTES = 0x4000000;
const ZERO_SAMPLE_LIMIT = 16;
const NEAR_V_BEFORE = 16;
const NEAR_V_AFTER = 8;
const TOP_ZERO_RUNS = 12;
const PTE_GROUP_CHUNK = 8;

// Flat table 0x269ad4 / 0x269ad6 from the decrypted 23.0.1 FS module: stride (bytes
// per chunk) and page count per slab, indexed by class id.
const CLASS_GEOMETRY = [
    [0x0, 0], [0x10, 1], [0x20, 1], [0x30, 3],
    [0x40, 1], [0x50, 1], [0x60, 3], [0x70, 2],
    [0x80, 1], [0x90, 3], [0xa0, 2], [0xb0, 1],
    [0xc0, 3], [0xd0, 3], [0xe0, 1], [0xf0, 1],
    [0x100, 1], [0x110, 1], [0x120, 1], [0x130, 3],
    [0x140, 3], [0x150, 1], [0x160, 2], [0x170, 1],
    [0x180, 3], [0x190, 1], [0x1a0, 3], [0x1b0, 3],
    [0x1c0, 1], [0x1d0, 3], [0x1e0, 2], [0x200, 1],
    [0x210, 3], [0x220, 2], [0x240, 1], [0x260, 3],
    [0x270, 2], [0x280, 3], [0x2a0, 1], [0x2d0, 3],
    [0x2e0, 2], [0x300, 3], [0x330, 1], [0x360, 3],
    [0x380, 2], [0x3b0, 3], [0x400, 1], [0x450, 3],
    [0x490, 2], [0x4c0, 3], [0x550, 1], [0x600, 3],
    [0x660, 2], [0x6d0, 3], [0x800, 1], [0x990, 3],
    [0xaa0, 2]
];

const CLASS_TABLE = CLASS_GEOMETRY.map(([stride, pages], id) => ({
    id,
    stride,
    pages,
    chunks: stride > 0 ? Math.floor(pages * PAGE_BYTES / stride) : 0
}));

export const PRE_PROMOTION_GEOMETRY = Object.freeze({
    stateOffset: STATE_OFFSET,
    rootVtableOffset: ROOT_VTABLE_OFFSET,
    poolBytes: POOL_BYTES,
    poolPages: POOL_PAGES,
    pageBytes: PAGE_BYTES,
    stateBytes: STATE_BYTES,
    classCount: CLASS_COUNT,
    arrayStride: ARRAY_STRIDE,
    arraySlabPages: ARRAY_SLAB_PAGES
});

/**
 * Collect the allocator geometry at the pre-promotion boundary. Never throws.
 *
 * @param {object} input
 * @param {(address: number, length: number, stage: string) => Promise<number[]>} input.read
 * @param {number} input.rootVptr Verified root vtable pointer.
 * @param {number} input.arrayAddress Retained cache-array address V.
 * @param {object} [input.features] Wave/attempt labels for the inverse calculation.
 * @param {(() => Promise<number[]>|number[])} [input.readCounters] Optional cmd-1009 reader.
 * @param {() => number} [input.now] Clock for elapsed measurement.
 * @returns {Promise<object>} Snapshot with parsed structures, errors and timing.
 */
export async function collectPrePromotionGeometry(input = {}) {
    const {read, rootVptr, arrayAddress = 0, features = null,
        readCounters = null, now = () => Date.now()} = input;
    const startedAt = now();
    const readStats = {calls: 0, bytes: 0};
    const errors = [];
    const snapshot = {
        ok: false,
        stage: "prePromotion",
        features,
        startedAt,
        errors,
        counters: {before: null, after: null, delta: null},
        anchor: null,
        state: null,
        bins: null,
        classes: null,
        classSummaries: null,
        array: null,
        pageMap: null,
        mapping: null,
        stateRecheck: null,
        timing: null
    };
    let countersBefore = null;
    let stateBytes = null;
    let rawRead = null;
    let blockCache = null;
    let signature = false;

    try {
        countersBefore = await readCountersSafely(readCounters);
        snapshot.counters.before = countersBefore;

        if (typeof read !== "function") {
            throw new Error("snapshot has no read callback");
        }

        const anchored = moduleBaseFromRootVptr(rootVptr);

        if (!anchored.ok) {
            throw new Error("anchor refused: " + anchored.reason);
        }

        const pool = anchored.pool;
        const stateAddress = pool.start;

        snapshot.anchor = {
            rootVptr,
            moduleBase: anchored.moduleBase,
            vtableDelta: anchored.vtableDelta,
            pool,
            stateAddress
        };

        rawRead = async (address, length) => {
            if (!isWithinPoolRange(address, length, pool)) {
                throw new Error("read outside pool: 0x" + Number(address).toString(16) +
                    "+" + length);
            }

            readStats.calls++;
            readStats.bytes += length;
            const bytes = await read(address, length, "pre-promotion geometry");

            if (!Array.isArray(bytes) || bytes.length !== length) {
                throw new Error("short geometry read at 0x" + Number(address).toString(16) +
                    ": got " + (Array.isArray(bytes) ? bytes.length : "non-array") +
                    ", expected " + length);
            }

            return bytes;
        };

        blockCache = new Map();

        const boundedRead = async (address, length) => {
            if (!isWithinPoolRange(address, length, pool)) {
                throw new Error("read outside pool: 0x" + Number(address).toString(16) +
                    "+" + length);
            }

            const result = [];
            const end = address + length;
            let at = address;

            while (at < end) {
                const blockIndex = Math.floor((at - pool.start) / BLOCK_BYTES);
                const blockStart = pool.start + blockIndex * BLOCK_BYTES;
                const blockLength = Math.min(BLOCK_BYTES, pool.end - blockStart);
                let bytes = blockCache.get(blockIndex);

                if (!bytes) {
                    if (blockCache.size < MAX_CACHED_BLOCKS) {
                        bytes = await rawRead(blockStart, blockLength);
                        blockCache.set(blockIndex, bytes);
                    } else {
                        const take = Math.min(end - at, blockStart + blockLength - at);
                        const part = await rawRead(at, take);

                        for (let index = 0; index < part.length; index++) {
                            result.push(part[index]);
                        }

                        at += take;
                        continue;
                    }
                }

                const offset = at - blockStart;
                const take = Math.min(end - at, bytes.length - offset);

                for (let index = 0; index < take; index++) {
                    result.push(bytes[offset + index]);
                }

                at += take;
            }

            return result;
        };

        stateBytes = await boundedRead(stateAddress, STATE_BYTES);
        const state = parseAllocatorState(stateBytes);

        if (!state.ok) {
            throw new Error("state parse refused: " + state.reason);
        }

        if (!isPlausibleState(state)) {
            throw new Error("state shape refused: pages=" + String(state.nbPages));
        }

        signature = hasExpectedStateSignature(state, stateAddress);
        snapshot.state = {
            nbPages: state.nbPages.toString(),
            pageTable: state.pageTable.toString(),
            classTable: state.classTable.toString(),
            signature,
            bins: state.bins.map(item => item.toString()),
            overflowBin: state.overflowBin.toString(),
            bitmap: state.bitmap.map(item => item.toString()),
            heads: state.heads.map(item => item.toString())
        };

        if (!signature) {
            snapshot.reason = "state-signature-mismatch";
        } else {
            const bins = await walkAllBins({state, pool, read: boundedRead});

            snapshot.bins = bins;

            const classes = await walkAllClasses({state, pool, read: boundedRead});

            snapshot.classes = classes;
            snapshot.classSummaries = {
                class13: summarizeClass(classes.byClass.get(13) || []),
                class42: summarizeClass(classes.byClass.get(42) || []),
                class51: summarizeClass(classes.byClass.get(51) || []),
                class55: summarizeClass(classes.byClass.get(55) || [])
            };

            const arrayPosition = chunkIndexFromAddress(arrayAddress);

            if (!arrayPosition.ok) {
                snapshot.array = {ok: false, address: arrayAddress,
                    reason: arrayPosition.reason};
            } else if (!isWithinPoolRange(arrayPosition.slabBase,
                                          ARRAY_SLAB_BYTES, pool)) {
                snapshot.array = {ok: false, address: arrayAddress,
                    reason: "slab-outside-pool"};
            } else {
                const slabBytes = await boundedRead(arrayPosition.slabBase,
                                                    ARRAY_SLAB_BYTES);
                const slots = [];

                for (let chunkIndex = 0; chunkIndex < ARRAY_CHUNKS; chunkIndex++) {
                    slots.push({
                        index: chunkIndex,
                        address: arrayPosition.slabBase + chunkIndex * ARRAY_STRIDE,
                        ...describeArrayEntry(slabBytes, chunkIndex * ARRAY_STRIDE)
                    });
                }

                const arrayNode = findSlabNode(classes.byClass.get(51) || [],
                                               arrayPosition.slabBase);

                snapshot.array = {
                    ok: true,
                    address: arrayAddress,
                    index: arrayPosition.index,
                    chunks: ARRAY_CHUNKS,
                    stride: ARRAY_STRIDE,
                    slabBase: arrayPosition.slabBase,
                    slabBytes: ARRAY_SLAB_BYTES,
                    slabPage: (arrayPosition.slabBase - pool.start) / PAGE_BYTES,
                    fingerprints: slots.filter(chunk =>
                        chunk.kind === "live-array" ||
                        chunk.kind === "linked-array").length,
                    live: contiguousRun(slots, "live-array", arrayPosition.index),
                    chain: freeChain(slots, arrayPosition.slabBase, ARRAY_STRIDE),
                    slots,
                    node: arrayNode
                };
            }

            const pageMap = await readPageMap({
                read: boundedRead,
                state,
                expectedPages: POOL_PAGES,
                pool
            });

            snapshot.pageMap = pageMap;

            if (pageMap.readable) {
                snapshot.mapping = buildMappingSummary({
                    pageMap,
                    binResults: bins.bins,
                    pool,
                    vSlabPage: snapshot.array?.slabPage ?? null,
                    burstHeld: Number.isInteger(features?.burstHeld) ? features.burstHeld : null
                });
            }

            snapshot.ok = true;
        }
    } catch (error) {
        errors.push(String(error?.message || error));
        snapshot.ok = false;
        snapshot.reason = String(error?.message || error);
    }

    if (signature && stateBytes && snapshot.anchor && rawRead) {
        try {
            const again = await rawRead(snapshot.anchor.stateAddress, STATE_BYTES);
            let changedBytes = 0;

            for (let index = 0; index < stateBytes.length; index++) {
                if (stateBytes[index] !== again[index]) {
                    changedBytes++;
                }
            }

            snapshot.stateRecheck = {same: changedBytes === 0, changedBytes};
        } catch (error) {
            snapshot.stateRecheck = {same: null, error: String(error?.message || error)};
        }
    }

    const countersAfter = await readCountersSafely(readCounters);

    snapshot.counters.after = countersAfter;
    snapshot.counters.delta = counterDelta(countersBefore, countersAfter);
    snapshot.timing = {
        elapsedMs: Math.max(0, now() - startedAt),
        readCalls: readStats.calls,
        readBytes: readStats.bytes,
        cachedBlocks: blockCache ? blockCache.size : 0
    };
    snapshot.errors = errors;
    return snapshot;
}

/** Turn one collected snapshot into greppable `FS-GEO` lines. Pure. */
export function formatPrePromotionGeometryLines(snapshot, label = "pre-promotion") {
    const lines = [];
    const features = snapshot?.features || null;

    lines.push("FS-GEO start: label=" + String(label) +
        " status=" + (snapshot?.ok ? "ok" : "refused"));

    if (features) {
        lines.push(formatFeatureRow(features));
        lines.push(formatWaveRow(features));
    }

    if (snapshot?.anchor) {
        const anchor = snapshot.anchor;

        lines.push("FS-GEO anchor: rootVptr=" + hex(anchor.rootVptr) +
            " moduleBase=" + hex(anchor.moduleBase) +
            " vtableDelta=" + hex(anchor.vtableDelta) +
            " state=" + hex(anchor.stateAddress) +
            " pool=[" + hex(anchor.pool.start) + "," + hex(anchor.pool.end) + ")");
    }

    if (snapshot?.state) {
        const state = snapshot.state;

        lines.push("FS-GEO state: pages=" + hex(BigInt(state.nbPages)) +
            " pageTable=" + hex(BigInt(state.pageTable)) +
            " classTable=" + hex(BigInt(state.classTable)) +
            " signature=" + (state.signature ? "match" : "MISMATCH") +
            " bitmap=" + state.bitmap.map(item => hex(BigInt(item))).join(","));
    }

    if (snapshot?.bins) {
        const bins = snapshot.bins;

        lines.push("FS-GEO bins: nonEmpty=" + bins.nonEmpty +
            " pagesTotal=" + bins.pagesTotal);

        for (const bin of bins.bins) {
            lines.push("FS-GEO bin " + bin.binIndex + ": head=" + hex(bin.head) +
                " blocks=" + bin.blocks.length + " pages=" + bin.pages +
                " refused=" + (bin.refused || "none"));

            for (const block of bin.blocks) {
                lines.push("FS-GEO bin " + bin.binIndex + " block @" +
                    hex(block.address) + ": prev=" + hex(block.prev) +
                    " next=" + hex(block.next) + " base=" + hex(block.base) +
                    " pages=" + block.pages);
            }
        }
    }

    if (snapshot?.classes) {
        lines.push("FS-GEO classes: walked=" + snapshot.classes.walked +
            " nodes=" + snapshot.classes.nodes);

        for (const entry of snapshot.classes.entries) {
            lines.push("FS-GEO class " + entry.id + ": head=" + hex(entry.head) +
                " stride=" + hex(entry.stride) +
                " slabPages=" + entry.pagesPerSlab +
                " chunks=" + entry.chunksPerSlab +
                " nodes=" + entry.nodeCount +
                " used=" + entry.used +
                " free=" + entry.freeChunks +
                " refused=" + (entry.refused || "none"));

            for (const node of entry.nodes) {
                const fields = [
                    "used=" + node.used + "/" + node.chunks,
                    "free=[" + node.free.join(",") + "]",
                    "base=" + hex(node.base),
                    "pages=" + node.pages,
                    "cursor=" + hex(node.cursor),
                    "prev=" + hex(node.prev),
                    "next=" + hex(node.next)
                ];

                lines.push("FS-GEO node " + entry.id + " @" +
                    hex(node.address) + ": " + fields.join(" "));
            }
        }
    }

    if (snapshot?.classSummaries) {
        const guardChunks = guardChunkCount(features);

        if (snapshot.classSummaries.class13) {
            lines.push(formatClassSummary("class13", snapshot.classSummaries.class13, null));
        }

        if (snapshot.classSummaries.class42) {
            lines.push(formatClassSummary("class42", snapshot.classSummaries.class42, guardChunks));
        }

        if (snapshot.classSummaries.class51) {
            lines.push(formatClassSummary("class51", snapshot.classSummaries.class51, null));
        }

        if (snapshot.classSummaries.class55) {
            lines.push(formatClassSummary("class55", snapshot.classSummaries.class55, null));
        }
    }

    if (snapshot?.array) {
        const array = snapshot.array;

        if (array.ok) {
            lines.push("FS-GEO array: V=" + hex(array.address) +
                " k=" + array.index + "/" + array.chunks +
                " slabBase=" + hex(array.slabBase) +
                " slabPage=" + array.slabPage +
                " fingerprints=" + array.fingerprints +
                " live=" + array.live.start + ":" + array.live.length +
                " chain=" + (array.chain.length ? array.chain.join(">") : "none") +
                (array.node ? " nodeUsed=" + array.node.used + "/" + array.node.chunks +
                    " nodeFree=[" + array.node.free.join(",") + "]" : " node=absent"));

            for (const chunk of array.slots) {
                lines.push("FS-GEO array chunk " + chunk.index + " @" +
                    hex(chunk.address) + ": kind=" + chunk.kind +
                    " next=" + hex(chunk.next) +
                    " length=" + hex(chunk.length) +
                    " ptr=" + hex(chunk.pointer) +
                    " flags=" + chunk.state + "/" + chunk.valid);
            }
        } else {
            lines.push("FS-GEO array: V=" + hex(array.address) +
                " refused=" + (array.reason || "unknown"));
        }
    }

    if (snapshot?.mapping && snapshot?.pageMap?.readable) {
        lines.push(formatMappingLine(snapshot));
        lines.push(formatNeighborhoodLine(snapshot.mapping.neighborhood));
        lines.push("FS-GEO map histogram: " +
            formatHistogram(snapshot.pageMap.histogram));
        lines.push("FS-GEO map runs: " + formatTopRuns(snapshot.pageMap, snapshot.anchor));

        if (snapshot.mapping.zeroNotInBinsSample?.length) {
            lines.push("FS-GEO map unaccounted: " +
                snapshot.mapping.zeroNotInBinsSample.map(entry =>
                    "p" + entry.page + ":pte=" + hex(entry.pte)).join(" "));
        }

        if (snapshot.mapping.outsidePool?.length) {
            lines.push("FS-GEO map outsidePool: " +
                snapshot.mapping.outsidePool.map(entry =>
                    hex(entry.pointer) + "/" + entry.pageCount + "/" +
                    entry.classes.join(",")).join(" "));
        }

        const encoded = snapshot.mapping.groups.map(group =>
            hex(group.pointer) + "/" + group.pageCount + "/" +
            group.classes.join(","));

        for (let offset = 0; offset < encoded.length; offset += PTE_GROUP_CHUNK) {
            lines.push("FS-GEO pte groups " + offset / PTE_GROUP_CHUNK + ": " +
                encoded.slice(offset, offset + PTE_GROUP_CHUNK).join(" "));
        }

        lines.push(formatInverseLine(snapshot, features));
    } else if (snapshot?.pageMap && !snapshot.pageMap.readable) {
        lines.push("FS-GEO map refused: " + String(snapshot.pageMap.refused || "unknown"));
    }

    if (snapshot?.stateRecheck) {
        const recheck = snapshot.stateRecheck;

        lines.push("FS-GEO state recheck: same=" +
            (recheck.same === null ? "?" : (recheck.same ? "yes" : "no")) +
            " changedBytes=" + (recheck.changedBytes ?? "-") +
            (recheck.error ? " error=" + recheck.error : ""));
    }

    if (snapshot?.counters) {
        lines.push(formatCounterLine("before", snapshot.counters.before));
        lines.push(formatCounterLine("after", snapshot.counters.after));

        if (Array.isArray(snapshot.counters.delta)) {
            const deltaParts = [];

            for (let index = 0; index < snapshot.counters.delta.length; index++) {
                const delta = snapshot.counters.delta[index];

                if (delta !== null && delta !== 0) {
                    deltaParts.push("c" + index + "=" + signedHex(delta));
                }
            }

            lines.push("FS-GEO counters delta: " +
                (deltaParts.length ? deltaParts.join(" ") : "none"));
        }
    }

    if (snapshot?.timing) {
        lines.push("FS-GEO footprint: calls=" + snapshot.timing.readCalls +
            " bytes=" + snapshot.timing.readBytes +
            " cachedBlocks=" + snapshot.timing.cachedBlocks +
            " elapsedMs=" + snapshot.timing.elapsedMs);
    }

    if (snapshot?.reason) {
        lines.push("FS-GEO reason: " + snapshot.reason);
    }

    if (snapshot?.errors?.length) {
        lines.push("FS-GEO errors: " + snapshot.errors.join(" | "));
    }

    lines.push("FS-GEO done");
    return lines;
}

function moduleBaseFromRootVptr(rootVptr) {
    if (!Number.isSafeInteger(rootVptr) || rootVptr < MIN_CANONICAL) {
        return {ok: false, reason: "root-vptr-not-canonical"};
    }

    const moduleBase = rootVptr - ROOT_VTABLE_OFFSET;

    if (!Number.isSafeInteger(moduleBase) || moduleBase <= 0 ||
        moduleBase % PAGE_BYTES !== 0) {
        return {ok: false, reason: "root-vptr-not-page-aligned"};
    }

    const start = moduleBase + STATE_OFFSET;
    const end = start + POOL_BYTES;

    if (start < MIN_CANONICAL || end >= MAX_CANONICAL) {
        return {ok: false, reason: "pool-outside-canonical-range"};
    }

    return {
        ok: true,
        moduleBase,
        vtableDelta: ROOT_VTABLE_OFFSET,
        pool: {start, end, bytes: POOL_BYTES}
    };
}

function parseAllocatorState(bytes) {
    if (!bytes || bytes.length < STATE_BYTES) {
        return {ok: false, reason: "short-state-read"};
    }

    const bins = [];
    const bitmap = [];
    const heads = [];

    for (let index = 0; index < EXACT_BINS; index++) {
        bins.push(readU64Big(bytes, BINS_OFFSET + index * 8));
    }

    for (let index = 0; index < BITMAP_WORDS; index++) {
        bitmap.push(readU64Big(bytes, BITMAP_OFFSET + index * 8));
    }

    for (let charClass = 0; charClass < CLASS_COUNT; charClass++) {
        heads.push(readU64Big(bytes, CLASS_HEADS_OFFSET + charClass * 8));
    }

    return {
        ok: true,
        nbPages: readU64Big(bytes, 0x00),
        pageTable: readU64Big(bytes, 0x08),
        classTable: readU64Big(bytes, 0x10),
        bins,
        overflowBin: readU64Big(bytes, OVERFLOW_BIN_OFFSET),
        bitmap,
        heads
    };
}

function isPlausibleState(state) {
    return Boolean(state?.ok) &&
        state.nbPages > 0n && state.nbPages <= BigInt(MAX_STATE_PAGES) &&
        (state.pageTable === 0n || isCanonicalPointer(state.pageTable)) &&
        (state.classTable === 0n || isCanonicalPointer(state.classTable));
}

function hasExpectedStateSignature(state, stateAddress) {
    if (!state?.ok || !Number.isSafeInteger(stateAddress)) {
        return false;
    }

    const stateBig = BigInt(stateAddress);

    return state.nbPages === BigInt(POOL_PAGES) &&
        state.pageTable === stateBig + BigInt(PAGE_TABLE_DELTA) &&
        state.classTable === stateBig + BigInt(CLASS_MAP_DELTA);
}

async function walkAllBins({state, pool, read}) {
    const results = [];
    let pagesTotal = 0;

    for (let binIndex = 1; binIndex <= EXACT_BINS; binIndex++) {
        const head = toAddress(state.bins[binIndex - 1]);

        if (!head) {
            continue;
        }

        const walk = await walkFreeBlockList({read, head, binIndex, pool});
        const pages = walk.blocks.reduce((sum, block) => sum + block.pages, 0);

        pagesTotal += pages;
        results.push({...walk, binIndex, head, pages});
    }

    const overflowHead = toAddress(state.overflowBin);

    if (overflowHead) {
        const walk = await walkFreeBlockList({read, head: overflowHead,
            binIndex: 256, pool});
        const pages = walk.blocks.reduce((sum, block) => sum + block.pages, 0);

        pagesTotal += pages;
        results.push({...walk, binIndex: 256, head: overflowHead, pages});
    }

    return {nonEmpty: results.length, pagesTotal, bins: results};
}

async function walkFreeBlockList({read, head, binIndex, pool}) {
    const blocks = [];
    const visited = new Set();
    let node = head;
    let refused = null;

    if (!isWithinPoolRange(node, SLAB_NODE_BYTES, pool)) {
        return {blocks, refused: "head-outside-pool", head};
    }

    for (let step = 0; step < MAX_BIN_BLOCKS; step++) {
        if (!node) {
            break;
        }

        if (!isWithinPoolRange(node, SLAB_NODE_BYTES, pool)) {
            refused = "block-outside-pool";
            break;
        }

        if (visited.has(node)) {
            refused = "cycle";
            break;
        }

        visited.add(node);

        const bytes = await read(node, SLAB_NODE_BYTES);
        const block = describeFreeBlock(bytes, node, binIndex <= EXACT_BINS ? binIndex : null);

        if (!block.ok) {
            refused = block.reason;
            break;
        }

        if (binIndex > EXACT_BINS && block.pages < 256) {
            refused = "overflow-block-too-small";
            break;
        }

        if (!isWithinPoolRange(block.base, block.slabBytes, pool)) {
            refused = "block-base-outside-pool";
            break;
        }

        blocks.push({
            address: node,
            prev: block.prev,
            next: block.next,
            base: block.base,
            pages: block.pages,
            blockBytes: block.slabBytes
        });

        node = block.next;

        if (node && !isWithinPoolRange(node, SLAB_NODE_BYTES, pool)) {
            refused = "link-outside-pool";
            break;
        }
    }

    if (refused === null && node !== 0) {
        refused = "max-blocks";
    }

    return {blocks, refused, head};
}

async function walkAllClasses({state, pool, read}) {
    const entries = [];
    const byClass = new Map();
    let totalNodes = 0;

    for (let charClass = 1; charClass < CLASS_COUNT; charClass++) {
        const geometry = CLASS_TABLE[charClass];
        const head = toAddress(state.heads[charClass]);

        if (!head) {
            continue;
        }

        const walk = await walkSlabList({read, head, charClass,
            stride: geometry.stride, pool});
        const used = walk.nodes.reduce((sum, node) => sum + node.used, 0);
        const freeChunks = walk.nodes.reduce((sum, node) => sum + node.free.length, 0);

        totalNodes += walk.nodes.length;
        byClass.set(charClass, walk.nodes);
        entries.push({
            id: charClass,
            head,
            stride: geometry.stride,
            pagesPerSlab: geometry.pages,
            chunksPerSlab: geometry.chunks,
            nodes: walk.nodes,
            nodeCount: walk.nodes.length,
            used,
            freeChunks,
            refused: walk.refused
        });
    }

    return {walked: entries.length, nodes: totalNodes, entries, byClass};
}

async function walkSlabList({read, head, charClass, stride, pool}) {
    const nodes = [];
    const visited = new Set();
    let node = head;
    let refused = null;

    if (!isWithinPoolRange(node, SLAB_NODE_BYTES, pool)) {
        return {nodes, refused: "head-outside-pool", head, stride};
    }

    for (let step = 0; step < MAX_SLAB_NODES; step++) {
        if (!node) {
            break;
        }

        if (!isWithinPoolRange(node, SLAB_NODE_BYTES, pool)) {
            refused = "node-outside-pool";
            break;
        }

        if (visited.has(node)) {
            refused = "cycle";
            break;
        }

        visited.add(node);

        const bytes = await read(node, SLAB_NODE_BYTES);
        const slab = describeSlabNode(bytes, node, stride);

        if (!slab.ok) {
            refused = slab.reason;
            break;
        }

        if (slab.classId !== charClass) {
            refused = "class-mismatch";
            break;
        }

        if (!isWithinPoolRange(slab.base, slab.slabBytes, pool)) {
            refused = "slab-base-outside-pool";
            break;
        }

        nodes.push({
            address: node,
            prev: slab.prev,
            next: slab.next,
            used: slab.used,
            classId: slab.classId,
            mode: slab.mode,
            base: slab.base,
            pages: slab.pages,
            slabBytes: slab.slabBytes,
            cursor: slab.cursor,
            chunks: slab.chunks,
            free: slab.free
        });

        node = slab.next;

        if (node && !isWithinPoolRange(node, SLAB_NODE_BYTES, pool)) {
            refused = "link-outside-pool";
            break;
        }
    }

    if (refused === null && node !== 0) {
        refused = "max-nodes";
    }

    return {nodes, refused, head, stride};
}

function parseDescriptor(bytes) {
    if (!bytes || bytes.length < SLAB_NODE_BYTES) {
        return {ok: false, reason: "short-descriptor-read"};
    }

    return {
        ok: true,
        next: toAddress(readU64Big(bytes, 0x00)),
        prev: toAddress(readU64Big(bytes, 0x08)),
        used: bytes[0x10] | (bytes[0x11] << 8),
        classId: bytes[0x12],
        mode: bytes[0x13],
        base: toAddress(readU64Big(bytes, 0x18)),
        pages: toAddress(readU64Big(bytes, 0x20)),
        cursor: toAddress(readU64Big(bytes, 0x28)),
        bitmap: [readU64Big(bytes, 0x30), readU64Big(bytes, 0x38),
            readU64Big(bytes, 0x40), readU64Big(bytes, 0x48)]
    };
}

function describeSlabNode(bytes, address, stride) {
    const descriptor = parseDescriptor(bytes);

    if (!descriptor.ok) {
        return descriptor;
    }

    const {next, prev, used, classId, mode, base, pages, cursor, bitmap} = descriptor;

    if (mode !== 1) {
        return {ok: false, reason: "node-mode-mismatch", mode, next, prev, used,
            classId, base, pages};
    }

    if (!isBlockShape(base, pages)) {
        return {ok: false, reason: "node-not-shaped", base, pages};
    }

    const slabBytes = pages * PAGE_BYTES;

    if (cursor !== 0 && (cursor < base || cursor > base + slabBytes)) {
        return {ok: false, reason: "cursor-outside-slab", base, pages, cursor};
    }

    const chunks = Number.isSafeInteger(stride) && stride > 0
        ? Math.floor(slabBytes / stride) : 0;

    if (chunks <= 0 || chunks > 256) {
        return {ok: false, reason: "chunks-implausible", base, pages, chunks};
    }

    if (used > chunks) {
        return {ok: false, reason: "used-exceeds-chunks", used, chunks};
    }

    const free = [];

    for (let index = 0; index < chunks; index++) {
        const word = bitmap[index >> 6] ?? 0n;
        const taken = ((word >> BigInt(index & 63)) & 1n) === 1n;

        if (!taken) {
            free.push(index);
        }
    }

    return {ok: true, address, next, prev, used, classId, mode, base, pages,
        cursor, slabBytes, chunks, free};
}

function describeFreeBlock(bytes, address, expectedPages) {
    const descriptor = parseDescriptor(bytes);

    if (!descriptor.ok) {
        return descriptor;
    }

    const {next, prev, used, classId, mode, base, pages, cursor, bitmap} = descriptor;

    if (mode !== 2) {
        return {ok: false, reason: "block-mode-mismatch", mode, next, prev,
            base, pages};
    }

    if (!isBlockShape(base, pages)) {
        return {ok: false, reason: "block-not-shaped", base, pages};
    }

    if (Number.isSafeInteger(expectedPages) && expectedPages > 0 &&
        pages !== expectedPages) {
        return {ok: false, reason: "block-bin-mismatch", expectedPages, pages, base};
    }

    return {ok: true, address, next, prev, used, classId, mode, base, pages,
        cursor, slabBytes: pages * PAGE_BYTES, bitmap};
}

function isBlockShape(base, pages) {
    if (!Number.isSafeInteger(base) || base < MIN_CANONICAL || base >= MAX_CANONICAL ||
        base % PAGE_BYTES !== 0) {
        return false;
    }

    if (!Number.isSafeInteger(pages) || pages <= 0) {
        return false;
    }

    const slabBytes = pages * PAGE_BYTES;

    return Number.isSafeInteger(slabBytes) && slabBytes <= MAX_SLAB_BYTES;
}

async function readPageMap({read, state, expectedPages, pool}) {
    if (!state?.ok) {
        return {readable: false, refused: "state-not-parsed"};
    }

    if (!isPlausibleState(state)) {
        return {readable: false, refused: "state-implausible"};
    }

    if (!Number.isSafeInteger(expectedPages) || expectedPages <= 0) {
        return {readable: false, refused: "invalid-expected-pages"};
    }

    const pages = Number(state.nbPages);

    if (!Number.isSafeInteger(pages) || pages <= 0 || pages > expectedPages) {
        return {readable: false, refused: "page-count-implausible"};
    }

    const classTableAddress = toAddress(state.classTable);
    const pageTableAddress = toAddress(state.pageTable);

    if (!isWithinPoolRange(classTableAddress, pages, pool) ||
        !isWithinPoolRange(pageTableAddress, pages * 8, pool)) {
        return {readable: false, refused: "tables-outside-pool"};
    }

    try {
        const classBytes = await read(classTableAddress, pages);
        const pageBytes = await read(pageTableAddress, pages * 8);
        const histogram = {};
        const classPageCounts = new Array(CLASS_COUNT).fill(0);
        const pageEntries = new Array(pages).fill(0);
        const zeroRuns = [];
        let unknownClassPages = 0;
        let runStart = -1;
        let slabPages = 0;

        for (let page = 0; page < classBytes.length; page++) {
            const charClass = classBytes[page];
            const key = String(charClass);

            histogram[key] = (histogram[key] || 0) + 1;

            if (charClass < CLASS_COUNT) {
                classPageCounts[charClass]++;
            } else {
                unknownClassPages++;
            }

            if (charClass === 0) {
                if (runStart < 0) {
                    runStart = page;
                }
            } else if (runStart >= 0) {
                zeroRuns.push({startPage: runStart, pages: page - runStart});
                runStart = -1;
            }
        }

        if (runStart >= 0) {
            zeroRuns.push({startPage: runStart, pages: pages - runStart});
        }

        for (let page = 0; page < pages; page++) {
            const pteBig = readU64Big(pageBytes, page * 8);

            if (pteBig !== 0n) {
                slabPages++;
                pageEntries[page] = pteBig <= BigInt(Number.MAX_SAFE_INTEGER)
                    ? Number(pteBig) : -1;
            }
        }

        return {
            readable: true,
            pages,
            freePages: classPageCounts[0],
            zeroRuns,
            histogram,
            classBytes,
            pageEntries,
            slabPages,
            unknownClassPages
        };
    } catch (error) {
        return {readable: false, refused: String(error?.message || error)};
    }
}

function buildMappingSummary({pageMap, binResults, pool, vSlabPage, burstHeld}) {
    const pageCount = pageMap.pages;
    const coveredByBins = new Uint8Array(pageCount);
    let pagesInBins = 0;

    for (const bin of binResults) {
        for (const block of bin.blocks) {
            const startPage = (block.base - pool.start) / PAGE_BYTES;

            for (let offset = 0; offset < block.pages; offset++) {
                const page = startPage + offset;

                if (Number.isInteger(page) && page >= 0 && page < pageCount &&
                    !coveredByBins[page]) {
                    coveredByBins[page] = 1;
                    pagesInBins++;
                }
            }
        }
    }

    let pagesInBinsClassZero = 0;
    let pagesInBinsNonZero = 0;
    let classZeroNotInBins = 0;
    const zeroNotInBinsSample = [];

    for (let page = 0; page < pageCount; page++) {
        const charClass = pageMap.classBytes[page];

        if (coveredByBins[page]) {
            if (charClass === 0) {
                pagesInBinsClassZero++;
            } else {
                pagesInBinsNonZero++;
            }
        } else if (charClass === 0) {
            classZeroNotInBins++;

            if (zeroNotInBinsSample.length < ZERO_SAMPLE_LIMIT) {
                zeroNotInBinsSample.push({page, pte: pageMap.pageEntries[page]});
            }
        }
    }

    const grouped = new Map();

    for (let page = 0; page < pageCount; page++) {
        const pointer = pageMap.pageEntries[page];

        if (!pointer || pointer < 0) {
            continue;
        }

        let group = grouped.get(pointer);

        if (!group) {
            group = {pointer, pageCount: 0, classes: new Set()};
            grouped.set(pointer, group);
        }

        group.pageCount++;
        group.classes.add(pageMap.classBytes[page]);
    }

    const sortedGroups = [...grouped.values()].sort((left, right) =>
        left.pointer - right.pointer);
    const groups = [];
    const outsidePool = [];

    for (const group of sortedGroups) {
        const encoded = {
            pointer: group.pointer,
            pageCount: group.pageCount,
            classes: [...group.classes].sort((left, right) => left - right)
        };

        if (isWithinPoolRange(group.pointer, SLAB_NODE_BYTES, pool)) {
            groups.push(encoded);
        } else {
            outsidePool.push(encoded);
        }
    }

    let freeRunBelowV = 0;
    const mixedRunBelowV = {pages: 0, freePages: 0, class2Pages: 0};

    if (Number.isInteger(vSlabPage) && vSlabPage >= 0 && vSlabPage < pageCount) {
        for (let page = vSlabPage - 1;
            page >= 0 && pageMap.classBytes[page] === 0; page--) {
            freeRunBelowV++;
        }

        for (let page = vSlabPage - 1; page >= 0; page--) {
            const charClass = pageMap.classBytes[page];

            if (charClass !== 0 && charClass !== 2) {
                break;
            }

            mixedRunBelowV.pages++;

            if (charClass === 0) {
                mixedRunBelowV.freePages++;
            } else {
                mixedRunBelowV.class2Pages++;
            }
        }
    }

    const neighborhood = [];

    if (Number.isInteger(vSlabPage)) {
        const neighborhoodStart = Math.max(0, vSlabPage - NEAR_V_BEFORE);
        const neighborhoodEnd = Math.min(pageCount, vSlabPage + NEAR_V_AFTER);

        for (let page = neighborhoodStart; page < neighborhoodEnd; page++) {
            neighborhood.push({
                page,
                classId: pageMap.classBytes[page],
                pte: pageMap.pageEntries[page]
            });
        }
    }

    return {
        freeRunBelowV,
        mixedRunBelowV,
        pagesInBins,
        pagesInBinsClassZero,
        pagesInBinsNonZero,
        classZeroPages: pageMap.freePages,
        classZeroNotInBins,
        zeroNotInBinsSample,
        pteGroups: sortedGroups.length,
        pteGroupsInsidePool: groups.length,
        pteGroupsOutsidePool: outsidePool.length,
        outsidePool,
        groups,
        neighborhood,
        zReconstructed: Number.isInteger(burstHeld) ? freeRunBelowV + burstHeld : null
    };
}

function chunkIndexFromAddress(address) {
    if (!Number.isSafeInteger(address) || address < MIN_CANONICAL) {
        return {ok: false, reason: "address-not-canonical"};
    }

    const pageOffset = address % PAGE_BYTES;

    for (let index = 0; index < ARRAY_CHUNKS; index++) {
        if ((index * ARRAY_STRIDE) % PAGE_BYTES === pageOffset) {
            return {
                ok: true,
                index,
                chunks: ARRAY_CHUNKS,
                stride: ARRAY_STRIDE,
                slabBase: address - index * ARRAY_STRIDE,
                slabBytes: ARRAY_SLAB_BYTES,
                pageOffset
            };
        }
    }

    return {ok: false, reason: "address-not-on-a-chunk", pageOffset};
}

function describeArrayEntry(bytes, offset) {
    if (!bytes || offset < 0 || offset + ARRAY_DESCRIPTOR_BYTES > bytes.length) {
        return {kind: "unreadable", next: null, length: null, pointer: null,
            state: null, valid: null};
    }

    const next = toAddress(readU64Big(bytes, offset));
    const length = toAddress(readU64Big(bytes, offset + 0x08));
    const state = bytes[offset + 0x10];
    const valid = bytes[offset + 0x11];
    const pointer = toAddress(readU64Big(bytes, offset + 0x20));
    const blockLength = toAddress(readU64Big(bytes, offset + 0x28));
    const fields = {next, length, state, valid, pointer, blockLength};
    const linked = next === 0 || next >= MIN_CANONICAL;
    const liveBlock = pointer >= MIN_CANONICAL &&
        blockLength === BLOCK_BYTES && length === BLOCK_BYTES;
    const blank = next === 0 && length === 0 && pointer === 0;

    if (blank) {
        return {kind: "free", ...fields};
    }

    if (liveBlock) {
        return {kind: "live-array", ...fields};
    }

    if (pointer !== 0 && (pointer < MIN_CANONICAL || length !== BLOCK_BYTES)) {
        return {kind: "other", ...fields};
    }

    if (length === BLOCK_BYTES) {
        if (linked) {
            return {kind: "linked-array", ...fields};
        }

        return {kind: "read-array", ...fields};
    }

    if (linked) {
        return {kind: "free-node", ...fields};
    }

    return {kind: "other", ...fields};
}

function contiguousRun(chunks, kind, index) {
    if (chunks[index]?.kind !== kind) {
        return {start: index, length: 0};
    }

    let start = index;

    while (start > 0 && chunks[start - 1].kind === kind) {
        start--;
    }

    let end = index;

    while (end + 1 < chunks.length && chunks[end + 1].kind === kind) {
        end++;
    }

    return {start, length: end - start + 1};
}

function freeChain(chunks, slabBase, stride) {
    const links = new Map();
    const targeted = new Set();

    for (const chunk of chunks) {
        if (chunk.kind === "free" || chunk.kind === "live-array" ||
            chunk.kind === "read-array") {
            continue;
        }

        if (chunk.next === 0 || chunk.next === null) {
            links.set(chunk.index, null);
            continue;
        }

        const offset = chunk.next - slabBase;

        if (offset < 0 || offset % stride !== 0) {
            continue;
        }

        const target = offset / stride;

        if (target >= 0 && target < chunks.length) {
            links.set(chunk.index, target);
            targeted.add(target);
        }
    }

    let head = null;

    for (const index of links.keys()) {
        if (!targeted.has(index)) {
            head = index;
            break;
        }
    }

    if (head === null) {
        return [];
    }

    const walk = [];
    const seen = new Set();
    let cursor = head;

    while (cursor !== null && cursor !== undefined && !seen.has(cursor)) {
        seen.add(cursor);
        walk.push(cursor);
        cursor = links.get(cursor) ?? null;
    }

    return walk;
}

function findSlabNode(nodes, base) {
    for (const node of nodes) {
        if (node.base === base) {
            return node;
        }
    }

    return null;
}

function summarizeClass(nodes) {
    const used = nodes.reduce((sum, node) => sum + node.used, 0);
    const freeChunks = nodes.reduce((sum, node) => sum + node.free.length, 0);
    const pages = nodes.reduce((sum, node) => sum + node.pages, 0);
    const head = nodes[0] || null;

    return {
        slabs: nodes.length,
        usedChunks: used,
        freeChunks,
        pages,
        headFree: head ? head.free.length : null,
        headUsed: head ? head.used : null,
        headBase: head ? head.base : null,
        headCursor: head ? head.cursor : null
    };
}

async function readCountersSafely(readCounters) {
    if (typeof readCounters !== "function") {
        return {readable: false, vector: null, error: "no-counter-reader"};
    }

    try {
        const vector = await readCounters();

        if (!Array.isArray(vector)) {
            return {readable: false, vector: null, error: "counter-read-null"};
        }

        return {readable: true, vector, error: null};
    } catch (error) {
        return {readable: false, vector: null, error: String(error?.message || error)};
    }
}

function counterDelta(before, after) {
    if (!before?.readable || !after?.readable ||
        !Array.isArray(before.vector) || !Array.isArray(after.vector)) {
        return null;
    }

    const delta = [];

    for (let index = 0; index < before.vector.length; index++) {
        const left = Number(before.vector[index]);
        const right = Number(after.vector[index]);

        if (Number.isFinite(left) && Number.isFinite(right)) {
            delta.push(right - left);
        } else {
            delta.push(null);
        }
    }

    return delta;
}

function formatFeatureRow(features) {
    return "FS-GEO row: attempt=" + value(features.attempt) +
        " marker=" + hexValue(features.markerOffset) +
        " burstConfig=" + value(features.burstPages) +
        " burstHeld=" + value(features.burstHeld) +
        " guardCount=" + value(features.guardCount) +
        " guardChunks=" + value(guardChunkCount(features)) +
        " anchorGroups=" + value(features.anchorGroups) +
        " steps=" + value(features.aliasStepsCompleted) +
        " copyWaves=" + value(features.copyWaves) +
        " group=" + hexValue(features.copyGroupDelta) +
        " alias=" + value(features.aliasReadbackState) +
        (features.aliasSwapTarget ? " swap=" + value(features.aliasSwapTarget) : "") +
        " miss=" + value(features.aliasReadbackMiss) +
        " landingSlot=" + value(features.aliasLandingSlot) +
        " canary=" + value(features.canaryFlipWaves) + "/" +
        value(features.canaryTypeFlipWaves) + "/" +
        value(features.canaryReadFailWaves) +
        " pinWaves=" + value(features.pinWaves) +
        " warmup=" + value(features.warmupWaves) +
        " pinCost=" + value(features.pinCost) +
        " baseline=" + compactVector(features.baselineVector) +
        " aliasEntry=" + compactVector(features.aliasEntryState) +
        " pinState=" + compactVector(features.pinStateAfter) +
        " copyEnd=" + compactVector(features.copyEndState);
}

function formatWaveRow(features) {
    const guardRoles = Array.isArray(features.guardRoles)
        ? features.guardRoles.join(",") : "-";
    const guardDelays = Array.isArray(features.guardDelays)
        ? features.guardDelays.map(delay => Math.round(Number(delay) / 1000) + "µs").join(",")
        : "-";
    const fragmentRoles = Array.isArray(features.fragmentRoles)
        ? features.fragmentRoles.join(",") : "-";

    return "FS-GEO wave: guardRoles=" + guardRoles +
        " guardDelays=" + guardDelays +
        " fragmentRoles=" + fragmentRoles +
        " payloadBytes=" + hexValue(features.payloadBytes);
}

function formatMappingLine(snapshot) {
    const map = snapshot.pageMap;
    const mapping = snapshot.mapping;

    return "FS-GEO map: pages=" + map.pages +
        " classZeroPages=" + map.freePages +
        " binsPages=" + snapshot.bins?.pagesTotal +
        " pagesInBins=" + mapping.pagesInBins +
        " pagesInBinsClassZero=" + mapping.pagesInBinsClassZero +
        " pagesInBinsNonZero=" + mapping.pagesInBinsNonZero +
        " classZeroNotInBins=" + mapping.classZeroNotInBins +
        " ptePages=" + map.slabPages +
        " pteGroups=" + mapping.pteGroups +
        " insidePool=" + mapping.pteGroupsInsidePool +
        " outsidePool=" + mapping.pteGroupsOutsidePool +
        " freeRunBelowV=" + mapping.freeRunBelowV +
        " mixedBelowV=" + mapping.mixedRunBelowV.freePages + "/" +
        mapping.mixedRunBelowV.class2Pages + "/" + mapping.mixedRunBelowV.pages +
        " unknownClassPages=" + map.unknownClassPages;
}

function formatNeighborhoodLine(neighborhood) {
    if (!Array.isArray(neighborhood) || !neighborhood.length) {
        return "FS-GEO map nearV: none";
    }

    return "FS-GEO map nearV: " + neighborhood.map(entry =>
        "p" + entry.page + ":" + entry.classId + ":" + hexValue(entry.pte)).join(" ");
}

function formatHistogram(histogram) {
    return Object.entries(histogram)
        .sort(([left], [right]) => Number(left) - Number(right))
        .map(([key, count]) => key + ":" + count)
        .join(" ");
}

function formatTopRuns(pageMap, anchor) {
    const sorted = pageMap.zeroRuns.slice().sort((left, right) =>
        right.pages - left.pages).slice(0, TOP_ZERO_RUNS);

    if (!sorted.length) {
        return "none";
    }

    const base = anchor?.pool?.start ?? 0;

    return sorted.map(run => hexValue(base + run.startPage * PAGE_BYTES) +
        "+" + run.pages + "p").join(" ");
}

function formatClassSummary(name, summary, guardChunks) {
    let line = "FS-GEO " + name + ": slabs=" + summary.slabs +
        " usedChunks=" + summary.usedChunks +
        " freeChunks=" + summary.freeChunks +
        " headFree=" + value(summary.headFree) +
        " headUsed=" + value(summary.headUsed) +
        " headBase=" + hexValue(summary.headBase) +
        " headCursor=" + hexValue(summary.headCursor);

    if (Number.isSafeInteger(guardChunks)) {
        line += " shotGuardChunks=" + guardChunks;
    }

    return line;
}

function formatInverseLine(snapshot, features) {
    const mapping = snapshot.mapping;
    const array = snapshot.array;
    const class13 = snapshot.classSummaries?.class13 || null;
    const class42 = snapshot.classSummaries?.class42 || null;
    const class51 = snapshot.classSummaries?.class51 || null;
    const class55 = snapshot.classSummaries?.class55 || null;

    return "FS-GEO inverse: marker=" + hexValue(features?.markerOffset) +
        " k=" + (array?.ok ? array.index : "-") + "/" +
        (array?.ok ? array.chunks : "-") +
        " guardChunks=" + value(guardChunkCount(features)) +
        " burstHeld=" + value(features?.burstHeld) +
        " freeRunBelowV=" + mapping.freeRunBelowV +
        " mixedBelowV=" + mapping.mixedRunBelowV.freePages + "/" +
        mapping.mixedRunBelowV.class2Pages + "/" + mapping.mixedRunBelowV.pages +
        " zReconstructed=" + value(mapping.zReconstructed) +
        " class13Slabs=" + value(class13?.slabs) +
        " class13Free=" + value(class13?.freeChunks) +
        " class42Free=" + value(class42?.freeChunks) +
        " class51HeadFree=" + value(class51?.headFree) +
        " class51Used=" + value(class51?.usedChunks) +
        " class51Free=" + value(class51?.freeChunks) +
        " class55Slabs=" + value(class55?.slabs) +
        " class55Free=" + value(class55?.freeChunks) +
        " anchorGroups=" + value(features?.anchorGroups);
}

function formatCounterLine(label, entry) {
    if (!entry?.readable) {
        return "FS-GEO counters " + label + ": readable=no error=" +
            (entry?.error || "unknown");
    }

    return "FS-GEO counters " + label + ": " +
        entry.vector.map((counter, index) =>
            "c" + index + "=" + hexValue(counter)).join(" ");
}

function compactVector(counters) {
    if (!Array.isArray(counters)) {
        return "-";
    }

    return "c3:" + hexValue(counters[3]) +
        ",c5:" + hexValue(counters[5]) +
        ",c7:" + hexValue(counters[6]) +
        ",c9:" + hexValue(counters[9]);
}

function guardChunkCount(features) {
    const guardCount = Number(features?.guardCount);

    return Number.isInteger(guardCount) && guardCount > 0 ? guardCount * 2 : null;
}

function value(input) {
    if (input === null || input === undefined || input === "") {
        return "-";
    }

    return String(input);
}

function hexValue(input) {
    if (input === null || input === undefined || input === "") {
        return "-";
    }

    if (typeof input === "bigint") {
        return "0x" + input.toString(16);
    }

    const numeric = Number(input);

    if (!Number.isFinite(numeric)) {
        return String(input);
    }

    return "0x" + numeric.toString(16);
}

function hex(input) {
    return hexValue(input);
}

function signedHex(input) {
    if (input === null || input === undefined) {
        return "-";
    }

    const numeric = Number(input);

    if (!Number.isFinite(numeric)) {
        return "-";
    }

    if (numeric < 0) {
        return "-0x" + (-numeric).toString(16);
    }

    return "+0x" + numeric.toString(16);
}

function isCanonicalPointer(value) {
    const numeric = typeof value === "bigint" ? Number(value) : value;

    return Number.isSafeInteger(numeric) && numeric >= MIN_CANONICAL &&
        numeric < MAX_CANONICAL;
}

function isWithinPoolRange(address, length, pool) {
    return Boolean(pool) &&
        Number.isSafeInteger(pool.start) && Number.isSafeInteger(pool.end) &&
        Number.isSafeInteger(address) && Number.isSafeInteger(length) &&
        length >= 0 &&
        address >= pool.start && address + length <= pool.end &&
        address >= MIN_CANONICAL && address < MAX_CANONICAL;
}

function toAddress(value) {
    if (typeof value === "bigint") {
        return value > 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)
            ? Number(value) : 0;
    }

    return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function readU64Big(bytes, offset) {
    let value = 0n;

    for (let index = 7; index >= 0; index--) {
        value = (value << 8n) | BigInt(bytes[offset + index] & 0xFF);
    }

    return value;
}

