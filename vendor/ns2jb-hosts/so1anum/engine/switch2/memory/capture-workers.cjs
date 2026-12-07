// Preserve client-side progress without sending another filesystem request.
const {ROW_BYTES, FIELD} = require('../../shared/vm-program.cjs');

async function captureWorkers(s, workers, pool = null) {
  const reads = workers.map(worker => worker.resultBases ?
    ({address: worker.captureResultBase || worker.resultBases[0], bytes: worker.resultBytes}) :
    ({address: worker.base + worker.resultOffsets[0],
      bytes: worker.resultOffsets.length * 8}));
  const completionReads = [], completionReadIndices = [];
  for (const worker of workers) {
    if (!worker.completionResultBases) {
      completionReadIndices.push(null);
      continue;
    }
    completionReadIndices.push(reads.length + completionReads.length);
    completionReads.push({address: worker.captureCompletionResultBase ||
      worker.completionResultBases[0], bytes: 8});
  }
  const replies = workers.flatMap(worker => worker.calls.filter(call => call.kind === 'ipc')
    .map(call => ({worker: worker.label, name: call.name, address: call.args[0], bytes: 256})));
  const poolReads = !pool ? [] : [
    {address: pool.stopFlag, bytes: 8},
    ...pool.startGates.map(address => ({address, bytes: 8})),
    ...pool.completionGates.map(address => ({address, bytes: 8})),
  ];
  const rowReads = workers.flatMap(worker => worker.vm?.rowMetadata?.map(row => ({
    address: worker.vm.tableBase + row.row * ROW_BYTES + FIELD.result,
    bytes: 8,
  })) || []);
  const captured = await s.readOwnedMany([
    ...reads, ...completionReads, ...replies, ...poolReads, ...rowReads,
  ]);
  const sentinel = 0xfedcba9876543210n;
  const workerEvidence = workers.map((worker, index) => {
    const completionIndex = completionReadIndices[index];
    const completionValue = completionIndex === null ? null :
      captured[completionIndex].readBigUInt64LE();
    return {label: worker.label, thread: worker.thread,
      ...(completionValue === null ? {} : {completionSignal: {
        returned: completionValue !== sentinel,
        value: '0x' + completionValue.toString(16),
      }}),
      calls: worker.calls.map((call, callIndex) => {
        if (worker.resultBases && callIndex === 0)
          return {name: call.name || 'generationGate', observed: false};
        const resultIndex = worker.resultBases ? callIndex - 1 :
          worker.logicalResultIndices[callIndex];
        const value = captured[index].readBigUInt64LE(resultIndex * 8);
        return {name: call.name || call.kind || 'call', returned: value !== sentinel,
          value: '0x' + value.toString(16)};
      })};
  });
  let poolEvidence = null;
  if (pool) {
    const poolStart = reads.length + completionReads.length + replies.length;
    const eventHex = offset => captured[poolStart + offset].toString('hex');
    const states = await s.rpc.batch(workers.map(worker => ({
      fn: worker.threadTryWait, args: [worker.thread, 0, 0, 0],
    })));
    let rowAt = poolStart + poolReads.length;
    poolEvidence = {
      generation: pool.generation,
      waves: pool.waves,
      released: pool.released,
      stopFlag: '0x' + captured[poolStart].readBigUInt64LE().toString(16),
      startGates: pool.startGates.map((address, index) => ({
        address, hex: eventHex(1 + index),
      })),
      completionGates: pool.completionGates.map((address, index) => ({
        address, hex: eventHex(1 + pool.startGates.length + index),
      })),
      workers: workers.map((worker, index) => ({
        label: worker.label,
        thread: worker.thread,
        finished: states[index].result,
        rows: (worker.vm?.rowMetadata || []).map(row => ({
          ...row,
          result: '0x' + captured[rowAt++].readBigUInt64LE().toString(16),
        })),
      })),
    };
  }
  return {at: new Date().toISOString(), ...(poolEvidence ? {pool: poolEvidence} : {}),
    workers: workerEvidence,
    replies: replies.map((reply, index) => ({worker: reply.worker, name: reply.name,
      address: reply.address,
      hex: captured[reads.length + completionReads.length + index].toString('hex')}))};
}

module.exports = {captureWorkers};
