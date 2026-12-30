/*
 * Build the loader payload: concatenate the classic core helpers, bundle the ESM
 * payload entry, then expose the core bindings through the loader API.
 *
 * The remote loader evaluates a single classic script. Every file in src/core is
 * written as a classic script so they can share the loader's global scope, while the
 * payload entry and its modules stay ESM and get bundled by esbuild.
 */

import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import esbuild from "esbuild";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SRC_DIR = path.join(ROOT, "src");
export const CORE_DIR = path.join(SRC_DIR, "core");
export const DEFAULT_ENTRY = path.join(SRC_DIR, "core.js");
export const MAX_PAYLOAD_BYTES = 1_000_000;

// Loader globals that are always available to an injected payload.
export const CORE_GLOBALS = [
    "log", "read8", "read32", "read64",
    "write8", "write32", "write64", "call_rop"
];

/*
 * Order matters here: constants and low-level helpers have to be declared before
 * the modules that reference them.
 */
export const CORE_FILES = [
    "offsets.js",
    "memory.js",
    "format.js",
    "time.js",
    "analysis/bytes.js",
    "analysis/cache-plan.js",
    "analysis/root-layout.js",
    "ipc/transport.js",
    "ipc/decode.js",
    "ipc/mount.js",
    "ipc/sessions.js",
    "ipc/domain.js",
    "ipc/filesystem.js",
    "ipc/storage.js",
    "rop.js",
    "threads.js",
    "ipc/scratch.js",
    "wave/reservation.js",
    "wave/orchestration.js",
    "wave/diagnostics.js",
    "ipc/socket.js"
];

export async function buildPayload({
    entry = DEFAULT_ENTRY,
    minify = false,
    debug = false,
    minifyIdentifiers = true,
    forceVerbose = false,
    relayHost = "",
    relayPort = 0,
    profile = "unlabelled"
} = {}) {
    const relay = {host: normalizeRelayHost(relayHost), port: normalizeRelayPort(relayPort)};
    const entryPath = path.resolve(entry);
    const build = minifyBundle => esbuild.build({
        entryPoints: [entryPath],
        bundle: true,
        platform: "browser",
        format: "iife",
        globalName: "__CIVSWITCHFS_PAYLOAD__",
        target: ["es2020"],
        minifyWhitespace: !debug && minifyBundle,
        minifyIdentifiers: !debug && minifyIdentifiers,
        minifySyntax: !debug && minifyBundle,
        write: false,
        metafile: true,
        logLevel: "silent",
        // config.mjs reads this with a typeof guard, so a bundle built without
        // the define behaves as false.
        define: {__CIV_BUILD_PROFILE__: JSON.stringify(profile)}
    });

    let result = await build(minify);
    const bindings = [...new Set([
        ...coreApiNames(Object.keys(result.metafile.inputs)),
        ...CORE_GLOBALS
    ])];
    const apiEntries = bindings
        .map(name => `${JSON.stringify(name)}: ${name}`)
        .join(",\n");
    let payload = makePayload(result.outputFiles[0].text, apiEntries, forceVerbose, relay);

    if (!debug) {
        payload = await minifyWhitespace(payload);
    }

    let bundleMinified = minify && !debug;

    if (!debug && !bundleMinified &&
        Buffer.byteLength(payload, "utf8") > MAX_PAYLOAD_BYTES) {
        result = await build(true);
        payload = await minifyWhitespace(makePayload(result.outputFiles[0].text, apiEntries,
                                                     forceVerbose, relay));
        bundleMinified = true;
    }

    const bytes = Buffer.byteLength(payload, "utf8");

    if (bytes > MAX_PAYLOAD_BYTES) {
        throw new Error(debug
            ? "unminified debug payload exceeds the 1000 KB loader limit"
            : "bundled payload exceeds the 1000 KB loader limit");
    }

    const modules = Object.keys(result.metafile.inputs)
        .filter(file => !file.includes("node_modules"))
        .map(file => path.relative(ROOT, path.resolve(file)));

    return {
        payload,
        modules,
        minified: bundleMinified,
        identifiersMinified: !debug && minifyIdentifiers,
        whitespaceMinified: !debug,
        debugPayload: debug,
        bytes
    };
}

async function minifyWhitespace(source) {

    /*
     * Compact the whole loader program without touching its syntax or its
     * identifiers. Identifier minification stays confined to the ESM bundle.
     */
    const result = await esbuild.transform(source, {
        loader: "js",
        minifyWhitespace: true,
        minifyIdentifiers: false,
        minifySyntax: false,
        legalComments: "inline"
    });
    return result.code;
}

/**
 * Validate the PC address a run passes to `--relay`.
 *
 * The address is baked into the payload, and the payload has no DNS: a typo would only show
 * up as a run with no log on the PC, which is the one failure the relay exists to prevent.
 * So it fails the build instead.
 *
 * @param {string} host Address supplied by the CLI; empty disables the relay.
 * @returns {string} The trimmed address, or an empty string.
 */
export function normalizeRelayHost(host) {
    if (host === undefined || host === null || host === "") {
        return "";
    }

    const text = String(host).trim();
    const parts = text.split(".");
    const isIPv4 = parts.length === 4 &&
        parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);

    if (!isIPv4) {
        throw new Error("Invalid relay address \"" + text +
            "\": expected a dotted-quad IPv4 address");
    }

    return text;
}

/**
 * Validate the receiver port, or 0 to leave the payload's own default in place.
 *
 * @param {number|string} port Port supplied by the CLI.
 * @returns {number} The port, or 0.
 */
export function normalizeRelayPort(port) {
    if (port === undefined || port === null || port === "" || port === 0) {
        return 0;
    }

    const value = Number(port);

    if (!Number.isInteger(value) || value < 1 || value > 65535) {
        throw new Error("Invalid relay port \"" + String(port) + "\"");
    }

    return value;
}

export function loadCore() {
    return CORE_FILES
        .map(file => fs.readFileSync(path.join(CORE_DIR, file), "utf8"))
        .join("\n\n");
}

/*
 * Every top-level binding the classic core scripts declare. The loader exposes them all as
 * bare globals, which is why the oxlint globals block lists them.
 */
export function coreBindingNames() {
    const declared = new Set();
    for (const file of CORE_FILES) {
        const source = fs.readFileSync(path.join(CORE_DIR, file), "utf8");
        const declaration =
            /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|^(?:var|let|const)\s+([A-Za-z_$][\w$]*)/gm;
        for (const match of source.matchAll(declaration)) {
            declared.add(match[1] || match[2]);
        }
    }
    return [...declared];
}

/*
 * The core bindings the bundled ESM modules actually reference. Only these enter the injected
 * `__CIVSWITCH_CORE_API__` object: the payload runs from GameFace where the core globals are
 * not defined, and shipping unused entries costs bytes on every run.
 *
 * `moduleFiles` is the bundle's own module list, so an example entry gets the bindings it uses
 * and the production entry gets only its own. Without it, every ESM module under src/ is
 * scanned, which is what the source-level check wants.
 */
export function coreApiNames(moduleFiles = null) {
    const declared = coreBindingNames();
    const coreSet = new Set(CORE_FILES.map(file => path.join(CORE_DIR, file)));
    const esmFiles = [];

    if (moduleFiles) {
        for (const file of moduleFiles) {
            const full = path.resolve(file);

            if (/\.(m?js)$/.test(full) && !coreSet.has(full)) {
                esmFiles.push(full);
            }
        }
    } else {
        (function walk(d) {
            for (const entry of fs.readdirSync(d, {withFileTypes: true})) {
                const full = path.join(d, entry.name);

                if (entry.isDirectory()) {
                    walk(full);
                } else if (/\.(m?js)$/.test(entry.name) && !coreSet.has(full)) {
                    esmFiles.push(full);
                }
            }
        })(SRC_DIR);
    }

    const esm = esmFiles.map(f => fs.readFileSync(f, "utf8")).join("\n");
    return declared.filter(name => new RegExp("(?<![\\w$])" + name.replace(/\$/g, "\\$") + "(?![\\w$])").test(esm));
}

function wrapBundle(bundle, apiEntries) {
    return [
        `const __hadCoreApi = Object.prototype.hasOwnProperty.call(globalThis, "__CIVSWITCH_CORE_API__");`,
        `const __previousCoreApi = globalThis.__CIVSWITCH_CORE_API__;`,
        `globalThis.__CIVSWITCH_CORE_API__ = {\n${apiEntries}\n};`,
        "try {",
        bundle,
        "await __CIVSWITCHFS_PAYLOAD__.run();",
        "} finally {",
        `if (__hadCoreApi) globalThis.__CIVSWITCH_CORE_API__ = __previousCoreApi;`,
        `else delete globalThis.__CIVSWITCH_CORE_API__;`,
        "}"
    ].join("\n");
}

function makePayload(bundle, apiEntries, forceVerbose = false, relay = {host: "", port: 0}) {
    const flags = [];

    /*
     * Always written, never only when set: the payload runs in a process that outlives it,
     * so a flag left behind by an earlier send would silently keep verbose on for every
     * later run. The build decides the mode, not the history of the process.
     */
    flags.push(`globalThis.__CIVSWITCHFS_FORCE_VERBOSE__ = ${forceVerbose ? "true" : "false"};`);

    /*
     * The relay address is injected rather than edited in config: the build that ships the
     * payload knows the PC it logs to, so a persist image and a network send each describe
     * their own receiver. An empty host injects nothing and the relay stays off.
     */
    if (relay.host) {
        flags.push(`globalThis.__CIVSWITCHFS_RELAY_HOST__ = ${JSON.stringify(relay.host)};`);
    }

    if (relay.port) {
        flags.push(`globalThis.__CIVSWITCHFS_RELAY_PORT__ = ${relay.port};`);
    }

    const preamble = flags.length ? flags.join("\n") + "\n" : "";
    return `(async () => {\ntry {\n${preamble}${loadCore()}\n\n` +
        `${wrapBundle(bundle, apiEntries)}\n} catch (__e) {\n` +
        // The failure line is a real message and goes to the panel; the stack
        // is diagnostic and is tagged debug so it reaches the serial console
        // only. Printing the stack to the panel is how a one-line error became
        // a full screen of red text during an install.
        `await log("\\u0012:PAYLOAD ERROR: " + __e.message);\n` +
        `await log("\\u000e:" + __e.stack);\n}\n})()`;
}
