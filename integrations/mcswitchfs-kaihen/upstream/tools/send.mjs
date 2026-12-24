/*
 * Build the payload and send it to a running CivSwitch Remote JS Loader.
 *
 * Usage:
 *   node tools/send.mjs [--entry <file>] <console-ip> [port] [entry]
 *   node tools/send.mjs --prebuilt dist/core-chain.js <console-ip> [port]
 *   npm run send -- <console-ip> [port]
 *   npm run send -- --wait-ready <console-ip>   arm before a reboot, send when the loader answers
 *   npm run example:user-storage -- <console-ip> [port]
 */

import net from "node:net";
import {closeSync, mkdirSync, openSync, readFileSync, writeSync} from "node:fs";
import path from "node:path";
import {StringDecoder} from "node:string_decoder";
import {buildPayload, DEFAULT_ENTRY, MAX_PAYLOAD_BYTES, normalizeRelayHost,
    normalizeRelayPort, ROOT} from "./bundle.mjs";

const TIMEOUT_MS = 240_000;
/* --wait-ready polls the loader's port; a console mid-reboot takes under a minute. */
const WAIT_READY_POLL_MS = 300;
const WAIT_READY_PROBE_TIMEOUT_MS = 2000;
const WAIT_READY_DEADLINE_MS = 900_000;

function formatLogTimestamp(date = new Date()) {
    const pad = (value, width = 2) => String(value).padStart(width, "0");
    return `[${pad(date.getHours())}:${pad(date.getMinutes())}:` +
        `${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}] `;
}

function writeFileFully(fileDescriptor, text) {
    const bytes = Buffer.from(text, "utf8");
    let offset = 0;

    while (offset < bytes.length) {
        const written = writeSync(fileDescriptor, bytes, offset,
                                  bytes.length - offset);

        if (written <= 0) {
            throw new Error("Could not write the log file.");
        }

        offset += written;
    }
}

function createTimestampedLogFile() {
    const logDirectory = path.join(ROOT, "logs");
    mkdirSync(logDirectory, {recursive: true});

    const timestamp = new Date().toISOString()
        .replace(/[-:]/g, "")
        .replace("T", "-")
        .replace(".", "-");

    for (let suffix = 0; ; suffix++) {
        let filename = timestamp + ".log";

        if (suffix > 0) {
            filename = timestamp + "-" + suffix + ".log";
        }

        const filePath = path.join(logDirectory, filename);
        try {
            return {fileDescriptor: openSync(filePath, "wx"), filePath};
        } catch (error) {
            if (error?.code !== "EEXIST") {
                throw error;
            }
        }
    }
}

async function sleep(milliseconds) {
    await new Promise(resolve => setTimeout(resolve, milliseconds));
}

/*
 * True when something accepts the connection, false on refusal. A refused connect never reaches
 * the loader, so polling costs nothing and writes nothing. The probe carries its own timeout: a
 * console that is off the network can leave a connect pending far longer than the poll interval,
 * and a probe that outlives the next one would stack up.
 */
function loaderAccepts(host, port) {
    return new Promise(resolve => {
        const socket = net.createConnection({host, port});

        socket.setTimeout(WAIT_READY_PROBE_TIMEOUT_MS, () => {
            socket.destroy();
            resolve(false);
        });
        socket.on("connect", () => {
            socket.destroy();
            resolve(true);
        });
        socket.on("error", () => resolve(false));
        socket.on("close", () => resolve(false));
    });
}

/*
 * --wait-ready: hold the built payload until the console's loader answers, then let the caller
 * send. The loader's port is the signal, not ping -- the console is on the network long before
 * the game reaches the menu, and the payload cannot be delivered before the loader listens. A
 * loader that already answers is sent at once: that is "ready", and the line says so rather
 * than leaving it to guesswork.
 */
async function waitForLoader(host, port, logFileDescriptor) {
    const write = text => {
        if (logFileDescriptor === null) {
            process.stdout.write(text);
            return;
        }

        writeFileFully(logFileDescriptor, text);
    };
    const say = text => write(formatLogTimestamp() + text + "\n");
    const deadline = Date.now() + WAIT_READY_DEADLINE_MS;

    if (await loaderAccepts(host, port)) {
        say("-- the loader already answers, sending now --");
        return true;
    }

    say("-- waiting for the loader on " + host + ":" + port + " (up to " +
        (WAIT_READY_DEADLINE_MS / 1000) + " s) --");

    while (Date.now() < deadline) {
        await sleep(WAIT_READY_POLL_MS);

        if (await loaderAccepts(host, port)) {
            say("-- the loader answers, sending --");
            return true;
        }
    }

    say("-- deadline reached with no loader, nothing was sent --");
    return false;
}

function send(host, port, code, logFileDescriptor = null) {
    return new Promise(resolve => {
        const decoder = new StringDecoder("utf8");
        let pendingLine = "";
        let settled = false;
        let socket;
        let logFileError = null;

        function writeOutput(text) {
            if (logFileDescriptor === null) {
                process.stdout.write(text);
                return;
            }

            if (logFileError) {
                return;
            }

            try {
                writeFileFully(logFileDescriptor, text);
            } catch (error) {
                logFileError = error;
                process.stderr.write("log file write error: " +
                    String(error?.message || error) + "\n");
                process.exitCode = 1;
                socket?.destroy();
                finish();
            }
        }

        function writeTimestamped(text) {
            pendingLine += text;
            let newlineIndex;
            const timestampedLines = [];
            while ((newlineIndex = pendingLine.indexOf("\n")) >= 0) {
                const line = pendingLine.slice(0, newlineIndex + 1);
                timestampedLines.push(formatLogTimestamp() + line);
                pendingLine = pendingLine.slice(newlineIndex + 1);
            }

            if (timestampedLines.length) {
                writeOutput(timestampedLines.join(""));
            }
        }

        function finish() {
            if (settled) {
                return;
            }

            settled = true;
            writeTimestamped(decoder.end());

            if (pendingLine) {
                writeOutput(formatLogTimestamp() + pendingLine);
                pendingLine = "";
            }

            resolve(logFileError === null);
        }

        socket = net.createConnection({host, port}, () => {
            socket.write(code, () => socket.end());
        });
        socket.setTimeout(TIMEOUT_MS);
        socket.on("data", chunk => {
            writeTimestamped(decoder.write(chunk));
        });
        socket.on("end", finish);
        socket.on("timeout", () => {
            console.error("receive timeout");
            process.exitCode = 1;
            socket.destroy();
            finish();
        });
        socket.on("error", error => {
            console.error("connection error:", error.message);
            process.exitCode = 1;
            finish();
        });
        socket.on("close", finish);
    });
}

function usage() {
    return "Usage: npm run send -- [--save-logs] [--wait-ready] [--relay <pc-ip>] [--relay-port <port>] [--entry <file>] [--prebuilt <file>] <console-ip> [port] [entry]";
}

/* --prebuilt sends an already-built artifact (tools/overlay.mjs's
   dist/core-chain.js) as-is: read, size-guard, no esbuild. */
function prebuiltPayload(file) {
    const payload = readFileSync(file, "utf8");
    const bytes = Buffer.byteLength(payload, "utf8");

    if (bytes > MAX_PAYLOAD_BYTES) {
        throw new Error(path.basename(file) + " is " + bytes + " bytes — over the " +
            MAX_PAYLOAD_BYTES + " byte loader cap; rebuild the artifact smaller");
    }

    return {payload, bytes, modules: [], minified: false, identifiersMinified: false};
}

function parseArgs(args) {
    let entry = DEFAULT_ENTRY;
    let entryOptionProvided = false;
    let prebuiltFile = "";
    let saveLogs = false;
    let waitReady = false;
    let relayHost = "";
    let relayPort = 0;
    const positional = [];

    for (let index = 0; index < args.length; index++) {
        const arg = args[index];

        if (arg === "--save-logs") {
            saveLogs = true;
            continue;
        }

        if (arg === "--wait-ready") {
            waitReady = true;
            continue;
        }

        if (arg === "--relay") {
            const value = args[++index];

            if (!value) {
                throw new Error("Missing value for --relay: the IPv4 address of this machine");
            }

            relayHost = normalizeRelayHost(value);
            continue;
        }

        if (arg === "--relay-port") {
            const value = args[++index];

            if (!value) {
                throw new Error("Missing value for --relay-port");
            }

            relayPort = normalizeRelayPort(value);
            continue;
        }

        if (arg === "--entry") {
            const value = args[++index];

            if (!value) {
                throw new Error("Missing value for --entry");
            }

            if (entryOptionProvided) {
                throw new Error("Use --entry only once");
            }

            if (prebuiltFile) {
                throw new Error("Use either --entry or --prebuilt");
            }

            entry = path.resolve(value);
            entryOptionProvided = true;
            continue;
        }

        if (arg === "--prebuilt") {
            const value = args[++index];

            if (!value) {
                throw new Error("Missing value for --prebuilt");
            }

            if (entryOptionProvided) {
                throw new Error("Use either --entry or --prebuilt");
            }

            prebuiltFile = path.resolve(value);
            continue;
        }

        if (arg.startsWith("--")) {
            throw new Error("Unknown option: " + arg);
        }

        positional.push(arg);
    }

    if (positional.length < 1) {
        throw new Error("Missing console IP");
    }

    if (positional.length > 3) {
        throw new Error("Too many positional arguments");
    }

    const host = positional[0];
    let port = 9026;
    let positionalEntry = null;

    if (positional[1] && /^\d+$/.test(positional[1])) {
        port = Number.parseInt(positional[1], 10);

        if (positional[2]) {
            positionalEntry = positional[2];
        }
    } else if (positional[1]) {
        if (positional[2]) {
            throw new Error("Unexpected positional argument");
        }

        positionalEntry = positional[1];
    }

    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("Invalid port");
    }

    if ((entryOptionProvided || prebuiltFile) && positionalEntry) {
        throw new Error("Use either --entry, --prebuilt, or the trailing entry path");
    }

    if (positionalEntry) {
        entry = path.resolve(positionalEntry);
    }

    return {entry, host, port, saveLogs, waitReady, relayHost, relayPort, prebuiltFile};
}

let options;
try {
    options = parseArgs(process.argv.slice(2));
} catch (error) {
    console.error(String(error?.message || error));
    console.error(usage());
    process.exit(1);
}

const {entry, host, port, saveLogs, waitReady, relayHost, relayPort, prebuiltFile} = options;
const built = prebuiltFile ? prebuiltPayload(prebuiltFile) :
    await buildPayload({entry, forceVerbose: saveLogs || relayHost !== "",
        relayHost: relayHost, relayPort: relayPort});
console.log(`-- sending ${path.relative(ROOT, prebuiltFile || entry)} to ${host}:${port} ` +
    `(${built.bytes} bytes) --`
);

if (built.identifiersMinified) {
    console.log("-- whitespace compacted; ESM locals shortened; core/API names preserved --");
}

if (built.minified) {
    console.log("-- ESM syntax minified further to fit the 500 KB loader limit --");
}

if (built.modules.length) {
    console.log("-- bundled modules: " + built.modules.join(", ") + " --");
}

let logFile = null;

if (saveLogs) {
    logFile = createTimestampedLogFile();
    /*
     * Printed before the run, not after it: a console that freezes mid-run never reaches the end
     * of this script, and the caller (tools/session.mjs) needs the path to read what happened.
     */
    console.log("-- logs saved to " + path.relative(ROOT, logFile.filePath) + " --");
}

const ready = waitReady ? await waitForLoader(host, port, logFile?.fileDescriptor ?? null) : true;

try {
    if (!ready) {
        process.exitCode = 1;
    } else {
        await send(host, port, built.payload, logFile?.fileDescriptor ?? null);
    }
} finally {
    if (logFile) {
        closeSync(logFile.fileDescriptor);
    }
}

console.log("\n-- done --");
