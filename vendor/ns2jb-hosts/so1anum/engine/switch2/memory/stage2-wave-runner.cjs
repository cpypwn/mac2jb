// Upload one field-copy series, run it through the persistent worker pool, and
// turn its compact console-side evidence into the host report.
const {check, u64} = require('./session.cjs');
const {packPages} = require('./session-tools.cjs');
const {pathPacket} = require('./paths.cjs');
const stage2WorkerPool = require('./stage2-worker-pool.cjs');
const stage2Reservation = require('./stage2-reservation-plan.cjs');
const {OUTCOME_BYTES} = require('./stage2-field-copy-machine.cjs');
const {safePreCopyOutcomes, captureLastWaveSummary,
  decodeWaveOutcomes,
  transactionUnchangedAfterPreCopyAbort,
  classifyReleasedPreCopyTransition,
  semanticVerificationDelta,
  transactionReachedSemanticVerification} =
  require('./stage2-wave-evidence.cjs');
const {classifyBackgroundTransition} =
  require('./stage2-background-state.cjs');
const {packet} = require('../../shared/ipc.cjs');
const {SENTINEL} = require('../../shared/frames.cjs');
const WORKER_COMPLETION_POLL_LIMIT = 5000;

function create(context) {
  const {
    state, runControl, s, live, native, synchronous, affinity, events, code,
    report, save, label, b, workers, plans, workerMasks, fieldCompiler,
    reserveGroup, closeGroup, savedTrigger, domainContext,
    fieldCopyAttemptFactor, reservationAccountingPollLimit,
    guardRequest, raceLayout, frequency, releaseSettleDelayNs,
  } = context;
  const {
    field: fieldMachineGeometry,
    startGates: [master, alternateMaster], completionGates,
    pool: {stopFlag: poolStopFlag, resultBanks: poolResultBanks,
      completionResultBanks: poolCompletionResultBanks,
      sentinel: poolSentinel, resultBytes: poolResultBytes},
    requests: {addresses: requests, indices: requestIndex,
      triggerInput, compoundTriggerFlag,
      compoundTriggerInputs, compoundTriggerRequests,
      compoundTriggerTemplates,
      guardAccountingBuffer,
      guardAccountingResetBuffer},
    guard: {completedFlag, completedDecision, guardAccountingResultOffset},
    transaction: {paused: transactionPaused,
      continue: transactionContinue,
      paused2: transactionPaused2,
      continue2: transactionContinue2},
    summary: {base: waveSummaryBase, layout: waveLayout,
      guardOffset: guardSummaryOffset,
      memoryOffset: memorySummaryOffset,
      memoryTransportOffset: memoryTransportSummaryOffset},
  } = raceLayout;
  let machine, requestTemplateInitialized = false,
    compoundTemplatesInitialized = false;

  const captureWaveSummary = () => captureLastWaveSummary({
    s, waveSummaryBase, waveLayout, frequency,
    completedFlag, completedDecision, guardSummaryOffset,
    guardAccountingResultOffset, memorySummaryOffset,
    memoryTransportSummaryOffset,
  });

  async function prepareMachine(workerPool) {
    if (machine) return machine;
    const {program, reservation} = await fieldCompiler.prepareProgram(
      workerPool);
    const prepared = await synchronous.prepareResidentVM(s, {
      program,
      stateBase: fieldMachineGeometry.stateBase,
      tableBase: fieldMachineGeometry.residentTableBase,
      tableLimit: fieldMachineGeometry.residentTableLimit,
    }, label + '-field-copy');

    machine = {...prepared, reservation, spans: [],
      initialState: Buffer.from(prepared.initialState)};

    return machine;
  }

  async function runMachine(state) {
    const runtimeState = Buffer.from(machine.initialState);

    state.copy(runtimeState);
    const completed = await synchronous.runResidentVM(s, machine,
      {state: runtimeState});
    const finalState = Buffer.from(completed.stateHex, 'hex');
    const status = Number(finalState.readBigUInt64LE(
      stage2Reservation.STATE.seriesTerminal));

    check(Number.isSafeInteger(status) && status >= 0 && status <= 10,
      'Synchronous Stage-2 state machine returned an invalid status');
    const terminal = ['$exhausted', 'accepted', 'invalid',
      'completion-timeout', 'reservation-accounting-poll-exhausted',
      'phase-invalid', 'baseline-not-ready', 'baseline-read-failed',
      'post-trigger-rejected', 'semantic-verification-required',
      'pre-copy-background-transition'][status];

    if (status === 2) return {...completed, terminal,
      invalidTerminal: completed.terminal,
      rowResults: completed.rowResults,
      rowResultSha256: completed.rowResultSha256};

    return {...completed, terminal,
      stateHex: finalState.subarray(0, machine.vm.userStateBytes)
        .toString('hex')};
  }

  async function captureReservationFailure(finalState) {
    const geometry = stage2Reservation.geometry(b);
    const {addresses, ownerHandleOutput} = geometry;
    const [ownerOutput, convert, copyObject, memory, wrap, firstDevice,
      lastDevice] = await s.readOwnedMany([
      {address: ownerHandleOutput, bytes: 4},
      {address: addresses.convert, bytes: 64},
      {address: addresses.copyObject, bytes: 64},
      {address: addresses.memory, bytes: 128},
      {address: addresses.wrap, bytes: 64},
      {address: addresses.deviceBase, bytes: 64},
      {address: addresses.deviceBase +
        (stage2Reservation.OBJECT_COUNT - 1) * 4096, bytes: 64},
    ]);
    const read32 = field => finalState.readUInt32LE(stage2Reservation.STATE[field]);
    const read64 = field =>
      finalState.readBigUInt64LE(stage2Reservation.STATE[field]).toString();

    return {
      owner: read32('owner'), seed: read32('seed'),
      rootObject: read32('rootObject'), outerObject: read32('outerObject'),
      beforeFree: read64('beforeFree'), heldFree: read64('heldFree'),
      allocationCheck: read64('allocationCheck'),
      ownerHandleOutput: ownerOutput.readUInt32LE(),
      transports: Object.fromEntries(Object.entries(stage2Reservation.TRANSPORT)
        .map(([name, offset]) => [name,
          finalState.readBigUInt64LE(stage2Reservation.STATE.transport + offset)
            .toString()])),
      results: {
        convert: convert.readUInt32LE(24),
        copyObject: copyObject.readUInt32LE(24),
        memory: memory.readUInt32LE(24),
        wrap: wrap.readUInt32LE(24),
        firstDevice: firstDevice.readUInt32LE(40),
        lastDevice: lastDevice.readUInt32LE(40),
      },
      objects: {
        firstDevice: firstDevice.readUInt32LE(48),
        lastDevice: lastDevice.readUInt32LE(48),
      },
    };
  }

  async function run(series) {
    const profile = series.name;
    const [firstPhase] = series.phases;
    const completion = series.completion || null;
    const selectionRead = completion?.kind === 'selection' ? completion : null;
    let group = state.placement.group;
    let workerPool = state.workerPool;
    const candidateHandle = state.candidateHandle;

    // The durable unsafe-window marker below is the recovery boundary for a
    // released wave.  Keep the stop boundary in memory here rather than
    // rewriting the growing report twice before any worker can run.
    runControl.beginRequest(profile);
    const consoleCopies = firstPhase.copies;
    const customPayloads = firstPhase.payloads.map(bytes => Buffer.from(bytes));
    const compoundTriggers = series.compoundTriggers === true;
    const consoleTransaction = series.consoleTransaction === true;
    const consoleTransactionPhases = series.consoleTransactionPhases || 1;
    const consoleFields = compoundTriggers ? 1 : customPayloads.length;
    const requestedConsoleWaves = selectionRead ?
      (consoleFields * consoleCopies + selectionRead.attempts - 1) *
        fieldCopyAttemptFactor :
      consoleFields * consoleCopies * fieldCopyAttemptFactor;
    const maximumRecordedWaves = Math.floor(0x2000 / OUTCOME_BYTES);
    const consoleWaves = Math.min(requestedConsoleWaves,
      maximumRecordedWaves);
    const payload = customPayloads.at(-1);

    for (const item of customPayloads) {
      item[item.length - 1] = 0;
    }

    await s.measure('inputs:' + profile, async () => {
      const upload = Buffer.alloc(0x4000);

      customPayloads.forEach((item, index) => {
        item.copy(upload, index * 0x800);
        pathPacket(7, Buffer.alloc(0), triggerInput, item.length)
          .copy(upload, fieldMachineGeometry.descriptors -
            fieldMachineGeometry.payloads + index * 8, 8, 16);
      });
      await s.write(fieldMachineGeometry.payloads, upload);
      await s.rpc.store64(compoundTriggerFlag, compoundTriggers ? 1n : 0n);
      if (selectionRead) {
        const request = packet(0,
          Buffer.concat([u64(selectionRead.offset), u64(16)]),
          {receive: [{address: fieldMachineGeometry.phaseReadOutput,
            size: 16, mode: 1}]});

        await s.write(fieldMachineGeometry.phaseReadTemplate, request);
        await s.write(fieldMachineGeometry.phaseReadExpected,
          selectionRead.expected);
      }
    });
    const triggerHandle = Buffer.alloc(4);
    triggerHandle.writeUInt32LE(savedTrigger);
    await s.write(b + 0x2a04, triggerHandle);
    // Drain the small central fragments immediately before the control
    // reservation.  That reservation creates the one-page span directly
    // below the persistent target span; later reservations must reuse it, not
    // consume it while preparing placement.
    if (!group) {
      await s.measure('reservation:' + profile, reserveGroup);
      group = state.placement.group;
    }

    const packets = [packet(10), Buffer.from(guardRequest),
      Buffer.from(guardRequest),
      pathPacket(7, Buffer.alloc(0), triggerInput, payload.length)];
    await s.measure('requests:' + profile, async () => {
      const writes = packets.flatMap((bytes, i) => bytes ? [{address: requests[i],
        bytes: domainContext(bytes, i === 0 ? 3 : 9)}] : []);

      writes.push(
        {address: guardAccountingResetBuffer,
          bytes: domainContext(packet(1009))},
        {address: guardAccountingBuffer, bytes: domainContext(packet(1009))});
      if (!requestTemplateInitialized) {
        const image = packPages(requests[requestIndex.commit],
          16 * 4096, writes);

        await s.write(fieldMachineGeometry.requestTemplate, image);
        requestTemplateInitialized = true;
      } else {
        const triggerPage = Buffer.alloc(4096);

        writes.find(item => item.address === requests[requestIndex.trigger])
          .bytes.copy(triggerPage);
        await s.write(fieldMachineGeometry.requestTemplate +
          requests[requestIndex.trigger] - requests[requestIndex.commit],
        triggerPage);
      }
      if (!compoundTemplatesInitialized || compoundTriggers) {
        const extraRequests = Buffer.alloc(
          (compoundTriggerRequests.length - 1) * 4096);

        for (let index = 1; index < compoundTriggerRequests.length; index++) {
          const active = compoundTriggers &&
            (index < customPayloads.length || consoleTransaction);
          const input = consoleTransaction && index >= customPayloads.length ?
            compoundTriggerInputs[Math.min(index,
              customPayloads.length - 1)] :
            active ? compoundTriggerInputs[index] : b + 0x2a1c;
          const bytes = pathPacket(7, Buffer.alloc(0), input,
            active ? customPayloads[Math.min(index,
              customPayloads.length - 1)].length : 1);

          domainContext(bytes, 9).copy(extraRequests, (index - 1) * 4096);
        }
        await s.write(compoundTriggerTemplates[1], extraRequests);
        compoundTemplatesInitialized = true;
      }
    });
    await s.measure('workers:' + profile, async () => {
      if (!workerPool) {
        workerPool = state.workerPool = {workers, prepared: false, released: false, stopped: false,
          generation: 0, waves: 0, startGates: [master, alternateMaster],
          completionGates, stopFlag: poolStopFlag, resultBanks: poolResultBanks,
          completionResultBanks: poolCompletionResultBanks,
          sentinelTemplate: poolSentinel};
        await stage2WorkerPool.prepare(s, live, native, affinity, events, code, {
          plans, base: b, masks: workerMasks, label, state: workerPool,
        });
        report.workerPool = {kind: 'two-generation-vm', workers: workers.length};
      }
    });
    const seriesMachine = await prepareMachine(workerPool);
    let seriesInfo = null;

    await s.measure('join:' + profile, async () => {
      const vmState = Buffer.from(seriesMachine.reservation.state);
      const layout = stage2Reservation.STATE;
      const write32 = (field, value) => vmState.writeUInt32LE(value, layout[field]);
      const write64 = (field, value) =>
        vmState.writeBigUInt64LE(BigInt(value), layout[field]);
      const initialPhaseRemaining = selectionRead ? selectionRead.attempts : 1;

      for (const [field, value] of Object.entries({owner: group.owner,
        seed: state.placement.groupSeed, rootObject: group.rootObject,
        outerObject: group.outerObject || 0,
        phaseCandidateHandle: selectionRead ? candidateHandle : 0,
        finalizeMode: selectionRead ? 2 : 0,
        keepReservationPage: series.keepReservationPage ? 1 : 0}))
        write32(field, value);

      for (const [field, value] of Object.entries({beforeFree: group.beforeFree,
        heldFree: group.heldFree, expectedBeforeFree: group.beforeFree,
        extendedCommit:
          consoleTransaction || !series.keepReservationPage ? 1 : 0,
        releaseSettleDelayNs:
          series.keepReservationPage ? 0 : releaseSettleDelayNs,
        completionPollLimit: WORKER_COMPLETION_POLL_LIMIT,
        completionPollsMinimum: WORKER_COMPLETION_POLL_LIMIT,
        startGeneration: workerPool.generation,
        acceptedRemaining: consoleCopies, fieldsRemaining: consoleFields,
        copiesPerField: consoleCopies, payloadPointer: fieldMachineGeometry.payloads,
        descriptorPointer: fieldMachineGeometry.descriptors, waveRemaining: consoleWaves,
        reservationAccountingPollsRemaining:
          reservationAccountingPollLimit,
        phaseRemaining: initialPhaseRemaining,
      })) write64(field, value);
      const deferredDelta = series.deferRestorationDeltaToSemanticVerification;

      if (Number.isSafeInteger(deferredDelta) && deferredDelta) {
        write64('deferredRestorationExpectedFree',
          group.beforeFree + deferredDelta);
        write64('deferredRestorationHeldFree',
          group.heldFree + deferredDelta);
      }
      write64('seriesTerminal', SENTINEL);
      write64('outcomePointer',
        fieldMachineGeometry.waveOutcomes - OUTCOME_BYTES);
      const oldOwner = group.owner, oldSeed = state.placement.groupSeed;
      const originalBeforeFree = group.beforeFree;
      const originalHeldFree = group.heldFree;

      if (series.armReplayUnsafe) await series.armReplayUnsafe();
      if (consoleTransaction) {
        await s.rpc.store64(transactionPaused, 0n);
        await s.rpc.store64(transactionContinue, 0n);
        if (consoleTransactionPhases > 1) {
          await s.rpc.store64(transactionPaused2, 0n);
          await s.rpc.store64(transactionContinue2, 0n);
        }
      }
      const startGeneration = stage2WorkerPool.beginSeries(workerPool);
      let result;

      try {
        result = await runMachine(vmState);
      }
      catch (error) {
        report.placementUncertain = true;
        report.waveOutcomeUnavailable = {profile, error: error.message};
        await save();
        throw error;
      }
      const selectCaptureGeneration = bytes => {
        const activeResultBank = Number(bytes.readBigUInt64LE(
          stage2Reservation.STATE.completionResultSource));
        const activeGeneration = poolResultBanks.indexOf(activeResultBank);

        if (activeGeneration >= 0) for (const worker of workerPool.workers) {
          worker.captureResultBase = worker.resultBases[activeGeneration];
          worker.captureCompletionResultBase =
            worker.completionResultBases[activeGeneration];
        }

        return {activeResultBank, activeGeneration};
      };

      const finalState = Buffer.from(result.stateHex, 'hex');
      const read32 = field => finalState.readUInt32LE(layout[field]);
      const read64 = field => Number(finalState.readBigUInt64LE(layout[field]));
      const waves = consoleWaves - read64('waveRemaining');
      let resultGroupAdopted = false;
      const adoptResultGroup = () => {
        if (resultGroupAdopted) return;
        const owner = read32('owner'), seed = read32('seed');

        check(owner && seed && read32('rootObject'),
          'Field-copy state machine lost its reservation handles');
        s.handles.delete(oldOwner);
        s.handles.delete(oldSeed);
        s.handles.add(owner);
        s.handles.add(seed);
        group.owner = owner;
        state.placement.groupSeed = seed;
        group.rootObject = read32('rootObject');
        group.outerObject = read32('outerObject') || null;
        resultGroupAdopted = true;
      };

      if (result.terminal === 'completion-timeout') {
        check(waves >= 0 && waves <= consoleWaves,
          'Field-copy completion timeout reported an invalid wave count');
        const {activeResultBank, activeGeneration} =
          selectCaptureGeneration(finalState);
        const incompleteWorker = Number(finalState.readBigUInt64LE(
          stage2Reservation.STATE.completionIndex));
        const resultBank = finalState.subarray(
          stage2Reservation.STATE.completionResults,
          stage2Reservation.STATE.completionResults + poolResultBytes);
        const requestRoles = ['commit', 'guard0', 'guard1', 'trigger'];
        let timeoutEvidence;

        try {
          const captures = await s.readOwnedMany([
            {address: poolCompletionResultBanks[activeGeneration],
              bytes: completionGates.length * 8},
            ...requestRoles.map(role => ({
              address: requests[requestIndex[role]], bytes: 128})),
            {address: guardAccountingResetBuffer, bytes: 128},
            {address: guardAccountingBuffer, bytes: 128},
            {address: completedFlag, bytes: 32},
            {address: transactionPaused, bytes: 8},
            {address: transactionContinue, bytes: 8},
            {address: transactionPaused2, bytes: 8},
            {address: transactionContinue2, bytes: 8},
          ]);
          const [completionBank, ...evidence] = captures;
          const requestEvidence = Object.fromEntries(
            requestRoles.map((role, index) => [role, {
              result: evidence[index].readUInt32LE(24),
              first128Hex: evidence[index].toString('hex'),
            }]));
          const accounting = evidence.slice(requestRoles.length,
            requestRoles.length + 2).map(bytes => ({
            result: bytes.readUInt32LE(24),
            free: bytes.readBigUInt64LE(72).toString(),
            first128Hex: bytes.toString('hex'),
          }));
          const completed = evidence[requestRoles.length + 2];
          const transaction = evidence.slice(requestRoles.length + 3);

          timeoutEvidence = {
            completionBankHex: completionBank.toString('hex'),
            requests: requestEvidence,
            accounting: {reset: accounting[0], sample: accounting[1]},
            completedFlagsHex: completed.toString('hex'),
            transaction: {
              paused: transaction[0].readBigUInt64LE().toString(),
              continued: transaction[1].readBigUInt64LE().toString(),
              paused2: transaction[2].readBigUInt64LE().toString(),
              continued2: transaction[3].readBigUInt64LE().toString(),
            },
          };
        } catch (error) {
          timeoutEvidence = {captureError: error.stack};
        }

        report.placementUncertain = true;
        report.workerCompletionTimeout = {profile, waves,
          incompleteWorker, activeResultBank, activeGeneration,
          resultBankHex: resultBank.toString('hex'),
          ...timeoutEvidence};
        await save();

        throw Error('A Stage-2 worker did not complete within its bounded poll window');
      }

      const accepted = result.terminal === 'accepted';
      const exhausted = result.terminal === '$exhausted';
      const reservationExhausted =
        result.terminal === 'reservation-accounting-poll-exhausted';
      const postTriggerRejected =
        result.terminal === 'post-trigger-rejected';
      const semanticVerificationRequired =
        result.terminal === 'semantic-verification-required';
      const preCopyBackgroundTransition =
        result.terminal === 'pre-copy-background-transition';
      const baselineFailure = ['baseline-not-ready', 'baseline-read-failed']
        .includes(result.terminal);

      try {
        check(baselineFailure ? waves === 0 : waves >= 1 && waves <= consoleWaves,
          'Field-copy state machine reported an invalid wave count');
        if (baselineFailure)
          stage2WorkerPool.cancelSeries(workerPool, {startGeneration});
        else
          stage2WorkerPool.finishSeries(workerPool, {startGeneration, waves});
      } catch (error) {
        report.placementUncertain = true;
        report.waveOutcomeUnavailable = {profile, waves,
          terminal: result.terminal, stateHex: result.stateHex,
          error: error.message};
        await save();
        throw error;
      }
      seriesInfo = {waves, terminal: result.terminal, accepted,
        reservationMode: series.keepReservationPage ? 'held' : 'released',
        completionWaitPolls: waves ?
          read64('completionPollLimit') -
            read64('completionPollsMinimum') : 0,
        reservationAccountingPolls: reservationAccountingPollLimit -
          read64('reservationAccountingPollsRemaining'),
        reservationRebuildMatched:
          read64('reservationRebuildMatched') === 1,
        baseline: {
          samples: read64('baselineSamples'),
          originalBeforeFree,
          originalHeldFree,
          beforeFree: read64('beforeFree'),
          heldFree: read64('heldFree'),
        }};
      if (semanticVerificationRequired || preCopyBackgroundTransition) {
        seriesInfo.deferredRestoration = {
          expectedFree: read64('deferredRestorationExpectedFree'),
          heldFree: read64('deferredRestorationHeldFree'),
          observed: read64('deferredRestorationObserved') === 1,
        };
      }
      // An accepted terminal already proves every required copy and semantic
      // completion check. Preserve the per-wave ledger only when it affects
      // failure classification.
      if (!accepted) {
        try {
          const outcomeBytes = waves ?
            await s.readOwned(fieldMachineGeometry.waveOutcomes,
              waves * OUTCOME_BYTES) :
            Buffer.alloc(0);

          Object.assign(seriesInfo,
            decodeWaveOutcomes(outcomeBytes, waves, frequency));
        } catch (error) {
          report.placementUncertain = true;
          report.waveOutcomeUnavailable = {profile, waves,
            error: error.message};
          await save();
          throw error;
        }
      }
      if (baselineFailure) {
        const observedFree = read64('observedFree');
        const expectedFree = read64('allocationCheck');

        report.boundedBaselineMiss = {profile, ...seriesInfo,
          reason: result.terminal,
          expected: expectedFree,
          observed: observedFree,
          polls: read64('baselineSamples')};
        report.allocatorInterference = {
          stage: 'field-copy-pre-wave-baseline',
          profile,
          expectedFree,
          observedFree,
          delta: observedFree - expectedFree,
          noCopy: true,
          action: 'cleanup-and-restart-stage2',
        };
        await save();
        const error = Error(result.terminal === 'baseline-not-ready' ?
          'Stage-2 allocator baseline did not return within its bounded wait' :
          'Stage-2 allocator baseline query failed before any race wave');

        error.stage2PreWaveSafe = true;

        throw error;
      }

      if (selectionRead)
        seriesInfo.selectionAttempts = selectionRead.attempts -
          read64('phaseRemaining');
      const settlePolls = read64('settlePollsUsed');

      if (settlePolls) {
        const expected = read64('waveBefore');
        const observed = read64('observedFree');

        seriesInfo.memoryRestoration = {
          expected, observed, delta: observed - expected, settlePolls,
        };
      }

      if (!accepted) {
        const decisions = await s.readOwnedMany([
          {address: completedDecision, bytes: 1},
          {address: waveSummaryBase + guardAccountingResultOffset, bytes: 1},
        ]);

        seriesInfo.lastAbortDecisions = Object.fromEntries(
          ['completed', 'guardAccounting']
            .map((name, index) => [name, decisions[index][0]]));
        seriesInfo.remaining = {
          waves: read64('waveRemaining'),
          fields: read64('fieldsRemaining'),
          copies: read64('acceptedRemaining'),
          phase: read64('phaseRemaining'),
        };
        seriesInfo.lastWave = {
          beforeFree: read64('beforeFree'), heldFree: read64('heldFree'),
          waveBefore: read64('waveBefore'), waveHeld: read64('waveHeld'),
          generation: read32('startGeneration'),
        };
        if (selectionRead) {
          const [observed, expected, request] = await s.readOwnedMany([
            {address: fieldMachineGeometry.phaseReadOutput, bytes: 16},
            {address: fieldMachineGeometry.phaseReadExpected, bytes: 16},
            {address: fieldMachineGeometry.phaseReadRequest, bytes: 64},
          ]);

          seriesInfo.selectionEvidence = {
            transport: finalState.readBigUInt64LE(layout.phaseTransport)
              .toString(),
            result: request.readUInt32LE(24),
            observedHex: observed.toString('hex'),
            expectedHex: expected.toString('hex'),
          };
        }
      }

      if (result.terminal === 'invalid') {
        seriesInfo.invalidReason = read64('invalidReason');
        seriesInfo.invalidTerminal = result.invalidTerminal;
        seriesInfo.stateHex = result.stateHex;
        seriesInfo.rowResults = result.rowResults;
        seriesInfo.rowResultSha256 = result.rowResultSha256;
        if ([4, 5].includes(seriesInfo.invalidReason))
          seriesInfo.reservation = await captureReservationFailure(finalState);
      }

      if (result.terminal === 'phase-invalid') {
        if (selectionRead) {
          const observed = Buffer.from(seriesInfo.selectionEvidence.observedHex,
            'hex');
          const expected = Buffer.from(seriesInfo.selectionEvidence.expectedHex,
            'hex');

          seriesInfo.selectionReadMiss =
            seriesInfo.selectionEvidence.transport === '0' &&
            seriesInfo.selectionEvidence.result === 0 &&
            !observed.equals(Buffer.alloc(16, 0xa5)) &&
            !observed.equals(expected);
        }

      }

      const semanticReadMiss = seriesInfo.selectionReadMiss;
      const transactionUnchanged = transactionUnchangedAfterPreCopyAbort(
        seriesInfo, {fields: consoleFields, copies: consoleCopies,
          phase: initialPhaseRemaining});
      const safeAbortRestorationMiss =
        result.terminal === 'invalid' &&
        seriesInfo.invalidReason === 2 &&
        seriesInfo.invalidTerminal === 'invalid-memory-restoration' &&
        transactionUnchanged;

      if (preCopyBackgroundTransition) {
        const restoration = seriesInfo.deferredRestoration;
        const previousBackground = group.backgroundDelta ?? 0;
        const {proven, beforeDelta, heldDelta, transition} =
          classifyReleasedPreCopyTransition(seriesInfo,
            {fields: consoleFields, copies: consoleCopies,
              phase: initialPhaseRemaining},
            {beforeFree: originalBeforeFree, heldFree: originalHeldFree},
            previousBackground);

        if (!proven) {
          report.placementUncertain = true;
          report.fieldCopyPreCopyBackgroundTransitionInvalid = {
            profile, ...seriesInfo, beforeDelta, heldDelta,
            previousBackgroundDelta: previousBackground,
          };
          await save();
          throw Error(
            'Field-copy pre-copy transition terminal lacked a complete safety proof');
        }

        report.fieldCopySafeAbortBackgroundTransition = {
          profile, ...seriesInfo,
        };
        report.allocatorInterference = {
          stage: 'field-copy-post-safe-abort-known-background-transition',
          profile,
          expectedFree: originalBeforeFree,
          observedFree: restoration.expectedFree,
          delta: beforeDelta,
          noCopy: true,
          previousBackgroundDelta: previousBackground,
          backgroundDelta: transition.backgroundDelta,
          knownBackgroundTransition: true,
          action: 'cleanup-and-restart-stage2',
        };

        // The released page may now belong to the background client. Keep the
        // returned handles authoritative for cleanup, but never rebuild beside
        // the still-live target from this placement attempt.
        adoptResultGroup();
        group.beforeFree = restoration.expectedFree;
        group.heldFree = restoration.heldFree;
        group.backgroundDelta = transition.backgroundDelta;
        await save();
        const error = Error(
          'Background allocator state changed after a proven pre-copy abort');

        error.stage2PreWaveSafe = true;
        error.stage2PlacementInvalidated = true;
        throw error;
      }

      if (safeAbortRestorationMiss) {
        const expected = seriesInfo.memoryRestoration.expected;
        const observed = seriesInfo.memoryRestoration.observed;
        const previousBackground = group.backgroundDelta ?? 0;
        const transition = classifyBackgroundTransition(previousBackground,
          observed - expected);
        const nextBackground = transition.backgroundDelta;
        const {knownBackgroundTransition} = transition;

        report.fieldCopySafeAbortRestorationMiss = {profile, ...seriesInfo};
        report.allocatorInterference = {
          stage: 'field-copy-post-safe-abort-settlement',
          profile,
          expectedFree: expected,
          observedFree: observed,
          delta: observed - expected,
          noCopy: true,
          ...(knownBackgroundTransition ? {
            previousBackgroundDelta: previousBackground,
            backgroundDelta: nextBackground,
            knownBackgroundTransition: true,
          } : {}),
          action: 'cleanup-and-restart-stage2',
        };
        // This terminal precedes every malformed copy. Released mode returns
        // a replacement reservation generation; held mode returns the same
        // generation. In either case those handles are authoritative for
        // cleanup, but this series cannot continue across the changed
        // allocator baseline.
        adoptResultGroup();

        await save();
        const error = Error(
          'Allocator state changed after a proven pre-copy field-copy abort');

        error.stage2PreWaveSafe = true;
        error.stage2PlacementInvalidated = true;
        throw error;
      }

      if (reservationExhausted) {
        const before = read64('beforeFree');
        const held = read64('heldFree');

        seriesInfo.reservationBackgroundTransition = {
          before, held,
          adjustedBefore: held + stage2Reservation.RESERVATION_BYTES,
          delta: held + stage2Reservation.RESERVATION_BYTES -
            originalBeforeFree,
        };
      }

      if (reservationExhausted && transactionUnchanged) {
        const transition = seriesInfo.reservationBackgroundTransition;
        const previousBackground = group.backgroundDelta ?? 0;
        const classified = classifyBackgroundTransition(previousBackground,
          transition.delta);

        report.fieldCopySafeAbortReservationMiss = {profile, ...seriesInfo};
        report.allocatorInterference = {
          stage: 'field-copy-post-safe-abort-reservation-rebuild',
          profile,
          expectedFree: originalBeforeFree,
          observedFree: transition.adjustedBefore,
          delta: transition.delta,
          noCopy: true,
          ...(classified.knownBackgroundTransition ? {
            previousBackgroundDelta: previousBackground,
            backgroundDelta: classified.backgroundDelta,
            knownBackgroundTransition: true,
          } : {}),
          action: 'cleanup-and-restart-stage2',
        };
        adoptResultGroup();
        await save();
        const error = Error(
          'Allocator state changed while rebuilding after a proven pre-copy field-copy abort');

        error.stage2PreWaveSafe = true;
        error.stage2PlacementInvalidated = true;
        throw error;
      }

      if (series.auditLastWaveSummary ||
          completion?.auditLastWaveSummary || !accepted) {
        try {seriesInfo.lastWaveSummary = await captureWaveSummary();}
        catch (error) {seriesInfo.lastWaveSummaryError = error.message;}
      }

      const deferredVerification = !accepted &&
        transactionReachedSemanticVerification(series, seriesInfo,
          customPayloads, compoundTriggerRequests.length);

      if (deferredVerification) {
        seriesInfo.deferredVerification = deferredVerification === true ? {
          reason: reservationExhausted ?
            'persistent-allocator-delta-before-semantic-read' :
            'persistent-allocator-delta-after-complete-transaction',
          delta: semanticVerificationDelta(seriesInfo),
        } : {...deferredVerification};
        report.placementUncertain = true;
        report.deferredFieldCopyVerification = {
          profile, ...seriesInfo.deferredVerification,
        };
        await save();
      }

      // Only a trigger aborted before IPC proves that its wave did not copy.
      // Filler and timing rejections happen after a normal trigger result.
      const noCopyExhaustion = exhausted &&
        series.preserveReservation &&
        seriesInfo.remaining.waves === 0 &&
        seriesInfo.remaining.fields === consoleFields &&
        seriesInfo.remaining.copies === consoleCopies &&
        seriesInfo.remaining.phase === initialPhaseRemaining &&
        seriesInfo.waveOutcomes.every(outcome =>
          safePreCopyOutcomes.has(outcome));

      if (noCopyExhaustion) seriesInfo.noCopyExhaustion = true;

      if (accepted || exhausted || reservationExhausted || semanticReadMiss ||
          semanticVerificationRequired) {
        adoptResultGroup();
        if (semanticVerificationRequired && deferredVerification) {
          const transition = classifyBackgroundTransition(
            group.backgroundDelta ?? 0,
            seriesInfo.deferredVerification.delta);

          check(transition.knownBackgroundTransition,
            'Deferred restoration produced an unknown background state');
          group.beforeFree = read64('beforeFree');
          group.heldFree = read64('heldFree');
          group.backgroundDelta = transition.backgroundDelta;
        } else if (reservationExhausted && deferredVerification) {
          group.beforeFree =
            seriesInfo.reservationBackgroundTransition.adjustedBefore;
          group.heldFree = seriesInfo.reservationBackgroundTransition.held;
          if (!seriesInfo.returnedReservationPreserved)
            group.backgroundDelta = (group.backgroundDelta || 0) +
              seriesInfo.reservationBackgroundTransition.delta;
        } else {
          group.beforeFree = read64('waveBefore');
          group.heldFree = read64('waveHeld');
        }
      }

      if (reservationExhausted && !deferredVerification) {
        report.placementUncertain = true;
        const reservationBefore = read64('beforeFree');
        const reservationHeld = read64('heldFree');

        report.boundedReservationAccountingMiss = {profile, waves,
          polls: reservationAccountingPollLimit -
            read64('reservationAccountingPollsRemaining'),
          before: reservationBefore, held: reservationHeld,
          allocated: reservationBefore - reservationHeld,
          evidence: seriesInfo};
        await save();
        await closeGroup();
        await save();

        throw Error('Reservation accounting did not isolate the expected object charge ' +
          'within its rebuild limit');
      }

      if (!accepted) {
        if (deferredVerification) {
          // The complete transaction passed its transport, result, and timing
          // predicates, but external allocator state prevented the generic
          // restoration equality. Its caller must now prove the exact final
          // object semantics before clearing placementUncertain.
        } else {
          if (postTriggerRejected) {
            report.placementUncertain = true;
            report.postTriggerRejected = {profile, ...seriesInfo,
              stateHex: result.stateHex};
            await save();

            throw Error('A Stage-2 wave was rejected after the trigger ran');
          }

          if (!exhausted && !semanticReadMiss) {
            report.placementUncertain = true;
            report.fieldCopyStateMachineInvalid = seriesInfo;
            await save();
          }

          if (exhausted) {
            if (seriesInfo.waveOutcomes.some(outcome =>
              !safePreCopyOutcomes.has(outcome)))
              report.placementUncertain = true;
            const evidence = {profile, ...seriesInfo,
              stateHex: result.stateHex};

            if (report.placementUncertain) await save();
            if (noCopyExhaustion)
              (report.noCopyExhaustions ||= []).push(evidence);
            else {
              report.fieldCopyExhausted = evidence;
              await closeGroup();
            }

            await save();
          }

          if (exhausted && !noCopyExhaustion ||
              !exhausted && !semanticReadMiss)
            throw Error(exhausted ?
              'Field copy did not qualify within its on-device attempt limit' :
              'Field-copy state machine reached an invalid terminal; resources retained');
        }
      }
    });
    if (!series.preserveReservation) {
      await closeGroup();
    }

    report.cases.push({profile, waves: seriesInfo.waves,
      reservationMode: seriesInfo.reservationMode,
      ...(compoundTriggers ? {compoundTriggers: customPayloads.length} : {}),
      completionWaitPolls: seriesInfo.completionWaitPolls,
      reservationAccountingPolls: seriesInfo.reservationAccountingPolls,
      baseline: seriesInfo.baseline,
      ...(seriesInfo.lastWaveSummary ?
        {lastWaveSummary: seriesInfo.lastWaveSummary} : {}),
      ...(seriesInfo.waveOutcomes ?
        {waveOutcomes: seriesInfo.waveOutcomes,
          waveEvidence: seriesInfo.waveEvidence} : {}),
      ...(seriesInfo.deferredVerification ?
        {deferredVerification: seriesInfo.deferredVerification} : {})});
    runControl.endRequest(profile);

    return seriesInfo;
  }

  return {runSeries: run};
}

module.exports = {create};
