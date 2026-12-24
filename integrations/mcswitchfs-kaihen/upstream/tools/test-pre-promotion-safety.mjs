/* Host-side checks for the pre-promotion diagnostic's restart safety gates. */

import assert from "node:assert/strict";
import {createFspIdentityConfig} from "../src/core/config.mjs";
import {canSafelyRetryAttempt, isSafeToRestartAfterFailure} from "../src/core/helpers/safety-verdict.mjs";

const config = createFspIdentityConfig();
/*
 * This file checks the verdict logic, not the run configuration. Asserting the armed schedule
 * here is what left it red for a week without anyone noticing: the config moves on with every
 * experiment and the test then fails for a reason that has nothing to do with safety.
 */
assert.ok(config, "the config builds");

function cleanAttemptState() {
    return {
        promotionRetained: false,
        pidPromotionVerified: false,
        retainedEndpointActive: false,
        endpointRetirementVerified: true,
        cacheRetirementVerified: true,
        cleanupVerified: true,
        primaryCleanupAttempted: true,
        primaryHandlesClosed: true,
        workerStateSafe: true,
        workersQuiesced: true,
        holeAbsentVerified: true,
        holeCleanupVerified: true,
        memoryCleanupVerified: true,
        nativeMemory: {ok: true}
    };
}

const state = cleanAttemptState();
assert.equal(canSafelyRetryAttempt(state, true, {ok: true}), true);
assert.equal(isSafeToRestartAfterFailure(state, null), true);

for (const requiredProof of [
    "endpointRetirementVerified",
    "cacheRetirementVerified",
    "cleanupVerified",
    "primaryCleanupAttempted",
    "primaryHandlesClosed",
    "workerStateSafe",
    "workersQuiesced",
    "holeAbsentVerified",
    "holeCleanupVerified",
    "memoryCleanupVerified"
]) {
    const incomplete = {...state, [requiredProof]: false};
    assert.equal(canSafelyRetryAttempt(incomplete, true, {ok: true}), false, requiredProof);
    assert.equal(isSafeToRestartAfterFailure(incomplete, null), false, requiredProof);
}

assert.equal(canSafelyRetryAttempt(state, false, {ok: true}), false);
assert.equal(canSafelyRetryAttempt(state, true, {ok: false}), false);
assert.equal(isSafeToRestartAfterFailure({...state, nativeMemory: {ok: false}}, null), false);
assert.equal(isSafeToRestartAfterFailure(state, "attempt failed"), false);

console.log("pre-promotion safety gates: all checks passed");
