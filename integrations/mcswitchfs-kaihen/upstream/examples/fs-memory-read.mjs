// Read the verified root object through the retained FS-memory endpoint.

import coreRuntime from "../src/core/runtime.mjs";
import {openFsMemory, readFsMemory, releaseFsMemory} from "../src/core/helpers/fs-memory.mjs";

const {AnalysisBytes, beginAllocationTracking, endAllocationTracking, freeTrackedAllocations, log} = coreRuntime;

export async function run() {
    if (!globalThis.fsMemory) {
        await log("Run the main payload successfully before this example.");
        return;
    }

    const allocations = beginAllocationTracking();

    if (!allocations) {
        await log("Another payload is using allocation tracking.");
        return;
    }

    let opened = false;

    try {
        const fsMemory = await openFsMemory();
        opened = true;
        const address = fsMemory.domainLayout.object;
        const bytes = await readFsMemory(address, 0x40);
        await log("Root object at 0x" + address.toString(16) + ": " +
            AnalysisBytes.toHex(bytes, 0, bytes.length));
    } catch (error) {
        await log("FS-memory read failed: " + String(error?.message || error));
    } finally {
        if (opened) {
            try {
                const pointer = await releaseFsMemory();
                await log("Descriptor parked at 0x" + pointer.toString(16) + ".");
            } catch (error) {
                await log("Could not park the FS-memory descriptor: " +
                    String(error?.message || error));
            }
        }

        if (endAllocationTracking(allocations)) {
            freeTrackedAllocations(allocations);
        }
    }
}
