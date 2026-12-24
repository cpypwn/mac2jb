/*
 * persist-build.mjs — build the bedrop-pattern on-device persistence set.
 *
 * Usage: node tools/persist-build.mjs [--out DIR] [--bedrop DIR] [--runner PATH]
 *                                     [--manifest PATH] [--part1 PATH]
 *
 * Inputs (read-only):
 *   bedrop/bedROP/payload/hbui/main.js   the pinned stock bedROP runner
 *                                        (default: ../bedrop/bedROP/payload/
 *                                        hbui/main.js, next to this repo;
 *                                        sha256 + size pinned below)
 *   bedrop/bedROP/payload/manifest.json the stock "Payload runner" pack
 *                                        manifest (sha256 + size pinned)
 *   dist/core-chain.js                   part 1 (tools/overlay.mjs output)
 *   src/kaihen.js                        part 2 source — built fresh for the
 *                                        part2AtDeploy snapshot field
 *
 * Outputs (dist/persist/, the release persist folder — it mirrors the
 * archive's persist/ subfolder):
 *   persist-send.mjs           verbatim copy of tools/persist-send.mjs
 *   files.json                 the sender's file list (script + marker +
 *                              the files/ candidate set)
 *   persist_deploy.js          the S1-S6 deploy payload sent to :9026
 *   files/upgraded_main.js     stock runner + save-first gate spliced over
 *                              the remote_js_loader(); call site
 *   files/core.js              part 1, verbatim copy of dist/core-chain.js
 *   files/persist.json         content-addressed build marker (every field
 *                              computed from the artifacts on disk; no
 *                              wall-clock input, so the same build inputs
 *                              produce byte-identical marker bytes)
 *   files/production_manifest.json
 *                              stock manifest + the two-subpacks array
 *                              (net "Remote JS Loader (bedROP)" tier 0,
 *                              kaihen "kaiHEN (MCSwitchFS)" tier 1)
 *
 * The release archive wraps this folder next to README.md and the sdcard/
 * tree: persist/ is the persistence set, sdcard/ is copied to the card.
 *
 * Build gates (the build fails loudly on any violation):
 *   * runner and manifest match their pinned sha256 + size exactly
 *   * part 1 carries the chain marker, parses, and fits the loader cap
 *     (tools/overlay.mjs guardChainPart1)
 *   * the gate block is ASCII-only, the spliced output keeps everything
 *     outside the call site byte-identical (prefix + suffix), preserves
 *     CRLF, and parses
 *   * the production manifest = stock manifest + subpacks array ONLY
 *     (header + modules byte-identical, JSON structure asserted)
 *   * the deploy script is ASCII-only, has no unsubstituted placeholders,
 *     parses, and its finally closes the receiver fd AND the client fd,
 *     each in its own try/catch, and frees every native buffer (the
 *     cleanup leak assertion)
 *   * every written file is read back and re-hash-matched against the
 *     marker fields it must carry
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import vm from "node:vm";
import * as acorn from "acorn";
import {buildPayload, ROOT} from "./bundle.mjs";
import {CHAIN_MARKER, guardChainPart1} from "./overlay.mjs";
import {PAYLOAD_VERSION} from "../src/version.mjs";

// ---- pinned third-party inputs ----------------------------------------------
// The stock bedROP runner and pack manifest are pinned by sha256 + size: the
// build refuses to run against anything else, so the deploy is always
// like-for-like. bedROP ships no license file; the pinned bytes stay in the
// bedrop checkout next to this repository and are never vendored here.
export const RUNNER_SHA256 =
    "17bc1f3f6478faaab00410dbe20d77d4b23ee2fc8216f9bab144b545667c10f1";
export const RUNNER_SIZE = 69_033;
export const MANIFEST_SHA256 =
    "4813d24d0b60a600383842f706e0d1da891363ed1810f3b7c6e8a7b7ed1f798f";
export const MANIFEST_SIZE = 480;

// ---- the deployed shapes (single source of truth; tests import these) ------
export const PACK_UUID = "555251d1-365e-45ea-a334-ec71dd3d0f0c";
export const BASE = "user0:/games/com.mojang/resource_packs/payload/";
export const SAVE_MAIN = BASE + "subpacks/kaihen/hbui/main.js";
export const SAVE_CORE = BASE + "subpacks/kaihen/hbui/core.js";
export const SAVE_PERSIST = BASE + "subpacks/kaihen/hbui/persist.json";
export const SAVE_MANIFEST = BASE + "manifest.json";
export const NET_SUBPACK_NAME = "Remote JS Loader (bedROP)";
export const KAIHEN_SUBPACK_NAME = "kaiHEN (MCSwitchFS)";
export const MAIN_MARKER = "save-first gate";
export const PERSIST_FORMAT = "mcs-switchfs-kaihen-persist/1";

// The gate's marker read is bounded at 0x1000 bytes (saveFirstReadBytes).
const MARKER_READ_MAX = 0x1000;

const CALL_TRIM = "remote_js_loader();";
const LISTENER_DEF = "async function remote_js_loader() {";

function sha256(bytes) {
    return crypto.createHash("sha256").update(bytes).digest("hex");
}

function isAscii(text) {
    // oxlint-disable-next-line no-control-regex
    return !/[^\x00-\x7F]/.test(text);
}

function render(template, substitutions) {
    let out = template;

    for (const [key, value] of Object.entries(substitutions)) {
        out = out.split(key).join(value);
    }

    return out;
}

/** world_installer per-level mkdir list: deduped, parents first. */
export function mkdirLevels(dirs) {
    const set = new Set();

    for (const d of dirs) {
        const parts = d.split("/");
        let cur = parts[0] + "/";

        for (let i = 1; i < parts.length - 1; i++) {
            cur += parts[i] + "/";
            set.add(cur);
        }
    }

    return Array.from(set);
}

// ---- the save-first gate ------------------------------------------------------
// Spliced over the standalone remote_js_loader(); call site of the pinned
// runner. ASCII-only on purpose so the deployed file stays byte-clean; the
// read pattern is the live-verified save-read bench pattern (CHUNK 0x1000,
// BigInt.asUintN(64, n) unsigned interpretation, partial read = EOF).
const GATE_TEMPLATE = `// ==== save-first gate (ADDITIVE - the listener above is untouched) ====
// On-device mode: read part 1 (core.js) and the persist marker from the
// kaihen subpack on the save, validate part 1 (exact byte size + chain
// marker), then direct-eval it - no network. Every missing / corrupt /
// invalid / throwing path falls through to the untouched
// remote_js_loader() listener, exactly as before. The listener function
// itself is NOT edited.
const SAVE_FIRST_CORE_PATH = "user0:/games/com.mojang/resource_packs/payload/subpacks/kaihen/hbui/core.js";
const SAVE_FIRST_MARKER_PATH = "user0:/games/com.mojang/resource_packs/payload/subpacks/kaihen/hbui/persist.json";
const SAVE_FIRST_EXPECTED_BYTES = __EXPECTED_CORE_BYTES__;  // exact dist/core-chain.js size at build time
const SAVE_FIRST_MARKER = "__SAVE_FIRST_MARKER__";  // chain build marker (verified present at build time)

const F_fopen  = sdk_base + 0x56de90n;   // FILE*  fopen(const char *path, const char *mode)
const F_fread  = sdk_base + 0x5970e0n;   // size_t fread(void *ptr, size_t size, size_t nmemb, FILE *stream)
const F_fclose = sdk_base + 0x595b00n;   // int    fclose(FILE *stream)

function saveFirstFopenRo(filePath) {
    const a = alloc_string(filePath);
    const b = alloc_string("rb");
    const r = call_rop(F_fopen, a, b);
    free(a);
    free(b);
    return r;
}

// fread-until-EOF (same pattern as the live-verified save-read bench).
// Returns a plain Array of byte values, or null if fopen failed.
function saveFirstReadBytes(filePath, maxBytes) {
    const fh = saveFirstFopenRo(filePath);
    if (!fh) {
        return null;
    }
    const buf = malloc(maxBytes);
    if (!buf) {
        call_rop(F_fclose, fh);
        return null;
    }
    let total = 0;
    const CHUNK = 0x1000;
    while (total < maxBytes) {
        const chunk = Math.min(CHUNK, maxBytes - total);
        const n = call_rop(F_fread, buf + BigInt(total), 1n, BigInt(chunk), fh);
        const nn = Number(BigInt.asUintN(64, n));   // interpret as unsigned size_t
        if (nn === 0 || nn > chunk) {
            break;                                  // EOF, or anomalous return
        }
        total += nn;
        if (nn < chunk) {
            break;                                  // partial read = EOF
        }
    }
    const bytes = new Array(total);
    for (let i = 0; i < total; i++) {
        bytes[i] = Number(read8(buf + BigInt(i)));
    }
    call_rop(F_fclose, fh);
    free(buf);
    return bytes;
}

// Best-effort marker line: informational only, never a failure condition.
try {
    const markerBytes = saveFirstReadBytes(SAVE_FIRST_MARKER_PATH, __MARKER_READ_MAX__);
    if (markerBytes) {
        const info = JSON.parse(bytes_to_string(markerBytes));
        const part1Sha = String(info.part1.sha256).slice(0, 12);
        await log("persist: MCSwitchFS-kaiHEN v" + info.payloadVersion + " - part1 " + part1Sha + "... (" + info.part1.bytes + " B)");
    }
} catch (error) {
    // marker missing or unreadable: the gate below decides on its own
}

try {
    // +1 byte so an oversized file is detectable (total === expected+1 -> reject)
    const core = saveFirstReadBytes(SAVE_FIRST_CORE_PATH, SAVE_FIRST_EXPECTED_BYTES + 1);
    if (core && core.length === SAVE_FIRST_EXPECTED_BYTES) {
        const source = bytes_to_string(core);
        if (source.includes(SAVE_FIRST_MARKER)) {
            await log("save-first: core.js validated (" + core.length + " B) - on-device mode");
            await eval(source);   // direct eval: same scope the :9026 listener uses
            await log("save-first: core.js executed");
            // on-device mode: listener intentionally NOT started (network-free)
        } else {
            await log("save-first: core.js marker missing (wrong build?) - listener mode");
            remote_js_loader();
        }
    } else {
        await log("save-first: no valid core.js" + (core ? " (" + core.length + " B)" : " (missing)") + " - listener mode");
        remote_js_loader();
    }
} catch (error) {
    await log("save-first: gate error (" + error.message + ") - listener mode");
    remote_js_loader();
}
// ==== end save-first gate ====
`;

/**
 * Splice the save-first gate over the runner's remote_js_loader(); call
 * site. Pure function: takes the runner text, returns the upgraded text.
 * Enforces: single call site, listener defined before it, ASCII gate,
 * prefix + suffix byte-identical, CRLF preserved, output parses.
 */
export function buildUpgradedMain(runnerText, options) {
    if (!runnerText.includes("\r\n")) {
        throw new Error("runner has no CRLF - line-ending assumption broken");
    }

    const origLines = runnerText.split("\r\n");
    const callHits = [];

    origLines.forEach((line, index) => {
        if (line.trim() === CALL_TRIM) {
            callHits.push(index);
        }
    });

    if (callHits.length !== 1) {
        throw new Error("expected exactly 1 call-site line, found " + callHits.length);
    }

    const callIdx = callHits[0];
    const indent = (origLines[callIdx].match(/^[ \t]*/) || [""])[0];
    const listenerIdx = origLines.findIndex(line => line.includes(LISTENER_DEF));

    if (listenerIdx < 0) {
        throw new Error("listener definition not found");
    }

    if (listenerIdx >= callIdx) {
        throw new Error("listener definition is not before the call site");
    }

    const gateTemplate = render(GATE_TEMPLATE, {
        "__EXPECTED_CORE_BYTES__": String(options.part1Bytes),
        "__SAVE_FIRST_MARKER__": options.marker,
        "__MARKER_READ_MAX__": "0x" + MARKER_READ_MAX.toString(16)
    });

    if (!isAscii(gateTemplate)) {
        throw new Error("gate template is not ASCII-only");
    }

    // apply the call site's base indent to every non-empty line, CRLF-joined
    const gateBlock = gateTemplate
        .split("\n")
        .map(line => (line.trim() === "" ? "" : indent + line))
        .join("\r\n");

    const outLines = [
        ...origLines.slice(0, callIdx),
        gateBlock,
        ...origLines.slice(callIdx + 1)
    ];
    const outRaw = outLines.join("\r\n");

    const prefix = origLines.slice(0, callIdx).join("\r\n");

    if (!outRaw.startsWith(prefix)) {
        throw new Error("PREFIX CHANGED - listener integrity broken");
    }

    const suffix = origLines.slice(callIdx + 1).join("\r\n");

    if (!outRaw.endsWith(suffix)) {
        throw new Error("SUFFIX CHANGED");
    }

    if (!prefix.includes(LISTENER_DEF)) {
        throw new Error("listener definition missing from untouched prefix");
    }

    // CRLF preserved: every \n belongs to a \r\n (no lone LF / lone CR)
    const nlCount = (outRaw.match(/\n/g) || []).length;
    const crCount = (outRaw.match(/\r/g) || []).length;

    if (nlCount !== crCount) {
        throw new Error("CRLF not preserved: " + nlCount + " LF vs " + crCount + " CR");
    }

    new vm.Script(runnerText, {filename: "runner-original.js"});
    new vm.Script(outRaw, {filename: "upgraded_main.js"});

    return {text: outRaw, callLine: callIdx + 1, indent};
}

// ---- the production manifest --------------------------------------------------
// Stock manifest + the subpacks array ONLY: string surgery on the exact
// closing anchor, then the structure is asserted (the deploy re-checks the
// same shape at runtime).
const SUBPACKS_ANCHOR = "    ]\n}";

const SUBPACKS_BLOCK = `    "subpacks": [
        {
            "folder_name": "net",
            "name": "${NET_SUBPACK_NAME}",
            "memory_tier": 0
        },
        {
            "folder_name": "kaihen",
            "name": "${KAIHEN_SUBPACK_NAME}",
            "memory_tier": 1
        }
    ]`;

/** Stock manifest text -> two-subpack production manifest text. */
export function buildProductionManifest(origManifestText) {
    if (origManifestText.includes("\r")) {
        throw new Error("original manifest has CRLF - anchor assumption broken");
    }

    const anchorCount = origManifestText.split(SUBPACKS_ANCHOR).length - 1;

    if (anchorCount !== 1) {
        throw new Error("manifest anchor found " + anchorCount + " times (want 1)");
    }

    const prodManifest = origManifestText.replace(SUBPACKS_ANCHOR, "    ],\n" + SUBPACKS_BLOCK + "\n}");

    // structure assertions (mirror the deploy script's runtime gate)
    const man = JSON.parse(prodManifest);

    if (man.format_version !== 2) {
        throw new Error("prod manifest: format_version != 2");
    }

    if (!man.header || man.header.uuid !== PACK_UUID) {
        throw new Error("prod manifest: pack uuid mismatch");
    }

    if (!Array.isArray(man.subpacks) || man.subpacks.length !== 2) {
        throw new Error("prod manifest: want 2 subpacks");
    }

    const kaihenSub = man.subpacks.find(s => s.folder_name === "kaihen");
    const netSub = man.subpacks.find(s => s.folder_name === "net");

    if (!kaihenSub || kaihenSub.memory_tier !== 1 || kaihenSub.name !== KAIHEN_SUBPACK_NAME) {
        throw new Error("prod manifest: kaihen subpack wrong");
    }

    if (!netSub || netSub.memory_tier !== 0 || netSub.name !== NET_SUBPACK_NAME) {
        throw new Error("prod manifest: net subpack wrong");
    }

    // header + modules must be byte-identical to the original
    const origHead = origManifestText.slice(0, origManifestText.indexOf(SUBPACKS_ANCHOR));
    const prodHead = prodManifest.slice(0, prodManifest.indexOf("    ],\n"));

    if (origHead !== prodHead) {
        throw new Error("prod manifest: header/modules region changed");
    }

    return {text: prodManifest};
}

// ---- the content-addressed persist marker ------------------------------------
/** Marker fields -> deterministic ASCII JSON text (same fields, same bytes). */
export function buildPersistMarker(fields) {
    const text = JSON.stringify(fields, null, 2) + "\n";

    if (!isAscii(text)) {
        throw new Error("persist marker is not ASCII-only");
    }

    JSON.parse(text);

    if (Buffer.byteLength(text, "utf8") >= MARKER_READ_MAX) {
        throw new Error("persist marker is >= the gate's " + MARKER_READ_MAX +
            " byte marker read bound");
    }

    return text;
}

// ---- the deploy script ---------------------------------------------------------
const DEPLOY_TEMPLATE = `(async () => {
  // ============================================================================
  // MCSwitchFS-kaiHEN PERSISTENCE DEPLOY (S1-S6) - send to :9026
  //
  // Deploys on-device persistence into the "Payload runner" global pack:
  //   subpacks/kaihen/hbui/main.js      = upgraded runner (save-first gate)
  //   subpacks/kaihen/hbui/core.js      = part 1 (unreferenced data file; the
  //                                       gate reads + validates + evals it
  //                                       next boot)
  //   subpacks/kaihen/hbui/persist.json = build marker (boot log line only)
  //   subpacks/net/                     = EMPTY escape-hatch subpack (runs root)
  //   manifest.json                     = OVERWRITTEN: registers BOTH subpacks
  //                                       (kaihen tier 1 = DEFAULT, net tier 0)
  //   then deletes resource_init_lock + ONE commitSaveData("user0")
  //
  // DELIVERY: this script opens a second listener on :9027 (world_installer
  // wire format: [u64 fnlen][fn][u64 dlen][data], fnlen 0 = end). Files are
  // received into RAM (native buffers); the WHOLE set is validated; only THEN
  // does any write happen (S1). Data files are written first, manifest LAST.
  // Every write is read-back verified with fread BEFORE the single commit.
  //
  // SAFETY (S1-S6):
  //   S1 destructive steps only after a fully validated RAM candidate
  //   S2 one code path for fresh install + re-stage (unconditional delete+write)
  //   S3 idempotent (duplicate path in one run -> throw, no partial writes)
  //   S4 PUBLISH=false -> dry-run (receive + validate, zero writes)
  //   S5 single commitSaveData at the very end; failure before it => save unchanged
  //   S6 integrity gates: path allowlist + exact sizes + markers + persist
  //      fingerprints + manifest structure + core-size cross-check + fread
  //      read-back byte comparison
  //
  // AFTER IT COMPLETES: fully restart Minecraft (subpack selection only takes
  // effect after a full close + reopen). Default slider position =
  // __KAIHEN_NAME__ (on-device mode). Slide to "__NET_NAME__" = root runner =
  // :9026 listener mode.
  // ============================================================================

  const PUBLISH = true; // S4: false = dry-run (receive + validate only, zero writes)

  // ---- FS wrappers (offsets live-proven; the runner does not define these) ----
  const F_fopen  = sdk_base + 0x56de90n;  // FILE*  fopen(const char*, const char*)
  const F_fwrite = sdk_base + 0x646770n;  // size_t fwrite(const void*, size_t, size_t, FILE*)
  const F_fread  = sdk_base + 0x5970e0n;  // size_t fread(void*, size_t, size_t, FILE*)
  const F_fclose = sdk_base + 0x595b00n;  // int    fclose(FILE*)
  const F_mkdir  = sdk_base + 0x094be0n;  // int    mkdir(const char*)

  function fopen(filename, mode) {
    const a = alloc_string(filename);
    const b = alloc_string(mode);
    const r = call_rop(F_fopen, a, b);
    free(a);
    free(b);
    return r;
  }
  function fwrite(ptr, size, nmemb, stream) {
    return call_rop(F_fwrite, ptr, BigInt(size), BigInt(nmemb), stream);
  }
  function fread(ptr, size, nmemb, stream) {
    return call_rop(F_fread, ptr, BigInt(size), BigInt(nmemb), stream);
  }
  function fclose(stream) {
    return call_rop(F_fclose, stream);
  }
  function mkdir(path) {
    const a = alloc_string(path);
    const r = call_rop(F_mkdir, a);
    free(a);
    return r;
  }

  // ---- write + read-back helpers (S6 integrity) ----
  function writeNative(savePath, buf, len) {
    const fh = fopen(savePath, "wb");
    if (!fh) {
      throw new Error("fopen(wb) failed: " + savePath);
    }
    let off = 0;
    try {
      while (off < len) {
        const chunk = Math.min(0x10000, len - off);
        const w = fwrite(buf + BigInt(off), 1, chunk, fh);
        const nw = Number(BigInt.asUintN(64, w));
        if (nw !== chunk) {
          throw new Error("fwrite short/error at " + savePath + " off " + off + ": " + nw + " != " + chunk);
        }
        off += chunk;
      }
    } finally {
      fclose(fh);
    }
  }

  function verifyWritten(savePath, expectedBuf, expectedLen) {
    const fh = fopen(savePath, "rb");
    if (!fh) {
      throw new Error("read-back: fopen(rb) failed: " + savePath);
    }
    const scratch = malloc(0x1000);
    if (!scratch) {
      fclose(fh);
      throw new Error("read-back: malloc failed");
    }
    let total = 0;
    try {
      while (total < expectedLen) {
        const chunk = Math.min(0x1000, expectedLen - total);
        const n = fread(scratch, 1, chunk, fh);
        const nn = Number(BigInt.asUintN(64, n));
        if (nn === 0 || nn > chunk) {
          throw new Error("read-back: bad fread return at " + savePath + " off " + total + ": " + nn);
        }
        for (let i = 0; i < nn; i++) {
          const a = Number(read8(scratch + BigInt(i)));
          const b = Number(read8(expectedBuf + BigInt(total + i)));
          if (a !== b) {
            throw new Error("read-back: byte mismatch in " + savePath + " at offset " + (total + i));
          }
        }
        total += nn;
        if (nn < chunk) {
          break;
        }
      }
    } finally {
      fclose(fh);
      free(scratch);
    }
    if (total !== expectedLen) {
      throw new Error("read-back: short file " + savePath + ": " + total + " != " + expectedLen);
    }
  }

  // ---- candidate set (baked at build time; every field is an S6 gate) ----
  const CANDIDATES = [
    { save: "__SAVE_MAIN__", size: __MAIN_SIZE__, marker: "__MAIN_MARKER__" },
    { save: "__SAVE_CORE__", size: __CORE_SIZE__, marker: "__CORE_MARKER__" },
    { save: "__SAVE_PERSIST__", size: __PERSIST_SIZE__ },
    { save: "__SAVE_MANIFEST__", size: __MANIFEST_SIZE__, manifest: true },
  ];
  const MKDIRS = __MKDIRS__;
  const CROSS_CHECK = "SAVE_FIRST_EXPECTED_BYTES = __CORE_SIZE__";
  const PACK_UUID = "__PACK_UUID__";
  const PERSIST_EXPECTED = __PERSIST_EXPECTED__;

  // ---- :9027 receiver (world_installer wire format) ----
  const WORLD_PORT = 9027;
  const sockaddr_in2 = malloc(16);
  const enable2 = malloc(4);

  function create_socket2() {
    for (let i = 0; i < 16; i++) {
      write8(sockaddr_in2 + BigInt(i), 0);
    }
    const sock_fd = socket(AF_INET, SOCK_STREAM, 0);
    if (sock_fd === -1n) {
      throw new Error("Socket creation failed: " + toHex(sock_fd));
    }
    write32(enable2, 1);
    setsockopt(sock_fd, SOL_SOCKET, SO_REUSEADDR, enable2, 4);
    write8(sockaddr_in2, 16n);
    write8(sockaddr_in2 + 1n, 2n);
    write16(sockaddr_in2 + 2n, BigInt(((WORLD_PORT & 0xff) << 8) | (WORLD_PORT >> 8)));
    write32(sockaddr_in2 + 4n, 0n);
    const bind_ret = bind(sock_fd, sockaddr_in2, 16);
    if (bind_ret === -1n) {
      close(sock_fd);
      throw new Error("Bind failed: " + toHex(bind_ret));
    }
    const listen_ret = listen(sock_fd, 3);
    if (listen_ret === -1n) {
      close(sock_fd);
      throw new Error("Listen failed: " + toHex(listen_ret));
    }
    return sock_fd;
  }

  function recv_all(fd, buf, len) {
    let total = 0n;
    const want = BigInt(len);
    while (total < want) {
      const n = recv(fd, buf + total, want - total, 0);
      if (n <= 0n) {
        return n;
      }
      total += n;
    }
    return total;
  }

  const received = new Map();
  const filename_buf = malloc(0x200);
  const length_buf = malloc(0x200);
  const CHUNK_SIZE = 0x10000;
  let sock_fd2, client_fd2, addrlen2;

  try {
    await log("=== MCSwitchFS-kaiHEN persistence deploy: start ===");
    sock_fd2 = create_socket2();
    addrlen2 = malloc(8);
    write32(addrlen2, 16);
    await log("receiver listening on :" + WORLD_PORT + " - streaming candidate files now");

    client_fd2 = accept(sock_fd2, sockaddr_in2, addrlen2);
    // Resilient accept: nn::socket Accept can return -1 (timeout/transient) -
    // retry with a delay instead of failing (the runner's own listener treats
    // -1 as retryable too). The sender retries its connect, so one of these
    // windows will catch it.
    let acceptTries = 0;
    while (client_fd2 === -1n) {
      acceptTries++;
      if (acceptTries > 90) {
        throw new Error("Accept failed after " + acceptTries + " tries: " + toHex(client_fd2));
      }
      await log("accept retry " + acceptTries + " (" + toHex(client_fd2) + ") - waiting for sender");
      await sleep(1000);
      write32(addrlen2, 16);
      client_fd2 = accept(sock_fd2, sockaddr_in2, addrlen2);
    }

    // ---- receive: candidate files -> RAM (native buffers) ----
    while (true) {
      const br = recv_all(client_fd2, length_buf, 8);
      if (br <= 0n) {
        break;                                     // sender done (close or 0-terminator)
      }
      const fnlen = Number(read64(length_buf));
      if (fnlen === 0) {
        break;                                     // explicit end-of-files
      }
      if (fnlen > 0x200) {
        throw new Error("receiver: invalid filename length: " + fnlen);
      }
      const br2 = recv_all(client_fd2, filename_buf, fnlen);
      const nread = Number(br2);
      if (nread <= 0) {
        break;
      }
      const namebytes = new Array(nread);
      for (let i = 0; i < nread; i++) {
        namebytes[i] = Number(read8(filename_buf + BigInt(i)));
      }
      const filename = bytes_to_string(namebytes);

      // S6: allowlist + single-delivery gate (before anything is stored)
      const cand = CANDIDATES.find(c => c.save === filename);
      if (!cand) {
        throw new Error("receiver: unexpected path (not in candidate set): " + filename);
      }
      if (received.has(filename)) {
        throw new Error("receiver: duplicate file in one run: " + filename);
      }

      const br3 = recv_all(client_fd2, length_buf, 8);
      if (br3 <= 0n) {
        throw new Error("receiver: failed to receive data length for " + filename);
      }
      const dlen = Number(read64(length_buf));
      // S6: exact-size gate (before anything is stored)
      if (dlen !== cand.size) {
        throw new Error("receiver: size mismatch for " + filename + ": got " + dlen + ", want " + cand.size);
      }

      await log("receiving " + filename + " (" + dlen + " B)");
      const buf = malloc(dlen);
      if (!buf) {
        throw new Error("receiver: malloc failed for " + filename);
      }
      let off = 0;
      while (off < dlen) {
        const chunk = Math.min(CHUNK_SIZE, dlen - off);
        const got = recv_all(client_fd2, buf + BigInt(off), chunk);
        const ngot = Number(got);
        if (ngot <= 0) {
          throw new Error("receiver: connection dropped receiving " + filename);
        }
        off += ngot;
      }
      received.set(filename, { buf: buf, len: dlen });
      await log("  received: " + dlen + " B");
    }

    // ---- S1/S6: validate the WHOLE candidate set in RAM (before ANY write) ----
    for (const cand of CANDIDATES) {
      const rec = received.get(cand.save);
      if (!rec) {
        throw new Error("validate: missing candidate: " + cand.save);
      }
      if (rec.len !== cand.size) {
        throw new Error("validate: size mismatch: " + cand.save);
      }
    }
    const texts = new Map();
    for (const cand of CANDIDATES) {
      const rec = received.get(cand.save);
      const bytes = new Array(rec.len);
      for (let i = 0; i < rec.len; i++) {
        bytes[i] = Number(read8(rec.buf + BigInt(i)));
      }
      const text = bytes_to_string(bytes);
      texts.set(cand.save, text);
      if (cand.marker && !text.includes(cand.marker)) {
        throw new Error("validate: marker missing in " + cand.save);
      }
    }
    // cross-check: the upgraded main.js must expect exactly the core.js size we ship
    const mainText = texts.get(CANDIDATES[0].save);
    if (!mainText.includes(CROSS_CHECK)) {
      throw new Error("validate: main.js cross-check failed (must contain: " + CROSS_CHECK + ")");
    }
    // persist marker: parse, then every fingerprint must match the build's
    let persistInfo;
    try {
      persistInfo = JSON.parse(texts.get(CANDIDATES[2].save));
    } catch (error) {
      throw new Error("validate: persist.json is not valid JSON: " + error.message);
    }
    if (persistInfo.payloadVersion !== PERSIST_EXPECTED.payloadVersion) {
      throw new Error("validate: persist.json payloadVersion mismatch");
    }
    if (!persistInfo.part1 || persistInfo.part1.bytes !== PERSIST_EXPECTED.part1Bytes ||
        persistInfo.part1.sha256 !== PERSIST_EXPECTED.part1Sha256) {
      throw new Error("validate: persist.json part1 fingerprint mismatch");
    }
    if (!persistInfo.runner || persistInfo.runner.bytes !== PERSIST_EXPECTED.runnerBytes ||
        persistInfo.runner.sha256 !== PERSIST_EXPECTED.runnerSha256) {
      throw new Error("validate: persist.json runner fingerprint mismatch");
    }
    if (!persistInfo.manifest || persistInfo.manifest.bytes !== PERSIST_EXPECTED.manifestBytes ||
        persistInfo.manifest.sha256 !== PERSIST_EXPECTED.manifestSha256) {
      throw new Error("validate: persist.json manifest fingerprint mismatch");
    }
    if (!persistInfo.part2AtDeploy || persistInfo.part2AtDeploy.bytes !== PERSIST_EXPECTED.part2Bytes ||
        persistInfo.part2AtDeploy.sha256 !== PERSIST_EXPECTED.part2Sha256) {
      throw new Error("validate: persist.json part2AtDeploy fingerprint mismatch");
    }
    // internal consistency: the marker's sizes must match the candidate set
    if (persistInfo.part1.bytes !== CANDIDATES[1].size ||
        persistInfo.runner.bytes !== CANDIDATES[0].size ||
        persistInfo.manifest.bytes !== CANDIDATES[3].size) {
      throw new Error("validate: persist.json sizes disagree with the candidate set");
    }
    // manifest JSON structure (S6)
    let man;
    try {
      man = JSON.parse(texts.get(CANDIDATES[3].save));
    } catch (error) {
      throw new Error("validate: manifest.json is not valid JSON: " + error.message);
    }
    if (man.format_version !== 2) {
      throw new Error("validate: manifest format_version != 2");
    }
    if (!man.header || man.header.uuid !== PACK_UUID) {
      throw new Error("validate: manifest pack uuid mismatch");
    }
    if (!Array.isArray(man.subpacks) || man.subpacks.length !== 2) {
      throw new Error("validate: manifest must list exactly 2 subpacks");
    }
    const kaihenSub = man.subpacks.find(s => s.folder_name === "kaihen");
    const netSub = man.subpacks.find(s => s.folder_name === "net");
    if (!kaihenSub || kaihenSub.memory_tier !== 1) {
      throw new Error("validate: kaihen subpack missing or wrong tier (want 1)");
    }
    if (!netSub || netSub.memory_tier !== 0) {
      throw new Error("validate: net subpack missing or wrong tier (want 0)");
    }
    if (kaihenSub.name !== "__KAIHEN_NAME__" || netSub.name !== "__NET_NAME__") {
      throw new Error("validate: subpack display names mismatch");
    }
    await log("validate: candidate set OK (" + CANDIDATES.length +
        " files: sizes + markers + fingerprints + manifest structure + cross-check)");

    if (!PUBLISH) {
      await log("=== DRY RUN (PUBLISH=false): candidate validated - ZERO writes, no commit ===");
      return;
    }

    // ---- S1: destructive phase begins ONLY now (a fully validated candidate exists) ----
    for (const d of MKDIRS) {
      mkdir(d);   // idempotent; existing dirs error harmlessly
    }

    for (const cand of CANDIDATES) {    // data files first, manifest LAST
      const rec = received.get(cand.save);
      await log("writing " + cand.save);
      delete_file(cand.save);           // S2: unconditional delete (runner remove)
      writeNative(cand.save, rec.buf, rec.len);
      verifyWritten(cand.save, rec.buf, rec.len);   // S6: fread read-back, byte-compare
      await log("  written + read-back verified: " + rec.len + " B");
    }

    // force pack re-init so the new manifest + subpacks are picked up
    delete_file("user0:/minecraftpe/resource_init_lock");

    // S5: the ONE commit. Any failure above => never reached => save unchanged next boot.
    commitSaveData("user0");
    await log("=== committed (single commitSaveData). Fully restart Minecraft now. ===");
    await log("Default slider position = __KAIHEN_NAME__ -> on-device mode (no PC needed).");
    await log("Slide to '__NET_NAME__' -> root runner -> :9026 listener mode (PC send).");
  } catch (error) {
    await log("DEPLOY ERROR: " + error.message);
    await log(error.stack);
    await log("If you did NOT see '=== committed', the save is unchanged: next boot falls back to the :9026 listener. Worst case: restore the known-good BedROP save.");
  } finally {
    // Each close is its own try/catch: one throwing must not skip the other.
    try {
      if (client_fd2 !== undefined && client_fd2 !== -1n) {
        close(client_fd2);
      }
    } catch (error) {
      // best effort: the runner session outlives this script
    }

    try {
      if (sock_fd2 !== undefined) {
        close(sock_fd2);
      }
    } catch (error) {
      // best effort: the runner session outlives this script
    }

    try {
      for (const rec of received.values()) {
        free(rec.buf);
      }
      free(filename_buf);
      free(length_buf);
      free(addrlen2);
      free(sockaddr_in2);
      free(enable2);
    } catch (error) {
      // best effort: native buffers die with the session anyway
    }
  }
})()
`;

const DEPLOY_PLACEHOLDERS = [
    "__SAVE_MAIN__", "__SAVE_CORE__", "__SAVE_PERSIST__", "__SAVE_MANIFEST__",
    "__MAIN_SIZE__", "__CORE_SIZE__", "__PERSIST_SIZE__", "__MANIFEST_SIZE__",
    "__MAIN_MARKER__", "__CORE_MARKER__", "__MKDIRS__", "__PACK_UUID__",
    "__PERSIST_EXPECTED__", "__KAIHEN_NAME__", "__NET_NAME__"
];

/**
 * Render the deploy payload from build-time fields. Pure function: takes
 * the baked numbers + fingerprints, returns the script text. Enforces:
 * ASCII-only, no unsubstituted placeholders, parses, and the cleanup leak
 * assertion (both fd closes each in their own try/catch, every buffer freed).
 */
export function buildDeployScript(options) {
    const deploySrc = render(DEPLOY_TEMPLATE, {
        "__SAVE_MAIN__": SAVE_MAIN,
        "__SAVE_CORE__": SAVE_CORE,
        "__SAVE_PERSIST__": SAVE_PERSIST,
        "__SAVE_MANIFEST__": SAVE_MANIFEST,
        "__MAIN_SIZE__": String(options.mainSize),
        "__CORE_SIZE__": String(options.coreSize),
        "__PERSIST_SIZE__": String(options.persistSize),
        "__MANIFEST_SIZE__": String(options.manifestSize),
        "__MAIN_MARKER__": options.mainMarker,
        "__CORE_MARKER__": options.coreMarker,
        "__MKDIRS__": JSON.stringify(options.mkdirs),
        "__PACK_UUID__": PACK_UUID,
        "__PERSIST_EXPECTED__": JSON.stringify(options.persistExpected),
        "__KAIHEN_NAME__": KAIHEN_SUBPACK_NAME,
        "__NET_NAME__": NET_SUBPACK_NAME
    });

    if (!isAscii(deploySrc)) {
        throw new Error("deploy script is not ASCII-only");
    }

    for (const placeholder of DEPLOY_PLACEHOLDERS) {
        if (deploySrc.includes(placeholder)) {
            throw new Error("unsubstituted placeholder remains in deploy script: " + placeholder);
        }
    }

    new vm.Script(deploySrc, {filename: "persist_deploy.js"});
    assertCleanupStructure(deploySrc);

    return {text: deploySrc};
}

function collectNodes(node, type, out) {
    if (!node || typeof node !== "object") {
        return out;
    }

    if (Array.isArray(node)) {
        for (const child of node) {
            collectNodes(child, type, out);
        }

        return out;
    }

    if (node.type === type) {
        out.push(node);
    }

    for (const [key, value] of Object.entries(node)) {
        if (["loc", "start", "end", "range", "parent"].includes(key)) {
            continue;
        }

        collectNodes(value, type, out);
    }

    return out;
}

function hasCallWithArg(node, calleeName, argName) {
    const calls = collectNodes(node, "CallExpression", []);

    return calls.some(call => {
        if (call.callee.type !== "Identifier" || call.callee.name !== calleeName) {
            return false;
        }

        const args = collectNodes(call.arguments, "Identifier", []);

        return args.some(arg => arg.name === argName);
    });
}

/**
 * The cleanup leak assertion: the deploy-level finally must close the
 * receiver socket fd AND the client fd, each in its own try/catch (one
 * throwing must not skip the other), and free every native buffer it
 * allocated. A drift here would leak fds/buffers into the long-lived
 * runner session.
 */
function assertCleanupStructure(deploySrc) {
    const ast = acorn.parse(deploySrc, {ecmaVersion: "latest", sourceType: "script"});
    const tries = collectNodes(ast, "TryStatement", []);
    const cleanups = tries.filter(tr => tr.finalizer &&
        hasCallWithArg(tr.finalizer, "close", "sock_fd2"));

    if (cleanups.length !== 1) {
        throw new Error("cleanup assertion: expected exactly 1 deploy finalizer closing sock_fd2, found " + cleanups.length);
    }

    const finalizer = cleanups[0].finalizer;
    const nestedTries = collectNodes(finalizer, "TryStatement", []);
    const clientTry = nestedTries.find(tr => hasCallWithArg(tr.block, "close", "client_fd2"));
    const sockTry = nestedTries.find(tr => hasCallWithArg(tr.block, "close", "sock_fd2"));

    if (!clientTry || !sockTry || clientTry === sockTry) {
        throw new Error("cleanup assertion: the client_fd2 and sock_fd2 closes must each sit in their own try/catch");
    }

    for (const name of ["filename_buf", "length_buf", "addrlen2", "sockaddr_in2", "enable2"]) {
        if (!hasCallWithArg(finalizer, "free", name)) {
            throw new Error("cleanup assertion: the finalizer never frees " + name);
        }
    }

    if (!hasCallWithArg(finalizer, "free", "buf")) {
        throw new Error("cleanup assertion: the finalizer never frees the received buffers");
    }
}

// ---- orchestration --------------------------------------------------------------
function readInput(file, label, hint) {
    if (!fs.existsSync(file)) {
        throw new Error(label + " not found: " + file + (hint ? " (" + hint + ")" : ""));
    }

    return fs.readFileSync(file);
}

const BEDROP_HINT = "the bedrop checkout sits next to this repository; override with --bedrop/--runner/--manifest";

/**
 * Build the whole persist set into outDir. Every marker field is computed
 * from the artifacts on disk; after writing, every file is read back and
 * re-hash-matched (no hand-typed values anywhere).
 */
export async function buildPersistSet(options = {}) {
    const outDir = options.outDir || path.join(ROOT, "dist", "persist");
    const bedropDir = options.bedropDir || path.join(ROOT, "..", "bedrop", "bedROP", "payload");
    const runnerPath = options.runnerPath || path.join(bedropDir, "hbui", "main.js");
    const manifestPath = options.manifestPath || path.join(bedropDir, "manifest.json");
    const part1Path = options.part1Path || path.join(ROOT, "dist", "core-chain.js");

    // 1. the pinned stock runner
    const runnerBuf = readInput(runnerPath, "bedROP runner", BEDROP_HINT);

    if (sha256(runnerBuf) !== RUNNER_SHA256) {
        throw new Error("runner sha256 mismatch (bedrop checkout drifted?): " + runnerPath);
    }

    if (runnerBuf.length !== RUNNER_SIZE) {
        throw new Error("runner size mismatch: " + runnerBuf.length + " != " + RUNNER_SIZE);
    }

    const runnerText = runnerBuf.toString("utf8");

    // 2. the pinned stock pack manifest
    const manifestBuf = readInput(manifestPath, "bedROP pack manifest", BEDROP_HINT);

    if (sha256(manifestBuf) !== MANIFEST_SHA256) {
        throw new Error("manifest sha256 mismatch (bedrop checkout drifted?): " + manifestPath);
    }

    if (manifestBuf.length !== MANIFEST_SIZE) {
        throw new Error("manifest size mismatch: " + manifestBuf.length + " != " + MANIFEST_SIZE);
    }

    // 3. part 1 (the overlay build; overlay.mjs's guards run here)
    const part1Buf = readInput(part1Path, "part 1", "run node tools/overlay.mjs first");
    const part1Text = part1Buf.toString("utf8");
    const part1Bytes = guardChainPart1(part1Text);
    const part1Sha = sha256(part1Buf);

    // 4. part 2 — built fresh for the snapshot field; a stale staged tree
    //    only warns (the SD side can drift, the plan says so)
    const part2 = await buildPayload({entry: path.join(ROOT, "src", "kaihen.js")});
    const part2Sha = sha256(Buffer.from(part2.payload, "utf8"));
    const stagedPayload = path.join(ROOT, ".build", "sd-root", "kaihen", "payload.js");

    if (fs.existsSync(stagedPayload)) {
        const stagedText = fs.readFileSync(stagedPayload, "utf8");

        if (stagedText !== part2.payload) {
            console.warn("note: .build/sd-root/kaihen/payload.js differs from the current " +
                "part-2 build - re-run tools/stage-sd.mjs before deploying");
        }
    }

    // 5. upgraded main.js (runner + save-first gate)
    const upgraded = buildUpgradedMain(runnerText, {
        part1Bytes,
        marker: CHAIN_MARKER
    });
    const upgradedBuf = Buffer.from(upgraded.text, "utf8");
    const upgradedSha = sha256(upgradedBuf);

    // 6. production manifest (stock + subpacks array)
    const prodManifest = buildProductionManifest(manifestBuf.toString("utf8"));
    const manifestOutBuf = Buffer.from(prodManifest.text, "utf8");
    const manifestOutSha = sha256(manifestOutBuf);

    // 7. the content-addressed marker (every field computed from disk)
    const fields = {
        format: PERSIST_FORMAT,
        payloadVersion: PAYLOAD_VERSION,
        part1: {
            file: "core.js",
            bytes: part1Bytes,
            sha256: part1Sha,
            marker: CHAIN_MARKER
        },
        runner: {
            file: "main.js",
            bytes: upgradedBuf.length,
            sha256: upgradedSha,
            stock: {bytes: RUNNER_SIZE, sha256: RUNNER_SHA256}
        },
        manifest: {
            bytes: manifestOutBuf.length,
            sha256: manifestOutSha,
            packUuid: PACK_UUID,
            subpacks: [
                {folderName: "net", name: NET_SUBPACK_NAME, memoryTier: 0},
                {folderName: "kaihen", name: KAIHEN_SUBPACK_NAME, memoryTier: 1}
            ]
        },
        part2AtDeploy: {
            file: "/kaihen/payload.js",
            bytes: part2.bytes,
            sha256: part2Sha,
            note: "fresh part-2 build at persist-build time; the SD card side can drift - re-run tools/stage-sd.mjs if it differs"
        },
        files: {
            [SAVE_MAIN]: {bytes: upgradedBuf.length, sha256: upgradedSha},
            [SAVE_CORE]: {bytes: part1Bytes, sha256: part1Sha},
            [SAVE_MANIFEST]: {bytes: manifestOutBuf.length, sha256: manifestOutSha}
        }
    };
    const persistText = buildPersistMarker(fields);

    // 8. the deploy script
    const deploy = buildDeployScript({
        mainSize: upgradedBuf.length,
        coreSize: part1Bytes,
        persistSize: Buffer.byteLength(persistText, "utf8"),
        manifestSize: manifestOutBuf.length,
        mainMarker: MAIN_MARKER,
        coreMarker: CHAIN_MARKER,
        mkdirs: mkdirLevels([BASE + "subpacks/kaihen/hbui/", BASE + "subpacks/net/"]),
        persistExpected: {
            payloadVersion: PAYLOAD_VERSION,
            part1Bytes,
            part1Sha256: part1Sha,
            runnerBytes: upgradedBuf.length,
            runnerSha256: upgradedSha,
            manifestBytes: manifestOutBuf.length,
            manifestSha256: manifestOutSha,
            part2Bytes: part2.bytes,
            part2Sha256: part2Sha
        }
    });

    // 9. the sender file list (candidates live in files/, relative to here)
    const filesJson = {
        script: "persist_deploy.js",
        marker: "files/persist.json",
        files: [
            {save: SAVE_MAIN, local: "files/upgraded_main.js"},
            {save: SAVE_CORE, local: "files/core.js"},
            {save: SAVE_PERSIST, local: "files/persist.json"},
            {save: SAVE_MANIFEST, local: "files/production_manifest.json"}
        ]
    };

    // 10. write the set (part 1 copied verbatim, byte-for-byte)
    const filesDir = path.join(outDir, "files");

    fs.mkdirSync(filesDir, {recursive: true});
    fs.writeFileSync(path.join(filesDir, "upgraded_main.js"), upgradedBuf);
    fs.writeFileSync(path.join(filesDir, "core.js"), part1Buf);
    fs.writeFileSync(path.join(filesDir, "persist.json"), persistText, "ascii");
    fs.writeFileSync(path.join(filesDir, "production_manifest.json"), manifestOutBuf);
    fs.writeFileSync(path.join(outDir, "persist_deploy.js"), deploy.text + "\n", "ascii");
    fs.writeFileSync(path.join(outDir, "files.json"), JSON.stringify(filesJson, null, 2) + "\n");

    // the standalone sender ships verbatim: the artifact copy must equal the
    // repo source byte-for-byte
    const senderSrc = path.join(ROOT, "tools", "persist-send.mjs");
    const senderOut = path.join(outDir, "persist-send.mjs");

    fs.copyFileSync(senderSrc, senderOut);

    // stale flat-layout leftovers from pre-restructure builds would shadow
    // the new tree; drop them so the folder never holds two shapes at once
    for (const stale of ["upgraded_main.js", "core.js", "persist.json", "production_manifest.json"]) {
        const stalePath = path.join(outDir, stale);

        if (fs.existsSync(stalePath)) {
            fs.unlinkSync(stalePath);
        }
    }

    // 11. read-back gate: every written file re-hash-matches what it must carry
    const readBack = (dir, name) => fs.readFileSync(path.join(dir, name));
    const outUpgraded = readBack(filesDir, "upgraded_main.js");
    const outCore = readBack(filesDir, "core.js");
    const outManifest = readBack(filesDir, "production_manifest.json");
    const outPersist = readBack(filesDir, "persist.json");
    const outSender = readBack(outDir, "persist-send.mjs");

    if (sha256(outUpgraded) !== fields.runner.sha256) {
        throw new Error("read-back: upgraded_main.js hash mismatch");
    }

    if (sha256(outCore) !== part1Sha || Buffer.compare(outCore, part1Buf) !== 0) {
        throw new Error("read-back: core.js is not byte-identical to part 1");
    }

    if (sha256(outManifest) !== fields.manifest.sha256) {
        throw new Error("read-back: production_manifest.json hash mismatch");
    }

    const markerBack = JSON.parse(outPersist.toString("utf8"));

    if (markerBack.part1.sha256 !== sha256(outCore) ||
        markerBack.runner.sha256 !== sha256(outUpgraded) ||
        markerBack.manifest.sha256 !== sha256(outManifest)) {
        throw new Error("read-back: persist.json fields do not re-hash-match the written files");
    }

    if (markerBack.part2AtDeploy.sha256 !== part2Sha) {
        throw new Error("read-back: persist.json part2AtDeploy does not match the part-2 build");
    }

    if (!fs.readFileSync(senderSrc).equals(outSender)) {
        throw new Error("read-back: persist-send.mjs copy is not byte-identical");
    }

    // 12. summary
    const line = (label, buf) => {
        console.log(label.padEnd(28) + String(buf.length).padStart(9) + " B  sha256 " +
            sha256(buf).slice(0, 16) + "...");
    };

    console.log("bedROP runner (pinned input)");
    line("  stock main.js:", runnerBuf);
    console.log("part 1 (dist/core-chain.js)");
    line("  core.js:", part1Buf);
    console.log("  marker:      " + CHAIN_MARKER + " present");
    console.log("part 2 (fresh build, snapshot field)");
    line("  payload.js:", Buffer.from(part2.payload, "utf8"));
    console.log("outputs (" + path.relative(ROOT, outDir) + "/)");
    line("  persist-send.mjs:", outSender);
    line("  files.json:", Buffer.from(JSON.stringify(filesJson, null, 2) + "\n"));
    line("  persist_deploy.js:", Buffer.from(deploy.text + "\n", "utf8"));
    console.log("  files/");
    line("    upgraded_main.js:", outUpgraded);
    line("    core.js:", outCore);
    line("    persist.json:", outPersist);
    line("    production_manifest.json:", outManifest);
    console.log("verification: pins match, prefix+suffix byte-identical, CRLF preserved, " +
        "manifest header intact, marker re-hash-matched, cleanup structure asserted, all parse");

    return {
        outDir,
        upgradedSha,
        part1Sha,
        part2Sha,
        manifestSha: manifestOutSha,
        persistSha: sha256(outPersist)
    };
}

const OPTION_KEYS = {
    "--out": "outDir",
    "--bedrop": "bedropDir",
    "--runner": "runnerPath",
    "--manifest": "manifestPath",
    "--part1": "part1Path"
};

function readOptions(args) {
    const options = {};

    for (let index = 0; index < args.length; index++) {
        const arg = args[index];

        if (OPTION_KEYS[arg]) {
            const value = args[++index];

            if (!value) {
                throw new Error("Missing value for " + arg);
            }

            options[OPTION_KEYS[arg]] = path.resolve(value);
            continue;
        }

        throw new Error("Unknown option: " + arg);
    }

    return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        await buildPersistSet(readOptions(process.argv.slice(2)));
    } catch (error) {
        console.error("Persist build failed: " + error.message);
        process.exitCode = 1;
    }
}