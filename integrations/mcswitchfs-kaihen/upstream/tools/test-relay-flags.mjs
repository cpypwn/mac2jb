/*
 * Host-side test for the relay flags the build bakes into the payload.
 *
 * The address never reaches the console as a runtime argument: it is injected into the
 * payload text, and a dropped assignment leaves a run that logs nowhere with no error to
 * read. These checks build the real payload, so the preamble, the flag names and the
 * whitespace minifier are exercised together.
 */

import assert from "node:assert/strict";
import {buildPayload, normalizeRelayHost, normalizeRelayPort} from "./bundle.mjs";

// ----- An address typo fails the build, not the run -----

assert.equal(normalizeRelayHost(" 192.168.1.20 "), "192.168.1.20",
             "the address is trimmed before it is injected");
assert.equal(normalizeRelayHost(""), "", "an empty address leaves the relay off");
assert.equal(normalizeRelayHost(undefined), "", "a missing address leaves the relay off");
assert.equal(normalizeRelayHost(null), "", "and so does an explicit null");

for (const rejected of ["192.168.1", "192.168.1.256", "192.168.1.a", "localhost",
    "192.168.1.1.1", "192.168.1."]) {
    assert.throws(() => normalizeRelayHost(rejected), /Invalid relay address/,
                  "accepted " + String(rejected));
}

assert.equal(normalizeRelayPort("9099"), 9099, "a numeric string is a port");
assert.equal(normalizeRelayPort(0), 0, "zero keeps the payload's own default");
assert.equal(normalizeRelayPort(undefined), 0, "and so does a missing port");

for (const rejected of ["0", "70000", "abc", "-1", "90.5"]) {
    assert.throws(() => normalizeRelayPort(rejected), /Invalid relay port/,
                  "accepted " + String(rejected));
}

// ----- The real payload carries the injected address and nothing else -----

const relayed = await buildPayload({relayHost: "192.168.1.20", relayPort: 9099});
const plain = await buildPayload();

assert.match(relayed.payload, /globalThis\.__CIVSWITCHFS_RELAY_HOST__\s*=\s*"192\.168\.1\.20"/,
             "the payload sends to the address the build was given");
assert.match(relayed.payload, /globalThis\.__CIVSWITCHFS_RELAY_PORT__\s*=\s*9099/,
             "the payload sends to the port the build was given");
assert.doesNotMatch(plain.payload, /globalThis\.__CIVSWITCHFS_RELAY_HOST__\s*=\s*"/,
                    "a build without --relay injects no address");
assert.doesNotMatch(plain.payload, /globalThis\.__CIVSWITCHFS_RELAY_PORT__\s*=\s*\d/,
                    "and no port");
assert.doesNotMatch(plain.payload, /__CIVSWITCHFS_FORCE_RELAY__/,
                    "the broadcast switch is gone, not merely unused");

console.log("relay flags: injected address, validated input, no broadcast");
