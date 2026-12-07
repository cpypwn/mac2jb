// Validate and execute steady-state retained-memory controller commands.
const {check, saveCapture} = require('./common.cjs');
const {setPointer, logicalRead, logicalWrite, readMemory,
  batchedReadMemory, batchedWriteMemory} = require('./io.cjs');
const {retainedInfo} = require('./lifecycle.cjs');
const {attachCaptureBytes, captureBytes} =
  require('../memory/capture-bytes.cjs');

function writeRequests(request) {
  let total = 0;
  const writes = request.writes.map((item, index) => {
    const address = Number(item?.address);
    const expected = Buffer.from(item.expectedHex, 'hex'), replacement = Buffer.from(item.hex, 'hex');
    total += expected.length;
    return {index, address, length: expected.length, expected, replacement};
  });
  const ordered = [...writes].sort((left, right) => left.address - right.address);
  return {writes, total};
}

async function writeMemory(context, state, address, bytes) {
  for (let at = 0; at < bytes.length; at += 0x4000) {
    const part = bytes.subarray(at, at + 0x4000);
    await setPointer(context, state, address + at);
    await logicalWrite(context, state, state.dataOffset, part);
    check((await logicalRead(context, state, state.dataOffset, part.length)).equals(part),
      'Retained write readback differs');
  }
}

async function access(context, state, request) {
  const command = request.command.replace(/^retained-/, '');
  if (command === 'info') return retainedInfo(context, state);
  if (command.startsWith('root-'))
    return require("../memory/fs-root-control.cjs").dispatch(context, request);
  check(['read', 'read-many', 'write-many'].includes(command),
    'Unknown retained-memory command');
  const address = Number(request.address);
  const entry = {id: ++state.operationCount, command,
    ...(command === 'read' ? {address} : {}),
    started: new Date().toISOString(), corruptionCount: state.corruptionCount};
  if (command === 'read') {
    const length = Number(request.length);
    const batch = await batchedReadMemory(context, state, [{address, length}]);
    const bytes = batch ? batch.parts[0] : await readMemory(context, state, address, length);
    if (batch) entry.nativeBatch = batch.proof;
    Object.assign(entry, await saveCapture(context, state, address, bytes, command, false));
  } else if (command === 'read-many') {
    let length = 0;
    const ranges = request.ranges.map(range => {
      const address = Number(range?.address), rangeLength = Number(range?.length);
      const result = {address, length: rangeLength, offset: length};
      length += rangeLength;
      return result;
    });
    Object.assign(entry, {ranges, length});
    const batch = await batchedReadMemory(context, state, ranges);
    const parts = batch ? batch.parts : [];
    if (!batch) for (const range of ranges)
      parts.push(await readMemory(context, state, range.address, range.length));
    else entry.nativeBatch = batch.proof;
    const capture = await saveCapture(context, state, null,
      Buffer.concat(parts, length), command, false, ranges);
    Object.assign(entry, {outputFile: capture.outputFile,
      sha256: capture.sha256, captureId: capture.id});
    attachCaptureBytes(entry, captureBytes(capture));
  } else {
    const normalized = writeRequests(request), ranges = [];
    const preimageBatch = await batchedReadMemory(context, state,
      normalized.writes.map(item => ({address: item.address, length: item.length})));
    check(preimageBatch, 'Write-many preimages exceed the retained batch limit');
    const preimages = preimageBatch.parts;
    for (const [position, item] of normalized.writes.entries()) {
      const before = preimages[position];
      check(before.equals(item.expected), 'Write-many expected memory differs at range ' + item.index);
      ranges.push({address: item.address, length: item.length,
        offset: preimages.reduce((length, bytes) => length + bytes.length, 0)});
      preimages.push(before);
    }
    const preimage = await saveCapture(context, state, null,
      Buffer.concat(preimages, normalized.total), 'before-retained-write-many', false, ranges);
    Object.assign(entry, {length: normalized.total, beforeFile: preimage.outputFile,
      beforeSha256: preimage.sha256, preimageBatch: preimageBatch.proof, pending: true,
      writes: normalized.writes.map(item => ({index: item.index, address: item.address,
        length: item.length, expectedHex: item.expected.toString('hex'),
        hex: item.replacement.toString('hex'), verified: false}))});
    state.pending = entry;
    context.report.memoryControl.pending = {operation: 'retained-write-many',
      ranges: entry.writes.map(item => ({address: item.address, length: item.length}))};
    await context.save();
    const applied = [];
    try {
      // Treat every range as potentially changed before issuing the batch. A
      // transport/readback failure after any store must conservatively restore
      // all of them.
      applied.push(...normalized.writes);
      entry.writeBatch = await batchedWriteMemory(context, state, normalized.writes);
      normalized.writes.forEach(item => {entry.writes[item.index].verified = true;});
      entry.verified = true;
    } catch (error) {
      entry.error = error.stack;
      if (await context.s.ready()) {
        entry.rollback = [];
        for (const item of [...applied].reverse()) {
          try {
            await writeMemory(context, state, item.address, item.expected);
            entry.rollback.push({index: item.index, address: item.address, restored: true});
          } catch (restoreError) {
            entry.rollback.push({index: item.index, address: item.address,
              restored: false, error: restoreError.stack});
            break;
          }
        }
        entry.restored = entry.rollback.length === applied.length &&
          entry.rollback.every(item => item.restored);
      }
      if (entry.restored) {
        delete entry.pending;
        delete state.pending;
        delete context.report.memoryControl.pending;
      }
      await context.save();
      throw error;
    }
    delete entry.pending;
    delete state.pending;
    delete context.report.memoryControl.pending;
  }
  check(context.report.cases.length === state.corruptionCount, 'Retained access repeated path corruption');
  entry.finished = new Date().toISOString();
  entry.requiresCorruption = false;
  context.report.memoryControl.plan = retainedInfo(context, state).plan;
  if (command === 'write-many') await context.save();
  return entry;
}


module.exports = {access};
