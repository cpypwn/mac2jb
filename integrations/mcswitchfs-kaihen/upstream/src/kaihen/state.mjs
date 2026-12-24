// kaiHEN port — shared stage state, arena, and logging.
//
// One context object flows through every stage. A stage ledger on
// globalThis.__KH keeps completed work discoverable across payload sends on
// the same boot; every stage revalidates its live state before it is skipped.

import runtime from "../core/runtime.mjs";

const {log, malloc, call_rop, read_bytes, write_bytes, closeHandle, GADGET_MEMSET, waitMs} = runtime;

export const RO_TITLE = 0x0400000000000037n;   // system RO title (launch + donor policy)
export const HEN_TITLE = 0x040000000000003an;  // HEN title (bootstrap's own launch)

export const SD_MANIFEST = {
    // kaiHEN 20261201 (see ../kaiHEN-20261201). bootstrap/ro/hen/game are
    // what the launch and bootstrap read; attach is the HEN's own module
    // and is required so a HEN missing it is never booted silently.
    // Everything below those is optional: needed for R-held launch and the
    // bundled homebrew, not for the HEN itself.
    "bootstrap": {path: "/kaihen/bin/bootstrap.bin", size: 27960},
    "ro": {path: "/kaihen/bin/ro/main", size: 44005},
    "hen": {path: "/kaihen/bin/hen/main", size: 224304},
    "game": {path: "/kaihen/bin/game/main", size: 71915},
    // The HEN's process-attach module (new in 20261201). The HEN itself
    // loads it; our chain only has to have it on the card. Required: a
    // HEN without it cannot attach, and silently running one would look
    // like a chain bug.
    "attach": {path: "/kaihen/bin/attach/subsdk", size: 1203},
    // /kaihen/lib holds the shared libraries that nx-hbloader loads for
    // dynamically linked programs (hbmenu, OunceShell) when they do not
    // bring their own. /kaihen/system.json lists them with their versions
    // and hashes. Neither is required to boot the HEN.
    "system": {path: "/kaihen/system.json", size: 1365, optional: true},
    "lib-ounce": {path: "/kaihen/lib/libounce.so.1", size: 2355200,
        optional: true},
    "lib-stdcpp": {path: "/kaihen/lib/libstdc++.so.6", size: 2756608,
        optional: true},
    "lib-ouncevk": {path: "/kaihen/lib/libouncevk.so.1", size: 9277440,
        optional: true},
    "lib-ouncevk-gl": {path: "/kaihen/lib/libouncevk-gl.so.1", size: 12644352,
        optional: true},
    "lib-vulkan": {path: "/kaihen/lib/libvulkan.so.1", size: 12288,
        optional: true},
    "lib-egl": {path: "/kaihen/lib/libEGL.so.1", size: 12288, optional: true},
    "lib-glesv2": {path: "/kaihen/lib/libGLESv2.so.2", size: 12288,
        optional: true},
    "lib-gl": {path: "/kaihen/lib/libGL.so.1", size: 12288, optional: true},
    // hbmenu is what holding R opens; programs/ is OunceShell.
    "hbmenu": {path: "/hbmenu.nro", size: 11852414, optional: true},
    "programs": {path: "/switch/ounceshell/ounceshell.nro", size: 22352203,
        optional: true}
};

// 30 ms per line, the emitStage cadence: the visual logger paints one
// frame per yielded line, so the whole chain stays visible on the
// untethered screen (raw unpaced log bursts append DOM rows that never
// present — the whole kaiHEN chain used to run invisible after the
// paced stage lines ended; vsdump 2026-11-16).
const KH_LOG_PAUSE_MS = 30;

export async function khLog(message) {
    await log("KH: " + message);
    await waitMs(KH_LOG_PAUSE_MS);
}

export function hex(value, width = 0) {
    return "0x" + BigInt(value).toString(16).toUpperCase().padStart(width, "0");
}

export function check(ok, message) {
    if (!ok) {
        throw new Error("KH: " + message);
    }
}

// -- Arena ------------------------------------------------------------------
// One persistent allocation for packets, path buffers, and small captures.
// Everything malloc'd here lives until the payload chain finishes.

const ARENA_SIZE = 0x180000; // 1.5 MiB

export function ensureArena(context) {
    if (context.arena) {
        return context.arena;
    }

    loadLedger(); // status mode skips createContext; the ledger must exist
    const base = malloc(ARENA_SIZE);
    check(Number(base) !== 0 && (base & 0xfffn) === 0n,
          "arena allocation failed or is not page aligned: " + base);
    call_rop(GADGET_MEMSET, base, 0n, BigInt(ARENA_SIZE));
    context.arena = {base: Number(base), size: ARENA_SIZE, next: 0x1000};
    globalThis.__KH.arena = {base: Number(base), size: ARENA_SIZE};
    return context.arena;
}

// Sub-allocate a page-aligned block of at least `bytes`.
export function arenaAlloc(context, bytes, name = "block") {
    const arena = ensureArena(context);
    const pages = Math.ceil(bytes / 0x1000);
    const at = arena.next;
    check(at + pages * 0x1000 <= arena.size,
          "arena exhausted at " + name + " (" + bytes + " bytes)");
    arena.next += pages * 0x1000;
    const address = arena.base + at;
    call_rop(GADGET_MEMSET, BigInt(address), 0n, BigInt(pages * 0x1000));
    return BigInt(address);
}

// Named fixed arena slots used across stages (stable addresses).
export function arenaSlots(context) {
    if (context.slots) {
        return context.slots;
    }

    const pkt = arenaAlloc(context, 0x2000, "packet");
    const pkt2 = arenaAlloc(context, 0x2000, "packet2");
    const path = arenaAlloc(context, 0x1000, "path");
    const data = arenaAlloc(context, 0x10000, "data"); // 64 KiB staging
    const info = arenaAlloc(context, 0x2000, "codeinfo");
    context.slots = {pkt, pkt2, path, data, info};
    return context.slots;
}

// -- Byte helpers ------------------------------------------------------------

export function bytesToHex(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
        out += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    }
    return out;
}

export function bytesEqual(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
        return false;
    }

    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
            return false;
        }
    }
    return true;
}

export function u64Bytes(value) {
    const out = [];
    let v = BigInt(value);
    for (let i = 0; i < 8; i++) {
        out.push(Number(v & 0xffn)); v >>= 8n;
    }
    return out;
}

export function readU64LE(bytes, offset) {
    let value = 0n;
    for (let i = 7; i >= 0; i--) {
        value = (value << 8n) | BigInt(bytes[offset + i]);
    }
    return value;
}

export function writeU64LE(bytes, offset, value) {
    let v = BigInt(value);
    for (let i = 0; i < 8; i++) {
        bytes[offset + i] = Number(v & 0xffn); v >>= 8n;
    }
}

export function readU32LE(bytes, offset) {
    return ((bytes[offset] | bytes[offset + 1] << 8 |
        bytes[offset + 2] << 16 | bytes[offset + 3] << 24) >>> 0);
}

// Read `length` bytes at a native address into a JS array.
export function readNative(address, length) {
    return read_bytes(BigInt(address), length);
}

// Write a JS byte array to a native address.
export function writeNative(address, bytes) {
    write_bytes(BigInt(address), bytes);
}

// Verify SDK code at sdk+offset against expected hex bytes (game side).
export function verifySdkCode(offset, expectedHex, label) {
    const bytes = readNative(sdk_base + BigInt(offset), expectedHex.length / 2);

    if (bytesToHex(bytes) !== expectedHex.toLowerCase()) {
        throw new Error("KH: " + label + " instructions differ at sdk+" +
            offset.toString(16));
    }

    return true;
}

// -- Handle bookkeeping -------------------------------------------------------

export function track(context, handle, label) {
    handle = Number(handle) >>> 0;
    check(handle > 0 && handle < 0xffff8000, "invalid handle from " + label);
    context.handles.push({handle, label});
    // Survive the eval: a failed run leaks FS-side sessions otherwise (two
    // leaked pm:dmnt lookups exhausted the service and a third run failed
    // with sm 0x615 on the same boot). The next payload run closes leftovers
    // from globalThis before opening anything new.
    const leaked = globalThis.__KH_TRACKED || (globalThis.__KH_TRACKED = []);
    leaked.push({handle, label});
    return handle;
}

export async function closeTracked(context, handle, label) {
    const rc = Number(closeHandle(Number(handle))) >>> 0;
    await khLog("close " + (label || "handle") + " " + hex(handle) + " rc=" + hex(rc));
    return rc;
}

// -- Ledger -------------------------------------------------------------------

export function loadLedger() {
    if (!globalThis.__KH) {
        globalThis.__KH = {stages: {}, log: []};
    }

    return globalThis.__KH;
}

export function stageDone(name, proof) {
    const ledger = loadLedger();
    ledger.stages[name] = {proof, at: Date.now()};
    return ledger.stages[name];
}

export function stageRecord(name) {
    return globalThis.__KH && globalThis.__KH.stages[name] ?
        globalThis.__KH.stages[name].proof : null;
}

// -- Context ------------------------------------------------------------------

export function createContext() {
    loadLedger();
    const state = globalThis.fsKaihen;
    check(state && state.domainSession && state.candidateHandle &&
        state.endpoint && state.domainLayout,
          "globalThis.fsKaihen is missing; run the main CivSwitchFS payload first");
    const context = {
        state,
        fspSrv: {handle: state.domainSession.handle, rootObj: state.domainSession.rootObj},
        candidateHandle: state.candidateHandle,
        handles: [],
        stages: {}
    };
    return context;
}
