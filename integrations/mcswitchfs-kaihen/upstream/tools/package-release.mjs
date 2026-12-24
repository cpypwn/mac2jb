/*
 * package-release.mjs — assemble the self-contained release artifact.
 *
 * Usage: node tools/package-release.mjs [--release DIR] [--version V]
 *                                       [--out DIR] [--no-zip]
 *
 * The artifact root is what end users download — no repo, no build:
 *
 *   MCSwitchFS-kaiHEN-v<version>/
 *     README.md                  artifact-only instructions (written here)
 *     LICENSE                    GPL-2.0 (this repository)
 *     LICENSE-CivSwitchFS        the carried-over MIT notice
 *     THIRD_PARTY_NOTICES.md     credits + component notices
 *     sdcard/                    the staged SD tree, copy-to-card verbatim
 *     licenses/                  the kaiHEN release's component licenses
 *     persist/                   the persist set (sender + files/ + marker)
 *
 * Inputs, all produced by ./build.sh in order:
 *   .build/sd-root/    node tools/stage-sd.mjs
 *   dist/persist/      node tools/persist-build.mjs
 *   the pinned kaiHEN release (kaihen-release.json), unpacked next to the
 *   repository — tools/fetch-release.mjs fetches and verifies it — for its
 *   licenses/ tree; --release to point elsewhere
 *
 * The persist set is re-verified here (sizes + sha256 against its marker)
 * so a drifted build fails the release instead of shipping. The zip is
 * written in pure Node (zlib deflate + zlib.crc32) with fixed entry
 * timestamps: the same inputs produce the same zip bytes.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {fileURLToPath} from "node:url";
import {resolveReleaseDir} from "./kaihen-release.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The bridge reads at most this many bytes of part 2 (kaihen-bridge.mjs);
// the staged tree must respect the same bound.
const PART2_MAX = 512 * 1024;

// Fixed zip entry timestamp (2020-01-01 00:00:00) so identical inputs
// produce identical zip bytes.
const DOS_TIME = 0;
const DOS_DATE = ((2020 - 1980) << 9) | (1 << 5) | 1;

const ROOT_DOCS = ["LICENSE", "LICENSE-CivSwitchFS", "THIRD_PARTY_NOTICES.md"];

function sha256(buf) {
    return crypto.createHash("sha256").update(buf).digest("hex");
}

function parseArgs(argv) {
    const options = {release: "", version: "", out: "", zip: true};
    const args = argv.slice(2);

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];

        if (arg === "--release") {
            options.release = args[++i] || "";
            continue;
        }

        if (arg === "--version") {
            options.version = args[++i] || "";
            continue;
        }

        if (arg === "--out") {
            options.out = args[++i] || "";
            continue;
        }

        if (arg === "--no-zip") {
            options.zip = false;
            continue;
        }

        throw new Error("unknown option: " + arg);
    }

    return options;
}

/**
 * Resolve the release through the shared pin (kaihen-release.json) and
 * require the licenses/ tree the artifact redistributes.
 */
function resolveRelease(explicit) {
    const {pin, dir} = resolveReleaseDir(explicit);

    if (!fs.existsSync(path.join(dir, "licenses"))) {
        throw new Error("release has no licenses/ tree: " + dir);
    }

    return {pin, dir};
}

function walkFiles(dir) {
    const out = [];

    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
            out.push(...walkFiles(fullPath));
        } else if (entry.isFile()) {
            out.push(fullPath);
        }
    }

    return out;
}

function totalBytes(dir) {
    let total = 0;

    for (const file of walkFiles(dir)) {
        total += fs.statSync(file).size;
    }

    return total;
}

/**
 * Re-verify the persist set before it ships: every listed file exists and,
 * when the marker pins it, matches its size + sha256 exactly.
 */
function verifyPersistSet(persistDir) {
    const filesJsonPath = path.join(persistDir, "files.json");

    if (!fs.existsSync(filesJsonPath)) {
        throw new Error("dist/persist/files.json missing - run npm run persist:build first");
    }

    const spec = JSON.parse(fs.readFileSync(filesJsonPath, "utf8"));
    const markerPath = path.join(persistDir, spec.marker || "files/persist.json");

    if (!fs.existsSync(markerPath)) {
        throw new Error("persist marker missing: " + markerPath);
    }

    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));

    if (!fs.existsSync(path.join(persistDir, spec.script))) {
        throw new Error("deploy script missing: " + spec.script);
    }

    let checked = 0;

    for (const entry of spec.files) {
        const localPath = path.join(persistDir, entry.local);

        if (!fs.existsSync(localPath)) {
            throw new Error("persist file missing: " + entry.local);
        }

        const buf = fs.readFileSync(localPath);
        const pin = marker.files ? marker.files[entry.save] : null;

        if (pin) {
            if (buf.length !== pin.bytes || sha256(buf) !== pin.sha256) {
                throw new Error("persist file drifted from its marker: " +
                    entry.local + " - run npm run persist:build");
            }

            checked++;
        }
    }

    console.log("  persist set: " + spec.files.length + " files, " +
        checked + " marker-verified");
}

function verifySdTree(sdRoot) {
    const required = [
        "hbmenu.nro",
        "kaihen/payload.js",
        "switch/ounceshell/ounceshell.nro"
    ];

    for (const rel of required) {
        if (!fs.existsSync(path.join(sdRoot, rel))) {
            throw new Error("SD tree missing " + rel + " - run node tools/stage-sd.mjs first");
        }
    }

    const payload = fs.readFileSync(path.join(sdRoot, "kaihen/payload.js"));

    if (payload.length >= PART2_MAX) {
        throw new Error("part 2 is " + payload.length + " B, over the " +
            PART2_MAX + " B bridge bound");
    }

    console.log("  sd tree: " + walkFiles(sdRoot).length + " files, " + "part 2 " + payload.length + " B");
}

/** The artifact README: end-user instructions, nothing repo- or build-side. */
function readmeText(version, sdMb, pin) {
    const lines = [
        "# MCSwitchFS-kaiHEN v" + version,
        "",
        "**USE AT YOUR OWN RISK.** This tool exploits your console to gain",
        "filesystem privileges, and kaiHEN then runs with full access to the",
        "system, including the system NAND. A failed run can write at unknown",
        "heap addresses, and a bad write can **brick your Switch permanently**.",
        "No run is guaranteed to succeed, and no hardware outcome is guaranteed.",
        "If the screen shows STATE IS UNSAFE or STATE IS UNKNOWN, hold the",
        "power button for 15 seconds to hard reboot before doing anything else.",
        "",
        "Full kaiHEN boot from Minecraft on the Nintendo Switch 2, semi-untethered:",
        "one network install, then every launch runs from the game save with no",
        "computer needed.",
        "",
        "Source code (GPL-2.0): https://github.com/CanadaBry/MCSwitchFS-kaiHEN",
        "",
        "Tested on: Switch 2 firmware 23.0.1, Minecraft 1.26.62, kaiHEN 20261201.",
        "",
        "Built against the pinned kaiHEN release " + pin.release + " (" +
        pin.zipName + ", " + pin.zipBytes + " B, sha256 " + pin.zipSha256 + ").",
        "",
        "## What is in this download",
        "",
        "- `README.md` — this file",
        "- `sdcard/` — the SD card tree; copy its CONTENTS to a microSD card root",
        "- `persist/` — the one-time persistence install, run from your computer",
        "- `licenses/` — the kaiHEN component licenses (required for redistribution)",
        "- `LICENSE` — this project's GPL-2.0 license",
        "- `LICENSE-CivSwitchFS` — the carried-over MIT notice",
        "- `THIRD_PARTY_NOTICES.md` — detailed credits and notices",
        "",
        "## You need",
        "",
        "- a Nintendo Switch 2 on firmware 23.0.1 with Minecraft installed",
        "- a microSD card (the `sdcard/` tree is about " + sdMb + " MB)",
        "- the bedROP Remote JS Loader installed in Minecraft:",
        "  https://github.com/falsidge/bedROP (only needed for the one-time install)",
        "- a computer with Node.js 20 or later, on the same network as the console",
        "",
        "## 1. Prepare the SD card",
        "",
        "Copy the CONTENTS of `sdcard/` — `hbmenu.nro`, `kaihen/` and `switch/` —",
        "to the root of the microSD card, then put the card in the console.",
        "",
        "## 2. Install persistence (one time, computer needed)",
        "",
        "1. Start Minecraft and launch the bedROP Remote JS Loader. Wait until it",
        "   prints its \"Awaiting payload\" line.",
        "2. On the computer, open a terminal in this folder and run (replace the",
        "   address with the console's IP):",
        "",
        "       node persist/persist-send.mjs 192.168.1.23 --dry-run",
        "       node persist/persist-send.mjs 192.168.1.23",
        "",
        "   The `--dry-run` pass validates everything without writing; the second",
        "   pass deploys. Wait for \"=== committed\".",
        "3. Fully close Minecraft and reopen it. The resource-pack slider now",
        "   defaults to **kaiHEN (MCSwitchFS)**.",
        "",
        "## 3. Boot kaiHEN (no computer, ever again)",
        "",
        "Launch Minecraft with the kaiHEN (MCSwitchFS) subpack selected. After the",
        "promotion log you should see:",
        "",
        "    === HEN IS RUNNING ===",
        "",
        "- Close Minecraft normally (do not power off the console).",
        "- Hold R while opening a game: the first R-held launch only records the",
        "  signing policy and the game starts as usual; the second one opens hbmenu.",
        "- kaiHEN keeps running until the console restarts.",
        "",
        "The promotion is a race and each launch is a fresh attempt: if it fails,",
        "fully close Minecraft and relaunch. If the screen shows STATE IS UNSAFE",
        "or STATE IS UNKNOWN, hard reboot by holding the power button for 15",
        "seconds before doing anything else.",
        "",
        "## Rollback",
        "",
        "Move the resource-pack slider to Remote JS Loader (bedROP) and fully",
        "restart Minecraft: the save goes back to the plain network listener, and",
        "the kaiHEN subpack stays installed for next time.",
        "",
        "## Troubleshooting",
        "",
        "- No HEN after a launch: fully close Minecraft and relaunch (each boot",
        "  starts the race on a fresh heap). Repeated failures: toggling airplane",
        "  mode or waiting in the menu changes the heap layout.",
        "- \"Remote JS Loader starting...\" instead of the chain: the save's core.js",
        "  is missing or invalid — rerun step 2.",
        "- The deploy reports an error: nothing was committed unless you saw",
        "  \"=== committed\"; the save is unchanged and you can retry."
    ];

    return lines.join("\n") + "\n";
}

/**
 * Minimal zip writer: local headers + deflate bodies + central directory +
 * EOCD, all little-endian, no zip64 (the artifact is far below any bound).
 * Entry order and timestamps are fixed, so the bytes are deterministic.
 */
function writeZip(entries, zipPath) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, "utf8");
        const crc = zlib.crc32(entry.data);
        let method = 8;
        let body = zlib.deflateRawSync(entry.data, {level: 9});

        if (body.length >= entry.data.length) {
            method = 0;
            body = entry.data;
        }

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6);
        local.writeUInt16LE(method, 8);
        local.writeUInt16LE(DOS_TIME, 10);
        local.writeUInt16LE(DOS_DATE, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(body.length, 18);
        local.writeUInt32LE(entry.data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        localParts.push(local, nameBuf, body);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(0, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0x0800, 8);
        central.writeUInt16LE(method, 10);
        central.writeUInt16LE(DOS_TIME, 12);
        central.writeUInt16LE(DOS_DATE, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(body.length, 20);
        central.writeUInt32LE(entry.data.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0o644 << 16, 38);
        central.writeUInt32LE(offset, 42);
        centralParts.push(central, nameBuf);

        offset += local.length + nameBuf.length + body.length;
    }

    let cdSize = 0;

    for (const part of centralParts) {
        cdSize += part.length;
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    fs.writeFileSync(zipPath, Buffer.concat([...localParts, ...centralParts, eocd]));
}

async function main() {
    const options = parseArgs(process.argv);
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    const version = options.version !== "" ? options.version : pkg.version;

    if (!/^[A-Za-z0-9._-]+$/.test(version)) {
        throw new Error("invalid version: " + version);
    }

    const {pin: releasePin, dir: release} = resolveRelease(options.release);
    const sdRoot = path.join(ROOT, ".build/sd-root");
    const persistDir = path.join(ROOT, "dist/persist");

    console.log("release: " + path.relative(ROOT, release));

    if (!fs.existsSync(sdRoot)) {
        throw new Error(".build/sd-root missing - run ./build.sh first");
    }

    if (!fs.existsSync(persistDir)) {
        throw new Error("dist/persist missing - run npm run persist:build first");
    }

    verifyPersistSet(persistDir);
    verifySdTree(sdRoot);

    const name = "MCSwitchFS-kaiHEN-v" + version;
    const outBase = options.out !== "" ?
        path.resolve(options.out) :
        path.join(ROOT, "dist/release");
    const artifact = path.join(outBase, name);

    fs.rmSync(artifact, {recursive: true, force: true});
    fs.mkdirSync(artifact, {recursive: true});

    fs.cpSync(sdRoot, path.join(artifact, "sdcard"), {recursive: true});
    fs.cpSync(path.join(release, "licenses"), path.join(artifact, "licenses"),
              {recursive: true});
    fs.cpSync(persistDir, path.join(artifact, "persist"), {recursive: true});

    for (const doc of ROOT_DOCS) {
        fs.copyFileSync(path.join(ROOT, doc), path.join(artifact, doc));
    }

    const sdBytes = totalBytes(path.join(artifact, "sdcard"));
    const sdMb = Math.round(sdBytes / (1024 * 1024));

    fs.writeFileSync(path.join(artifact, "README.md"), readmeText(version, sdMb, releasePin));

    const allFiles = walkFiles(artifact);
    const artifactBytes = totalBytes(artifact);

    console.log("artifact: " + path.relative(ROOT, artifact));
    console.log("  " + allFiles.length + " files, " + artifactBytes + " B" + " (sdcard/ " + sdBytes + " B)");

    if (!options.zip) {
        console.log("zip: skipped (--no-zip)");
        return;
    }

    const prefix = name + "/";
    const entries = allFiles.map(file => ({
        name: prefix + path.relative(artifact, file).split(path.sep).join("/"),
        data: fs.readFileSync(file)
    }));

    entries.sort((a, b) => (a.name < b.name ? -1 : 1));

    const zipPath = path.join(outBase, name + ".zip");
    writeZip(entries, zipPath);

    const zipBuf = fs.readFileSync(zipPath);

    console.log("zip: " + path.relative(ROOT, zipPath));
    console.log("  " + zipBuf.length + " B  sha256 " + sha256(zipBuf));
}

main().catch(error => {
    console.error("[-] " + error.message);
    process.exitCode = 1;
});