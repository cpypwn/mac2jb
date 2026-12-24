// Probe the 0xD0 slab free list by opening reservation groups until a new slab is carved.
//
// Usage:  npm run send -- --entry examples/probe-freelist.js <console-ip>
//
// Opens reservation groups one at a time (59 × 0xD0 objects each), reading the
// allocation counters after every group. When c3 (the page-level counter) moves,
// the free list was exhausted and the allocator carved a fresh slab from the
// page heap. The total number of groups tells us how many free 0xD0 slots existed.
//
// All groups are closed at the end. No filesystem writes, no mutation — pure observation.

import coreRuntime from "../src/core/runtime.mjs";

const {
    allocPage,
    beginAllocationTracking,
    closeHandle,
    endAllocationTracking,
    freeTrackedAllocations,
    log,
    openFspSession,
    openReservationGroup,
    closeReservationGroup,
    readAllocationCounters
} = coreRuntime;

const MAX_GROUPS = 20;
const OBJECTS_PER_GROUP = 59;
const OBJECT_SIZE = 0xD0;

export async function run() {
    await log("==========================");
    await log("Free-list probe (0xD0 slab)");
    await log("==========================");
    await log("Opening up to " + MAX_GROUPS + " groups (" + OBJECTS_PER_GROUP +
              " × 0x" + OBJECT_SIZE.toString(16) + " each) until c3 moves.");

    const tracker = beginAllocationTracking();

    if (!tracker) {
        await log("FATAL: could not initialize allocation tracking.");
        return;
    }

    // Open a reader session for allocation counters.
    const readerSession = openFspSession();

    if (!readerSession) {
        await log("FATAL: could not open fsp-srv session.");
        return;
    }

    const pktBuf = allocPage(0x2000);

    if (!pktBuf) {
        await log("FATAL: could not allocate packet buffer.");
        closeHandle(readerSession);
        return;
    }

    const baseline = readAllocationCounters(readerSession, pktBuf);

    if (!baseline) {
        await log("FATAL: could not read allocation counters.");
        closeHandle(readerSession);
        return;
    }

    const baselineC3 = baseline[3];
    const baselineC5 = baseline[5];
    await log("Baseline: c3=0x" + baselineC3.toString(16) +
              " · c5=0x" + baselineC5.toString(16));

    const groups = [];
    let drainedAt = -1;
    let lastC3 = baselineC3;

    for (let i = 0; i < MAX_GROUPS; i++) {
        const group = openReservationGroup(readerSession, pktBuf, OBJECTS_PER_GROUP);

        if (!group.ok) {
            await log("Group " + (i + 1) + " FAILED: " + (group.error || "unknown") +
                      " — stopping probe.");
            break;
        }

        groups.push(group);

        const counters = readAllocationCounters(readerSession, pktBuf);

        if (!counters) {
            await log("Group " + (i + 1) + " opened but counters unreadable — stopping.");
            break;
        }

        const c3 = counters[3];
        const c5 = counters[5];
        const c3Delta = c3 - baselineC3;
        const c5Delta = baselineC5 - c5;
        const c3Step = c3 - lastC3;

        await log("Group " + (i + 1).toString().padStart(2) +
                  ": c3=0x" + c3.toString(16) +
                  " (Δ=+" + (c3Delta > 0 ? "0x" + c3Delta.toString(16) : "0x0") + ")" +
                  (c3Step > 0 ? " [NEW SLAB +" + "0x" + c3Step.toString(16) + "]" : "") +
                  " · c5-drain=0x" + c5Delta.toString(16) +
                  " · objects=" + ((i + 1) * OBJECTS_PER_GROUP));

        if (c3Delta > 0 && drainedAt < 0) {
            drainedAt = i + 1;
            await log(">>> FREE LIST DRAINED at group " + drainedAt +
                      " (" + (drainedAt * OBJECTS_PER_GROUP) + " objects, " +
                      "0x" + (drainedAt * OBJECTS_PER_GROUP * OBJECT_SIZE).toString(16) + " bytes)");
            // Keep going a few more to see the slab carving pattern.
        }

        lastC3 = c3;

        // Once we've seen the drain and 3 more slabs, we have enough data.
        if (drainedAt > 0 && (i + 1) >= drainedAt + 3) {
            await log("Stopping: 3 slabs past drain point observed.");
            break;
        }
    }

    // Summary.
    await log("-----");

    if (drainedAt > 0) {
        const freeSlots = (drainedAt - 1) * OBJECTS_PER_GROUP;
        await log("RESULT: free list held " + freeSlots + "-" +
                  (drainedAt * OBJECTS_PER_GROUP) + " slots of 0xD0 " +
                  "(between " + (drainedAt - 1) + " and " + drainedAt + " full groups).");
        await log("A pre-pin drain would need " + drainedAt + " groups " +
                  "(0x" + (drainedAt * OBJECTS_PER_GROUP * OBJECT_SIZE).toString(16) +
                  " bytes held).");
    } else {
        await log("RESULT: free list NOT drained after " + groups.length + " groups (" + (groups.length * OBJECTS_PER_GROUP) + " objects). Increase MAX_GROUPS or the free list is very large.");
    }

    // Cleanup: close all groups, then the reader session.
    await log("Closing " + groups.length + " groups...");

    for (const group of groups) {
        closeReservationGroup(group, true, pktBuf);
    }

    closeHandle(readerSession);

    freeTrackedAllocations(tracker);
    endAllocationTracking(tracker);
    await log("Cleanup complete.");
}
