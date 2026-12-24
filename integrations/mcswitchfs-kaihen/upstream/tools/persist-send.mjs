/*
 * persist-send.mjs — deploy the MCSwitchFS-kaiHEN persistence set to a console.
 *
 * Standalone script: Node built-ins only, no repository imports. The release
 * archive root holds README.md, sdcard/ and persist/; this script lives in
 * persist/ next to files.json, with the candidate files under persist/files/.
 * From the archive root (or from inside persist/):
 *
 *   node persist/persist-send.mjs <console-ip>
 *
 * From the repository (after npm run persist:build):
 *
 *   npm run persist -- <console-ip>
 *
 * Options:
 *   --files <path>   file list (default: files.json next to this script)
 *   --port <port>    loader port (default 9026)
 *   --data-port <p>  deploy receiver port (default 9027)
 *   --dry-run        send the deploy with PUBLISH=false: receive + validate,
 *                    ZERO writes, no commit
 *   --log <file>     also write the console log stream to <file>
 *
 * files.json describes the deploy script, the marker and the files:
 *   {
 *     "script": "persist_deploy.js",
 *     "marker": "files/persist.json",
 *     "files": [
 *       {"save": "user0:/games/.../main.js", "local": "files/upgraded_main.js"},
 *       ...
 *     ]
 *   }
 * "save" paths are full user0:/ paths (the receiver matches them against its
 * allowlist exactly). "local" and "marker" paths are relative to files.json's
 * directory. When the marker file is present, every listed file is verified
 * against its files map (size + sha256) before anything is sent, so a stale
 * or drifted set fails fast on the PC instead of on the console.
 *
 * Flow (bedrop's proven two-connection pattern):
 *   1. connect :9026, sendall(deploy script), half-close
 *      - the runner reads until half-close, then evals the script
 *   2. recv once on :9026 (waits for the console's first log line = script
 *      started; aborts early if the runner reports a payload error).
 *      NON-FATAL on a dropped read: the console may recycle its network every
 *      ~60s, which can kill this read even though the script is running fine.
 *      We must NOT resend the script in that case (it would double-eval once
 *      the first finishes), so on failure we warn and proceed to :9027.
 *   3. connect :9027 (the receiver binds slowly via ROP; retry up to 90s),
 *      stream each file in the world_installer wire format:
 *      [u64le fnlen][fn bytes][u64le dlen][data bytes], then a u64 0
 *      end-of-files terminator; half-close
 *   4. read the :9026 log stream until close/timeout and print it.
 *      Verdict: "=== committed" or "=== DRY RUN" = success (exit 0);
 *      "DEPLOY ERROR" or no verdict = failure (exit 1).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {fileURLToPath} from "node:url";

const FIRST_LOG_TIMEOUT_MS = 20_000;
const CONNECT_TIMEOUT_MS = 10_000;
const STREAM_DEADLINE_MS = 90_000;
const STREAM_RETRY_MS = 1_500;
const LOG_TIMEOUT_MS = 300_000;

function usage() {
    return "Usage: node persist-send.mjs <console-ip> [--files <path>] [--port <port>] " +
        "[--data-port <port>] [--dry-run] [--log <file>]";
}

function sha256(bytes) {
    return crypto.createHash("sha256").update(bytes).digest("hex");
}

function sleep(ms) {
    return new Promise(resolve => {
        setTimeout(resolve, ms);
    });
}

function connect(host, port, timeoutMs) {
    return new Promise((resolve, reject) => {
        const socket = net.createConnection({host, port});
        let settled = false;

        socket.setTimeout(timeoutMs, () => {
            if (!settled) {
                settled = true;
                socket.destroy();
                reject(new Error("connect to " + host + ":" + port + " timed out"));
            }
        });
        socket.once("connect", () => {
            if (settled) {
                return;
            }

            settled = true;
            socket.setTimeout(0);
            resolve(socket);
        });
        socket.once("error", error => {
            if (!settled) {
                settled = true;
                reject(error);
            }
        });
    });
}

function readArgs(argv) {
    const options = {
        host: "",
        files: "",
        port: 9026,
        dataPort: 9027,
        dryRun: false,
        log: ""
    };

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];

        if (arg === "--files" || arg === "--log") {
            const value = argv[++index];

            if (!value) {
                throw new Error("Missing value for " + arg);
            }

            if (arg === "--files") {
                options.files = value;
            } else {
                options.log = value;
            }

            continue;
        }

        if (arg === "--port" || arg === "--data-port") {
            // Number(undefined) is NaN, so a missing value fails the integer check
            const value = Number(argv[++index]);

            if (!Number.isInteger(value) || value <= 0 || value > 65_535) {
                throw new Error("Missing or invalid value for " + arg);
            }

            if (arg === "--port") {
                options.port = value;
            } else {
                options.dataPort = value;
            }

            continue;
        }

        if (arg === "--dry-run") {
            options.dryRun = true;
            continue;
        }

        if (arg.startsWith("--")) {
            throw new Error("Unknown option: " + arg);
        }

        if (options.host !== "") {
            throw new Error("Only one console address can be given (got " + options.host + " and " + arg + ")");
        }

        options.host = arg;
    }

    return options;
}

/**
 * Read the whole local set and verify it against the marker's files map
 * (when files.json's marker file is present). Throws on any missing file,
 * size drift, or hash drift — before the console is touched.
 */
function verifyLocalSet(filesDir, spec) {
    let marker = null;
    const markerName = spec.marker || "persist.json";
    const markerPath = path.join(filesDir, markerName);

    if (fs.existsSync(markerPath)) {
        marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    } else {
        console.log("[!] no marker at " + markerName + " - skipping the pre-send fingerprint check");
    }

    for (const entry of spec.files) {
        const local = path.join(filesDir, entry.local);

        if (!fs.existsSync(local)) {
            throw new Error("local file missing: " + local +
                " - the persist set is incomplete; rebuild it (npm run persist:build)");
        }

        const bytes = fs.readFileSync(local);
        const pinned = marker && marker.files ? marker.files[entry.save] : undefined;

        if (pinned && bytes.length !== pinned.bytes) {
            throw new Error(entry.local + " is " + bytes.length + " B but persist.json pins " +
                pinned.bytes + " B - the set drifted from its build; rebuild it");
        }

        if (pinned && sha256(bytes) !== pinned.sha256) {
            throw new Error(entry.local + " does not match the sha256 persist.json pins - the set drifted; rebuild it");
        }
    }
}

/** world_installer wire frames: [u64 fnlen][fn][u64 dlen][data] per file, u64 0 end. */
function buildWire(filesDir, spec) {
    const parts = [];

    for (const entry of spec.files) {
        const saveBytes = Buffer.from(entry.save, "utf8");
        const data = fs.readFileSync(path.join(filesDir, entry.local));
        const fnLength = Buffer.alloc(8);

        fnLength.writeBigUInt64LE(BigInt(saveBytes.length));

        const dataLength = Buffer.alloc(8);

        dataLength.writeBigUInt64LE(BigInt(data.length));
        parts.push(fnLength, saveBytes, dataLength, data);
    }

    const terminator = Buffer.alloc(8);

    terminator.writeBigUInt64LE(0n);
    parts.push(terminator);

    return Buffer.concat(parts);
}

async function main() {
    const options = readArgs(process.argv.slice(2));

    if (options.host === "") {
        console.error(usage());
        process.exitCode = 1;
        return;
    }

    const scriptDir = path.dirname(fileURLToPath(import.meta.url));
    const filesPath = path.resolve(options.files || path.join(scriptDir, "files.json"));

    if (!fs.existsSync(filesPath)) {
        throw new Error("files.json not found: " + filesPath +
            " (the release ships it next to the script; from the repo use: npm run persist -- <console-ip>)");
    }

    const filesDir = path.dirname(filesPath);
    const spec = JSON.parse(fs.readFileSync(filesPath, "utf8"));
    const scriptPath = path.join(filesDir, spec.script);

    if (!fs.existsSync(scriptPath)) {
        throw new Error("deploy script missing: " + scriptPath);
    }

    verifyLocalSet(filesDir, spec);

    let deployBytes = fs.readFileSync(scriptPath);

    if (options.dryRun) {
        const parts = deployBytes.toString("utf8").split("const PUBLISH = true;");

        if (parts.length !== 2) {
            throw new Error("PUBLISH pattern not unique in the deploy script - rebuild the persist set");
        }

        deployBytes = Buffer.from(parts[0] + "const PUBLISH = false;" + parts[1], "utf8");
        console.log("[!] dry-run: the deploy receives + validates with ZERO writes and no commit");
    }

    console.log("[+] script: " + spec.script + " (" + deployBytes.length + " B)");

    for (const entry of spec.files) {
        const size = fs.statSync(path.join(filesDir, entry.local)).size;

        console.log("[+] file: " + entry.local + " -> " + entry.save + " (" + size + " B)");
    }

    // ---- 1. :9026 — send the deploy script ----
    const codeSocket = await connect(options.host, options.port, FIRST_LOG_TIMEOUT_MS).
        catch(error => {
            throw new Error("connect :" + options.port + " failed: " + error.message +
                " - is the bedROP Remote JS Loader running?");
        });

    // One collector owns the :9026 socket for the whole run: the first log
    // line gates the stream phase, and everything it ever receives is the
    // deploy log. No data is dropped between phases.
    const collector = {text: "", firstStatus: null, error: null};
    let firstResolve;
    let doneResolve;
    const firstPromise = new Promise(resolve => {
        firstResolve = resolve;
    });
    const donePromise = new Promise(resolve => {
        doneResolve = resolve;
    });
    const settleFirst = status => {
        if (collector.firstStatus === null) {
            collector.firstStatus = status;
            firstResolve(collector);
        }
    };

    codeSocket.on("data", chunk => {
        collector.text += chunk.toString("utf8");
        settleFirst("data");
    });
    codeSocket.on("close", () => {
        settleFirst("closed");
        doneResolve();
    });
    codeSocket.on("error", error => {
        collector.error = error;
        settleFirst("error");
        doneResolve();
    });

    const firstTimer = setTimeout(() => settleFirst("timeout"), FIRST_LOG_TIMEOUT_MS);

    codeSocket.end(deployBytes);
    console.log("[+] script sent to :" + options.port + ", waiting for the first log line...");

    // ---- 2. first log line = script started (also catches payload errors) ----
    const first = await firstPromise;

    clearTimeout(firstTimer);

    if (first.text !== "") {
        process.stdout.write(first.text);
    }

    if (first.text.includes("Error in payload") || first.text.includes("EXCEPTION")) {
        throw new Error("the runner reported a payload error before streaming - aborting (no files sent)");
    }

    if (first.firstStatus === "closed" || first.firstStatus === "error") {
        throw new Error(":" + options.port + " closed without a usable log line (" +
            (collector.error ? collector.error.message : first.firstStatus) + ")");
    }

    if (first.firstStatus === "timeout") {
        console.log("[!] first-log read timed out - assuming a network recycle; proceeding to :" + options.dataPort);
    }

    // ---- 3. :9027 — stream the candidate files ----
    let dataSocket = null;
    const streamDeadline = Date.now() + STREAM_DEADLINE_MS;

    while (dataSocket === null) {
        try {
            dataSocket = await connect(options.host, options.dataPort, CONNECT_TIMEOUT_MS);
        } catch (error) {
            if (Date.now() > streamDeadline) {
                console.log("[-] :" + options.dataPort + " never opened within " +
                    (STREAM_DEADLINE_MS / 1000) + "s (" + error.message +
                    ") - receiver not up? checking the console log anyway");
                break;
            }

            console.log("[+] :" + options.dataPort + " not up yet (" + error.message +
                "); retrying in " + (STREAM_RETRY_MS / 1000) + "s...");
            await sleep(STREAM_RETRY_MS);
        }
    }

    if (dataSocket !== null) {
        dataSocket.on("error", () => {
            // the console side owns the lifecycle; its log lands on :9026
        });

        try {
            await new Promise((resolve, reject) => {
                dataSocket.end(buildWire(filesDir, spec), error => {
                    if (error) {
                        reject(error);
                    } else {
                        resolve();
                    }
                });
            });
            console.log("[+] all files streamed; reading the deploy log...");
        } catch (error) {
            console.log("[-] streaming failed: " + error.message +
                " - reading the deploy log anyway (the receiver will report its side)");
        }
    }

    // ---- 4. the deploy log stream ----
    const logTimer = setTimeout(() => {
        codeSocket.destroy();
    }, LOG_TIMEOUT_MS);

    await donePromise;
    clearTimeout(logTimer);

    if (collector.text !== first.text) {
        process.stdout.write(collector.text.slice(first.text.length));
    }

    if (options.log !== "") {
        fs.writeFileSync(path.resolve(options.log), collector.text);
        console.log("[+] console log written to " + path.resolve(options.log));
    }

    if (collector.text.includes("=== committed")) {
        console.log("[+] deploy committed - fully restart Minecraft now (subpack slider changes need a full close + reopen)");
        process.exitCode = 0;
    } else if (collector.text.includes("=== DRY RUN")) {
        console.log("[+] dry run complete - candidate validated, zero writes");
        process.exitCode = 0;
    } else if (collector.text.includes("DEPLOY ERROR")) {
        console.error("[-] deploy reported an error - see the log above; unless '=== committed' appeared, the save is unchanged");
        process.exitCode = 1;
    } else {
        console.error("[-] no deploy verdict in the log - check the console screen; the save may be unchanged");
        process.exitCode = 1;
    }
}

main().catch(error => {
    console.error("[-] " + error.message);
    process.exitCode = 1;
});