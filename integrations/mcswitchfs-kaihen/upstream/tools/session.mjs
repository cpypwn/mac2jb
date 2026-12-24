/*
 * Run one entry several times in a row against a rebooting console, and record what each run did.
 * The operator reboots between runs; this tool waits for the loader with --wait-ready, so it can
 * be armed before the reboot and lands in the first seconds of the boot.
 *
 * Usage:
 *   npm run session -- --label <slug> <console-ip>
 *   npm run session -- --label <slug> --runs 3 --entry examples/probe-solver.mjs <console-ip>
 *   npm run session -- --label prime --grep "front@|readback=" 192.168.0.13
 *   npm run session -- --label carve --entry carve3 --clean-marker "CARVE4 done" <console-ip>
 *
 * This touches a real console, so it follows the repository rule: only on explicit request.
 *
 * Why a wrapper exists at all. A console that dies mid-run still answers nothing, and a session
 * that keeps sending to a dead console wastes the boot and can corrupt the next reading. The
 * chain therefore stops at the first run whose log carries no clean marker, and the run count
 * defaults to three: four runs on one boot froze the console once (WAVE-31).
 *
 * Every session writes two files, both under logs/:
 *   session-<label>-<stamp>.out   the tool output and the payload log of every run, in order
 *   session-<label>-<stamp>.json  a manifest: which log belongs to which run, how long it took,
 *                                 its verdict, its tail and the marker lines it matched
 * The per-run logs that --save-logs writes stay where they are, so a single run can be opened
 * alone. The label is the part that survives: `logs/20261211-091821-703Z.log` says when, never
 * why.
 */

import {spawnSync} from "node:child_process";
import {appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {ROOT} from "./bundle.mjs";

/*
 * The payload's own verdict that the console survived the run. The production entry prints
 * "Cleanup complete (<counts>)." after every attempt and "STATE IS SAFE TO RESTART ..." when it
 * stops early with nothing dirty left, so either line means the next run may be sent.
 */
const DEFAULT_CLEAN_MARKER = "Cleanup complete|STATE IS SAFE TO RESTART";
/*
 * What a run itself reports when it threw. The loader still prints "Executed successfully" after
 * a caught payload error, so the loader's own line cannot serve alone as the verdict.
 */
const PAYLOAD_ERROR_MARKER = "PAYLOAD ERROR";
/* The tool's own lines when the console stops answering mid-run. */
const TRANSPORT_ERROR_MARKER = "receive timeout|connection error";
/* --wait-ready gave up before sending: nothing reached the console, so nothing can be judged. */
const NO_LOADER_MARKER = "deadline reached with no loader";
/*
 * The loader writes this once the payload's eval returns. It is the only proof that the run ended
 * and the JS thread is still able to finish: a console that froze on attempt 3 already carries
 * "Cleanup complete" from attempts 1 and 2, so the marker alone reads a dead run as clean.
 */
const LOADER_END_MARKER = /^(Executed successfully|Log display done)$/;
const DEFAULT_RUNS = 3;
/* One run: 900 s waiting for the loader, 240 s of payload, and the build in front of both. */
const RUN_TIMEOUT_MS = 1_500_000;
const TIMESTAMP_PREFIX = /^\[\d{2}:\d{2}:\d{2}\.\d{3}\] /;

function formatStamp(date = new Date()) {
    const pad = (value, width = 2) => String(value).padStart(width, "0");

    return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
        `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

function usage() {
    return "Usage: npm run session -- --label <slug> [--runs N] [--entry <file|example>] [--grep <regex>] " +
        "[--clean-marker <regex>] [--run-timeout <seconds>] <console-ip>";
}

function parseArgs(args) {
    const options = {
        label: "",
        runs: DEFAULT_RUNS,
        entry: "",
        markers: "",
        cleanMarker: DEFAULT_CLEAN_MARKER,
        ip: "",
        relay: "",
        relayPort: "",
        runTimeoutMs: RUN_TIMEOUT_MS,
        help: false
    };
    const positional = [];

    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        const takeValue = () => {
            const value = args[++index];

            if (!value) {
                throw new Error("Missing value for " + arg);
            }

            return value;
        };

        if (arg === "--help" || arg === "-h") {
            options.help = true;
            continue;
        }

        if (arg === "--label") {
            options.label = takeValue();
            continue;
        }

        if (arg === "--runs") {
            options.runs = Number.parseInt(takeValue(), 10);
            continue;
        }

        if (arg === "--entry") {
            options.entry = takeValue();
            continue;
        }

        if (arg === "--grep") {
            options.markers = takeValue();
            continue;
        }

        if (arg === "--clean-marker") {
            options.cleanMarker = takeValue();
            continue;
        }

        if (arg === "--run-timeout") {
            /* Seconds. A smoke test of the chain itself, without waiting out a real boot. */
            options.runTimeoutMs = Number.parseInt(takeValue(), 10) * 1000;
            continue;
        }

        if (arg === "--relay") {
            options.relay = takeValue();
            continue;
        }

        if (arg === "--relay-port") {
            options.relayPort = takeValue();
            continue;
        }

        if (arg.startsWith("--")) {
            throw new Error("Unknown option " + arg);
        }

        positional.push(arg);
    }

    if (positional.length > 0) {
        options.ip = positional[0];
    }

    return options;
}

/*
 * `--entry` takes a path or a bare example name: `probe-freelist` means
 * `examples/probe-freelist.js`, which is what the operator types. Resolved once, before anything
 * is sent, so a typo cannot cost a boot. Examples carry both extensions in this repository, so
 * the bare name has to try both.
 */
export function resolveEntry(entry) {
    if (!entry) {
        return "";
    }

    if (existsSync(path.resolve(ROOT, entry))) {
        return entry;
    }

    const names = [entry];

    if (!/\.(mjs|js)$/.test(entry)) {
        names.push(entry + ".mjs", entry + ".js");
    }

    const candidates = names.map(name => path.join("examples", name));

    for (const candidate of candidates) {
        if (existsSync(path.resolve(ROOT, candidate))) {
            return candidate;
        }
    }

    throw new Error("Entry not found: " + entry + " (also tried " + candidates.join(", ") + ")");
}

/* Validate before touching anything: a typo must not cost a boot. */
function validate(options) {
    if (!options.ip) {
        throw new Error("Missing console IP. " + usage());
    }

    if (!Number.isInteger(options.runs) || options.runs < 1) {
        throw new Error("--runs must be a positive integer");
    }

    if (!Number.isInteger(options.runTimeoutMs) || options.runTimeoutMs < 1000) {
        throw new Error("--run-timeout must be a whole number of seconds");
    }

    if (!options.label) {
        throw new Error("--label is required: it records why the runs happened. " + usage());
    }

    if (!/^[a-z0-9][a-z0-9-]*$/.test(options.label)) {
        throw new Error("--label must be lowercase letters, digits and dashes");
    }

    /*
     * A relay run captures the payload's datagrams on the PC, never the line the loader writes
     * when the eval returns. Without that line no run can be judged ended, so a relay bench would
     * stop after its first run and report "no loader end" forever. Refusing says why.
     */
    if (options.relay || options.relayPort) {
        throw new Error("--relay cannot drive a session: the relay never carries the loader's end line, " +
            "so no run can be judged complete. Run the bench without the relay.");
    }

    for (const pattern of [options.cleanMarker, options.markers].filter(Boolean)) {
        try {
            new RegExp(pattern);
        } catch (error) {
            throw new Error("Invalid regular expression " + pattern + ": " + String(error?.message || error));
        }
    }

    options.entry = resolveEntry(options.entry);
}

function sendArgs(options) {
    const args = [path.join(ROOT, "tools", "send.mjs"), "--save-logs", "--wait-ready"];

    if (options.entry) {
        args.push("--entry", options.entry);
    }

    args.push(options.ip);

    return args;
}

/*
 * The tool prints the log path it wrote, so the mapping comes from the run itself and never from
 * a guess about which file is newest. Two runs can start inside the same second.
 */
function logPathFrom(output) {
    const match = /-- logs saved to (.+?) --/.exec(output);

    return match ? match[1].trim() : "";
}

function readLog(relativePath) {
    const absolute = path.resolve(ROOT, relativePath);

    if (!relativePath || !existsSync(absolute)) {
        return null;
    }

    return readFileSync(absolute, "utf8");
}

function logLines(log) {
    return log.split("\n")
        .map(line => line.replace(TIMESTAMP_PREFIX, "").trimEnd())
        .filter(line => line.length > 0);
}

function matchedMarkers(log, pattern) {
    if (!log || !pattern) {
        return [];
    }

    const compiled = new RegExp(pattern);

    return logLines(log).filter(line => compiled.test(line));
}

/* The last few payload lines: enough to see how a run ended without opening its log. */
export function logTail(log) {
    if (!log) {
        return [];
    }

    return logLines(log).slice(-3);
}

/*
 * A run is clean when the payload says the console is reusable, the loader confirms the run
 * returned, and neither the payload nor the transport reported a failure. The reasons stay
 * distinct in the manifest because they send the operator to different places: "no loader" and
 * "no answer" mean the console is gone, "no clean marker" means it survived but left a state
 * nobody vouched for.
 */
export function judgeRun(log, cleanPattern) {
    if (!log) {
        return {clean: false, verdict: "no log"};
    }

    if (new RegExp(NO_LOADER_MARKER).test(log)) {
        return {clean: false, verdict: "no loader"};
    }

    if (new RegExp(PAYLOAD_ERROR_MARKER).test(log)) {
        return {clean: false, verdict: "payload error"};
    }

    if (new RegExp(TRANSPORT_ERROR_MARKER).test(log)) {
        return {clean: false, verdict: "no answer"};
    }

    if (!cleanPattern.test(log)) {
        return {clean: false, verdict: "no clean marker"};
    }

    const ending = logLines(log).slice(-3).some(line => LOADER_END_MARKER.test(line));

    if (!ending) {
        return {clean: false, verdict: "no loader end"};
    }

    return {clean: true, verdict: "clean"};
}

function runOnce(options, index) {
    const startedAt = new Date();
    const result = spawnSync(process.execPath, sendArgs(options), {
        cwd: ROOT,
        encoding: "utf8",
        timeout: options.runTimeoutMs,
        maxBuffer: 32 * 1024 * 1024
    });
    const output = `${result.stdout || ""}${result.stderr || ""}`;
    const logPath = logPathFrom(output);
    const log = readLog(logPath);
    /* A killed run wrote no verdict of its own: the timeout is the verdict. */
    let judgement;

    if (result.error?.code === "ETIMEDOUT") {
        judgement = {clean: false, verdict: "run timeout"};
    } else {
        judgement = judgeRun(log, new RegExp(options.cleanMarker));
    }

    return {
        index: index,
        startedAt: startedAt.toISOString(),
        durationMs: Date.now() - startedAt.getTime(),
        exitCode: result.status,
        timedOut: result.error ? String(result.error.code || result.error.message) : "",
        logPath: logPath,
        clean: judgement.clean,
        verdict: judgement.verdict,
        markers: matchedMarkers(log, options.markers),
        tail: logTail(log),
        log: log || "",
        /* The tool output only: the payload log is in the run block, untouched. */
        output: output
    };
}

/*
 * One block per run: the tool's own output, then the payload's log stream. Keeping both in one
 * file is the point -- the per-run log stays where --save-logs put it, for a single run, and the
 * session file reads as the whole session without opening six files.
 */
function formatRunBlock(run) {
    const head = `\n===== run ${run.index} at ${run.startedAt} ` +
        `(${run.verdict}, ${run.logPath || "no log"}) =====\n`;

    if (!run.log) {
        return `${head}-- no payload log was written --\n${run.output}`;
    }

    return `${head}--- tool output ---\n${run.output}\n--- payload log ${run.logPath} ---\n` +
        `${run.log}${run.log.endsWith("\n") ? "" : "\n"}`;
}

function writeManifest(manifestPath, options, runs, outputPath) {
    /*
     * The log text lives in the .out file, not here: a manifest is for looking things up. Building
     * each entry by hand keeps that exclusion visible instead of hiding it in a delete.
     */
    const stripped = runs.map(run => ({
        index: run.index,
        startedAt: run.startedAt,
        durationMs: run.durationMs,
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        logPath: run.logPath,
        clean: run.clean,
        verdict: run.verdict,
        markers: run.markers,
        tail: run.tail
    }));

    writeFileSync(manifestPath, `${JSON.stringify({
        label: options.label,
        ip: options.ip,
        entry: options.entry || "(default)",
        cleanMarker: options.cleanMarker,
        markers: options.markers,
        runsRequested: options.runs,
        runsCompleted: runs.filter(run => run.clean).length,
        outputPath: path.relative(ROOT, outputPath),
        runs: stripped
    }, null, 4)}\n`, "utf8");
}

function summarize(runs) {
    console.log("\n-- session summary --");

    for (const run of runs) {
        console.log(`run ${run.index}: ${run.verdict}  ${run.logPath || "no log"}`);

        for (const line of run.tail) {
            console.log(`    ... ${line.slice(0, 180)}`);
        }

        for (const line of run.markers) {
            console.log(`    ${line.trim().slice(0, 180)}`);
        }
    }
}

function main() {
    const options = parseArgs(process.argv.slice(2));

    if (options.help) {
        console.log(usage());
        return;
    }

    validate(options);

    const logsDir = path.join(ROOT, "logs");

    mkdirSync(logsDir, {recursive: true});

    const stamp = formatStamp();
    const sessionBase = path.join(logsDir, `session-${options.label}-${stamp}`);
    const outputPath = `${sessionBase}.out`;
    const manifestPath = `${sessionBase}.json`;
    const runs = [];

    console.log(`-- session "${options.label}": ${options.runs} run(s) to ${options.ip} --`);

    for (let index = 1; index <= options.runs; index++) {
        console.log(`-- run ${index}/${options.runs} starting --`);

        const run = runOnce(options, index);

        runs.push(run);
        appendFileSync(outputPath, formatRunBlock(run), "utf8");
        console.log(`-- run ${index}: ${run.verdict} ` +
            `(${Math.round(run.durationMs / 1000)} s, ${run.logPath || "no log"}) --`);

        if (!run.clean) {
            console.log("-- the console is not proven reusable; the chain stops here --");
            break;
        }
    }

    writeManifest(manifestPath, options, runs, outputPath);
    summarize(runs);

    console.log(`\n-- wrote ${path.relative(ROOT, outputPath)} and ` +
        `${path.relative(ROOT, manifestPath)} --`);
}

/* Importing this file from a test must not run a session; only a direct call does. */
const invokedDirectly = Boolean(process.argv[1]) &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
    try {
        main();
    } catch (error) {
        console.error(String(error?.message || error));
        process.exitCode = 1;
    }
}
