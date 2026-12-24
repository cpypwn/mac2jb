import assert from "node:assert/strict";
import {createFspIdentityConfig, deriveMarkerOffset}
    from "../src/core/config.mjs";

let activeCapture = null;

globalThis.__CIVSWITCH_CORE_API__ = {
    write8(address, value) {
        activeCapture.bytes.set(address, Number(value));
    },
    /* The payload writer emits 64-bit words; split them back so the capture stays byte-keyed. */
    write64(address, value) {
        const word = BigInt(value);

        for (let i = 0; i < 8; i++) {
            activeCapture.bytes.set(address + BigInt(i),
                                    Number((word >> BigInt(i * 8)) & 0xFFn));
        }
    },
    writeXDesc(request, mode, buffer, length) {
        activeCapture.descriptors.push({request, mode, buffer, length});
    }
};

const {configurePayload} = await import("../src/core/helpers/wave.mjs");
const baseConfig = {...createFspIdentityConfig(), SPARE_PATH_ROLES: null};
const triggerBuf = 0x100000n;
const fragmentBufs = [0x200000n, 0x210000n, 0x220000n, 0x230000n];
const REQ = Array.from({length: 13}, (_, index) => 0x300000n + BigInt(index * 0x10000));
const tailBytes = [0xC2, 0x80, 0x02, 0x00];

/*
 * The schedule is the arm lever. Empty is the production default and runs the calibrated
 * marker on every attempt; an armed arm is a one-off experiment, so what this test guards is
 * the safety invariant rather than emptiness: every scheduled aim has to leave room for the
 * 18-byte header and its terminator inside the payload, and the shipped constant stays put.
 */
assert.ok(Array.isArray(baseConfig.MARKER_OFFSET_SCHEDULE));

/*
 * PAYLOAD_BYTES is a floor, not a ceiling: the payload grows past it when the marker needs
 * the room, so a scheduled aim above the floor is still valid. What the test pins is the hard
 * limit, the five 0x800 pieces the transport can carry.
 */
const MAXIMUM_PAYLOAD_BYTES = baseConfig.SLOT_SIZE * 5;

assert.ok(Number.isSafeInteger(baseConfig.PAYLOAD_BYTES) && baseConfig.PAYLOAD_BYTES > 0);
assert.equal(baseConfig.PAYLOAD_BYTES % baseConfig.SLOT_SIZE, 0,
             "a fixed length has to stay piece-aligned");
assert.ok(baseConfig.PAYLOAD_BYTES <= MAXIMUM_PAYLOAD_BYTES,
          "a fixed length cannot exceed the transport pieces");
assert.equal(baseConfig.MARKER_OFFSET, 0x2340);

for (const armed of baseConfig.MARKER_OFFSET_SCHEDULE) {
    assert.ok(Number.isSafeInteger(armed), "scheduled marker is not an integer");
    assert.ok(armed >= 4 && armed + 18 + 1 <= MAXIMUM_PAYLOAD_BYTES,
              "scheduled marker 0x" + armed.toString(16) + " leaves the payload window");
}

/*
 * Whatever PAYLOAD_BYTES is armed to, the production marker still fills all five pieces.
 * That is the transport geometry every calibrated distance was measured against.
 */
const productionConfig = {...baseConfig, PAYLOAD_BYTES: MAXIMUM_PAYLOAD_BYTES};
assert.equal("SWEEP_MODE" in baseConfig, false);
assert.equal("MARKER_OFFSET_SWEEP" in baseConfig, false);

// ----- helpers -----

/** Build one payload and keep the writes so the buffers can be read back in order. */
function buildPayload(markerOffset, config = productionConfig) {
    activeCapture = {bytes: new Map(), descriptors: []};

    const result = configurePayload(tailBytes, {config, markerOffset, REQ, fragmentBufs, triggerBuf});

    return {captured: activeCapture, result};
}

/** Rebuild the payload from the bytes the builder wrote, piece after piece. */
function readPayload(captured, length, config) {
    const bytes = [];

    for (let offset = 0; offset < length; offset++) {
        let address;

        if (offset < config.SLOT_SIZE) {
            address = triggerBuf + BigInt(offset);
        } else {
            const pieceIndex = Math.floor(offset / config.SLOT_SIZE);
            const pieceOffset = offset % config.SLOT_SIZE;

            address = fragmentBufs[pieceIndex - 1] + BigInt(pieceOffset);
        }

        assert.ok(captured.bytes.has(address), "missing payload byte at 0x" + offset.toString(16));
        bytes.push(captured.bytes.get(address));
    }

    return bytes;
}

function expectedDescriptors(payloadLength, config) {
    const descriptors = [];

    for (let piece = 1; piece * config.SLOT_SIZE < payloadLength; piece++) {
        descriptors.push({
            request: REQ[piece + 1],
            mode: 8,
            buffer: fragmentBufs[piece - 1],
            length: Math.min(config.SLOT_SIZE, payloadLength - piece * config.SLOT_SIZE)
        });
    }

    return descriptors;
}

// ----- the production offset reproduces the calibrated payload -----

{
    const markerOffset = baseConfig.MARKER_OFFSET;
    const {captured, result} = buildPayload(markerOffset);
    const payloadLength = markerOffset + tailBytes.length + 1;

    assert.equal(result.configured, true);

    const payload = readPayload(captured, payloadLength, productionConfig);

    assert.deepEqual(payload.slice(0, 4), [0x2F, 0x2E, 0x2E, 0x5C]);
    assert.deepEqual(payload.slice(markerOffset, markerOffset + tailBytes.length), tailBytes);
    assert.equal(payload[payload.length - 1], 0);
    assert.deepEqual(captured.descriptors,
                     expectedDescriptors(Math.max(payloadLength, productionConfig.PAYLOAD_BYTES),
                                         productionConfig));
}

// ----- a natural payload drops one transport piece per 0x800 -----

{
    /* PAYLOAD_BYTES = 0 keeps the natural length; the shipped config pads instead. */
    const config = {...baseConfig, PAYLOAD_BYTES: 0};
    const markerOffset = 0x1740;
    const {captured, result} = buildPayload(markerOffset, config);

    assert.equal(result.configured, true);

    const payloadLength = markerOffset + tailBytes.length + 1;
    const payload = readPayload(captured, payloadLength, config);

    assert.deepEqual(payload.slice(markerOffset, payloadLength), tailBytes.concat([0]));
    /*
     * Every fragment role is always armed: the ones the path does not reach send a single
     * filler byte instead of their setup descriptor, so the role list never changes shape.
     */
    assert.equal(captured.descriptors.length, 4);
    assert.deepEqual(captured.descriptors.slice(2).map(entry => entry.length), [1, 1],
                     "unused fragments carry one filler byte");
}

// ----- a fixed payload holds the transport geometry at any marker -----

{
    const config = {...baseConfig, PAYLOAD_BYTES: 0x2800};
    const markerOffset = 0x1740;
    const {captured, result} = buildPayload(markerOffset, config);

    assert.equal(result.configured, true);

    const payload = readPayload(captured, config.PAYLOAD_BYTES, config);
    const tailEnd = markerOffset + tailBytes.length;

    assert.deepEqual(payload.slice(markerOffset, tailEnd), tailBytes);
    assert.equal(payload[tailEnd], 0, "the terminator stays right after the tail");
    assert.equal(payload[tailEnd + 1], 0x42, "filler behind the terminator is inert");
    assert.equal(payload[payload.length - 1], 0x42);
    assert.deepEqual(captured.descriptors, expectedDescriptors(config.PAYLOAD_BYTES, config));
    assert.equal(captured.descriptors.length, 4, "every piece is armed whatever the marker");

    for (const descriptor of captured.descriptors) {
        assert.equal(descriptor.length, config.SLOT_SIZE);
    }
}

// ----- a fixed payload shorter than the payload never truncates it -----

{
    const config = {...baseConfig, PAYLOAD_BYTES: 0x800};
    const markerOffset = baseConfig.MARKER_OFFSET;
    const {captured, result} = buildPayload(markerOffset, config);

    assert.equal(result.configured, true);

    const payloadLength = markerOffset + tailBytes.length + 1;

    assert.deepEqual(captured.descriptors, expectedDescriptors(payloadLength, config));
    assert.equal(readPayload(captured, payloadLength, config).length, payloadLength);
}

// ----- rejected shapes write nothing -----

{
    const cases = [
        {config: {...baseConfig, PAYLOAD_BYTES: 0x900}, markerOffset: 0x2340,
            error: "payload-bytes-not-aligned", label: "unaligned length"},
        {config: {...baseConfig, PAYLOAD_BYTES: 0x3000}, markerOffset: 0x2340,
            error: "payload-bytes-too-large", label: "length beyond the pieces"},
        {config: {...baseConfig}, markerOffset: baseConfig.SLOT_SIZE * (fragmentBufs.length + 1),
            error: "marker-out-of-range", label: "marker beyond the payload"}
    ];

    for (const item of cases) {
        const {captured, result} = buildPayload(item.markerOffset, item.config);

        assert.equal(result.configured, false, item.label);
        assert.equal(result.error, item.error, item.label);
        assert.equal(captured.bytes.size, 0, item.label);
        assert.equal(captured.descriptors.length, 0, item.label);
    }
}

// ----- marker derived from the measured pin cost -----

/*
 * The aim is two runtime terms: the pin the attempt allocated, and one payload piece with its
 * 0x10 header slack. On the calibrated build they must reproduce the constant that landed on
 * the array, otherwise the derivation and the measurement disagree about the same geometry.
 */
assert.equal(deriveMarkerOffset(6960, baseConfig.SLOT_SIZE), baseConfig.MARKER_OFFSET);
assert.equal(deriveMarkerOffset(0x1B30, 0x800), 0x2340);
assert.equal(deriveMarkerOffset(0x1B30, 0x800) - 0x1B30, 0x810);

/* An unusable measurement or slot size keeps the configured constant instead of a guess. */
assert.equal(deriveMarkerOffset(null, 0x800), null);
assert.equal(deriveMarkerOffset(0, 0x800), null);
assert.equal(deriveMarkerOffset(-16, 0x800), null);
assert.equal(deriveMarkerOffset(0x1B30, 0), null);
assert.equal(deriveMarkerOffset(0x1B30, null), null);
assert.equal(deriveMarkerOffset(0x1B30, 2048.5), null);

console.log("Fixed marker payload tests passed.");
