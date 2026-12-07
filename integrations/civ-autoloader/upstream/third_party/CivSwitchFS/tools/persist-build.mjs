/** Build a standalone CivSwitchFS image and its save installer. */

import {createHash} from "node:crypto";
import {deflateRawSync, inflateRawSync} from "node:zlib";
import {mkdir, readFile, writeFile} from "node:fs/promises";
import path from "node:path";
import {fileURLToPath} from "node:url";
import esbuild from "esbuild";
import {buildPayload, ROOT} from "./bundle.mjs";

const PROFILE = "civ7-sdk-19f22ec5";
const sha256 = value => createHash("sha256").update(value).digest("hex");
// The hash of the pristine upstream bootstrap. Any difference from it must be
// accounted for by a patch listed below, so a change to vendored code is always
// a deliberate entry in this file rather than a silent edit.
const CORE_SHA256_UPSTREAM =
    "a22ca2f93b7fd7f7083df8ca42158e69f990acac9a397bfef58470558caa7df5";
// persist/core.js is not vendored from anywhere: it lives in this repository's
// `ui` branch, and git is its history. This hash is only an integrity check --
// it makes a merge or an accidental edit fail at build time instead of shipping
// a bootstrap nobody reviewed. The error below prints the new value.
const CORE_SHA256 =
    "7d43358dfee392223f2bdbf3652cba6cf54f7178a45a2479d6caeaa5ac505102";
const TEMPLATE_SHA256 =
    "32fa8a0d6dd0a480d8e541e63ea44c4619bc6f7be4282cfc3cb6a4f6d305dfae";
const DECODER_SHA256 =
    "2c02d3c9f9a6db1f30c58deb50b8e50a7e1f18f10e86ee4e20da13de7c805f5a";
const MAX_LOADER_BYTES = 500_000;
const MAX_STAGE_BYTES = 200_000;
const BOOTSTRAP_ANCHOR = "            let setupFails = 0;";
// Where the panel bundle is spliced in. Must sit ABOVE the first call to
// installLog()/mountAutoloaderUI() in persist/core.js, or those calls run
// before their definitions exist and the console shows a black screen.
const PANEL_ANCHOR = "    // PANEL_INJECT: the autoloader's pipeline and panel are spliced in directly";
const PERSIST_DIR = path.join(ROOT, "persist");
// The shared userland library, one level up from this submodule.
const USERLAND_LIB = path.join(ROOT, "..", "..", "packages", "userland", "lib");

export async function buildPersistentImage(options = {}) {
    const debugPayload = options.debugPayload === true;
    const minifyPayload = options.minifyPayload === true;
    const debugUi = options.debugUi === true;

    if (debugPayload && minifyPayload) {
        throw new Error("Choose either --debug-payload or --minify-payload");
    }

    const corePath = options.corePath || path.join(PERSIST_DIR, "core.js");
    const templatePath = options.templatePath || path.join(PERSIST_DIR, "save_template.bin");
    const decoderPath = options.decoderPath || path.join(PERSIST_DIR, "compress_stage.js");
    const outputDir = path.join(ROOT, "dist/persist");

    const [core, template, decoderSource, upstreamLicense, localLicense, packageJson] = await Promise.all([
        readFile(corePath, "utf8"),
        readFile(templatePath),
        readFile(decoderPath, "utf8"),
        readFile(path.join(PERSIST_DIR, "LICENSE"), "utf8"),
        readFile(path.join(ROOT, "LICENSE"), "utf8"),
        readFile(path.join(ROOT, "package.json"), "utf8")
    ]);
    const actualCoreSha = sha256(core);

    if (actualCoreSha !== CORE_SHA256) {
        const upstream = actualCoreSha === CORE_SHA256_UPSTREAM;
        // Print both hashes. The old message said "update CORE_SHA256" without
        // saying to what, so every edit of persist/core.js started with a
        // round trip to `shasum`.
        throw new Error(
            "Bootstrap CivSwitch non reconnu: empreinte différente\n" +
            "  expected: " + CORE_SHA256 + "\n" +
            "  actual:   " + actualCoreSha + "\n" +
            (upstream
                ? "  (pristine upstream; this build expects the ui branch version)"
                : "  (if this edit is intended, update CORE_SHA256 in " + "tools/persist-build.mjs to the actual value above)"));
    }

    if (sha256(template) !== TEMPLATE_SHA256) {
        throw new Error("Template Civ VII non reconnu: empreinte différente");
    }

    if (sha256(decoderSource) !== DECODER_SHA256) {
        throw new Error("Décodeur de stage non reconnu: empreinte différente");
    }

    if (!upstreamLicense.includes("Copyright (c) 2026 Gezine") ||
        !upstreamLicense.includes("Permission is hereby granted")) {
        throw new Error("CivSwitch bootstrap license not recognized");
    }

    const decoderMatch = decoderSource.match(/const DECODER = `([\s\S]*?)`;/);

    if (!decoderMatch) {
        throw new Error("Stage decoder not found");
    }

    // Declared here: it is injected into the standalone before the panel, and
    // used again below to build the save stage.
    const decoder = decoderMatch[1];
    // The standalone is the first thing stage two runs, so it carries the
    // banner: version from packages/userland/version.json (one source for both
    // stages), stamp from the firmware build so both stages agree.
    const versionMeta = JSON.parse(await readFile(path.join(USERLAND_LIB, "..", "version.json"), "utf8"));
    const buildStamp = (process.env.CIV_BUILD_UTC || new Date().toISOString())
        .replace(/\.\d+Z$/, "Z");
    const identity =
        "var __CIV_VERSION__ = " + JSON.stringify(versionMeta.version) + ";\n" +
        "var __CIV_BUILD_UTC__ = " + JSON.stringify(buildStamp) + ";\n" +
        "var __CIV_DEBUG_UI__ = " + (debugUi === true) + ";\n";

    const [payload, panelPrelude] = await Promise.all([
        buildPayload({
            debug: debugPayload,
            minifyIdentifiers: minifyPayload,
            // Recorded in the payload's first log line, so a transcript says
            // which build it came from.
            profile: options.manualPayload === true
                ? "manual-payload" : "embedded"
        }),
        buildPanelPrelude()
    ]);
    const visualCore = injectPersistedVisuals(core, panelPrelude,
                                              identity + decoder);
    // The panel is what stage two draws. Two separate ways this has failed:
    // the prelude missing entirely, and the prelude landing *below* the calls
    // that use it (the file is minified in place, so the order is the anchor's
    // whole job). Presence alone does not catch the second one -- it produced a
    // black screen with no error.
    const preludeAt = visualCore.indexOf("__CIV_AUTOLOADER_PANEL__");
    const logCallAt = visualCore.indexOf("installLog();");
    const mountCallAt = visualCore.indexOf("mountAutoloaderUI();");

    if (preludeAt < 0 || logCallAt < 0 || mountCallAt < 0 ||
        preludeAt > logCallAt || preludeAt > mountCallAt) {
        throw new Error(
            "The autoloader panel did not make it into the persist payload " + "above its first use: prelude@" + preludeAt +
            " installLog()@" + logCallAt + " mountAutoloaderUI()@" +
            mountCallAt + ". Check buildPanelPrelude() and PANEL_ANCHOR.");
    }

    const assembled = injectPayload(visualCore, payload.payload,
                                    options.manualPayload === true);

    if (options.manualPayload === true) {
        // The manual payload is written before the output directory is created
        // below. A clean build (make_persist_blobs.py removes dist/) therefore
        // failed with ENOENT; create it here first.
        await mkdir(outputDir, {recursive: true});
        const manualPath = path.join(outputDir, "tcp-payload.js");
        await writeFile(manualPath, payload.payload, "ascii");
        console.log("manual payload written: " + manualPath);
    }

    // Keep every outer lexical name visible to the direct eval in the payload.
    // Whitespace-only minification keeps the bootstrap's compatibility contract.
    const transformed = await esbuild.transform(assembled, {
        loader: "js",
        target: "es2020",
        minifyWhitespace: true,
        minifyIdentifiers: false,
        minifySyntax: false,
        charset: "ascii",
        legalComments: "none"
    });
    const standalone = transformed.code.trim() + "\n";
    const compressed = deflateRawSync(Buffer.from(standalone, "ascii"), {level: 9});

    if (inflateRawSync(compressed).toString("ascii") !== standalone) {
        throw new Error("Stage compression round-trip failed");
    }

    const encoded = compressed.toString("base64");
    const decodeExpression = "str(inflate(B64(" + JSON.stringify(encoded) + ")))";
    const stage =
        "/*civswitchfs profile=" + PROFILE + "*/\n" +
        licenseBlock("CivSwitchFS", localLicense) +
        licenseBlock("CivSwitch", upstreamLicense) +
        decoder + "\neval(" + decodeExpression + ");\n";
    const stageBytes = Buffer.from(stage, "ascii");

    // oxlint-disable-next-line no-control-regex -- ASCII-only payload check
    if (!/^[\x00-\x7f]*$/.test(stage) || stageBytes.length > MAX_STAGE_BYTES) {
        throw new Error(
            "Persistent image too large or contains non-ASCII characters");
    }

    const image = {
        profile: PROFILE,
        version: "civswitchfs-" + JSON.parse(packageJson).version,
        stage,
        bytes: stageBytes.length,
        triggerTiming: false,
        hideTriggerText: !options.showText,
        debugPayload,
        minifyPayload
    };
    const sources = await Promise.all(["save-codec", "save-fs", "installer"].map(name =>
        readFile(path.join(PERSIST_DIR, name + ".js"), "utf8"))
    );
    const persistCore = `var __cfsPersistCore = {
        sdk_base:sdk_base, read32:read32, read64:read64, read8:read8,
        write32:write32, write8:write8, read_buffer:read_buffer,
        write_buffer:write_buffer, malloc:malloc, free:free, call_rop:call_rop
    };
    // A missing binding here is not an exception: the first ROP call would
    // read address 0 and the console would appear to hang. Verify instead.
    (function () {
        var need = ['sdk_base','read32','read64','read8','write32','write8',
                    'read_buffer','write_buffer','malloc','free','call_rop'];
        var missing = need.filter(function (name) {
            return typeof __cfsPersistCore[name] === 'undefined';
        });
        if (missing.length) log('\u0012:PERSIST: missing ' + missing.join(','));
        else log('\u000f:PERSIST: core ready, sdk_base=0x' +
            __cfsPersistCore.sdk_base.toString(16));
    })();`;
    const installerEntry = `
        var __cfsPersistMessage = '';
        window.__cfsPersistInstaller = window.__cfsCreateInstaller({
            openFS:function(){return window.__cfsCreateSaveFS(__cfsPersistCore);},
            exclusive:function(task){return task();},
            status:function(state){
                // Progress from the installer has to carry the shared level
                // marker or the log policy drops it: unmarked lines are
                // developer detail. That is why every phase message here used
                // to be invisible and the screen sat on the previous line for
                // the whole write.
                if(state.busy && state.message.indexOf('Failure:') !== 0 &&
                    state.message !== 'Installed. Restart the game, then Load a game.' &&
                    state.message !== __cfsPersistMessage){
                    __cfsPersistMessage = state.message;
                    log('\u0010:' + state.message);
                }
                if(state.message.indexOf('Failure:') === 0 &&
                    state.message !== __cfsPersistMessage){
                    __cfsPersistMessage = state.message;
                    log('\u0012:' + state.message);
                }
            }
        });
        window.__cfsPersistInstaller.offer(${JSON.stringify(image)});
        log('CivSwitchFS persistence installer ready.');
    `;
    const bootstrap = await esbuild.transform(sources.join("\n;\n") + "\n" + persistCore + "\n" + installerEntry,
                                              {
                                                  loader: "js",
                                                  target: "es2020",
                                                  minifyWhitespace: true,
                                                  minifyIdentifiers: false,
                                                  minifySyntax: false,
                                                  charset: "ascii",
                                                  legalComments: "none"
                                              }
    );
    const bootstrapText = bootstrap.code.trim() + "\n";

    // oxlint-disable-next-line no-control-regex -- ASCII-only payload check
    if (!/^[\x00-\x7f]*$/.test(bootstrapText) ||
        Buffer.byteLength(bootstrapText, "ascii") >= MAX_LOADER_BYTES) {
        throw new Error(
            "Installer bootstrap too large or contains non-ASCII characters");
    }

    const probe = decoder + "\nvar decoded = " + decodeExpression + ";\n" +
        "log('STAGE DECODE ' + (decoded.length === " + standalone.length +
        " && decoded.slice(0, 16) === " + JSON.stringify(standalone.slice(0, 16)) +
        " ? 'OK' : 'FAILED'));\n";
    const manifest = {
        profile: PROFILE,
        version: image.version,
        bytes: image.bytes,
        hideTriggerText: image.hideTriggerText,
        debugPayload: image.debugPayload,
        minifyPayload: image.minifyPayload,
        // make_persist_blobs.py --no-build compares this with the source to
        // refuse a stale dist/. Without the field the comparison threw a
        // KeyError that was swallowed, so a build from an older persist/core.js
        // was accepted in silence.
        coreSha256: actualCoreSha
    };

    await mkdir(outputDir, {recursive: true});
    await Promise.all([
        writeFile(path.join(outputDir, "standalone.js"), stage, "ascii"),
        writeFile(path.join(outputDir, "persist-bootstrap.js"), bootstrapText, "ascii"),
        writeFile(path.join(outputDir, "save-template.bin"), template),
        writeFile(path.join(outputDir, "stage-probe.js"), probe, "ascii"),
        writeFile(path.join(outputDir, "LICENSE-CivSwitchFS.txt"), localLicense),
        writeFile(path.join(outputDir, "LICENSE-CivSwitch.txt"), upstreamLicense),
        writeFile(path.join(outputDir, "install-image.json"), JSON.stringify(manifest, null, 2) + "\n")
    ]);
    let payloadMode;

    if (image.debugPayload) {
        payloadMode = "diagnostic, not minified";
    } else if (image.minifyPayload) {
        payloadMode = "minified (shortened ESM names)";
    } else {
        payloadMode = "whitespace compacted, names preserved";
    }

    console.log(`Persistent image: ${image.bytes} bytes; bootstrap: ` +
        `${Buffer.byteLength(bootstrapText)} bytes; payload: ${payload.bytes}` +
        ` bytes (${payloadMode}).`
    );
    return {image, standalone, bootstrap: bootstrapText, manifest};
}

function standaloneEntry(payload) {
    const payloadWithSourceName = payload +
        "\n//# sourceURL=CivSwitchFS-payload.js";
    return `
            {
                const __cfsStandalone = true;
                let sock_fd = null;
                const client_fd = null;
                const network_str = '';
                try {
                    await eval(${JSON.stringify(payloadWithSourceName)});
                }
                catch (error) {
                    let position = '';
                    if (error && (error.lineNumber || error.columnNumber)) {
                        const lineNumber = error.lineNumber || '?';
                        const columnNumber = error.columnNumber || '?';
                        position = ' (line=' + lineNumber +
                            ', column=' + columnNumber + ')';
                    }
                    await log(
                        'Standalone CivSwitchFS: ' + error.message + position);
                    if (error && error.stack) await log(error.stack);
                }
                finally { if (sock_fd !== null) close(sock_fd); }
            }
`;
}

// The autoloader's own log pipeline and panel, bundled for stage two.
//
// Stage two runs in a fresh process, so it cannot inherit anything stage one
// installed. Without this bundle it fell back to upstream's <pre>: a black
// screen with one font and no colours, i.e. a different product from the panel
// the user had just been watching. The modules are the same ones the chat
// payload concatenates, resolved through their real imports so there is one
// implementation rather than a second copy to drift.
async function buildPanelPrelude() {
    const entry = path.join(USERLAND_LIB, "ui.mjs");
    const exports = [
        `export {installLog, addSink, isInstalled as isLogInstalled} from ` +
            JSON.stringify(path.join(USERLAND_LIB, "log.mjs").replace(/\\/g, "/")) + ";",
        `export {mountAutoloaderUI} from ` +
            JSON.stringify(entry.replace(/\\/g, "/")) + ";"
    ];
    const result = await esbuild.build({
        stdin: {
            contents: exports.join("\n"),
            resolveDir: USERLAND_LIB,
            loader: "js"
        },
        bundle: true,
        platform: "browser",
        format: "iife",
        globalName: "__CIV_AUTOLOADER_PANEL__",
        target: ["es2020"],
        write: false,
        logLevel: "warning",
        legalComments: "none"
    });
    // Publish the entry points under the names persist/core.js calls.
    const names = [
        "var installLog = __CIV_AUTOLOADER_PANEL__.installLog;",
        // addSink has to be published here or persist/core.js sees
        // typeof addSink === "undefined", skips the socket sink, and the log
        // goes nowhere while the install carries on -- silence that looks
        // exactly like a crash.
        "var addSink = __CIV_AUTOLOADER_PANEL__.addSink;",
        "var isLogInstalled = __CIV_AUTOLOADER_PANEL__.isLogInstalled;",
        "var mountAutoloaderUI = __CIV_AUTOLOADER_PANEL__.mountAutoloaderUI;"
    ];
    return result.outputFiles[0].text + "\n" + names.join("\n") + "\n";
}

function injectPersistedVisuals(core, panelPrelude, decoder) {
    if (core.split(PANEL_ANCHOR).length !== 2) {
        throw new Error("Bootstrap CivSwitch non reconnu: visual anchor ambiguous");
    }

    // The same inflate/str the save stage is built with. The loader needs it
    // to expand a compressed payload: deflateRaw takes the 358 KiB payload to
    // 117 KiB, and the transfer size is what the startup buffer has to hold.

    // Only the autoloader's panel is injected.
    //
    // This used to also splice in src/core/visuals.mjs -- CivSwitchFS's own log
    // console. That is the second UI that kept appearing: two surfaces, two
    // styles, one product. The panel and its pipeline are now the only draw
    // path, and persist/core.js throws rather than falling back to anything.
    return core.replace(PANEL_ANCHOR,
                        decoder + "\n" + panelPrelude + "\n" + PANEL_ANCHOR
    );
}

function injectPayload(core, payload, manualPayload) {
    if (core.split(BOOTSTRAP_ANCHOR).length !== 2) {
        throw new Error("Bootstrap CivSwitch non reconnu: anchor ambiguous");
    }

    if (manualPayload) {
        // Do not embed the payload. The TCP listener then runs normally: the
        // operator connects, sends the payload, and the logs stream back over
        // the same socket. This is the development path -- once the payload is
        // known good it is embedded again and the listener is skipped.
        //
        // The payload itself is written to a file (see the caller) so the
        // operator has exactly the bytes to send.
        return core;
    }

    // The persistent save is offline: after the autoloader finishes, do not
    // fall through to the TCP loader's "network down" wait loop.
    return core.replace(BOOTSTRAP_ANCHOR,
                        standaloneEntry(payload) + "\n            return;\n" + BOOTSTRAP_ANCHOR);
}

function licenseBlock(label, license) {
    return `/* ${label}\n${license.replaceAll("*/", "* /")}\n*/\n`;
}

function readOptions(args) {
    const options = {
        showText: false,
        debugPayload: false,
        // Identifier minification is a packaging step, not an edit: the
        // sources keep their names. It costs 26% of the payload, so it is on by
        // default; --keep-names is for reading a stack trace.
        minifyPayload: true,
        minifySpecified: false,
        manualPayload: false,
        debugUi: process.env.CIV_DEBUG_UI === "1"
    };
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];

        if (arg === "--show-text") {
            options.showText = true;
            continue;
        }

        if (arg === "--debug-payload") {
            options.debugPayload = true;
            continue;
        }

        if (arg === "--keep-names") {
            options.minifyPayload = false;
            options.minifySpecified = true;
            continue;
        }

        if (arg === "--minify-payload") {
            options.minifyPayload = true;
            options.minifySpecified = true;
            continue;
        }

        if (arg === "--debug-ui") {
            options.debugUi = true;
            continue;
        }

        if (arg === "--manual-payload") {
            // Do not embed the payload: send it over the TCP listener instead.
            // The payload is written to dist/persist/tcp-payload.js.
            options.manualPayload = true;
            continue;
        }

        if (["--core", "--template", "--decoder"].includes(arg)) {
            const value = args[++index];

            if (!value) {
                throw new Error(`Missing value for ${arg}`);
            }

            options[arg.slice(2) + "Path"] = path.resolve(value);
            continue;
        }

        throw new Error(`Unknown option: ${arg}`);
    }

    if (options.debugPayload && !options.minifySpecified) {
        options.minifyPayload = false;
    }

    if (options.debugPayload && options.minifyPayload) {
        throw new Error("Choose either --debug-payload or --minify-payload");
    }

    return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        await buildPersistentImage(readOptions(process.argv.slice(2)));
    } catch (error) {
        console.error("Persistence build failed: " + error.message);
        process.exitCode = 1;
    }
}
