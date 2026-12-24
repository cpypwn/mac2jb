/*
 * Host-side test for the normal/verbose log split.
 *
 * The console is the only place the waves run, so this test pins the two contracts a log
 * parser depends on: the normal cache-install and readback prefixes, and the verbose lines
 * that still carry the bytes, slots and failure histogram. It also checks the frame contract
 * of logMilestone and proves at the source level that every awaited verboseLog sits behind
 * an isVerboseLogging guard, so normal mode pays no hidden microtask for a line it drops.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as acorn from "acorn";
import {ROOT} from "./bundle.mjs";

import {
    formatAliasInstallResult,
    formatAliasPrefixProbe,
    formatAliasReadbackVerdict,
    formatAliasResult,
    formatClassPageBurstSummary,
    formatPromotionPidSummary,
    formatPromotionResult,
    formatPromotionUserTestSummary,
    formatRunFailureSummary,
    formatStorageReadProtocol
} from "../src/core/log-format.mjs";
import {
    isVerboseLogging,
    log,
    logMilestone,
    setVerboseLogging,
    verboseLog
} from "../src/core/logger.mjs";

// ----- normal mode: one install result, one readback verdict -----

/* A successful copy plan is not proof of an alias: the readback line carries that verdict. */
const installed = formatAliasInstallResult({
    aliasInstalled: true,
    copyStepsCompleted: 7,
    copyStepsExpected: 7,
    copyWavesTotal: 5
});

assert.equal(installed, "");

assert.equal(formatAliasInstallResult({
    aliasInstalled: true,
    copyStepsCompleted: 0,
    copyStepsExpected: 0,
    copyWavesTotal: 0
}), "", "a successful zero-step plan stays silent too");

const rejected = formatAliasInstallResult({
    aliasInstalled: false,
    copyStepsCompleted: 3,
    copyStepsExpected: 7,
    copyWavesTotal: 9,
    copyFailureReason: "window-not-qualified"
});

assert.equal(rejected, "Cache alias rejected · 3/7 steps · 9 total copy waves · reason=window not qualified.");

/* The verbose line names the copy plan, and the parser reads both its prefix and the archived one. */
const COPY_PLAN_PREFIX = /^(?:Cache copy plan complete|Cache alias installed) · (\d+)\/(\d+) steps · (\d+) total copy waves/;
const copyPlan = formatAliasResult({
    aliasInstalled: true,
    copyStepsCompleted: 7,
    copyStepsExpected: 7,
    copyWavesTotal: 5
});

assert.equal(copyPlan, "Cache copy plan complete · 7/7 steps · 5 total copy waves.");
assert.deepEqual(COPY_PLAN_PREFIX.exec(copyPlan).slice(1), ["7", "7", "5"]);
assert.deepEqual(COPY_PLAN_PREFIX.exec("Cache alias installed · 0/0 steps · 0 total copy waves.").slice(1),
                 ["0", "0", "0"], "archived logs keep their copy-wave cost");

assert.equal(formatAliasReadbackVerdict({state: "aliased"}),
             "CACHE ALIAS CONFIRMED: READBACK MATCHED THE COPIED DATA.");
assert.equal(formatAliasReadbackVerdict({state: "original"}),
             "Cache alias not confirmed: readback matched the original data.");
assert.equal(formatAliasReadbackVerdict({state: "displaced"}), "Cache alias readback=displaced");
assert.equal(formatAliasReadbackVerdict({state: "unavailable"}), "Cache alias readback=failed");

// ----- run failure summary: one aggregate line, never success or a stop -----

assert.equal(formatRunFailureSummary({aliasAttempts: 6, aliasOriginal: 6},
                                     {aliasAttempted: true, aliasReadbackState: "original"},
                                     6
), "Run failed after 6 attempts · alias readbacks: original=6 · memory address: not reached.");

assert.equal(formatRunFailureSummary({aliasAttempts: 2, aliasConfirmed: 1, aliasReadbackFailed: 1,
    addressAttempts: 1, addressQualified: 0},
                                     {aliasAttempted: true, aliasReadbackState: "aliased", addressAttempted: true,
                                         addressQualified: false, addressFailureReason: "no-valid-plan"},
                                     2
), "Run failed after 2 attempts · alias readbacks: aliased=1 failed=1 · memory address: not verified in 0/1 checks (no valid plan).");

assert.equal(formatRunFailureSummary({aliasAttempts: 3, aliasConfirmed: 1, aliasOriginal: 2,
    addressAttempts: 1, addressQualified: 1, pidPromotionVerified: 1},
                                     {aliasAttempted: true, aliasReadbackState: "aliased", addressAttempted: true,
                                         addressQualified: true, pidPromotionVerified: true, permissionProven: false},
                                     3
), "Run failed after 3 attempts · alias readbacks: aliased=1 original=2 · memory address: verified in 1/1 checks · " +
    "PID promotion verified, user storage access not verified.");

/*
 * The aggregate holds an earlier qualified address and PID even when the last attempt stops
 * before the address stage: the last-attempt fields alone would report "not reached".
 */
assert.equal(formatRunFailureSummary({aliasAttempts: 2, aliasConfirmed: 2, addressAttempts: 2,
    addressQualified: 1, pidPromotionVerified: 1},
                                     {aliasAttempted: true, aliasReadbackState: "aliased", addressAttempted: false},
                                     2
), "Run failed after 2 attempts · alias readbacks: aliased=2 · memory address: verified in 1/2 checks · " +
    "PID promotion verified, user storage access not verified.");

assert.equal(formatRunFailureSummary({aliasAttempts: 2},
                                     {aliasAttempted: true, aliasReadbackState: null, addressAttempted: false},
                                     2
), "Run failed after 2 attempts · alias readbacks: not completed · memory address: not reached.");

assert.equal(formatRunFailureSummary({aliasAttempts: 2},
                                     {aliasAttempted: false, aliasReadbackState: null, addressAttempted: false},
                                     2
), "Run failed after 2 attempts · alias readbacks: not reached · memory address: not reached.");

assert.equal(formatRunFailureSummary({aliasAttempts: 1}, {permissionProven: true}, 1), "");
assert.equal(formatRunFailureSummary({aliasAttempts: 1}, {stoppedByUser: true}, 1), "");
assert.equal(formatRunFailureSummary({aliasAttempts: 0}, null, 0), "");

// ----- class-page burst: one normal summary, silent on a partial alignment -----

assert.equal(formatClassPageBurstSummary(0, 0), "CLASS PAGE: target=0 · no burst requested.");
assert.equal(formatClassPageBurstSummary(2, 2), "CLASS PAGE: burst aligned · pages=2.");
assert.equal(formatClassPageBurstSummary(2, 1), "",
             "a partial alignment keeps its own refusal line");

// ----- verbose mode still carries the details normal mode drops -----

const verboseAlias = formatAliasResult({
    aliasInstalled: false,
    copyStepsCompleted: 3,
    copyStepsExpected: 7,
    copyWavesTotal: 9,
    workerStateSafe: true,
    copyFailureCounts: {"window-not-qualified": 6},
    copyFailureReason: "window-not-qualified",
    copyStepFailures: [{step: 4, reason: "window-not-qualified", attempts: 5}]
});

assert.match(verboseAlias, /^Cache copy plan rejected · 3\/7 steps · 9 total copy waves/);
assert.match(verboseAlias, /most frequent rejection=window not qualified/);
assert.match(verboseAlias, /frequent failures=window not qualified 6/);
assert.match(verboseAlias, /failed steps=4 \(window not qualified, 5 tries\)/);

assert.match(formatAliasPrefixProbe({
    found: true, block: 3, scanned: 4, blocks: 10, offset: 0x2410,
    delta: 0xd0, descriptors: 1, bytes: "000040010000000041414141414141410100"
}), /bytes=000040010000000041414141414141410100/);
assert.match(formatStorageReadProtocol({
    attempts: 2, replies: 1, sfco: 0, missing: 1, transport: 1,
    lastHandle: 0x2b, lastOffset: 0x1400000, lastSize: 16, lastMagic: 0x49434653
}), /magic=0x49434653/);

// ----- promotion: PID and User summaries are separate, the verdict comes last -----

assert.equal(formatPromotionPidSummary({promoted: true}, true), "PID fields: verified.");
assert.equal(formatPromotionPidSummary({promoted: false}, true), "PID fields: not verified.");
assert.equal(formatPromotionPidSummary({}, false), "PID fields: not verified (promotion not attempted).");

assert.equal(formatPromotionUserTestSummary({promoted: true, userStorageTestPassed: true}, true),
             "User storage test: passed.");
assert.equal(formatPromotionUserTestSummary({promoted: true, userStorageTestPassed: false, openedUserFs: true}, true),
             "User storage test: failed.");
assert.equal(formatPromotionUserTestSummary({promoted: false}, true), "User storage test: not run.");
assert.equal(formatPromotionUserTestSummary({}, false), "User storage test: not run.");

const promotionDetail = formatPromotionResult({
    promotionAttempted: true,
    promotionRestored: true,
    promotionOutcome: {
        promoted: true,
        openedUserFs: true,
        listedUserRoot: true,
        listCount: 4,
        listTransport: 0,
        listResult: 0
    }
}, {
    addressReadVerified: true,
    rootStageVerified: true,
    verifiedIdentityTargets: {},
    addressPlan: {}
}, {domainSession: {}, candidateHandle: 1});

assert.match(promotionDetail, /PID fields verified/);
assert.match(promotionDetail, /root listing read\(4 entries\)/);

// ----- logMilestone: a real frame, not the paced promise -----

const originalLog = globalThis.log;
const originalVerbose = isVerboseLogging();

try {
    let frameCalls = 0;
    let releaseFrame;
    const frame = new Promise(resolve => {
        releaseFrame = resolve;
    });
    const lines = [];

    globalThis.log = message => {
        lines.push(message);
        return Promise.resolve();
    };
    globalThis.log.requestFrame = () => {
        frameCalls++;
        return frame;
    };

    let settled = false;
    const milestone = logMilestone("milestone").then(() => {
        settled = true;
    });

    await Promise.resolve();

    assert.equal(lines[0], "milestone");
    assert.equal(frameCalls, 1, "a milestone asks for a frame even when the write resolved");
    assert.equal(settled, false, "the milestone waits for that frame");

    releaseFrame();
    await milestone;
    assert.equal(settled, true);

    // An ordinary line never asks for a frame of its own.
    frameCalls = 0;
    await log("ordinary");
    assert.equal(frameCalls, 0);

    // Overlay off, or a dead frame loop, exposes no hook: the milestone pays no frame.
    globalThis.log.requestFrame = null;
    await logMilestone("no overlay");
    assert.equal(lines[lines.length - 1], "no overlay");
} finally {
    globalThis.log = originalLog;
    setVerboseLogging(originalVerbose);
}

// ----- verboseLog: silent in normal mode, visible in verbose mode -----

const sink = [];

globalThis.log = message => {
    sink.push(message);
    return Promise.resolve();
};

setVerboseLogging(false);
await verboseLog("hidden");
assert.deepEqual(sink, []);

setVerboseLogging(true);
await verboseLog("shown");
assert.deepEqual(sink, ["shown"]);

setVerboseLogging(false);
globalThis.log = originalLog;

// ----- source proof: every awaited verboseLog sits behind isVerboseLogging -----

function sourceFiles() {
    const files = [path.join(ROOT, "src", "core.js")];

    function walk(directory) {
        for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
            const full = path.join(directory, entry.name);

            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
                files.push(full);
            }
        }
    }

    walk(path.join(ROOT, "src", "core"));

    return files;
}

let awaited = 0;
const unguarded = [];

for (const file of sourceFiles()) {
    const source = fs.readFileSync(file, "utf8");

    if (!source.includes("await verboseLog")) {
        continue;
    }

    const ast = acorn.parse(source, {ecmaVersion: "latest", sourceType: "module"});

    function visit(node, ancestors) {
        if (!node || typeof node.type !== "string") {
            return;
        }

        if (node.type === "AwaitExpression" &&
            node.argument?.type === "CallExpression" &&
            node.argument.callee?.type === "Identifier" &&
            node.argument.callee.name === "verboseLog") {
            awaited++;

            const guarded = ancestors.some(ancestor =>
                ancestor.type === "IfStatement" &&
                source.slice(ancestor.test.start, ancestor.test.end).includes("isVerboseLogging"));

            if (!guarded) {
                unguarded.push(path.relative(ROOT, file) + ":" +
                    source.slice(0, node.start).split("\n").length);
            }
        }

        for (const [key, value] of Object.entries(node)) {
            if (["start", "end", "loc", "range"].includes(key)) {
                continue;
            }

            if (Array.isArray(value)) {
                for (const child of value) {
                    if (child && typeof child.type === "string") {
                        visit(child, ancestors.concat(node));
                    }
                }
            } else if (value && typeof value.type === "string") {
                visit(value, ancestors.concat(node));
            }
        }
    }

    visit(ast, []);
}

assert.ok(awaited > 0, "the scan found the guarded verbose calls");
assert.deepEqual(unguarded, [], "every awaited verboseLog is behind an isVerboseLogging guard");

// ----- source proof: the run summary is emitted once, after the loop, on the paced path -----

const coreSource = fs.readFileSync(path.join(ROOT, "src", "core.js"), "utf8");
const loopCall = coreSource.indexOf("await runAttemptLoop(");
const summaryCall = coreSource.indexOf("await logRunFailureSummary(");
const attemptStore = coreSource.indexOf("runControl.lastAttemptResult = result;");

assert.ok(loopCall >= 0, "run() calls the attempt loop");
assert.ok(summaryCall > loopCall, "the summary is emitted after the loop returns");
assert.equal((coreSource.match(/await logRunFailureSummary\(/g) || []).length, 1,
             "the run summary has exactly one emission point");
assert.ok(attemptStore > coreSource.indexOf("const result = await runTrackedAttempt"),
          "the loop stores the last attempt result");
assert.equal((coreSource.match(/runControl.lastAttemptResult = result;/g) || []).length, 1);

const summaryHelper = /async function logRunFailureSummary[\s\S]*?\n}\n/.exec(coreSource);

assert.ok(summaryHelper, "the summary helper exists");
assert.match(summaryHelper[0], /await log\(summary\)/, "the summary uses a paced log line");
assert.doesNotMatch(summaryHelper[0], /logMilestone/, "the summary adds no frame of its own");

console.log("Log split tests passed (" + awaited + " guarded verbose awaits).");
