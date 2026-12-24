/*
 * Host-side test for the pin-cost learning rule. The configured cost is a prior read from one
 * build, so the rule has to do three things without a console: leave the calibrated build
 * untouched, refuse a reading that cannot be a pin, and adopt another build's size only after
 * two pin waves measured it the same way.
 */

import assert from "node:assert/strict";
import {createFspIdentityConfig, learnPinCost} from "../src/core/config.mjs";

const CALIBRATED = createFspIdentityConfig().PINNING_ALLOCATION_BYTES;

// ----- the calibrated build: the prior matches, so nothing is recorded -----

const calibrated = createFspIdentityConfig();
const matching = learnPinCost(calibrated, CALIBRATED);

assert.equal(matching.ok, true);
assert.equal(matching.learned, false);
assert.equal(matching.pending, false);
assert.equal(calibrated.PINNING_ALLOCATION_BYTES, CALIBRATED);
assert.equal(calibrated.PINNING_COST_LOCKED, false);
assert.equal(calibrated.PINNING_COST_CANDIDATE, 0);

// ----- another build's size: one sample is a candidate, the second is the reference -----

const foreign = createFspIdentityConfig();
const firstSample = learnPinCost(foreign, 7200);

assert.equal(firstSample.ok, false, "a single reading must not qualify the wave");
assert.equal(firstSample.pending, true);
assert.equal(firstSample.learned, false);
assert.equal(foreign.PINNING_ALLOCATION_BYTES, CALIBRATED);
assert.equal(foreign.PINNING_COST_CANDIDATE, 7200);
assert.equal(foreign.PINNING_COST_LOCKED, false);

const secondSample = learnPinCost(foreign, 7200);

assert.equal(secondSample.ok, true);
assert.equal(secondSample.learned, true);
assert.equal(secondSample.pending, false);
assert.equal(secondSample.reference, 7200);
assert.equal(foreign.PINNING_ALLOCATION_BYTES, 7200);
assert.equal(foreign.PINNING_COST_LOCKED, true);

// The learned figure is the reference from then on, so the next wave just has to reproduce it.
const reproduced = learnPinCost(foreign, 7200);

assert.equal(reproduced.ok, true);
assert.equal(reproduced.learned, false);
assert.equal(reproduced.pending, false);

// A wave that measures something else is rejected instead of re-teaching the figure.
const drifted = learnPinCost(foreign, 7264);

assert.equal(drifted.ok, false);
assert.equal(drifted.pending, false, "a locked figure never goes back to learning");
assert.equal(foreign.PINNING_ALLOCATION_BYTES, 7200);

// ----- a reading that cannot be a pin teaches nothing -----

const wild = createFspIdentityConfig();

for (const reading of [0, -6960, null, undefined, 1.5, Number.NaN, 0x200000]) {
    const outcome = learnPinCost(wild, reading);

    assert.equal(outcome.ok, false, "reading " + String(reading) + " must not qualify");
    assert.equal(outcome.pending, false, "reading " + String(reading) + " must not be a candidate");
    assert.equal(wild.PINNING_COST_CANDIDATE, 0);
    assert.equal(wild.PINNING_ALLOCATION_BYTES, CALIBRATED);
}

// ----- two different samples never become a figure -----

const alternating = createFspIdentityConfig();

assert.equal(learnPinCost(alternating, 7104).pending, true);
assert.equal(learnPinCost(alternating, 7200).pending, true);
assert.equal(learnPinCost(alternating, 7104).pending, true, "the third reading restarts the pair");
assert.equal(alternating.PINNING_COST_LOCKED, false);
assert.equal(alternating.PINNING_ALLOCATION_BYTES, CALIBRATED);

console.log("pin cost learning: ok");
