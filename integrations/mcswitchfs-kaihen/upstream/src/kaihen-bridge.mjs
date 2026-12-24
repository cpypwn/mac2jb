/*
 * kaiHEN bridge — the MCSwitchFS-kaiHEN adaptation of the split-persist
 * part-1 tail (chain-sd.mjs) for the v3 two-bucket handoff.
 *
 * The overlay builder (tools/overlay.mjs) injects this module into the
 * built core payload after run() returns: the retained-boot snapshot the
 * promotion published (globalThis.fsMemory) and the retained session
 * (globalThis.fspSrv) are reshaped into the fsKaihen ledger the chain
 * consumes, part 2 — the kaiHEN bundle — is read from /kaihen/payload.js
 * on the SD card through the promoted session, and the bundle is
 * direct-evaled in this payload's scope. One self-contained send; no
 * second payload, no sender, no network.
 *
 * Behavior modeled on the pulled chain-sd.mjs tail and the bedrop-fs
 * verified bridge; written fresh against the v3 handoff. The presence-only
 * gate on part 2 (user decision 2026-11-16, inherited): a torn copy almost
 * always fails to parse inside its own try/catch, and the chain's
 * one-launch-per-boot ledger keeps a parse failure from consuming the
 * boot.
 */

import runtime from "./core/runtime.mjs";
import {SD_MANIFEST, ensureArena, arenaSlots} from "./kaihen/state.mjs";
import {openSdCard, sdGetEntryType, sdReadFile} from "./kaihen/sdcard.mjs";

const {log} = runtime;

// The bridge reads at most this many bytes of part 2 (chain-sd PART2_MAX).
const PART2_PATH = "/kaihen/payload.js";
const PART2_MAX = 512 * 1024;

function bytesToSource(bytes) {
    // Chunked conversion: String.fromCharCode.apply has an argument
    // limit far below payload sizes.
    let out = "";

    for (let at = 0; at < bytes.length; at += 8192) {
        out += String.fromCharCode.apply(null,
                                         bytes.slice(at, Math.min(at + 8192, bytes.length)));
    }

    return out;
}

/**
 * Reshape the promotion's retained-boot snapshot into the fsKaihen ledger
 * the chain re-derives from. Returns null when the run did not retain a
 * usable session (promotion lottery loss, stopped run, or proof-only build).
 */
export function retainedKaihenState() {
    const memory = globalThis.fsMemory;
    const session = globalThis.fspSrv;

    if (!memory || !memory.endpoint || !session || !session.handle) {
        return null;
    }

    return {
        domainSession: {handle: session.handle, rootObj: session.rootObj},
        candidateHandle: memory.candidateHandle,
        storageSize: memory.storageSize,
        endpoint: memory.endpoint,
        domainLayout: memory.domainLayout,
        identityObjects: memory.identityObjects
    };
}

/**
 * Run the kaiHEN bridge. The retained-session gate below is the only one:
 * returns true when part 2 was loaded and evaled, false when the handoff
 * was skipped. Nothing is fatal here — a skipped bridge leaves the
 * promotion verdict and cleanup intact, and the promoted session stays
 * open for a retry once the SD card is staged.
 */
export async function runKaihenBridge() {
    const state = retainedKaihenState();

    if (!state) {
        await log("KAIHEN: promotion did not retain a session — kaiHEN not started; " +
            "hard power-off (hold Power for 15 seconds), then boot again to retry");
        return false;
    }

    /* Fail fast on a part-1 build that predates the identityObjects
       handoff: the chain's loader-copy stage verifies its inspection-slot
       root against the pre-promotion root PID and would die mid-run with a
       TypeError instead of a clear verdict (bedrop-port, run 043619). */
    if (!Array.isArray(state.identityObjects) || !state.identityObjects.length) {
        await log("KAIHEN: retained state lacks identityObjects — this part 1 " +
            "predates the identity handoff; rebuild dist/core.js and resend");
        return false;
    }

    globalThis.fsKaihen = state;
    await log("KAIHEN: promotion retained a session — loading kaiHEN from " +
        PART2_PATH);

    /* The chain's context shape: the promoted session plus the IPC arena,
       exactly what the sdcard helpers need (proven by status mode). */
    const context = {state,
        fspSrv: {handle: state.domainSession.handle,
            rootObj: state.domainSession.rootObj},
        candidateHandle: state.candidateHandle, handles: []};
    ensureArena(context);
    arenaSlots(context);
    const sd = openSdCard(context);
    const entry = sdGetEntryType(context, sd, PART2_PATH);

    if (!(entry.transport === 0 && entry.result === 0)) {
        await log("KAIHEN: " + PART2_PATH + " is missing on the SD card — stage the " +
            "built bundle there plus the /kaihen/bin release set, then retry");
        return false;
    }

    const payload = sdReadFile(context, sd, PART2_PATH, PART2_MAX);
    await log("KAIHEN: part 2 loaded (" + payload.size + " bytes) — eval");

    /* Same prelude the launcher sends before src/kaihen.js: run mode, the
       safe default skips (dx/probes close the loader session copy), and
       the version-pinned SD manifest. */
    globalThis.__KH_MODE = "run";
    globalThis.__KH_SKIP = ["dx", "probes"];
    globalThis.__KH_MANIFEST = SD_MANIFEST;

    /* DIRECT eval on purpose: the save stage evaluates part 1 itself in a
       direct eval, and environment names (log, read64, malloc, …) live in
       that closure — an indirect eval would drop them. Part 2 gets this
       scope chain; the bundle is self-contained and strict-mode clean, so
       the extra scope is inert. */
    // oxlint-disable-next-line no-eval
    const result = eval(bytesToSource(payload.bytes));

    if (result && typeof result.then === "function") {
        await result;
    }

    return true;
}