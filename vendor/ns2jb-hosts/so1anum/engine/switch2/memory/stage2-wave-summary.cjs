// Describe the one-page evidence record produced after a Stage-2 race wave.
// Worker result positions are derived from the original plans so host parsing
// and native acceptance checks cannot silently disagree about an offset.
const check = (ok, message) => { if (!ok) throw Error(message); };
const align8 = value => Math.ceil(value / 8) * 8;
// Result is at +24 and allocator free bytes at +72; no consumer reads beyond
// the following eight-byte word.
const REPLY_BYTES = 80;

function layout(plans) {
  let resultBytes = 0;
  const workers = plans.map((plan, workerIndex) => {
    const resultOffset = resultBytes;
    const workerBytes = (plan.length - 1) * 8;
    resultBytes += workerBytes;
    return {workerIndex, resultOffset, resultBytes: workerBytes};
  });
  let cursor = align8(resultBytes);
  const ipc = [];
  for (const [workerIndex, plan] of plans.entries()) {
    for (const [index, step] of plan.entries()) {
      if (step?.kind !== 'ipc') continue;
      check(index >= 2 && index + 1 < plan.length,
        'Stage-2 IPC calls require adjacent start and end evidence');
      const worker = workers[workerIndex];
      ipc.push({workerIndex, index, step, role: step.name,
        transportOffset: worker.resultOffset + (index - 1) * 8,
        startOffset: worker.resultOffset + (index - 2) * 8,
        endOffset: worker.resultOffset + index * 8,
        replyOffset: cursor});
      cursor += REPLY_BYTES;
    }
  }
  const guardOffset = cursor;
  cursor += 32;
  const memoryOffset = cursor;
  cursor += 256;
  const memoryTransportOffset = cursor;
  cursor += 16;
  check(cursor <= 0x1000,
    'Stage-2 wave evidence exceeds its summary buffer');
  return {resultBytes, workers, ipc, replyBytes: REPLY_BYTES,
    byRole: Object.fromEntries(ipc.map(item => [item.role, item])),
    guardOffset, memoryOffset, memoryTransportOffset};
}

module.exports = {layout};
