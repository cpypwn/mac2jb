// Qualified two-bucket reads, writes, pointer selection, and native batching.
const {u64} = require('../memory/session.cjs');
const {RetainedWorkerPlan} = require('./worker-plan.cjs');
const {check, saveCapture} = require('./common.cjs');

async function logicalRead(context, state, offset, length) {
  state.nativeRequest = {operation: 'read', offset, length};
  if (context.saveNativeRequest) await context.saveNativeRequest(state);
  else await context.save();
  const reply = await context.readStorage(context.candidateHandle, length, offset, 0xa5);
  check(!reply.result && reply.bytes?.length === length, 'Retained native read failed');
  delete state.nativeRequest;
  return reply.bytes;
}

async function logicalWrite(context, state, offset, bytes) {
  state.nativeRequest = {operation: 'write', offset, length: bytes.length};
  if (context.saveNativeRequest) await context.saveNativeRequest(state);
  else await context.save();
  await context.put(context.input, bytes);
  const reply = await context.s.ipc('Write retained FS memory', context.candidateHandle, 1,
    Buffer.concat([u64(offset), u64(bytes.length)]),
    {send: [{address: context.input, size: bytes.length, mode: 1}]});
  check(!reply.result, 'Retained native write failed: ' + reply.canonicalResult.toString(16));
  delete state.nativeRequest;
}

async function controlRead(context, state, offset, length) {
  return logicalRead(context, state, offset, length);
}

async function controlWrite(context, state, offset, bytes) {
  await logicalWrite(context, state, offset, bytes);
}

async function setPointer(context, state, address) {
  const entry = await controlRead(context, state, state.dataEntryOffset, 0x30);
  check(entry.readBigUInt64LE(0) === BigInt(state.dataOffset) && entry.readBigUInt64LE(8) === 0x4000n &&
    entry.subarray(0x10, 0x13).equals(Buffer.from([1, 1, 1])) &&
    entry.readBigUInt64LE(0x20) === BigInt(state.pointer), 'The retained data descriptor changed');
  if (address !== state.pointer) {
    await controlWrite(context, state, state.dataEntryOffset + 0x20, u64(address));
    const observed = await controlRead(context, state, state.dataEntryOffset + 0x20, 8);
    check(observed.equals(u64(address)), 'Data pointer readback differs');
    state.pointer = address;
  }
}

function verifyOwner(bytes, state, storageSize) {
  check(bytes.length === 0x78 && bytes.readBigUInt64LE(0x20) === BigInt(storageSize) &&
    bytes.readBigUInt64LE(0x28) === 0x4000n && bytes.readBigUInt64LE(0x48) === BigInt(state.array) &&
    bytes.readBigUInt64LE(0x50) === BigInt(state.arrayLength) && bytes.readBigUInt64LE(0x60) === 14n,
  'The native storage owner no longer matches its array, size, block size, and shift');
}

async function readMemory(context, state, address, length) {
  const parts = [];
  try {
    for (let at = 0; at < length; at += 0x4000) {
      await setPointer(context, state, address + at);
      parts.push(await logicalRead(context, state, state.dataOffset, Math.min(0x4000, length - at)));
    }
  } catch (error) {
    if (parts.length) await saveCapture(context, state, address,
      Buffer.concat(parts), 'partial-retained-read', true, null,
      {forceFile: true});
    throw error;
  }
  return Buffer.concat(parts);
}

async function gatherOwned(s, ranges) {
  const output = [];
  for (let first = 0; first < ranges.length;) {
    let end = first, bytes = 0;
    while (end < ranges.length && end - first < 256 &&
        bytes + ranges[end].bytes <= 0x10000) {
      bytes += ranges[end].bytes;
      end++;
    }
    if (s.readOwnedMany) output.push(...await s.readOwnedMany(ranges.slice(first, end)));
    else for (const range of ranges.slice(first, end))
      output.push(await s.readOwned(range.address, range.bytes));
    first = end;
  }
  return output;
}

async function executeRetainedBatch(context, state, build) {
  const {s, live} = context, base = s.base + 0x100000, limit = s.base + 0x900000;
  const planner = new RetainedWorkerPlan({base, limit, sdk: live.sdk,
    handle: context.candidateHandle, dataOffset: state.dataOffset,
    pointerOffset: state.dataEntryOffset + 0x20});
  const plan = build(planner);
  const pointerOutput = planner.output(8, 8, 'batch-pointer-readback');
  const pointerRead = planner.readControl(state.dataEntryOffset + 0x20, 8,
    pointerOutput, 'batch-pointer-readback');
  const operations = [...plan.operations, pointerRead];
  const image = Buffer.alloc(planner.cursor - planner.base);
  for (const upload of planner.uploads)
    upload.data.copy(image, upload.address - planner.base);
  await s.write(planner.base, image);
  const calls = operations.flatMap(operation => [...operation.prepare, operation.call]);
  const replies = await s.rpc.batch(calls.map(call =>
    ({fn: call.function, args: call.args})));
  if (!replies.every(reply => reply.result === 0 || reply.result === 0n)) {
    state.pointer = null;
    throw Error('A retained native batch transport failed');
  }
  const captured = await gatherOwned(s, [
    ...plan.outputs.map(output => ({address: output.address, bytes: output.bytes})),
    {address: pointerOutput, bytes: 8},
  ]);
  const pointer = captured.pop().readBigUInt64LE();
  check(pointer === BigInt(plan.finalPointer),
    'Retained native batch left a different data pointer');
  state.pointer = plan.finalPointer;
  return {parts: captured, proof: {calls: calls.length,
    packetBytes: image.length, operations: operations.length,
    outputs: plan.outputs.length, finalPointer: plan.finalPointer}};
}

async function batchedReadMemory(context, state, ranges) {
  const chunks = [];
  for (const range of ranges) for (let at = 0; at < range.length; at += 0x4000)
    chunks.push({range, offset: at, address: range.address + at,
      length: Math.min(0x4000, range.length - at)});
  if (!chunks.length || chunks.length * 2 + 1 >
      (context.s.rpc.maxBatchCalls || 128)) return null;
  const result = await executeRetainedBatch(context, state, planner => {
    const operations = [], outputs = [];
    for (const [index, chunk] of chunks.entries()) {
      const destination = planner.output(chunk.length, 8, 'batch-read-' + index);
      operations.push(planner.setPointer(chunk.address, 'batch-read-' + index + ':select'),
        planner.readData(chunk.length, destination, 'batch-read-' + index + ':fetch'));
      outputs.push({address: destination, bytes: chunk.length});
    }
    return {operations, outputs, finalPointer: chunks.at(-1).address};
  });
  const parts = ranges.map(() => []);
  result.parts.forEach((bytes, index) => parts[ranges.indexOf(chunks[index].range)].push(bytes));
  return {parts: parts.map(items => Buffer.concat(items)), proof: result.proof};
}

async function batchedWriteMemory(context, state, writes) {
  const chunks = [];
  for (const item of writes) for (let at = 0; at < item.replacement.length; at += 0x4000)
    chunks.push({item, offset: at, address: item.address + at,
      bytes: item.replacement.subarray(at, at + 0x4000)});
  const result = await executeRetainedBatch(context, state, planner => {
    const operations = [], outputs = [];
    for (const [index, chunk] of chunks.entries()) {
      operations.push(planner.setPointer(chunk.address, 'batch-write-' + index + ':select'),
        planner.writeData(chunk.bytes, 'batch-write-' + index + ':store'));
      const destination = planner.output(chunk.bytes.length, 8,
        'batch-write-' + index + ':readback');
      operations.push(planner.readData(chunk.bytes.length, destination,
        'batch-write-' + index + ':readback'));
      outputs.push({address: destination, bytes: chunk.bytes.length});
    }
    return {operations, outputs, finalPointer: chunks.at(-1).address};
  });
  result.parts.forEach((bytes, index) => check(bytes.equals(chunks[index].bytes),
    'Retained native write readback differs at chunk ' + index));
  return result.proof;
}


module.exports = {logicalRead, logicalWrite, controlRead, setPointer, verifyOwner,
  readMemory, batchedReadMemory, batchedWriteMemory};
