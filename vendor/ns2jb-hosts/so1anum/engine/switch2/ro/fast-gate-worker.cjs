const crypto = require('node:crypto');
const {buildFastGatePlan, FRAME_LAYOUT} = require('./fast-gate-plan.cjs');
const retainedWorker = require('./retained-worker.cjs');
const timingCode = require('../app/timing.cjs');
const {packet} = require('../../shared/ipc.cjs');
const functions = require('../../shared/sdk-functions.json');
const {nativeHash} = require('../app/filesystem.cjs');

const check = (ok, message) => { if (!ok) throw Error(message); };
const waitCode = {offset: 0x1583fc,
  bytes: 'e00f1ff8010300d4e20340f9410000b9ff430091c0035fd6'};

async function prepare(context, state, request, {native, events, workerCode, area, gate, slot}) {
  const {s, live, report, save} = context;
  const retained = report.retainedMemory, plan = request.plan;
  await s.verifyCode(waitCode, 'Fast Loader gate WaitSynchronization');
  await s.verifyCode(workerCode.cancelCode, 'Fast Loader gate CancelSynchronization');
  await s.verifyCode(state.eventCode['event-signal'], 'Fast Loader gate signal event');
  await s.verifyCode(state.eventCode['event-clear'], 'Fast Loader gate clear event');
  await s.verifyCode(timingCode.code.tick, 'Fast Loader gate system tick');
  const gateFrame = area + FRAME_LAYOUT.gateOffset;
  const pmFrame = area + FRAME_LAYOUT.pmOffset;
  const uploadStaging = s.base + s.bytes - 0x10000;

  check(pmFrame + FRAME_LAYOUT.pmLimit <= gateFrame &&
    gateFrame + FRAME_LAYOUT.gateLimit <= uploadStaging,
  'Fast Loader worker reservations overlap');
  const built = buildFastGatePlan({sdk: live.sdk, code: workerCode.code,
    frameBase: gateFrame, frameLimit: FRAME_LAYOUT.gateLimit,
    packetBase: s.base + 0x100000, packetLimit: s.base + 0x900000,
    area, allocationEnd: s.base + s.bytes, candidateHandle: context.candidateHandle,
    retained, layout: plan.layout, row: plan.row, parent: plan.parent,
    serverHandle: plan.serverHandle,
    eventRead: plan.event.read, eventWrite: plan.event.write,
    eventSignalOffset: state.eventCode['event-signal'].offset,
    eventClearOffset: state.eventCode['event-clear'].offset,
    startGate: gate, startWaitOffset: events.code.wait.offset,
    waitOffset: waitCode.offset, cancelOffset: workerCode.cancelCode.offset,
    apiWorkers: state.apiWorkers, waiters: plan.waiters,
    donor: plan.donor, rootId: plan.rootId,
    targetTitle: plan.targetTitle});
  await s.write(built.marker, Buffer.from([0xff, 0xff]));
  await native.writePackedPages(s, built.packetBase, built.image);
  const imageSha256 = crypto.createHash('sha256').update(built.image).digest('hex');
  check(await nativeHash(s, built.packetBase, built.image.length) === imageSha256,
    'Fast Loader packet image differs');
  const pmGate = area + 0x1000, pmSlot = area + 0x1010;
  const pmPacket = area + 0x4000;
  await events.initialize(s, pmGate);
  const input = Buffer.alloc(24);
  input.writeUInt32LE(plan.pm.flags);
  input.writeBigUInt64LE(BigInt(plan.pm.title), 8);
  input[16] = plan.pm.storage;
  const pmImage = Buffer.alloc(4096);
  packet(0, input).copy(pmImage);
  await s.write(pmPacket, pmImage);
  state.worker = await native.startVM(s, built.frame.base, built.frame.limit, slot,
    {program: built.program, stateBase: built.vm.stateBase, tableBase: built.vm.tableBase},
    'ro-fast-loader-gate-' + Date.now());
  const pmWorker = await native.start(s, pmFrame, FRAME_LAYOUT.pmLimit, pmSlot, [
    {function: live.sdk + events.code.wait.offset, args: [pmGate, 0, 0, 0]},
    {function: live.sdk + functions.send.offset,
      args: [pmPacket, 4096, plan.pm.handle, 0]},
  ], 'ro-fast-loader-pm-' + Date.now());
  check(pmWorker.base + pmWorker.bytes <= state.worker.base &&
    state.worker.base + state.worker.bytes <= uploadStaging,
  'Fast Loader frame overlaps its PM sender or upload staging area');
  delete state.worker.expectedImage;
  Object.assign(state.worker, {kind: request.kind, gate, area, marker: built.marker,
    guards: built.states, released: false,
    pmWorker, pmGate, pmPacket,
    fastGate: {row: plan.row, parent: plan.parent, serverHandle: plan.serverHandle,
      event: plan.event, donor: plan.donor, rootId: plan.rootId,
      layout: {table: plan.layout.table, count: plan.layout.count},
      codeId: built.codeId,
      firstCodeEntry: built.firstCodeEntry,
      firstCodeEntryField: built.firstCodeEntryField,
      secondCodeEntryBefore: built.secondCodeEntryBefore,
      codeEntry: built.codeEntry, codeEntryField: built.codeEntryField,
      codeObject: built.codeObject, nestedId: built.nestedId,
      requestWaitNanoseconds: built.requestWaitNanoseconds,
      retainedPointer: retained.pointer,
      retainedPointerOffset: retained.dataEntryOffset + 0x20,
      progress: built.progress,
      packetBytes: built.image.length, packetOperations: built.packetPlan.operations.length,
      imageSha256, vm: built.vm}});
  await save();
  return {kind: state.worker.kind, thread: state.worker.thread, gate,
    pmThread: pmWorker.thread, pmGate,
    states: built.states.length, frameBytes: state.worker.bytes,
    packetBytes: built.image.length, packetOperations: built.packetPlan.operations.length,
    vm: state.worker.fastGate.vm,
    requestWaitNanoseconds: built.requestWaitNanoseconds,
    dynamicCodeId: true, parent: plan.parent};
}

async function snapshot(context, worker) {
  const gate = worker.fastGate, {s} = context;
  if (gate.snapshot) return gate.snapshot;
  const outputRanges = [
    {address: gate.nestedId, bytes: 4},
    {address: gate.codeObject, bytes: 8},
    {address: gate.codeId, bytes: 8},
    {address: gate.firstCodeEntry, bytes: 8},
    {address: gate.firstCodeEntryField, bytes: 8},
    {address: gate.secondCodeEntryBefore, bytes: 8},
    {address: gate.codeEntry, bytes: 8},
    {address: gate.codeEntryField, bytes: 8},
  ];
  const outputs = await s.readOwnedMany(outputRanges);
  gate.snapshot = {
    nestedId: outputs[0].readUInt32LE(),
    codeObject: Number(outputs[1].readBigUInt64LE()),
    observedCodeId: outputs[2].readUInt32LE(),
    firstCodeEntry: Number(outputs[3].readBigUInt64LE()),
    firstCodeEntryField: Number(outputs[4].readBigUInt64LE()),
    secondCodeEntryBefore: Number(outputs[5].readBigUInt64LE()),
    codeEntry: Number(outputs[6].readBigUInt64LE()),
    codeEntryField: Number(outputs[7].readBigUInt64LE()),
  };
  const expectedFirstEntry = gate.layout.table +
    (gate.snapshot.observedCodeId - 1) * 0x30;
  const tableEnd = gate.layout.table + gate.layout.count * 0x30;

  gate.snapshot.complete = gate.snapshot.nestedId > 0 &&
    gate.snapshot.codeObject > 0 &&
    gate.snapshot.observedCodeId > 0 &&
    gate.snapshot.observedCodeId <= gate.layout.count &&
    gate.snapshot.firstCodeEntry === expectedFirstEntry &&
    gate.snapshot.firstCodeEntryField === gate.snapshot.firstCodeEntry + 0x20 &&
    gate.snapshot.secondCodeEntryBefore !== gate.snapshot.codeEntry &&
    gate.snapshot.codeEntry >= gate.layout.table &&
    gate.snapshot.codeEntry < tableEnd &&
    (gate.snapshot.codeEntry - gate.layout.table) % 0x30 === 0 &&
    gate.snapshot.codeEntryField === gate.snapshot.codeEntry + 0x20;
  return gate.snapshot;
}

async function completion(context, state, worker, result) {
  const gate = worker.fastGate, {s, live, save} = context;
  const marker = result.failure;
  const failed = marker ? worker.guards[marker - 1] : null;
  const observed = await snapshot(context, worker);

  result.fastGate = {codeId: observed.observedCodeId, parent: gate.parent,
    failedState: failed || null, packetBytes: gate.packetBytes,
    packetOperations: gate.packetOperations,
    requestWaitNanoseconds: gate.requestWaitNanoseconds,
    ...observed};
  const changedObjectFields = !marker ||
    failed?.cleanup === 'swap' || failed?.cleanup === 'restored';

  check(!changedObjectFields || observed.complete,
    'Fast Loader gate output snapshot is incomplete');

  // The host restored the real wait handle and completed the pending receipt
  // before completion runs. Restore the retained data pointer independently
  // of Loader's completed request-local lock lifetime.
  const restorationTarget = context.report.retainedMemory.pointer;
  result.fastGate.retainedPointerRestoration =
    await retainedWorker.ensurePointer(context,
      restorationTarget, gate.retainedPointerOffset);

  const cleared = await s.rpc.call3(live.sdk + state.eventCode['event-clear'].offset,
    gate.event.read, 0, 0);
  check(cleared === 0 || cleared === 0xfa01,
    'Fast Loader gate restoration event did not clear');
  result.fastGate.eventClearResult = cleared;
  result.fastGate.eventCleared = true;
  const needsRecoveryReadback = marker || result.pm?.result;
  if (!needsRecoveryReadback) {
    result.fastGate.gateRestored = true;
    result.fastGate.postPmFields = {qualification: 'on-device-success'};
    result.fastGate.swapped = true;
  } else {
    const gateWord = await retainedWorker.readBytes(context,
      gate.row.address + 0x30, 4,
      restorationTarget, gate.retainedPointerOffset);
    result.fastGate.gateRestored = gateWord.readUInt32LE() === gate.row.wait;
    check(result.fastGate.gateRestored,
      'Fast Loader gate did not restore the native wait handle');

    const donorField = await retainedWorker.readBytes(context,
      gate.donor.entry + 0x20, 8,
      restorationTarget, gate.retainedPointerOffset);
    const donorValue = Number(donorField.readBigUInt64LE());
    if (!changedObjectFields) {
      result.fastGate.postPmFields = {
        donor: donorValue, qualification: 'on-device-pre-swap-failure'};
      check(donorValue === gate.donor.object,
        'Fast Loader gate changed the donor before its exchange phase');
      result.fastGate.rolledBack = true;
    } else {
      const codeField = await retainedWorker.readBytes(context,
        result.fastGate.codeEntryField, 8,
        restorationTarget, gate.retainedPointerOffset);
      const codeValue = Number(codeField.readBigUInt64LE());

      result.fastGate.postPmFields = {code: codeValue, donor: donorValue};
      if (!marker) {
        check(codeValue === gate.donor.object &&
          donorValue === result.fastGate.codeObject,
        'Fast Loader gate exchange changed after PM completion');
        result.fastGate.swapped = true;
      } else {
        check(codeValue === result.fastGate.codeObject &&
          donorValue === gate.donor.object,
        'Fast Loader gate failure did not restore both exchanged object fields');
        result.fastGate.rolledBack = true;
      }
    }
  }
  await save();
}

module.exports = {prepare, snapshot, completion};
