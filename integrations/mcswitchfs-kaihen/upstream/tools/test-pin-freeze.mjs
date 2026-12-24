/*
 * Host-side test for the identity `installDirectPin` uses to stop a pin phase that is repeating
 * itself. The rule is only as good as the key: it has to tell two waves that saw the same heap
 * apart from two waves that only looked alike, and it must never call a warm-up wave (no vector
 * at all) identical to another one.
 */

import assert from "node:assert/strict";

/*
 * `alias.mjs` reads the core runtime at module load, so the stub has to exist before the import.
 * The key under test touches nothing else, so an empty API is enough.
 */
globalThis.log = () => Promise.resolve();
globalThis.__CIVSWITCH_CORE_API__ = {};

const {pinStateKey} = await import("../src/core/steps/alias.mjs");
const {formatWaveOutcome, formatWaveStateLine} = await import("../src/core/log-format.mjs");

const VECTOR = [0x16ec000, 0, 0, 0xf4000, 0, 0x393410, 0x628a10, 0, 0, 0x1f48000, 0, 0, 0, 0, 0, 0];

/** One wave's four snapshots, all identical unless a test says otherwise. */
function wave(tweak = {}) {
    return {
        before: VECTOR.slice(),
        held: VECTOR.slice(),
        pre: VECTOR.slice(),
        after: VECTOR.slice(),
        ...tweak
    };
}

// ----- the case from the user log: five waves, one key -----

const frozen = wave();
const frozenKey = pinStateKey(frozen);

assert.equal(pinStateKey(wave()), frozenKey, "identical snapshots must read as the same state");
assert.equal(pinStateKey(wave()), frozenKey, "and stay stable across calls");

// ----- any snapshot moving must break the identity -----

for (const snapshot of ["before", "held", "pre", "after"]) {
    const moved = wave({[snapshot]: VECTOR.map((value, index) => index === 3 ? value + 0x4000 : value)});

    assert.notEqual(pinStateKey(moved), frozenKey, "a moved " + snapshot + " snapshot is a different state");
}

// ----- the reference console: wave 2 differs from wave 1 by one field of one snapshot -----

const shifted = VECTOR.slice();

shifted[5] = 0x37ca10;

assert.notEqual(pinStateKey(wave({pre: shifted})), pinStateKey(wave({pre: VECTOR.slice()})),
                "a 0x680 difference in the pre snapshot is the difference the check exists for");

// ----- unreadable snapshots must not read as an identical measurement -----

assert.equal(pinStateKey(null), "", "no vector at all has no identity");
assert.notEqual(pinStateKey({before: null, held: null, pre: null, after: null}), frozenKey,
                "a wave that read nothing is not the same state as a wave that read the counters");
assert.equal(pinStateKey({before: null, held: null, pre: null, after: null}),
             pinStateKey({before: null, held: null, pre: null, after: null}),
             "two blind waves are however identical to each other, which is what the caller guards on");

// ----- what the wave log prints, so the new fields cannot silently disappear -----

const pinWave = {
    preReleaseUsed: 0x1b30,
    changedPaths: [],
    canaryType: 1,
    canaryResult: 0,
    triggerCanonical: 0x2eea02,
    pinDiagnostics: {
        created: true,
        windowMeasured: true,
        windowOk: false,
        startOffsetUs: 701,
        endMarginUs: -10927
    },
    w9Probes: {pinUs: 18403, clearUs: 655, preUs: 641},
    shapeMissing: ["commit", "canary"],
    marginUsRaw: -4210.4
};

assert.equal(formatWaveOutcome(pinWave),
             "pre=0x1b30 changed=- canary=1/0x0 trigger=0x2eea02 · pin-window=missed(start+701µs, slack+-10927µs)" +
             " · w9=18403/655/641µs · span-missing=commit,canary · margin=-4210µs",
             "a rejected pin wave must carry its window, its round trips and the missing spans");

/* A copy wave creates no pin, so its line keeps the shape it had. */
assert.equal(formatWaveOutcome({preReleaseUsed: 0x4690, changedPaths: [], canaryType: 1,
    canaryResult: 0, triggerCanonical: 0x2eec02, pinDiagnostics: {created: false}}),
             "pre=0x4690 changed=- canary=1/0x0 trigger=0x2eec02",
             "a copy wave must not grow the pin fields");

const manyRejections = ["reservation", "workers-done", "transport", "workers-join", "protected",
    "release-sent", "signal", "trig-span", "shape", "margin>=300", "no-abort", "tails",
    "commit", "pin-window"];

assert.ok(formatWaveStateLine("pin", 1, false, manyRejections, {})
    .includes("gate=reservation,workers-done,transport,workers-join,protected,release-sent," +
                        "signal,trig-span,shape,margin>=300,no-abort,tails,+2"),
          "past the cap the line says how many gates it did not print");

console.log("Pin freeze key tests passed.");
