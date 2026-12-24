/*
 * overlay.mjs — build the chain-capable part 1: the MCSwitchFS core build
 * with the kaiHEN bridge injected at the run() anchor.
 *
 * Usage: node tools/overlay.mjs [--out dist/core-chain.js]
 *
 * The MCSwitchFS source stays untouched (repo decision: build-time overlay).
 * The bridge (src/kaihen-bridge.mjs) is bundled standalone — esbuild IIFE,
 * globalName __KAIHEN_BRIDGE__ — and injected after the payload wrapper's
 *
 *     await __CIVSWITCHFS_PAYLOAD__.run();
 *
 * line: inside the wrapper's try block, so the injected code runs after
 * run() returns (promotion verdict printed, fsMemory/fspSrv retained, the
 * core API global still set) and before the finally restores it. The
 * bridge's direct eval of part 2 keeps the bedROP loader's scope chain
 * reachable for the bundle's ambient names.
 *
 * Build guards (bedrop-fs pattern): the anchor must appear exactly once,
 * the chain marker must survive into the output, the result must parse
 * (vm.Script), and the size must stay under the 500 KB loader cap.
 *
 * The marker (globalThis.__KAIHEN_CHAIN_MARKER__ = "__KAIHEN_CHAIN_PART1__")
 * is a string literal the minifier cannot alter: the Phase 2 save-first
 * gate text-checks it — plus the exact output size — to pin the save image
 * to a chain-capable build.
 *
 * Sending: the artifact is a prebuilt payload, so tools/send.mjs takes it
 * with --prebuilt dist/core-chain.js — read, size-guarded against the
 * 500 KB loader cap, sent as-is (no esbuild re-wrap).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import vm from "node:vm";
import esbuild from "esbuild";
import {buildPayload, MAX_PAYLOAD_BYTES, ROOT} from "./bundle.mjs";

const BRIDGE_ENTRY = path.join(ROOT, "src/kaihen-bridge.mjs");
const DEFAULT_OUT = path.join(ROOT, "dist/core-chain.js");

// A string literal the minifier cannot alter: the Phase 2 save-first gate
// text-checks it to pin the save image to a chain-capable build.
export const CHAIN_MARKER = "__KAIHEN_CHAIN_PART1__";

/**
 * Inject a prebuilt bridge bundle into built core payload text. Pure
 * function — the caller supplies both texts. Throws on anchor ambiguity or
 * a missing marker; returns the final payload text.
 */
export function injectBridge(payloadText, bridgeSource) {
    const matches = [...payloadText.matchAll(/await __CIVSWITCHFS_PAYLOAD__\.run\(\);?/g)];

    if (matches.length !== 1) {
        throw new Error("run() anchor found " + matches.length +
            " times — expected exactly 1 (upstream wrapper shape changed?)");
    }

    const markerLine = "globalThis.__KAIHEN_CHAIN_MARKER__ = " +
        JSON.stringify(CHAIN_MARKER) + ";";
    const injection = "\n" + markerLine + "\n" + bridgeSource +
        "\nawait __KAIHEN_BRIDGE__.runKaihenBridge();";
    const at = matches[0].index + matches[0][0].length;
    const text = payloadText.slice(0, at) + injection + payloadText.slice(at);

    if (!text.includes(CHAIN_MARKER)) {
        throw new Error("chain marker did not survive injection");
    }

    return text;
}

/** Parse + size guards on the final artifact; returns the byte size. */
export function guardChainPart1(text) {
    if (!text.includes(CHAIN_MARKER)) {
        throw new Error("chain marker " + CHAIN_MARKER + " missing from the output");
    }

    // The payload is one classic-script expression (an async IIFE); a
    // vm.Script parse catches any syntax damage the injection could do.
    new vm.Script(text);

    const bytes = Buffer.byteLength(text, "utf8");

    if (bytes > MAX_PAYLOAD_BYTES) {
        throw new Error("chain part 1 is " + bytes + " bytes — over the " +
            MAX_PAYLOAD_BYTES + " byte loader cap");
    }

    return bytes;
}

async function bundleBridge() {
    const result = await esbuild.build({
        entryPoints: [BRIDGE_ENTRY],
        bundle: true,
        platform: "browser",
        format: "iife",
        globalName: "__KAIHEN_BRIDGE__",
        target: ["es2020"],
        minify: true,
        write: false,
        logLevel: "silent"
    });

    return result.outputFiles[0].text;
}

/** Build the chain-capable part 1 end to end: core build + bridge overlay. */
export async function buildChainPart1() {
    const built = await buildPayload();
    const bridgeSource = await bundleBridge();
    const text = injectBridge(built.payload, bridgeSource);
    const bytes = guardChainPart1(text);

    return {
        text,
        bytes,
        coreBytes: built.bytes,
        bridgeBytes: Buffer.byteLength(bridgeSource, "utf8"),
        sha256: crypto.createHash("sha256").update(text, "utf8").digest("hex")
    };
}

async function main() {
    const outIndex = process.argv.indexOf("--out");
    const outFile = outIndex >= 0 && process.argv[outIndex + 1]
        ? path.resolve(process.argv[outIndex + 1])
        : DEFAULT_OUT;
    const result = await buildChainPart1();

    fs.mkdirSync(path.dirname(outFile), {recursive: true});
    fs.writeFileSync(outFile, result.text, "utf8");

    console.log("built " + path.relative(ROOT, outFile) + " (" + result.bytes + " bytes)");
    console.log("sha256 " + result.sha256);
    console.log("  core build: " + result.coreBytes + " bytes");
    console.log("  bridge:     " + result.bridgeBytes + " bytes (injected)");
    console.log("  marker:     " + CHAIN_MARKER + " present");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}