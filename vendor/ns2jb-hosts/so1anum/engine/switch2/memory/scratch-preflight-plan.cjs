// Enumerate both mounted roots in one synchronous application-side program.
// Host code still validates names and owns the rare stale-tree removal path.
const {packet, pointerPacket} = require('../../shared/ipc.cjs');
const functions = require('../../shared/sdk-functions.json');

const check = (ok, message) => {if (!ok) throw Error(message);};
const ENTRY_BYTES = 0x310;
const MAX_ENTRIES = 32;
const STATE = Object.freeze({
  status: 0x00,
  saveCount: 0x08,
  tmpCount: 0x10,
  saveDirectory: 0x18,
  tmpDirectory: 0x1c,
  countLimit: 0x20,
  saveEntries: 0x40,
  tmpEntries: 0x6240,
  saveExtra: 0xc440,
  tmpExtra: 0xc750,
  bytes: 0xca60,
});

const u32 = value => {const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes;};

function pathPacket(command, input, address) {
  return pointerPacket(command, input, [{address, size: 0x301}]);
}

function buildScratchPreflightPlan({sdk, code, stateBase, packetBase,
  saveHandle, tmpHandle}) {
  const state = Buffer.alloc(STATE.bytes);
  state.writeBigUInt64LE(BigInt(MAX_ENTRIES + 1), STATE.countLimit);
  let cursor = packetBase;
  const image = Buffer.alloc(9 * 4096);
  const page = (bytes, label) => {
    check(cursor < packetBase + image.length,
      'Scratch preflight packet image is full');
    const address = cursor;
    bytes.copy(image, address - packetBase);
    cursor += 4096;
    return {address, label};
  };
  const path = page(Buffer.from('/\0'), 'root-path');
  const roots = [
    {name: 'save', handle: saveHandle, count: STATE.saveCount,
      directory: STATE.saveDirectory, entries: STATE.saveEntries, extra: STATE.saveExtra},
    {name: 'tmp', handle: tmpHandle, count: STATE.tmpCount,
      directory: STATE.tmpDirectory, entries: STATE.tmpEntries, extra: STATE.tmpExtra},
  ].map(root => ({...root,
    open: page(pathPacket(9, u32(3), path.address), root.name + '-open'),
    read: page(packet(0, Buffer.alloc(0), {receive: [{
      address: stateBase + root.entries, size: MAX_ENTRIES * ENTRY_BYTES, mode: 0,
    }]}), root.name + '-read'),
    extraRead: page(packet(0, Buffer.alloc(0), {receive: [{
      address: stateBase + root.extra, size: ENTRY_BYTES, mode: 0,
    }]}), root.name + '-extra-read'),
  }));

  const call = (name, args = [0, 0, 0, 0]) =>
    ({function: sdk + code[name].offset, args, name});
  const sdkCall = (offset, args, name) => ({function: sdk + offset, args, name});
  const copy = (destination, source, bytes, name) =>
    sdkCall(code.memcpy.offset, [destination, source, bytes, 0], name);
  const blocks = {};
  const branch = (name, prefix, test, zero, nonzero, normalized = false) => {
    blocks[name] = {prefix, test, zero, nonzero, ...(normalized ? {normalized: true} : {})};
  };
  const send = (root, item) => sdkCall(functions.send.offset,
    [item.address, 4096, item === root.open ? root.handle : {state32: root.directory}, 0],
    item.label + '-transport');
  const resultZero = item => call('memoryZero32', [item.address + 0x18, 0, 0, 0],
    item.label + '-result-zero');

  for (let index = 0; index < roots.length; index++) {
    const root = roots[index], next = roots[index + 1] ?
      roots[index + 1].name + '-open-transport' : 'success';
    const closeFailure = root.name + '-close-failure';
    branch(root.name + '-open-transport', [], send(root, root.open),
      root.name + '-open-result', 'failure');
    branch(root.name + '-open-result', [], resultZero(root.open),
      'failure', root.name + '-capture-directory', true);
    branch(root.name + '-capture-directory', [
      copy(stateBase + root.directory, root.open.address + 12, 4,
        root.name + '-capture-directory-handle'),
    ], call('memoryNonzero32', [stateBase + root.directory, 0, 0, 0],
      root.name + '-directory-valid'), 'failure', root.name + '-read-transport', true);
    branch(root.name + '-read-transport', [], send(root, root.read),
      root.name + '-read-result', closeFailure);
    branch(root.name + '-read-result', [], resultZero(root.read),
      closeFailure, root.name + '-capture-count', true);
    branch(root.name + '-capture-count', [
      copy(stateBase + root.count, root.read.address + 0x20, 8,
        root.name + '-capture-count'),
    ], call('memoryLessThan64', [stateBase + root.count,
      stateBase + STATE.countLimit, 0, 0], root.name + '-count-bounded'),
    closeFailure, root.name + '-extra-transport', true);
    branch(root.name + '-extra-transport', [], send(root, root.extraRead),
      root.name + '-extra-result', closeFailure);
    branch(root.name + '-extra-result', [], resultZero(root.extraRead),
      closeFailure, root.name + '-close', true);
    branch(root.name + '-close', [], sdkCall(functions.close.offset,
      [{state32: root.directory}, 0, 0, 0], root.name + '-close-directory'),
    root.name + '-complete', 'failure');
    branch(root.name + '-complete', [], call('memoryZero64',
      [root.extraRead.address + 0x20, 0, 0, 0], root.name + '-inventory-complete'),
    'needs-host-inspection', next, true);
    blocks[closeFailure] = {calls: [
      sdkCall(functions.close.offset, [{state32: root.directory}, 0, 0, 0],
        root.name + '-failure-close'),
      call('store32', [stateBase + STATE.status, 3, 0, 0], root.name + '-failure-status'),
      call('identity64', [0, 0, 0, 0], root.name + '-failure'),
    ]};
  }
  blocks.success = {calls: [
    call('store32', [stateBase + STATE.status, 1, 0, 0], 'success-status'),
    call('identity64', [1, 0, 0, 0], 'success'),
  ]};
  blocks['needs-host-inspection'] = {calls: [
    call('store32', [stateBase + STATE.status, 2, 0, 0], 'inspection-status'),
    call('identity64', [2, 0, 0, 0], 'needs-host-inspection'),
  ]};
  blocks.failure = {calls: [
    call('store32', [stateBase + STATE.status, 3, 0, 0], 'failure-status'),
    call('identity64', [0, 0, 0, 0], 'failure'),
  ]};

  return {program: {state, entry: 'save-open-transport',
    prefix: [call('store32', [stateBase + STATE.status, 0, 0, 0], 'start')], blocks},
  packetImage: image.subarray(0, cursor - packetBase), state: STATE,
  maxEntries: MAX_ENTRIES, entryBytes: ENTRY_BYTES};
}

module.exports = {buildScratchPreflightPlan, STATE, ENTRY_BYTES};
