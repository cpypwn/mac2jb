/*
 * Host-side test for the kaiHEN bridge's gate paths: the retained-session
 * reshape and the two fail-soft early returns. The bridge's imports only read
 * globalThis.__CIVSWITCH_CORE_API__ at load time (runtime.mjs throws when it
 * is absent) and touch the rest of the API at call time, so a minimal log
 * mock is enough to exercise every path that returns before the SD read.
 */

import assert from "node:assert/strict";

const logs = [];

globalThis.__CIVSWITCH_CORE_API__ = {log: async msg => {
    logs.push(msg);
}};

const {retainedKaihenState, runKaihenBridge} = await import("../src/kaihen-bridge.mjs");

/* No promotion output at all: null, not a throw. */
assert.equal(retainedKaihenState(), null);

/* Snapshot without an endpoint (stopped run, proof-only build): null. */
globalThis.fsMemory = {candidateHandle: 1, storageSize: 0};

assert.equal(retainedKaihenState(), null);

/* Session bucket missing (or handle-less): null. */
globalThis.fsMemory = {endpoint: {}, candidateHandle: 1, storageSize: 0};

assert.equal(retainedKaihenState(), null);

globalThis.fspSrv = {rootObj: 2};

assert.equal(retainedKaihenState(), null);

/* Complete handoff: every field passes through to the ledger shape. */
const memory = {endpoint: {handle: 9}, candidateHandle: 3, storageSize: 4096,
    domainLayout: {}, identityObjects: [{name: "root", pid: 777}]};

globalThis.fsMemory = memory;
globalThis.fspSrv = {handle: 5, rootObj: 2};

assert.deepEqual(retainedKaihenState(), {
    domainSession: {handle: 5, rootObj: 2},
    candidateHandle: 3,
    storageSize: 4096,
    endpoint: memory.endpoint,
    domainLayout: memory.domainLayout,
    identityObjects: memory.identityObjects
});

/* Bridge, no session: verdict log, false, nothing published. */
delete globalThis.fsMemory;
delete globalThis.fspSrv;

assert.equal(await runKaihenBridge(), false);
assert.ok(logs.some(m => m.includes("did not retain a session")),
          "no-session verdict logged");
assert.equal(globalThis.fsKaihen, undefined, "ledger untouched");

/* Bridge, session but no identityObjects: fail fast, ledger untouched. */
globalThis.fsMemory = {endpoint: {}, candidateHandle: 1, storageSize: 0};
globalThis.fspSrv = {handle: 5, rootObj: 2};

assert.equal(await runKaihenBridge(), false);
assert.ok(logs.some(m => m.includes("identityObjects")),
          "identityObjects fail-fast logged");
assert.equal(globalThis.fsKaihen, undefined, "ledger untouched");

console.log("bridge gate paths ok");