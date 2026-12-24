/* Host-side checks for recovery of a stale /hole before a new exploit attempt. */

import assert from "node:assert/strict";

const calls = [];
let entryTypes = [];
let deleteResult = {transport: 0, result: 0};
let commitResult = {transport: 0, result: 0};

globalThis.__CIVSWITCH_CORE_API__ = {
    hex32: value => "0x" + (Number(value) >>> 0).toString(16).padStart(8, "0"),
    ipcGetEntryType: (handle, path) => {
        calls.push(["entry", handle, path]);
        return entryTypes.shift();
    },
    ipcDeleteDirectoryRecursivelyChecked: (handle, path) => {
        calls.push(["delete", handle, path]);
        return deleteResult;
    },
    ipcCommitChecked: handle => {
        calls.push(["commit", handle]);
        return commitResult;
    }
};

globalThis.log = () => {};

const {recoverStaleScratchTree} = await import("../src/core/steps/setup.mjs");

// A fresh save needs no recovery IPC beyond the initial absence check.
calls.length = 0;
entryTypes = [{error: 0x202, type: -1}];
assert.deepEqual(recoverStaleScratchTree(0x10, "/hole"), {ok: true, removed: false});
assert.deepEqual(calls, [["entry", 0x10, "/hole"]]);

// A stale directory is removed, committed, and checked absent before setup continues.
calls.length = 0;
entryTypes = [{error: 0, type: 0}, {error: 0x202, type: -1}];
assert.deepEqual(recoverStaleScratchTree(0x10, "/hole"), {ok: true, removed: true});
assert.deepEqual(calls, [
    ["entry", 0x10, "/hole"],
    ["delete", 0x10, "/hole"],
    ["commit", 0x10],
    ["entry", 0x10, "/hole"]
]);

// Never delete a non-directory or claim recovery when the commit cannot be proved.
calls.length = 0;
entryTypes = [{error: 0, type: 1}];
assert.equal(recoverStaleScratchTree(0x10, "/hole").failureReason,
             "scratch-path-is-not-a-directory");
assert.deepEqual(calls, [["entry", 0x10, "/hole"]]);

calls.length = 0;
entryTypes = [{error: 0, type: 0}];
commitResult = {transport: 0, result: 0x123};
assert.equal(recoverStaleScratchTree(0x10, "/hole").failureReason,
             "stale-scratch-commit-failed");
assert.deepEqual(calls, [["entry", 0x10, "/hole"], ["delete", 0x10, "/hole"], ["commit", 0x10]]);

deleteResult = {transport: 0, result: 0x456};
calls.length = 0;
entryTypes = [{error: 0, type: 0}];
assert.equal(recoverStaleScratchTree(0x10, "/hole").failureReason,
             "stale-scratch-delete-failed");
assert.deepEqual(calls, [["entry", 0x10, "/hole"], ["delete", 0x10, "/hole"]]);

// A successful delete and commit still fail closed if /hole remains visible.
deleteResult = {transport: 0, result: 0};
commitResult = {transport: 0, result: 0};
calls.length = 0;
entryTypes = [{error: 0, type: 0}, {error: 0, type: 0}];
assert.equal(recoverStaleScratchTree(0x10, "/hole").failureReason,
             "stale-scratch-absence-unverified");
assert.deepEqual(calls, [
    ["entry", 0x10, "/hole"],
    ["delete", 0x10, "/hole"],
    ["commit", 0x10],
    ["entry", 0x10, "/hole"]
]);

console.log("stale scratch recovery: all checks passed");
