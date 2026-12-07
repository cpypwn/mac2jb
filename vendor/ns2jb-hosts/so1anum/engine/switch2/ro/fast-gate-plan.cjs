// Compile the observed PM/Loader request sequence into one SmileBASIC
// ROP-VM program. All FS access goes through the retained two-bucket IPC
// channel; no FS virtual address is dereferenced by the application process.
const functions = require('../../shared/sdk-functions.json');
const {buildVMProgram, OP} = require('../../shared/vm-program.cjs');
const timing = require('../app/timing.cjs');
const {RetainedWorkerPlan} = require('../retained/worker-plan.cjs');

const check = (ok, message) => { if (!ok) throw Error(message); };

const u32 = value => {
  const b = Buffer.alloc(4);

  b.writeUInt32LE(value);

  return b;
};

const u64 = value => {
  const b = Buffer.alloc(8);

  b.writeBigUInt64LE(BigInt(value));

  return b;
};

// Ordinary successful launches deliver the complete nine-request sequence in
// roughly two seconds.  A missing request must leave enough of the host's
// 60-second controller deadline for the selected failure leaf to restore the
// gate and let PM return normally.
const REQUEST_WAIT_NS = 5_000_000_000;
const REQUEST_WINDOW_TICKS = Number(BigInt(REQUEST_WAIT_NS) *
  BigInt(timing.FREQUENCY) / 1_000_000_000n);
const FRAME_LAYOUT = Object.freeze({gateOffset: 0x20000, gateLimit: 0x2c0000,
  pmOffset: 0x8000, pmLimit: 0x18000});
// The tick deadline is authoritative. This only protects the VM from a broken
// counter source or accidental zero-work cycle.
const RECEIPT_VISIT_LIMIT = 8192;

function buildFastGatePlan(options) {
  const {sdk, code, frameBase, frameLimit, packetBase, packetLimit, area, allocationEnd, candidateHandle,
    retained, layout, row, serverHandle,
    eventRead, eventWrite, eventSignalOffset, eventClearOffset,
    startGate, startWaitOffset, waitOffset, cancelOffset, apiWorkers, waiters,
    donor, rootId, targetTitle} = options;

  const pointerOffset = retained.dataEntryOffset + 0x20;
  const planner = new RetainedWorkerPlan({base: packetBase, limit: packetLimit,
    sdk, handle: candidateHandle, dataOffset: retained.dataOffset, pointerOffset,
    copyOffset: code.memcpy.offset});
  const states = [], evidence = {requests: [], snapshots: []};
  let cleanupPhase = 'gate';
  const transportState = (name, operation, prefix = []) =>
    states.push({name, pass: 'zero', prefix, test: operation.call, cleanup: cleanupPhase});
  const operations = (name, list, prefix = []) => list.forEach((operation, index) =>
    transportState(name + ':' + (index ? 'transfer' : 'select'), operation,
      index ? [] : prefix));
  const equal = (name, left, right, bits = 64, prefix = []) => states.push({name,
    pass: 'nonzero', normalized: true, prefix, cleanup: cleanupPhase,
    test: {function: sdk + code.equal64.offset,
      args: [{[bits === 32 ? 'u32' : 'u64']: left},
        typeof right === 'object' ? right : right, 0, 0]}});
  const nonzero = (name, address, bits = 64, prefix = []) => states.push({name,
    pass: 'nonzero', normalized: true, prefix, cleanup: cleanupPhase,
    test: {function: sdk + code.normalizeStatus.offset,
      args: [{[bits === 32 ? 'u32' : 'u64']: address}, 0, 0, 0]}});
  const less = (name, left, right) => states.push({name,
    pass: 'nonzero', normalized: true, cleanup: cleanupPhase,
    test: {function: sdk + code.memoryLessThan64.offset,
      args: [left, right, 0, 0]}});
  const different = (name, left, right) => states.push({name,
    pass: 'zero', normalized: true, cleanup: cleanupPhase,
    test: {function: sdk + code.equal64.offset,
      args: [{u64: left}, {u64: right}, 0, 0]}});
  const copy = (destination, source, bytes) =>
    ({function: sdk + 0x586fb0, args: [destination, source, bytes, 0]});
  const workerCall = (name, args) =>
    ({function: sdk + code[name].offset, args});

  const computeEntry = (name, id, destination, field) => {
    const prefix = [
      workerCall('load32', [id, 0, 0, 0]),
      workerCall('scaleBool8', [0, {result: 0, bits: 32}, 0, 0]),
      workerCall('store64', [destination, {result: 1, bits: 64}, 0, 0]),
      workerCall('addMemory64', [destination, {result: 1, bits: 64}, 0, 0]),
      workerCall('load64', [destination, 0, 0, 0]),
      workerCall('addMemory64', [destination, {result: 4, bits: 64}, 0, 0]),
      workerCall('addMemory64', [destination, {result: 4, bits: 64}, 0, 0]),
      workerCall('addMemory64', [destination, layout.table - 0x30, 0, 0]),
      copy(field, destination, 8),
      workerCall('addMemory64', [field, 0x20, 0, 0]),
    ];

    nonzero(name, field, 64, prefix);
  };

  const readFrom = (name, pointer, bytes) => {
    const destination = planner.output(bytes, 8, name + ':output');

    operations(name, [planner.setPointerFrom(pointer, name + ':select'),
      planner.readData(bytes, destination, name + ':fetch')]);

    return destination;
  };

  const targetTitleAddress = planner.upload(u64(BigInt(targetTitle)), 8, 'target-title');
  const heapLow = planner.upload(u64(layout.heapRange.address - 1), 8,
    'heap-lower-bound');
  const heapHigh = planner.upload(u64(layout.heapRange.address +
    layout.heapRange.length), 8, 'heap-upper-bound');
  const countLimit = planner.upload(u64(layout.count + 1), 8,
    'domain-count-limit');
  const tableLow = planner.upload(u64(layout.table - 1), 8,
    'domain-table-lower-bound');
  const tableHigh = planner.upload(u64(layout.table + layout.count * 0x30), 8,
    'domain-table-upper-bound');
  const nestedId = planner.output(4, 4, 'nested-object-id');
  const codeId = planner.output(8, 8, 'code-domain-id');
  const firstCodeEntry = planner.output(8, 8, 'first-code-entry-address');
  const firstCodeEntryField = planner.output(8, 8,
    'first-code-entry-field-address');
  const codeObject = planner.output(8, 8, 'code-object-address');
  const waitOutput = planner.output(8, 8, 'server-wait-output');
  const waitHandle = planner.upload(u32(serverHandle), 8, 'server-wait-handle');
  const receiptDeadline = planner.output(8, 8, 'shared-receipt-deadline');
  const receiptNow = planner.output(8, 8, 'shared-receipt-now');
  const marker = area + 0x100;
  const markerCall = (value, bytes = 1) => ({function: sdk + functions.memset.offset,
    args: [marker, value, bytes, 0]});
  const prior32 = result => ({result, bits: 32});
  const append = (prefix, functionName, args) => {
    prefix.push({function: sdk + code[functionName].offset, args});

    return prefix.length - 1;
  };
  const currentRequest = planner.output(8, 8, 'current-request-index');
  const currentPulsed = planner.output(8, 8, 'current-request-pulsed');
  const pulseLoop = Object.freeze({needed: 'shared-pulse-needed',
    signal: 'shared-signal-event', clear: 'shared-clear-event'});
  const receiptLoop = Object.freeze({deadline: 'shared-receipt-deadline',
    retry: 'shared-receipt-retry', dispatch: 'shared-dispatch-receipt'});
  let secondCodeEntryBefore = null;

  const combine = (prefix, indices) => {
    const pending = [...indices];

    while (pending.length > 2) {
      const left = pending.shift(), right = pending.shift();

      pending.unshift(append(prefix, 'and32',
        [prior32(left), prior32(right), 0, 0]));
    }

    return {function: sdk + code.and32.offset,
      args: [prior32(pending[0]), prior32(pending[1]), 0, 0]};
  };

  function validateRequest(name, destination, spec) {
    const at = spec.at;

    equal(name + ':hipc-header', destination, spec.first, 32);
    equal(name + ':domain-header', destination + at,
      spec.domainCommand | spec.size << 16, 32);
    if (typeof spec.object === 'number') equal(name + ':object', destination + at + 4, spec.object, 32);
    else if (spec.object === 'code')
      equal(name + ':object', destination + at + 4, {u32: codeId}, 32);
    else if (spec.object === 'nested')
      equal(name + ':object', destination + at + 4, {u32: nestedId}, 32);
    if (spec.domainCommand === 1) {
      equal(name + ':sfci', destination + at + 16, 0x149434653, 64);
      equal(name + ':command', destination + at + 24, spec.command, 32);
    }

    if (spec.mount) {
      equal(name + ':mount-kind', destination + at + 32, 0x301, 32);
      equal(name + ':title', destination + at + 40, {u64: targetTitleAddress}, 64);
    }
  }

  function gateStep(index, spec) {
    const name = 'request-' + index + '-' + spec.name;
    const startWindow = [
      {function: sdk + timing.code.tick.offset, args: [0, 0, 0, 0]},
      workerCall('store64', [receiptDeadline, {result: 0, bits: 64}, 0, 0]),
      workerCall('addMemory64', [receiptDeadline, REQUEST_WINDOW_TICKS, 0, 0]),
      workerCall('store64', [currentRequest, index, 0, 0]),
      workerCall('store64', [currentPulsed, 0, 0, 0]),
    ];

    states.push({name: name + ':window-start', pass: 'zero', prefix: startWindow,
      test: {function: sdk + code.normalizeStatus.offset,
        args: [0, 0, 0, 0]}, cleanup: cleanupPhase});

    // Install the sentinel before waiting for the client request. During the
    // first step an old kernel wait snapshot may still contain the real
    // ServerSession handle even though the holder now names the gate event.
    // If that waiter naturally consumes this request, its completed bytes
    // replace the sentinel and are validated as this step. Otherwise the real
    // request remains pending and the ordinary event-pulse path receives it.
    operations(name + ':sentinel', planner.write(row.request, u32(0xffffffff),
      name + ':sentinel').operations);
    states.push({name: name + ':wait', pass: 'zero', cleanup: cleanupPhase,
      prefix: [markerCall(index + 1)],
      test: {function: sdk + waitOffset,
        args: [waitOutput, waitHandle, 1, REQUEST_WAIT_NS]}});
    if (spec.captureDomainHeadBefore) {
      const before = planner.read(row.domain + 0x20, 8,
        name + ':domain-head-before');

      operations(name + ':domain-head-before', before.operations);
      secondCodeEntryBefore = before.destination;
    }
    states.at(-1).next = receiptLoop.deadline;

    // A populated request buffer does not prove that its service worker has
    // finished. The old host gate waited for both the sentinel replacement
    // and the session's return to idle; preserve that semantic boundary in the
    // fused worker instead of treating a fixed sleep as completion.
    const snapshotStart = Math.min(row.address, waiters[0] + 0x10);
    const snapshotEnd = Math.max(row.address + 0x88, waiters.at(-1) + 0x20);

    check(snapshotEnd - snapshotStart <= 0x4000,
      'Waiter and session receipt snapshot is not locally contiguous');
    const receiptSnapshot = planner.read(snapshotStart,
      snapshotEnd - snapshotStart, name + ':receipt-snapshot', {reusable: true});
    const receiptParent = receiptSnapshot.destination + row.address -
      snapshotStart + 0x28;
    const receiptState = receiptSnapshot.destination + row.address - snapshotStart + 0x40;
    const receiptSelections = waiters.map(waiter =>
      receiptSnapshot.destination + waiter + 0x10 - snapshotStart);
    const receiptHeader = planner.read(row.request, 4,
      name + ':receipt-header', {reusable: true});
    const parentMatches = planner.output(8, 8, name + ':parent-matches');
    const appendObservation = (prefix, checks) => {
      for (const operation of [
        ...receiptSnapshot.operations, ...receiptHeader.operations]) {
        prefix.push(...operation.prepare);
        const transport = prefix.push(operation.call) - 1;

        checks.push(append(prefix, 'equal64',
          [prior32(transport), 0, 0, 0]));
        checks.push(append(prefix, 'memoryZero32',
          [operation.packet + 0x18, 0, 0, 0]));
      }
    };
    const appendSessionIdentity = (prefix, checks) => {
      const session = receiptSnapshot.destination + row.address - snapshotStart;
      const expected = [
        [0, Number(Buffer.from(row.raw, 'hex').readBigUInt64LE()), 64],
        [0x30, row.park, 32], [0x38, 1, 32],
        [0x48, row.receive, 32], [0x60, row.request, 64],
        [0x68, 0x100, 64], [0x70, row.domain, 64],
        [0x78, row.metadata, 64],
      ];

      for (const [at, value, bits] of expected)
        checks.push(append(prefix, 'equal64',
          [{[bits === 32 ? 'u32' : 'u64']: session + at}, value, 0, 0]));
    };
    const appendKnownParent = (prefix, checks) => {
      prefix.push(workerCall('store64', [parentMatches, 0, 0, 0]));
      for (const waiter of waiters) {
        const matched = append(prefix, 'equal64',
          [{u64: receiptParent}, waiter, 0, 0]);

        append(prefix, 'addMemory64',
          [parentMatches, {result: matched, bits: 64}, 0, 0]);
      }
      checks.push(append(prefix, 'equal64',
        [{u64: parentMatches}, 1, 0, 0]));
    };
    const observePrefix = [];
    const observeChecks = [];

    appendObservation(observePrefix, observeChecks);
    appendSessionIdentity(observePrefix, observeChecks);

    // A selected holder is normally unlinked from its MultiWait while FS is
    // processing the request.  That transient parent value says the receipt
    // is not settled yet; it is not evidence that the bound session changed.
    states.push({name: name + ':receipt-observed', pass: 'nonzero',
      normalized: true, cleanup: cleanupPhase, prefix: observePrefix,
      test: combine(observePrefix, observeChecks)});

    const targetUnselected = (prefix, checks) => {
      for (const selected of receiptSelections) {
        const match = append(prefix, 'equal64',
          [{u64: selected}, row.address, 0, 0]);

        checks.push(append(prefix, 'equal64',
          [prior32(match), 0, 0, 0]));
      }
    };
    const settledPrefix = [];
    const settledChecks = [
      append(settledPrefix, 'equal64',
        [{u32: receiptState}, 1, 0, 0]),
      append(settledPrefix, 'equal64',
        [{u32: receiptHeader.destination}, spec.first, 0, 0]),
    ];

    appendKnownParent(settledPrefix, settledChecks);
    targetUnselected(settledPrefix, settledChecks);
    states.push({name: name + ':receipt-settled', pass: 'nonzero',
      normalized: true, cleanup: cleanupPhase,
      next: name + ':capture:select', retry: name + ':pulse-ready',
      prefix: settledPrefix, test: combine(settledPrefix, settledChecks)});

    // Before the one permitted wake, take a fresh snapshot and prove that the
    // parked holder is still idle, still belongs to exactly one known
    // MultiWait and is selected by none of them. The sentinel proves that no
    // worker has received this request yet. With the real ServerSession handle
    // absent from the wait array, only our event pulse can change this row.
    const readyPrefix = [];
    const readyChecks = [];

    appendObservation(readyPrefix, readyChecks);
    appendSessionIdentity(readyPrefix, readyChecks);
    appendKnownParent(readyPrefix, readyChecks);
    readyChecks.push(append(readyPrefix, 'equal64',
      [{u32: receiptState}, 1, 0, 0]));
    readyChecks.push(append(readyPrefix, 'equal64',
      [{u32: receiptHeader.destination}, 0xffffffff, 0, 0]));
    targetUnselected(readyPrefix, readyChecks);
    states.push({name: name + ':pulse-ready', pass: 'nonzero',
      normalized: true, cleanup: cleanupPhase,
      next: name + ':request-pending', retry: receiptLoop.retry,
      prefix: readyPrefix, test: combine(readyPrefix, readyChecks)});

    const pendingPrefix = [{function: sdk + waitOffset,
      args: [waitOutput, waitHandle, 1, 0]}];

    states.push({name: name + ':request-pending', pass: 'nonzero',
      normalized: true, cleanup: cleanupPhase,
      next: pulseLoop.needed,
      retry: receiptLoop.retry, prefix: pendingPrefix,
      test: {function: sdk + code.equal64.offset,
        args: [prior32(0), 0, 0, 0]}});
    const request = planner.read(row.request, 0x100, name + ':capture');

    operations(name + ':capture', request.operations);
    validateRequest(name, request.destination, spec);
    evidence.requests.push({index, name: spec.name, destination: request.destination,
      at: spec.at, objectAddress: request.destination + spec.at + 4,
      receiptWindowNanoseconds: REQUEST_WAIT_NS,
      receipt: {parent: receiptParent, state: receiptState,
        parentMatches,
        selected: receiptSelections, snapshot: receiptSnapshot.destination,
        snapshotStart, snapshotBytes: snapshotEnd - snapshotStart,
        waiters: [...waiters], deadline: receiptDeadline, now: receiptNow,
        maxVisits: RECEIPT_VISIT_LIMIT,
        header: receiptHeader.destination, pulsed: currentPulsed}});

    return request.destination;
  }

  const sequence = [
    {name: 'root-open-code', first: 0x6, at: 0x20, domainCommand: 1, size: 0x18,
      object: rootId, command: 2},
    {name: 'first-code-mount', first: 0x1000006, at: 0x20, domainCommand: 1, size: 0x20,
      object: rootId, command: 0, mount: true},
    {name: 'code-open-file', first: 0x10006, at: 0x10, domainCommand: 1, size: 0x14,
      object: 'capture-code', command: 8},
    {name: 'file-size', first: 0x6, at: 0x10, domainCommand: 1, size: 0x10,
      object: 'capture-nested', command: 4},
    {name: 'file-read', first: 0x1000006, at: 0x20, domainCommand: 1, size: 0x28,
      object: 'nested', command: 0},
    {name: 'file-close', first: 0x6, at: 0x10, domainCommand: 2, size: 0,
      object: 'nested'},
    {name: 'code-close', first: 0x6, at: 0x10, domainCommand: 2, size: 0,
      object: 'code'},
    {name: 'root-open-code-again', first: 0x6, at: 0x20, domainCommand: 1, size: 0x18,
      object: rootId, command: 2},
    {name: 'second-code-mount', first: 0x1000006, at: 0x20, domainCommand: 1, size: 0x20,
      object: rootId, command: 0, mount: true, captureDomainHeadBefore: true},
  ];

  for (const [index, spec] of sequence.entries()) {
    const request = gateStep(index, spec);
    const objectAddress = request + spec.at + 4;

    if (spec.object === 'capture-code') {
      nonzero('capture-code:id', codeId, 32,
        [copy(codeId, objectAddress, 4)]);
      less('capture-code:id-limit', codeId, countLimit);
      computeEntry('capture-code:entry', codeId,
        firstCodeEntry, firstCodeEntryField);
      const observedEntry = readFrom('first-code-entry', firstCodeEntry, 0x30);

      equal('first-code-entry:owner', observedEntry + 0x18, row.domain, 64);
      equal('first-code-entry:metadata', observedEntry + 0x28, donor.metadata, 64);
      const objectPrefix = [copy(codeObject, observedEntry + 0x20, 8)];

      nonzero('first-code-entry:object', codeObject, 64, objectPrefix);
      less('first-code-entry:object-low', heapLow, codeObject);
      less('first-code-entry:object-high', codeObject, heapHigh);
      const vptr = planner.output(8, 8, 'first-code-vptr');

      transportState('first-code-vptr:select', planner.setPointerFrom(codeObject, 'first-code-vptr:select'));
      transportState('first-code-vptr:fetch', planner.readData(8, vptr, 'first-code-vptr:fetch'));
      equal('first-code-vptr:compare', vptr, donor.vptr, 64);
    } else if (spec.object === 'capture-nested') {
      equal('nested-id:16-bit', objectAddress, {u32: nestedId}, 32,
        [copy(nestedId, objectAddress, 2)]);
      nonzero('nested-id:save', nestedId, 32);
    }
  }

  // Nintendo's domain manager inserts every newly registered object at the
  // front of this domain's intrusive live list. Read that list head after the
  // second mount has settled instead of assuming the global free-entry list
  // returned the first mount's old ID. Other FS domains share that free list.
  const codeEntryRead = planner.read(row.domain + 0x20, 8,
    'second-code-entry-address');

  operations('second-code-entry-address', codeEntryRead.operations,
    [markerCall(0x0a)]);
  const codeEntry = codeEntryRead.destination;
  different('second-code-entry:inserted', codeEntry,
    secondCodeEntryBefore);
  less('second-code-entry:table-low', tableLow, codeEntry);
  less('second-code-entry:table-high', codeEntry, tableHigh);
  const codeEntryField = planner.output(8, 8,
    'second-code-entry-field-address');
  const entryFieldPrefix = [copy(codeEntryField, codeEntry, 8),
    workerCall('addMemory64', [codeEntryField, 0x20, 0, 0])];

  nonzero('second-code-entry:field', codeEntryField, 64, entryFieldPrefix);
  const secondObserved = readFrom('second-code-entry', codeEntry, 0x30);

  equal('second-code-entry:list-head', secondObserved + 8,
    row.domain + 0x20, 64);
  equal('second-code-entry:owner', secondObserved + 0x18, row.domain, 64);
  equal('second-code-entry:metadata', secondObserved + 0x28, donor.metadata, 64);
  nonzero('second-code-entry:object', codeObject, 64,
    [copy(codeObject, secondObserved + 0x20, 8)]);
  less('second-code-entry:object-low', heapLow, codeObject);
  less('second-code-entry:object-high', codeObject, heapHigh);
  const secondVptr = planner.output(8, 8, 'second-code-vptr');

  transportState('second-code-vptr:select', planner.setPointerFrom(codeObject, 'second-code-vptr:select'));
  transportState('second-code-vptr:fetch', planner.readData(8, secondVptr, 'second-code-vptr:fetch'));
  equal('second-code-vptr:compare', secondVptr, donor.vptr, 64);

  const donorEntry = planner.read(donor.entry, 0x30, 'donor-entry');

  operations('donor-entry', donorEntry.operations, [markerCall(0x0b)]);
  equal('donor-entry:owner', donorEntry.destination + 0x18, donor.domain, 64);
  equal('donor-entry:object', donorEntry.destination + 0x20, donor.object, 64);
  equal('donor-entry:metadata', donorEntry.destination + 0x28, donor.metadata, 64);

  cleanupPhase = 'swap';
  transportState('swap-code:select', planner.setPointerFrom(codeEntryField, 'swap-code:select'),
    [markerCall(0x20)]);
  transportState('swap-code:store', planner.writeData(u64(donor.object), 'swap-code:store'));
  transportState('swap-donor:select', planner.setPointer(donor.entry + 0x20, 'swap-donor:select'),
    [markerCall(0x21)]);
  transportState('swap-donor:store', planner.writeDataFrom(codeObject, 8, 'swap-donor:store'));
  const exchangedCode = planner.output(8, 8, 'exchanged-code-object');

  transportState('verify-swap-code:select', planner.setPointerFrom(codeEntryField, 'verify-swap-code:select'),
    [markerCall(0x22)]);
  transportState('verify-swap-code:fetch', planner.readData(8, exchangedCode, 'verify-swap-code:fetch'));
  equal('verify-swap-code:compare', exchangedCode, donor.object, 64);
  const exchangedDonor = planner.read(donor.entry + 0x20, 8, 'exchanged-donor-object');

  operations('verify-swap-donor', exchangedDonor.operations);
  equal('verify-swap-donor:compare', exchangedDonor.destination, {u64: codeObject}, 64);

  // Keep the successful gate parked. The host verifies the final receipt and
  // uses Gate.restore() to retire the old kernel wait snapshot before PM is
  // allowed to finish. Failure leaves still restore and signal in-place.

  // Only one terminal leaf can execute. Give each cleanup phase one dedicated
  // set of reply-mutated IPC packets and let every leaf in that phase refer to
  // those packets. Contexts remain fully unrolled and disjoint; only immutable
  // packet addresses are shared before the selected leaf uses them once.
  const gateRestore = planner.write(row.address + 0x30, u32(row.wait),
    'failure-shared:restore-gate');
  const cancelWorkers = apiWorkers.map(worker =>
    ({function: sdk + cancelOffset, args: [worker.handle, 0, 0, 0]}));
  const gateCleanup = [...gateRestore.operations.map(operation => operation.call),
    ...cancelWorkers];
  const donorRollback = planner.write(donor.entry + 0x20, u64(donor.object),
    'failure-shared:rollback-donor');
  const codeRollback = [
    planner.setPointerFrom(codeEntryField, 'failure-shared:rollback-code:select'),
    planner.writeDataFrom(codeObject, 8, 'failure-shared:rollback-code:store'),
  ];
  const swapCleanup = [...donorRollback.operations.map(operation => operation.call),
    ...codeRollback.map(operation => operation.call), ...gateCleanup];

  // A trusted request index, written at each request-window entry, selects the
  // request-specific receipt observation through one compact dispatch tree.
  const requestTargets = sequence.map((spec, index) => ({index,
    base: 'request-' + index + '-' + spec.name}));
  const sharedStates = [];
  const buildDispatch = (namePrefix, destination, targets, suffix = 'all') => {
    if (targets.length === 1) return targets[0].base + destination;
    const middle = Math.floor(targets.length / 2);
    const left = targets.slice(0, middle), right = targets.slice(middle);
    const name = namePrefix + '-' + suffix;
    const threshold = planner.upload(u64(right[0].index), 8,
      name + ':threshold');
    const leftTarget = buildDispatch(namePrefix, destination, left,
      left[0].index + '-' + left.at(-1).index);
    const rightTarget = buildDispatch(namePrefix, destination, right,
      right[0].index + '-' + right.at(-1).index);

    sharedStates.push({name, pass: 'nonzero', normalized: true,
      cleanup: 'gate', next: leftTarget, retry: rightTarget,
      test: {function: sdk + code.memoryLessThan64.offset,
        args: [currentRequest, threshold, 0, 0]}});

    return name;
  };
  const receiptDispatch = buildDispatch(receiptLoop.dispatch,
    ':receipt-observed', requestTargets);
  const receiptEvidence = {currentRequest,
    receipt: {deadline: receiptLoop.deadline, retry: receiptLoop.retry,
      dispatch: receiptDispatch,
      destinations: requestTargets.map(target => target.base + ':receipt-observed')}};
  sharedStates.push({name: pulseLoop.needed, pass: 'nonzero',
    normalized: true, cleanup: 'gate',
    next: pulseLoop.signal, retry: receiptLoop.retry,
    test: {function: sdk + code.equal64.offset,
      args: [{u64: currentPulsed}, 0, 0, 0]}});
  sharedStates.push({name: pulseLoop.signal, pass: 'zero',
    cleanup: 'gate', next: pulseLoop.clear,
    prefix: [workerCall('store64', [currentPulsed, 1, 0, 0])],
    test: {function: sdk + eventSignalOffset,
      args: [eventWrite, 0, 0, 0]}});
  sharedStates.push({name: pulseLoop.clear, pass: 'zero',
    cleanup: 'wake', next: receiptLoop.retry,
    test: {function: sdk + eventClearOffset,
      args: [eventRead, 0, 0, 0]}});
  sharedStates.push({name: receiptLoop.retry, pass: 'zero', cleanup: 'gate',
    next: receiptLoop.deadline,
    test: {function: sdk + code.sleep.offset, args: [1000000, 0, 0, 0]}});
  sharedStates.push({name: receiptLoop.deadline, pass: 'nonzero',
    normalized: true, cleanup: 'gate', maxVisits: RECEIPT_VISIT_LIMIT,
    next: receiptDispatch,
    prefix: [
      {function: sdk + timing.code.tick.offset, args: [0, 0, 0, 0]},
      workerCall('store64', [receiptNow, {result: 0, bits: 64}, 0, 0]),
    ],
    test: {function: sdk + code.memoryLessThan64.offset,
      args: [receiptNow, receiptDeadline, 0, 0]}});
  // Shared routines are out-of-line. Preserve the successful fallthrough of
  // the last ordinary state explicitly before appending them.
  states.at(-1).next = 'success';
  states.push(...sharedStates);

  check(states.length < 255, 'Fast Loader gate exceeds its one-byte failure marker');
  const instructions = [];

  for (const [index, state] of states.entries()) {
    for (const call of state.prefix || [])
      instructions.push({call, pass: null, failure: 0, phase: 0});
    instructions.push({call: state.test, pass: state.pass, failure: index + 1,
      phase: state.cleanup === 'swap' || state.cleanup === 'restored' ? 1 :
        state.cleanup === 'wake' ? 2 : 0});
  }

  const programPrefix = [{function: sdk + startWaitOffset, args: [startGate, 0, 0, 0]}];
  const allowedFunctions = [...new Set([functions.send.offset, functions.memset.offset,
    code.equal64.offset, code.and32.offset, code.memoryZero32.offset,
    code.normalizeStatus.offset, code.memoryLessThan64.offset, code.sleep.offset,
    code.load32.offset, code.load64.offset, code.store64.offset,
    code.scaleBool8.offset, code.addMemory64.offset,
    timing.code.tick.offset, startWaitOffset, waitOffset, cancelOffset,
    eventSignalOffset, eventClearOffset, 0x586fb0]
    .map(offset => sdk + offset))];
  const allowed = new Set(allowedFunctions);

  check(allowedFunctions.every(fn => Number.isSafeInteger(fn) && fn >= sdk &&
      fn < sdk + 0x5e1000 && !(fn % 4)) &&
    instructions.every(instruction => allowed.has(instruction.call.function)) &&
    [...programPrefix, ...gateCleanup, ...swapCleanup].every(call => allowed.has(call.function)),
  'Fast Loader gate contains a function outside its build-time allowlist');
  const labels = states.map((_, index) => 's' + String(index).padStart(3, '0'));
  const blocks = {};

  const stateIndex = new Map(states.map((state, index) => [state.name, index]));
  check(stateIndex.size === states.length,
    'Fast Loader gate contains duplicate state names');
  const terminalTargets = new Set(['success', 'failure-0', 'failure-1', 'failure-2']);
  const resolve = (target, index, fallback) => {
    if (target === undefined || target === null) return fallback;
    if (target === true) return labels[index];
    if (Number.isInteger(target)) return labels[index + target];
    if (terminalTargets.has(target)) return target;
    check(typeof target === 'string' && stateIndex.has(target),
      'Fast Loader state references an unknown target: ' + target);
    return labels[stateIndex.get(target)];
  };

  for (const [index, state] of states.entries()) {
    const pass = resolve(state.next, index, labels[index + 1] || 'success');
    const retry = resolve(state.retry, index, null);
    const failure = retry ||
      (state.cleanup === 'swap' || state.cleanup === 'restored' ? 'failure-1' :
        state.cleanup === 'wake' ? 'failure-2' : 'failure-0');

    blocks[labels[index]] = {prefix: state.prefix || [],
      test: state.test, normalized: state.normalized === true,
      zero: state.pass === 'zero' ? pass : failure,
      nonzero: state.pass === 'nonzero' ? pass : failure,
      ...(state.maxVisits === undefined ? {} : {maxVisits: state.maxVisits})};
  }

  // Success clears both bytes in one call. Failure leaves clear only the
  // terminal byte, preserving byte 0 as the last request/swap phase.
  blocks.success = {calls: [markerCall(0, 2)]};
  const terminalCall = value => ({function: sdk + functions.memset.offset,
    args: [marker + 1, value, 1, 0]});
  blocks['failure-0'] = {calls: [...gateCleanup, terminalCall(1)]};
  blocks['failure-1'] = {calls: [...swapCleanup, terminalCall(2)]};
  // Once signal succeeds, a failed clear leaves the event state uncertain.
  // Do not touch FS memory or issue cleanup calls; the host records the marker
  // and reboots instead of risking another delivery.
  blocks['failure-2'] = {calls: [terminalCall(3)]};
  const entryName = requestTargets[0].base + ':window-start';
  const program = {state: Buffer.alloc(8), entry: labels[stateIndex.get(entryName)],
    prefix: programPrefix,
    exhausted: [...gateCleanup, terminalCall(4)], blocks};
  // The VM state and rows live at the top of the packet arena. Compile once
  // for exact sizes, place both below the limit, then compile with their final
  // addresses. The packet planner grows upward and must remain disjoint.
  const provisional = buildVMProgram({sdk, code,
    stateBase: packetBase, tableBase: packetBase + 0x100000, program});
  const tableBase = Math.floor((packetLimit - provisional.image.length) / 8) * 8;
  const stateBase = Math.floor((tableBase - provisional.state.length) / 8) * 8;

  check(planner.cursor <= stateBase && stateBase >= packetBase &&
    tableBase + provisional.image.length <= packetLimit,
  'Fast Loader VM rows overlap the packet arena');
  const vm = buildVMProgram({sdk, code, stateBase, tableBase, program});

  check(vm.image.length === provisional.image.length &&
    vm.state.length === provisional.state.length,
  'Fast Loader VM sizing changed after final placement');
  const stateRows = labels.map(label => {
    const rows = vm.rows.map((row, index) => ({row, index})).filter(item =>
      item.row.op === 'branch' && item.row.scope === label);

    check(rows.length === 1 && rows[0].row.opcode === OP.branch,
      'Fast Loader state did not lower to one branch row');

    return rows[0].index;
  });
  const image = Buffer.alloc(planner.cursor - planner.base);

  for (const upload of planner.uploads) upload.data.copy(image, upload.address - planner.base);
  check(planner.cursor <= packetLimit && packetLimit <= area &&
    area < frameBase && frameBase + frameLimit <= allocationEnd,
    'Fast Loader gate frame or packet arena overlaps');

  const describeTarget = target => /^s\d+$/.test(target) ?
    states[Number(target.slice(1))].name : target;

  return {program,
    states: states.map(({name, pass, normalized, cleanup}, index) => {
      const block = blocks[labels[index]];

      return {index, name, pass, normalized: normalized === true, cleanup,
        zero: describeTarget(block.zero),
        nonzero: describeTarget(block.nonzero)};
    }),
    image, packetBase: planner.base,
    packetPlan: planner.summary(), marker, codeId, nestedId,
    firstCodeEntry, firstCodeEntryField, secondCodeEntryBefore,
    codeEntry, codeEntryField, codeObject, evidence,
    cancellation: receiptEvidence,
    vm: {stateBase, stateBytes: vm.state.length,
      tableBase, tableBytes: vm.image.length, rows: vm.proof.rows,
      stateRows, instructions: instructions.length,
      terminals: vm.proof.terminals},
    progress: {requests: sequence.map((item, index) => ({value: index + 1, name: item.name})),
      secondEntry: 0x0a, secondEntryVerified: 0x0b,
      swapCode: 0x20, swapDonor: 0x21, verifySwap: 0x22,
      swap: 0x20, complete: 0},
    requestWaitNanoseconds: REQUEST_WAIT_NS,
    frame: {base: frameBase, limit: frameLimit}};
}

module.exports = {buildFastGatePlan, REQUEST_WAIT_NS, FRAME_LAYOUT};
