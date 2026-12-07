// One synchronous pre-policy transaction: copy Loader's root object, export
// the seven FS API workers plus SDK service-manager and writable event handles,
// qualify the worker identities, open/query pm:shell, and qualify the event.
const {packet} = require('../../shared/ipc.cjs');
const domain = require('../../shared/domain.cjs');
const functions = require('../../shared/sdk-functions.json');
const {RetainedWorkerPlan} = require('../retained/worker-plan.cjs');

const check = (ok, message) => {if (!ok) throw Error(message);};
const u32 = value => {const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes;};

function buildBootstrapPlan(options) {
  const {sdk, code, stateBase, packetBase, packetLimit, candidateHandle,
    retained, layout, inspection, rootProof, notifier, notifierHandle,
    nodes, offsets} = options;
  const planner = new RetainedWorkerPlan({base: packetBase, limit: packetLimit,
    sdk, handle: candidateHandle, dataOffset: retained.dataOffset,
    pointerOffset: retained.dataEntryOffset + 0x20});
  const STATE = {status: 0};
  const state = Buffer.alloc(4);
  const call = (name, args = [0, 0, 0, 0]) =>
    ({function: sdk + code[name].offset, args, name});
  const sdkCall = (offset, args, name) => ({function: sdk + offset, args, name});
  const copy = (destination, source, bytes, name) =>
    sdkCall(code.memcpy.offset, [destination, source, bytes, 0], name);
  const storeStatus = value => call('store32', [stateBase + STATE.status, value, 0, 0]);
  const slot = (bytes, alignment, label) => planner.output(bytes, alignment, label);
  const steps = [];
  const step = (name, test, pass, failure, prefix = [], normalized = false) =>
    steps.push({name, test, pass, failure, prefix, normalized});
  const expectZero = (name, test, failure, prefix = []) =>
    step(name, test, 'zero', failure, prefix);
  const expectNonzero = (name, test, failure, prefix = []) =>
    step(name, test, 'nonzero', failure, prefix, true);
  const equalValue = (name, address, value, failure, prefix = []) =>
    expectNonzero(name, call('memoryEqualValue64', [address, value, 0, 0]), failure, prefix);
  const equalMemory = (name, left, right, failure, prefix = []) =>
    expectNonzero(name, call('memoryEqual64', [left, right, 0, 0]), failure, prefix);
  const equal32 = (name, address, value, failure, prefix = []) =>
    expectNonzero(name, call('equal64', [{u32: address}, value, 0, 0]), failure, prefix);
  const transport = (operation, failure, resultOffset = 0x18) => {
    expectZero(operation.label + ':transport', operation.call, failure, operation.prepare);
    expectNonzero(operation.label + ':result',
      call('memoryZero32', [operation.packet + resultOffset, 0, 0, 0]), failure);
  };
  const operations = (items, failure) => items.forEach(item => transport(item, failure));
  const read = (address, bytes, label, failure) => {
    const item = planner.read(address, bytes, label);
    operations(item.operations, failure);
    return item.destination;
  };
  const readPointer = (pointer, bytes, label, failure) => {
    const destination = slot(bytes, 8, label + ':output');
    const select = planner.setPointerFrom(pointer, label + ':select');
    const fetch = planner.readData(bytes, destination, label + ':fetch');
    transport(select, failure); transport(fetch, failure);
    return destination;
  };
  const write = (address, source, bytes, label, failure) => {
    const item = planner.writeFrom(address, source, bytes, label);
    operations(item.operations, failure);
  };

  const ownEntryAddress = layout.table + (inspection.root - 1) * 0x30;
  const ownEntry = read(ownEntryAddress, 0x30, 'copy-root:own-entry', 'failure-plain');
  const targetEntry = read(layout.target.entry, 0x30,
    'copy-root:target-entry', 'failure-plain');
  const ownDomain = readPointer(ownEntry + 0x18, 0x20,
    'copy-root:own-domain', 'failure-plain');
  const ownObject = readPointer(ownEntry + 0x20, 0x40,
    'copy-root:own-object', 'failure-plain');
  const targetDomain = read(layout.target.domain, 0x20,
    'copy-root:target-domain', 'failure-plain');
  const targetObject = read(layout.target.object, 0x40,
    'copy-root:target-object', 'failure-plain');
  equalValue('copy-root:target-domain-address', targetEntry + 0x18,
    layout.target.domain, 'failure-plain');
  equalValue('copy-root:target-object-address', targetEntry + 0x20,
    layout.target.object, 'failure-plain');
  equalValue('copy-root:own-domain-manager', ownDomain + 0x18,
    layout.manager, 'failure-plain');
  equalValue('copy-root:target-domain-manager', targetDomain + 0x18,
    layout.manager, 'failure-plain');
  equalMemory('copy-root:domain-vtable', ownDomain, targetDomain,
    'failure-plain');
  equalValue('copy-root:own-pid', ownObject + 0x30,
    BigInt(rootProof.callerPid), 'failure-plain');
  equal32('copy-root:own-reference', ownObject + 0x38, 1, 'failure-plain');
  equalValue('copy-root:target-pid', targetObject + 0x30, 1, 'failure-plain');
  equal32('copy-root:target-reference', targetObject + 0x38, 1, 'failure-plain');

  write(ownEntryAddress + 0x20, targetEntry + 0x20, 16,
    'copy-root:borrow-slot', 'failure-borrow');
  const copyRoot = planner.sendTo(inspection.handle,
    domain.control(1, u32(inspection.root)), 'copy-root:copy-object');
  transport(copyRoot, 'failure-borrow');
  const loaderHandle = slot(4, 4, 'loader-root-handle');
  expectNonzero('copy-root:capture-handle',
    call('memoryNonzero32', [loaderHandle, 0, 0, 0]), 'failure-borrow',
    [copy(loaderHandle, copyRoot.packet + 12, 4, 'copy-root:capture-handle')]);
  write(ownEntryAddress + 0x20, ownEntry + 0x20, 16,
    'copy-root:restore-slot', 'failure-borrow');
  const ownRestored = read(ownEntryAddress, 0x30,
    'copy-root:verify-own-entry', 'failure-export');
  const targetRestored = read(layout.target.entry, 0x30,
    'copy-root:verify-target-entry', 'failure-export');
  equalMemory('copy-root:own-restored-0', ownRestored, ownEntry,
    'failure-export');
  equalMemory('copy-root:own-restored-1', ownRestored + 8, ownEntry + 8,
    'failure-export');
  equalMemory('copy-root:own-restored-2', ownRestored + 16, ownEntry + 16,
    'failure-export');
  equalMemory('copy-root:own-restored-3', ownRestored + 24, ownEntry + 24,
    'failure-export');
  equalMemory('copy-root:own-restored-4', ownRestored + 32, ownEntry + 32,
    'failure-export');
  equalMemory('copy-root:own-restored-5', ownRestored + 40, ownEntry + 40,
    'failure-export');
  equalMemory('copy-root:target-restored-0', targetRestored, targetEntry,
    'failure-export');
  equalMemory('copy-root:target-restored-1', targetRestored + 8, targetEntry + 8,
    'failure-export');
  equalMemory('copy-root:target-restored-2', targetRestored + 16, targetEntry + 16,
    'failure-export');
  equalMemory('copy-root:target-restored-3', targetRestored + 24, targetEntry + 24,
    'failure-export');
  equalMemory('copy-root:target-restored-4', targetRestored + 32, targetEntry + 32,
    'failure-export');
  equalMemory('copy-root:target-restored-5', targetRestored + 40, targetEntry + 40,
    'failure-export');
  const ownAfter = readPointer(ownEntry + 0x20, 0x40,
    'copy-root:own-object-after', 'failure-export');
  const targetAfter = read(layout.target.object, 0x40,
    'copy-root:target-object-after', 'failure-export');
  equal32('copy-root:own-reference-after', ownAfter + 0x38, 1,
    'failure-export');
  equal32('copy-root:target-reference-after', targetAfter + 0x38, 2,
    'failure-export');

  const firstNode = Math.min(...nodes.map(node => node.address));
  const lastNode = Math.max(...nodes.map(node => node.address));
  const nodeBytes = read(firstNode, lastNode - firstNode + 0x1c0,
    'exports:worker-nodes', 'failure-export');
  for (const [index, node] of nodes.entries()) {
    const at = nodeBytes + node.address - firstNode;
    equal32('exports:worker-' + index + ':state', at + 0x40, 0x103,
      'failure-export');
    equalValue('exports:worker-' + index + ':size', at + 0x58, 0xc000,
      'failure-export');
    equalValue('exports:worker-' + index + ':argument', at + 0x60, 0,
      'failure-export');
    equalValue('exports:worker-' + index + ':entry', at + 0x68, node.entry,
      'failure-export');
    equal32('exports:worker-' + index + ':source-handle', at + 0x1b0,
      node.handle, 'failure-export');
    equalValue('exports:worker-' + index + ':id', at + 0x1b8, node.id,
      'failure-export');
  }
  const notifierBackend = read(notifier.B + 0x20, 16,
    'exports:notifier-backend', 'failure-export');
  equal32('exports:notifier-read-handle', notifierBackend + 4,
    notifier.handle, 'failure-export');
  expectNonzero('exports:event-source',
    call('memoryNonzero32', [notifierBackend + 8, 0, 0, 0]),
    'failure-export');

  const sourceSlots = nodes.map((node, index) =>
    planner.upload(u32(node.handle), 4, 'worker-source-' + index));
  sourceSlots.push(planner.upload(u32(layout.smHandle), 4,
    'service-manager-source'), notifierBackend + 8);
  const exportedHandles = sourceSlots.map((_, index) =>
    slot(4, 4, 'exported-handle-' + index));
  const exportPackets = [];
  for (let index = 0; index < sourceSlots.length; index++) {
    write(notifier.handleField, sourceSlots[index], 4,
      'export-' + index + ':select-source', 'failure-export');
    const operation = planner.sendTo(notifierHandle, packet(0),
      'export-' + index + ':get-event');
    transport(operation, 'failure-export');
    exportPackets.push(operation.packet);
    expectNonzero('export-' + index + ':capture-handle',
      call('memoryNonzero32', [exportedHandles[index], 0, 0, 0]),
      'failure-export', [copy(exportedHandles[index], operation.packet + 12, 4,
        'export-' + index + ':capture-handle')]);
  }
  const notifierOriginal = planner.upload(u32(notifier.handle), 4,
    'notifier-original-handle');
  write(notifier.handleField, notifierOriginal, 4,
    'exports:restore-notifier', 'failure-export');
  const notifierReadback = read(notifier.handleField, 4,
    'exports:verify-notifier', 'failure-export');
  equal32('exports:notifier-restored', notifierReadback, notifier.handle,
    'failure-export');
  const restorePointer = planner.setPointer(retained.pointer,
    'exports:restore-retained-pointer');
  transport(restorePointer, 'failure-export');
  const pointerReadback = slot(8, 8, 'retained-pointer-readback');
  const pointerRead = planner.readControl(retained.dataEntryOffset + 0x20, 8,
    pointerReadback, 'exports:verify-retained-pointer');
  transport(pointerRead, 'failure-export');
  equalValue('exports:pointer-restored', pointerReadback,
    retained.pointer, 'failure-export');

  const workerIdOutputs = nodes.map((_, index) =>
    slot(8, 8, 'worker-id-' + index));
  for (let index = 0; index < nodes.length; index++) {
    expectZero('worker-' + index + ':thread-id', sdkCall(offsets.threadId,
      [workerIdOutputs[index], {u32: exportedHandles[index]}, 0, 0],
      'worker-thread-id'), 'failure-export');
    equalValue('worker-' + index + ':thread-id-value', workerIdOutputs[index],
      nodes[index].id, 'failure-export');
    expectZero('worker-' + index + ':cancel', sdkCall(offsets.cancel,
      [{u32: exportedHandles[index]}, 0, 0, 0], 'worker-cancel'),
    'failure-export');
  }

  const smRequest = Buffer.alloc(256);
  smRequest.writeUInt32LE(0x11); smRequest.writeUInt32LE(2, 4);
  smRequest.write('pm:shell', 8);
  const sm = planner.sendTo({u32: exportedHandles[7]}, smRequest,
    'sm:open-pm-shell');
  transport(sm, 'failure-export', 16);
  const pmShellHandle = slot(4, 4, 'pm-shell-handle');
  expectNonzero('sm:capture-pm-shell',
    call('memoryNonzero32', [pmShellHandle, 0, 0, 0]), 'failure-export',
    [copy(pmShellHandle, sm.packet + 12, 4, 'sm:capture-pm-shell')]);
  const pid = Buffer.alloc(8); pid.writeBigUInt64LE(0x0400000000000037n);
  const pmIdentity = planner.sendTo({u32: pmShellHandle}, packet(12, pid),
    'sm:query-program');
  transport(pmIdentity, 'failure-export');

  const waitBuffer = planner.upload(Buffer.alloc(16), 8, 'event-wait-buffer');
  const eventRead = planner.upload(u32(notifier.event.handle), 4,
    'event-read-handle');
  const eventWrite = exportedHandles[8];
  equal32('event:copy-read-handle', waitBuffer + 8, notifier.event.handle,
    'failure-export', [copy(waitBuffer + 8, eventRead, 4,
      'event:copy-read-handle')]);
  expectZero('event:clear-before', sdkCall(offsets.eventClear,
    [notifier.event.handle, 0, 0, 0], 'event-clear'), 'failure-export');
  expectNonzero('event:wait-before', call('equal64',
    [{result: 0, bits: 64}, 0xea01, 0, 0]), 'failure-export',
  [sdkCall(offsets.wait, [waitBuffer, waitBuffer + 8, 1, 0], 'event-wait')]);
  expectZero('event:signal', sdkCall(offsets.eventSignal,
    [{u32: eventWrite}, 0, 0, 0], 'event-signal'), 'failure-export');
  expectZero('event:wait-signaled', sdkCall(offsets.wait,
    [waitBuffer, waitBuffer + 8, 1, 0], 'event-wait'), 'failure-export');
  expectZero('event:clear-after', sdkCall(offsets.eventClear,
    [notifier.event.handle, 0, 0, 0], 'event-clear'), 'failure-export');
  expectNonzero('event:wait-after', call('equal64',
    [{result: 0, bits: 64}, 0xea01, 0, 0]), 'failure-export',
  [sdkCall(offsets.wait, [waitBuffer, waitBuffer + 8, 1, 0], 'event-wait')]);

  const blocks = {};
  const labels = steps.map((_, index) => 's' + String(index).padStart(3, '0'));
  steps.forEach((item, index) => {
    const next = labels[index + 1] || 'success';
    blocks[labels[index]] = {prefix: item.prefix,
      test: item.test,
      normalized: item.normalized,
      zero: item.pass === 'zero' ? next : item.failure,
      nonzero: item.pass === 'nonzero' ? next : item.failure};
  });
  const close = address => sdkCall(functions.close.offset,
    [{u32: address}, 0, 0, 0], 'bootstrap-cleanup-close');
  const restoreOwn = planner.writeFrom(ownEntryAddress + 0x20,
    ownEntry + 0x20, 16, 'failure:restore-own-slot');
  const restoreNotifier = planner.writeFrom(notifier.handleField,
    notifierOriginal, 4, 'failure:restore-notifier');
  const restoreRetained = planner.setPointer(retained.pointer,
    'failure:restore-retained-pointer');
  const terminal = (name, status, calls = []) => {
    blocks[name] = {calls: [...calls, storeStatus(status),
      call('identity64', [0, 0, 0, 0])]};
  };
  terminal('failure-plain', 2, [restoreRetained.call]);
  terminal('failure-borrow', 3, [
    ...restoreOwn.operations.map(operation => operation.call), restoreRetained.call]);
  terminal('failure-export', 4, [
    ...restoreOwn.operations.map(operation => operation.call),
    ...restoreNotifier.operations.map(operation => operation.call),
    restoreRetained.call, close(loaderHandle),
    ...exportedHandles.map(close), close(pmShellHandle)]);
  blocks.success = {calls: [storeStatus(1), call('identity64', [1, 0, 0, 0])]};

  const program = {state, entry: labels[0], prefix: [storeStatus(0)], blocks};
  const image = Buffer.alloc(planner.cursor - planner.base);
  for (const upload of planner.uploads)
    upload.data.copy(image, upload.address - planner.base);
  return {program, image, packetBase: planner.base, packetBytes: image.length,
    operations: planner.operations.length, steps: steps.length,
    state: STATE,
    slots: {loaderHandle, exportedHandles, pmShellHandle, workerIdOutputs,
      pointerReadback, notifierReadback}, packets: {copyRoot: copyRoot.packet,
      exports: exportPackets, sm: sm.packet, pmIdentity: pmIdentity.packet},
    snapshots: {ownEntry, targetEntry, ownDomain, ownObject, targetDomain,
      targetObject, ownRestored, targetRestored, ownAfter, targetAfter,
      nodeBytes, notifierBackend}, ownEntryAddress, firstNode};
}

module.exports = {buildBootstrapPlan};
