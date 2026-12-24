/*
 * Host-side test for the direct alias pin lifecycle. The console is the only
 * place the real waves run, so this test fakes the runtime and checks the state
 * machine: a qualified pin is reused for every copy wave, and an unqualified
 * pin is closed before another qualification wave.
 */

import assert from "node:assert/strict";

let pinCommands = [];
let closedHandles = [];
let analyzeCalls = [];
let pinScenario = [];
let crossBytes = [];
let reservationGroupOpens = 0;
let operationOrder = [];
let commitResults = [];
let dirtyWriteResults = [];
let waveRoleHistory = [];
let patchedHandles = [];
let candidateReadHex = "";
let releasedGroups = 0;
let analyzeWaveExpected = [];
let waveVerdicts = [];

const CROSS_BUF = 0x1000n;

/* The payload gets `log` from the loader; this test only needs it to resolve. */
globalThis.log = () => Promise.resolve();

function hexOfBytes(bytes) {
    return bytes.map(byte => ("0" + byte.toString(16)).slice(-2)).join("");
}

globalThis.__CIVSWITCH_CORE_API__ = {
    waitMs: () => Promise.resolve(),
    GADGET_MEMSET: 1n,
    allocPage: () => 0x1000n,
    call_rop: () => {},
    closeHandle: handle => {
        closedHandles.push(handle);
        return 0;
    },
    closeReservationGroup: () => {
        releasedGroups++;
    },
    executeWave: (frames, scheduling, resources, gates, sendIndices, roles) => {
        waveRoleHistory.push(roles.slice());

        return {
            created: roles.length,
            pinned: roles.length,
            started: roles.length,
            joined: roles.length,
            done: roles.length,
            signalResult: 0,
            workerStateSafe: true
        };
    },
    frameArgSlot: () => 0n,
    ipcStorageRead: handle => {
        if (handle === 0x100n) {
            operationOrder.push("original-control-read");
        } else {
            operationOrder.push("candidate-prime-read");
        }

        return {error: 0};
    },
    read8: address => BigInt(crossBytes[Number(address - CROSS_BUF)] ?? 0xa5),
    openContentStorage: () => {
        operationOrder.push("candidate-storage");
        return 0x200n;
    },
    openReservationGroup: () => {
        reservationGroupOpens++;
        return {
            ok: true,
            before: [0, 0, 0, 0, 0, 0x100000],
            held: [0, 0, 0, 0, 0, 0x100000],
            reserved: 59,
            failures: [],
            outer: 1
        };
    },
    prepareReleaseRequest: () => {},
    readAllocationCounters: () => null,
    resetWaveState: () => {},
    roleSendCode: () => 0,
    write32: (address, value) => {
        if (address === 0x18n) {
            pinCommands.push(Number(value));
        }
    },
    write64: (address, value) => {
        patchedHandles.push({address, value});
    },
    writeDirtyData: () => {
        if (!dirtyWriteResults.length) {
            return true;
        }

        return dirtyWriteResults.shift();
    }
};

const {installCacheAlias, installDirectPin, prepareCandidateStorage, prepareDirectAliasState} =
    await import("../src/core/steps/alias.mjs");
const {inspectStorageAliasCrossRead} = await import("../src/core/helpers/cache.mjs");

const config = {
    CACHE_ALIAS_PREFIX: [0, 0, 0x40, 1, 0, 0, 0, 0, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 1, 0],
    DIRTY_FILE_SIZE: 0x700000,
    FIELD_MINIMUM_CACHE_HELD: 0x2810,
    MAX_ADDRESS_WAVES_PER_STEP: 5,
    MAX_COPY_WAVES_PER_STEP: 5,
    MAX_PIN_WAVES: 3,
    DIRECT_PIN_IN_WAVE: true,
    WORKER_COUNT: 11,
    CANDIDATE_READ_IN_WAVE: false,
    CANDIDATE_READ_ROLE: 7,
    workerRoles: [0, 1, 2, 3, 4, 5, 6, 9, 10, 11, 12]
};
const sequentialConfig = {...config, DIRECT_PIN_IN_WAVE: false};

function createCopy() {
    const frames = Array.from({length: 13}, () => ({frame: 0n, count: 0}));

    return {
        REQ: Array.from({length: 13}, () => 0n),
        analysis: {pinHandle: 0, pinFirstWaveQualified: false},
        dirtyFilePath: "/hole/commit_data",
        dirtyWriteBuf: 0n,
        dirtyWritePkt: 0n,
        fragmentBufs: [0n, 0n, 0n, 0n],
        gates: {},
        markerOffset: 0x2340,
        pinPkt: 0n,
        pktBuf: 0n,
        rawScheduling: null,
        rootSession: 0n,
        savedHandle: 0n,
        sendIndices: Array.from({length: 13}, () => 0),
        triggerBuf: 0n,
        triggerHandle: 0n,
        waveData: {frames, backups: [], pktBackups: []},
        waveExtra: {},
        workerResources: null
    };
}

const {rolesForWave} = await import("../src/core/helpers/wave.mjs");

const helpers = {
    rolesForWave,
    readHexBytes: () => candidateReadHex,
    captureRenameInputState: () => null,
    configurePayload: () => ({configured: true}),
    nulWrites: () => Array.from({length: 7}, () => ({bytes: [1, 2, 3]})),
    analyzeWave: (profile, wave, waveData, group, createPinThisWave, input) => {
        analyzeCalls.push({createPinThisWave, pinHandle: input.pinHandle});

        if (input.expectedWorkers !== undefined) {
            analyzeWaveExpected.push(input.expectedWorkers);
        }

        const commitResult = commitResults.length ? commitResults.shift() : 0;

        if (createPinThisWave) {
            operationOrder.push("pin-wave");
        }

        if (!createPinThisWave) {
            return {
                commitResult,
                blockingPaths: [],
                canaryFlipped: false,
                changedPaths: [],
                marginUsRaw: 1000,
                pinFirstWaveQualified: input.pinFirstWaveQualified,
                pinHandle: input.pinHandle,
                postCanaryHealth: {healthy: true},
                preReleaseUsed: 0x3000,
                rejections: [],
                shapeMissing: [],
                window: waveVerdicts.length ? waveVerdicts.shift() : true
            };
        }

        const outcome = pinScenario.shift();

        if (!outcome) {
            throw new Error("unexpected pin creation wave");
        }

        return {
            commitResult,
            blockingPaths: [],
            canaryFlipped: false,
            changedPaths: [],
            marginUsRaw: 1000,
            pinFirstWaveQualified: outcome.qualified,
            pinHandle: outcome.handle,
            postCanaryHealth: {healthy: true},
            preReleaseUsed: 0x3000,
            rejections: outcome.qualified ? [] : ["pin-1st"],
            shapeMissing: [],
            window: outcome.qualified
        };
    }
};

function resetRun(scenario, options = {}) {
    pinCommands = [];
    closedHandles = [];
    analyzeCalls = [];
    pinScenario = scenario;
    crossBytes = [];
    operationOrder = [];
    commitResults = options.commitResults || [];
    dirtyWriteResults = options.dirtyWriteResults || [];
    waveRoleHistory = [];
    patchedHandles = [];
    releasedGroups = 0;
    reservationGroupOpens = 0;
    analyzeWaveExpected = [];
    waveVerdicts = options.waveVerdicts || [];
}

async function runDirectAlias(scenario) {
    resetRun(scenario);
    const copy = createCopy();
    const result = await installCacheAlias({
        config,
        helpers,
        copy,
        waveState: {wavesJoined: 0, wavesStarted: 0, workerStateSafe: true},
        candidateHandle: 0x200n,
        primeHex: "00112233445566778899aabbccddeeff"
    });

    return {copy, result};
}

const state = prepareDirectAliasState(config);
assert.equal(state.pinHandle, 0);
assert.equal(state.pinFirstWaveQualified, false);
assert.equal(state.wavesJoined, 0);

const qualified = await runDirectAlias([{qualified: true, handle: 0x777n}]);
assert.equal(qualified.result.aliasInstalled, true);
assert.equal(qualified.result.copyStepsCompleted, 7);
assert.equal(qualified.result.pinHandle, 0x777n);
assert.equal(qualified.copy.analysis.pinHandle, 0x777n);
assert.deepEqual(pinCommands, [200, 1009, 1009, 1009, 1009, 1009, 1009]);
assert.deepEqual(closedHandles, []);
assert.equal(analyzeCalls[0].createPinThisWave, true);
assert.equal(analyzeCalls[1].createPinThisWave, false);

const retried = await runDirectAlias([
    {qualified: false, handle: 0x888n},
    {qualified: true, handle: 0x999n}
]);
assert.equal(retried.result.aliasInstalled, true);
assert.equal(retried.result.copyStepsCompleted, 7);
assert.equal(retried.result.pinHandle, 0x999n);
assert.equal(retried.copy.analysis.pinHandle, 0x999n);
assert.deepEqual(pinCommands, [200, 200, 1009, 1009, 1009, 1009, 1009, 1009]);
assert.deepEqual(closedHandles, [0x888n]);

/* The direct path qualifies and warms the pin before opening candidate storage. */
resetRun([{qualified: true, handle: 0x777n}]);
const pinCopy = createCopy();
const registeredPinHandles = [];
const pinQualified = await installDirectPin({
    config,
    helpers,
    copy: pinCopy,
    dirtyWriteBuf: 0n,
    dirtyWritePkt: 0n,
    warmupWaves: 2,
    onPinHandle: pinHandle => registeredPinHandles.push(pinHandle)
});

assert.equal(pinQualified.ok, true);
assert.equal(pinQualified.pinHandle, 0x777n);
assert.equal(pinQualified.pinFirstWaveQualified, true);
assert.equal(pinQualified.pinWaves, 1);
assert.equal(pinQualified.warmupWaves, 2);
assert.equal(pinQualified.waves, 3);
assert.equal(pinQualified.wavesJoined, 3);
assert.equal(pinQualified.failureReason, null);
assert.deepEqual(pinCommands, [200, 1009, 1009]);
assert.deepEqual(registeredPinHandles, [0x777n]);

/* A failed warm-up commit is fatal even though the pin qualified in the first wave. */
resetRun([{qualified: true, handle: 0xa01n}], {commitResults: [0, 1]});
const commitOwnedHandles = [];
const pinCommitFailed = await installDirectPin({
    config,
    helpers,
    copy: createCopy(),
    dirtyWriteBuf: 0n,
    dirtyWritePkt: 0n,
    warmupWaves: 2,
    onPinHandle: pinHandle => commitOwnedHandles.push(pinHandle)
});

assert.equal(pinCommitFailed.ok, false);
assert.equal(pinCommitFailed.pinFirstWaveQualified, true);
assert.equal(pinCommitFailed.pinHandle, 0xa01n);
assert.equal(pinCommitFailed.failureReason, "commit-not-confirmed");
assert.equal(analyzeCalls.length, 2);
assert.deepEqual(pinCommands, [200, 1009]);
assert.deepEqual(commitOwnedHandles, [0xa01n]);
assert.deepEqual(closedHandles, []);

/* A failed dirty write also stops warm-up without losing ownership of the qualified pin. */
resetRun([{qualified: true, handle: 0xa02n}], {dirtyWriteResults: [true, false]});
const writeOwnedHandles = [];
const pinWriteFailed = await installDirectPin({
    config,
    helpers,
    copy: createCopy(),
    dirtyWriteBuf: 0n,
    dirtyWritePkt: 0n,
    warmupWaves: 2,
    onPinHandle: pinHandle => writeOwnedHandles.push(pinHandle)
});

assert.equal(pinWriteFailed.ok, false);
assert.equal(pinWriteFailed.pinFirstWaveQualified, true);
assert.equal(pinWriteFailed.pinHandle, 0xa02n);
assert.equal(pinWriteFailed.failureReason, "dirty-write-failed");
assert.equal(analyzeCalls.length, 1);
assert.deepEqual(pinCommands, [200]);
assert.deepEqual(writeOwnedHandles, [0xa02n]);
assert.deepEqual(closedHandles, []);

/* Candidate setup opens only the candidate; reservation groups belong to later waves. */
operationOrder = [];
reservationGroupOpens = 0;
let baselineRead = 0;
const baselineHexes = ["00112233445566778899aabbccddeeff",
    "ffeeddccbbaa99887766554433221100", "00112233445566778899aabbccddeeff"];
const candidate = await prepareCandidateStorage({
    config: {...config, CONTROL_SIZE: 0x4000, ALIAS_OFFSET: 0x1400000},
    helpers: {
        readHexBytes: () => baselineHexes[baselineRead++],
        captureReadbackBaselines: () => {
            operationOrder.push("readback-baseline-capture");
            return [];
        }
    },
    candidateReady: true,
    pktBuf: 0n,
    rootSession: 0n,
    storageHandle: 0x100n,
    workerStateSafe: true
});

assert.equal(candidate.candidateHandle, 0x200n);
assert.equal(candidate.failureReason, null);
assert.equal(reservationGroupOpens, 0);
assert.deepEqual(operationOrder, [
    "original-control-read", "original-control-read", "candidate-storage",
    "candidate-prime-read", "readback-baseline-capture"
]);

resetRun([{qualified: false, handle: 0x888n}, {qualified: true, handle: 0x999n}]);
const pinRetried = await installDirectPin({
    config,
    helpers,
    copy: createCopy(),
    dirtyWriteBuf: 0n,
    dirtyWritePkt: 0n,
    warmupWaves: 2
});

assert.equal(pinRetried.ok, true);
assert.equal(pinRetried.pinHandle, 0x999n);
assert.equal(pinRetried.pinWaves, 2);
assert.equal(pinRetried.warmupWaves, 2);
assert.deepEqual(pinCommands, [200, 200, 1009, 1009]);
assert.deepEqual(closedHandles, [0x888n]);

/*
 * With a sequential pin, allocation comes from a plain open: no waves are spent
 * qualifying the pin, and warm-up is the only wave phase left.
 */
resetRun([]);
const pinSequential = await installDirectPin({
    config: sequentialConfig,
    helpers,
    copy: createCopy(),
    dirtyWriteBuf: 0n,
    dirtyWritePkt: 0n,
    warmupWaves: 2
});

assert.equal(pinSequential.ok, true);
assert.equal(pinSequential.pinHandle, 0x200n);
assert.equal(pinSequential.pinFirstWaveQualified, true);
assert.equal(pinSequential.pinWaves, 0);
assert.equal(pinSequential.warmupWaves, 2);
assert.equal(pinSequential.waves, 2);
assert.deepEqual(pinCommands, [1009, 1009]);

resetRun([
    {qualified: false, handle: 0x881n},
    {qualified: false, handle: 0x882n},
    {qualified: false, handle: 0x883n}
]);
const pinExhausted = await installDirectPin({
    config,
    helpers,
    copy: createCopy(),
    dirtyWriteBuf: 0n,
    dirtyWritePkt: 0n,
    warmupWaves: 2
});

assert.equal(pinExhausted.ok, false);
assert.equal(pinExhausted.waves, config.MAX_PIN_WAVES);
assert.equal(pinExhausted.failureReason, "pin-not-qualified");
assert.deepEqual(closedHandles, [0x881n, 0x882n, 0x883n]);

/*
 * The candidate-read slot is only in the list a wave asks for, and it goes just before the
 * trigger so every other role keeps its priority position.
 */
assert.deepEqual(rolesForWave(config, false), config.workerRoles);
assert.deepEqual(rolesForWave(config, true),
                 [0, 1, 2, 3, 4, 5, 6, 9, 10, 11, 7, 12]);
assert.deepEqual(rolesForWave({...config, workerRoles: [7, 12]}, true), [7, 12]);

/*
 * In in-wave mode S13 opens the candidate but reads nothing: the prime bytes and the
 * baseline fill wait for the wave that launches the read role.
 */
resetRun([{qualified: true, handle: 0x777n}]);
operationOrder = [];
reservationGroupOpens = 0;
baselineRead = 0;
let deferredBaselines = 0;
const deferred = await prepareCandidateStorage({
    config: {...config, CANDIDATE_READ_IN_WAVE: true, CONTROL_SIZE: 0x4000,
        ALIAS_OFFSET: 0x1400000},
    helpers: {
        /* The two control reads have to differ, or S13 rejects the candidate outright. */
        readHexBytes: () => baselineHexes[baselineRead++],
        captureReadbackBaselines: () => {
            deferredBaselines++;
            return [];
        }
    },
    candidateReady: true,
    pktBuf: 0n,
    rootSession: 0n,
    storageHandle: 0x100n,
    workerStateSafe: true
});

assert.equal(deferred.candidateHandle, 0x200n);
assert.equal(deferred.candidateReadPending, true);
assert.equal(deferred.primeHex, "");
assert.equal(deferred.failureReason, null);
assert.equal(deferredBaselines, 0);
assert.equal(operationOrder.includes("candidate-prime-read"), false);

/*
 * The first copy wave carries the read role, patches the candidate handle into its frame
 * and reports the prime bytes; every later wave goes back to the production list.
 */
resetRun([{qualified: true, handle: 0x777n}]);
candidateReadHex = "00112233445566778899aabbccddeeff";
const inWave = await installCacheAlias({
    config: {...config, CANDIDATE_READ_IN_WAVE: true},
    helpers,
    copy: createCopy(),
    waveState: {wavesJoined: 0, wavesStarted: 0, workerStateSafe: true},
    candidateHandle: 0x200n,
    primeHex: "",
    /*
     * The two controls differ on purpose: the in-wave read has to be matched against offset 0
     * on the original storage, never against the alias offset. S13 rejects a candidate whose
     * two control reads match, so comparing to aliasControlHex would never pass.
     */
    controlHex: "00112233445566778899aabbccddeeff",
    aliasControlHex: "ffeeddccbbaa99887766554433221100",
    candidateReadPending: true,
    candidateReadBuf: 0x9000n
});

assert.equal(inWave.aliasInstalled, true);
assert.equal(inWave.primeHex, "00112233445566778899aabbccddeeff");

const extendedWaves = waveRoleHistory.filter(roles => roles.length !== config.WORKER_COUNT);
assert.equal(extendedWaves.length, 1);
assert.deepEqual(extendedWaves[0], [0, 1, 2, 3, 4, 5, 6, 9, 10, 11, 7, 12]);
/* The read fires on the first copy wave and every later wave goes back to production. */
assert.deepEqual(waveRoleHistory[0], [0, 1, 2, 3, 4, 5, 6, 9, 10, 11, 7, 12]);
assert.deepEqual(waveRoleHistory[1], config.workerRoles);
assert.equal(waveRoleHistory.length, 7);

/*
 * analyzeWave compares the worker gates against the roles the wave actually launched, not
 * against the production count, or the extended wave could never pass its gates.
 */
assert.equal(analyzeWaveExpected[0], config.WORKER_COUNT + 1);
assert.ok(analyzeWaveExpected.slice(1).every(value => value === config.WORKER_COUNT));
assert.ok(patchedHandles.some(entry => entry.value === 0x200n));

/*
 * A read that returns the wrong bytes ends the step instead of letting the copy continue
 * on a cache entry that was never primed from the candidate.
 */
resetRun([{qualified: true, handle: 0x777n}]);
candidateReadHex = "ffffffffffffffffffffffffffffffff";
const mismatched = await installCacheAlias({
    config: {...config, CANDIDATE_READ_IN_WAVE: true},
    helpers,
    copy: createCopy(),
    waveState: {wavesJoined: 0, wavesStarted: 0, workerStateSafe: true},
    candidateHandle: 0x200n,
    primeHex: "",
    controlHex: "00112233445566778899aabbccddeeff",
    aliasControlHex: "ffeeddccbbaa99887766554433221100",
    candidateReadPending: true,
    candidateReadBuf: 0x9000n
});

assert.equal(mismatched.aliasInstalled, false);
assert.equal(mismatched.copyFailureReason, "candidate-read-mismatch");
/* The reservation group has to be released on this path too, or its handles leak. */
assert.ok(releasedGroups > 0);

/*
 * The cross-read distinguishes a candidate entry changed by the copy waves from
 * an unchanged entry or an unavailable read. It is diagnostic, not an offset search.
 */
const crossConfig = {ALIAS_OFFSET: 0x1400000};
const offsetZeroBytes = Array.from({length: 16}, (_, index) => index + 1);
const baselineBytes = Array.from({length: 16}, () => 0x61);
const crossInput = {
    config: crossConfig,
    storageHandle: 0x200n,
    aliasControlHex: hexOfBytes(baselineBytes),
    primeHex: hexOfBytes(offsetZeroBytes)
};

crossBytes = offsetZeroBytes;
assert.equal(inspectStorageAliasCrossRead(crossInput).state, "aliased");

crossBytes = baselineBytes;
assert.equal(inspectStorageAliasCrossRead(crossInput).state, "unchanged");

crossBytes = Array.from({length: 16}, () => 0x2f);
assert.equal(inspectStorageAliasCrossRead(crossInput).state, "changed");

assert.equal(inspectStorageAliasCrossRead({...crossInput, storageHandle: 0}).state, "unavailable");

console.log("Direct alias pin, lifecycle and cross-read tests passed.");
