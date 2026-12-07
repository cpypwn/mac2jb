// Enter a one-shot ROP program on the existing SmileBASIC RPC thread and
// return through RAW#'s original context-switch cleanup. The RAW frame is
// identical in bootstrap protocols 1 and 2.
const crypto = require('node:crypto');
const {performance} = require('node:perf_hooks');
const {buildVMProgram} = require('../../shared/vm-program.cjs');
const {buildResidentCore, lowerResidentProgram, invocationState,
  CORE: RESIDENT_CORE, DONE_VALUE: RESIDENT_DONE,
  ERROR_VALUE: RESIDENT_ERROR} = require('../../shared/resident-vm.cjs');
const {nativeHashMany} = require('./filesystem.cjs');
const {live, check} = require('./session.cjs');
const {code} = require('./worker.cjs');
const layout = require('../../shared/synchronous-call.cjs');
const {RESIDENT_FRAME_OFFSET} = require('./memory-layout.cjs');
const {RAW_FRAME_OFFSET, RAW_FRAME_BYTES, RAW_CALL_SP_OFFSET,
  CALL4_AFTER_CALL} = layout;
const verifyRawFrame = (bytes, addresses = live) =>
  layout.verifyRawFrame(bytes, addresses, code);
const returnContext = (addresses = live) => layout.returnContext(addresses, code);

async function verifyRawLayout(session) {
  if (session.rawLayoutVerified) return;
  const bytes = await session.read(live.scratch + RAW_FRAME_OFFSET, RAW_FRAME_BYTES);
  verifyRawFrame(bytes, live);
  session.rawLayoutVerified = true;
  await session.record({operation: 'rawContextVerified', frame: live.scratch + RAW_FRAME_OFFSET,
    callSp: live.scratch + RAW_CALL_SP_OFFSET,
    returnPc: live.sdk + code.call4.offset + CALL4_AFTER_CALL});
}

function residentGeometry(session) {
  const geometry = {
    frameBase: session.base + RESIDENT_FRAME_OFFSET,
    frameLimit: 0xd0000,
    stateBase: session.base + 0x21d0000,
    tableBase: session.base + 0x21d1000,
    contextAddress: session.base + 0x21ff000,
  };
  return geometry;
}

async function ensureResidentCore(session) {
  if (session.residentVM) return session.residentVM;
  const geometry = residentGeometry(session);
  const context = returnContext(live);
  const built = buildResidentCore({base: geometry.frameBase,
    limit: geometry.frameLimit, stateBase: geometry.stateBase,
    tableBase: geometry.tableBase, sdk: live.sdk, code,
    returnContext: geometry.contextAddress});
  const ranges = [
    {name: 'frame', address: geometry.frameBase, bytes: built.frame,
      expected: built.frameSha256},
    {name: 'state', address: geometry.stateBase, bytes: built.state,
      expected: built.stateSha256},
    {name: 'table', address: geometry.tableBase, bytes: built.table,
      expected: built.tableSha256},
    {name: 'return context', address: geometry.contextAddress,
      bytes: context.bytes,
      expected: crypto.createHash('sha256').update(context.bytes).digest('hex')},
  ];
  for (const range of ranges) check(range.address >= session.base &&
    range.address + range.bytes.length <= session.base + session.bytes,
  'Resident VM ' + range.name + ' is outside the owned allocation');
  await session.call('memset', geometry.frameBase, 0, built.frame.length);
  await require('./native-worker.cjs').writeSparse(
    session, geometry.frameBase, built.frame);
  await session.write(geometry.stateBase, built.state);
  await session.write(geometry.tableBase, built.table);
  await session.write(geometry.contextAddress, context.bytes);
  const observed = await nativeHashMany(session, ranges.map(range => ({
    buffer: range.address, count: range.bytes.length, expected: range.expected,
  })));
  ranges.forEach((range, index) => check(observed[index] === range.expected,
    'Resident VM ' + range.name + ' hash differs'));
  const resident = {geometry, entryContext: built.entryContext,
    frameBytes: built.frame.length, tableBytes: built.table.length,
    stateBytes: built.state.length, frameSha256: built.frameSha256,
    tableSha256: built.tableSha256, stateSha256: built.stateSha256,
    contextBytes: context.bytes.length,
    proof: built.proof};
  session.residentVM = resident;
  await session.record({operation: 'residentVMInstalled',
    frameBase: geometry.frameBase, frameBytes: resident.frameBytes,
    stateBase: geometry.stateBase, stateBytes: resident.stateBytes,
    tableBase: geometry.tableBase, tableBytes: resident.tableBytes,
    entryContext: resident.entryContext,
    frameSha256: resident.frameSha256,
    stateSha256: resident.stateSha256, tableSha256: resident.tableSha256});
  return resident;
}

async function prepareResidentVM(session,
  {program, stateBase, tableBase, tableLimit, verify = true}, label) {
  const started = performance.now();
  const core = await ensureResidentCore(session);
  const coreReady = performance.now();
  const compiled = buildVMProgram({sdk: live.sdk, code, stateBase, tableBase, program});
  const compiledAt = performance.now();
  const resident = lowerResidentProgram({compiled, sdk: live.sdk, code,
    base: tableBase, limit: tableLimit, stateBase});
  const loweredAt = performance.now();
  const programRanges = [
    {name: 'state', address: stateBase, bytes: resident.state.length},
    {name: 'instruction image', address: tableBase,
      bytes: resident.image.length},
  ];
  const coreRanges = [
    {name: 'core frame', address: core.geometry.frameBase,
      bytes: core.frameBytes},
    {name: 'core state', address: core.geometry.stateBase,
      bytes: core.stateBytes},
    {name: 'core table', address: core.geometry.tableBase,
      bytes: core.tableBytes},
    {name: 'return context', address: core.geometry.contextAddress,
      bytes: core.contextBytes},
  ];
  const disjoint = (left, right) =>
    left.address + left.bytes <= right.address ||
    right.address + right.bytes <= left.address;

  for (const range of programRanges)
    check(range.address >= session.base &&
      range.address + range.bytes <= session.base + session.bytes,
    'Resident VM ' + range.name + ' is outside the owned allocation');
  check(disjoint(programRanges[0], programRanges[1]),
    'Resident VM program ranges overlap');
  for (const program of programRanges) for (const coreRange of coreRanges)
    check(disjoint(program, coreRange),
      'Resident VM ' + program.name + ' overlaps ' + coreRange.name);
  const paddedStateBytes = Math.ceil(resident.state.length / 4096) * 4096;
  if (resident.state.length && tableBase - stateBase === paddedStateBytes) {
    const image = Buffer.alloc(paddedStateBytes + resident.image.length);

    resident.state.copy(image);
    resident.image.copy(image, paddedStateBytes);
    await session.write(stateBase, image);
  } else {
    if (resident.state.length) await session.write(stateBase, resident.state);
    await session.write(tableBase, resident.image);
  }
  if (verify) {
    const ranges = [
      ...(resident.state.length ? [{buffer: stateBase,
        count: resident.state.length, expected: resident.stateSha256,
        name: 'state'}] : []),
      {buffer: tableBase, count: resident.image.length,
        expected: resident.imageSha256, name: 'instruction image'},
    ];
    const observed = await nativeHashMany(session, ranges);
    ranges.forEach((range, index) => check(observed[index] === range.expected,
      'Resident VM ' + range.name + ' hash differs'));
  }
  const verifiedAt = performance.now();
  const prepared = {label, controlFlow: 'resident-vm', core,
    initialState: resident.state, initialStateInstalled: true,
    entry: resident.entry,
    vm: {kind: 'resident-vm', architecture: 'resident-call-interpreter',
      stateBase, stateBytes: resident.state.length,
      userStateBytes: compiled.proof.userStateBytes,
      tableBase, tableBytes: resident.image.length,
      rows: resident.rows, sourceRows: resident.sourceRows,
      instructions: compiled.proof.instructions,
      terminals: resident.terminals},
    bytes: core.frameBytes, imageSha256: resident.imageSha256,
    stateSha256: resident.stateSha256};
  await session.record({operation: 'residentVMProgramPrepared', label,
    frameBytes: core.frameBytes, tableBytes: resident.image.length,
    stateBytes: resident.state.length, rows: resident.rows,
    sourceRows: resident.sourceRows, instructions: compiled.proof.instructions,
    imageSha256: resident.imageSha256, stateSha256: resident.stateSha256,
    verified: verify, preparationTiming: {
      coreMs: coreReady - started,
      compileMs: compiledAt - coreReady,
      lowerMs: loweredAt - compiledAt,
      uploadAndVerifyMs: verifiedAt - loweredAt,
      totalMs: verifiedAt - started,
    }});
  return prepared;
}

async function runResidentVM(session, prepared, options = {}) {
  const suppliedState = options.state;
  let programState = null;
  if (suppliedState) programState = suppliedState;
  else if (prepared.initialState.length && !prepared.initialStateInstalled)
    programState = prepared.initialState;
  const coreInput = invocationState(prepared.entry);
  const exchangeCalls = 3 + (programState?.length ? 1 : 0) +
    (prepared.vm.stateBytes ? 1 : 0);
  const useExchange = Boolean(session.rpc.exchange) &&
    coreInput.length + (programState?.length || 0) <= session.rpc.maxInputBytes &&
    RESIDENT_CORE.bytes + prepared.vm.stateBytes <= session.rpc.maxOutputBytes &&
    exchangeCalls <= session.rpc.maxBatchCalls;
  if (!useExchange && programState?.length)
    await session.write(prepared.vm.stateBase, programState);
  prepared.initialStateInstalled = false;
  await verifyRawLayout(session);
  let returned, coreState, state;
  if (useExchange) {
    const data = programState?.length ?
      Buffer.concat([coreInput, programState]) : coreInput;
    const calls = [
      {fn: live.sdk + code.memcpy.offset,
        args: [prepared.core.geometry.stateBase,
          session.rpc.inputAddress, coreInput.length, 0]},
      ...(programState?.length ? [{fn: live.sdk + code.memcpy.offset,
        args: [prepared.vm.stateBase,
          session.rpc.inputAddress + coreInput.length,
          programState.length, 0]}] : []),
      {fn: live.sdk + code.longjmp.offset,
        args: [prepared.core.entryContext, 1, 0, 0]},
      {fn: live.sdk + code.memcpy.offset,
        args: [session.rpc.outputAddress,
          prepared.core.geometry.stateBase, RESIDENT_CORE.bytes, 0]},
      ...(prepared.vm.stateBytes ? [{fn: live.sdk + code.memcpy.offset,
        args: [session.rpc.outputAddress + RESIDENT_CORE.bytes,
          prepared.vm.stateBase, prepared.vm.stateBytes, 0]}] : []),
    ];
    const exchanged = await session.rpc.exchange(calls, data,
      RESIDENT_CORE.bytes + prepared.vm.stateBytes);
    let index = 0;
    check(exchanged.replies[index++].result === Number(BigInt.asUintN(32,
      BigInt(prepared.core.geometry.stateBase))),
    'Resident VM core-state staging failed');
    if (programState?.length)
      check(exchanged.replies[index++].result === Number(BigInt.asUintN(32,
        BigInt(prepared.vm.stateBase))),
      'Resident VM user-state staging failed');
    returned = exchanged.replies[index++].result;
    check(exchanged.replies[index++].result === Number(BigInt.asUintN(32,
      BigInt(session.rpc.outputAddress))),
    'Resident VM core-state capture failed');
    if (prepared.vm.stateBytes)
      check(exchanged.replies[index++].result === Number(BigInt.asUintN(32,
        BigInt(session.rpc.outputAddress + RESIDENT_CORE.bytes))),
      'Resident VM user-state capture failed');
    coreState = exchanged.output.subarray(0, RESIDENT_CORE.bytes);
    state = prepared.vm.stateBytes ? exchanged.output.subarray(
      RESIDENT_CORE.bytes, RESIDENT_CORE.bytes + prepared.vm.stateBytes) :
      Buffer.alloc(0);
  } else {
    await session.write(prepared.core.geometry.stateBase,
      invocationState(prepared.entry));
    returned = await session.rpc.call4(live.sdk + code.longjmp.offset,
      prepared.core.entryContext, 1, 0, 0);
    const ranges = [{address: prepared.core.geometry.stateBase,
      bytes: RESIDENT_CORE.bytes}];
    if (prepared.vm.stateBytes) ranges.push({address: prepared.vm.stateBase,
      bytes: prepared.vm.stateBytes});
    const captured = session.readOwnedMany ? await session.readOwnedMany(ranges) :
      await Promise.all(ranges.map(range =>
        session.readOwned(range.address, range.bytes)));
    coreState = captured[0];
    state = prepared.vm.stateBytes ? captured[1] : Buffer.alloc(0);
  }
  check(returned !== RESIDENT_ERROR,
    'Resident VM interpreter rejected its current instruction');
  check(returned === RESIDENT_DONE,
    'Resident VM returned through the wrong context');
  const terminalId = Number(coreState.readBigUInt64LE(RESIDENT_CORE.terminal));
  check(Number.isInteger(terminalId) && terminalId >= 0 &&
    terminalId < prepared.vm.terminals.length,
  'Resident VM returned an invalid terminal');
  const terminal = prepared.vm.terminals[terminalId];
  const result = coreState.readBigUInt64LE(RESIDENT_CORE.result);
  const visits = Object.fromEntries(prepared.vm.terminals.map(name => [name, 0]));
  visits[terminal] = 1;
  const stateHex = state.subarray(0, prepared.vm.userStateBytes).toString('hex');
  await session.record({operation: 'residentVMReturned', label: prepared.label,
    terminal, result: result.toString(), stateHex, returned,
    rows: prepared.vm.rows, instructions: prepared.vm.instructions});
  return {terminal, exhausted: terminal === '$exhausted', visits, result,
    stateHex, rowResults: [], rowResultSha256: null, reusableAudit: null,
    returned};
}

module.exports = {prepareResidentVM, runResidentVM};
