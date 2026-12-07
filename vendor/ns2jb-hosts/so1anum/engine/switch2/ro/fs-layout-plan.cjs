// Discover the two qualified 23.0.1 FS data layouts, validate the Loader
// domain chain, and capture the SDK service-manager/API-worker metadata in one
// resident program.  The host receives semantic outputs only after the graph
// has selected and checked a complete layout.
const {RetainedWorkerPlan} = require('../retained/worker-plan.cjs');
const {MIN_FS_ADDRESS, FS_ADDRESS_LIMIT} = require('../memory/address-range.cjs');

const check = (ok, message) => {if (!ok) throw Error(message);};

const u64 = value => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)));

  return bytes;
};

const align = (value, boundary = 8) => Math.ceil(value / boundary) * boundary;

const LAYOUTS = [0x2000, 0].map(shift => ({
  shift,
  rootVptrDelta: 0xf38be0 + shift,
  managerDelta: 0x110f18 + shift,
  tableDelta: 0xda458 + shift,
  domainDelta: 0xdb008 + shift,
  targetEntryOffset: 0x180,
}));

function buildFsLayoutPlan(options) {
  const {sdk, fsSdk, code, stateBase, packetBase, packetLimit,
    candidateHandle, retained} = options;

  const planner = new RetainedWorkerPlan({base: packetBase, limit: packetLimit,
    sdk, handle: candidateHandle, dataOffset: retained.dataOffset,
    pointerOffset: retained.dataEntryOffset + 0x20,
    copyOffset: code.memcpy.offset});
  const STATE = {status: 0};
  const state = Buffer.alloc(8);
  const call = (name, args = [0, 0, 0, 0]) =>
    ({function: sdk + code[name].offset, args, name});
  const copy = (destination, source, bytes, name) =>
    call('memcpy', [destination, source, bytes, 0], name);

  const slot = (bytes, alignment, label) => planner.output(bytes, alignment, label);
  const variable = (value, label) => planner.upload(u64(value), 8, label);
  const storeStatus = value => call('store32', [stateBase + STATE.status, value, 0, 0]);
  const always = label => call('equal64', [1, 1, 0, 0], label);

  const slots = {
    shift: slot(8, 8, 'layout-shift'),
    rootVptr: slot(8, 8, 'layout-root-vptr'),
    rootDomainVptr0: slot(8, 8, 'layout-root-domain-vptr-0'),
    rootDomainVptr1: slot(8, 8, 'layout-root-domain-vptr-1'),
    targetMetadataVptr: slot(8, 8, 'layout-target-metadata-vptr'),
    targetObjectVptr: slot(8, 8, 'layout-target-object-vptr'),
    notifierVptr: slot(8, 8, 'layout-notifier-vptr'),
    manager: slot(8, 8, 'layout-manager'),
    table: slot(8, 8, 'layout-table'),
    targetEntry: slot(8, 8, 'layout-target-entry'),
    targetDomain: slot(8, 8, 'layout-target-domain'),
    targetObject: slot(8, 8, 'layout-target-object'),
    heapLow: slot(8, 8, 'layout-heap-low'),
    heapHigh: slot(8, 8, 'layout-heap-high'),
    dataLow: slot(8, 8, 'layout-data-low'),
    dataHigh: slot(8, 8, 'layout-data-high'),
    threadSentinel: slot(8, 8, 'layout-thread-sentinel'),
    threadFirst: slot(8, 8, 'layout-thread-first'),
    threadCount: slot(8, 8, 'layout-thread-count'),
    smAddress: slot(8, 8, 'layout-sm-address'),
    smHandle: slot(8, 8, 'layout-sm-handle'),
    threadCursor: slot(8, 8, 'layout-thread-cursor'),
    threadDown: slot(8, 8, 'layout-thread-down'),
    threadUp: slot(8, 8, 'layout-thread-up'),
    threadRemaining: slot(8, 8, 'layout-thread-remaining'),
    threadCandidate: slot(8, 8, 'layout-thread-candidate'),
    threadEntry: slot(8, 8, 'layout-thread-entry'),
    groupStart: slot(8, 8, 'layout-group-start'),
    groupDirection: slot(8, 8, 'layout-group-direction'),
  };

  const bounds = {
    canonicalLow: variable(MIN_FS_ADDRESS - 1, 'layout-canonical-low'),
    canonicalHigh: variable(FS_ADDRESS_LIMIT, 'layout-canonical-high'),
    sdkDataLow: variable(fsSdk - 0x200000, 'layout-sdk-data-low'),
    sdkHigh: variable(fsSdk, 'layout-sdk-high'),
    threadCountHigh: variable(129, 'layout-thread-count-high'),
    smHandleLow: variable(0x7fff, 'layout-sm-handle-low'),
    smHandleHigh: variable(0x2000000, 'layout-sm-handle-high'),
  };

  const domainWindowAddress = fsSdk - 0xde000;
  const domainWindow = slot(0x4000, 8, 'layout-domain-window');
  const managerBytes = slot(0x20, 8, 'layout-manager-bytes');
  const tableBytes = slot(0x4000, 8, 'layout-table-bytes');
  const targetObjectBytes = slot(0x40, 8, 'layout-target-object-bytes');
  const targetDomainBytes = slot(0x20, 8, 'layout-target-domain-bytes');
  const threadProbe = slot(0x20, 8, 'layout-thread-probe');
  const smProbe = slot(0x14, 8, 'layout-sm-probe');
  const nodeBytes = slot(0x1c0, 8, 'layout-thread-node');
  const groupBytes = slot(7 * 0x1c0, 8, 'layout-thread-group');
  const backlinkExpected = variable(fsSdk + 0x668,
    'layout-thread-expected-backlink');

  const initial = [], common = [];
  const step = (list, name, test, pass = 'nonzero', failure = 'failure',
    prefix = [], normalized = pass === 'nonzero') =>
    list.push({name, test, pass, failure, prefix, normalized});
  const expectZero = (list, name, test, failure = 'failure', prefix = []) =>
    step(list, name, test, 'zero', failure, prefix, false);
  const expectNonzero = (list, name, test, failure = 'failure', prefix = []) =>
    step(list, name, test, 'nonzero', failure, prefix, true);
  const transport = (list, operation, failure = 'failure') => {
    expectZero(list, operation.label + ':transport', operation.call,
      failure, operation.prepare);
    expectNonzero(list, operation.label + ':result',
      call('memoryZero32', [operation.packet + 0x18, 0, 0, 0]), failure);
  };

  const fixedRead = (list, address, bytes, destination, label) => {
    transport(list, planner.setPointer(address, label + ':select'));
    transport(list, planner.readData(bytes, destination, label + ':read'));
  };

  const pointerRead = (list, pointer, bytes, destination, label) => {
    transport(list, planner.setPointerFrom(pointer, label + ':select'));
    transport(list, planner.readData(bytes, destination, label + ':read'));
  };

  const equalValue = (list, name, address, value, failure = 'failure') =>
    expectNonzero(list, name,
      call('memoryEqualValue64', [address, value, 0, 0]), failure);
  const equalMemory = (list, name, left, right, failure = 'failure') =>
    expectNonzero(list, name,
      call('memoryEqual64', [left, right, 0, 0]), failure);
  const equal32 = (list, name, address, value, failure = 'failure') =>
    expectNonzero(list, name,
      call('equal64', [{u32: address}, value, 0, 0]), failure);
  const bounded = (list, name, address, low, high, failure = 'failure') => {
    expectNonzero(list, name + ':low',
      call('memoryLessThan64', [low, address, 0, 0]), failure);
    expectNonzero(list, name + ':high',
      call('memoryLessThan64', [address, high, 0, 0]), failure);
  };

  fixedRead(initial, domainWindowAddress, 0x4000, domainWindow,
    'layout-domain-window');

  pointerRead(common, slots.manager, 0x20, managerBytes, 'layout-manager');
  equal32(common, 'layout-manager:count', managerBytes + 0x10, 0x4000);
  equalMemory(common, 'layout-manager:table', managerBytes + 0x18, slots.table);
  pointerRead(common, slots.table, 0x4000, tableBytes, 'layout-table');
  const targetEntryBytes = tableBytes + 0x180;

  equalMemory(common, 'layout-target:domain', targetEntryBytes + 0x18,
    slots.targetDomain);
  equalMemory(common, 'layout-target:metadata', targetEntryBytes + 0x28,
    slots.targetMetadataVptr);
  expectNonzero(common, 'layout-target:capture-object',
    call('memoryNonzero64', [slots.targetObject, 0, 0, 0]), 'failure',
    [copy(slots.targetObject, targetEntryBytes + 0x20, 8,
      'layout-target:capture-object')]);
  bounded(common, 'layout-target:object-pointer', slots.targetObject,
    slots.heapLow, slots.heapHigh);
  pointerRead(common, slots.targetObject, 0x40, targetObjectBytes,
    'layout-target-object');
  equalMemory(common, 'layout-target-object:vtable', targetObjectBytes,
    slots.targetObjectVptr);
  equalValue(common, 'layout-target-object:pid', targetObjectBytes + 0x30, 1);
  // Reference count is accepted as either one or two, exactly as in the host
  // implementation.  This marker is expanded into two branch blocks below.
  common.push({kind: 'one-or-two', name: 'layout-target-object:references',
    address: targetObjectBytes + 0x38, failure: 'failure'});

  pointerRead(common, slots.threadSentinel, 0x20, threadProbe,
    'layout-thread-probe');
  expectNonzero(common, 'layout-thread:first',
    call('memoryNonzero64', [slots.threadFirst, 0, 0, 0]), 'failure',
    [copy(slots.threadFirst, threadProbe, 8, 'layout-thread:capture-first')]);
  bounded(common, 'layout-thread:first-pointer', slots.threadFirst,
    bounds.canonicalLow, bounds.canonicalHigh);
  equalMemory(common, 'layout-thread:backlink', threadProbe + 8,
    backlinkExpected);
  expectNonzero(common, 'layout-thread:count-nonzero',
    call('memoryNonzero32', [threadProbe + 0x18, 0, 0, 0]));
  expectNonzero(common, 'layout-thread:capture-count',
    call('memoryNonzero64', [slots.threadCount, 0, 0, 0]), 'failure',
    [call('store64', [slots.threadCount, 0, 0, 0], 'layout-thread:clear-count'),
      copy(slots.threadCount, threadProbe + 0x18, 4, 'layout-thread:capture-count')]);
  expectNonzero(common, 'layout-thread:count-bounded',
    call('memoryLessThan64', [slots.threadCount,
      bounds.threadCountHigh, 0, 0]));

  // smProbe starts eight bytes before the self pointer/handle field.
  const smProbeStart = slot(8, 8, 'layout-sm-probe-start');

  pointerRead(common, smProbeStart, 0x14, smProbe, 'layout-sm-probe');
  equalMemory(common, 'layout-sm:self', smProbe, slots.smAddress);
  expectNonzero(common, 'layout-sm:handle-nonzero',
    call('memoryNonzero32', [smProbe + 8, 0, 0, 0]));
  expectNonzero(common, 'layout-sm:capture-handle',
    call('memoryNonzero64', [slots.smHandle, 0, 0, 0]), 'failure',
    [call('store64', [slots.smHandle, 0, 0, 0], 'layout-sm:clear-handle'),
      copy(slots.smHandle, smProbe + 8, 4, 'layout-sm:capture-handle')]);
  expectNonzero(common, 'layout-sm:handle-low',
    call('memoryLessThan64', [bounds.smHandleLow, slots.smHandle, 0, 0]));
  expectNonzero(common, 'layout-sm:handle-high',
    call('memoryLessThan64', [slots.smHandle, bounds.smHandleHigh, 0, 0]));
  expectNonzero(common, 'layout-sm:uninitialized',
    call('memoryZero32', [smProbe + 12, 0, 0, 0]));
  equal32(common, 'layout-sm:guard', smProbe + 16, 0x101);

  const blocks = {};
  const emitLinear = (prefix, items, next) => {
    const labels = items.map((_, index) =>
      prefix + '-' + String(index).padStart(3, '0'));

    items.forEach((item, index) => {
      const target = labels[index + 1] || next;

      if (item.kind === 'one-or-two') {
        const alternate = labels[index] + '-two';

        blocks[labels[index]] = {test: call('equal64',
          [{u32: item.address}, 1, 0, 0]), normalized: true,
        zero: alternate, nonzero: target};
        blocks[alternate] = {test: call('equal64',
          [{u32: item.address}, 2, 0, 0]), normalized: true,
        zero: item.failure, nonzero: target};

        return;
      }

      blocks[labels[index]] = {prefix: item.prefix || [], test: item.test,
        normalized: item.normalized === true,
        zero: item.pass === 'zero' ? target : item.failure,
        nonzero: item.pass === 'nonzero' ? target : item.failure};
    });

    return labels[0] || next;
  };

  const commonEntry = emitLinear('layout-common', common, 'thread-init');
  const candidateEntry = 'layout-candidate-0-vtable0';
  const initialEntry = emitLinear('layout-initial', initial, candidateEntry);

  for (const [index, candidate] of LAYOUTS.entries()) {
    const next = LAYOUTS[index + 1] ?
      `layout-candidate-${index + 1}-vtable0` : 'failure';
    const label = suffix => `layout-candidate-${index}-${suffix}`;
    const rootVptr = fsSdk - candidate.rootVptrDelta;
    const manager = fsSdk - candidate.managerDelta;
    const table = fsSdk - candidate.tableDelta;
    const domain = fsSdk - candidate.domainDelta;
    const domainAt = domainWindow + domain - domainWindowAddress;
    const targetEntry = table + candidate.targetEntryOffset;
    const heapLow = fsSdk - (0x711000 + candidate.shift);
    const heapHigh = heapLow + 0x600000;
    const dataLow = fsSdk - (0x200000 + candidate.shift);
    const dataHigh = fsSdk;
    const threadSentinel = fsSdk + 0x830 + candidate.shift;
    const smAddress = fsSdk + 0x12a0 + candidate.shift;

    blocks[label('vtable0')] = {test: call('memoryEqualValue64',
      [domainAt, rootVptr + 0x28e0, 0, 0]), normalized: true,
    zero: next, nonzero: label('vtable1')};
    blocks[label('vtable1')] = {test: call('memoryEqualValue64',
      [domainAt + 8, rootVptr + 0x2938, 0, 0]), normalized: true,
    zero: next, nonzero: label('manager')};
    blocks[label('manager')] = {test: call('memoryEqualValue64',
      [domainAt + 0x18, manager, 0, 0]), normalized: true,
    zero: next, nonzero: label('select')};

    blocks[label('select')] = {prefix: [
      call('store64', [slots.shift, candidate.shift, 0, 0]),
      call('store64', [slots.rootVptr, rootVptr, 0, 0]),
      call('store64', [slots.rootDomainVptr0, rootVptr + 0x28e0, 0, 0]),
      call('store64', [slots.rootDomainVptr1, rootVptr + 0x2938, 0, 0]),
      call('store64', [slots.targetMetadataVptr, rootVptr + 0x5880, 0, 0]),
      call('store64', [slots.targetObjectVptr, rootVptr + 0x1ea0, 0, 0]),
      call('store64', [slots.notifierVptr, rootVptr - 0x16c0, 0, 0]),
      call('store64', [slots.manager, manager, 0, 0]),
      call('store64', [slots.table, table, 0, 0]),
      call('store64', [slots.targetEntry, targetEntry, 0, 0]),
      call('store64', [slots.targetDomain, domain, 0, 0]),
      call('store64', [slots.heapLow, heapLow, 0, 0]),
      call('store64', [slots.heapHigh, heapHigh, 0, 0]),
      call('store64', [slots.dataLow, dataLow, 0, 0]),
      call('store64', [slots.dataHigh, dataHigh, 0, 0]),
      copy(targetDomainBytes, domainAt, 0x20,
        'layout-target:capture-domain'),
      call('store64', [slots.threadSentinel, threadSentinel, 0, 0]),
      call('store64', [slots.smAddress, smAddress, 0, 0]),
      call('store64', [smProbeStart, smAddress - 8, 0, 0]),
      call('store64', [backlinkExpected,
        fsSdk + 0x668 + candidate.shift, 0, 0]),
    ], test: always('layout-selected'), normalized: true,
    zero: 'failure', nonzero: commonEntry};
  }

  const nodeSelect = planner.setPointerFrom(slots.threadCursor,
    'layout-thread-node:select', {reusable: true});
  const nodeRead = planner.readData(0x1c0, nodeBytes,
    'layout-thread-node:read', {reusable: true});
  const groupSelect = planner.setPointerFrom(slots.groupStart,
    'layout-thread-group:select');
  const groupRead = planner.readData(7 * 0x1c0, groupBytes,
    'layout-thread-group:read');

  const transportBlocks = (prefix, operation, next) => {
    blocks[prefix + '-transport'] = {prefix: operation.prepare,
      test: operation.call, zero: prefix + '-result', nonzero: 'failure'};
    blocks[prefix + '-result'] = {test: call('memoryZero32',
      [operation.packet + 0x18, 0, 0, 0]), normalized: true,
    zero: 'failure', nonzero: next};

    return prefix + '-transport';
  };

  const nodeReadEntry = transportBlocks('thread-node-read', nodeRead,
    'thread-node-state');
  const nodeEntry = transportBlocks('thread-node-select', nodeSelect,
    nodeReadEntry);
  const groupReadEntry = transportBlocks('thread-group-read', groupRead,
    'thread-group-direction');
  const groupEntry = transportBlocks('thread-group-select', groupSelect,
    groupReadEntry);

  const setThreadCursor = source => [
    copy(slots.threadCursor, source, 8, 'layout-thread:set-cursor'),
    copy(slots.threadDown, source, 8, 'layout-thread:set-down'),
    call('addMemory64', [slots.threadDown, -0x1c0, 0, 0]),
    copy(slots.threadUp, source, 8, 'layout-thread:set-up'),
    call('addMemory64', [slots.threadUp, 0x1c0, 0, 0]),
  ];

  blocks['thread-init'] = {prefix: [
    ...setThreadCursor(slots.threadFirst),
    call('store64', [slots.threadRemaining, 128, 0, 0]),
  ], test: call('memoryEqual64', [slots.threadCursor,
    slots.threadSentinel, 0, 0]), normalized: true,
  zero: nodeEntry, nonzero: 'failure'};

  blocks['thread-node-state'] = {prefix: [
    call('load32', [nodeBytes + 0x40, 0, 0, 0]),
    call('and32', [{result: 0, bits: 32}, 0xff, 0, 0]),
  ], test: call('equal64', [{result: 1, bits: 32}, 3, 0, 0]),
  normalized: true, zero: 'thread-advance', nonzero: 'thread-node-size'};
  blocks['thread-node-size'] = {test: call('memoryEqualValue64',
    [nodeBytes + 0x58, 0xc000, 0, 0]), normalized: true,
  zero: 'thread-advance', nonzero: 'thread-node-argument'};
  blocks['thread-node-argument'] = {test: call('memoryZero64',
    [nodeBytes + 0x60, 0, 0, 0]), normalized: true,
  zero: 'thread-advance', nonzero: 'thread-node-entry'};
  blocks['thread-node-entry'] = {test: call('memoryNonzero64',
    [nodeBytes + 0x68, 0, 0, 0]), normalized: true,
  zero: 'thread-advance', nonzero: 'thread-node-handle'};
  blocks['thread-node-handle'] = {test: call('memoryNonzero32',
    [nodeBytes + 0x1b0, 0, 0, 0]), normalized: true,
  zero: 'thread-advance', nonzero: 'thread-node-id'};
  blocks['thread-node-id'] = {test: call('memoryNonzero64',
    [nodeBytes + 0x1b8, 0, 0, 0]), normalized: true,
  zero: 'thread-advance', nonzero: 'thread-node-down'};
  blocks['thread-node-down'] = {test: call('memoryEqual64',
    [nodeBytes, slots.threadDown, 0, 0]), normalized: true,
  zero: 'thread-node-up', nonzero: 'thread-choose-down'};
  blocks['thread-node-up'] = {test: call('memoryEqual64',
    [nodeBytes, slots.threadUp, 0, 0]), normalized: true,
  zero: 'thread-advance', nonzero: 'thread-choose-up'};

  blocks['thread-choose-down'] = {prefix: [
    copy(slots.threadCandidate, slots.threadCursor, 8,
      'layout-thread:candidate-down'),
    copy(slots.threadEntry, nodeBytes + 0x68, 8,
      'layout-thread:entry-down'),
    copy(slots.groupStart, slots.threadCursor, 8,
      'layout-thread:group-start-down'),
    call('addMemory64', [slots.groupStart, -6 * 0x1c0, 0, 0]),
    call('store64', [slots.groupDirection, -1, 0, 0]),
  ], test: always('layout-thread:choose-down'), normalized: true,
  zero: 'failure', nonzero: groupEntry};

  blocks['thread-choose-up'] = {prefix: [
    copy(slots.threadCandidate, slots.threadCursor, 8,
      'layout-thread:candidate-up'),
    copy(slots.threadEntry, nodeBytes + 0x68, 8,
      'layout-thread:entry-up'),
    copy(slots.groupStart, slots.threadCursor, 8,
      'layout-thread:group-start-up'),
    call('store64', [slots.groupDirection, 1, 0, 0]),
  ], test: always('layout-thread:choose-up'), normalized: true,
  zero: 'failure', nonzero: groupEntry};

  blocks['thread-advance'] = {prefix: [
    ...setThreadCursor(nodeBytes),
    call('decrementMemory64', [slots.threadRemaining, 0, 0, 0]),
  ], test: call('memoryNonzero64', [slots.threadRemaining, 0, 0, 0]),
  normalized: true, zero: 'failure', nonzero: 'thread-advance-sentinel'};
  blocks['thread-advance-sentinel'] = {test: call('memoryEqual64',
    [slots.threadCursor, slots.threadSentinel, 0, 0]), normalized: true,
  zero: nodeEntry, nonzero: 'failure'};

  const groupChecks = direction => {
    const items = [];

    for (let logical = 0; logical < 7; logical++) {
      const physical = direction < 0 ? 6 - logical : logical;
      const at = groupBytes + physical * 0x1c0;
      const statePrefix = [
        call('load32', [at + 0x40, 0, 0, 0]),
        call('and32', [{result: 0, bits: 32}, 0xff, 0, 0]),
      ];

      expectNonzero(items, `layout-group-${direction}-${logical}:state`,
        call('equal64', [{result: 1, bits: 32}, 3, 0, 0]),
        'failure', statePrefix);
      equalValue(items, `layout-group-${direction}-${logical}:size`,
        at + 0x58, 0xc000);
      equalValue(items, `layout-group-${direction}-${logical}:argument`,
        at + 0x60, 0);
      equalMemory(items, `layout-group-${direction}-${logical}:entry`,
        at + 0x68, slots.threadEntry);
      expectNonzero(items, `layout-group-${direction}-${logical}:handle`,
        call('memoryNonzero32', [at + 0x1b0, 0, 0, 0]));
      expectNonzero(items, `layout-group-${direction}-${logical}:id`,
        call('memoryNonzero64', [at + 0x1b8, 0, 0, 0]));
      if (logical < 6) {
        const nextPhysical = direction < 0 ? physical - 1 : physical + 1;

        expectNonzero(items, `layout-group-${direction}-${logical}:next`,
          call('memoryEqual64', [at, 0, 0, 0]));
        items.at(-1).groupNext = nextPhysical * 0x1c0;
      }
    }

    return items;
  };

  const downChecks = groupChecks(-1), upChecks = groupChecks(1);
  // Link expectations are dynamic FS addresses: groupStart + byte offset.
  // Materialize one scratch word before each comparison.
  const linkScratch = slot(8, 8, 'layout-group-link-scratch');

  for (const items of [downChecks, upChecks]) for (const item of items) {
    if (item.groupNext === undefined) continue;
    item.prefix = [copy(linkScratch, slots.groupStart, 8,
      item.name + ':link-base'),
    call('addMemory64', [linkScratch, item.groupNext, 0, 0])];
    item.test.args[1] = linkScratch;
    delete item.groupNext;
  }

  const downEntry = emitLinear('layout-group-down', downChecks, 'success');
  const upEntry = emitLinear('layout-group-up', upChecks, 'success');
  const uniqueness = [];

  for (let left = 0; left < 7; left++) for (let right = left + 1; right < 7; right++) {
    const leftAt = groupBytes + left * 0x1c0;
    const rightAt = groupBytes + right * 0x1c0;

    step(uniqueness, `layout-group-handle-unique-${left}-${right}`,
      call('equal64', [{u32: leftAt + 0x1b0},
        {u32: rightAt + 0x1b0}, 0, 0]), 'zero');
    step(uniqueness, `layout-group-id-unique-${left}-${right}`,
      call('memoryEqual64', [leftAt + 0x1b8,
        rightAt + 0x1b8, 0, 0]), 'zero');
  }

  const directionEntry = 'thread-group-direction';
  const uniquenessEntry = emitLinear('layout-group-unique', uniqueness,
    directionEntry);

  blocks[directionEntry] = {test: call('memoryEqualValue64',
    [slots.groupDirection, 1, 0, 0]), normalized: true,
  zero: downEntry, nonzero: upEntry};
  blocks['thread-group-read-result'].nonzero = uniquenessEntry;

  blocks.success = {calls: [storeStatus(1), call('identity64', [1, 0, 0, 0])]};

  const failureRestore = planner.setPointer(retained.pointer,
    'layout-failure:restore-retained-pointer');

  blocks.failure = {prefix: failureRestore.prepare,
    test: failureRestore.call, zero: 'failure-result', nonzero: 'failure-unsafe'};
  blocks['failure-result'] = {test: call('memoryZero32',
    [failureRestore.packet + 0x18, 0, 0, 0]), normalized: true,
  zero: 'failure-unsafe', nonzero: 'failure-clean'};
  blocks['failure-clean'] = {calls: [storeStatus(2),
    call('identity64', [0, 0, 0, 0])]};
  blocks['failure-unsafe'] = {calls: [storeStatus(3),
    call('identity64', [0, 0, 0, 0])]};

  const program = {state, entry: initialEntry,
    prefix: [storeStatus(0)], blocks};
  const image = Buffer.alloc(align(planner.cursor - planner.base));

  for (const upload of planner.uploads)
    upload.data.copy(image, upload.address - planner.base);

  return {program, image, packetBase: planner.base,
    packetBytes: image.length, operations: planner.operations.length,
    operationList: planner.operations,
    state: STATE, slots, buffers: {domainWindow, managerBytes, tableBytes,
      targetObjectBytes, targetDomainBytes, threadProbe, smProbe,
      nodeBytes, groupBytes},
    groupBytes: 7 * 0x1c0, layouts: LAYOUTS};
}

module.exports = {buildFsLayoutPlan};
