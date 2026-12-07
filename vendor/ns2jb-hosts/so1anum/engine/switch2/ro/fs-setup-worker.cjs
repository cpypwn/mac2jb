const fs = require('node:fs/promises');
const path = require('node:path');
const {performance} = require('node:perf_hooks');
const {response} = require('../../shared/ipc.cjs');
const {buildFsBootstrapPlan} = require('./fs-bootstrap-plan.cjs');

const check = (ok, message) => {if (!ok) throw Error(message);};

async function execute(context, state) {
  const {s, live, report, save} = context;
  const retained = report.retainedMemory;
  const root = report.ownedRoot, rootHandle = root?.clones?.[0];

  const base = s.base;
  const geometry = {
    stateBase: base + 0x2200000,
    tableBase: base + 0x2201000,
    layoutPacketBase: base + 0x2220000,
    setupPacketBase: base + 0x22a0000,
    packetLimit: base + 0x23e0000,
  };

  const started = performance.now();
  const timing = {};
  const plan = buildFsBootstrapPlan({sdk: live.sdk,
    fsSdk: retained.allocatorLayout.sdk,
    code: require('../app/thread-code.json').functions,
    stateBase: geometry.stateBase,
    layoutPacketBase: geometry.layoutPacketBase,
    setupPacketBase: geometry.setupPacketBase,
    packetLimit: geometry.packetLimit, candidateHandle: context.candidateHandle,
    retained, rootHandle});

  timing.planMs = performance.now() - started;
  state.fsSetup = {pending: true, started: new Date().toISOString(),
    rootHandle, packetBytes: plan.packetBytes,
    operations: plan.operations, blocks: Object.keys(plan.program.blocks).length};
  await save();

  try {
    const packetUpload = [];

    for (const image of plan.images)
      packetUpload.push({kind: image.kind,
        ...await require('../app/native-worker.cjs').writePackedPages(
          s, image.address, image.bytes)});
    timing.packetUploadMs = performance.now() - started;
    const synchronous = require('../app/synchronous.cjs');
    const prepared = await synchronous.prepareResidentVM(s,
      {program: plan.program, stateBase: geometry.stateBase,
        tableBase: geometry.tableBase, tableLimit: geometry.layoutPacketBase},
      live.session + '-fs-bootstrap');

    timing.preparedMs = performance.now() - started;
    const result = await synchronous.runResidentVM(s, prepared);

    timing.executedMs = performance.now() - started;
    const stateBytes = Buffer.from(result.stateHex, 'hex');
    const layoutStatus = stateBytes.readUInt32LE(plan.state.layout.status);
    const status = stateBytes.readUInt32LE(plan.state.setup.status);

    state.fsSetup.execution = {layoutStatus, status, terminal: result.terminal,
      result: result.result.toString(), rowResultCount: result.rowResults.length,
      ...(status === 1 ? {} : {visits: result.visits,
        rowResults: result.rowResults})};
    await save();
    check(layoutStatus === 1 && status === 1 &&
      result.terminal === 'f:success' && result.result === 1n,
      'Fused FS bootstrap failed: ' + JSON.stringify({layoutStatus, status,
        terminal: result.terminal, result: result.result.toString()}));

    const setupPlan = plan.setup;
    const layoutPlan = plan.layout;
    const ranges = [
      ...Object.entries(layoutPlan.slots).map(([name, address]) =>
        ({name: 'layout-slot:' + name, address, bytes: 8})),
      {name: 'layout-manager-bytes', address: layoutPlan.buffers.managerBytes, bytes: 0x20},
      {name: 'layout-target-entry', address: layoutPlan.buffers.tableBytes + 0x180, bytes: 0x30},
      {name: 'layout-target-domain', address: layoutPlan.buffers.targetDomainBytes, bytes: 0x20},
      {name: 'layout-target-object', address: layoutPlan.buffers.targetObjectBytes, bytes: 0x40},
      {name: 'layout-thread-probe', address: layoutPlan.buffers.threadProbe, bytes: 0x20},
      {name: 'layout-sm-probe', address: layoutPlan.buffers.smProbe, bytes: 0x14},
      {name: 'layout-thread-group', address: layoutPlan.buffers.groupBytes,
        bytes: layoutPlan.groupBytes},
      ...Object.entries(setupPlan.slots).map(([name, address]) =>
        ({name: 'slot:' + name, address, bytes: name.endsWith('Handle') ? 4 : 8})),
      ...Object.entries(setupPlan.snapshots).map(([name, item]) =>
        ({name: 'snapshot:' + name, ...item})),
      {name: 'event-packet', address: setupPlan.eventPacket, bytes: 256},
    ];
    const captured = [];

    for (let first = 0; first < ranges.length; first += 32)
      captured.push(...await s.readOwnedMany(ranges.slice(first, first + 32)
        .map(({address, bytes}) => ({address, bytes}))));
    const outputs = Object.fromEntries(ranges.map((range, index) =>
      [range.name, captured[index]]));

    timing.gatheredMs = performance.now() - started;
    const layoutSlot = name => outputs['layout-slot:' + name];
    const slot = name => outputs['slot:' + name];
    const snapshot = name => outputs['snapshot:' + name];
    const number64 = name => Number(slot(name).readBigUInt64LE());
    const number32 = name => slot(name).readUInt32LE();
    const layoutNumber = name => Number(layoutSlot(name).readBigUInt64LE());

    const shift = layoutNumber('shift');
    const sdk = retained.allocatorLayout.sdk;
    const rootVptr = layoutNumber('rootVptr');
    const manager = layoutNumber('manager');
    const table = layoutNumber('table');
    const heapLow = layoutNumber('heapLow');
    const heapHigh = layoutNumber('heapHigh');
    const dataLow = layoutNumber('dataLow');
    const dataHigh = layoutNumber('dataHigh');
    const target = {entry: layoutNumber('targetEntry'),
      domain: layoutNumber('targetDomain'), object: layoutNumber('targetObject')};
    const threadSentinel = layoutNumber('threadSentinel');
    const threadFirst = layoutNumber('threadFirst');
    const threadCount = layoutNumber('threadCount');
    const smAddress = layoutNumber('smAddress');
    const smHandle = layoutNumber('smHandle');

    check([0, 0x2000].includes(shift) &&
      rootVptr === sdk - (0xf38be0 + shift) &&
      manager === sdk - (0x110f18 + shift) &&
      table === sdk - (0xda458 + shift) &&
      heapLow === sdk - (0x711000 + shift) &&
      heapHigh === heapLow + 0x600000 &&
      dataLow === sdk - (0x200000 + shift) &&
      dataHigh === sdk &&
      target.entry === table + 0x180 &&
      target.domain === sdk - (0xdb008 + shift) &&
      threadSentinel === sdk + 0x830 + shift &&
      smAddress === sdk + 0x12a0 + shift,
    'Fused FS bootstrap returned inconsistent layout slots');

    const threadNode = require('./layout.cjs').threadNode;
    const groupStart = layoutNumber('groupStart');
    const directionWord = layoutSlot('groupDirection').readBigUInt64LE();
    const direction = directionWord === 1n ? 1 :
      directionWord === 0xffffffffffffffffn ? -1 : 0;

    check(direction,
      'Fused FS bootstrap returned an invalid thread direction');
    const group = outputs['layout-thread-group'];
    const nodes = Array.from({length: 7}, (_, index) => {
      const physical = direction < 0 ? 6 - index : index;
      const address = groupStart + physical * 0x1c0;

      return threadNode(group.subarray(physical * 0x1c0,
        (physical + 1) * 0x1c0), address);
    });

    check(nodes.every((node, index) => node.state === 3 && node.size === 0xc000 &&
      node.argument === 0 && node.entry === nodes[0].entry && node.handle > 0 &&
      node.id > 0 && (index === 6 || node.next === nodes[index + 1].address)) &&
      new Set(nodes.map(node => node.handle)).size === 7 &&
      new Set(nodes.map(node => node.id)).size === 7,
    'Fused FS bootstrap API-worker group differs');

    const layout = {session: live.session, report: context.file, sdk,
      sdkGap: sdk - rootVptr, loaderVtableShift: shift, rootVptr,
      probeRange: {address: sdk - 0xde000, length: 0x4000},
      dataRange: {address: dataLow, length: dataHigh - dataLow},
      heapRange: {address: heapLow, length: heapHigh - heapLow},
      domains: [{address: target.domain, manager}], manager, table, count: 0x4000,
      target, holderVptr: rootVptr - 0x7d78, slots: manager + 0xd48,
      waiters: Array.from({length: 7}, (_, index) => manager + 0x410 + index * 0x110),
      threadSentinel, threadDataShift: shift, threadFirst, threadCount,
      smAddress, smDataShift: shift, smHandle,
      discovery: 'resident exact 23.0.1 layout candidates with structural checks',
      sdkDataDiscovery: {strategy: 'resident-selected-layout', shift},
    };
    const layoutFile = path.join(__dirname, live.session + '-layout.json');

    await fs.writeFile(layoutFile, JSON.stringify(layout, null, 2) + '\n', {mode: 0o600});
    const ringFile = path.join(__dirname, live.session + '-thread-ring.json');

    const ringProof = {session: live.session, sdk,
      sentinel: threadSentinel, declaredCount: threadCount,
      discovery: 'resident bounded-ring plus contiguous-seven',
      visited: [threadFirst, layoutNumber('threadCandidate')], nodes};

    await fs.writeFile(ringFile, JSON.stringify(ringProof, null, 2) + '\n',
      {mode: 0o600});
    check(number64('pointerReadback') === retained.pointer,
      'Fused FS setup did not restore the retained pointer');
    const eventReply = response(outputs['event-packet']);

    check(!eventReply.result && eventReply.copies.length === 1 &&
      !eventReply.moves.length && eventReply.copies[0] === number32('eventHandle'),
    'Fused FS setup did not return one notifier event');
    const eventHandle = eventReply.copies[0];
    const notifierHandle = number32('notifierHandle');

    check(notifierHandle > 0 && eventHandle > 0 &&
      !s.handles.has(notifierHandle) && !s.handles.has(eventHandle) &&
      notifierHandle !== eventHandle,
    'Fused FS setup returned duplicate owned handles');
    s.handles.add(notifierHandle);
    s.handles.add(eventHandle);
    state.notifiers.push(notifierHandle);
    state.events.push({handle: eventHandle, operation: 'fused-fs-setup'});
    state.fsSetup.eventHandle = eventHandle;
    await save();

    const rootObject = number64('rootObject');
    const ncaObject = number64('ncaObject');
    const saveObject = number64('saveObject');

    const rootBefore = snapshot('root-final');
    const ncaBefore = snapshot('nca-before');
    const saveBefore = snapshot('save-before');
    const callerPid = rootBefore.readBigUInt64LE(0x30);

    const rootDirectory = path.join(__dirname, 'root');

    await fs.mkdir(rootDirectory, {recursive: true});
    const rootFile = path.join(rootDirectory,
      live.session + '-root-' + Date.now() + '.json');
    const rootEvidence = {
      session: live.session, report: context.file, rootHandle,
      started: state.fsSetup.started, finished: new Date().toISOString(),
      discovery: 'fused owned domain IDs', apply: true,
      corruptionCountBefore: retained.corruptionCount,
      callerPid: callerPid.toString(), rootAddress: rootObject,
      location: {
        locator: {source: rootHandle, root: number32('rootId'), fused: true},
        address: number64('rootEntryAddress'),
        entry: snapshot('root-entry-bytes').toString('hex'),
        owner: number64('rootOwner'), object: rootObject,
      },
      challenge: {before: snapshot('root-before').toString('hex'),
        after: snapshot('root-challenged').toString('hex')},
      matches: [{address: rootObject, hex: rootBefore.toString('hex')}],
      cloneIdentityVerified: true,
      fields: [
        {name: 'root', address: rootObject + 0x30,
          before: callerPid.toString(), object: rootObject,
          objectHex: rootBefore.toString('hex')},
        {name: 'nca', address: ncaObject + 0x20,
          before: ncaBefore.readBigUInt64LE(0x20).toString(), object: ncaObject,
          objectHex: ncaBefore.toString('hex'),
          chain: [{address: rootObject + 0x10, offset: 0x10, target: ncaObject}]},
        {name: 'save', address: saveObject + 0x28,
          before: saveBefore.readBigUInt64LE(0x28).toString(), object: saveObject,
          objectHex: saveBefore.toString('hex'),
          chain: [{address: rootObject + 0x20, offset: 0x20, target: saveObject}]},
      ],
      writes: [
        {name: 'root', address: rootObject + 0x30,
          before: callerPid.toString(), replacement: '1', verified: true},
        {name: 'nca', address: ncaObject + 0x20,
          before: ncaBefore.readBigUInt64LE(0x20).toString(), replacement: '1', verified: true},
        {name: 'save', address: saveObject + 0x28,
          before: saveBefore.readBigUInt64LE(0x28).toString(), replacement: '1', verified: true},
      ],
      pidReadbackVerified: true, cloneChallengeRestored: true,
      success: true, fused: true,
    };

    await fs.writeFile(rootFile, JSON.stringify(rootEvidence, null, 2) + '\n',
      {mode: 0o600});
    const currentRoot = {
      session: live.session, report: context.file, proof: rootFile, rootHandle,
      rootAddress: rootObject, callerPid: callerPid.toString(), pid: 1,
      fields: rootEvidence.fields.map(({name, address}) => ({name, address})),
      bisAccessVerified: false};

    await fs.writeFile(path.join(rootDirectory, 'current-root.json'),
      JSON.stringify(currentRoot, null, 2) + '\n', {mode: 0o600});

    const notifierObject = number64('notifierObject');
    const notifierBefore = snapshot('notifier-final');
    const backend = snapshot('notifier-backend');
    const backendAddress = notifierBefore.readBigUInt64LE(8);

    const notifierProof = {
      session: live.session, report: context.file,
      discovery: 'fused owned domain ID',
      location: {root: number32('notifierId'),
        address: number64('notifierEntryAddress'),
        entry: snapshot('notifier-entry-bytes').toString('hex'),
        owner: number64('notifierOwner'), object: notifierObject},
      challenge: {before: snapshot('notifier-before').toString('hex'),
        after: snapshot('notifier-challenged').toString('hex')},
      E: notifierObject, B: Number(backendAddress),
      handleField: Number(backendAddress) + 0x24,
      handle: backend.readUInt32LE(0x24),
      event: {at: new Date().toISOString(), handle: eventHandle},
      backend: backend.toString('hex'), identityVerified: true, fused: true,
    };

    const notifierFile = path.join(__dirname,
      live.session + '-notifier-proof.json');

    await fs.writeFile(notifierFile, JSON.stringify(notifierProof, null, 2) + '\n',
      {mode: 0o600});

    Object.assign(context.artifacts ||= {}, {layout, ring: ringProof,
      rootProof: currentRoot, notifier: notifierProof});

    (root.referenceChanges ||= []).push({at: new Date().toISOString(),
      before: 1, after: 2, restored: 1, fused: true});
    state.fsSetup = {...state.fsSetup, pending: false,
      finished: new Date().toISOString(), layoutStatus, status,
      terminal: result.terminal, layoutFile, ringFile,
      notifierHandle, eventHandle, rootAddress: rootObject, notifierAddress: notifierObject,
      frameBytes: prepared.bytes, tableBytes: prepared.vm.tableBytes,
      packetUpload,
      timing: {...timing, totalMs: performance.now() - started},
      rootProof: rootFile, notifierProof: notifierFile};
    await save();

    return state.fsSetup;
  } catch (error) {
    state.fsSetup = {...state.fsSetup, pending: false,
      failed: new Date().toISOString(), error: error.stack,
      timing: {...timing, totalMs: performance.now() - started}};
    await save();

    throw error;
  }
}

module.exports = {execute};
