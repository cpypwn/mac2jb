const fs = require('node:fs/promises');
const path = require('node:path');
const {performance} = require('node:perf_hooks');
const {response} = require('../../shared/ipc.cjs');
const domainWire = require('../../shared/domain.cjs');
const {buildBootstrapPlan} = require('./bootstrap-plan.cjs');

const check = (ok, message) => {if (!ok) throw Error(message);};

function tipcReply(raw) {
  const second = raw.readUInt32LE(4);
  let at = 8;
  const copies = [], moves = [];
  if (second >>> 31) {
    const special = raw.readUInt32LE(at); at += 4;
    check(!(special & 1), 'RO bootstrap TIPC reply unexpectedly contains a PID');
    for (let index = 0; index < (special >>> 1 & 15); index++, at += 4)
      copies.push(raw.readUInt32LE(at));
    for (let index = 0; index < (special >>> 5 & 15); index++, at += 4)
      moves.push(raw.readUInt32LE(at));
  }
  return {result: raw.readUInt32LE(at), copies, moves,
    raw: raw.subarray(0, 64).toString('hex')};
}

async function readFiles(memory, session) {
  if (memory.artifacts?.ring && memory.artifacts?.notifier &&
      memory.artifacts?.rootProof)
    return {ring: memory.artifacts.ring,
      notifier: memory.artifacts.notifier,
      rootProof: memory.artifacts.rootProof};
  const directory = __dirname;
  const read = file => fs.readFile(file).then(JSON.parse);
  return {
    ring: await read(path.join(directory, session + '-thread-ring.json')),
    notifier: await read(path.join(directory, session + '-notifier-proof.json')),
    rootProof: await read(path.join(directory, 'root/current-root.json')),
  };
}

async function execute(context, state, request) {
  const {s, live, report, save} = context;
  const retained = report.retainedMemory, layout = request.layout;
  const evidence = await readFiles(context, live.session);
  check(evidence.ring.session === live.session && evidence.ring.nodes.length === 7 &&
    evidence.notifier.session === live.session && evidence.notifier.report === context.file &&
    evidence.rootProof.session === live.session && evidence.rootProof.report === context.file,
  'RO bootstrap evidence belongs to another session');

  const domain = require('../app/domain.cjs');
  if (!state.inspectionDomain) {
    state.inspectionDomain = await domain.openDomain(s,
      'RO pivot: owned inspection domain');
    await save();
  }
  const verified = {
    threadId: {offset: 0x15847c,
      bytes: 'e00f1ff8a10400d4e20340f9410000f9ff430091c0035fd6'},
    cancel: require('../app/worker.cjs').cancelCode,
    eventClear: {offset: 0x1583bc,
      bytes: '410200d4c0035fd6'},
    eventSignal: {offset: 0x1583b4,
      bytes: '210200d4c0035fd6'},
    wait: {offset: 0x1583fc,
      bytes: 'e00f1ff8010300d4e20340f9410000b9ff430091c0035fd6'},
  };
  for (const [name, item] of Object.entries(verified))
    await s.verifyCode(item, 'RO bootstrap ' + name);

  const base = s.base;
  const geometry = {stateBase: base + 0x2200000,
    tableBase: base + 0x2201000, packetBase: base + 0x2220000,
    packetLimit: base + 0x23e0000};
  const started = performance.now(), timing = {};
  const plan = buildBootstrapPlan({sdk: live.sdk,
    code: require('../app/thread-code.json').functions,
    ...geometry, candidateHandle: context.candidateHandle, retained, layout,
    inspection: state.inspectionDomain, rootProof: evidence.rootProof,
    notifier: evidence.notifier, notifierHandle: state.notifiers[0],
    nodes: evidence.ring.nodes,
    offsets: Object.fromEntries(Object.entries(verified).map(
      ([name, item]) => [name, item.offset]))});
  timing.planMs = performance.now() - started;
  state.bootstrap = {pending: true, started: new Date().toISOString(),
    packetBytes: plan.packetBytes, operations: plan.operations,
    steps: plan.steps};
  await save();
  try {
    const packetUpload = await require('../app/native-worker.cjs').writePackedPages(
      s, plan.packetBase, plan.image);
    timing.packetUploadMs = performance.now() - started;
    const synchronous = require('../app/synchronous.cjs');
    const prepared = await synchronous.prepareResidentVM(s,
      {program: plan.program, stateBase: geometry.stateBase,
        tableBase: geometry.tableBase, tableLimit: geometry.packetBase},
      live.session + '-ro-bootstrap');
    timing.preparedMs = performance.now() - started;
    const result = await synchronous.runResidentVM(s, prepared);
    timing.executedMs = performance.now() - started;
    const stateBytes = Buffer.from(result.stateHex, 'hex');
    const status = stateBytes.readUInt32LE(plan.state.status);
    check(status === 1 && result.terminal === 'success' && result.result === 1n,
      'RO bootstrap graph failed: ' + JSON.stringify({status,
        terminal: result.terminal, result: result.result.toString()}));
    state.eventCode ||= {};
    state.eventCode['event-clear'] = verified.eventClear;
    state.eventCode['event-signal'] = verified.eventSignal;

    const ranges = [
      {name: 'loader-handle', address: plan.slots.loaderHandle, bytes: 4},
      ...plan.slots.exportedHandles.map((address, index) =>
        ({name: 'exported-' + index, address, bytes: 4})),
      {name: 'pm-shell-handle', address: plan.slots.pmShellHandle, bytes: 4},
      ...plan.slots.workerIdOutputs.map((address, index) =>
        ({name: 'worker-id-' + index, address, bytes: 8})),
      ...Object.entries(plan.snapshots).map(([name, address]) => ({name, address,
        bytes: name.includes('Entry') ? 0x30 :
          name.includes('Domain') ? 0x20 : name === 'nodeBytes' ?
            Math.max(...evidence.ring.nodes.map(node => node.address)) -
              plan.firstNode + 0x1c0 : name === 'notifierBackend' ? 16 : 0x40})),
      {name: 'copy-root-packet', address: plan.packets.copyRoot, bytes: 256},
      ...plan.packets.exports.map((address, index) =>
        ({name: 'export-packet-' + index, address, bytes: 256})),
      {name: 'sm-packet', address: plan.packets.sm, bytes: 256},
      {name: 'pm-identity-packet', address: plan.packets.pmIdentity, bytes: 256},
    ];
    const captured = [];
    for (let first = 0; first < ranges.length; first += 32)
      captured.push(...await s.readOwnedMany(ranges.slice(first, first + 32)
        .map(({address, bytes}) => ({address, bytes}))));
    const output = Object.fromEntries(ranges.map((range, index) =>
      [range.name, captured[index]]));
    timing.gatheredMs = performance.now() - started;

    const loaderReply = domainWire.response(output['copy-root-packet']);
    check(!loaderReply.result && loaderReply.moves.length === 1 &&
      !loaderReply.copies.length, 'RO bootstrap Loader copy reply differs');
    const loaderHandle = loaderReply.moves[0];
    check(output['loader-handle'].readUInt32LE() === loaderHandle,
      'RO bootstrap Loader handle slot differs');
    const exported = plan.packets.exports.map((_, index) => {
      const reply = response(output['export-packet-' + index]);
      check(!reply.result && reply.copies.length === 1 && !reply.moves.length,
        'RO bootstrap export reply differs at ' + index);
      const handle = reply.copies[0];
      check(output['exported-' + index].readUInt32LE() === handle,
        'RO bootstrap exported handle slot differs at ' + index);
      return handle;
    });
    const smReply = tipcReply(output['sm-packet']);
    check(!smReply.result && !smReply.copies.length && smReply.moves.length === 1,
      'RO bootstrap pm:shell lookup differs');
    const pmShell = smReply.moves[0];
    check(output['pm-shell-handle'].readUInt32LE() === pmShell,
      'RO bootstrap pm:shell handle slot differs');
    const program = response(output['pm-identity-packet']);
    check(!program.result, 'RO bootstrap PM identity query failed');
    const handles = [loaderHandle, ...exported, pmShell];
    check(new Set(handles).size === handles.length && handles.every(handle =>
      Number.isInteger(handle) && handle > 0 && handle < 0xffff8000 &&
      !s.handles.has(handle)), 'RO bootstrap returned duplicate or owned handles');
    handles.forEach(handle => s.handles.add(handle));

    const ownEntry = output.ownEntry, targetEntry = output.targetEntry;
    const ownObjectAddress = Number(ownEntry.readBigUInt64LE(0x20));
    const targetObjectAddress = Number(targetEntry.readBigUInt64LE(0x20));
    const loaderProof = {session: live.session, report: context.file,
      owned: state.inspectionDomain, ownEntry: plan.ownEntryAddress,
      ownDomain: Number(ownEntry.readBigUInt64LE(0x18)),
      ownObject: ownObjectAddress, targetEntry: layout.target.entry,
      targetDomain: Number(targetEntry.readBigUInt64LE(0x18)),
      targetObject: targetObjectAddress, manager: layout.manager,
      table: layout.table, count: layout.count,
      original: ownEntry.toString('hex'), target: targetEntry.toString('hex'),
      ownBefore: output.ownObject.toString('hex'),
      targetBefore: output.targetObject.toString('hex'),
      restored: true, copy: {handle: loaderHandle,
        domainHandle: state.inspectionDomain.handle, object: state.inspectionDomain.root},
      ownReferences: output.ownAfter.readUInt32LE(0x38),
      targetReferences: output.targetAfter.readUInt32LE(0x38),
      verified: true, fused: true};
    const loaderFile = path.join(__dirname,
      live.session + '-loader-root-copy.json');
    await fs.writeFile(loaderFile, JSON.stringify(loaderProof, null, 2) + '\n',
      {mode: 0o600});
    state.domainCopies ||= [];
    state.domainCopies.push({at: new Date().toISOString(), handle: loaderHandle,
      domainHandle: state.inspectionDomain.handle,
      object: state.inspectionDomain.root, bootstrap: true});

    const workers = evidence.ring.nodes.map((node, index) => ({
      address: node.address, sourceHandle: node.handle, id: node.id,
      entry: node.entry, handle: exported[index]}));
    const workerFile = path.join(__dirname, live.session + '-api-workers.json');
    workers.forEach(worker => {worker.proof = workerFile;});
    const serviceManager = {role: 'service-manager', sourceHandle: layout.smHandle,
      handle: exported[7]};
    const eventWrite = {role: 'event-write',
      sourceHandle: output.notifierBackend.readUInt32LE(8), handle: exported[8]};
    const identities = workers.map((worker, index) => ({
      at: new Date().toISOString(), operation: 'thread-id', handle: worker.handle,
      result: 0, value: output['worker-id-' + index].readBigUInt64LE().toString(),
      batch: true, bootstrap: true}));
    const workerProof = {session: live.session, workers,
      batch: {kind: 'resident-ro-bootstrap', completion: {
        handles: exported.map((handle, index) => ({sourceHandle:
          index < 7 ? workers[index].sourceHandle :
            index === 7 ? layout.smHandle : eventWrite.sourceHandle, handle})),
        notifierRestored: true, pointerRestored: true,
        packetBytes: plan.packetBytes, packetOperations: plan.operations}},
      exports: {serviceManager, eventWrite}, identities,
      cancellation: workers.map(worker => ({handle: worker.handle, result: 0}))};
    await fs.writeFile(workerFile, JSON.stringify(workerProof, null, 2) + '\n',
      {mode: 0o600});
    state.events.push(...workers.map(worker => ({handle: worker.handle,
      operation: 'ro-bootstrap-worker', sourceHandle: worker.sourceHandle})),
    {handle: serviceManager.handle, operation: 'ro-bootstrap-service-manager',
      sourceHandle: serviceManager.sourceHandle},
    {handle: eventWrite.handle, operation: 'ro-bootstrap-event-write',
      sourceHandle: eventWrite.sourceHandle});
    const {count} = require('./activity.cjs');
    count(state, 'thread-id', identities.length);
    count(state, 'bootstrap-cancellation', workerProof.cancellation.length);
    state.apiWorkers = workers;

    const smFile = path.join(__dirname, live.session + '-sm-' +
      layout.smAddress.toString(16) + '-pm-shell.json');
    const smProof = {session: live.session, report: context.file,
      address: layout.smAddress, sourceHandle: layout.smHandle,
      export: {...serviceManager, proof: workerFile, batched: true},
      service: {transport: 0, result: smReply.result, copies: smReply.copies,
        moves: smReply.moves, raw: smReply.raw},
      program: {transport: 0, result: program.result,
        canonicalResult: program.canonicalResult,
        copies: program.copies, moves: program.moves,
        hex: program.data.toString('hex')}, fused: true};
    await fs.writeFile(smFile, JSON.stringify(smProof, null, 2) + '\n',
      {mode: 0o600});
    await fs.writeFile(path.join(__dirname, live.session + '-sm-proof.json'),
      JSON.stringify(smProof, null, 2) + '\n', {mode: 0o600});
    state.services ||= [];
    state.services.push({name: 'pm:shell', handle: pmShell,
      sm: serviceManager.handle});

    const gateFile = path.join(__dirname, live.session + '-gate-event.json');
    const gateProof = {session: live.session, report: context.file,
      sourceHandle: evidence.notifier.handle,
      read: evidence.notifier.event.handle, write: eventWrite.handle,
      export: {proof: workerFile, batched: true,
        sourceHandle: eventWrite.sourceHandle}, calls: [
        {operation: 'event-clear', result: 0},
        {operation: 'wait-zero', result: 0xea01},
        {operation: 'event-signal', result: 0},
        {operation: 'wait-zero', result: 0},
        {operation: 'event-clear', result: 0},
        {operation: 'wait-zero', result: 0xea01},
      ], verified: true, fused: true};
    await fs.writeFile(gateFile, JSON.stringify(gateProof, null, 2) + '\n',
      {mode: 0o600});

    Object.assign(context.artifacts ||= {}, {loader: loaderProof,
      workers: workerProof, sm: smProof, event: gateProof});

    state.bootstrap = {...state.bootstrap, pending: false,
      finished: new Date().toISOString(), status, terminal: result.terminal,
      frameBytes: prepared.bytes, tableBytes: prepared.vm.tableBytes,
      packetUpload, loaderHandle, workerHandles: workers.map(worker => worker.handle),
      serviceManager: serviceManager.handle, pmShell, eventWrite: eventWrite.handle,
      timing: {...timing, totalMs: performance.now() - started},
      files: {loader: loaderFile, workers: workerFile, sm: smFile, event: gateFile}};
    await save();
    return state.bootstrap;
  } catch (error) {
    state.bootstrap = {...state.bootstrap, pending: false,
      failed: new Date().toISOString(), error: error.stack,
      timing: {...timing, totalMs: performance.now() - started}};
    await save();
    throw error;
  }
}

module.exports = {execute};
