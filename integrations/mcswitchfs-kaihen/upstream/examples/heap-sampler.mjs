/*
 * Sample the fsp-srv heap counters while the game runs.
 *
 * The payload opens one fsp-srv session, reads cmd 1009 every SAMPLE_INTERVAL_MS and
 * logs the 16-counter vector plus the five fields that carry information on this build:
 * c0 and c6 (session markers), c3 (buffer-manager state), c5 (free heap) and c9
 * (system pool). A final summary gives the first, last, min, max and range of each field.
 *
 * Run it with `npm run example:heap-sampler -- <console-ip>` after starting the log
 * receiver. It does not need the main exploit; it only needs the loader.
 *
 * The sampler itself holds one session and one 0x2000 packet, and each sample is two
 * cmd 1009 calls. The counters include that session, so compare deltas between samples
 * rather than absolute values against a run without the sampler.
 */

import coreRuntime from "../src/core/runtime.mjs";
import {formatHeapSample, formatHeapSummary} from "../src/core/helpers/heap-sample.mjs";

/* Milliseconds between samples. Keep it above one second: each read is two cmd 1009 calls. */
const SAMPLE_INTERVAL_MS = 2000;
/* Number of samples before the payload closes its session and returns. */
const SAMPLE_COUNT = 30;

const {
    allocPage,
    beginAllocationTracking,
    closeHandle,
    endAllocationTracking,
    freeTrackedAllocations,
    log,
    openFspSession,
    readAllocationCounters,
    waitMs
} = coreRuntime;

export async function run() {
    const allocations = beginAllocationTracking();

    if (!allocations) {
        await log("Another payload is using allocation tracking.");
        return;
    }

    let session = 0;
    try {
        session = openFspSession();

        if (!session) {
            await log("Could not open an fsp-srv session.");
            return;
        }

        const packet = allocPage(0x2000);
        const samples = [];
        const startedAt = Date.now();
        let previous = null;

        await log("HEAP: sampling every " + SAMPLE_INTERVAL_MS + "ms · c0/c6=session markers · c3=state · c5=free heap · c9=system pool");

        for (let sample = 1; sample <= SAMPLE_COUNT; sample++) {
            const counters = readAllocationCounters(session, packet);

            if (!counters) {
                await log("HEAP: counter read failed at sample " + sample + ".");
                break;
            }

            samples.push(counters);
            await log(formatHeapSample({counters, previous, sample, elapsedMs: Date.now() - startedAt}));
            previous = counters;

            if (sample < SAMPLE_COUNT) {
                await waitMs(SAMPLE_INTERVAL_MS);
            }
        }

        if (samples.length) {
            await log(formatHeapSummary(samples));
        }
    } catch (error) {
        await log("Heap sampler failed: " + String(error?.message || error));
    } finally {
        if (session) {
            closeHandle(session);
        }

        if (endAllocationTracking(allocations)) {
            freeTrackedAllocations(allocations);
        }
    }
}
