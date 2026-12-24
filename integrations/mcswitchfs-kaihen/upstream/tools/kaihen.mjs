// Build and send the kaiHEN payload: stage the kaiHEN files that are missing
// from the SD card (bare chunk payloads into a game-memory sink), then send
// the kaiHEN start payload and stream its log.
//
// Usage:
//   node tools/kaihen.mjs CONSOLE-IP [--dir DIR] [--status-only]
//                         [--force] [--no-libs] [--no-system]
//                         [--no-hbmenu] [--no-programs]
//
// DIR is the unpacked kaiHEN release (default: kaiHEN-20261201 next to
// this repository). Both release shapes are auto-detected: the 20261201
// zip (bootstrap.bin at the root, the SD tree under sdcard/) and the older
// flat shape (ro/, hen/, game/, programs/ at the root). Our SD-shaped
// layout (kaihen/bin/...) also works. The main CivSwitchFS payload must
// have succeeded on this boot.

import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import {confirmBrickRisk} from "./confirm-brick-risk.mjs";
import {buildPayload, ROOT} from "./bundle.mjs";
import {resolveReleaseDir} from "./kaihen-release.mjs";

// The default ship is the pinned kaiHEN release resolved through
// tools/kaihen-release.mjs (the extract dir next to the repo); --dir
// overrides it.
const TIMEOUT_MS = 900_000;

const sdPath = {
    "bootstrap": "/kaihen/bin/bootstrap.bin",
    "ro": "/kaihen/bin/ro/main",
    "hen": "/kaihen/bin/hen/main",
    "game": "/kaihen/bin/game/main",
    "attach": "/kaihen/bin/attach/subsdk",
    "system": "/kaihen/system.json",
    "lib-ounce": "/kaihen/lib/libounce.so.1",
    "lib-stdcpp": "/kaihen/lib/libstdc++.so.6",
    "lib-ouncevk": "/kaihen/lib/libouncevk.so.1",
    "lib-ouncevk-gl": "/kaihen/lib/libouncevk-gl.so.1",
    "lib-vulkan": "/kaihen/lib/libvulkan.so.1",
    "lib-egl": "/kaihen/lib/libEGL.so.1",
    "lib-glesv2": "/kaihen/lib/libGLESv2.so.2",
    "lib-gl": "/kaihen/lib/libGL.so.1",
    "hbmenu": "/hbmenu.nro",
    "programs": "/switch/ounceshell/ounceshell.nro"
};

function usage(code) {
    console.log(`Usage: node tools/kaihen.mjs CONSOLE-IP [options]
  --yes, -y        confirm the brick-risk warning without prompting
                   (every FS-acquisition method carries a small but real
                   brick risk; the prompt defaults to NO)
  --dir DIR        kaiHEN release folder (default: the pinned release next to
                   this repo - see kaihen-release.json)
  --status-only    report SD state and exit without staging or starting
  --force          restage files even when their size already matches
  --no-libs        skip kaihen/lib (needed by hbmenu and OunceShell, not
                   by the HEN itself; copy sdcard/ from the release zip if
                   the sink cannot hold them all)
  --no-system      skip kaihen/system.json (the library list and hashes)
  --no-hbmenu      skip hbmenu.nro
  --no-programs    skip programs/
  --no-stage       skip the SD status probe and staging entirely (files
                   must already be on the card)
  --probes         also run the TS/SR/SB diagnostics (off by default: their
                   doomed code-opens close the shared loader session copy —
                   fs closes a session when a request errors before its
                   handler, and every later dispatch, including the
                   bootstrap's op-16, fails with kernel 0xF601
                   SessionClosed; runs 140-141)
  --dx             also run the DX experiments (off by default: DX19 swaps
                   loaderCopy for a promoted-session copy that is only ever
                   cmd-810-probed, never cmd-0)
  --skip A,B       explicit skip list (overrides the defaults above)
Requires the CivSwitch Remote JS Loader with a successful CivSwitchFS run.`);
    process.exit(code);
}

function parse(args) {
    const options = {ship: "", force: false, statusOnly: false,
        libs: true, system: true, hbmenu: true, programs: true};
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        const value = () => {
            if (++i === args.length) {
                usage(1);
            }

            return args[i];
        };

        if (arg === "--help" || arg === "-h") {
            usage(0);
        } else if (arg === "--dir") {
            options.ship = path.resolve(value());
        } else if (arg === "--force") {
            options.force = true;
        } else if (arg === "--status-only") {
            options.statusOnly = true;
        } else if (arg === "--yes" || arg === "-y") {
            options.assumedYes = true;
        } else if (arg === "--skip") {
            options.skip = value().split(",")
                .map(name => name.trim()).filter(Boolean);
            options.skipExplicit = true;
        } else if (arg === "--probes") {
            options.runProbes = true;
        } else if (arg === "--dx") {
            options.runDx = true;
        } else if (arg === "--no-libs") {
            options.libs = false;
        } else if (arg === "--no-system") {
            options.system = false;
        } else if (arg === "--no-hbmenu") {
            options.hbmenu = false;
        } else if (arg === "--no-programs") {
            options.programs = false;
        } else if (arg === "--no-stage") {
            options.noStage = true;
        } else if (!options.console && /^\d+\.\d+\.\d+\.\d+$/.test(arg)) {
            options.console = arg;
        } else {
            usage(1);
        }
    }

    if (!options.console) {
        usage(1);
    }

    if (!options.skipExplicit) {
        // Default to the safe path: the TS/SR/SB diagnostics and the DX
        // experiments each break the loader copy the bootstrap needs (see
        // usage). Opt back in with --probes / --dx.
        options.skip = ["dx", "probes"];

        if (options.runProbes) {
            options.skip = options.skip.filter(name => name !== "probes");
        }

        if (options.runDx) {
            options.skip = options.skip.filter(name => name !== "dx");
        }
    }

    return options;
}

function send(host, port, code, label) {
    return new Promise(resolve => {
        const chunks = [];
        let settled = false;
        const finish = () => {
            if (settled) {
                return;
            }

            settled = true;
            resolve(Buffer.concat(chunks).toString());
        };
        const socket = net.createConnection({host, port}, () => {
            socket.write(code, () => socket.end());
        });
        socket.setTimeout(TIMEOUT_MS);
        socket.on("data", chunk => {
            chunks.push(chunk);
            process.stdout.write(chunk);
        });
        socket.on("end", finish);
        socket.on("timeout", () => {
            console.error(`\n[${label}] receive timeout`);
            socket.destroy();
            finish();
        });
        socket.on("error", error => {
            console.error(`\n[${label}] connection error: ${error.message}`);
            finish();
        });
    });
}

// Ship layouts, newest first. Every name lists the places it can sit
// inside an extracted release; the first one that exists wins.
// - 20261201 and 20261128.1: bootstrap.bin at the root, the SD tree under
//   sdcard/ (20261201 adds sdcard/kaihen/bin/attach/subsdk)
// - 20261117.1 and older: everything flat at the root
// - our old SD-shaped releases: already in the target layout
const LIBRARY_NAMES = {
    "lib-ounce": "libounce.so.1",
    "lib-stdcpp": "libstdc++.so.6",
    "lib-ouncevk": "libouncevk.so.1",
    "lib-ouncevk-gl": "libouncevk-gl.so.1",
    "lib-vulkan": "libvulkan.so.1",
    "lib-egl": "libEGL.so.1",
    "lib-glesv2": "libGLESv2.so.2",
    "lib-gl": "libGL.so.1"
};

const LIBRARY_FILES = Object.keys(LIBRARY_NAMES);

const shipFiles = {
    "bootstrap": ["bootstrap.bin", "kaihen/bin/bootstrap.bin"],
    "ro": ["sdcard/kaihen/bin/ro/main", "kaihen/bin/ro/main", "ro/main"],
    "hen": ["sdcard/kaihen/bin/hen/main", "kaihen/bin/hen/main", "hen/main"],
    "game": ["sdcard/kaihen/bin/game/main", "kaihen/bin/game/main",
        "game/main"],
    "attach": ["sdcard/kaihen/bin/attach/subsdk",
        "kaihen/bin/attach/subsdk", "attach/subsdk"],
    "system": ["sdcard/kaihen/system.json", "kaihen/system.json"],
    "hbmenu": ["sdcard/hbmenu.nro", "hbmenu.nro"],
    "programs": ["sdcard/switch/ounceshell/ounceshell.nro",
        "switch/ounceshell/ounceshell.nro", "programs/ounceshell.nro"],
    ...Object.fromEntries(Object.entries(LIBRARY_NAMES).map(([name, file]) =>
        [name, ["sdcard/kaihen/lib/" + file, "kaihen/lib/" + file]]))
};

const REQUIRED_FILES = ["bootstrap", "ro", "hen", "game", "attach"];

async function resolveShipFile(ship, name) {
    for (const relative of shipFiles[name]) {
        const source = path.join(ship, relative);
        const present = await fsp.access(source).then(() => true, () => false);

        if (present) {
            return source;
        }
    }
    return null;
}

async function manifestFor(options) {
    const names = ["bootstrap", "ro", "hen", "game",
        ...(options.system ? ["system"] : []),
        ...(options.libs ? LIBRARY_FILES : []),
        ...(options.hbmenu ? ["hbmenu"] : []),
        ...(options.programs ? ["programs"] : [])];
    const files = [];
    const skipped = [];
    for (const name of names) {
        const source = await resolveShipFile(options.ship, name);

        if (!source) {
            if (REQUIRED_FILES.includes(name)) {
                throw Error(`Missing ${name} (tried ${shipFiles[name]
                    .join(", ")} under ${options.ship})`);
            }

            skipped.push(name);
            continue;
        }

        const bytes = await fsp.readFile(source);
        files.push({name, path: sdPath[name],
            source, size: bytes.length,
            sha256: crypto.createHash("sha256").update(bytes).digest("hex")});
    }

    if (skipped.length) {
        console.error(`-- warning: not in this ship folder, skipping: ` +
            `${skipped.join(", ")} --`);
    }

    return files;
}

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sdStatusLine(name) {
    return new RegExp(`KH: SD file ${escapeRegExp(name)} ok`);
}

const SINK_RELEASE = `if (globalThis.__KH_SINK && globalThis.__KH_SINK.base && ` +
    `typeof free === "function") free(globalThis.__KH_SINK.base); ` +
    `globalThis.__KH_SINK = null;`;

function sinkPayload(files, total) {
    const manifest = {files: files.map((file, index) => ({
        name: file.name, path: file.path, size: file.size,
        sha256: file.sha256,
        offset: files.slice(0, index).reduce((sum, item) => sum + item.size, 0)
    })), total};
    return `(async()=>{
  globalThis.__KH_SINK_MANIFEST = ${JSON.stringify(manifest)};
  if (globalThis.__KH_SINK && globalThis.__KH_SINK.base) {
    await log("KH-SINK exists " + globalThis.__KH_SINK.wrote + "/" + ${total});
    return;
  }
  var base = malloc(${total} + 4096);
  if (!base) { await log("KH-SINK malloc failed for " + ${total}); return; }
  globalThis.__KH_SINK = {base: base, wrote: 0, total: ${total}, complete: false};
  await log("KH-SINK ready 0/" + ${total});
})()`;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64Encode(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
        const b0 = bytes[i], b1 = i + 1 < bytes.length ? bytes[i + 1] : 0,
            b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
        out += B64[b0 >> 2] + B64[(b0 & 3) << 4 | b1 >> 4];

        if (i + 1 < bytes.length) {
            out += B64[(b1 & 15) << 2 | b2 >> 6];
        } else {
            out += "=";
        }

        if (i + 2 < bytes.length) {
            out += B64[b2 & 63];
        } else {
            out += "=";
        }
    }
    return out;
}

function chunkPayload(base64) {
    return `(async()=>{
  var S = globalThis.__KH_SINK;
  if (!S || !S.base) { await log("KH-SINK missing; send the manifest first"); return; }
  var T = ${JSON.stringify(base64)};
  var lookup = ${JSON.stringify(B64)};
  var map = {};
  for (var i = 0; i < 64; i++) map[lookup.charAt(i)] = i;
  var at = S.base + BigInt(S.wrote), acc = 0, bits = 0, n = 0;
  for (var i = 0; i < T.length; i++) {
    var v = map[T.charAt(i)];
    if (v === undefined) continue;
    acc = (acc << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; write8(at + BigInt(n++), BigInt((acc >> bits) & 0xff)); }
  }
  S.wrote += n;
  if (S.wrote >= S.total) S.complete = true;
  await log("KH-SINK " + S.wrote + "/" + S.total);
})()`;
}

async function beginSink(host, port, files) {
    const total = files.reduce((sum, file) => sum + file.size, 0);
    await send(host, port, SINK_RELEASE, "sink-reset");
    const manifestFiles = files.map((file, index) => ({
        name: file.name, path: file.path, size: file.size,
        sha256: file.sha256,
        offset: files.slice(0, index)
            .reduce((sum, item) => sum + item.size, 0)
    }));
    const reply = await send(host, port, sinkPayload(manifestFiles, total),
                             "sink-manifest");

    if (/KH-SINK malloc failed/.test(reply)) {
        return false;
    }

    if (!/KH-SINK (ready|exists)/.test(reply)) {
        throw Error("Sink did not initialize; see log above");
    }

    return true;
}

async function sendChunks(host, port, file) {
    const CHUNK = 240 * 1024; // base64 inflates 4/3; stay under 500 KiB
    const bytes = await fsp.readFile(file.source);
    for (let at = 0; at < bytes.length; at += CHUNK) {
        const part = bytes.subarray(at, at + CHUNK);
        const reply = await send(host, port, chunkPayload(base64Encode(part)),
                                 `chunk ${file.name}`);

        if (/Error in payload|TypeError/.test(reply)) {
            throw Error(`chunk (${file.name} @${at}) failed on console: ` +
                `${reply.match(/Error in payload.*/)?.[0] ?? reply.slice(-200)}`);
        }

        const wrote = Number(reply.match(/KH-SINK (\d+)/)?.[1] ?? -1);

        if (wrote < 0) {
            throw Error(`chunk (${file.name} @${at}): ` +
                `no KH-SINK progress in reply`);
        }
    }
}

async function main() {
    const options = parse(process.argv.slice(2));

    // Resolve the ship before anything else: a missing pinned release must
    // fail loudly here, not behind the brick-risk prompt.
    options.ship = resolveReleaseDir(options.ship).dir;

    if (!(await confirmBrickRisk(options.assumedYes, "kaiHEN tool"))) {
        process.exitCode = 1;
        return;
    }

    // manifestFor resolves the release shape (20261201 sdcard/, the older
    // flat one, or our SD-shaped layout) and throws if a chain-critical file
    // is missing.
    const files = await manifestFor(options);
    // Part 2 of the split persistent chain: the kaiHEN bundle itself,
    // staged like a ship file at /kaihen/payload.js. src/chain-sd.mjs
    // (the split persist entry) loads and evals it after the promotion.
    // Optional: the embedded chain entry (src/chain.mjs) runs without it.
    const built = await buildPayload({entry: path.join(ROOT, "src/kaihen.js")});
    const payloadSource = path.join(ROOT, ".build", "kaihen-payload.js");
    await fsp.mkdir(path.dirname(payloadSource), {recursive: true});
    await fsp.writeFile(payloadSource, built.payload, "utf8");
    files.push({name: "payload", path: "/kaihen/payload.js",
        source: payloadSource, size: Buffer.byteLength(built.payload, "utf8"),
        sha256: crypto.createHash("sha256")
            .update(built.payload, "utf8").digest("hex"),
        optional: true});
    const total = files.reduce((sum, file) => sum + file.size, 0);
    const manifestSource = `globalThis.__KH_MANIFEST = ${JSON.stringify(Object.fromEntries(files.map(file => [file.name,
        {path: file.path, size: file.size,
            ...(file.optional ? {optional: true} : {})}])))};`;
    const port = 9026;

    console.log(`-- kaiHEN launcher: ${options.console}:${port} --`);
    console.log(`-- ship: ${options.ship} (${files.length} files, ` +
        `${(total / 1048576).toFixed(1)} MiB) --`);

    // 1. Manifest + status probe through the full bundle in status mode.
    console.log(`-- kaihen payload: ${built.bytes} bytes --`);
    await send(options.console, port,
               `(globalThis.__KH_MODE='status');${manifestSource}`, "manifest");

    if (options.noStage) {
        // Skip the SD status probe and any staging entirely: files must
        // already be on the card; the bootstrap stage's own presence
        // checks are the last-line guard.
        console.log("-- staging skipped (--no-stage) --");
    } else {
        const status = await send(options.console, port, built.payload, "status");

        if (/KH: NO SESSION/.test(status)) {
            throw Error("No promoted CivSwitchFS session; run the main payload first.");
        }

        const okCount = files.filter(file =>
            sdStatusLine(file.name).test(status)).length;

        if (okCount === files.length && !options.force) {
            console.log("-- SD card already has every file; skipping staging --");
        } else if (options.statusOnly) {
            console.log("-- status-only: stopping --");
            return;
        } else {
            const missing = files.filter(file => options.force ||
            !sdStatusLine(file.name).test(status));

            if (!missing.length) {
                console.log("-- staging already complete --");
            } else {
                const stagingTotal = missing.reduce((sum, f) => sum + f.size, 0);
                console.log(`-- staging ${missing.map(f => f.name).join(", ")} ` +
                `(${(stagingTotal / 1048576).toFixed(1)} MiB) --`);

                // kaiHEN 20261201 ships 62 MiB (the shared libraries are most
                // of it). Try one sink for the lot; if the game heap rejects it,
                // stage and materialize one file at a time so the peak
                // allocation stays at the largest single file.
                if (await beginSink(options.console, port, missing)) {
                    for (const file of missing) {
                        await sendChunks(options.console, port, file);
                        console.log(`-- staged ${file.name} --`);
                    }
                } else {
                    console.log("-- combined sink rejected by the game heap; " + "staging one file at a time --");
                    for (const file of missing) {
                        if (!await beginSink(options.console, port, [file])) {
                            throw Error(`Game heap rejected ${file.size} bytes for ` +
                            `${file.name}; copy sdcard/ from the kaiHEN release ` +
                            `zip to the SD card instead`);
                        }

                        await sendChunks(options.console, port, file);
                        // Status mode materializes the sink onto the SD card
                        // (and is harmless to repeat on the same boot).
                        await send(options.console, port,
                                   `(globalThis.__KH_MODE='status');${manifestSource}`,
                                   `materialize ${file.name}`);
                        const reply = await send(options.console, port,
                                                 built.payload, `materialize ${file.name}`);

                        if (/FAILED|PAYLOAD ERROR/.test(reply)) {
                            throw Error(`materializing ${file.name} failed; ` +
                            `see the log above`);
                        }

                        console.log(`-- staged ${file.name} --`);
                    }
                    await send(options.console, port, SINK_RELEASE,
                               "sink-reset");
                }
            }
        }
    }

    if (options.statusOnly) {
        return;
    }

    // 2. Run the chain.
    await send(options.console, port,
               `(globalThis.__KH_MODE='run');${manifestSource}`, "mode");

    if (options.skip) {
        await send(options.console, port,
                   `globalThis.__KH_SKIP=${JSON.stringify(options.skip)};`,
                   "skip prelude");
        console.log(`-- skipping stages: ${options.skip.join(", ")} --`);
    }

    const result = await send(options.console, port, built.payload, "run");

    if (/HEN IS RUNNING/.test(result)) {
        console.log("\n-- kaiHEN is running. Close Civilization VII normally; " +
            "hold R while opening a Switch 2 game twice. --");
    } else {
        console.error("\n-- kaiHEN did not start; see the log above --");
        process.exitCode = 1;
    }
}

main().catch(error => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
});
