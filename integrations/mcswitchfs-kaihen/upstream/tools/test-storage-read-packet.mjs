/* Host-side encoding test for the shared IStorage::Read packet builder. */

import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../src/core/ipc/storage.js", import.meta.url), "utf8");
const helperSource = source.match(/function prepareIpcStorageReadPacket\([\s\S]*?\n}/)?.[0];
assert.ok(helperSource, "IStorage::Read packet helper was not found");

const writes = new Map();
const context = vm.createContext({
    prepPacket: (...args) => writes.set("prep", args),
    write32: (address, value) => writes.set(Number(address), value),
    write64: (address, value) => writes.set(Number(address), value)
});
vm.runInContext(helperSource + "\nthis.prepareIpcStorageReadPacket = prepareIpcStorageReadPacket;", context);

const packet = 0x1000n;
const output = 0x123456789abn;
context.prepareIpcStorageReadPacket(packet, 0x2345, 0x6789, output);

const prep = writes.get("prep");
assert.equal(prep[0], packet);
assert.equal(prep[1], (4 | (1 << 24)) >>> 0);
assert.equal(prep[2], 0x0C);
assert.equal(prep[3].length, 0);
assert.equal(writes.get(0x1008), 0x6789n);
assert.equal(writes.get(0x100c), 0x456789abn);
assert.equal(writes.get(0x1010), BigInt((1 | (0x2 << 2) | (0x3 << 28)) >>> 0));
assert.equal(writes.get(0x1020), 0x49434653n);
assert.equal(writes.get(0x1028), 0n);
assert.equal(writes.get(0x1030), 0x2345n);
assert.equal(writes.get(0x1038), 0x6789n);
