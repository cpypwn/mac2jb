// Read the application's existing mount objects; never unmount or close them.
const fs = require('node:fs/promises');
const {client} = require('./rpc.cjs');
const {live, check} = require("./session.cjs");
const layout = require("../../shared/sdk-layout.json");
const pointer = (bytes, at = 0) => Number(bytes.readBigUInt64LE(at));
const memcpy = 0x586fb0;

async function readMany(rpc, ranges) {
  let bytes = 0;
  const placed = ranges.map(range => {
    const offset = bytes;

    bytes = Math.ceil((bytes + range.bytes) / 8) * 8;
    return {...range, offset};
  });

  check(bytes <= rpc.maxOutputBytes,
    'Mount-inspection read set exceeds the RPC output area');
  const gathered = await rpc.batchOutput(placed.map(range => ({
    fn: live.sdk + memcpy,
    args: [rpc.outputAddress + range.offset,
      range.address, range.bytes, 0],
  })), bytes);

  gathered.replies.forEach((reply, index) => check(reply.result === Number(
    BigInt.asUintN(32, BigInt(rpc.outputAddress + placed[index].offset))),
  'Mount-inspection range capture failed'));
  return placed.map(range => Buffer.from(gathered.output.subarray(
    range.offset, range.offset + range.bytes)));
}

async function inspect() {
  const rpc = await client();
  const head = live.sdk + layout.mountTableOffset;
  const initial = await readMany(rpc, [
    ...layout.verifiedFunctions.map(entry => ({
      address: live.sdk + entry.offset,
      bytes: entry.bytes.length / 2,
    })),
    {address: head + 8, bytes: 8},
  ]);

  layout.verifiedFunctions.forEach((entry, index) => {
    check(initial[index].toString('hex') === entry.bytes,
      'Live SDK layout differs from the inspected module');
  });
  let next = pointer(initial.at(-1));
  const mounts = [], seen = new Set();
  while (next !== head) {
    check(next > 0 && next < 2 ** 39 && !seen.has(next) && seen.size < 32, 'Invalid mount list');
    seen.add(next);
    const accessor = next - 8;
    const [bytes] = await readMany(rpc,
      [{address: accessor, bytes: 128}]);
    const name = bytes.subarray(24, 40).toString('utf8').split('\0')[0];
    const implementation = pointer(bytes, 40);
    mounts.push({name, accessor, implementation,
      accessorHex: bytes.toString('hex')});
    next = pointer(bytes, 16);
  }
  const implementations = await readMany(rpc, mounts.map(entry =>
    ({address: entry.implementation, bytes: 96})));

  mounts.forEach((entry, index) => {
    const bytes = implementations[index];

    entry.implementationHex = bytes.toString('hex');
    entry.service = pointer(bytes, 16);
  });
  const save = mounts.find(entry => entry.name === 'save');
  const temporary = mounts.find(entry => entry.name === 'tmp');
  const rom = mounts.find(entry => entry.name === 'rom');
  check(save && rom, 'Required application mounts are missing');
  const filesystemMounts = [save, ...(temporary ? [temporary] : [])];
  const services = await readMany(rpc, filesystemMounts.map(entry =>
    ({address: entry.service, bytes: 128})));

  filesystemMounts.forEach((entry, index) => {
    entry.serviceHex = services[index].toString('hex');
    entry.serviceVtable = pointer(services[index]);
  });
  const saveService = services[0];
  const manager = pointer(saveService, 16);
  const temporaryService = temporary ? services[1] : null;
  if (temporary) check(manager === pointer(temporaryService, 16),
    'Save and temporary mounts use different session managers');
  const vtables = [...new Set(filesystemMounts.map(entry =>
    entry.serviceVtable))];
  const shared = await readMany(rpc, [
    ...vtables.map(address => ({address, bytes: 0xa0})),
    {address: manager, bytes: 0x80},
    {address: rom.implementation + 0x118, bytes: 16},
  ]);
  const vtableBytes = new Map(vtables.map((address, index) =>
    [address, shared[index]]));

  filesystemMounts.forEach(entry => {
    entry.serviceVtableHex = vtableBytes.get(entry.serviceVtable)
      .toString('hex');
  });
  const state = shared[vtables.length];
  check(state.readUInt32LE(8) === 0x800 && state.readUInt32LE(0x5c) === 3,
    'Unexpected SDK session manager');
  const slots = pointer(state, 16);
  const storagePointers = shared[vtables.length + 1];

  rom.storage = pointer(storagePointers);
  check(rom.storage === pointer(storagePointers, 8),
    'RomFS implementation has inconsistent storage pointers');
  const [borrowedBytes, wrapper] = await readMany(rpc, [
    {address: slots, bytes: 4},
    {address: rom.storage, bytes: 16},
  ]);
  const borrowed = borrowedBytes.readUInt32LE();
  check(borrowed > 0 && borrowed < 0xffff8000,
    'Invalid borrowed mount session');
  for (const [entry, service] of [[save, saveService],
    ...(temporary ? [[temporary, temporaryService]] : [])]) {
    entry.manager = manager;
    entry.objectId = service.readUInt32LE(24);
    entry.borrowed = borrowed;
    check(entry.objectId > 0, 'Invalid mounted filesystem object');
  }
  check(pointer(Buffer.from(rom.implementationHex, 'hex')) ===
    live.sdk + 0xcb7598, 'RomFS implementation differs');
  check(pointer(wrapper) === live.sdk + 0xcb46d8,
    'RomFS storage wrapper differs');
  rom.serviceAddress = pointer(wrapper, 8);
  const [romService] = await readMany(rpc,
    [{address: rom.serviceAddress, bytes: 32}]);
  check(pointer(romService) === live.sdk + 0xcb5508 &&
    pointer(romService, 16) === manager,
  'RomFS service does not use the qualified mount manager');
  rom.manager = manager;
  rom.objectId = romService.readUInt32LE(24);
  rom.borrowed = borrowed;
  check(rom.objectId > 0, 'Invalid mounted RomFS object');
  mounts.forEach(entry => console.log(JSON.stringify({name: entry.name,
    accessor: entry.accessor, implementation: entry.implementation,
    service: entry.service})));
  const capture = {session: live.session, at: new Date().toISOString(), mounts,
    temporaryMount: temporary ? 'tmp' : 'save'};
  const file = __dirname + '/mounts.json';

  await fs.writeFile(file, JSON.stringify(capture, null, 2) + '\n', {mode: 0o600});
  return {file, ...capture};
}

module.exports = {inspect};
if (require.main === module) inspect().catch(error => {console.error(error.message); process.exitCode = 1;});
