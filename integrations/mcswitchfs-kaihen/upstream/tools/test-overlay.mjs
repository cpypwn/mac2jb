/*
 * Host-side test for the overlay builder's pure functions: the injection seam
 * (anchor counting, placement, marker) and the output guards (marker, parse,
 * size cap). Fixtures mirror the built payload's minified wrapper shape —
 * the run() anchor with NO trailing semicolon — so the regex contract is
 * pinned against the real artifact.
 */

import assert from "node:assert/strict";
import {injectBridge, guardChainPart1, CHAIN_MARKER} from "./overlay.mjs";

/* The built wrapper tail: anchor butts straight up against the finally. */
const FIXTURE = "var done=false;async function main(){try{await Promise.resolve();" +
    "await __CIVSWITCHFS_PAYLOAD__.run()}finally{done=true}}main();";
const FAKE_BRIDGE = "var __KAIHEN_BRIDGE__={runKaihenBridge:async()=>false};";

/* Injection: marker, bridge source, call — all between anchor and finally. */
const out = injectBridge(FIXTURE, FAKE_BRIDGE);
const call = "await __KAIHEN_BRIDGE__.runKaihenBridge();";
const anchorAt = out.indexOf("await __CIVSWITCHFS_PAYLOAD__.run()");

assert.ok(out.includes(CHAIN_MARKER), "marker present");
assert.ok(out.includes(FAKE_BRIDGE), "bridge source present");
assert.ok(out.includes(call), "bridge call present");
assert.ok(anchorAt >= 0, "anchor survived");
assert.ok(out.indexOf(call) < out.indexOf("}finally{"),
          "call sits inside the try block");
assert.ok(out.indexOf(FAKE_BRIDGE) > anchorAt, "bridge after the anchor");

/* A semicolon after run() is also accepted (the regex allows ;?). */
const withSemi = FIXTURE.replace("run()}", "run();}");

assert.ok(injectBridge(withSemi, FAKE_BRIDGE).includes(call),
          "semicolon variant injected");

/* No anchor: loud failure, not a silent no-op. */
assert.throws(() => injectBridge("var x=1;", FAKE_BRIDGE),
              /anchor found 0 times/);

/* Two anchors: ambiguous seam, refuse. */
assert.throws(() => injectBridge(FIXTURE + FIXTURE, FAKE_BRIDGE),
              /anchor found 2 times/);

/* Guards: missing marker, broken syntax, over-cap size. */
assert.throws(() => guardChainPart1("var x=1;"), /marker .* missing/);
assert.throws(() => guardChainPart1("var x=(((;"), Error);

const overCap = "var m=\"" + CHAIN_MARKER + "\";var pad=\"" + "x".repeat(500_000) + "\";";

assert.throws(() => guardChainPart1(overCap), /over the \d+ byte loader cap/);

/* The injected fixture passes every guard and reports its byte size. */
assert.equal(guardChainPart1(out), Buffer.byteLength(out, "utf8"));

console.log("overlay injection + guards ok");