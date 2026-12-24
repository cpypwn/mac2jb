// Compile the reusable on-console state machine that schedules race waves,
// validates their results, and performs semantic selection reads.
const {check, u64} = require('./session.cjs');
const {pathPacket} = require('./paths.cjs');
const stage2Reservation = require('./stage2-reservation-plan.cjs');
const domainWire = require('../../shared/domain.cjs');
const {packet} = require('../../shared/ipc.cjs');
const functions = require('../../shared/sdk-functions.json');
const {SENTINEL} = require('../../shared/frames.cjs');
const {CLAIM_ACCOUNTING, FINAL_ACCOUNTING, expectedGuardResults} =
  require('./stage2-placement-accounting.cjs');
const R = stage2Reservation.STATE;
const OUTCOME = Object.freeze({
  ABORTED_BEFORE_COPY: 1,
  TRIGGERED_TIMING_REJECTED: 3,
  QUALIFIED: 4,
  UNKNOWN: 5,
});
const OUTCOME_BYTES = 48;
const ORDINARY_COMMIT_DIRTY_BLOCKS = 8;
const RETAINED_COMMIT_DIRTY_BLOCKS = 64;
const COMMIT_FILE_BYTES = 0x800000;
const DIRTY_BANK_PAGE_CAPACITY = 64;
const DIRTY_BANK_OFFSETS = Object.freeze({
  normalizationOutput: 0x203c000,
  waveOutcomes: 0x203d000,
  transport: 0x203f000,
  request: 0x2040000,
  template: 0x2080000,
  limit: 0x2100000,
});

function create(context) {
  const {
    s, live, code, events, b, root, saved,
    writeData, filename, plannerCycle, commitWrites,
    fieldCopyAttemptFactor, maxFieldSequence,
    reservationAccountingPollDelayMs,
    memorySettlePolls, memorySettleIntervalMs,
    call,
    raceLayout,
  } = context;
  check(commitWrites.length <= DIRTY_BANK_PAGE_CAPACITY,
    'field-copy dirty bank capacity exceeded');
  check(Number.isInteger(memorySettlePolls) && memorySettlePolls >= 2 &&
    Number.isInteger(memorySettleIntervalMs) && memorySettleIntervalMs >= 1,
  'post-wave settlement needs at least two bounded samples');
  const allocatorPollIntervalNs = 1_000_000;
  const {
    field: fieldMachineGeometry, gates, completionGates,
    pool: {resultBanks: poolResultBanks,
      completionResultBanks: poolCompletionResultBanks,
      sentinel: poolSentinel, resultBytes: poolResultBytes},
    summary: {base: waveSummaryBase, layout: waveLayout,
      memoryOffset: memorySummaryOffset,
      memoryTransportOffset: memoryTransportSummaryOffset,
      guardOffset: guardSummaryOffset, copy: summaryCopy,
      gather: makeWaveSummaryCalls},
    memory: {request: memoryRequest, template: memoryTemplate},
    guard: {completedFlag, completedDecision,
      resetExpectedFree, resetAccountingCharge,
      claimExpectedFree, claimExpectedTransientD0, claimAccountingCharge,
      guardExpectedFree, guardExpectedTransient70,
      guardExpectedTransientB0, guardExpectedTransientD0,
      guardAccountingCharge,
      claimAccountingResultOffset, guardAccountingResultOffset},
    requests: {addresses: requests, indices: requestIndex, triggerInput,
      compoundTriggerFlag, compoundTriggerRunFlag,
      compoundTriggerInputs, compoundTriggerRequests,
      compoundTriggerTemplates,
      reservationReleaseBase, reservationReleaseTemplate},
  } = raceLayout;
  const dirtyBytes = commitWrites.length * 4096;
  const outcomeBytes = maxFieldSequence * fieldCopyAttemptFactor * OUTCOME_BYTES;

  check(b + DIRTY_BANK_OFFSETS.normalizationOutput + 16 <=
      fieldMachineGeometry.waveOutcomes &&
    fieldMachineGeometry.waveOutcomes + outcomeBytes <=
      fieldMachineGeometry.dirtyTransport &&
    fieldMachineGeometry.dirtyTransport + commitWrites.length * 8 <=
      fieldMachineGeometry.dirtyRequest &&
    fieldMachineGeometry.dirtyRequest + dirtyBytes <=
      fieldMachineGeometry.dirtyTemplate &&
    fieldMachineGeometry.dirtyTemplate + dirtyBytes <=
      b + DIRTY_BANK_OFFSETS.limit,
  'field-copy arena ranges overlap');
  let compiled;

  async function prepareProgram(workerPool) {
    if (compiled) return compiled;
    const reservationBase = stage2Reservation.geometry(b);
    const stateBase = fieldMachineGeometry.stateBase;
    const at = field => stateBase + R[field];
    const rop = (name, args) => call(code[name].offset, args);
    const sdk = (name, args) => call(functions[name].offset, args);
    const reservation = stage2Reservation.build({sdk: live.sdk, code, functions,
      stateBase, rootHandle: root, addresses: reservationBase.addresses,
      synchronizer: stage2Reservation.TARGET_ADJACENT_SYNCHRONIZER,
      releaseRequestBase: reservationReleaseBase,
      releaseRequestTemplate: reservationReleaseTemplate,
      ownerHandleOutput: reservationBase.ownerHandleOutput});
    const precloseBarrierPage = Buffer.alloc(4096);

    if (!s.stage2ReservationTemplatesInstalled) {
      await s.write(reservationBase.templateBase,
        stage2Reservation.TEMPLATE_IMAGE);
      s.stage2ReservationTemplatesInstalled = true;
    }
    domainWire.control(3, Buffer.alloc(0), 9).copy(precloseBarrierPage);
    await s.write(reservationBase.addresses.wrapTemplate, precloseBarrierPage);
    const dirty = Buffer.alloc(commitWrites.length * 4096);

    commitWrites.forEach((item, index) => packet(1,
      Buffer.concat([u64(0), u64(item.offset), u64(item.size)]),
      {send: [{address: writeData, size: item.size, mode: 1}]})
      .copy(dirty, index * 4096));
    await s.write(fieldMachineGeometry.dirtyTemplate, dirty);
    const filenameBytes = Buffer.from(filename + '\0');
    const open = Buffer.alloc(4096);

    pathPacket(8, Buffer.from([3, 0, 0, 0]), fieldMachineGeometry.filename,
      filenameBytes.length).copy(open);
    await s.write(fieldMachineGeometry.openTemplate, open);
    await s.write(fieldMachineGeometry.filename, filenameBytes);
    const phaseRead = packet(0, Buffer.concat([u64(plannerCycle), u64(16)]),
      {receive: [{address: fieldMachineGeometry.phaseReadOutput,
        size: 16, mode: 1}]});

    await s.write(fieldMachineGeometry.phaseReadTemplate, phaseRead);
    const requestBytes = 16 * 4096;
    const copy = (destination, source, bytes) =>
      rop('memcpy', [destination, source, bytes, 0]);
    const saveTo = (step, address) => ({...step, saveResultTo: address});
    const saveResult = (step, field) => saveTo(step, at(field));

    const ordinaryCommitWrites = ORDINARY_COMMIT_DIRTY_BLOCKS;
    const dirtyWrites = (start, end) => commitWrites
      .slice(start, end)
      .flatMap((_, offset) => {
        const index = start + offset;

        return [
          copy(fieldMachineGeometry.dirtyRequest + index * 4096,
            fieldMachineGeometry.dirtyTemplate + index * 4096, 4096),
          saveTo(sdk('send', [fieldMachineGeometry.dirtyRequest + index * 4096,
            4096, {state32: R.fileHandle}, 0]),
          fieldMachineGeometry.dirtyTransport + index * 8),
        ];
      });
    const beforeRelease = physical => [
      ...gates.map(gate => call(events.code.clear.offset,
        [gate, 0, 0, 0])),
      copy(poolResultBanks[physical], poolSentinel, poolResultBytes),
      copy(poolCompletionResultBanks[physical], poolSentinel,
        completionGates.length * 8),
      copy(at('fileHandle'), poolSentinel, 32),
      rop('store64', [at('completionPollsRemaining'), SENTINEL, 0, 0]),
      rop('store64', [at('completionResultSource'), poolResultBanks[physical], 0, 0]),
      sdk('memset', [completedFlag, 0, 32, 0]),
      summaryCopy(resetExpectedFree, at('beforeFree'), 8),
      rop('addMemory64', [resetExpectedFree,
        -resetAccountingCharge, 0, 0]),
      summaryCopy(claimExpectedFree, at('beforeFree'), 8),
      rop('addMemory64', [claimExpectedFree,
        -claimAccountingCharge, 0, 0]),
      summaryCopy(claimExpectedTransientD0, at('beforeFree'), 8),
      rop('addMemory64', [claimExpectedTransientD0,
        -claimAccountingCharge - CLAIM_ACCOUNTING.allowedExtras[1], 0, 0]),
      summaryCopy(guardExpectedFree, at('beforeFree'), 8),
      rop('addMemory64', [guardExpectedFree,
        -guardAccountingCharge, 0, 0]),
      summaryCopy(guardExpectedTransient70, at('beforeFree'), 8),
      rop('addMemory64', [guardExpectedTransient70,
        -guardAccountingCharge - FINAL_ACCOUNTING.allowedExtras[1], 0, 0]),
      summaryCopy(guardExpectedTransientB0, at('beforeFree'), 8),
      rop('addMemory64', [guardExpectedTransientB0,
        -guardAccountingCharge - FINAL_ACCOUNTING.allowedExtras[2], 0, 0]),
      summaryCopy(guardExpectedTransientD0, at('beforeFree'), 8),
      rop('addMemory64', [guardExpectedTransientD0,
        -guardAccountingCharge - FINAL_ACCOUNTING.allowedExtras[3], 0, 0]),
      copy(requests[requestIndex.commit],
        fieldMachineGeometry.requestTemplate, requestBytes),
      copy(triggerInput, {state64: R.payloadPointer}, 0x800),
      ...compoundTriggerInputs.slice(1).map((input, index) =>
        copy(input, fieldMachineGeometry.payloads + (index + 1) * 0x800,
          0x800)),
      ...compoundTriggerRequests.slice(1).map((request, index) =>
        copy(request, compoundTriggerTemplates[index + 1], 4096)),
      copy(requests[requestIndex.trigger] + 8,
        {state64: R.descriptorPointer}, 8),
      copy(fieldMachineGeometry.openRequest, fieldMachineGeometry.openTemplate,
        4096),
      saveResult(sdk('send', [fieldMachineGeometry.openRequest, 4096, saved, 0]),
        'fileOpenTransport'),
      saveResult(rop('load32',
        [fieldMachineGeometry.openRequest + 12, 0, 0, 0]), 'fileHandle'),
      ...dirtyWrites(0, ordinaryCommitWrites),
    ];
    const afterDirtyWrites = [
      saveResult(sdk('close', [{state32: R.fileHandle}, 0, 0, 0]),
        'fileCloseResult'),
    ];

    const gather = physical => [
      ...makeWaveSummaryCalls(poolResultBanks[physical]),
      summaryCopy(at('waveBefore'), at('beforeFree'), 8),
      summaryCopy(at('waveHeld'), at('heldFree'), 8),
    ];
    const recordWaveEvidence = [
      rop('addMemory64', [at('outcomePointer'), 8, 0, 0]),
      summaryCopy({state64: R.outcomePointer},
        waveSummaryBase + waveLayout.byRole.guard0.startOffset, 8),
      rop('addMemory64', [at('outcomePointer'), 8, 0, 0]),
      summaryCopy({state64: R.outcomePointer},
        waveSummaryBase + waveLayout.byRole.guard2.startOffset, 8),
      rop('addMemory64', [at('outcomePointer'), 8, 0, 0]),
      summaryCopy({state64: R.outcomePointer},
        waveSummaryBase + waveLayout.byRole.release.endOffset, 8),
      rop('addMemory64', [at('outcomePointer'), 8, 0, 0]),
      summaryCopy({state64: R.outcomePointer},
        at('waveHeld'), 8),
      rop('addMemory64', [at('outcomePointer'), 8, 0, 0]),
      summaryCopy({state64: R.outcomePointer},
        waveSummaryBase + waveLayout.byRole.guardAccounting.replyOffset + 72,
        8),
      rop('addMemory64', [at('outcomePointer'), -40, 0, 0]),
    ];

    const initialCalls = [call(code.identity64.offset, [0, 0, 0, 0])];
    const zero64 = address => rop('memoryZero64', [address, 0, 0, 0]);
    const equal32 = (address, value) =>
      rop('equal64', [{u32: address}, value, 0, 0]);
    const less = (left, right) =>
      rop('memoryLessThan64', [left, right, 0, 0]);
    const prior32 = result => ({result, bits: 32});
    const append = (prefix, name, args) => {
      prefix.push(rop(name, args));

      return prefix.length - 1;
    };

    const combine = (prefix, indices) => {
      let result = indices[0];

      for (const index of indices.slice(1)) result = append(prefix, 'and32',
        [prior32(result), prior32(index), 0, 0]);

      return result;
    };

    const branch = (test, zero, nonzero, prefix = []) =>
      ({prefix, test, normalized: true, zero, nonzero});
    const jump = (prefix, target) => branch(
      rop('identity64', [1, 0, 0, 0]), target, target, prefix);
    const recordOutcome = value => rop('store64',
      [{state64: R.outcomePointer}, value, 0, 0]);
    const settleSample = [
      summaryCopy(memoryRequest, memoryTemplate, 4096),
      saveTo(sdk('send', [memoryRequest, 4096, root, 0]),
      waveSummaryBase + memoryTransportSummaryOffset),
    ];
    const settleMemory = [
      rop('sleep', [memorySettleIntervalMs * 1000000, 0, 0, 0]),
      ...settleSample,
      summaryCopy(waveSummaryBase + memorySummaryOffset,
        memoryRequest, 256),
      summaryCopy(at('observedFree'),
        memoryRequest + stage2Reservation.MEMORY_FREE, 8),
      rop('incrementMemory64', [at('settlePollsUsed'), 0, 0, 0])];
    const settleTransportChecks = [
      rop('memoryZero64',
        [waveSummaryBase + memoryTransportSummaryOffset, 0, 0, 0]),
      rop('equal64',
        [{u32: waveSummaryBase + memorySummaryOffset + 24}, 0, 0, 0]),
    ];
    const settleBaselineChecks = [
      rop('memoryEqual64',
        [at('baselinePrevious'), at('waveBefore'), 0, 0]),
      rop('memoryEqual64',
        [waveSummaryBase + memorySummaryOffset + 72,
          at('waveBefore'), 0, 0]),
    ];
    const replyResult = role => waveSummaryBase +
      waveLayout.byRole[role].replyOffset + 24;
    const compoundRoles = waveLayout.ipc
      .map(item => item.role)
      .filter(role => /^trigger[1-9][0-9]*$/.test(role));
    const orderChecks = [
      ['commit', 'startOffset', 'trigger', 'startOffset'],
      ['trigger', 'endOffset', 'commit', 'endOffset'],
      ['guard0', 'startOffset', 'trigger', 'startOffset'],
      ['trigger', 'endOffset', 'guard0', 'endOffset'],
      ['guard1', 'startOffset', 'trigger', 'startOffset'],
      ['trigger', 'endOffset', 'guard1', 'endOffset'],
      ['guard2', 'startOffset', 'trigger', 'startOffset'],
      ['trigger', 'endOffset', 'guard2', 'endOffset'],
      ['release', 'endOffset', 'guard0', 'startOffset'],
      ['release', 'endOffset', 'guard1', 'startOffset'],
      ['release', 'endOffset', 'guard2', 'startOffset'],
    ].map(([leftRole, leftField, rightRole, rightField]) =>
      less(waveSummaryBase + waveLayout.byRole[leftRole][leftField],
        waveSummaryBase + waveLayout.byRole[rightRole][rightField]));
    const dirtyTransportChecks = (start, end) => commitWrites
      .slice(start, end)
      .flatMap((_, offset) => {
        const index = start + offset;

        return [
          zero64(fieldMachineGeometry.dirtyTransport + index * 8),
          equal32(fieldMachineGeometry.dirtyRequest + index * 4096 + 24, 0),
        ];
      });
    const transportChecks = [
      zero64(at('fileOpenTransport')),
      equal32(fieldMachineGeometry.openRequest + 24, 0),
      rop('memoryNonzero32', [at('fileHandle'), 0, 0, 0]),
      ...dirtyTransportChecks(0, ordinaryCommitWrites),
      zero64(at('fileCloseResult')),
      ...waveLayout.ipc.filter(item => !compoundRoles.includes(item.role)).map(item =>
        zero64(waveSummaryBase + item.transportOffset)),
      zero64(waveSummaryBase + memoryTransportSummaryOffset),
      zero64(waveSummaryBase + memoryTransportSummaryOffset + 8),
      equal32(waveSummaryBase + memorySummaryOffset + 24, 0),
    ];
    const commonOutcomeChecks = [
      ...['commit', 'release',
        'guardAccountingReset', 'claimAccounting', 'guardAccounting']
        .map(role => equal32(replyResult(role), 0)),
    ];
    const guardOutcomeChecks = claimRejected => Object.entries(
      expectedGuardResults(claimRejected))
      .map(([role, result]) => equal32(replyResult(role), result));
    const outcomeChecks = [...commonOutcomeChecks,
      ...guardOutcomeChecks(false)];
    const claimAbortOutcomeChecks = [...commonOutcomeChecks,
      ...guardOutcomeChecks(true)];
    const canonicalResult = (role, expected) => {
      const prefix = [];
      const result = append(prefix, 'load32', [replyResult(role), 0, 0, 0]);
      const canonical = append(prefix, 'and32',
        [prior32(result), 0x3fffff, 0, 0]);

      return {prefix, test: rop('equal64',
        [{result: canonical, bits: 32}, expected, 0, 0])};
    };

    const timingChecks = [...orderChecks];
    const sequenceAdvanceCalls = [
      rop('addMemory64',
        [at('payloadPointer'), 0x800, 0, 0]),
      rop('addMemory64',
        [at('descriptorPointer'), 8, 0, 0]),
      rop('store64', [at('acceptedRemaining'), 1, 0, 0]),
    ];
    const semanticReadPrefix = () => [
      sdk('memset',
        [fieldMachineGeometry.phaseReadOutput, 0xa5, 16, 0]),
      summaryCopy(fieldMachineGeometry.phaseReadRequest,
        fieldMachineGeometry.phaseReadTemplate, 4096),
      saveResult(sdk('send', [fieldMachineGeometry.phaseReadRequest, 4096,
        {state32: R.phaseCandidateHandle}, 0]), 'phaseTransport'),
      rop('memoryZero64',
        [at('phaseTransport'), 0, 0, 0]),
      rop('equal64',
        [{u32: fieldMachineGeometry.phaseReadRequest + 24}, 0, 0, 0]),
      rop('memoryEqual64',
        [fieldMachineGeometry.phaseReadOutput,
          fieldMachineGeometry.phaseReadExpected, 0, 0]),
      rop('memoryEqual64',
        [fieldMachineGeometry.phaseReadOutput + 8,
          fieldMachineGeometry.phaseReadExpected + 8, 0, 0]),
    ];

    const phaseTransitionBlocks = {};
    phaseTransitionBlocks['phase-complete-after-rebuild'] = branch(
      rop('memoryEqualValue64', [at('finalizeMode'), 2, 0, 0]),
      'accepted', 'selection-read',
      [rop('decrementMemory64', [at('phaseRemaining'), 0, 0, 0])]);

    const selectionPrefix = semanticReadPrefix();
    const selectionTarget = combine(selectionPrefix, [3, 4, 5, 6]);
    const selectionReadable = combine(selectionPrefix, [3, 4]);

    selectionPrefix.push({...rop('store64',
      [at('selectionReadable'),
        {result: selectionReadable, bits: 64}, 0, 0]), discardResult: true});
    phaseTransitionBlocks['selection-read'] = branch({result: selectionTarget},
      'selection-nontarget', 'accepted', selectionPrefix);
    phaseTransitionBlocks['selection-nontarget'] = branch(
      rop('memoryNonzero64',
        [at('terminalReadAfterReservationMissUsed'), 0, 0, 0]),
      'selection-retryable', 'semantic-terminal-read-failed');
    phaseTransitionBlocks['selection-retryable'] = branch(
      rop('memoryNonzero64', [at('selectionReadable'), 0, 0, 0]),
      'phase-invalid', 'selection-budget');
    phaseTransitionBlocks['selection-budget'] = branch(
      rop('memoryZero64', [at('phaseRemaining'), 0, 0, 0]),
      'selection-retry', 'phase-invalid');
    phaseTransitionBlocks['selection-retry'] = jump([
      rop('store64', [at('fieldsRemaining'), 1, 0, 0]),
      rop('store64', [at('acceptedRemaining'), 1, 0, 0]),
    ], 'select-generation');
    // Retained conversion is already on its final qualified copy. If only
    // the reservation rebuilt for semantic readback was disturbed, one read
    // may still prove the completed transaction. It must never enter the
    // ordinary selection-retry path or launch another malformed wave.
    phaseTransitionBlocks['phase-invalid'] = jump([
      rop('store64', [at('seriesTerminal'), 5, 0, 0]),
    ], 'phase-invalid-done');
    const terminal = (status, calls = []) => ({calls: [...calls,
      rop('store64', [at('seriesTerminal'), status, 0, 0]),
      rop('identity64', [status, 0, 0, 0])]});
    const selectGeneration = (zero, nonzero) => branch(
      rop('memoryNonzero32', [at('startGeneration'), 0, 0, 0]), zero, nonzero);
    const combinedBranch = (tests, zero, nonzero) => {
      const calls = [...tests];
      const result = combine(calls, tests.map((_, index) => index));

      return branch({result}, zero, nonzero, calls);
    };

    const blocks = {...phaseTransitionBlocks};
    const addReservationPoll = (name, success) => {
      const check = name + '-check';
      const accounting = name + '-accounting';
      const budget = name + '-budget';
      const restore = name + '-restore';

      blocks[name] = jump([
        rop('sleep',
          [reservationAccountingPollDelayMs * 1000000, 0, 0, 0]),
        rop('decrementMemory64',
          [at('reservationAccountingPollsRemaining'), 0, 0, 0]),
        ...reservation.poll,
      ], check);
      blocks[check] = combinedBranch(reservation.pollChecks,
        'invalid-terminal-reservation', accounting);
      // `beforeFree` was sampled before the reservation was rebuilt and can
      // include unrelated transient FS work.  Poll the live held value until
      // it once again implies the series' pinned absolute baseline, then
      // restore the stale pre-open sample before starting another wave.
      blocks[accounting] = branch(reservation.expectedCheck,
        budget, restore);
      blocks[restore] = jump(reservation.restoreExpected, success);
      blocks[budget] = branch(
        rop('memoryZero64',
          [at('reservationAccountingPollsRemaining'), 0, 0, 0]),
        name, 'reservation-accounting-poll-exhausted');
    };

    // A semantic read allocates four persistent class-2 FS objects. Rebuild
    // the reservation before that read, while the worker window is already
    // settled, so those objects cannot occupy chunks on the protected page.
    // Successful readback then carries this already-complete reservation into
    // the next phase or terminal instead of rebuilding a second time.
    const addRebuildLoop = (name, operation, complete) => {
      blocks[name] = branch(operation.test, complete, name,
        operation.prefix);
    };
    const addSynchronizedRebuild = (name, complete) => {
      const sync = reservation.synchronization;
      const block = suffix => name + '-' + suffix;

      addRebuildLoop(block('open-temporary'), reservation.loop,
        block('prepare-retired-first'));
      blocks[block('prepare-retired-first')] = jump(
        sync.prepareRetiredFirst, block('copy-retired-first'));
      addRebuildLoop(block('copy-retired-first'), sync.copyLoop,
        block('prepare-retired-second'));
      blocks[block('prepare-retired-second')] = jump(
        sync.prepareRetiredSecond, block('copy-retired-second'));
      addRebuildLoop(block('copy-retired-second'), sync.copyLoop,
        block('prepare-retired-sends'));
      blocks[block('prepare-retired-sends')] = jump(
        sync.prepareRetiredSends, block('close-retired'));
      addRebuildLoop(block('close-retired'), reservation.loop,
        block('prepare-reservation-prefix'));
      blocks[block('prepare-reservation-prefix')] = jump(
        sync.prepareReservationPrefix, block('open-prefix'));
      addRebuildLoop(block('open-prefix'), reservation.loop,
        block('prepare-release-patches'));
      blocks[block('prepare-release-patches')] = jump(
        sync.prepareReleasePatches, block('patch-release'));
      addRebuildLoop(block('patch-release'), sync.copyLoop,
        block('finish'));
      blocks[block('finish')] = jump(sync.finish, complete);

      return block('open-temporary');
    };

    blocks['phase-complete'] = jump([
      rop('store64', [at('reservationRebuildMatched'), 0, 0, 0]),
      ...reservation.before,
    ], addSynchronizedRebuild('semantic-rebuild', 'semantic-rebuild-check'));
    blocks['semantic-rebuild-check'] = combinedBranch(reservation.checks,
      'invalid-terminal-reservation', 'semantic-rebuild-accounting');
    blocks['semantic-rebuild-accounting'] = combinedBranch(
      reservation.lowWaterChecks, 'semantic-rebuild-low-water-miss',
      'semantic-rebuild-total-accounting');
    blocks['semantic-rebuild-low-water-miss'] = branch(
      rop('memoryNonzero64',
        [at('terminalReadAfterReservationMissAllowed'), 0, 0, 0]),
      'invalid-reservation-low-water', 'semantic-rebuild-terminal-read');
    blocks['semantic-rebuild-terminal-read'] = jump([
      rop('store64',
        [at('terminalReadAfterReservationMissUsed'), 1, 0, 0]),
      rop('decrementMemory64', [at('phaseRemaining'), 0, 0, 0]),
    ], 'selection-read');
    blocks['semantic-rebuild-total-accounting'] = branch(
      reservation.rebuildCheck, 'semantic-rebuild-budget',
      'semantic-rebuild-local-qualified');
    blocks['semantic-rebuild-local-qualified'] = jump([
      rop('store64', [at('reservationRebuildMatched'), 1, 0, 0]),
    ], 'semantic-rebuild-expected');
    blocks['semantic-rebuild-expected'] = branch(
      reservation.expectedCheck, 'semantic-rebuild-budget',
      'phase-complete-after-rebuild');
    blocks['semantic-rebuild-budget'] = branch(
      rop('memoryZero64',
        [at('reservationAccountingPollsRemaining'), 0, 0, 0]),
      'semantic-accounting-poll', 'reservation-accounting-poll-exhausted');
    addReservationPoll('semantic-accounting-poll',
      'phase-complete-after-rebuild');
    const baselinePrefix = [
      rop('sleep', [allocatorPollIntervalNs, 0, 0, 0]),
      summaryCopy(reservationBase.addresses.memory,
        reservationBase.addresses.memoryTemplate, 4096),
      saveTo(sdk('send', [reservationBase.addresses.memory, 4096, root, 0]),
        at('transport') + stage2Reservation.TRANSPORT.before0),
      summaryCopy(at('observedFree'),
        reservationBase.addresses.memory + stage2Reservation.MEMORY_FREE, 8),
      rop('incrementMemory64', [at('baselineSamples'), 0, 0, 0]),
    ];
    const baselineChecks = [
      zero64(at('transport') + stage2Reservation.TRANSPORT.before0),
      equal32(reservationBase.addresses.memory + 24, 0),
    ];
    const baselineCalls = [...baselinePrefix, ...baselineChecks];
    const baselineResult = combine(baselineCalls,
      baselineChecks.map((_, index) => baselinePrefix.length + index));

    blocks['baseline-start'] = jump([
      summaryCopy(at('allocationCheck'), at('heldFree'), 8),
      rop('store64', [at('baselineSamples'), 0, 0, 0]),
      rop('store64', [at('settlePollsUsed'), 0, 0, 0]),
    ], 'baseline-reset');
    blocks['baseline-reset'] = branch({result: baselineResult},
      'invalid-baseline-transport', 'baseline-capture', baselineCalls);
    blocks['baseline-capture'] = jump([
      summaryCopy(at('baselinePrevious'), at('observedFree'), 8),
    ], 'baseline-verify');
    blocks['baseline-verify'] = branch({result: baselineResult},
      'invalid-baseline-transport', 'baseline-compare', baselineCalls);
    blocks['baseline-compare'] = combinedBranch([
      rop('memoryEqual64',
        [at('baselinePrevious'), at('heldFree'), 0, 0]),
      rop('memoryEqual64',
        [at('observedFree'), at('heldFree'), 0, 0]),
    ], 'invalid-baseline-quiescence', 'baseline-ready');
    blocks['baseline-ready'] = jump([
      summaryCopy(at('heldFree'), at('observedFree'), 8),
      summaryCopy(at('beforeFree'), at('observedFree'), 8),
      rop('store64', [at('settlePollsUsed'), 0, 0, 0]),
      rop('addMemory64', [at('beforeFree'),
        stage2Reservation.RESERVATION_BYTES, 0, 0]),
    ], 'select-generation');
    const maxWaves = maxFieldSequence * fieldCopyAttemptFactor;
    const visits = [Math.ceil(maxWaves / 2), Math.floor(maxWaves / 2)];

    for (let generation = 0; generation < 2; generation++) {
      const suffix = generation ? 'b' : 'a';
      const release = 'release-' + suffix;
      const preclose = 'preclose-' + suffix;
      const precloseNext = 'preclose-next-' + suffix;
      const precloseBarrier = 'preclose-barrier-' + suffix;
      const releasePrepared = 'release-prepared-' + suffix;

      const releasePrefix = [
        rop('addMemory64', [at('outcomePointer'), OUTCOME_BYTES, 0, 0]),
        recordOutcome(OUTCOME.UNKNOWN),
        ...beforeRelease(generation),
      ];

      blocks[release] = jump([
        ...releasePrefix,
        ...dirtyWrites(ordinaryCommitWrites, commitWrites.length),
      ], releasePrepared);
      blocks[releasePrepared] = jump([
        ...afterDirtyWrites,
        rop('store64', [at('devicePointer'), reservationReleaseBase, 0, 0]),
        rop('store64', [at('deviceRemaining'),
          stage2Reservation.OBJECT_COUNT, 0, 0]),
      ], preclose);
      blocks[releasePrepared].maxVisits = visits[generation];
      blocks[preclose] = branch(
        zero64(at('transport') + stage2Reservation.TRANSPORT.closeOwner),
        'invalid-wave-transport', precloseNext, [
          saveTo(sdk('send', [{state64: R.devicePointer}, 4096,
            {state32: R.owner}, 0]),
          at('transport') + stage2Reservation.TRANSPORT.closeOwner),
          rop('addMemory64', [at('devicePointer'), 4096, 0, 0]),
          rop('decrementMemory64', [at('deviceRemaining'), 0, 0, 0]),
        ]);
      blocks[precloseNext] = branch(
        zero64(at('deviceRemaining')), preclose, precloseBarrier);
      const precloseBarrierCalls = [
        copy(reservationBase.addresses.wrap,
          reservationBase.addresses.wrapTemplate, 4096),
        saveTo(sdk('send', [reservationBase.addresses.wrap, 4096,
          {state32: R.owner}, 0]),
        at('transport') + stage2Reservation.TRANSPORT.wrap),
      ];
      const precloseTransport = precloseBarrierCalls.push(
        zero64(at('transport') + stage2Reservation.TRANSPORT.wrap)) - 1;
      const precloseResult = precloseBarrierCalls.push(
        equal32(reservationBase.addresses.wrap + 24, 0)) - 1;
      const precloseValid = combine(precloseBarrierCalls,
        [precloseTransport, precloseResult]);

      blocks[precloseBarrier] = branch({result: precloseValid},
        'invalid-wave-transport', 'launch-' + suffix,
        precloseBarrierCalls);
      const launch = 'launch-' + suffix;

      blocks[launch] = jump([
        copy(reservationBase.addresses.wrap,
          reservationBase.addresses.wrapTemplate, 4096),
        summaryCopy(at('completionPollsRemaining'),
          at('completionPollLimit'), 8),
        call(events.code.signal.offset,
          [workerPool.startGates[generation], 0, 0, 0]),
      ], 'completion-' + suffix + '-0');
      blocks[release].maxVisits = visits[generation];

      for (let index = 0; index < completionGates.length; index++) {
        const completion = 'completion-' + suffix + '-' + index;
        const pause = 'pause-' + suffix + '-' + index;
        const ready = [
          rop('store64', [at('completionIndex'), index, 0, 0]),
          call(events.code.tryWait.offset,
            [completionGates[index], 0, 0, 0]),
          rop('load64', [poolCompletionResultBanks[generation] + index * 8,
            0, 0, 0]),
          rop('equal64', [{result: 2, bits: 64}, SENTINEL, 0, 0]),
          rop('equal64', [{result: 3, bits: 32}, 0, 0, 0]),
          rop('and32', [{result: 1, bits: 32},
            {result: 4, bits: 32}, 0, 0]),
        ];

        blocks[completion] = branch({result: 5}, pause,
          index + 1 < completionGates.length ?
            'completion-' + suffix + '-' + (index + 1) :
            'completion-minimum-' + suffix,
          ready);
        blocks[pause] = branch(
          rop('memoryZero64', [at('completionPollsRemaining'), 0, 0, 0]),
          completion, 'completion-timeout', [
            rop('sleep', [1000000, 0, 0, 0]),
            rop('decrementMemory64',
              [at('completionPollsRemaining'), 0, 0, 0]),
          ]);
      }

      blocks['completion-minimum-' + suffix] = branch(
        less(at('completionPollsRemaining'), at('completionPollsMinimum')),
        'gather-' + suffix, 'completion-minimum-update-' + suffix);
      blocks['completion-minimum-update-' + suffix] = jump([
        summaryCopy(at('completionPollsMinimum'),
          at('completionPollsRemaining'), 8),
      ], 'gather-' + suffix);

      blocks['gather-' + suffix] = jump([
        ...gather(generation),
        ...recordWaveEvidence,
        rop('store32', [at('startGeneration'), generation, 0, 0]),
        rop('decrementMemory64', [at('waveRemaining'), 0, 0, 0]),
      ], 'check-0');
      const rebuild = 'retry-rebuild-start-' + suffix;

      blocks[rebuild] = jump([
        rop('store64', [at('reservationRebuildMatched'), 0, 0, 0]),
        ...reservation.before,
      ], addSynchronizedRebuild('retry-rebuild-' + suffix,
        'retry-check-' + suffix + '-0'));
      const retryChecks = [reservation.checks, reservation.lowWaterChecks,
        [reservation.rebuildCheck, reservation.expectedCheck]];

      retryChecks.forEach((checks, index) => {
        const name = 'retry-check-' + suffix + '-' + index;

        blocks[name] = combinedBranch(checks,
          index === 2 ? 'retry-rebuild-budget-' + suffix :
            index === 1 ? 'invalid-reservation-low-water' :
              'invalid-reservation-' + suffix,
          index === 2 ? 'retry-budget-' + suffix :
            'retry-check-' + suffix + '-' + (index + 1));
      });
      blocks['retry-rebuild-budget-' + suffix] = branch(
        rop('memoryZero64',
          [at('reservationAccountingPollsRemaining'), 0, 0, 0]),
        'retry-accounting-poll-' + suffix,
        'reservation-accounting-poll-exhausted');
      addReservationPoll('retry-accounting-poll-' + suffix,
        'retry-budget-' + suffix);
      blocks['accept-' + suffix] = jump([
        rop('decrementMemory64', [at('acceptedRemaining'), 0, 0, 0]),
      ], 'sequence-' + suffix);
      blocks['sequence-' + suffix] = branch(
        rop('memoryZero64', [at('fieldsRemaining'), 0, 0, 0]),
        'sequence-advance-' + suffix, 'phase-complete',
        [rop('decrementMemory64', [at('fieldsRemaining'), 0, 0, 0])]);
      blocks['sequence-advance-' + suffix] = jump(sequenceAdvanceCalls,
        rebuild);
      blocks['retry-budget-' + suffix] = branch(
        rop('memoryZero64', [at('waveRemaining'), 0, 0, 0]),
        generation ? 'release-a' : 'release-b', 'budget-exhausted');
    }

    blocks['check-0'] = combinedBranch([
      ...transportChecks,
      ...dirtyTransportChecks(ordinaryCommitWrites, commitWrites.length),
    ], 'invalid-wave-transport', 'check-1');
    // Prove a guard-requested empty-path abort before requiring the allocator
    // to return to its prior baseline. A persistent background allocation can
    // prevent settlement without changing the fact that no malformed copy was
    // sent. The ordinary post-settlement outcome checks deliberately repeat
    // this validation before terminating the attempt as placement interference.
    blocks['check-1'] = jump([], 'pre-settle-guard-completed');
    // The protected copy is already complete. Ignore transient interval minima
    // while waiting for two consecutive reports at the pinned absolute
    // baseline; only then may the central-page reservation be rebuilt.
    blocks['settle-entry'] = jump([
      rop('store64', [at('baselinePrevious'), 0, 0, 0]),
      rop('store64',
        [at('postWaveSettlePollsRemaining'), memorySettlePolls - 1, 0, 0]),
    ], 'settle');
    blocks.settle = jump(settleMemory, 'settle-transport');
    blocks['settle-transport'] = combinedBranch(settleTransportChecks,
      'invalid-memory-restoration', 'settle-baseline');
    blocks['settle-baseline'] = combinedBranch(settleBaselineChecks,
      'settle-retry', 'check-2');
    blocks['settle-retry'] = branch(
      rop('memoryZero64',
        [at('postWaveSettlePollsRemaining'), 0, 0, 0]),
      'settle-record', 'invalid-memory-restoration', [
        summaryCopy(at('baselinePrevious'), at('observedFree'), 8),
      ]);
    blocks['settle-record'] = jump([
        rop('decrementMemory64',
          [at('postWaveSettlePollsRemaining'), 0, 0, 0]),
    ], 'settle');
    blocks['check-2'] = combinedBranch(outcomeChecks,
      'invalid-wave-outcome', 'outcome-guard-completed');
    const guardDecisions = [
      ['completed', waveSummaryBase + guardSummaryOffset +
        completedDecision - completedFlag],
      ['claim-accounting', waveSummaryBase + claimAccountingResultOffset],
      ['guard-accounting', waveSummaryBase + guardAccountingResultOffset],
    ];

    guardDecisions.forEach(([name, decision], index) => {
      blocks['outcome-guard-' + name] = branch(
        rop('memoryNonzero32', [decision, 0, 0, 0]),
        index + 1 < guardDecisions.length ?
          'outcome-guard-' + guardDecisions[index + 1][0] :
          'outcome-trigger-normal',
        'outcome-trigger-abort');
    });

    const addCanonicalCheck = (name, role, expected, zero, nonzero) => {
      const check = canonicalResult(role, expected);

      blocks[name] = branch(check.test, zero, nonzero, check.prefix);
    };
    const compoundCheck = (expected, includeTiming) => {
      const prefix = [], results = [];

      for (const role of compoundRoles) {
        results.push(append(prefix, 'memoryZero64',
          [waveSummaryBase + waveLayout.byRole[role].transportOffset,
            0, 0, 0]));
        const raw = append(prefix, 'load32', [replyResult(role), 0, 0, 0]);
        const canonical = append(prefix, 'and32',
          [prior32(raw), 0x3fffff, 0, 0]);

        results.push(append(prefix, 'equal64',
          [{result: canonical, bits: 32}, expected, 0, 0]));
      }
      if (includeTiming) {
        const last = waveLayout.byRole[compoundRoles.at(-1)];

        for (const role of ['commit', 'guard0', 'guard1', 'guard2'])
          results.push(append(prefix, 'memoryLessThan64',
            [waveSummaryBase + last.endOffset,
              waveSummaryBase + waveLayout.byRole[role].endOffset, 0, 0]));
      }

      return {prefix, test: {result: combine(prefix, results)}};
    };
    const compoundAbort = compoundCheck(0x2eea02, false);
    const compoundNormal = compoundCheck(0x2eec02, true);
    blocks['pre-settle-guard-completed'] = branch(
      rop('memoryNonzero32',
        [waveSummaryBase + claimAccountingResultOffset, 0, 0, 0]),
      'pre-settle-guard-completed-flag', 'pre-settle-claim-abort-check');
    blocks['pre-settle-guard-completed-flag'] = branch(
      rop('memoryNonzero32', [waveSummaryBase + guardSummaryOffset +
        completedDecision - completedFlag, 0, 0, 0]),
      'pre-settle-guard-accounting', 'pre-settle-abort-check');
    blocks['pre-settle-guard-accounting'] = branch(
      rop('memoryNonzero32',
        [waveSummaryBase + guardAccountingResultOffset, 0, 0, 0]),
      'settle-entry', 'pre-settle-abort-check');
    blocks['pre-settle-claim-abort-check'] = combinedBranch(
      claimAbortOutcomeChecks,
      'invalid-wave-outcome', 'pre-settle-trigger-abort');
    blocks['pre-settle-abort-check'] = combinedBranch(outcomeChecks,
      'invalid-wave-outcome', 'pre-settle-trigger-abort');
    addCanonicalCheck('pre-settle-trigger-abort', 'trigger', 0x2eea02,
      'invalid-wave-outcome', 'pre-settle-compound-abort-select');
    blocks['pre-settle-compound-abort-select'] = branch(
      zero64(compoundTriggerRunFlag), 'pre-settle-compound-abort',
      'pre-settle-safe-abort');
    blocks['pre-settle-compound-abort'] = branch(compoundAbort.test,
      'invalid-wave-outcome', 'pre-settle-safe-abort', compoundAbort.prefix);
    blocks['pre-settle-safe-abort'] = jump([
      recordOutcome(OUTCOME.ABORTED_BEFORE_COPY),
    ], 'pre-copy-interference');

    addCanonicalCheck('outcome-trigger-abort', 'trigger', 0x2eea02,
      'invalid-wave-outcome', 'outcome-compound-abort-select');
    blocks['outcome-compound-abort-select'] = branch(
      zero64(compoundTriggerRunFlag), 'outcome-compound-abort',
      'outcome-safe-abort');
    blocks['outcome-compound-abort'] = branch(compoundAbort.test,
      'invalid-wave-outcome', 'outcome-safe-abort', compoundAbort.prefix);
    addCanonicalCheck('outcome-trigger-normal', 'trigger', 0x2eec02,
      'invalid-wave-outcome', 'check-3');
    // A failed placement predicate invalidates this released reservation.
    // Do not rebuild locally or admit another wave from the same attempt.
    blocks['outcome-safe-abort'] = jump([
      recordOutcome(OUTCOME.ABORTED_BEFORE_COPY),
    ], 'pre-copy-interference');

    blocks['check-3'] = branch(zero64(compoundTriggerRunFlag),
      'check-compound-normal', 'check-timing');
    blocks['check-compound-normal'] = branch(compoundNormal.test,
      'invalid-wave-outcome', 'check-timing', compoundNormal.prefix);
    blocks['check-timing'] = combinedBranch(timingChecks,
      'outcome-timing-reject', 'outcome-qualified');
    blocks['outcome-timing-reject'] = terminal(8, [
      recordOutcome(OUTCOME.TRIGGERED_TIMING_REJECTED),
    ]);
    blocks['outcome-qualified'] = jump([
      recordOutcome(OUTCOME.QUALIFIED),
    ], 'accept-select');
    blocks['completion-timeout'] = terminal(3, [rop('memcpy',
      [at('completionResults'), {state64: R.completionResultSource},
        poolResultBytes, 0])]);
    blocks['reject-select'] = selectGeneration(
      'retry-rebuild-start-a', 'retry-rebuild-start-b');
    blocks['accept-select'] = selectGeneration('accept-a', 'accept-b');

    blocks.accepted = jump([
      rop('store64', [at('seriesTerminal'), 1, 0, 0]),
    ], 'accepted-done');
    blocks['accepted-done'] = terminal(1);
    blocks['pre-copy-interference'] = terminal(9);
    blocks['phase-invalid-done'] = terminal(5);

    blocks['invalid-baseline-quiescence'] = terminal(6);
    blocks['invalid-baseline-transport'] = terminal(7);
    blocks['budget-exhausted'] = terminal(0);

    [
      ['invalid-wave-transport', 1],
      ['invalid-memory-restoration', 2],
      ['invalid-wave-outcome', 3],
      ['invalid-reservation-a', 4],
      ['invalid-reservation-b', 5],
      ['invalid-terminal-reservation', 4],
      ['invalid-reservation-low-water', 6],
      ['semantic-terminal-read-failed', 7],
    ].forEach(([name, reason]) => {
      blocks[name] = terminal(2, [
        rop('store64', [at('invalidReason'), reason, 0, 0]),
      ]);
    });

    blocks['reservation-accounting-poll-exhausted'] = terminal(4);

    const program = {state: Buffer.from(reservation.state),
      entry: 'baseline-start', prefix: initialCalls,
      blocks: {'select-generation': selectGeneration('release-a', 'release-b'),
        ...blocks}, exhausted: terminal(0).calls};

    compiled = {program, reservation};

    return compiled;
  }

  return {prepareProgram};
}

module.exports = {create, OUTCOME, OUTCOME_BYTES,
  ORDINARY_COMMIT_DIRTY_BLOCKS, RETAINED_COMMIT_DIRTY_BLOCKS,
  COMMIT_FILE_BYTES,
  DIRTY_BANK_PAGE_CAPACITY, DIRTY_BANK_OFFSETS};
