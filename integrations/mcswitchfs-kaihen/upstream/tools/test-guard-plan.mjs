/*
 * Host-side test for the guard dose: the shipped guard list, its delays, the aim each dose
 * predicts, and the step order the wave planner builds around it. The console is the only place
 * a wave runs, so the runtime is faked here and the assertions stay on the plan itself.
 */

import assert from "node:assert/strict";

const WAIT_TAG = "WAIT";
const SIGNAL_TAG = "SIGNAL";
const SLEEP_TAG = "SLEEP";
const TICK_TAG = "TICK";
const SEND_TAG = "SEND";
const SETB_TAG = "SETB";
const MCPY_TAG = "MCPY";

globalThis.__CIVSWITCH_CORE_API__ = {
    waitMs: () => Promise.resolve(),
    WAIT: address => ({fn: WAIT_TAG, args: [address]}),
    SIGNAL: address => ({fn: SIGNAL_TAG, args: [address]}),
    SLEEP: ns => ({fn: SLEEP_TAG, args: [BigInt(ns)]}),
    TICK: () => ({fn: TICK_TAG, args: []}),
    SEND: (packet, handle) => ({fn: SEND_TAG, args: [packet, handle]}),
    SETB: (address, value) => ({fn: SETB_TAG, args: [address, BigInt(value)]}),
    MCPY: (to, from, length) => ({fn: MCPY_TAG, args: [to, from, BigInt(length)]})
};

const configModule = await import("../src/core/config.mjs");
const {buildPlans, rolesForWave} = await import("../src/core/helpers/wave.mjs");

const {createFspIdentityConfig, planSafeShots, planShotComposition,
    predictMarkerOffset, validateGuardPlan} = configModule;

const config = createFspIdentityConfig();

/* ----- Shipped guard plan ----- */

assert.ok(Array.isArray(config.GUARD_ROLES) && config.GUARD_ROLES.length > 0,
          "the wave ships a guard list");
assert.equal(config.guardDelays.length, config.GUARD_ROLES.length,
             "every guard has one delay");
assert.equal(config.workerRoles.length, config.WORKER_COUNT,
             "WORKER_COUNT counts the launched roles");

for (let k = 0; k < config.GUARD_ROLES.length; k++) {
    const role = config.GUARD_ROLES[k];

    assert.ok(config.workerRoles.indexOf(role) >= 0,
              "guard " + role + " is launched");
    assert.ok(config.workerRoles.indexOf(role) < config.workerRoles.indexOf(12),
              "guard " + role + " outranks the trigger");
    assert.ok(config.roleLabels[role],
              "guard " + role + " has a label");
    assert.ok(config.heldRoles.indexOf(config.roleLabels[role]) >= 0,
              "guard " + role + " is a held role, so the window gate expects its span");

    if (k > 0) {
        assert.ok(config.guardDelays[k] > config.guardDelays[k - 1],
                  "guard delays ascend with the list");
    }
}

assert.equal(new Set(config.workerRoles).size, config.workerRoles.length,
             "no role is launched twice");
assert.deepEqual(rolesForWave(config, true),
                 config.workerRoles.slice(0, config.workerRoles.indexOf(12))
                     .concat([config.CANDIDATE_READ_ROLE, 12]),
                 "the candidate read slots in ahead of the trigger");

assert.deepEqual(validateGuardPlan({
    guardRoles: config.GUARD_ROLES,
    guardDelays: config.guardDelays,
    workerRoles: config.workerRoles,
    candidateReadInWave: config.CANDIDATE_READ_IN_WAVE,
    candidateReadRole: config.CANDIDATE_READ_ROLE
}), {ok: true}, "the shipped dose passes its own validation");

/* ----- Rejections ----- */

const shipped = {
    guardRoles: config.GUARD_ROLES,
    guardDelays: config.guardDelays,
    workerRoles: config.workerRoles,
    candidateReadInWave: config.CANDIDATE_READ_IN_WAVE,
    candidateReadRole: config.CANDIDATE_READ_ROLE
};

assert.equal(validateGuardPlan({...shipped, guardRoles: []}).ok, false,
             "an empty dose is refused");
assert.equal(validateGuardPlan({...shipped, guardRoles: [10, 10],
    guardDelays: [1, 2]}).ok, false, "a duplicate guard is refused");
assert.equal(validateGuardPlan({...shipped, guardRoles: [10, 12],
    guardDelays: [1, 2]}).ok, false, "the trigger cannot be a guard");
assert.equal(validateGuardPlan({...shipped, guardRoles: [4],
    guardDelays: [1]}).ok, false, "a fragment slot cannot be a guard");
assert.equal(validateGuardPlan({...shipped, guardRoles: [10, 11],
    guardDelays: [2, 1]}).ok, false, "delays must ascend");
assert.equal(validateGuardPlan({...shipped, guardRoles: [10, 11],
    guardDelays: [1]}).ok, false, "every guard needs a delay");
assert.equal(validateGuardPlan({...shipped, guardRoles: [8],
    workerRoles: config.workerRoles.filter(role => role !== 8)}).ok, false,
             "a guard that is not launched is refused");
assert.equal(validateGuardPlan({...shipped, guardRoles: [7],
    guardDelays: [1], candidateReadInWave: true, candidateReadRole: 7}).ok, false,
             "the candidate read and a guard cannot share slot 7");

/* ----- The aim each dose predicts ----- */

const guardChunks = config.GUARD_ROLES.length * 2;
const calibratedRunPages = 3;
const excursionRunPages = 2;
const schedule = config.MARKER_OFFSET_SCHEDULE.slice();

/*
 * A safe shot plan carries its own aim per rung, so the per-attempt schedule is emptied for
 * the whole mode and there is nothing to check here; `test-shot-plan.mjs` covers the planned
 * aim. In every other arm the schedule is the calibration and these assertions hold.
 */
if (schedule.length) {
    assert.equal(predictMarkerOffset({runPages: calibratedRunPages, guardChunks: guardChunks}),
                 schedule[1],
                 "the second aim is the calibrated three-page run for this dose");
    assert.equal(predictMarkerOffset({runPages: excursionRunPages, guardChunks: guardChunks}),
                 schedule[0],
                 "the first aim is the two-page run for the same dose");
    assert.deepEqual(schedule.slice().sort((left, right) => left - right), schedule,
                     "the schedule is armed low first, so a wrong state writes short");

    for (const aim of schedule) {
        assert.ok(aim >= 4 && aim + 18 + 1 <= config.SLOT_SIZE * 5,
                  "aim 0x" + aim.toString(16) + " fits the payload window");
        assert.ok(aim + 18 <= config.PAYLOAD_BYTES,
                  "aim 0x" + aim.toString(16) + " stays inside the armed payload");
    }
}

assert.equal(config.PAYLOAD_BYTES % config.SLOT_SIZE, 0,
             "the payload keeps the transport geometry constant");

/* ----- Step order ----- */

const gates = {
    masterGate: 0x1000n,
    groupReleasedGate: 0x1200n,
    guardLaunchedGate: 0x1300n,
    bottleneckFinished: 0x1400n,
    bottleneckDoneGate: 0x1100n,
    earlyHole: 0x1600n,
    completedFlag: 0x1500n,
    spacingDecision: 0x1a00n,
    roleDoneFlags: 0x1b00n,
    copyGateA: 0x1c00n,
    copyGateB: 0x1d00n,
    heldReadyGate: 0x1e00n
};
const REQ = [];
for (let i = 0; i < 13; i++) {
    REQ.push(0x2000n + BigInt(i));
}

const plans = buildPlans({
    config: config,
    REQ: REQ,
    clearPkt: 0x4001n,
    gates: gates,
    pinPkt: 0x4002n,
    prePkt: 0x4003n,
    roleHandles: Array.from({length: 13}, (unused, i) => 0x8000 + i),
    rootSession: 0x9000,
    triggerBuf: 0xa000n
});

function lastSendIndex(plan) {
    let last = -1;

    for (let k = 0; k < plan.length; k++) {
        if (plan[k].fn === SEND_TAG) {
            last = k;
        }
    }

    return last;
}

const lastGuard = config.GUARD_ROLES[config.GUARD_ROLES.length - 1];

for (let k = 0; k < config.GUARD_ROLES.length; k++) {
    const role = config.GUARD_ROLES[k];
    const plan = plans[role];
    const gateAt = plan.findIndex(step => step.fn === WAIT_TAG &&
        step.args[0] === gates.groupReleasedGate);

    assert.ok(gateAt >= 0, "guard " + role + " waits for the group release");
    assert.equal(plan[gateAt + 1]?.fn, SLEEP_TAG,
                 "guard " + role + " sleeps right after the release");
    assert.equal(plan[gateAt + 1].args[0], BigInt(config.guardDelays[k]),
                 "guard " + role + " uses its own dose delay");
    assert.equal(plan.filter(step => step.fn === SLEEP_TAG &&
        step.args[0] === BigInt(config.roleDelays[role] ?? -1)).length, 0,
                 "guard " + role + " does not also take its role delay");

    const signalAt = plan.findIndex(step => step.fn === SIGNAL_TAG &&
        step.args[0] === gates.guardLaunchedGate);

    if (role === lastGuard) {
        assert.ok(signalAt >= 0, "the last guard raises the guard gate");
        assert.ok(signalAt < lastSendIndex(plan),
                  "the last guard signals before queueing its own send");
    } else {
        assert.equal(signalAt, -1, "guard " + role + " does not raise the guard gate");
    }
}

const triggerPlan = plans[12];
const triggerSendAt = lastSendIndex(triggerPlan);
const triggerGateAt = triggerPlan.findIndex(step => step.fn === WAIT_TAG &&
    step.args[0] === gates.guardLaunchedGate);

assert.ok(triggerGateAt >= 0 && triggerGateAt < triggerSendAt,
          "the trigger waits for the guard gate before its send");

/* ----- A role that is launched but not a guard keeps its role delay ----- */

const withoutGuard8 = {
    ...config,
    GUARD_ROLES: [10, 11],
    guardDelays: [150000, 300000]
};
const plansWithout8 = buildPlans({
    config: withoutGuard8,
    REQ: REQ,
    clearPkt: 0x4001n,
    gates: gates,
    pinPkt: 0x4002n,
    prePkt: 0x4003n,
    roleHandles: Array.from({length: 13}, (unused, i) => 0x8000 + i),
    rootSession: 0x9000,
    triggerBuf: 0xa000n
});

assert.deepEqual(plansWithout8[8].map(step => step.fn), [WAIT_TAG, SLEEP_TAG, TICK_TAG,
    SEND_TAG, TICK_TAG, SETB_TAG, SETB_TAG],
                 "a launched filler keeps the plain worker plan");
assert.equal(plansWithout8[8][1].args[0], BigInt(config.roleDelays[8]),
             "and it sleeps its own role delay");
assert.equal(plansWithout8[10].findIndex(step => step.fn === WAIT_TAG &&
    step.args[0] === gates.groupReleasedGate) >= 0, true,
             "the remaining guards still wait for the release");

/* ----- A safe-shot rung builds a launchable wave ----- */

{
    const rung = planSafeShots({maxRunPages: 4, maxGuards: 7}).shots[0];
    const composition = planShotComposition({guardCount: rung.guardCount, aim: rung.aim});
    const planned = createFspIdentityConfig({shot: {...rung, ...composition}});
    const plannedPlans = buildPlans({
        config: planned,
        REQ: REQ,
        clearPkt: 0x4001n,
        gates: gates,
        pinPkt: 0x4002n,
        prePkt: 0x4003n,
        roleHandles: Array.from({length: 13}, (unused, i) => 0x8000 + i),
        rootSession: 0x9000,
        triggerBuf: 0xa000n
    });
    const plannedLastGuard = planned.GUARD_ROLES[planned.GUARD_ROLES.length - 1];

    assert.equal(plannedPlans.length, 13, "the planned wave builds thirteen role plans");
    assert.equal(plannedLastGuard, 11, "slot 11 still signals the trigger");

    for (let k = 0; k < planned.GUARD_ROLES.length; k++) {
        const role = planned.GUARD_ROLES[k];
        const plan = plannedPlans[role];
        const gateAt = plan.findIndex(step => step.fn === WAIT_TAG &&
            step.args[0] === gates.groupReleasedGate);

        assert.ok(gateAt >= 0, "planned guard " + role + " waits for the group release");
        assert.equal(plan[gateAt + 1]?.args[0], BigInt(planned.guardDelays[k]),
                     "planned guard " + role + " sleeps its dose delay");
        assert.ok(lastSendIndex(plan) > gateAt, "planned guard " + role + " queues a send");
    }

    const plannedTrigger = plannedPlans[12];
    const plannedTriggerSend = lastSendIndex(plannedTrigger);
    const plannedTriggerGate = plannedTrigger.findIndex(step => step.fn === WAIT_TAG &&
        step.args[0] === gates.guardLaunchedGate);

    assert.ok(plannedTriggerGate >= 0 && plannedTriggerGate < plannedTriggerSend,
              "the planned trigger waits for the last guard before its send");
}

console.log("guard-plan: ok");
