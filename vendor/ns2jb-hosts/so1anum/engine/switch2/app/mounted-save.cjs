const {runPath} = require('../../shared/paths.cjs');
// Copy an existing application filesystem; never close its borrowed session.
const {live, check, u32} = require("./session.cjs");
const domain = require("./domain.cjs");
const layout = require("../../shared/sdk-layout.json");
const functions = require('../../shared/sdk-functions.json');

function mountCapture(captured) {
  return captured || require(runPath('switch2', 'app', 'mounts.json'));
}

async function inspectMountedFilesystem(s, name = 'save', captured = null) {
  captured = mountCapture(captured);
  check(captured.session === live.session, 'Save mount inspection belongs to another boot');
  const mount = captured.mounts.find(m => m.name === name);
  check(mount, 'Save mount was not inspected');
  for (const entry of layout.verifiedFunctions) {
    check((await s.read(live.sdk + entry.offset, entry.bytes.length / 2)).toString('hex') === entry.bytes,
      'SDK mount implementation changed');
  }
  const accessor = await s.read(mount.accessor, 48);
  check(accessor.subarray(24, 40).toString('utf8').split('\0')[0] === name &&
    Number(accessor.readBigUInt64LE(40)) === mount.implementation, 'Save mount changed');
  const implementation = await s.read(mount.implementation, 24);
  check(Number(implementation.readBigUInt64LE(16)) === mount.service, 'Save service changed');
  const service = await s.read(mount.service, 32);
  check(Number(service.readBigUInt64LE()) === mount.serviceVtable, 'Save service type changed');
  const manager = Number(service.readBigUInt64LE(16)), objectId = service.readUInt32LE(24);
  const state = await s.read(manager, 0x80);
  check(state.readUInt32LE(8) === 0x800 && state.readUInt32LE(0x5c) === 3, 'Unexpected SDK session manager');
  const slots = Number(state.readBigUInt64LE(16));
  const borrowed = (await s.read(slots, 4)).readUInt32LE();
  check(borrowed > 0 && borrowed < 0xffff8000 && objectId > 0, 'Invalid borrowed save session');
  return {name, borrowed, objectId, manager};
}

async function cloneMountedFilesystem(s, name = 'save', captured = null) {
  const {borrowed, objectId} = await inspectMountedFilesystem(s, name, captured);
  const reply = await domain.send(s, 'Copy existing save filesystem', borrowed, domain.wire.control(1, u32(objectId)));
  const handle = domain.oneHandle(reply);
  await s.record({operation: 'MountedFilesystemCopied', name, borrowed, objectId, handle});
  return handle;
}

async function cloneMountedObjects(s, names, captured = null) {
  captured = mountCapture(captured);
  check(captured.session === live.session,
    'Mount capture belongs to another boot');
  const entries = names.map(name => {
    const entry = captured.mounts.find(item => item.name === name);
    check(entry && Number.isInteger(entry.borrowed) &&
      entry.borrowed > 0 && entry.borrowed < 0xffff8000 &&
      Number.isInteger(entry.objectId) && entry.objectId > 0,
    'Inspected mount lacks its borrowed object identity');
    return entry;
  });
  const base = s.base + 0x700000;
  const image = Buffer.alloc(entries.length * 4096);
  entries.forEach((entry, index) =>
    domain.wire.control(1, u32(entry.objectId)).copy(image, index * 4096));
  await s.write(base, image);
  const transports = await s.rpc.batch(entries.map((entry, index) => ({
    fn: live.sdk + functions.send.offset,
    args: [base + index * 4096, 4096, entry.borrowed, 0],
  })));
  check(transports.every(reply => reply.result === 0),
    'Mounted-object copy transport failed');
  const replies = await s.readOwnedMany(entries.map((_, index) =>
    ({address: base + index * 4096, bytes: 256})));
  const result = {};
  entries.forEach((entry, index) => {
    const handle = domain.oneHandle(domain.wire.response(replies[index]));
    s.handles.add(handle);
    const source = {mount: entry.implementation,
      storage: entry.storage || null, serviceAddress: entry.serviceAddress || null,
      manager: entry.manager, borrowed: entry.borrowed, objectId: entry.objectId};
    result[entry.name] = {handle, source};
  });
  await s.record({operation: 'MountedObjectsCopied', names,
    handles: Object.fromEntries(Object.entries(result).map(
      ([name, item]) => [name, item.handle]))});
  return result;
}

module.exports = {cloneMountedSave: (s, captured = null) =>
  cloneMountedFilesystem(s, 'save', captured),
  cloneMountedFilesystem, cloneMountedObjects};
