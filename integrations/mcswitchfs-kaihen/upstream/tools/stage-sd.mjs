/*
 * stage-sd.mjs — assemble and verify the SD card tree for a kaiHEN run.
 *
 * Usage: node tools/stage-sd.mjs [--dir RELEASE] [--out .build/sd-root]
 *
 * The kaiHEN release (HEN binaries, libraries, system.json, descriptor)
 * is pinned by kaihen-release.json and comes from the unpacked release
 * tree next to this repository — tools/fetch-release.mjs fetches and
 * verifies it by sha256. The binaries ship as built by kaiHEN, we never
 * rebuild them. Every file
 * the release descriptor declares for our payload version is checked
 * against the tree (presence + exact size), then the whole sdcard/ tree
 * is copied to the output directory with our part 2 — the kaiHEN bundle
 * built from src/kaihen.js — replacing the release's stock
 * /kaihen/payload.js, the file the bridge direct-evals after the
 * promotion.
 *
 * The output directory is card-copyable: everything under it maps 1:1 to
 * the SD card root (/kaihen/..., /hbmenu.nro, /switch/...).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {buildPayload, ROOT} from "./bundle.mjs";
import {resolveReleaseDir} from "./kaihen-release.mjs";
import {PAYLOAD_VERSION} from "../src/version.mjs";

// The bridge reads at most this many bytes of part 2 (kaihen-bridge.mjs).
const PART2_MAX = 512 * 1024;

const DEFAULT_OUT = path.join(ROOT, ".build/sd-root");

let failures = 0;

function ok(label, msg) {
    console.log("  OK    " + label + (msg ? "  — " + msg : ""));
}

function bad(label, msg) {
    failures++;
    console.log("  FAIL  " + label + (msg ? "  — " + msg : ""));
}

function sha256(data) {
    return crypto.createHash("sha256").update(data).digest("hex");
}

function walkFiles(directory) {
    const files = [];

    for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
        const fullPath = path.join(directory, entry.name);

        if (entry.isDirectory()) {
            files.push(...walkFiles(fullPath));
        } else if (entry.isFile()) {
            files.push(fullPath);
        }
    }

    return files;
}

async function main() {
    const args = process.argv.slice(2);
    const dirIndex = args.indexOf("--dir");
    const outIndex = args.indexOf("--out");
    const {dir: release} = resolveReleaseDir(dirIndex >= 0 ? args[dirIndex + 1] : "");
    const outFile = outIndex >= 0 && args[outIndex + 1]
        ? path.resolve(args[outIndex + 1])
        : DEFAULT_OUT;
    const sdcard = path.join(release, "sdcard");

    console.log("release: " + path.relative(ROOT, release));

    if (!fs.existsSync(sdcard)) {
        throw new Error("release has no sdcard/ tree: " + sdcard);
    }

    // Descriptor: the release declares which payload versions it supports
    // and the exact size of every file they manage (src/version.mjs).
    const descriptorPath = path.join(sdcard, "kaihen/kaihen-civswitch.json");

    if (!fs.existsSync(descriptorPath)) {
        throw new Error("release descriptor missing: " + descriptorPath);
    }

    const descriptor = JSON.parse(fs.readFileSync(descriptorPath, "utf8"));
    const versionKey = "v" + PAYLOAD_VERSION;
    const support = descriptor.support?.[versionKey];

    ok("descriptor", "latest_version " + descriptor.latest_version +
        ", skip_version_check " + descriptor.skip_version_check);

    if (!support) {
        bad(versionKey + " support table",
            "the release does not declare support for our payload version");
        throw new Error("descriptor has no " + versionKey + " support table");
    }

    console.log("\n[release files vs " + versionKey + " support table]");

    for (const [cardPath, size] of Object.entries(support)) {
        const file = path.join(sdcard, cardPath.slice(1));

        if (!fs.existsSync(file)) {
            bad(cardPath, "missing from the release tree");
            continue;
        }

        const actual = fs.statSync(file).size;

        if (actual !== size) {
            bad(cardPath, "size " + actual + " != declared " + size);
        } else {
            ok(cardPath, String(actual) + " bytes");
        }
    }

    // Part 2: the kaiHEN bundle the bridge loads and evals. buildPayload
    // already enforces the 500 KB loader cap; the bridge's 512 KB read
    // bound is the contract that matters here.
    console.log("\n[part 2 build]");
    const built = await buildPayload({entry: path.join(ROOT, "src/kaihen.js")});

    if (built.bytes > PART2_MAX) {
        bad("kaihen.js payload", built.bytes + " bytes > " + PART2_MAX);
        throw new Error("part 2 exceeds the bridge read bound");
    }

    ok("kaihen.js payload", built.bytes + " bytes (<= " + PART2_MAX + ")");
    ok("sha256", sha256(built.payload).slice(0, 16) + "...");

    if (failures) {
        throw new Error(failures + " release file failure(s) — not staging");
    }

    // Assemble: copy the whole sdcard/ tree, then replace the stock
    // payload.js with ours.
    console.log("\n[assemble " + path.relative(ROOT, outFile) + "]");
    const stockPayload = path.join(sdcard, "kaihen/payload.js");
    const stockSize = fs.existsSync(stockPayload)
        ? fs.statSync(stockPayload).size
        : -1;

    fs.rmSync(outFile, {recursive: true, force: true});
    fs.cpSync(sdcard, outFile, {recursive: true});
    fs.writeFileSync(path.join(outFile, "kaihen/payload.js"), built.payload, "utf8");

    if (stockSize >= 0) {
        ok("payload.js replaced", "stock " + stockSize + " bytes -> ours " +
            built.bytes + " bytes");
    } else {
        ok("payload.js written", built.bytes + " bytes (release had none)");
    }

    let total = 0;

    for (const file of walkFiles(outFile).sort()) {
        const size = fs.statSync(file).size;
        total += size;
        console.log("  " + String(size).padStart(9) + "  " +
            path.relative(outFile, file));
    }

    ok("tree total", total + " bytes in " + walkFiles(outFile).length + " files");

    if (failures) {
        console.log("\nSTAGING FAILED: " + failures + " failure(s)");
        process.exitCode = 1;
        return;
    }

    console.log("\nSD tree ready: " + path.relative(ROOT, outFile) +
        "\ncopy its contents to the card root, then send dist/core-chain.js");
}

main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
});