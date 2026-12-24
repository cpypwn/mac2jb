// Pure decoding and semantic classification for field-copy wave evidence.
const {check} = require('./session.cjs');
const {OUTCOME, OUTCOME_BYTES} = require('./stage2-field-copy-machine.cjs');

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

async function captureLastWaveSummary(context) {
  const {s, waveSummaryBase, waveLayout, frequency,
    completedFlag, completedDecision, guardSummaryOffset,
    resetAccountingResultOffset,
    claimAccountingResultOffset, guardAccountingResultOffset,
    memorySummaryOffset,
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
      ...(['guardAccountingReset', 'claimAccounting',
        'guardAccounting'].includes(item.role) ?
        {free: tick(item.replyOffset + 72).toString()} : {}),
    };
  }

  return {
    frequency,
    roles,
    guards: Object.fromEntries(
      [['completed', completedDecision]].map(([name, address]) =>
        [name, bytes[guardSummaryOffset + address - completedFlag]])),
    resetAccountingReject: bytes[resetAccountingResultOffset],
    claimAccountingReject: bytes[claimAccountingResultOffset],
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
    const guard2Start = bytes.readBigUInt64LE(at + 16);

    return {
      guard0Start: guard0Start.toString(),
      guard2Start: guard2Start.toString(),
      guard0ToGuard2SpacingNs: Math.round(
        Number(guard2Start - guard0Start) * 1e9 / frequency),
      releaseEnd: bytes.readBigUInt64LE(at + 24).toString(),
      expectedHeldFree: bytes.readBigUInt64LE(at + 32).toString(),
      guardAccountingFree: bytes.readBigUInt64LE(at + 40).toString(),
    };
  });

  return {waveOutcomes, waveEvidence};
}

module.exports = {safePreCopyOutcomes, captureLastWaveSummary,
  decodeWaveOutcomes,
  transactionUnchangedAfterPreCopyAbort};
