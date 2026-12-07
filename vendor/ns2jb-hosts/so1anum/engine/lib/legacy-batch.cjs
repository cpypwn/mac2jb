const crypto = require('node:crypto');
const {buildVMProgram} = require('../shared/vm-program.cjs');
const {buildVMFrame} = require('../shared/vm-frame.cjs');
const synchronous = require('../shared/synchronous-call.cjs');
const code = require('../switch2/app/thread-code.json').functions;

const PAGE = 4096;
const MAX_CALLS = 384;
const MAX_OUTPUT_BYTES = 0x8000;
const ROW_BYTES = 56;
const STATE = Object.freeze({current: 0, row: 8, resultBytes: 64,
  doneMagic: 72, exhaustedMagic: 80, outputBytes: 88,
  outputAddress: 96, bytes: 104});
const ROW = Object.freeze({fn: 0, args: 8, next: 40, result: 48});
const DONE_MAGIC = 0x31594e4353324e53n; // "SN2SCNY1", used only as an exact marker.
const EXHAUSTED_MAGIC = 0x3054535541485845n;
const RETURN_VALUE = 0x4c424154;

const check = (ok, message) => {if (!ok) throw Error(message);};
const u64 = (bytes, offset, value) => bytes.writeBigUInt64LE(BigInt(value), offset);

function buildLegacyBatchExecutor(addresses) {
  const {scratch, sdk} = addresses;
  const base = addresses.base;
  const frameBase = base;
  const frameLimit = 0x40000;
  const returnContext = base + 0x40000;
  const stateBase = base + 0x41000;
  const tableBase = base + 0x42000;
  const rowsBase = base + 0x43000;
  const resultsBase = rowsBase + MAX_CALLS * ROW_BYTES;
  const callerOutputBase = resultsBase + MAX_CALLS * 8;
  const allocationBytes = 0x80000;
  const output = scratch + 0x4040;
  const callerOutput = scratch + 0x4300;
  const state = Buffer.alloc(STATE.bytes);
  u64(state, STATE.current, rowsBase);
  u64(state, STATE.doneMagic, DONE_MAGIC);
  u64(state, STATE.exhaustedMagic, EXHAUSTED_MAGIC);
  const call = (offset, args = [0, 0, 0, 0], name) =>
    ({function: sdk + offset, args, name});
  const program = {state, entry: 'loop',
    prefix: [call(code.identity64.offset, [1, 0, 0, 0], 'legacyBatchStart')],
    exhausted: [call(code.memcpy.offset,
      [output, stateBase + STATE.exhaustedMagic, 8, 0], 'legacyBatchExhausted')],
    blocks: {
      loop: {maxVisits: MAX_CALLS, prefix: [
        call(code.memcpy.offset,
          [stateBase + STATE.row, {u64: stateBase + STATE.current}, ROW_BYTES, 0],
          'legacyBatchLoadRow'),
        {function: {state64: STATE.row + ROW.fn}, args: [
          {state64: STATE.row + ROW.args},
          {state64: STATE.row + ROW.args + 8},
          {state64: STATE.row + ROW.args + 16},
          {state64: STATE.row + ROW.args + 24},
        ], name: 'legacyBatchCall'},
        call(code.memcpy.offset,
          [{state64: STATE.row + ROW.result}, {resultAddress: 1}, 8, 0],
          'legacyBatchStoreResult'),
        call(code.memcpy.offset,
          [stateBase + STATE.current, stateBase + STATE.row + ROW.next, 8, 0],
          'legacyBatchAdvance'),
      ], test: call(code.equal64.offset,
        [{state64: STATE.row + ROW.next}, 0, 0, 0], 'legacyBatchFinished'),
      normalized: true, zero: 'loop', nonzero: 'done'},
      done: {calls: [
        call(code.memcpy.offset,
          [callerOutputBase, callerOutput, {state64: STATE.outputBytes}, 0],
          'legacyBatchPreserveOutput'),
        call(code.memcpy.offset,
          [output, stateBase + STATE.doneMagic, 8, 0], 'legacyBatchMarker'),
        call(code.memcpy.offset,
          [output + 8, resultsBase, {state64: STATE.resultBytes}, 0],
          'legacyBatchResults'),
        call(code.memcpy.offset,
          [{state64: STATE.outputAddress}, callerOutputBase,
            {state64: STATE.outputBytes}, 0], 'legacyBatchCallerOutput'),
      ]},
    }};
  const compiled = buildVMProgram({sdk, tableBase, stateBase, program, code});
  const built = buildVMFrame(frameBase, sdk, compiled, code,
    {returnContext, returnValue: RETURN_VALUE});
  check(built.frame.length <= frameLimit && compiled.state.length <= PAGE &&
    compiled.image.length <= PAGE && rowsBase + MAX_CALLS * ROW_BYTES <= resultsBase &&
    callerOutputBase + MAX_OUTPUT_BYTES <= base + allocationBytes,
  'Legacy batch executor exceeds its allocation');
  const context = synchronous.returnContext(addresses, code);
  const invocationBytes = resultsBase + MAX_CALLS * 8 - stateBase;
  check(invocationBytes <= 0x8000, 'Legacy batch invocation image exceeds one request');
  const baseline = Buffer.alloc(invocationBytes);
  built.state.copy(baseline);
  built.image.copy(baseline, tableBase - stateBase);

  function invocation(calls, outputBytes = 0) {
    const callerOutputOffset = 8 + calls.length * 8;
    const bytes = Buffer.from(baseline);
    u64(bytes, STATE.resultBytes, calls.length * 8);
    u64(bytes, STATE.outputBytes, outputBytes);
    u64(bytes, STATE.outputAddress, output + callerOutputOffset);
    for (let index = 0; index < calls.length; index++) {
      const item = calls[index];
      const fn = item.address ?? sdk + item.offset;
      const at = rowsBase - stateBase + index * ROW_BYTES;
      u64(bytes, at + ROW.fn, fn);
      item.args.forEach((argument, arg) => u64(bytes, at + ROW.args + arg * 8, argument));
      u64(bytes, at + ROW.next, index + 1 < calls.length ? rowsBase + (index + 1) * ROW_BYTES : 0);
      u64(bytes, at + ROW.result, resultsBase + index * 8);
    }
    return {bytes: bytes.subarray(0,
      resultsBase - stateBase + calls.length * 8),
    responseBytes: callerOutputOffset + outputBytes,
    callerOutputOffset};
  }

  return {base, allocationBytes, frameBase, frameLimit, returnContext,
    stateBase, tableBase, rowsBase, resultsBase, callerOutputBase,
    output, callerOutput,
    frame: built.frame, context: context.bytes, entryContext: built.proof.entryContext,
    returnValue: RETURN_VALUE, doneMagic: DONE_MAGIC, exhaustedMagic: EXHAUSTED_MAGIC,
    frameSha256: crypto.createHash('sha256').update(built.frame).digest('hex'),
    stateSha256: built.proof.stateSha256, imageSha256: built.proof.imageSha256,
    proof: built.proof, invocation};
}

module.exports = {buildLegacyBatchExecutor, DONE_MAGIC, MAX_CALLS};
