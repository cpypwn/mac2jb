/*
 * Host-side test for the dirty address header guard in cleanup. Invalidating a dirty cache
 * entry flushes it instead of dropping it, and the signed address header points its block
 * at a RAM target: the cleanup has to refuse that path and ask for a hard reboot.
 */

import assert from "node:assert/strict";

const PRIME = "5000000000000000d046552801000000";
const ALIAS = "61df639c95ac6da473d636d2c17b888d";
const ipcCalls = [];
const logLines = [];
let invalidationError = 0x2f5a02;

globalThis.log = message => {
    logLines.push(message);
};

globalThis.__CIVSWITCH_CORE_API__ = {
    waitMs: () => Promise.resolve(),
    allocPage: () => 0x1000n,
    call_rop: () => {},
    closeHandle: () => {
        ipcCalls.push("close");
        return 0;
    },
    GADGET_MEMSET: 1n,
    hex32: value => "0x" + (Number(value) >>> 0).toString(16).padStart(8, "0"),
    ipcStorageGetSize: () => {
        ipcCalls.push("get-size");
        return {error: 0, size: 0x700000};
    },
    ipcStorageInvalidate: () => {
        ipcCalls.push("invalidate");
        return {error: invalidationError, transport: 0};
    },
    ipcStorageRead: () => {
        ipcCalls.push("read");
        return {error: 0};
    },
    openContentStorage: () => {
        ipcCalls.push("open");
        return 0x500;
    }
};

const {retireCandidateCacheAndClose} = await import("../src/core/steps/cleanup.mjs");
const {default: coreRuntime} = await import("../src/core/runtime.mjs");

function retire(addressCopy, helpers = {}, retireRetainedEndpoint = null) {
    return retireCandidateCacheAndClose({
        helpers,
        addressCopy: {
            config: {ALIAS_OFFSET: 0x1400000},
            aliasControlHex: ALIAS,
            primeHex: PRIME,
            retainedEndpointActive: false,
            ...addressCopy
        },
        candidateCacheNeedsRetirement: true,
        candidateHandle: 0x300,
        rootSession: 0x400,
        retireRetainedEndpoint,
        workerStateSafe: true
    });
}

// ----- a dirty address header: no invalidation, unsafe state, reboot required -----

ipcCalls.length = 0;
logLines.length = 0;
const dirty = await retire({addressHeaderDirty: true});

assert.equal(dirty.ok, false);
assert.equal(dirty.workerStateSafe, false);
assert.equal(dirty.workersQuiesced, true);
assert.equal(dirty.failureReason, "dirty-address-header-without-endpoint");
assert.equal(dirty.candidateHandle, 0x300);
assert.equal(dirty.candidateCacheRetired, false);
assert.deepEqual(ipcCalls, []);
assert.ok(logLines.some(line => line.includes("STATE IS UNSAFE")));
assert.ok(logLines.some(line => line.includes("hard reboot now")));

// ----- a clean alias whose invalidation fails: the path is unchanged -----

ipcCalls.length = 0;
logLines.length = 0;
const unconfirmed = await retire({addressHeaderDirty: false});

assert.deepEqual(ipcCalls, ["get-size", "invalidate"]);
assert.equal(unconfirmed.ok, true);
assert.equal(unconfirmed.workerStateSafe, true);
assert.equal(unconfirmed.failureReason, "candidate-cache-invalidation-unconfirmed");
assert.ok(logLines.some(line => line.includes("invalidation was not confirmed")));

// ----- a clean alias invalidated: the fresh-handle readback still runs -----

invalidationError = 0;
ipcCalls.length = 0;
const helpers = {
    readHexBytes: () => PRIME,
    inspectCandidateCacheAlias: () => ({state: "original", readbackHex: ALIAS})
};
const verified = await retire({addressHeaderDirty: false}, helpers);

assert.deepEqual(ipcCalls, ["get-size", "invalidate", "read", "close", "open", "read", "close"]);
assert.equal(verified.ok, true);
assert.equal(verified.candidateCacheRetired, true);
assert.equal(verified.failureReason, null);

// ----- A retained endpoint is retired through its callback before the candidate closes -----

ipcCalls.length = 0;
let retainedRetirementCalls = 0;
const retained = await retire({retainedEndpointActive: true}, {}, async () => {
    retainedRetirementCalls++;
    return {retired: true, addressCopy: {retainedEndpointActive: false}};
});

assert.equal(retained.ok, true);
assert.equal(retained.failureReason, undefined);
assert.equal(retainedRetirementCalls, 1);
assert.equal(retained.candidateCacheRetired, true);
assert.equal(retained.candidateHandle, 0);
assert.deepEqual(ipcCalls, ["close"]);

// The helpers path above is the one console cleanup uses; coreRuntime stays untouched.
assert.equal(typeof coreRuntime.ipcStorageInvalidate, "function");

console.log("cleanup dirty-header and retained-endpoint guards: all checks passed");
