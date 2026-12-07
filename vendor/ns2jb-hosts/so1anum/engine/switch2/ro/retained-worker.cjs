// Read and compare FS memory from inside a SmileBASIC native worker by driving
// the already-qualified retained two-bucket storage channel.  This is the
// read-only precursor to moving the Loader gate into one console-side worker.
const check = (ok, message) => { if (!ok) throw Error(message); };
const u64 = value => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};

function validateState(context) {
  return context.report.retainedMemory;
}

async function ensurePointer(context, pointer, pointerOffset) {
  const {s} = context;
  await context.put(context.input, u64(pointer));
  const write = await s.ipc('Restore retained pointer after native worker', context.candidateHandle, 1,
    Buffer.concat([u64(pointerOffset), u64(8)]),
    {send: [{address: context.input, size: 8, mode: 1}]});
  check(!write.result, 'Retained pointer restoration IPC failed');
  const read = await s.ipc('Verify retained pointer after native worker', context.candidateHandle, 0,
    Buffer.concat([u64(pointerOffset), u64(8)]),
    {receive: [{address: context.input, size: 8, mode: 1}]});
  check(!read.result, 'Retained pointer verification IPC failed');
  const observed = (await s.readOwned(context.input, 8)).readBigUInt64LE();
  check(observed === BigInt(pointer), 'Retained pointer differs after native-worker restoration');
  return {expected: pointer, observed: observed.toString(), verified: true};
}

async function readBytes(context, address, length, pointer, pointerOffset) {
  const retained = validateState(context), {s} = context;
  await context.put(context.input, u64(address));
  let reply = await s.ipc('Select retained native-worker verification target',
    context.candidateHandle, 1, Buffer.concat([u64(pointerOffset), u64(8)]),
    {send: [{address: context.input, size: 8, mode: 1}]});
  check(!reply.result, 'Retained verification target selection failed');
  reply = await s.ipc('Read retained native-worker verification target',
    context.candidateHandle, 0, Buffer.concat([u64(retained.dataOffset), u64(length)]),
    {receive: [{address: context.input, size: length, mode: 1}]});
  check(!reply.result, 'Retained native-worker verification read failed');
  const bytes = await s.readOwned(context.input, length);
  await ensurePointer(context, pointer, pointerOffset);
  return bytes;
}

module.exports = {ensurePointer, readBytes};
