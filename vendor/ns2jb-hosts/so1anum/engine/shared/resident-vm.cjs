// A reusable native-call/control-flow interpreter. Graph source is still
// lowered by vm-program.cjs; this module only supplies an alternate backend
// for that normalized IR.
const crypto = require('node:crypto');
const {buildVMProgram, OP} = require('./vm-program.cjs');
const {buildVMFrame} = require('./vm-frame.cjs');

const ROW_BYTES = 0x58;
const MODE_NEXT = 1;
const MODE_BRANCH = 2;
const MODE_RETURN = 3;
const DONE_VALUE = 0x52564d44;
const ERROR_VALUE = 0x52564d45;
const SENTINEL = 0xfedcba9876543210n;

const ROW = Object.freeze({fn: 0, args: 8, result: 40, mode: 48,
  next: 56, zero: 64, nonzero: 72, terminal: 80});
const CORE = Object.freeze({current: 0, row: 8, result: 96,
  terminal: 104, bytes: 112});

const check = (ok, message) => {if (!ok) throw Error(message);};
const align = (value, boundary = 8) => Math.ceil(value / boundary) * boundary;
const put = (bytes, offset, value) =>
  bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), offset);
const keys = value => Object.keys(value).sort().join();

function coreProgram({sdk, code, stateBase, returnContext}) {
  const call = (offset, args = [0, 0, 0, 0], name) =>
    ({function: sdk + offset, args, name});
  const copy = (destination, source, bytes, name) =>
    call(code.memcpy.offset, [destination, source, bytes, 0], name);
  const row = offset => CORE.row + offset;
  const blocks = {
    step: {prefix: [
      copy(stateBase + CORE.row, {state64: CORE.current}, ROW_BYTES,
        'residentLoadRow'),
      {function: {state64: row(ROW.fn)}, args: [0, 1, 2, 3].map(index =>
        ({state64: row(ROW.args + index * 8)})), name: 'residentCall'},
      copy(stateBase + CORE.result, {resultAddress: 1}, 8,
        'residentSaveResult'),
      copy({state64: row(ROW.result)}, {resultAddress: 1}, 8,
        'residentPublishResult'),
    ], test: call(code.equal64.offset,
      [{state64: row(ROW.mode)}, MODE_NEXT, 0, 0], 'residentIsNext'),
    normalized: true, zero: 'dispatch', nonzero: 'advance'},
    dispatch: {test: call(code.equal64.offset,
      [{state64: row(ROW.mode)}, MODE_BRANCH, 0, 0], 'residentIsBranch'),
    normalized: true, zero: 'return-check', nonzero: 'branch'},
    'return-check': {test: call(code.equal64.offset,
      [{state64: row(ROW.mode)}, MODE_RETURN, 0, 0], 'residentIsReturn'),
    normalized: true, zero: 'error', nonzero: 'return'},
    advance: {prefix: [copy(stateBase + CORE.current,
      {stateAddress: row(ROW.next)}, 8, 'residentAdvance')],
    test: call(code.memoryNonzero64.offset,
      [stateBase + CORE.current, 0, 0, 0], 'residentNextValid'),
    normalized: true, zero: 'error', nonzero: 'step'},
    branch: {test: call(code.normalizeStatus.offset,
      [{state32: CORE.result}, 0, 0, 0], 'residentNormalizeBranch'),
    normalized: true, zero: 'take-zero', nonzero: 'take-nonzero'},
    'take-zero': {prefix: [copy(stateBase + CORE.current,
      {stateAddress: row(ROW.zero)}, 8, 'residentTakeZero')],
    test: call(code.memoryNonzero64.offset,
      [stateBase + CORE.current, 0, 0, 0], 'residentZeroValid'),
    normalized: true, zero: 'error', nonzero: 'step'},
    'take-nonzero': {prefix: [copy(stateBase + CORE.current,
      {stateAddress: row(ROW.nonzero)}, 8, 'residentTakeNonzero')],
    test: call(code.memoryNonzero64.offset,
      [stateBase + CORE.current, 0, 0, 0], 'residentNonzeroValid'),
    normalized: true, zero: 'error', nonzero: 'step'},
    return: {prefix: [copy(stateBase + CORE.terminal,
      {stateAddress: row(ROW.terminal)}, 8, 'residentSaveTerminal')],
    test: call(code.longjmp.offset,
      [returnContext, DONE_VALUE, 0, 0], 'residentReturn'),
    zero: 'step', nonzero: 'error'},
    error: {calls: [call(code.longjmp.offset,
      [returnContext, ERROR_VALUE, 0, 0], 'residentError')]},
  };
  return {state: Buffer.alloc(CORE.bytes), entry: 'step',
    prefix: [call(code.identity64.offset, [1, 0, 0, 0], 'residentUnusedStart')],
    blocks};
}

function buildResidentCore(options) {
  const {base, limit, sdk, code, stateBase, tableBase, returnContext} = options;
  const program = coreProgram({sdk, code, stateBase, returnContext});
  const compiled = buildVMProgram({sdk, code, stateBase, tableBase, program});
  const built = buildVMFrame(base, sdk, compiled, code);
  check(built.frame.length <= limit, 'Resident VM core exceeds its reserved frame');
  const stepRow = compiled.proof.labels['$block:step'];
  const entryContext = built.proof.blocks[stepRow]?.base;
  check(Number.isSafeInteger(entryContext) && entryContext >= base &&
    entryContext < base + built.frame.length,
  'Resident VM step context is missing');
  return {program, compiled, frame: built.frame, state: built.state,
    table: built.image, proof: built.proof, entryContext,
    frameSha256: crypto.createHash('sha256').update(built.frame).digest('hex'),
    stateSha256: built.proof.stateSha256, tableSha256: built.proof.imageSha256};
}

function sourceAddress(source, stateBase, results) {
  const kind = keys(source);
  if (kind === 'u32' || kind === 'u64')
    return {address: source[kind], bytes: kind === 'u32' ? 4 : 8};
  if (kind === 'state32' || kind === 'state64')
    return {address: stateBase + source[kind], bytes: kind === 'state32' ? 4 : 8};
  if (kind === 'bits,result') {
    return {address: results[source.result], bytes: source.bits / 8};
  }
  throw Error('Resident VM source is not loadable');
}

function lowerResidentProgram({compiled, sdk, code, base, limit, stateBase}) {
  const rows = compiled.rows.map(row => {
    const calls = row.calls.map(call => ({...call, args: [...call.args]}));
    let resultCall = row.resultCall ?? calls.length - 1;
    if (row.opcode === OP.branch && resultCall !== calls.length - 1) {
      calls.push({function: sdk + code.identity64.offset,
        args: [{result: resultCall, bits: 64}, 0, 0, 0],
        name: 'residentSelectBranchResult'});
      resultCall = calls.length - 1;
    }
    return {...row, calls, resultCall};
  });

  const preloadCount = call => {
    let count = typeof call.function === 'object' ? 1 : 0;
    for (const argument of call.args) {
      if (typeof argument === 'number' || typeof argument === 'bigint') continue;
      if (keys(argument) === 'stateAddress' || keys(argument) === 'resultAddress') continue;
      count++;
    }
    return count;
  };
  const rowCounts = rows.map(row => (row.counterOffset === undefined ? 0 : 2) +
    row.calls.reduce((sum, call) => sum + preloadCount(call) + 1, 0));
  const starts = [];
  let totalRows = 0;
  for (const count of rowCounts) {starts.push(totalRows); totalRows += count;}
  const resultBase = align(base + totalRows * ROW_BYTES);
  const resultCounts = rows.map(row => row.calls.length);
  const resultStarts = [];
  let totalResults = 1;
  for (const count of resultCounts) {resultStarts.push(totalResults); totalResults += count;}
  const bytes = align(resultBase - base + totalResults * 8);
  check(base + bytes <= limit, 'Resident VM program exceeds its assigned image');
  const image = Buffer.alloc(bytes);
  for (let index = 0; index < totalResults; index++)
    put(image, resultBase - base + index * 8, SENTINEL);
  const discard = resultBase;
  const addressOf = index => base + index * ROW_BYTES;
  const entry = row => addressOf(starts[row]);
  const resultAddress = (row, call) =>
    resultBase + (resultStarts[row] + call) * 8;
  const emitted = [];

  function encode(record) {
    const index = emitted.length, at = index * ROW_BYTES;
    check(index < totalRows, 'Resident VM row accounting changed');
    put(image, at + ROW.fn, record.function);
    record.args.forEach((argument, arg) => put(image,
      at + ROW.args + arg * 8, argument));
    put(image, at + ROW.result, record.result ?? discard);
    put(image, at + ROW.mode, record.mode ?? MODE_NEXT);
    put(image, at + ROW.next, record.next ?? addressOf(index + 1));
    put(image, at + ROW.zero, record.zero ?? 0);
    put(image, at + ROW.nonzero, record.nonzero ?? 0);
    put(image, at + ROW.terminal, record.terminal ?? 0);
    emitted.push(record);
    return index;
  }

  rows.forEach((row, rowIndex) => {
    if (row.counterOffset !== undefined) {
      const counter = stateBase + row.counterOffset;
      const checkIndex = emitted.length;
      encode({function: sdk + code.memoryNonzero64.offset,
        args: [counter, 0, 0, 0], result: discard,
        mode: MODE_BRANCH, zero: entry(row.exhaustedRow),
        nonzero: addressOf(checkIndex + 1)});
      encode({function: sdk + code.decrementMemory64.offset,
        args: [counter, 0, 0, 0], result: discard});
    }
    const results = [];
    row.calls.forEach((call, callIndex) => {
      const pending = [];
      const operationIndex = emitted.length + preloadCount(call);
      const operationAddress = addressOf(operationIndex);
      let fn = call.function;
      if (typeof fn === 'object') {
        const kind = keys(fn);
        const source = kind === 'state64' ? stateBase + fn.state64 : fn.u64;
        pending.push({destination: operationAddress + ROW.fn,
          source, bytes: 8});
        fn = 0;
      }
      const args = call.args.map((argument, argumentIndex) => {
        if (typeof argument === 'number' || typeof argument === 'bigint') {
          return argument;
        }
        const kind = keys(argument);
        if (kind === 'stateAddress') return stateBase + argument.stateAddress;
        if (kind === 'resultAddress') {
          return results[argument.resultAddress];
        }
        const source = sourceAddress(argument, stateBase, results);
        pending.push({destination: operationAddress + ROW.args + argumentIndex * 8,
          source: source.address, bytes: source.bytes});
        return 0;
      });
      for (const preload of pending) encode({function: sdk + code.memcpy.offset,
        args: [preload.destination, preload.source, preload.bytes, 0],
        result: discard});
      const ownResult = call.discardResult ? discard :
        call.saveResultTo ?? resultAddress(rowIndex, callIndex);
      results.push(ownResult);
      const final = callIndex === row.calls.length - 1;
      const record = {function: fn, args, result: ownResult};
      if (final) {
        if (row.opcode === OP.jump) {
          record.mode = MODE_NEXT;
          record.next = entry(row.nextRow);
        } else if (row.opcode === OP.branch) {
          record.mode = MODE_BRANCH;
          record.zero = entry(row.zeroRow);
          record.nonzero = entry(row.nonzeroRow);
        } else if (row.opcode === OP.halt) {
          record.mode = MODE_RETURN;
          record.terminal = row.terminal;
          record.next = 0;
        } else throw Error('Unknown resident VM control operation');
      }
      encode(record);
    });
  });
  check(emitted.length === totalRows, 'Resident VM emitted row count differs');
  return {image, base, bytes: image.length, state: Buffer.from(compiled.state),
    stateBase, entry: entry(compiled.proof.entryRow), rows: totalRows,
    sourceRows: rows.length, results: totalResults - 1, discard,
    terminals: compiled.proof.terminals,
    imageSha256: crypto.createHash('sha256').update(image).digest('hex'),
    stateSha256: crypto.createHash('sha256').update(compiled.state).digest('hex')};
}

function invocationState(current) {
  const state = Buffer.alloc(CORE.bytes);
  put(state, CORE.current, current);
  put(state, CORE.terminal, SENTINEL);
  return state;
}

module.exports = {buildResidentCore, lowerResidentProgram, invocationState,
  CORE, DONE_VALUE, ERROR_VALUE};
