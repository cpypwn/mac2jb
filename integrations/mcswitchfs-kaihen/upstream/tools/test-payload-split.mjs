/*
 * Host-side test for the copy-payload split. The console is the only place the path is
 * normalised, so this test checks what the payload builder decides: how many fragments carry
 * real bytes, and what the unused ones send so they cannot append stale data to the path.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import {ROOT} from "./bundle.mjs";

const SLOT = 0x800;
const HDR = [0x50, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];

const descriptors = [];
const memory = new Map();

const context = vm.createContext({
    write8: (address, value) => memory.set(Number(address), Number(value)),
    /* The mock keeps a byte map, so a 64-bit write lands exactly like its eight single bytes. */
    write64: (address, value) => {
        const base = Number(address);
        const word = BigInt(value);

        for (let i = 0; i < 8; i++) {
            memory.set(base + i, Number((word >> BigInt(i * 8)) & 0xFFn));
        }
    },
    writeXDesc: (packet, offset, buffer, length) => descriptors.push({packet, offset, buffer, length}),
    BigInt,
    Number,
    Math,
    Array
});

const waveSource = fs.readFileSync(`${ROOT}/src/core/helpers/wave.mjs`, "utf8");
const payloadFunctions = [
    "isValidMarkerRange",
    "buildCopyPayloadPieces",
    "payloadWordAt",
    "writePieceToBuffer",
    "configurePayload"
].map(name => waveSource.match(new RegExp("function " + name + "[\\s\\S]*?\\n}"))[0]);

vm.runInThisContext(fs.readFileSync(`${ROOT}/src/core/analysis/bytes.js`, "utf8"));
context.AnalysisBytes = globalThis.AnalysisBytes;
vm.runInContext(payloadFunctions.join("\n") +
                "\nthis.configurePayload = configurePayload;",
                context
);

function makeInput({payloadBytes, markerOffset}) {
    descriptors.length = 0;

    return {
        config: {SLOT_SIZE: SLOT, PAYLOAD_BYTES: payloadBytes},
        REQ: Array.from({length: 13}, (_, index) => 0x1000 * (index + 1)),
        fragmentBufs: [0x2000n, 0x3000n, 0x4000n, 0x5000n],
        triggerBuf: 0x1000n,
        markerOffset
    };
}

/* A full payload: every fragment carries a real 0x800 piece. */
const full = context.configurePayload(HDR, makeInput({payloadBytes: 0x2800, markerOffset: 0x2340}));
assert.equal(full.configured, true);
assert.deepEqual(descriptors.map(entry => entry.length), [0x800, 0x800, 0x800, 0x800]);

/* Two pieces: the first fragment carries the rest, the other three send one filler byte. */
const two = context.configurePayload(HDR, makeInput({payloadBytes: 0x1000, markerOffset: 0x340}));
assert.equal(two.configured, true);
assert.deepEqual(descriptors.map(entry => entry.length), [0x800, 1, 1, 1]);
/* Unused fragments point at their own buffer, never at the live piece. */
assert.deepEqual(descriptors.slice(1).map(entry => entry.buffer), [0x3000n, 0x4000n, 0x5000n]);

/* Three pieces: two real and two filler. */
const three = context.configurePayload(HDR, makeInput({payloadBytes: 0x1800, markerOffset: 0x340}));
assert.equal(three.configured, true);
assert.deepEqual(descriptors.map(entry => entry.length), [0x800, 0x800, 1, 1]);

/* Without a fixed length the payload ends at the terminator, so the last piece is partial. */
const natural = context.configurePayload(HDR, makeInput({payloadBytes: 0, markerOffset: 0x2340}));
assert.equal(natural.configured, true);
assert.deepEqual(descriptors.map(entry => entry.length), [0x800, 0x800, 0x800, 0x349]);

/* An unaligned fixed length is refused rather than rounded. */
const unaligned = context.configurePayload(HDR, makeInput({payloadBytes: 0x900, markerOffset: 0x340}));
assert.equal(unaligned.configured, false);
assert.equal(unaligned.error, "payload-bytes-not-aligned");

console.log("copy payload split tests passed");
