/*
 * Host-side test for the session wrapper's run verdict. The wrapper stops a bench at the first run
 * that is not proven reusable, so a wrong verdict either wastes a boot on a dead console or hides
 * a payload that threw. The logs below are synthetic, shaped after real ones in logs/.
 */

import assert from "node:assert/strict";
import {judgeRun, logTail, resolveEntry} from "./session.mjs";

const DEFAULT_CLEAN = /Cleanup complete|STATE IS SAFE TO RESTART/;

function judge(log, pattern = DEFAULT_CLEAN) {
    return judgeRun(log, pattern);
}

/* The production entry prints the cleanup line after every attempt; the loader closes the run. */
assert.deepEqual(judge("[09:18:22.101] Cleanup complete (handlesClosed=27/27).\n" +
                       "[09:18:22.900] Log display done\n" +
                       "[09:18:22.901] Executed successfully\n"),
                 {clean: true, verdict: "clean"});

/* Early stop with nothing dirty left: the payload's own verdict that a restart is safe. */
assert.deepEqual(judge("[09:18:22.101] STATE IS SAFE TO RESTART (no dirty entry remains) - a normal shutdown is not forced to a hard reboot.\n" +
                       "[09:18:22.901] Executed successfully\n"),
                 {clean: true, verdict: "clean"});

/*
 * The case the marker alone gets wrong: the console froze on attempt 3, and the log still carries
 * the cleanup lines of attempts 1 and 2. Shape taken from logs/20261205-195812-288Z.log.
 */
assert.deepEqual(judge("[09:18:20.101] Cleanup complete (handlesClosed=27/27).\n" +
                       "[09:18:21.101] Cleanup complete (handlesClosed=17/17).\n" +
                       "[09:18:21.500] Trigger delay: 0µs after the guard signal.\n" +
                       "[09:18:21.501] Preparing file-system access and save data...\n"),
                 {clean: false, verdict: "no loader end"});

/* The loader prints "Executed successfully" even after a caught payload error. The error wins. */
const threwLate = "[09:18:22.101] Cleanup complete (handlesClosed=17/17).\n" +
    "[09:18:22.200] PAYLOAD ERROR: me is not a function\n" +
    "TypeError: me is not a function\n" +
    "[09:18:22.900] Executed successfully\n";
assert.deepEqual(judge(threwLate), {clean: false, verdict: "payload error"});

/* The loader's own line proves nothing on its own. */
assert.deepEqual(judge("Executing payload...\nExecuted successfully\n"),
                 {clean: false, verdict: "no clean marker"});

/* The console went away mid-run: the tool's own timeout line, with no payload verdict. */
assert.deepEqual(judge("Sweeping the grid: f=0 commit launched=1\nreceive timeout\n"),
                 {clean: false, verdict: "no answer"});

/* The console never came back: --wait-ready gave up, so nothing was sent. */
assert.deepEqual(judge("[09:18:22.101] -- deadline reached with no loader, nothing was sent --\n"),
                 {clean: false, verdict: "no loader"});

/* A probe that never prints the cleanup line gets its own marker, and the loader still ends it. */
assert.deepEqual(judge("RESULT: free list held 12-18 slots\nCleanup complete.\nExecuted successfully\n",
                       /RESULT: free list/),
                 {clean: true, verdict: "clean"});

/* No log file at all: the run cannot be judged, so the chain stops. */
assert.deepEqual(judge(null), {clean: false, verdict: "no log"});

/* The manifest reads cleanly: timestamps stripped, blanks dropped, last three lines kept. */
assert.deepEqual(logTail([
    "[09:18:22.101] Preparing workers...",
    "[09:18:22.102]",
    "[09:18:22.103] Workers are ready.",
    "[09:18:22.104] WAVE STATE: step=pin wave=1",
    "[09:18:22.105] Cleanup complete (handlesClosed=27/27).",
    ""
].join("\n")), [
    "Workers are ready.",
    "WAVE STATE: step=pin wave=1",
    "Cleanup complete (handlesClosed=27/27)."
]);

assert.deepEqual(logTail(""), []);

/*
 * The operator types a bare example name, and this repository ships both extensions: the bare
 * name has to reach the real file before anything is sent, or a doc example costs a boot.
 */
assert.equal(resolveEntry("probe-freelist"), "examples/probe-freelist.js");
assert.equal(resolveEntry("heap-sampler"), "examples/heap-sampler.mjs");
assert.equal(resolveEntry("examples/user-storage.mjs"), "examples/user-storage.mjs");
assert.equal(resolveEntry(""), "");
assert.throws(() => resolveEntry("no-such-entry"), /Entry not found/);

console.log("session verdict: ok");
