// Locate and qualify the dedicated FS root and notifier, promote the root's
// process identities, and export the notifier event in one synchronous graph.
const {packet} = require('../../shared/ipc.cjs');
const domain = require('../../shared/domain.cjs');
const functions = require('../../shared/sdk-functions.json');
const {RetainedWorkerPlan} = require('../retained/worker-plan.cjs');
const {MIN_FS_ADDRESS, FS_ADDRESS_LIMIT} = require('../memory/address-range.cjs');

const check = (ok, message) => {if (!ok) throw Error(message);};

const u64 = value => {
  const bytes = Buffer.alloc(8);

  bytes.writeBigUInt64LE(BigInt(value));

  return bytes;
};

function buildFsSetupPlan(options) {
  const {sdk, code, stateBase, packetBase, packetLimit, candidateHandle,
    retained, layout, rootHandle} = options;

  const table = layout.table;
  const manager = layout.manager;
  const rootVptr = layout.rootVptr;
  const rootDomainVptr0 = layout.rootDomainVptr0 ??
    (Number.isSafeInteger(rootVptr) ? rootVptr + 0x28e0 : null);
  const rootDomainVptr1 = layout.rootDomainVptr1 ??
    (Number.isSafeInteger(rootVptr) ? rootVptr + 0x2938 : null);
  const notifierVptr = layout.notifierVptr ??
    (Number.isSafeInteger(rootVptr) ? rootVptr - 0x16c0 : null);

  const ranges = layout.ranges;

  const planner = new RetainedWorkerPlan({base: packetBase, limit: packetLimit,
    sdk, handle: candidateHandle, dataOffset: retained.dataOffset,
    pointerOffset: retained.dataEntryOffset + 0x20});
  const STATE = {status: 0};
  const state = Buffer.alloc(8);
  const call = (name, args = [0, 0, 0, 0]) =>
    ({function: sdk + code[name].offset, args, name});
  const sdkCall = (offset, args, name) => ({function: sdk + offset, args, name});
  const copy = (destination, source, bytes, name) =>
    sdkCall(0x586fb0, [destination, source, bytes, 0], name);
  const storeStatus = value => call('store32', [stateBase + STATE.status, value, 0, 0]);

  const slot = (bytes, alignment, label) => planner.output(bytes, alignment, label);
  const rootLocator = slot(4, 4, 'root-locator-handle');
  const rootChallenge = slot(4, 4, 'root-challenge-handle');
  const notifierHandle = slot(4, 4, 'notifier-handle');
  const notifierLocator = slot(4, 4, 'notifier-locator-handle');
  const notifierChallenge = slot(4, 4, 'notifier-challenge-handle');
  const eventHandle = slot(4, 4, 'notifier-event-handle');
  const rootId = slot(8, 8, 'root-domain-id');
  const notifierId = slot(8, 8, 'notifier-domain-id');
  const rootEntryAddress = slot(8, 8, 'root-entry-address');
  const notifierEntryAddress = slot(8, 8, 'notifier-entry-address');
  const rootOwner = slot(8, 8, 'root-domain-address');
  const rootObject = slot(8, 8, 'root-object-address');
  const notifierOwner = slot(8, 8, 'notifier-domain-address');
  const notifierObject = slot(8, 8, 'notifier-object-address');
  const ncaObject = slot(8, 8, 'nca-object-address');
  const saveObject = slot(8, 8, 'save-object-address');
  const rootPidAddress = slot(8, 8, 'root-pid-address');
  const ncaPidAddress = slot(8, 8, 'nca-pid-address');
  const savePidAddress = slot(8, 8, 'save-pid-address');
  const relationScratch = slot(8, 8, 'relation-scratch');
  const pointerReadback = slot(8, 8, 'retained-pointer-readback');
  const countLimit = planner.upload(u64(layout.count + 1), 8, 'domain-count-limit');
  const canonicalLow = planner.upload(u64(MIN_FS_ADDRESS - 1), 8, 'canonical-low');
  const canonicalHigh = planner.upload(u64(FS_ADDRESS_LIMIT), 8, 'canonical-high');
  const pidLow = planner.upload(u64(1), 8, 'pid-low');
  const pidHigh = planner.upload(u64(0x1000000), 8, 'pid-high');
  const one = planner.upload(u64(1), 8, 'promoted-pid');

  const snapshots = {};
  const steps = [];
  const step = (name, test, pass, failure, prefix = [], normalized = false) =>
    steps.push({name, test, pass, failure, prefix, normalized});
  const expectZero = (name, test, failure, prefix = []) =>
    step(name, test, 'zero', failure, prefix);
  const expectNonzero = (name, test, failure, prefix = []) =>
    step(name, test, 'nonzero', failure, prefix, true);
  const transport = (operation, failure) => {
    expectZero(operation.label + ':transport', operation.call, failure, operation.prepare);
    expectNonzero(operation.label + ':result',
      call('memoryZero32', [operation.packet + 0x18, 0, 0, 0]), failure);
  };

  const operations = (items, failure) => items.forEach(item => transport(item, failure));
  const captureNonzero32 = (name, destination, source, failure) =>
    expectNonzero(name, call('memoryNonzero32', [destination, 0, 0, 0]), failure,
      [copy(destination, source, 4, name + ':copy')]);
  const captureNonzero64 = (name, destination, source, failure) =>
    expectNonzero(name, call('memoryNonzero64', [destination, 0, 0, 0]), failure,
      [copy(destination, source, 8, name + ':copy')]);
  const equalValue = (name, address, value, failure) =>
    expectNonzero(name, call('memoryEqualValue64', [address, value, 0, 0]), failure);
  const equalMemory = (name, left, right, failure) =>
    expectNonzero(name, call('memoryEqual64', [left, right, 0, 0]), failure);
  const equal32 = (name, address, value, failure) =>
    expectNonzero(name, call('equal64', [{u32: address}, value, 0, 0]), failure);
  const boundedPointer = (name, address, failure,
    low = canonicalLow, high = canonicalHigh) => {
    expectNonzero(name + ':low', call('memoryLessThan64', [low, address, 0, 0]), failure);
    expectNonzero(name + ':high', call('memoryLessThan64', [address, high, 0, 0]), failure);
  };

  const readFrom = (name, pointer, bytes, failure) => {
    const destination = slot(bytes, 8, name);

    operations([planner.setPointerFrom(pointer, name + ':select'),
      planner.readData(bytes, destination, name + ':read')], failure);
    snapshots[name] = {address: destination, bytes};

    return destination;
  };

  const computeEntry = (name, id, destination, failure) => {
    const prefix = [
      call('load32', [id, 0, 0, 0]),
      call('scaleBool8', [0, {result: 0, bits: 32}, 0, 0]),
      call('store64', [destination, {result: 1, bits: 64}, 0, 0]),
      call('addMemory64', [destination, {result: 1, bits: 64}, 0, 0]),
      call('load64', [destination, 0, 0, 0]),
      call('addMemory64', [destination, {result: 4, bits: 64}, 0, 0]),
      call('addMemory64', [destination, {result: 4, bits: 64}, 0, 0]),
      call('addMemory64', [destination,
        Number.isSafeInteger(table) ? table - 0x30 : table, 0, 0]),
      ...(Number.isSafeInteger(table) ? [] :
        [call('addMemory64', [destination, -0x30, 0, 0])]),
    ];

    expectNonzero(name + ':address', call('memoryNonzero64', [destination, 0, 0, 0]),
      failure, prefix);
  };

  const addAddress = (name, destination, source, add, failure) =>
    expectNonzero(name, call('memoryNonzero64', [destination, 0, 0, 0]), failure,
      [copy(destination, source, 8, name + ':copy'),
        call('addMemory64', [destination, add, 0, 0])]);

  const rootClone = planner.sendTo(rootHandle, domain.control(2), 'root-locator-clone');

  transport(rootClone, 'fail-root-locator');
  captureNonzero32('root-locator:capture', rootLocator, rootClone.packet + 12,
    'fail-root-locator');
  const rootConvert = planner.sendTo({u32: rootLocator}, domain.control(0),
    'root-locator-convert');

  transport(rootConvert, 'fail-root-locator');
  captureNonzero32('root-domain-id:capture', rootId, rootConvert.packet + 0x20,
    'fail-root-locator');
  expectNonzero('root-domain-id:bounded',
    call('memoryLessThan64', [rootId, countLimit, 0, 0]), 'fail-root-locator');
  computeEntry('root-entry', rootId, rootEntryAddress, 'fail-root-locator');
  const rootEntry = readFrom('root-entry-bytes', rootEntryAddress, 0x30,
    'fail-root-locator');

  captureNonzero64('root-domain:capture', rootOwner, rootEntry + 0x18,
    'fail-root-locator');
  captureNonzero64('root-object:capture', rootObject, rootEntry + 0x20,
    'fail-root-locator');
  boundedPointer('root-domain:pointer', rootOwner, 'fail-root-locator',
    ranges.dataLow, ranges.dataHigh);
  boundedPointer('root-object:pointer', rootObject, 'fail-root-locator',
    ranges.heapLow, ranges.heapHigh);
  const rootDomain = readFrom('root-domain-bytes', rootOwner, 0x20,
    'fail-root-locator');

  equalValue('root-domain:vtable0', rootDomain, rootDomainVptr0,
    'fail-root-locator');
  equalValue('root-domain:vtable1', rootDomain + 8, rootDomainVptr1,
    'fail-root-locator');
  equalValue('root-domain:manager', rootDomain + 0x18, manager,
    'fail-root-locator');
  const rootBefore = readFrom('root-before', rootObject, 0x40, 'fail-root-locator');

  equalValue('root-before:vtable', rootBefore, rootVptr, 'fail-root-locator');
  equal32('root-before:references', rootBefore + 0x38, 2, 'fail-root-locator');
  expectNonzero('root-before:pid-low', call('memoryLessThan64',
    [pidLow, rootBefore + 0x30, 0, 0]), 'fail-root-locator');
  expectNonzero('root-before:pid-high', call('memoryLessThan64',
    [rootBefore + 0x30, pidHigh, 0, 0]), 'fail-root-locator');

  const rootChallengeClone = planner.sendTo(rootHandle, domain.control(2),
    'root-challenge-clone');

  transport(rootChallengeClone, 'fail-root-challenge');
  captureNonzero32('root-challenge:capture', rootChallenge,
    rootChallengeClone.packet + 12, 'fail-root-challenge');
  const rootDuring = readFrom('root-challenged', rootObject, 0x40,
    'fail-root-challenge');

  for (const offset of [0, 8, 0x10, 0x18, 0x20, 0x28, 0x30])
    equalMemory('root-challenge:stable-' + offset, rootDuring + offset,
      rootBefore + offset, 'fail-root-challenge');
  equal32('root-challenge:references', rootDuring + 0x38, 3,
    'fail-root-challenge');
  expectZero('root-challenge:close', sdkCall(functions.close.offset,
    [{u32: rootChallenge}, 0, 0, 0], 'root-challenge:close'),
  'fail-root-challenge');
  const rootRestored = readFrom('root-after-challenge', rootObject, 0x40,
    'fail-root-locator');

  for (const offset of [0, 8, 0x10, 0x18, 0x20, 0x28, 0x30, 0x38])
    equalMemory('root-restored:' + offset, rootRestored + offset,
      rootBefore + offset, 'fail-root-locator');
  expectZero('root-locator:close', sdkCall(functions.close.offset,
    [{u32: rootLocator}, 0, 0, 0], 'root-locator:close'), 'fail-root-locator');
  const rootFinal = readFrom('root-final', rootObject, 0x40, 'failure');

  for (const offset of [0, 8, 0x10, 0x18, 0x20, 0x28, 0x30])
    equalMemory('root-final:stable-' + offset, rootFinal + offset,
      rootBefore + offset, 'failure');
  equal32('root-final:references', rootFinal + 0x38, 1, 'failure');

  captureNonzero64('root-nca:capture', ncaObject, rootFinal + 0x10, 'failure');
  captureNonzero64('root-save:capture', saveObject, rootFinal + 0x20, 'failure');
  boundedPointer('root-nca:pointer', ncaObject, 'failure',
    ranges.heapLow, ranges.heapHigh);
  boundedPointer('root-save:pointer', saveObject, 'failure',
    ranges.heapLow, ranges.heapHigh);
  expectNonzero('root-nca:relation', call('memoryEqual64',
    [rootFinal + 0x10, relationScratch, 0, 0]), 'failure',
  [copy(relationScratch, rootFinal + 0x18, 8, 'root-nca:control-copy'),
    call('addMemory64', [relationScratch, 0x18, 0, 0])]);
  expectNonzero('root-save:relation', call('memoryEqual64',
    [rootFinal + 0x20, relationScratch, 0, 0]), 'failure',
  [copy(relationScratch, rootFinal + 0x28, 8, 'root-save:control-copy'),
    call('addMemory64', [relationScratch, 0x18, 0, 0])]);
  const ncaBefore = readFrom('nca-before', ncaObject, 0x60, 'failure');
  const saveBefore = readFrom('save-before', saveObject, 0x60, 'failure');

  boundedPointer('nca-before:vtable', ncaBefore, 'failure');
  boundedPointer('save-before:vtable', saveBefore, 'failure');

  const acceptedPid = (name, address, alternate, failure) =>
    steps.push({name, kind: 'accepted-pid', address, alternate, failure});

  acceptedPid('nca-before:pid', ncaBefore + 0x20, rootFinal + 0x30, 'failure');
  acceptedPid('save-before:pid', saveBefore + 0x28, rootFinal + 0x30, 'failure');

  const appendNotifierSetup = () => {
  const openNotifier = planner.sendTo(rootHandle, packet(510),
    'notifier-open');

  transport(openNotifier, 'fail-promote-save');
  captureNonzero32('notifier:capture', notifierHandle,
    openNotifier.packet + 12, 'fail-notifier');
  const notifierClone = planner.sendTo({u32: notifierHandle}, domain.control(2),
    'notifier-locator-clone');

  transport(notifierClone, 'fail-notifier-locator');
  captureNonzero32('notifier-locator:capture', notifierLocator,
    notifierClone.packet + 12, 'fail-notifier-locator');
  const notifierConvert = planner.sendTo({u32: notifierLocator}, domain.control(0),
    'notifier-locator-convert');

  transport(notifierConvert, 'fail-notifier-locator');
  captureNonzero32('notifier-domain-id:capture', notifierId,
    notifierConvert.packet + 0x20, 'fail-notifier-locator');
  expectNonzero('notifier-domain-id:bounded',
    call('memoryLessThan64', [notifierId, countLimit, 0, 0]),
  'fail-notifier-locator');
  computeEntry('notifier-entry', notifierId, notifierEntryAddress,
    'fail-notifier-locator');
  const notifierEntry = readFrom('notifier-entry-bytes', notifierEntryAddress,
    0x30, 'fail-notifier-locator');

  captureNonzero64('notifier-domain:capture', notifierOwner,
    notifierEntry + 0x18, 'fail-notifier-locator');
  captureNonzero64('notifier-object:capture', notifierObject,
    notifierEntry + 0x20, 'fail-notifier-locator');
  boundedPointer('notifier-domain:pointer', notifierOwner,
    'fail-notifier-locator', ranges.dataLow, ranges.dataHigh);
  boundedPointer('notifier-object:pointer', notifierObject,
    'fail-notifier-locator', ranges.heapLow, ranges.heapHigh);
  const notifierDomain = readFrom('notifier-domain-bytes', notifierOwner,
    0x20, 'fail-notifier-locator');

  equalValue('notifier-domain:vtable0', notifierDomain,
    rootDomainVptr0, 'fail-notifier-locator');
  equalValue('notifier-domain:vtable1', notifierDomain + 8,
    rootDomainVptr1, 'fail-notifier-locator');
  equalValue('notifier-domain:manager', notifierDomain + 0x18,
    manager, 'fail-notifier-locator');
  const notifierBefore = readFrom('notifier-before', notifierObject, 0x18,
    'fail-notifier-locator');

  equalValue('notifier-before:vtable', notifierBefore,
    notifierVptr, 'fail-notifier-locator');
  equal32('notifier-before:references', notifierBefore + 0x10, 2,
    'fail-notifier-locator');
  captureNonzero64('notifier-backend:capture', relationScratch,
    notifierBefore + 8, 'fail-notifier-locator');
  boundedPointer('notifier-backend:pointer', relationScratch,
    'fail-notifier-locator', ranges.heapLow, ranges.heapHigh);

  const notifierChallengeClone = planner.sendTo({u32: notifierHandle}, domain.control(2),
    'notifier-challenge-clone');

  transport(notifierChallengeClone, 'fail-notifier-challenge');
  captureNonzero32('notifier-challenge:capture', notifierChallenge,
    notifierChallengeClone.packet + 12, 'fail-notifier-challenge');
  const notifierDuring = readFrom('notifier-challenged', notifierObject,
    0x18, 'fail-notifier-challenge');

  equalMemory('notifier-challenge:vtable', notifierDuring, notifierBefore,
    'fail-notifier-challenge');
  equalMemory('notifier-challenge:backend', notifierDuring + 8,
    notifierBefore + 8, 'fail-notifier-challenge');
  equal32('notifier-challenge:references', notifierDuring + 0x10, 3,
    'fail-notifier-challenge');
  expectZero('notifier-challenge:close', sdkCall(functions.close.offset,
    [{u32: notifierChallenge}, 0, 0, 0], 'notifier-challenge:close'),
  'fail-notifier-challenge');
  const notifierRestored = readFrom('notifier-after-challenge', notifierObject,
    0x18, 'fail-notifier-locator');

  for (const offset of [0, 8, 0x10]) equalMemory(
    'notifier-restored:' + offset, notifierRestored + offset,
    notifierBefore + offset, 'fail-notifier-locator');
  expectZero('notifier-locator:close', sdkCall(functions.close.offset,
    [{u32: notifierLocator}, 0, 0, 0], 'notifier-locator:close'),
  'fail-notifier-locator');
  const notifierFinal = readFrom('notifier-final', notifierObject, 0x18,
    'fail-notifier');

  equalMemory('notifier-final:vtable', notifierFinal, notifierBefore, 'fail-notifier');
  equalMemory('notifier-final:backend', notifierFinal + 8,
    notifierBefore + 8, 'fail-notifier');
  equal32('notifier-final:references', notifierFinal + 0x10, 1, 'fail-notifier');
  const backendPointer = notifierBefore + 8;
  const notifierBackend = readFrom('notifier-backend', backendPointer, 0x48,
    'fail-notifier');

  // readFrom accepts a pointer source; backendPointer is the slot containing B.
  expectNonzero('notifier-backend:list0', call('memoryEqual64',
    [notifierBackend + 0x10, relationScratch, 0, 0]), 'fail-notifier',
  [copy(relationScratch, notifierBefore + 8, 8, 'notifier-backend:list-address'),
    call('addMemory64', [relationScratch, 0x10, 0, 0])]);
  equalMemory('notifier-backend:list1', notifierBackend + 0x18,
    relationScratch, 'fail-notifier');
  };

  addAddress('root-pid-address', rootPidAddress, rootObject, 0x30, 'failure');
  addAddress('nca-pid-address', ncaPidAddress, ncaObject, 0x20, 'failure');
  addAddress('save-pid-address', savePidAddress, saveObject, 0x28, 'failure');
  const writeRoot = planner.writeFromPointer(rootPidAddress, one, 8,
    'promote-root');

  operations(writeRoot.operations, 'fail-promote-root');
  const writeNca = planner.writeFromPointer(ncaPidAddress, one, 8,
    'promote-nca');

  operations(writeNca.operations, 'fail-promote-nca');
  const writeSave = planner.writeFromPointer(savePidAddress, one, 8,
    'promote-save');

  operations(writeSave.operations, 'fail-promote-save');
  const rootPromoted = readFrom('root-promoted', rootObject, 0x40,
    'fail-promote-save');
  const ncaPromoted = readFrom('nca-promoted', ncaObject, 0x60,
    'fail-promote-save');
  const savePromoted = readFrom('save-promoted', saveObject, 0x60,
    'fail-promote-save');

  for (const offset of [0, 8, 0x10, 0x18, 0x20, 0x28, 0x38])
    equalMemory('root-promoted:stable-' + offset, rootPromoted + offset,
      rootFinal + offset, 'fail-promote-save');
  equalValue('root-promoted:pid', rootPromoted + 0x30, 1,
    'fail-promote-save');

  for (const offset of [0, 8, 0x10, 0x18, 0x28, 0x30, 0x38, 0x40, 0x48, 0x50, 0x58])
    equalMemory('nca-promoted:stable-' + offset, ncaPromoted + offset,
      ncaBefore + offset, 'fail-promote-save');
  equalValue('nca-promoted:pid', ncaPromoted + 0x20, 1,
    'fail-promote-save');

  for (const offset of [0, 8, 0x10, 0x18, 0x20, 0x30, 0x38, 0x40, 0x48, 0x50, 0x58])
    equalMemory('save-promoted:stable-' + offset, savePromoted + offset,
      saveBefore + offset, 'fail-promote-save');
  equalValue('save-promoted:pid', savePromoted + 0x28, 1,
    'fail-promote-save');

  appendNotifierSetup();
  const event = planner.sendTo({u32: notifierHandle}, packet(0), 'notifier-get-event');

  transport(event, 'fail-notifier');
  captureNonzero32('notifier-event:capture', eventHandle, event.packet + 12,
    'fail-event');
  const restorePointer = planner.setPointer(retained.pointer,
    'restore-retained-pointer');

  transport(restorePointer, 'fail-event');
  const pointerRead = planner.readControl(retained.dataEntryOffset + 0x20, 8,
    pointerReadback, 'verify-retained-pointer');

  transport(pointerRead, 'fail-event');
  equalValue('verify-retained-pointer:value', pointerReadback,
    retained.pointer, 'fail-event');

  const blocks = {};
  const labels = steps.map((_, index) => 's' + String(index).padStart(3, '0'));

  steps.forEach((item, index) => {
    const next = labels[index + 1] || 'success';

    if (item.kind === 'accepted-pid') {
      const alternate = labels[index] + '-one';

      blocks[labels[index]] = {test: call('memoryEqual64',
        [item.address, item.alternate, 0, 0]), normalized: true,
      zero: alternate, nonzero: next};
      blocks[alternate] = {test: call('memoryEqualValue64',
        [item.address, 1, 0, 0]), normalized: true,
      zero: item.failure, nonzero: next};

      return;
    }

    blocks[labels[index]] = {prefix: item.prefix, test: item.test,
      normalized: item.normalized,
      zero: item.pass === 'zero' ? next : item.failure,
      nonzero: item.pass === 'nonzero' ? next : item.failure};
  });

  const close = address => sdkCall(functions.close.offset,
    [{u32: address}, 0, 0, 0], 'cleanup-close');
  const rollback = (fields, label) => {
    const calls = [];

    for (const field of fields) {
      const write = planner.writeFromPointer(field.address, field.source, 8,
        label + ':' + field.name);

      calls.push(...write.operations.map(operation => operation.call));
    }

    calls.push(planner.setPointer(retained.pointer,
      label + ':restore-pointer').call);

    return calls;
  };

  const rootField = {name: 'root', address: rootPidAddress,
    source: rootFinal + 0x30};
  const ncaField = {name: 'nca', address: ncaPidAddress,
    source: ncaBefore + 0x20};
  const saveField = {name: 'save', address: savePidAddress,
    source: saveBefore + 0x28};
  const terminal = (name, status, calls = []) => {
    blocks[name] = {calls: [...calls, storeStatus(status),
      call('identity64', [0, 0, 0, 0])]};
  };

  terminal('failure', 2, [planner.setPointer(retained.pointer,
    'failure:restore-pointer').call]);
  terminal('fail-root-locator', 3, [close(rootLocator),
    planner.setPointer(retained.pointer, 'fail-root-locator:restore-pointer').call]);
  terminal('fail-root-challenge', 4, [close(rootChallenge), close(rootLocator),
    planner.setPointer(retained.pointer, 'fail-root-challenge:restore-pointer').call]);
  terminal('fail-notifier', 5, [close(notifierHandle),
    ...rollback([rootField, ncaField, saveField], 'rollback-notifier')]);
  terminal('fail-notifier-locator', 6, [close(notifierLocator), close(notifierHandle),
    ...rollback([rootField, ncaField, saveField], 'rollback-notifier-locator')]);
  terminal('fail-notifier-challenge', 7, [close(notifierChallenge), close(notifierLocator),
    close(notifierHandle),
    ...rollback([rootField, ncaField, saveField], 'rollback-notifier-challenge')]);
  terminal('fail-promote-root', 8, rollback([rootField], 'rollback-root'));
  terminal('fail-promote-nca', 9, rollback([rootField, ncaField], 'rollback-nca'));
  terminal('fail-promote-save', 10, rollback([rootField, ncaField, saveField], 'rollback-save'));
  terminal('fail-event', 11, [close(eventHandle), close(notifierHandle),
    ...rollback([rootField, ncaField, saveField], 'rollback-event')]);
  blocks.success = {calls: [storeStatus(1), call('identity64', [1, 0, 0, 0])]};

  const program = {state, entry: labels[0], prefix: [storeStatus(0)], blocks};
  const image = Buffer.alloc(planner.cursor - planner.base);

  for (const upload of planner.uploads)
    upload.data.copy(image, upload.address - planner.base);

  return {program, image, packetBase: planner.base,
    packetBytes: image.length, operations: planner.operations.length,
    state: STATE, slots: {rootLocator, rootChallenge, notifierHandle, notifierLocator,
      notifierChallenge, eventHandle, rootId, notifierId, rootEntryAddress,
      notifierEntryAddress, rootOwner, rootObject, notifierOwner, notifierObject,
      ncaObject, saveObject, rootPidAddress, ncaPidAddress, savePidAddress,
      pointerReadback}, snapshots, eventPacket: event.packet,
    steps: steps.length};
}

module.exports = {buildFsSetupPlan};
