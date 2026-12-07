// Pure decoding and semantic classification for field-copy wave evidence.
const {check} = require('./session.cjs');
const {OUTCOME, OUTCOME_BYTES} = require('./stage2-field-copy-machine.cjs');
const {classifyBackgroundTransition} =
  require('./stage2-background-state.cjs');

const outcomeNames = new Map([
  [OUTCOME.ABORTED_BEFORE_COPY, 'aborted-before-copy'],
  [OUTCOME.TRIGGERED_TIMING_REJECTED, 'triggered-timing-rejected'],
  [OUTCOME.QUALIFIED, 'qualified'],
  [OUTCOME.UNKNOWN, 'unknown'],
]);
const safePreCopyOutcomes = new Set(['aborted-before-copy']);

function transactionUnchangedAfterPreCopyAbort(seriesInfo, expected) {
  return seriesInfo.waves >= 1 &&
    seriesInfo.waveOutcomes?.length === seriesInfo.waves &&
    seriesInfo.waveOutcomes.every(outcome =>
      safePreCopyOutcomes.has(outcome)) &&
    seriesInfo.remaining?.fields === expected.fields &&
    seriesInfo.remaining?.copies === expected.copies &&
    seriesInfo.remaining?.phase === expected.phase;
}

function classifyReleasedPreCopyTransition(seriesInfo, expected,
  original, previousBackgroundDelta) {
  const restoration = seriesInfo.deferredRestoration;
  const beforeDelta = restoration?.expectedFree - original.beforeFree;
  const heldDelta = restoration?.heldFree - original.heldFree;
  const transition = classifyBackgroundTransition(previousBackgroundDelta,
    beforeDelta);
  const proven = seriesInfo.reservationMode === 'released' &&
    transactionUnchangedAfterPreCopyAbort(seriesInfo, expected) &&
    restoration?.observed === true &&
    Number.isSafeInteger(beforeDelta) && beforeDelta === heldDelta &&
    transition.knownBackgroundTransition;

  return {proven, beforeDelta, heldDelta, transition};
}

async function captureLastWaveSummary(context) {
  const {s, waveSummaryBase, waveLayout, frequency,
    completedFlag, completedDecision, guardSummaryOffset,
    guardAccountingResultOffset, memorySummaryOffset,
    memoryTransportSummaryOffset} = context;
  const bytes = await s.readOwned(waveSummaryBase, 0x1000);
  const tick = offset => bytes.readBigUInt64LE(offset);
  const roles = {};

  for (const item of waveLayout.ipc) {
    const start = tick(item.startOffset), end = tick(item.endOffset);
    const elapsedTicks = end >= start ? end - start : 0n;

    roles[item.role] = {
      worker: item.workerIndex,
      transport: tick(item.transportOffset).toString(),
      result: bytes.readUInt32LE(item.replyOffset + 24),
      startTick: start.toString(),
      endTick: end.toString(),
      elapsedTicks: elapsedTicks.toString(),
      elapsedNs: Math.round(Number(elapsedTicks) * 1e9 / frequency),
      ...(['guardAccountingReset', 'guardAccounting'].includes(item.role) ?
        {free: tick(item.replyOffset + 72).toString()} : {}),
    };
  }

  return {
    frequency,
    roles,
    guards: Object.fromEntries(
      [['completed', completedDecision]].map(([name, address]) =>
        [name, bytes[guardSummaryOffset + address - completedFlag]])),
    guardAccountingReject: bytes[guardAccountingResultOffset],
    memory: {
      transports: [0, 8].map(offset =>
        tick(memoryTransportSummaryOffset + offset).toString()),
      result: bytes.readUInt32LE(memorySummaryOffset + 24),
      free: tick(memorySummaryOffset + 72).toString(),
    },
  };
}

function decodeWaveOutcomes(bytes, waves, frequency) {
  const waveOutcomes = Array.from({length: waves}, (_, index) => {
    const at = index * OUTCOME_BYTES;
    const outcome = Number(bytes.readBigUInt64LE(at));

    check(outcomeNames.has(outcome),
      'Field-copy wave reported an unknown outcome');
    return outcomeNames.get(outcome);
  });
  const waveEvidence = Array.from({length: waves}, (_, index) => {
    const at = index * OUTCOME_BYTES;
    const guard0Start = bytes.readBigUInt64LE(at + 8);
    const guard1Start = bytes.readBigUInt64LE(at + 16);

    return {
      guard0Start: guard0Start.toString(),
      guard1Start: guard1Start.toString(),
      guardLaunchSpacingNs: Math.round(
        Number(guard1Start - guard0Start) * 1e9 / frequency),
      releaseEnd: bytes.readBigUInt64LE(at + 24).toString(),
      expectedHeldFree: bytes.readBigUInt64LE(at + 32).toString(),
      guardAccountingFree: bytes.readBigUInt64LE(at + 40).toString(),
    };
  });

  return {waveOutcomes, waveEvidence};
}

function protectedWaveCompleted(series, seriesInfo, customPayloads,
  compoundTriggerCount) {
  const summary = seriesInfo.lastWaveSummary;
  if (!summary || summary.guards.completed !== 0 ||
      summary.guardAccountingReject !== 0 ||
      summary.memory.result !== 0 ||
      !summary.memory.transports.every(value => value === '0'))
    return false;

  const roles = summary.roles;
  const triggerName = /^trigger(?:[1-9][0-9]*)?$/;
  const activeTriggerCount = series.consoleTransaction ?
    compoundTriggerCount : series.compoundTriggers ? customPayloads.length : 1;
  const activeTriggerNames = new Set(Array.from({length: activeTriggerCount},
    (_, index) => index ? `trigger${index}` : 'trigger'));
  const relevantRoles = Object.entries(roles).filter(([name]) =>
    !triggerName.test(name) || activeTriggerNames.has(name));
  const triggers = relevantRoles
    .filter(([name]) => triggerName.test(name))
    .sort((left, right) => Number(left[1].startTick) -
      Number(right[1].startTick));
  const first = roles.trigger;
  const last = triggers.at(-1)?.[1];
  const normalTrigger = role =>
    role.transport === '0' && (role.result & 0x3fffff) === 0x2eec02;
  const before = (left, right) => BigInt(left) < BigInt(right);

  return triggers.length === activeTriggerCount &&
    relevantRoles.every(([, role]) => role.transport === '0') &&
    roles.commit.result === 0 && roles.release.result === 0 &&
    roles.guardAccountingReset.result === 0 &&
    roles.guardAccounting.result === 0 &&
    roles.guard0.result === 0x202 && roles.guard1.result === 0x202 &&
    triggers.every(([, role]) => normalTrigger(role)) &&
    before(roles.commit.startTick, first.startTick) &&
    before(roles.guard0.startTick, first.startTick) &&
    before(roles.guard1.startTick, first.startTick) &&
    before(roles.release.endTick, roles.guard0.startTick) &&
    before(roles.release.endTick, roles.guard1.startTick) &&
    before(last.endTick, roles.commit.endTick) &&
    before(last.endTick, roles.guard0.endTick) &&
    before(last.endTick, roles.guard1.endTick);
}

function semanticVerificationDelta(seriesInfo) {
  if (seriesInfo.terminal === 'reservation-accounting-poll-exhausted')
    return seriesInfo.reservationBackgroundTransition?.delta;

  if (seriesInfo.terminal === 'semantic-verification-required' &&
      seriesInfo.deferredRestoration?.observed === true) {
    const values = [seriesInfo.baseline?.originalBeforeFree,
      seriesInfo.baseline?.originalHeldFree,
      seriesInfo.baseline?.beforeFree,
      seriesInfo.baseline?.heldFree,
      seriesInfo.deferredRestoration.expectedFree,
      seriesInfo.deferredRestoration.heldFree];

    if (values.some(value => value !== undefined)) {
      if (!values.every(Number.isSafeInteger)) return null;
      if (values[2] !== values[4] || values[3] !== values[5]) return null;
      const beforeDelta = values[2] - values[0];
      const heldDelta = values[3] - values[1];

      return beforeDelta === heldDelta ? beforeDelta : null;
    }
  }

  return seriesInfo.memoryRestoration?.delta;
}

function transactionReachedSemanticVerification(series, seriesInfo,
  customPayloads, compoundTriggerCount) {
  const configured = series.deferRestorationDeltaToSemanticVerification;
  const expectedDeltas = Array.isArray(configured) ? configured : [configured];
  const completion = series.completion;
  const retainedTransaction = series.consoleTransaction &&
    series.compoundTriggers && completion?.kind === 'selection';
  const targetSelectionTransaction =
    series.name.startsWith('cache-combined-leak-select-target-') &&
    series.compoundTriggers && !series.consoleTransaction && !completion &&
    customPayloads.length > 0;
  const cleanupTransaction =
    series.name === 'cache-retire-address-entry' &&
    !series.consoleTransaction && !series.compoundTriggers &&
    customPayloads.length === 1 && completion?.kind === 'selection' &&
    seriesInfo.selectionEvidence?.transport === '0' &&
    seriesInfo.selectionEvidence?.result === 0 &&
    seriesInfo.selectionEvidence.observedHex ===
      seriesInfo.selectionEvidence.expectedHex;
  const restorationTerminal =
    seriesInfo.invalidTerminal === 'invalid-memory-restoration' &&
    seriesInfo.invalidReason === 2;
  const reservationTerminal =
    (retainedTransaction || targetSelectionTransaction || cleanupTransaction) &&
    seriesInfo.terminal === 'reservation-accounting-poll-exhausted' &&
    seriesInfo.remaining?.fields === 0 &&
    seriesInfo.remaining?.copies === 0;
  const semanticVerificationTerminal =
    seriesInfo.terminal === 'semantic-verification-required' &&
    seriesInfo.remaining?.fields === 0 &&
    seriesInfo.remaining?.copies === 0 &&
    seriesInfo.deferredRestoration?.observed === true;
  const persistentDelta = semanticVerificationDelta(seriesInfo);
  const copySequenceQualified = seriesInfo.waves === 1 ||
    seriesInfo.waveOutcomes?.length === seriesInfo.waves &&
    seriesInfo.waveOutcomes.at(-1) === 'qualified' &&
    seriesInfo.waveOutcomes.slice(0, -1).every(outcome =>
      safePreCopyOutcomes.has(outcome));

  return expectedDeltas.length &&
    expectedDeltas.every(Number.isSafeInteger) &&
    (restorationTerminal || reservationTerminal ||
      semanticVerificationTerminal) &&
    copySequenceQualified && expectedDeltas.includes(persistentDelta) &&
    (retainedTransaction || targetSelectionTransaction || cleanupTransaction) &&
    protectedWaveCompleted(series, seriesInfo, customPayloads,
      compoundTriggerCount);
}

module.exports = {safePreCopyOutcomes, captureLastWaveSummary,
  decodeWaveOutcomes,
  transactionUnchangedAfterPreCopyAbort,
  classifyReleasedPreCopyTransition,
  protectedWaveCompleted, semanticVerificationDelta,
  transactionReachedSemanticVerification};
