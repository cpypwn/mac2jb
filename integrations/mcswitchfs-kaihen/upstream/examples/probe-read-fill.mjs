/*
 * Measure the read-fill drain: does reading the game's own content storage consume the
 * buffer-manager pool (counter 3), at what pages-per-MiB, and without spending one byte
 * of save free space?
 *
 * Usage:
 *   npm run send -- --entry examples/probe-read-fill.mjs <console-ip>
 *   npm run session -- --label readfill --entry probe-read-fill \
 *       --clean-marker "PROBE READ-FILL DONE" <console-ip>
 *
 * WHY THIS LEVER. ALLOC-84's operational note: opening a storage does not touch c3, only
 * the first read does -- a read parks the read content in the buffer manager's cache
 * (region A), the same region the write-park cycles drain, but the budget is the game's
 * content instead of the save's free space. The write-park battery measured ~2 pool pages
 * per parked MiB and died at ~44 usable MiB of save (ALLOC-87); the content storage is
 * orders of magnitude larger. The morning's forensics also showed a 10x consumption
 * acceleration right after a heavy probe (the bins aftermath suspect), so a big cache-fill
 * may also kick the same deferred housekeeping.
 *
 * WHAT IT DOES. Open the content storage, read it through in 160-KiB blocks (the proven
 * probe-bulk-read chunk size) into one reused buffer, poll the level every 4 MiB read,
 * stop at 64 MiB or at the storage's end, close everything, report the yield curve.
 * Read-only on the filesystem: no write, no commit, no save byte spent. No attempts, no
 * freeze: the probe measures and exits, so a held-open storage can never displace a shot
 * (the PLACE-37 failure mode) -- nothing here runs a shot.
 */

import coreRuntime from "../src/core/runtime.mjs";

const {
    allocPage,
    closeHandle,
    ipcStorageGetSize,
    ipcStorageRead,
    log,
    openContentStorageDiagnostic,
    openFspSession,
    readAllocationCounters
} = coreRuntime;

/* The proven chunk size from probe-bulk-read: 160 KiB per IStorage::Read. */
const READ_BLOCK_BYTES = 0x28000;

/* One level poll every 4 MiB read: enough resolution for the curve, few counter RPCs. */
const POLL_EVERY_BYTES = 0x400000;

/* The read budget: 64 MiB -- the whole write-park battery's worth, read-only. */
const READ_CAP_BYTES = 0x4000000;

export async function run() {
    await log("==========================");
    await log("Read-fill probe (content storage)");
    await log("==========================");
    await log("Read-only: " + READ_CAP_BYTES / 0x100000 + " MiB cap, level poll every " +
        POLL_EVERY_BYTES / 0x100000 + " MiB. No attempts, no freeze, no save byte spent.");

    const rootSession = openFspSession();

    if (!rootSession) {
        await log("PROBE READ-FILL: no root session, aborting.");
        return;
    }

    const pktBuf = allocPage(0x2000);
    const readBuf = allocPage(READ_BLOCK_BYTES);

    if (!pktBuf || !readBuf) {
        closeHandle(rootSession);
        await log("PROBE READ-FILL: buffers, aborting.");
        return;
    }

    const before = readAllocationCounters(rootSession, pktBuf);
    const levelStart = before ? Number(before[3]) : null;

    if (!Number.isFinite(levelStart)) {
        closeHandle(rootSession);
        await log("PROBE READ-FILL: counters unavailable, aborting.");
        return;
    }

    await log("PROBE READ-FILL: level start 0x" + levelStart.toString(16) + ".");

    /* The core diagnostic now writes its storage id itself (2026-12-14: the unwritten field
     * rode on allocPage's residue and failed two fresh-boot attempts before the fix), so the
     * probe just calls it and checks the handle -- the ground truth of the open. */
    const opened = openContentStorageDiagnostic(rootSession);

    await log("PROBE READ-FILL: open diagnostic · transport=" + opened.transport +
        " · result=" + opened.result + " · handle=0x" + (opened.handle >>> 0).toString(16) + ".");

    if (!opened.handle) {
        closeHandle(rootSession);
        await log("PROBE READ-FILL: content storage open failed, aborting.");
        return;
    }

    const sized = ipcStorageGetSize(opened.handle);

    if (sized.error !== 0 || !Number.isFinite(sized.size)) {
        closeHandle(opened.handle);
        closeHandle(rootSession);
        await log("PROBE READ-FILL: GetSize failed (" + sized.error + "), aborting.");
        return;
    }

    await log("PROBE READ-FILL: storage size 0x" + sized.size.toString(16) + " (" +
        Math.floor(sized.size / 0x100000) + " MiB).");

    const readBudget = Math.min(READ_CAP_BYTES, sized.size);
    let readBytes = 0;
    let failures = 0;
    let level = levelStart;

    while (readBytes < readBudget) {
        const block = Math.min(READ_BLOCK_BYTES, readBudget - readBytes);
        const read = ipcStorageRead(opened.handle, readBytes, block, readBuf);

        if (read.error !== 0) {
            failures++;

            if (failures >= 4) {
                await log("PROBE READ-FILL: read failed at offset 0x" + readBytes.toString(16) +
                    " (" + read.error + "), four strikes, stopping the reads.");
                break;
            }
        } else {
            failures = 0;
        }

        readBytes += block;

        if (readBytes % POLL_EVERY_BYTES < READ_BLOCK_BYTES) {
            const after = readAllocationCounters(rootSession, pktBuf);
            const next = after ? Number(after[3]) : null;

            if (Number.isFinite(next)) {
                level = next;
                await log("PROBE READ-FILL: " + Math.floor(readBytes / 0x100000) + " MiB read" +
                    " · level 0x" + level.toString(16) + " · drained so far 0x" +
                    (levelStart - level).toString(16) + ".");
            }
        }
    }

    const drained = levelStart - level;
    const readMiB = readBytes / 0x100000;

    await log("PROBE READ-FILL: verdict · read " + Math.floor(readMiB) + " MiB · level 0x" +
        levelStart.toString(16) + " -> 0x" + level.toString(16) + " · drained 0x" +
        drained.toString(16) + " (" + Math.floor(drained / 0x1000) + " pages" +
        (readMiB > 0 ? ", " + (drained / 0x1000 / readMiB).toFixed(2) + " pages per MiB" : "") + ").");

    closeHandle(opened.handle);
    closeHandle(rootSession);

    await log("PROBE READ-FILL DONE");
}
