import assert from "node:assert/strict";
import {formatHeapSample, formatHeapSummary} from "../src/core/helpers/heap-sample.mjs";

const base = [0x16ec000, 0, 0, 0x14000, 0, 0x3853d0, 0x5afa10, 0, 0, 0x1f48000, 0, 0, 0, 0, 0, 0];
const next = [...base];
next[3] = 0x60000;
next[5] = 0x3853d0 - 0x1b30;

const line = formatHeapSample({counters: next, previous: base, sample: 2, elapsedMs: 2000});

assert.match(line, /^HEAP #2 t=\+2000ms /);
assert.match(line, /c0=0x16ec000/);
assert.match(line, /c3=0x60000/);
assert.match(line, /c5=0x3838a0/);
assert.match(line, /c6=0x5afa10/);
assert.match(line, /c9=0x1f48000/);
assert.match(line, /d0=0 /);
assert.match(line, /d3=\+0x4c000 \(76p\)/);
assert.match(line, /d5=-0x1b30/);
assert.match(line, /d6=0 /);
assert.match(line, /d9=0 /);
assert.match(line, /vector=16ec000,0,0,60000,0,3838a0,5afa10,0,0,1f48000,0,0,0,0,0,0$/);

const first = formatHeapSample({counters: base, sample: 1, elapsedMs: 0});

assert.match(first, /^HEAP #1 t=\+0ms /);
assert.match(first, /d3=- /);
assert.match(first, /d5=- /);

assert.equal(formatHeapSample({counters: null, sample: 3, elapsedMs: 10}), "HEAP #3 · unavailable");
assert.equal(formatHeapSummary([]), "HEAP SUMMARY · no samples");
assert.equal(formatHeapSummary(null), "HEAP SUMMARY · no samples");

const summary = formatHeapSummary([base, next]);

assert.match(summary, /^HEAP SUMMARY · samples=2/m);
assert.match(summary, /c0: 0x16ec000 -> 0x16ec000 .* distinct=1/);
assert.match(summary, /c3: 0x14000 -> 0x60000 .* range=\+0x4c000 .* distinct=2/);
assert.match(summary, /c5: 0x3853d0 -> 0x3838a0 .* range=\+0x1b30 .* distinct=2/);
assert.match(summary, /c9: 0x1f48000 -> 0x1f48000 .* distinct=1/);

console.log("heap sampler formatter: ok");
