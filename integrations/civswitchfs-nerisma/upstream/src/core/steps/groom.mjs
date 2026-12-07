import coreRuntime from "../runtime.mjs";

const {
    allocPage,
    closeHandle,
    ipcStorageGetSize,
    ipcStorageInvalidate,
    ipcStorageRead,
    openContentStorage,
    readAllocationCounters
} = coreRuntime;

// ----- Cache groom (S12b) -----

/**
 * A groom needs a positive block count, a positive storage size and a positive block
 * size. Extracted so the guard stays one named condition.
 */
function isValidGroomInput(blocks, size, blockSize) {
    return Number.isSafeInteger(blocks) &&
        blocks > 0 &&
        Number.isSafeInteger(size) &&
        size > 0 &&
        Number.isSafeInteger(blockSize) &&
        blockSize > 0;
}

/**
 * Plan a cache fill: how many blocks to read, at which offsets, and the range to
 * invalidate. Pure, so the host test can drive it without IPC.
 */
export function planGroom({blocks, size, blockSize}) {
    if (!isValidGroomInput(blocks, size, blockSize)) {
        return {count: 0, offsets: [], range: {offset: 0, size: 0}};
    }

    const count = Math.min(blocks, Math.floor(size / blockSize));
    const offsets = [];

    for (let i = 0; i < count; i++) {
        offsets.push(i * blockSize);
    }

    return {count, offsets, range: {offset: 0, size}};
}

const defaultGroomIo = {
    allocPage,
    closeHandle,
    ipcStorageGetSize,
    ipcStorageInvalidate,
    ipcStorageRead,
    openContentStorage,
    readAllocationCounters
};

/**
 * Fill K cache blocks on an auxiliary content storage and invalidate them, so the
 * candidate's block is allocated from the freed cache region instead of the free-list
 * the game left behind.
 *
 * Best-effort: every failure closes the handle and returns {ok:false}, the caller
 * continues without the groom. The auxiliary handle only reads, which keeps
 * IStorage::OperateRange on a clean entry, the condition ipcStorageInvalidate requires.
 */
export async function groomContentCache({config, pktBuf, rootSession, io = defaultGroomIo}) {
    const blocks = config?.GROOM_FILL_BLOCKS ?? 0;
    const blockSize = config?.GROOM_BLOCK_SIZE ?? 0x4000;

    if (!Number.isSafeInteger(blocks) || blocks <= 0) {
        return {ok: true, skipped: true, reason: "disabled"};
    }

    let auxiliaryHandle = 0;

    try {
        auxiliaryHandle = io.openContentStorage(rootSession);

        if (!auxiliaryHandle) {
            return {ok: false, error: "open-failed", requested: blocks};
        }

        const sizeResult = io.ipcStorageGetSize(auxiliaryHandle);

        if (sizeResult.error !== 0 ||
            !Number.isSafeInteger(sizeResult.size) ||
            sizeResult.size <= 0) {
            return {ok: false, error: "size-failed", result: sizeResult.error, requested: blocks};
        }

        const plan = planGroom({blocks, size: sizeResult.size, blockSize});

        if (plan.count === 0) {
            return {ok: false, error: "nothing-to-fill", plan, requested: blocks};
        }

        const before = io.readAllocationCounters(rootSession, pktBuf);
        const buffer = io.allocPage(blockSize);

        for (let i = 0; i < plan.offsets.length; i++) {
            const read = io.ipcStorageRead(auxiliaryHandle, plan.offsets[i], blockSize, buffer);

            if (read.error !== 0) {
                return {ok: false, error: "fill-failed", block: i, plan, before,
                    result: read.error, requested: blocks};
            }
        }

        const afterFill = io.readAllocationCounters(rootSession, pktBuf);
        const invalidation = io.ipcStorageInvalidate(auxiliaryHandle, plan.range.offset,
                                                     plan.range.size);

        if (invalidation.error !== 0) {
            return {ok: false, error: "invalidate-failed", plan, before, afterFill,
                result: invalidation.error, transport: invalidation.transport,
                requested: blocks};
        }

        const afterInvalidate = io.readAllocationCounters(rootSession, pktBuf);

        return {ok: true, plan, before, afterFill, afterInvalidate, invalidation,
            requested: blocks};
    } finally {
        if (auxiliaryHandle) {
            io.closeHandle(auxiliaryHandle);
        }
    }
}
