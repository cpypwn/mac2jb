// These exercise host bytes and TCP only. Console execution is tested on hardware.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {once} = require('node:events');

const {Connection, parseHello, MAGIC} = require('./engine/lib/connection.cjs');
const {packet} = require('./engine/shared/ipc.cjs');
const {NativeClient, callRecord, requestPacket, parseResponse, stopPacket, REQUEST_MAGIC,
  REQUEST_HEADER_BYTES, MAX_CALLS, DATA_OFFSET, RESULT_BYTES, OUTPUT_OFFSET,
  MAX_DATA_BYTES, OUTPUT_BYTES, callOffset,
  LEGACY_REQUEST_BYTES, LEGACY_DATA_OFFSET, LEGACY_OUTPUT_OFFSET,
  LEGACY_RESPONSE_BYTES} = require('./engine/lib/native.cjs');
const threadCode = require('./engine/switch2/app/thread-code.json').functions;
const {buildVMProgram, RESULT_OFFSET: VM_RESULT_OFFSET,
  ROW_BYTES: VM_ROW_BYTES} =
  require('./engine/shared/vm-program.cjs');
const {runVMProgram} = require('./test/vm-program-simulator.cjs');
const {buildVMFrame} = require('./engine/shared/vm-frame.cjs');
const {buildResidentCore, lowerResidentProgram} =
  require('./engine/shared/resident-vm.cjs');
const {buildPromotionPlan} = require('./engine/switch2/retained/promotion-plan.cjs');
const {buildProgram: buildStage2WorkerProgram} =
  require('./engine/switch2/memory/stage2-worker-pool.cjs');
const {BCAT_ALLOCATION_BYTES, BACKGROUND_STATES, knownBackground,
  backgroundStateForProfile, oppositeBackgroundDelta,
  classifyBackgroundTransition} =
  require('./engine/switch2/memory/stage2-background-state.cjs');
const {entryStatesForTemporaryMount, sampleEntryBaseline} =
  require('./engine/switch2/memory/stage2-entry-baseline.cjs');
const {transactionReachedSemanticVerification,
  semanticVerificationDelta,
  transactionUnchangedAfterPreCopyAbort,
  classifyReleasedPreCopyTransition} =
  require('./engine/switch2/memory/stage2-wave-evidence.cjs');
const stage2Reservation =
  require('./engine/switch2/memory/stage2-reservation-plan.cjs');
const {classify: classifyNativeLinkRefill} =
  require('./engine/switch2/memory/stage2-native-link-refill.cjs');
const {create: createTargetSaturation} =
  require('./engine/switch2/memory/stage2-target-saturation.cjs');
const {buildFastGatePlan, REQUEST_WAIT_NS, FRAME_LAYOUT} =
  require('./engine/switch2/ro/fast-gate-plan.cjs');
const {plan} = require('./engine/switch2/memory/signed-cache-plan.cjs');
const {allocatorNode} = require('./engine/switch2/retained/links.cjs');
const {classSpanStarts} =
  require('./engine/switch2/retained/cache-discovery.cjs');
const {allocatorHeader, PAGE_TO_SPAN_OFFSET, PAGE_CLASS_OFFSET} =
  require('./engine/switch2/memory/standard-allocator-state.cjs');
const {ownedPayload} = require('./engine/switch2/ro/file-common.cjs');
const {lowerWindow} = require('./engine/switch2/retained/lower-window.cjs');
const {build: buildFusedDiscoveryPlan} =
  require('./engine/switch2/retained/fused-discovery-plan.cjs');
const universalHeaders =
  require('./engine/switch2/retained/universal-header-table.cjs');
const {candidateProof} =
  require('./engine/switch2/memory/native-pool-proof.cjs');
const {qualifyObservations} =
  require('./engine/switch2/memory/stage2-native-link-discovery.cjs');
const {Memory} = require('./engine/switch2/tools/fs-memory.cjs');
const {prepareDumpDirectory} = require('./run.cjs');
const {serve} = require('./engine/lib/bridge.cjs');
const {request: rpcRequest} = require('./rpc.cjs');
const {previousScratch, discoverScratch} =
  require('./engine/switch2/cleanup-scratch.cjs');
const {registerScratchOwner, listScratchOwners, retireScratchOwner} =
  require('./engine/switch2/scratch-owners.cjs');
const {saveCapture} = require('./engine/switch2/retained/common.cjs');
const {sealHistory} = require('./engine/switch2/retained/lifecycle.cjs');
const {captureBytes} = require('./engine/switch2/memory/capture-bytes.cjs');
const {count: countNativeActivity} =
  require('./engine/switch2/ro/activity.cjs');
const fieldCopyMachine =
  require('./engine/switch2/memory/stage2-field-copy-machine.cjs');
const {RESIDENT_FRAME_OFFSET} =
  require('./engine/switch2/app/memory-layout.cjs');

const {isUtf8} = require('node:buffer');
const {verifyRawFrame, returnContext, expectedRawWords, RAW_FRAME_BYTES,
  RAW_CALL_SP_OFFSET, CALL4_AFTER_CALL} = require('./engine/shared/synchronous-call.cjs');
const {buildLegacyBatchExecutor, DONE_MAGIC, MAX_CALLS: LEGACY_MAX_CALLS} =
  require('./engine/lib/legacy-batch.cjs');

test('field-copy dirty banks are disjoint at their structural capacity', () => {
  const pages = fieldCopyMachine.DIRTY_BANK_PAGE_CAPACITY;
  const bytes = pages * 4096;
  const offsets = fieldCopyMachine.DIRTY_BANK_OFFSETS;

  assert.ok(fieldCopyMachine.RETAINED_COMMIT_DIRTY_BLOCKS <= pages);
  assert.ok(offsets.normalizationOutput + 16 <= offsets.waveOutcomes);
  assert.ok(offsets.waveOutcomes + 0x2000 <= offsets.transport);
  assert.ok(offsets.transport + pages * 8 <= offsets.request);
  assert.ok(offsets.request + bytes <= offsets.template);
  assert.ok(offsets.template + bytes <= offsets.limit);
  assert.equal(offsets.limit, RESIDENT_FRAME_OFFSET);
});

test('Stage-2 completion telemetry does not overlap reservation transports', () => {
  const transportEnd = stage2Reservation.STATE.transport +
    Math.max(...Object.values(stage2Reservation.TRANSPORT)) + 8;

  assert.ok(stage2Reservation.STATE.completionPollsMinimum <
    stage2Reservation.STATE.transport ||
    stage2Reservation.STATE.completionPollsMinimum >= transportEnd);
  assert.ok(stage2Reservation.STATE.beforeIntervalLowWater >= transportEnd);
  assert.equal(stage2Reservation.STATE.heldIntervalLowWater,
    stage2Reservation.STATE.beforeIntervalLowWater + 8);
});

test('Stage-2 extent pressure consumes 100 pages without changing phase', () => {
  const perPage = stage2Reservation.PAGE_OBJECTS;
  const pressure = stage2Reservation.EXTENT_PRESSURE_OBJECTS;

  assert.equal(stage2Reservation.SYNCHRONIZER_LOW_WATER_BYTES, 0x2fc0);
  for (let holes = 0; holes < perPage; holes++) {
    const freshObjects = pressure - holes;
    const freshPages = Math.ceil(freshObjects / perPage);
    const remainingHoles = freshPages * perPage - freshObjects;

    assert.equal(freshPages, 100);
    assert.equal(remainingHoles, holes);
  }
});

test('field-copy reservation anchors the first fresh class-2 page', () => {
  const perPage = stage2Reservation.PAGE_OBJECTS;
  const profile = stage2Reservation.TARGET_ADJACENT_SYNCHRONIZER;

  assert.equal(stage2Reservation.SYNCHRONIZER.permanentIndex, 255);
  assert.equal(stage2Reservation.SYNCHRONIZER.objects, 383);
  assert.equal(stage2Reservation.SYNCHRONIZER.lowWaterBytes, 0x2fc0);
  assert.equal(profile.permanentIndex, 127);
  assert.equal(profile.objects, 255);
  assert.equal(profile.lowWaterBytes, 0x1fc0);
  assert.equal(profile.retired.length, 254);
  assert.ok(!profile.retired.includes(profile.permanentIndex));

  for (let priorHoles = 0; priorHoles < perPage; priorHoles++) {
    const firstFreshStart = priorHoles;
    const firstFreshEnd = firstFreshStart + perPage - 1;

    assert.ok(profile.permanentIndex >= firstFreshStart);
    assert.ok(profile.permanentIndex <= firstFreshEnd);
    assert.equal(Math.floor(
      (profile.permanentIndex - priorHoles) / perPage), 0);
  }
});

test('production retained captures stay in memory without cumulative history', async () => {
  const state = {captureCount: 0, captures: []};
  const context = {label: 'host-test', captureFiles: false,
    save: async () => assert.fail('nonpersistent capture saved the report')};
  const firstBytes = Buffer.from('first');
  const first = await saveCapture(context, state, 0x1000, firstBytes,
    'bootstrap', false);

  assert.equal(first.id, 1);
  assert.equal(first.outputFile, undefined);
  assert.deepEqual(captureBytes(first), firstBytes);
  assert.equal(state.captures.length, 1);
  sealHistory(state);
  const secondBytes = Buffer.from('second');
  const second = await saveCapture(context, state, 0x2000, secondBytes,
    'retained-read', false);

  assert.equal(second.id, 2);
  assert.equal(second.outputFile, undefined);
  assert.deepEqual(captureBytes(second), secondBytes);
  assert.equal(state.captures, undefined);
  assert.equal(state.operationCount, 0);
  assert.equal(state.captureCount, 2);
});

test('completed native activity is summarized by counters', () => {
  const state = {};

  countNativeActivity(state, 'ipc');
  countNativeActivity(state, 'ipc', 3);
  countNativeActivity(state, 'loader-event-pulse');
  assert.deepEqual(state.activity, {ipc: 4, 'loader-event-pulse': 1});
});

test('generated universal signed-header table is shared and intact', () => {
  const full = universalHeaders.load(144827272, 0x28000);
  const demo = universalHeaders.load(144960616, 0x28000);

  assert.equal(full, demo);
  assert.equal(full.templates, 674);
  assert.equal(full.bytes.length,
    full.templates * universalHeaders.HEADER_TEMPLATE_BYTES);
  assert.equal(full.utf8.length, 9 * universalHeaders.UTF8_ROW_BYTES);
  assert.equal(crypto.createHash('sha256').update(full.bytes).digest('hex'),
    '60fe2052eeb6b9e7db3a18e3f5aa99776cdcf05f5e4fb0a4b9d031237a18b9f3');
  assert.equal(crypto.createHash('sha256').update(full.utf8).digest('hex'),
    '5e102063cdf62e7e926159dff951e05693a76759eadaf57358c86d158927c56f');
});

test('dynamic retained bootstrap lowers the complete two-phase graph', () => {
  const base = 0x1cffc5b000, sdk = 0x4010000000;
  const bucketPeriod = 0x28000;
  const plan = buildFusedDiscoveryPlan({
    sdk,
    code: threadCode,
    eventCode: require('./engine/switch2/app/event-code.json').functions,
    candidateHandle: 1,
    storageSize: 144827272,
    heapBase: 0,
    bootstrapOffset: 0,
    bucketPeriod,
    stateBase: base + 0x100000,
    packetBase: base + 0x200000,
    indexOutput: base + 0x210000,
    spanOutput: base + 0x220000,
    headerTable: base + 0x300000,
    headerRecords: 674,
    secondPayload: base + 0x400000,
    markerOffset: 0x340,
    phaseReadTemplate: base + 0x500000,
    phaseReadExpected: base + 0x510000,
    pausedFlag: base + 0x600000,
    continueFlag: base + 0x600100,
    activeHeader: Buffer.alloc(0x28),
    dynamicBootstrap: {
      poolTable: base + 0x700000,
      poolRecords: 4,
      templateTable: base + 0x300000,
      templateRecords: 674,
      utf8Table: base + 0x710000,
      utf8Accept: universalHeaders.UTF8_ACCEPT,
      sdkToHeapBase: 0x1234,
      pausedFlag2: base + 0x600200,
      continueFlag2: base + 0x600300,
      thirdPayload: base + 0x400800,
    },
  });
  const compiled = buildVMProgram({sdk,
    stateBase: base + 0x100000,
    tableBase: base + 0x180000,
    program: plan.program,
    code: threadCode});

  assert.equal(plan.image.length, 0x7000);
  const descriptorTable = plan.packetAddresses.spanDescriptorTable -
    plan.packetBase;
  const spanOutput = base + 0x220000;

  for (let index = 0; index < 39; index++) {
    const input = Buffer.alloc(16);

    input.writeBigUInt64LE(BigInt(bucketPeriod), 8);
    const expected = packet(0, input,
      {receive: [{address: spanOutput + index * bucketPeriod,
        size: bucketPeriod, mode: 1}]}).subarray(12, 20);
    const observed = plan.image.subarray(descriptorTable + index * 8,
      descriptorTable + (index + 1) * 8);

    assert.deepEqual(observed, expected);
  }
  assert.equal(plan.image.readUInt32LE(descriptorTable + 9 * 8 + 4),
    0xc0000005);
  assert.equal(plan.image.readUInt32LE(descriptorTable + 10 * 8 + 4),
    0xd0000005);
  assert.equal(plan.program.entry, 'wait-first-trigger');
  assert.equal(plan.program.prefix[0].name, 'transaction-entry-wait');
  assert.deepEqual(plan.program.prefix[0].args,
    [base + 0x600000, 2, 0, -1]);
  assert.equal(plan.program.blocks['wait-first-trigger'].zero,
    'start');
  assert.equal(plan.program.blocks['wait-first-trigger'].nonzero,
    'wait-first-trigger-sleep');
  assert.deepEqual(plan.program.blocks['wait-first-trigger'].test.args,
    [base + 0x600000, 1, 1, 1]);
  assert.equal(plan.program.blocks['wait-first-trigger-sleep'].zero,
    'wait-first-trigger');
  assert.equal(plan.program.blocks['wait-first-trigger-sleep'].nonzero,
    'wait-first-trigger');
  assert.equal(plan.program.blocks.start.zero, 'pool-read-prepare');
  assert.equal(plan.program.blocks.start.nonzero, 'cancel');
  assert.ok(plan.program.blocks['pool-read-prepare']);
  assert.ok(plan.program.blocks['heap-header-template-init']);
  assert.equal(plan.program.blocks['heap-header-ready'].nonzero,
    'heap-wait-trigger');
  assert.deepEqual(plan.program.blocks['heap-header-ready'].prefix
    .slice(-1).map(call => call.name),
  ['heap-release-trigger-publish']);
  assert.deepEqual(plan.program.blocks['heap-header-ready'].prefix.at(-1).args,
    [base + 0x600100, 1, 0, 1]);
  assert.equal(plan.program.blocks['heap-wait-trigger'].zero,
    'heap-trigger-ready');
  assert.equal(plan.program.blocks['heap-wait-trigger'].nonzero,
    'heap-wait-trigger-sleep');
  assert.ok(plan.program.blocks['dynamic-header-install']);
  assert.ok(plan.program.blocks['array-header-template-init']);
  assert.ok(plan.program.blocks['bootstrap-failure']);
  assert.ok(compiled.image.length > 0);
});

test('stale donor recovery recognizes only self-hashed ns2jb payloads', () => {
  const current = fs.readFileSync(path.join(__dirname, 'engine/switch2/ro/payload/main'));

  assert.equal(ownedPayload(current), true);
  const prior = Buffer.from(current);
  const text = prior.readUInt32LE(0x10), textSize = prior.readUInt32LE(0x18);

  prior[text + 4] ^= 1;
  crypto.createHash('sha256').update(prior.subarray(text, text + textSize)).digest().copy(prior, 0xa0);
  assert.equal(ownedPayload(prior), true);
  const damaged = Buffer.from(current);

  damaged[0x120] ^= 1;
  assert.equal(ownedPayload(damaged), false);
  assert.equal(ownedPayload(Buffer.from('NS2ROEXE')), false);
});

async function channel(t, timeout = 1000) {
  const server = net.createServer();

  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const incoming = once(server, 'connection');
  const peer = net.createConnection(server.address().port, '127.0.0.1');

  peer.on('error', () => {});
  const [socket] = await incoming;
  const connection = new Connection(socket, timeout);

  t.after(async () => {
    connection.close(); peer.destroy();
    await new Promise(resolve => server.close(resolve));
  });

  return {connection, peer};
}

test('fragmented and coalesced TCP records preserve every byte', async t => {
  const {connection, peer} = await channel(t);
  const expected = crypto.randomBytes(32784), tail = crypto.randomBytes(40);
  const pending = connection.read(expected.length);

  await assert.rejects(connection.read(1), /already pending/);
  peer.write(expected.subarray(0, 3));
  await new Promise(setImmediate);
  peer.write(expected.subarray(3, 113));
  await new Promise(setImmediate);
  peer.write(Buffer.concat([expected.subarray(113), tail]));
  assert.deepEqual(await pending, expected);
  assert.deepEqual(await connection.read(tail.length), tail);
});

test('a timeout permanently closes the connection', async t => {
  const {connection} = await channel(t, 25);

  await assert.rejects(connection.read(1), /timed out/);
  await assert.rejects(connection.read(1), /timed out/);
  await assert.rejects(connection.write(Buffer.from([1])), /timed out/);
});

test('a disconnect cannot turn a partial record into a reply', async t => {
  const {connection, peer} = await channel(t);
  const pending = connection.read(16);

  peer.end(Buffer.alloc(8));
  await assert.rejects(pending, /disconnected|closed/);
  await assert.rejects(connection.read(8), /disconnected|closed/);
});

test('held RPC client reaches the local bridge and reports request errors', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns2jb-rpc-test-'));

  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const native = {connection: {error: null}, calls: 7};
  const bridge = await serve(native);

  t.after(() => bridge.close());
  const file = path.join(root, 'connection.json');

  fs.writeFileSync(file, JSON.stringify({port: bridge.port}));
  assert.deepEqual(await rpcRequest(root, {command: 'status'}),
    {ready: true, calls: 7, heartbeatRequests: 0});
  await assert.rejects(rpcRequest(root, {command: 'missing'}),
    /Unknown bridge command/);
});

function hello(platform, protocol = 2) {
  const sdk = 0x4012300000, main = 0x3012300000;
  const values = [MAGIC, protocol, platform, 0x5012340000, 0x80000, main, sdk,
    main + 0x9c92f0, sdk + 0x5872f0, 0x5010100000, 0x5010100070,
    0, 0, 0, 0, 3925528160];
  const bytes = Buffer.alloc(128);

  values.forEach((value, index) => bytes.writeBigUInt64LE(BigInt(value), index * 8));

  return bytes;
}

test('console greeting binds the platform, protocol and bootstrap layout', () => {
  for (const platform of [2]) {
    const bytes = hello(platform);

    assert.equal(parseHello(bytes).platform, platform);
    assert.equal(parseHello(bytes).protocol, 2);
    assert.equal(parseHello(hello(platform, 1)).protocol, 1);
    assert.throws(() => parseHello(hello(1)), /console type/);
    bytes.writeBigUInt64LE(3n, 8);
    assert.throws(() => parseHello(bytes), /launcher protocol/);
    bytes.writeBigUInt64LE(2n, 8);
    bytes.writeBigUInt64LE(0x80001n, 32);
    assert.throws(() => parseHello(bytes), /bootstrap layout/);
  }
});

test('native records preserve all 64 bits', () => {
  const bytes = callRecord(0x4012300000, 0x100, [0xffffffffffffffffn, 0x8000000000000000n, 1, 0]);

  assert.equal(bytes.length, 40);
  assert.equal(bytes.readBigUInt64LE(), 0x4012300100n);
  assert.equal(bytes.readBigUInt64LE(8), 0xffffffffffffffffn);
  assert.equal(bytes.readBigUInt64LE(16), 0x8000000000000000n);
  assert.equal(callRecord(0x4012300000, 0, ['18446744073709551615', 0, 0, 0]).readBigUInt64LE(8),
    0xffffffffffffffffn);
});

test('native protocol batches compact records and returns only requested output', () => {
  const records = Array.from({length: MAX_CALLS}, (_, index) =>
    callRecord(0x4012300000, index * 4, [index, index + 1, index + 2, index + 3]));
  const data = crypto.randomBytes(73), packet = requestPacket(records, data, 91);

  assert.equal(packet.readBigUInt64LE(), BigInt(REQUEST_MAGIC));
  assert.equal(packet.readBigUInt64LE(8), BigInt(MAX_CALLS));
  assert.equal(packet.readBigUInt64LE(16), BigInt(data.length));
  assert.equal(packet.readBigUInt64LE(24), 91n);
  assert.deepEqual(packet.subarray(DATA_OFFSET, DATA_OFFSET + data.length), data);
  assert.deepEqual(packet.subarray(callOffset(data.length)), Buffer.concat(records));
  assert.equal(requestPacket(records.slice(0, 3)).length, REQUEST_HEADER_BYTES + 3 * 40);
  assert.equal(stopPacket().length, REQUEST_HEADER_BYTES);
  assert.equal(stopPacket().readBigUInt64LE(), BigInt(REQUEST_MAGIC));
  const resultOffset = Math.ceil(91 / 8) * 8;
  const response = Buffer.alloc(resultOffset + MAX_CALLS * 8, 0xa5);

  records.forEach((_, index) => response.writeBigUInt64LE(
    BigInt(index) << 48n | BigInt(index), resultOffset + index * 8));
  const parsed = parseResponse(response, records.length, 91);

  assert.equal(parsed.results.length, MAX_CALLS);
  assert.equal(parsed.results.at(-1),
    BigInt(MAX_CALLS - 1) << 48n | BigInt(MAX_CALLS - 1));
  assert.deepEqual(parsed.output, Buffer.alloc(91, 0xa5));
  assert.throws(() => parseResponse(Buffer.alloc(RESULT_BYTES), MAX_CALLS + 1, 0));
});

test('retained promotion compiles one guarded synchronous transaction', () => {
  const app = 0x5010000000, sdk = 0x4012300000;
  const array = 0x5312340000, before = Buffer.alloc(0x5a0);

  Buffer.from('010145460103c2817e7e7e7e7e7e7e', 'hex').copy(before);
  before.fill(1, 0x11, 0x14);
  const plan = buildPromotionPlan({sdk, code: threadCode,
    stateBase: app + 0x2200000,
    packetBase: app + 0x2220000, packetLimit: app + 0x23e0000,
    candidateHandle: 0x12345, bootstrapOffset: 0x3fe8000,
    array, owner: array - 0xc220, storageSize: 144827272,
    before, cacheShape: {kind: 'empty', clear: false}});
  const compiled = buildVMProgram({sdk, code: threadCode,
    stateBase: app + 0x2200000, tableBase: app + 0x2201000,
    program: plan.program});
  const built = buildVMFrame(app + 0x2100000, sdk, compiled, threadCode,
    {returnContext: app + 0x23e0000, returnValue: 0x5254504d});
  const resident = lowerResidentProgram({compiled, sdk, code: threadCode,
    base: app + 0x2201000, limit: app + 0x2220000,
    stateBase: app + 0x2200000});
  const residentCore = buildResidentCore({base: app + 0x2100000,
    limit: 0xd0000, sdk, code: threadCode,
    stateBase: app + 0x21d0000, tableBase: app + 0x21d1000,
    returnContext: app + 0x21ff000});

  assert.deepEqual(compiled.proof.terminals, ['success', 'failure']);
  assert.equal(compiled.proof.reusableBlocks, 0);
  assert.ok(plan.packetBase + plan.packetBytes <= app + 0x23e0000);
  assert.equal(built.proof.synchronousReturn.value, 0x5254504d);
  assert.ok(resident.rows >= compiled.proof.instructions &&
    resident.image.length < 0x1f000 && residentCore.frame.length < 0xd0000);
  assert.ok(plan.outputs.some(item => item.label === 'read-canonical-control:output'));
  assert.ok(plan.outputs.some(item => item.label === 'read-owner-after:output'));
  assert.ok(plan.program.blocks.failure.calls.some(item =>
    item.function === sdk + threadCode.store32.offset));
});

test('production Loader plan compiles at a hardware-observed alignment', () => {
  const app = 0x5babbb000, sdk = 0x66211ec000, area = app + 0x2100000;
  const fsBase = 0x5310000000, rowAddress = fsBase + 0x10000;
  const rowBytes = Buffer.alloc(0x88);
  rowBytes.writeBigUInt64LE(BigInt(fsBase + 0x2000));
  const row = {address: rowAddress, parent: rowAddress - 0x800, park: 0x19001,
    wait: 0x18001, receive: 0x18001, receiveResult: 1,
    request: fsBase + 0x18000,
    domain: fsBase + 0x20000, metadata: fsBase + 0x30000,
    raw: rowBytes.toString('hex')};
  const plan = buildFastGatePlan({sdk, code: threadCode,
    frameBase: area + FRAME_LAYOUT.gateOffset,
    frameLimit: FRAME_LAYOUT.gateLimit,
    packetBase: app + 0x100000, packetLimit: app + 0x900000,
    area, allocationEnd: app + 0x2400000, candidateHandle: 0x12001,
    retained: {canonical: true, zeroCountVerified: true, dataOffset: 0x4000,
      dataEntryOffset: 0x90, pointer: fsBase + 0x50000},
    layout: {count: 0x4000, table: fsBase + 0x100000,
      heapRange: {address: fsBase, length: 0x600000},
      target: {domain: row.domain}}, row, parent: row.parent,
    serverHandle: 0x13001,
    eventRead: 0x14000, eventWrite: 0x14001,
    eventSignalOffset: 0x158000, eventClearOffset: 0x158008,
    startGate: area, startWaitOffset: 0x158500,
    waitOffset: 0x1583fc, cancelOffset: 0x158414,
    apiWorkers: Array.from({length: 7}, (_, i) => ({handle: 0x15001 + i})),
    waiters: Array.from({length: 7}, (_, i) => row.parent - 3 * 0x110 + i * 0x110),
    donor: {entry: fsBase + 0x200000, domain: fsBase + 0x210000,
      object: fsBase + 0x220000, metadata: fsBase + 0x230000, vptr: fsBase + 0x240000},
    rootId: 9, targetTitle: '0x0400000000000037'});
  const compiled = buildVMProgram({sdk, code: threadCode,
    stateBase: plan.vm.stateBase, tableBase: plan.vm.tableBase,
    program: plan.program});
  const built = buildVMFrame(plan.frame.base, sdk, compiled, threadCode);

  assert.ok(built.frame.length <= plan.frame.limit);
  assert.ok(plan.packetPlan.base + plan.packetPlan.bytes <= plan.vm.stateBase);
  assert.ok(plan.vm.stateBase + compiled.state.length <= plan.vm.tableBase);
  assert.ok(plan.vm.tableBase + compiled.image.length <= plan.packetPlan.limit);
  assert.deepEqual(compiled.proof.terminals,
    ['success', 'failure-0', 'failure-1', 'failure-2', '$exhausted']);
  assert.equal(plan.program.prefix[0].args[0], area);
  assert.deepEqual(plan.progress.requests.map(item => item.value),
    [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual([plan.progress.swap, plan.progress.complete], [0x20, 0]);
  assert.equal(plan.progress.restore, undefined);
  assert.equal(plan.requestWaitNanoseconds, REQUEST_WAIT_NS);
  assert.equal(plan.codeId > 0, true);
  assert.equal(plan.firstCodeEntry > 0, true);
  assert.equal(plan.firstCodeEntryField > 0, true);
  assert.equal(plan.secondCodeEntryBefore > 0, true);
  assert.equal(plan.codeEntry > 0, true);
  assert.equal(plan.codeEntryField > 0, true);
  assert.ok(area + FRAME_LAYOUT.pmOffset + FRAME_LAYOUT.pmLimit <=
    area + FRAME_LAYOUT.gateOffset);
  assert.ok(plan.cancellation.receipt.destinations.length === 9);
  assert.deepEqual(plan.program.blocks['failure-2'].calls.at(-1).args.slice(0, 3),
    [area + 0x101, 3, 1]);
  assert.equal(plan.states.some(item =>
    item.name.endsWith(':cancel-workers') ||
    item.name.endsWith(':injection-pending')), false);
  assert.ok(plan.states.every(item =>
    typeof item.zero === 'string' && typeof item.nonzero === 'string'));
});


test('Stage-2 background accounting recognizes only ordinary and BCAT states', () => {
  assert.deepEqual(BACKGROUND_STATES, [0, -BCAT_ALLOCATION_BYTES]);
  assert.equal(backgroundStateForProfile('ordinary'), 0);
  assert.equal(backgroundStateForProfile('stable-bcat'),
    -BCAT_ALLOCATION_BYTES);
  assert.equal(backgroundStateForProfile('unknown'), null);
  assert.equal(knownBackground(-BCAT_ALLOCATION_BYTES), true);
  assert.equal(knownBackground(-0xc0), false);
  assert.equal(oppositeBackgroundDelta(0), -BCAT_ALLOCATION_BYTES);
  assert.equal(oppositeBackgroundDelta(-BCAT_ALLOCATION_BYTES),
    BCAT_ALLOCATION_BYTES);
  assert.throws(() => oppositeBackgroundDelta(-0xc0), /Unknown/);
  assert.deepEqual(classifyBackgroundTransition(0, -BCAT_ALLOCATION_BYTES), {
    previousBackgroundDelta: 0,
    backgroundDelta: -BCAT_ALLOCATION_BYTES,
    knownBackgroundTransition: true,
  });
  assert.deepEqual(classifyBackgroundTransition(-BCAT_ALLOCATION_BYTES,
    BCAT_ALLOCATION_BYTES), {
    previousBackgroundDelta: -BCAT_ALLOCATION_BYTES,
    backgroundDelta: 0,
    knownBackgroundTransition: true,
  });
  assert.equal(classifyBackgroundTransition(0, -0xc0)
    .knownBackgroundTransition, false);
});

test('native-link refill separates page release from exact BCAT transitions', () => {
  const expected = 0x260000;

  assert.deepEqual(classifyNativeLinkRefill(expected, expected, 0), {
    backgroundDelta: 0, backgroundChange: 0, released: 0,
  });
  assert.deepEqual(classifyNativeLinkRefill(expected, expected + 0x2000, 0), {
    backgroundDelta: 0, backgroundChange: 0, released: 0x2000,
  });
  assert.deepEqual(classifyNativeLinkRefill(expected,
    expected - BCAT_ALLOCATION_BYTES, 0), {
    backgroundDelta: -BCAT_ALLOCATION_BYTES,
    backgroundChange: -BCAT_ALLOCATION_BYTES, released: 0,
  });
  assert.deepEqual(classifyNativeLinkRefill(expected,
    expected - BCAT_ALLOCATION_BYTES + 0x2000, 0), {
    backgroundDelta: -BCAT_ALLOCATION_BYTES,
    backgroundChange: -BCAT_ALLOCATION_BYTES, released: 0x2000,
  });
  assert.deepEqual(classifyNativeLinkRefill(expected,
    expected + BCAT_ALLOCATION_BYTES, -BCAT_ALLOCATION_BYTES), {
    backgroundDelta: 0, backgroundChange: BCAT_ALLOCATION_BYTES, released: 0,
  });
  assert.equal(classifyNativeLinkRefill(expected, expected - 0xc0, 0), null);
});

test('target saturation rejects any drift between phase classification and roots', async () => {
  const ordinaryFree = 0x340000;

  for (const delta of [-BCAT_ALLOCATION_BYTES, -0xc0, 0x1000]) {
    const samples = [
      {stable: true, free: ordinaryFree},
      {stable: true, free: ordinaryFree + delta},
    ];
    const report = {};
    const saturation = createTargetSaturation({
      placement: {settledMemory: async () => samples.shift()},
      report,
      save: async () => {},
      ordinaryPhaseFree: ordinaryFree,
    });

    await saturation.prepare();
    await assert.rejects(saturation.conditionPhase(), error => {
      assert.equal(error.message,
        'Allocator activity changed target-saturation root entry');
      assert.equal(error.stage2AllocatorInterference,
        report.allocatorInterference);
      return true;
    });
    assert.deepEqual(report.allocatorInterference, {
      stage: 'target-saturation-root-entry',
      expectedFree: ordinaryFree,
      observedFree: ordinaryFree + delta,
      delta,
      stable: true,
      polls: undefined,
      action: 'cleanup-and-restart-stage2',
    });
  }
});

test('Stage-2 entry discards the preceding low-water interval', async () => {
  const run = async (values, temporaryMount = 'tmp') => {
    let time = 0;

    return sampleEntryBaseline({
      entryStates: entryStatesForTemporaryMount(temporaryMount),
      pollLimit: values.length - 1,
      sample: async () => values.shift(),
      now: () => time,
      sleep: async ms => {time += ms;},
    });
  };
  const ordinary = await run([0x261940, ...Array(7).fill(0x368f40)]);

  assert.equal(ordinary.resetSample.free, 0x261940);
  assert.equal(ordinary.effectiveFree, 0x368f40);
  assert.equal(ordinary.polls, 6);
  assert.equal(ordinary.stableMs, 100);

  const bcatValues = [0x287600];

  for (let index = 0; index < 7; index++)
    bcatValues.push(0x35af00);
  const bcat = await run(bcatValues);

  assert.equal(bcat.resetSample.free, 0x287600);
  assert.equal(bcat.effectiveFree, 0x35af00);
  assert.equal(bcat.profile, 'stable-bcat');
  assert.equal(bcat.effectiveFree - ordinary.effectiveFree,
    -BCAT_ALLOCATION_BYTES);
  assert.equal(bcat.stableMs, 100);

  const transientThenOrdinary = await run([
    0x261940,
    ...Array(7).fill(0x36bca0),
    ...Array(7).fill(0x368f40),
  ]);

  assert.equal(transientThenOrdinary.effectiveFree, 0x368f40);
  assert.equal(transientThenOrdinary.profile, 'ordinary');
  assert.equal(transientThenOrdinary.polls, 13);

  const wrongProfile = await run([
    0x261940,
    ...Array(7).fill(0x36ff60),
  ]);

  assert.equal(wrongProfile.accepted, false);
  assert.equal(wrongProfile.effectiveFree, null);

  const saveStates = entryStatesForTemporaryMount('save');

  assert.deepEqual(saveStates, {temporaryMount: 'save',
    ordinaryFree: 0x36ff60, stableBcatFree: 0x361f20});
  assert.throws(() => entryStatesForTemporaryMount('rom'),
    /Unknown Stage-2 temporary mount rom/);
});

test('Stage-2 transactions defer only exact protected BCAT transitions', () => {
  const role = (result, startTick = '1', endTick = '100') => ({
    transport: '0', result, startTick, endTick,
  });
  const summary = (triggerCount, totalTriggerCount = triggerCount) => ({
    guards: {completed: 0},
    guardAccountingReject: 0,
    memory: {result: 0, transports: ['0', '0']},
    roles: {
      commit: role(0, '1', '100'),
      release: role(0, '2', '3'),
      guardAccountingReset: role(0),
      guardAccounting: role(0),
      guard0: role(0x202, '10', '90'),
      guard1: role(0x202, '11', '91'),
      ...Object.fromEntries(Array.from({length: totalTriggerCount}, (_, index) => [
        index ? `trigger${index}` : 'trigger',
        index < triggerCount ?
          role(0x2eec02, String(20 + index), String(30 + index)) :
          {...role(0), transport: '18446744073709551615'},
      ])),
    },
  });
  const terminal = (delta, triggerCount = 1) => ({
    invalidTerminal: 'invalid-memory-restoration',
    invalidReason: 2,
    waves: 1,
    memoryRestoration: {delta},
    lastWaveSummary: summary(triggerCount),
  });
  const target = {
    name: 'cache-combined-leak-select-target-0',
    compoundTriggers: true,
    consoleTransaction: false,
    completion: null,
    deferRestorationDeltaToSemanticVerification: -BCAT_ALLOCATION_BYTES,
  };
  const retained = {
    name: 'cache-retained-bootstrap-transaction',
    compoundTriggers: true,
    consoleTransaction: true,
    completion: {kind: 'selection'},
    deferRestorationDeltaToSemanticVerification: BCAT_ALLOCATION_BYTES,
  };
  const cleanup = {
    name: 'cache-retire-address-entry',
    compoundTriggers: false,
    consoleTransaction: false,
    completion: {kind: 'selection'},
    deferRestorationDeltaToSemanticVerification: -BCAT_ALLOCATION_BYTES,
  };
  const cleanupTerminal = terminal(-BCAT_ALLOCATION_BYTES);

  cleanupTerminal.lastWaveSummary = summary(1, 3);

  cleanupTerminal.selectionEvidence = {transport: '0', result: 0,
    observedHex: '42'.repeat(16), expectedHex: '42'.repeat(16)};
  const targetPayloads = Array.from({length: 3}, () => Buffer.alloc(1));

  assert.equal(transactionReachedSemanticVerification(target,
    terminal(-BCAT_ALLOCATION_BYTES, 3), targetPayloads, 3), true);
  const rebuiltTransition = {
    ...terminal(-BCAT_ALLOCATION_BYTES, 3),
    terminal: 'semantic-verification-required',
    remaining: {fields: 0, copies: 0},
    deferredRestoration: {observed: true},
  };

  assert.equal(transactionReachedSemanticVerification(target,
    rebuiltTransition, targetPayloads, 3), true);
  const retriedTransition = {...rebuiltTransition, waves: 2,
    waveOutcomes: ['aborted-before-copy', 'qualified']};

  assert.equal(transactionReachedSemanticVerification(target,
    retriedTransition, targetPayloads, 3), true);
  assert.equal(transactionReachedSemanticVerification(target,
    {...retriedTransition,
      waveOutcomes: ['triggered-timing-rejected', 'qualified']},
    targetPayloads, 3), false);
  assert.equal(transactionReachedSemanticVerification(retained,
    terminal(BCAT_ALLOCATION_BYTES, 3), [Buffer.alloc(1)], 3), true);
  const retriedRetainedDeparture = {
    ...terminal(0, 7),
    terminal: 'semantic-verification-required',
    waves: 2,
    waveOutcomes: ['aborted-before-copy', 'qualified'],
    remaining: {fields: 0, copies: 0},
    baseline: {
      originalBeforeFree: 0x2b9800,
      originalHeldFree: 0x2b8800,
      beforeFree: 0x2c7840,
      heldFree: 0x2c6840,
    },
    deferredRestoration: {
      expectedFree: 0x2c7840,
      heldFree: 0x2c6840,
      observed: true,
    },
  };

  assert.equal(semanticVerificationDelta(retriedRetainedDeparture),
    BCAT_ALLOCATION_BYTES);
  assert.equal(transactionReachedSemanticVerification(retained,
    retriedRetainedDeparture, [Buffer.alloc(1)], 7), true);
  assert.equal(transactionReachedSemanticVerification(retained,
    {...retriedRetainedDeparture,
      deferredRestoration: {
        ...retriedRetainedDeparture.deferredRestoration,
        heldFree: 0x2c6860,
      }},
    [Buffer.alloc(1)], 7), false);
  assert.equal(transactionReachedSemanticVerification(cleanup,
    cleanupTerminal, [Buffer.alloc(1)], 3), true);
  const cleanupReservationTerminal = {
    terminal: 'reservation-accounting-poll-exhausted',
    waves: 1,
    remaining: {fields: 0, copies: 0},
    reservationBackgroundTransition: {delta: -BCAT_ALLOCATION_BYTES},
    selectionEvidence: {...cleanupTerminal.selectionEvidence},
    lastWaveSummary: summary(1, 3),
  };

  assert.equal(transactionReachedSemanticVerification(cleanup,
    cleanupReservationTerminal, [Buffer.alloc(1)], 3), true);

  const retainedArrival = {...retained,
    deferRestorationDeltaToSemanticVerification: -BCAT_ALLOCATION_BYTES};
  const retainedReservationTerminal = {
    terminal: 'reservation-accounting-poll-exhausted',
    waves: 1,
    remaining: {fields: 0, copies: 0},
    // The wave first settled at the expected baseline.  BCAT arrived later,
    // while the VM rebuilt the reservation for semantic verification.
    memoryRestoration: {delta: 0},
    reservationBackgroundTransition: {delta: -BCAT_ALLOCATION_BYTES},
    lastWaveSummary: summary(7),
  };

  assert.equal(transactionReachedSemanticVerification(retainedArrival,
    retainedReservationTerminal, [Buffer.alloc(1)], 7), true);
  assert.equal(semanticVerificationDelta(retainedReservationTerminal),
    -BCAT_ALLOCATION_BYTES);
  assert.equal(transactionReachedSemanticVerification(retainedArrival,
    {...retainedReservationTerminal,
      memoryRestoration: {delta: -BCAT_ALLOCATION_BYTES},
      reservationBackgroundTransition: {delta: 0}},
    [Buffer.alloc(1)], 7), false);

  assert.equal(transactionReachedSemanticVerification(target,
    terminal(-0xc0, 3), targetPayloads, 3), false);
  const incomplete = terminal(-BCAT_ALLOCATION_BYTES, 3);

  incomplete.lastWaveSummary.roles.trigger1.result = 0;
  assert.equal(transactionReachedSemanticVerification(target,
    incomplete, targetPayloads, 3), false);
  cleanupTerminal.selectionEvidence.observedHex = '41'.repeat(16);
  assert.equal(transactionReachedSemanticVerification(cleanup,
    cleanupTerminal, [Buffer.alloc(1)], 3), false);
});

test('pre-copy recovery requires an unchanged transaction and only proven aborts', () => {
  const expected = {fields: 7, copies: 1, phase: 1};
  const evidence = {waves: 2,
    waveOutcomes: ['aborted-before-copy', 'aborted-before-copy'],
    remaining: {...expected}};

  assert.equal(transactionUnchangedAfterPreCopyAbort(evidence, expected), true);
  assert.equal(transactionUnchangedAfterPreCopyAbort({...evidence,
    waveOutcomes: ['aborted-before-copy', 'qualified']}, expected), false);
  assert.equal(transactionUnchangedAfterPreCopyAbort({...evidence,
    remaining: {...expected, fields: expected.fields - 1}}, expected), false);
  assert.equal(transactionUnchangedAfterPreCopyAbort({...evidence,
    waveOutcomes: ['aborted-before-copy']}, expected), false);
});

test('released pre-copy retries stop on an exact background transition', () => {
  const expected = {fields: 7, copies: 1, phase: 1};
  const original = {beforeFree: 0x267800, heldFree: 0x266800};
  const evidence = {
    waves: 1,
    waveOutcomes: ['aborted-before-copy'],
    remaining: {...expected},
    reservationMode: 'released',
    deferredRestoration: {
      expectedFree: original.beforeFree - BCAT_ALLOCATION_BYTES,
      heldFree: original.heldFree - BCAT_ALLOCATION_BYTES,
      observed: true,
    },
  };
  const arrival = classifyReleasedPreCopyTransition(evidence, expected,
    original, 0);

  assert.equal(arrival.proven, true);
  assert.equal(arrival.beforeDelta, -BCAT_ALLOCATION_BYTES);
  assert.equal(arrival.transition.backgroundDelta, -BCAT_ALLOCATION_BYTES);
  assert.equal(classifyReleasedPreCopyTransition({...evidence,
    reservationMode: 'held'}, expected, original, 0).proven, false);
  assert.equal(classifyReleasedPreCopyTransition({...evidence,
    waveOutcomes: ['qualified']}, expected, original, 0).proven, false);
  assert.equal(classifyReleasedPreCopyTransition({...evidence,
    deferredRestoration: {...evidence.deferredRestoration,
      heldFree: evidence.deferredRestoration.heldFree + 0x20}},
  expected, original, 0).proven, false);
});

test('persistent stage-2 workers branch only after signalling and entering the next wait', () => {
  const sdk = 0x4012300000;
  const code = {equal64: {offset: 0x100}};
  const eventCode = {wait: {offset: 0x200}, signal: {offset: 0x300}};
  const startGates = [0x5010000000, 0x5010000100];
  const completionGate = 0x5010000200;
  const stopFlag = 0x5010000300;
  const resultBases = [0x5010001000, 0x5010002000];
  const completionResultBases = [0x5010003000, 0x5010004000];
  const body = [
    {function: sdk + 0x400, args: [1, 2, 3, 4], name: 'first'},
    {function: sdk + 0x500, args: [5, 6, 7, 8], name: 'second'},
  ];
  const program = buildStage2WorkerProgram({sdk, code, eventCode,
    plan: [
      {function: sdk + eventCode.wait.offset, args: [0x5010000400, 0, 0, 0]},
      ...body,
    ], startGates, completionGate, stopFlag, resultBases,
    completionResultBases});

  assert.equal(program.entry, 'checkA');
  assert.deepEqual(Object.keys(program.blocks).sort(),
    ['checkA', 'runA', 'runB', 'stopped']);
  assert.deepEqual(program.prefix, [
    {function: sdk + eventCode.wait.offset, args: [startGates[0], 0, 0, 0]},
  ]);

  for (const [name, generation, nextGeneration, nextRun] of [
    ['runA', 0, 1, 'runB'],
    ['runB', 1, 0, 'runA'],
  ]) {
    const block = program.blocks[name];

    assert.equal(block.prefix.length, body.length + 2);
    assert.deepEqual(block.prefix.slice(-2), [
      {function: sdk + eventCode.signal.offset,
        args: [completionGate, 0, 0, 0],
        saveResultTo: completionResultBases[generation]},
      {function: sdk + eventCode.wait.offset,
        args: [startGates[nextGeneration], 0, 0, 0]},
    ]);
    assert.deepEqual(block.prefix.slice(0, body.length).map(call => call.saveResultTo),
      body.map((_, index) => resultBases[generation] + index * 8));
    assert.equal(block.zero, nextRun);
    assert.equal(block.nonzero, 'stopped');
    assert.deepEqual(block.test.args, [{u64: stopFlag}, 1, 0, 0]);
  }
});

test('persistent stage-2 workers wait on transaction words inside the compound path', () => {
  const sdk = 0x4012300000;
  const eventCode = require('./engine/switch2/app/event-code.json').functions;
  const plan = [
    {function: sdk + eventCode.wait.offset, args: [0x5010000400, 0, 0, 0]},
    {function: sdk + threadCode.identity64.offset,
      args: [1, 0, 0, 0], name: 'ordinary'},
    {function: sdk + eventCode.signalAddress.offset,
      args: [0x5010000500, 1, 0, 1], name: 'publish'},
    {function: sdk + eventCode.signalAddress.offset,
      args: [0x5010000600, 1, 1, 1], name: 'wait',
      waitAddressCall: {function: sdk + eventCode.waitAddress.offset,
        args: [0x5010000600, 2, 0, -1], name: 'addressWait'},
      waitAddressReadyOnZero: true},
    {function: sdk + threadCode.identity64.offset,
      args: [2, 0, 0, 0], name: 'after'},
  ];

  plan.conditionalStart = 2;
  plan.conditionalEnd = plan.length;
  plan.conditionalFlag = 0x5010000700;
  const program = buildStage2WorkerProgram({sdk, code: threadCode, eventCode,
    plan, startGates: [0x5010000000, 0x5010000100],
    completionGate: 0x5010000200, stopFlag: 0x5010000300,
    resultBases: [0x5010001000, 0x5010002000],
    completionResultBases: [0x5010003000, 0x5010004000]});

  for (const suffix of ['A', 'B']) {
    const first = program.blocks['finishCompound' + suffix];
    const loop = program.blocks['finishCompound' + suffix + 'Wait0'];
    const after = program.blocks['finishCompound' + suffix + 'AfterWait0'];

    assert.equal(first.prefix.at(-1).name, 'publish');
    assert.equal(first.test.name, 'wait');
    assert.equal(first.normalized, false);
    assert.equal(first.zero,
      'finishCompound' + suffix + 'AfterWait0');
    assert.equal(first.nonzero, 'finishCompound' + suffix + 'Wait0');
    assert.equal(loop.prefix[0].function, sdk + eventCode.waitAddress.offset);
    assert.equal(loop.normalized, false);
    assert.equal(loop.zero,
      'finishCompound' + suffix + 'AfterWait0');
    assert.equal(loop.nonzero, 'finishCompound' + suffix + 'Wait0');
    assert.equal(after.prefix[0].name, 'after');
  }

  assert.doesNotThrow(() => buildVMProgram({sdk,
    stateBase: 0x5010100000, tableBase: 0x5010200000,
    program, code: threadCode}));
});

test('VM strided fill intrinsic patches one argument run without native copies', () => {
  const base = 0x5010000000, sdk = 0x4010000000;
  const state = Buffer.alloc(8);
  state.writeUInt32LE(0x13579bdf);
  const targets = Array.from({length: 8}, (_, index) => ({
    function: sdk + threadCode.identityArgument2.offset,
    args: [index, 0, 0, 0],
  }));
  const compiled = buildVMProgram({sdk, stateBase: base + 0x300000,
    tableBase: base + 0x310000, code: threadCode, program: {state, entry: 'done',
      prefix: [{function: sdk + threadCode.identity64.offset, args: [1, 0, 0, 0]}],
      blocks: {done: {calls: [
        {function: sdk + threadCode.identity64.offset,
          args: [0, {state32: 0}, 0, 0],
          intrinsic: {kind: 'fill-next-argument32', argument: 2, count: targets.length}},
        ...targets,
      ]}}}});
  const built = buildVMFrame(base, sdk, compiled, threadCode);
  const doneBlock = Object.values(built.proof.blocks).find(block => block.scope === 'done');
  const done = built.proof.arena.segments[doneBlock.arenaSegment];
  const writes = done.dynamicWrites.filter(write => write.kind === 'fill-argument32');

  assert.equal(writes.length, targets.length);
  assert.ok(writes.every((write, index) =>
    write.offset === writes[0].offset + index * 0x140));
});

test('VM dynamic calls load their target from user state', async () => {
  const base = 0x5012300000, sdk = 0x4012300000;
  const state = Buffer.alloc(16);
  state.writeBigUInt64LE(BigInt(sdk + threadCode.identity64.offset));
  state.writeBigUInt64LE(42n, 8);
  const fixed = {function: sdk + threadCode.identity64.offset, args: [0, 0, 0, 0]};
  const dynamic = {function: {state64: 0}, args: [{state64: 8}, 0, 0, 0]};
  const compiled = buildVMProgram({sdk, stateBase: base + 0x20000,
    tableBase: base + 0x30000, code: threadCode, program: {
      state, entry: 'done', prefix: [fixed], exhausted: [fixed],
      blocks: {done: {maxVisits: 1, calls: [dynamic]}},
    }});
  const built = buildVMFrame(base, sdk, compiled, threadCode);
  const execution = await runVMProgram(compiled, {call: async (fn, args) => {
    assert.equal(fn, sdk + threadCode.identity64.offset);

    return args[0];
  }});

  assert.equal(compiled.proof.dynamicCalls, 1);
  assert.equal(execution.terminal, 'done');
  assert.equal(execution.result, 42n);
  assert.equal(built.proof.islandReusableBlocks, 0);
});

test('VM frame preserves an explicit final branch-result destination', () => {
  const base = 0x5012300000, sdk = 0x4012300000;
  const stateBase = base + 0x20000, tableBase = base + 0x30000;
  const identity = sdk + threadCode.identity64.offset;
  const call = (value, saveResultTo) => ({function: identity,
    args: [value, 0, 0, 0],
    ...(saveResultTo === undefined ? {} : {saveResultTo})});
  const compiled = buildVMProgram({sdk, stateBase, tableBase,
    code: threadCode, program: {state: Buffer.alloc(8), entry: 'branch',
      prefix: [call(0)], blocks: {
        branch: {test: call(7, stateBase), zero: 'zero', nonzero: 'nonzero'},
        zero: {calls: [call(0)]},
        nonzero: {calls: [call(1)]},
      }}});
  const built = buildVMFrame(base, sdk, compiled, threadCode);
  const branch = Object.values(built.proof.blocks)
    .find(block => block.scope === 'branch');
  const segment = built.proof.arena.segments[branch.arenaSegment];
  const rowResult = tableBase + branch.row * VM_ROW_BYTES + VM_RESULT_OFFSET;

  assert.equal(branch.frameCalls, 2);
  assert.equal(segment.logicalCalls, 2);
  assert.equal(segment.resultAddresses[0], stateBase);
  assert.equal(segment.resultAddresses.at(-1), rowResult);
});

test('VM immediates preserve every 64-bit bit pattern', async () => {
  const maximum = 0xffffffffffffffffn;
  const base = 0x5012300000, sdk = 0x4012300000;
  const identity = sdk + threadCode.identity64.offset;
  const compiled = buildVMProgram({sdk, stateBase: base + 0x20000,
    tableBase: base + 0x30000, code: threadCode, program: {
      state: Buffer.alloc(0), entry: 'done',
      prefix: [{function: identity, args: [0, 0, 0, 0]}],
      blocks: {done: {calls: [
        {function: identity, args: [-1, 0, 0, 0]},
        {function: identity, args: [maximum, 0, 0, 0]},
      ]}},
    }});
  const observed = [];
  const frame = buildVMFrame(base, sdk, compiled, threadCode);
  const result = await runVMProgram(compiled, {call: async (_, args) => {
    observed.push(args[0]);

    return args[0];
  }});

  assert.deepEqual(observed, [0n, maximum, maximum]);
  assert.equal(result.result, maximum);
  assert.ok(frame.frame.length > 0 && frame.proof.frameSha256);
});

test('VM lowering preserves calls, dynamic results, branches and visit budgets', async () => {
  const base = 0x5012300000, sdk = 0x4012300000;
  const stateBase = base + 0x10000, tableBase = base + 0x20000;
  const start = sdk + 0x100, tick = sdk + 0x200, terminal = sdk + 0x300;
  const state = Buffer.alloc(8);
  state.writeBigUInt64LE(0x1234n);
  const call = (fn, args = [0, 0, 0, 0]) => ({function: fn, args});
  const program = {state, entry: 'loop', prefix: [call(start)],
    exhausted: [call(terminal, [0xee, 0, 0, 0])], blocks: {
      loop: {maxVisits: 3, test: call(tick), normalized: true,
        zero: 'combine', nonzero: 'loop'},
      combine: {prefix: [
        call(sdk + threadCode.and32.offset, [1, 1, 0, 0]),
        call(sdk + threadCode.and32.offset, [{result: 0, bits: 32}, 1, 0, 0]),
        call(sdk + threadCode.identity64.offset, [0x55, 0, 0, 0]),
      ], test: {result: 1}, normalized: true, zero: 'failure', nonzero: 'done'},
      failure: {calls: [call(terminal, [0xbad, 0, 0, 0])]},
      done: {maxVisits: 1, calls: [
        call(terminal, [{state64: 0}, 0, 0, 0]),
        call(terminal, [{resultAddress: 0}, {result: 0, bits: 64}, 0, 0]),
      ]},
    }};
  const compiled = buildVMProgram({sdk, stateBase, tableBase, program, code: threadCode});
  let ticks = 0, resultAddress;
  const execution = await runVMProgram(compiled, {call: async (fn, args) => {
    if (fn === start) return 0;
    if (fn === tick) return ++ticks < 3 ? 1 : 0;
    if (fn === sdk + threadCode.and32.offset) return args[0] & args[1];
    if (fn === sdk + threadCode.identity64.offset) return args[0];
    if (fn === terminal) {
      if (args[1] === 0x1234n) resultAddress = args[0];

      return args[0] === 0x1234n ? 0x1234n : args[1];
    }

    throw Error('Unexpected simulated function');
  }});

  assert.equal(execution.terminal, 'done');
  assert.equal(ticks, 3);
  assert.equal(execution.result, 0x1234n);
  assert.ok(Number.isSafeInteger(Number(resultAddress)) &&
    Number(resultAddress) >= tableBase + VM_RESULT_OFFSET);
  assert.ok(buildVMFrame(base, sdk, compiled, threadCode).frame.length > 0);
});

test('native client auto-selects the original fixed two-call protocol', async () => {
  let written;
  const output = crypto.randomBytes(37), response = Buffer.alloc(LEGACY_RESPONSE_BYTES);

  response.writeBigUInt64LE(0x2222n);
  response.writeBigUInt64LE(0x1111n, 8);
  output.copy(response, 16);
  const connection = {
    write: async bytes => {written = bytes;},
    read: async size => {
      assert.equal(size, LEGACY_RESPONSE_BYTES);

      return response;
    },
    close() {},
  };
  const sdk = 0x4012300000, scratch = 0x5012300000;
  const client = new NativeClient(connection, {sdk, scratch, protocol: 1});
  const data = crypto.randomBytes(19);
  const reply = await client.exchange([{offset: 0x100, args: [1, 2, 3, 4]}], data, output.length);

  assert.equal(written.length, LEGACY_REQUEST_BYTES);
  assert.equal(written.readBigUInt64LE(), BigInt(sdk + 0x100));
  assert.equal(written.readBigUInt64LE(40), BigInt(sdk + 0x5872f0));
  assert.deepEqual(written.subarray(LEGACY_DATA_OFFSET, LEGACY_DATA_OFFSET + data.length), data);
  assert.deepEqual(reply.results, [0x1111n]);
  assert.equal(reply.result, 0x1111n);
  assert.deepEqual(reply.output, output);
  assert.equal(client.output, scratch + LEGACY_OUTPUT_OFFSET);
  assert.equal(client.maxCalls, 2);
  assert.equal(client.requests, 1);
  assert.equal(client.calls, 1);
  assert.equal(client.hostToConsoleBytes, LEGACY_REQUEST_BYTES);
  assert.equal(client.consoleToHostBytes, LEGACY_RESPONSE_BYTES);
});

test('legacy acceleration keeps its call table and full input in separate requests', async () => {
  const sdk = 0x4012300000, scratch = 0x5012300000, base = 0x5020000000;
  const executor = buildLegacyBatchExecutor({sdk, scratch, base});
  const calls = Array.from({length: LEGACY_MAX_CALLS}, (_, index) =>
    ({offset: threadCode.identity64.offset, args: [index + 1, 0, 0, 0]}));
  const invocation = executor.invocation(calls);
  const first = Buffer.alloc(LEGACY_RESPONSE_BYTES);
  const second = Buffer.alloc(LEGACY_RESPONSE_BYTES);
  second.writeBigUInt64LE(DONE_MAGIC, 16);
  calls.forEach((_, index) => second.writeBigUInt64LE(BigInt(index + 1), 24 + index * 8));
  const responses = [first, second], writes = [];
  const connection = {
    error: null,
    write: async bytes => writes.push(Buffer.from(bytes)),
    read: async size => {
      assert.equal(size, LEGACY_RESPONSE_BYTES);

      return responses.shift();
    },
    close() {},
  };
  const client = new NativeClient(connection, {sdk, scratch, protocol: 1});

  client.legacyBatch = executor;
  client.maxCalls = LEGACY_MAX_CALLS;
  const data = crypto.randomBytes(0x8000);
  const reply = await client.exchange(calls, data);

  assert.equal(writes.length, 2);
  assert.equal(writes[0].readBigUInt64LE(), BigInt(sdk + 0x5872f0));
  assert.equal(writes[0].readBigUInt64LE(8), BigInt(executor.stateBase));
  assert.equal(writes[0].readBigUInt64LE(16), BigInt(client.input));
  assert.equal(writes[0].readBigUInt64LE(24), BigInt(invocation.bytes.length));
  assert.deepEqual(writes[0].subarray(LEGACY_DATA_OFFSET,
    LEGACY_DATA_OFFSET + invocation.bytes.length), invocation.bytes);
  assert.equal(writes[1].readBigUInt64LE(), BigInt(sdk + threadCode.longjmp.offset));
  assert.equal(writes[1].readBigUInt64LE(8), BigInt(executor.entryContext));
  assert.deepEqual(writes[1].subarray(LEGACY_DATA_OFFSET), data);
  assert.deepEqual(reply.results,
    Array.from({length: LEGACY_MAX_CALLS}, (_, index) => BigInt(index + 1)));
  assert.equal(reply.output.length, 0);
  assert.equal(client.requests, 2);
  assert.equal(client.completedRequests, 2);
  assert.equal(client.calls, LEGACY_MAX_CALLS);
  assert.equal(client.hostToConsoleBytes, LEGACY_REQUEST_BYTES * 2);
  assert.equal(client.consoleToHostBytes, LEGACY_RESPONSE_BYTES * 2);
  assert.equal(invocation.bytes.length, 0x8000);
});

test('synchronous RPC return context resumes the existing RAW call epilogue', () => {
  const addresses = {scratch: 0x5012300000, sdk: 0x4012300000,
    got: 0x3012300000, memmove: 0x40128872f0};
  const frame = Buffer.alloc(RAW_FRAME_BYTES);

  for (const [offset, value] of expectedRawWords(addresses, threadCode))
    frame.writeBigUInt64LE(BigInt(value), offset);
  assert.equal(verifyRawFrame(frame, addresses, threadCode), true);
  frame[0x118] ^= 1;
  assert.throws(() => verifyRawFrame(frame, addresses, threadCode), /differs at 0x118/);
  const context = returnContext(addresses, threadCode);

  assert.equal(context.bytes.readBigUInt64LE(0x58),
    BigInt(addresses.sdk + threadCode.call4.offset + CALL4_AFTER_CALL));
  assert.equal(context.bytes.readBigUInt64LE(0x68),
    BigInt(addresses.scratch + RAW_CALL_SP_OFFSET));
});

test('BASIC and host framing constants agree', () => {
  const basic = fs.readFileSync(path.join(__dirname, 'bootstrap.bas'), 'utf8');

  assert.match(basic, /P\$\(&H31545344\)\+P\$\(2\)\+P\$\(2\)/);
  assert.match(basic, /U#\(LEFT\$?\(HDR\$,4\)\)!=&H32504352/);
  assert.match(basic, /COUNT#>2048/);
  assert.match(basic, /IN#>&H20000/);
  assert.match(basic, /OUT#>&H20000/);
  assert.match(basic, /PAD#=FLOOR\(\(IN#\+7\)\/8\)\*8:CALLAT#=32\+PAD#/);
  assert.match(basic, /TOTAL#=CALLAT#\+COUNT#\*40/);
  assert.match(basic, /S#\+&H40000,32,&H40/);
  assert.match(basic, /S#\+&H40020,TOTAL#-32,&H40/);
  assert.match(basic, /COPY NSR\[1\],\(&H4300\+RESP#\)\/2\+J\*4,LAST\$/);
  assert.match(basic, /TOTAL#=RESP#\+COUNT#\*8/);
  assert.match(basic, /S#\+&H4300,TOTAL#,0/);
});

test('cache arrays accept only understood empty, path, or auxiliary tails', () => {
  const {cacheShape} = require('./engine/switch2/retained/cache-shape.cjs');

  assert.equal(cacheShape(Buffer.alloc(0x5a0)).kind, 'empty');

  for (const prefix of [[], [0], [0, 0], [0, 0, 0], [0, 0, 0, 0, 0, 0, 0],
    [0, 0, 0x40, 1, 0], [0, 0, 0x40, 1, 0, 0]]) {
    const bytes = Buffer.alloc(0x5a0);

    Buffer.from([...prefix, ...Buffer.from('AAA/AAAA/AAA')]).copy(bytes, 0x30);
    assert.equal(cacheShape(bytes).kind, 'known-path');
    bytes[0x180] = 1;
    assert.equal(cacheShape(bytes), null);
  }

  const aliasPath = Buffer.alloc(0x5a0), tail = aliasPath.subarray(0x30);
  const aliasPrefix = Buffer.alloc(8);
  aliasPrefix.writeBigUInt64LE(0x1400000n);
  aliasPrefix.copy(tail);
  tail.fill(0x41, 8, 8 + 552);
  tail[20] = 0x2f;
  assert.equal(cacheShape(aliasPath).kind, 'known-path');
  const shortAliasPath = Buffer.from(aliasPath);

  shortAliasPath[0x30 + 8 + 551] = 0;
  assert.equal(cacheShape(shortAliasPath), null);
  const wrongAliasPrefix = Buffer.from(aliasPath);

  wrongAliasPrefix[0x30 + 2] = 0x41;
  assert.equal(cacheShape(wrongAliasPrefix), null);
  const excessivePadding = Buffer.alloc(0x5a0);

  Buffer.from('AAA/AAAA/AAA').copy(excessivePadding, 0x30 + 8);
  assert.equal(cacheShape(excessivePadding), null);
  const auxiliary = Buffer.alloc(0x5a0);
  auxiliary.writeBigUInt64LE(0x4000n, 0x38);
  auxiliary.writeBigUInt64LE(0x10000n, 0x40);
  auxiliary.writeBigUInt64LE(0x1f20cn, 0x48);
  assert.equal(cacheShape(auxiliary).kind, 'bounded-unbacked-auxiliary');
  auxiliary.writeBigUInt64LE(0x4012340000n, 0x50);
  assert.equal(cacheShape(auxiliary), null);
  const retired = Buffer.alloc(0x5a0);

  Buffer.from('00004001000042000040000000000000', 'hex').copy(retired, 0x30);
  retired.writeBigUInt64LE(0x10000n, 0x40);
  retired.writeBigUInt64LE(0x192c5n, 0x48);
  assert.equal(cacheShape(retired).kind, 'bounded-unbacked-auxiliary');
  retired.writeBigUInt64LE(0x40001n, 0x48);
  assert.equal(cacheShape(retired), null);
  const bytes = Buffer.alloc(0x5a0);
  bytes.writeBigUInt64LE(0x4012340000n, 0x90);
  assert.equal(cacheShape(bytes), null);
  bytes.fill(0x41, 0x30);
  assert.equal(cacheShape(bytes), null);
});

test('signed prefixes satisfy encoding, bucket and address constraints', () => {
  for (const target of [0x70f54000, 0x4000000000, 0x4012fffe40,
    0x510102c000, 0x6f1fffc000, 0x7fffffc000]) {
    for (const cycle of [0x28000, 0x500000]) {
      const result = plan(target, 144827272, cycle), bytes = result.bytes;
      const offset = bytes.readBigInt64LE(), base = bytes.readBigUInt64LE(32);

      assert.ok(isUtf8(bytes) && ![0, 0x2f, 0x5c].some(byte => bytes.includes(byte)));
      assert.equal((offset >> 14n) % BigInt(cycle / 0x4000), 0n);
      assert.equal(BigInt.asUintN(64, base + BigInt(result.readOffset) - offset), BigInt(target));
      assert.ok(offset < 0n && result.readOffset + 0x4000 <= 144827272);
    }
  }

});

test('allocator pool candidates require the external node signature', () => {
  const bytes = Buffer.alloc(64), node = 0x5012340000;
  const allocatorLink = 0x70123ee978n;

  bytes.writeBigUInt64LE(allocatorLink);
  bytes.writeBigUInt64LE(allocatorLink, 8);
  bytes.writeBigUInt64LE(0xe00000n, 16);
  assert.equal(allocatorNode(bytes, 0, node).valid, true);
  bytes.writeBigUInt64LE(allocatorLink + 8n, 8);
  assert.equal(allocatorNode(bytes, 0, node).valid, false);
  assert.equal(allocatorNode(bytes.subarray(0, 32), 0, node).valid, false);
});

test('corroborated arena targets preserve the true mapped-pool hypothesis', () => {
  const target = 0x2ba0800000, corroborator = 0x2b9f740000;
  const actual = 0x2b9e000000, cycle = 0x28000;
  const plan = lowerWindow(target, 144827272, cycle,
    [target, corroborator]);
  const proof = candidateProof({...plan, cycle}, [target, corroborator]);

  assert.equal(proof.progresses, true);
  assert.equal(proof.candidates.includes(actual), true);
});

test('native-link corroboration requires real changes from distinct invalidations', () => {
  const storageSize = 144827272, planner = (target, size) =>
    plan(target, size, 0x28000);
  const falsePair = [0xbe000000, 0xbf800000].map(target => ({
    target, selectable: true, changed: true, attempt: 0, generation: 1,
  }));

  assert.equal(qualifyObservations(falsePair, storageSize, planner), null);
  falsePair[1].generation = 2;
  falsePair[1].changed = false;
  assert.equal(qualifyObservations(falsePair, storageSize, planner), null);

  const target = 0x2ba0800000, corroborator = 0x2b9f740000;
  const qualified = qualifyObservations([
    {target, selectable: true, changed: true, attempt: 0, generation: 7},
    {target: corroborator, selectable: false, changed: true,
      attempt: 0, generation: 8},
  ], storageSize, planner);

  assert.equal(qualified.target, target);
  assert.equal(qualified.corroborator, corroborator);
  assert.equal(qualified.targetAttempt, 0);
  assert.equal(qualified.targetGeneration, 7);
  assert.equal(qualified.corroboratorAttempt, 0);
  assert.equal(qualified.corroboratorGeneration, 8);
});

test('lower-window variants encode the same target with distinct qualified plans', () => {
  const target = 0x6670ba6000, storageSize = 144827272, cycle = 0x28000;
  const pointers = [0x6670fec000];
  const plans = Array.from({length: 8}, (_, variant) =>
    lowerWindow(target, storageSize, cycle, pointers, variant));

  for (const plan of plans) {
    assert.equal(plan.target, target);
    assert.equal(plan.addressBias + plan.readOffset, target);
    assert.equal(Math.floor(plan.readOffset / 0x4000) * 0x4000 % cycle, 0);
    assert.ok(plan.readOffset + 0x4000 <= storageSize);
  }

  assert.equal(new Set(plans.map(plan => plan.readOffset)).size, plans.length);
  assert.equal(new Set(plans.map(plan => plan.bytes.toString('hex'))).size, plans.length);
  assert.deepEqual(plans.map(plan => plan.lowerWindow.variant), [0, 1, 2, 3, 4, 5, 6, 7]);
  const low = lowerWindow(0x70f54000, storageSize, cycle, [0x70f54000]);

  assert.equal(low.addressBias + low.readOffset, 0x70f54000);
  assert.ok(low.lowerWindow.proposedStart >= 0x4000);
});

test('allocator class discovery validates the central header and returns span starts', () => {
  const heapBase = 0xb8cd9000, bytes = Buffer.alloc(0x5000);

  allocatorHeader(heapBase).copy(bytes);
  bytes.fill(51, PAGE_CLASS_OFFSET + 0x120, PAGE_CLASS_OFFSET + 0x123);
  bytes.fill(51, PAGE_CLASS_OFFSET + 0x2a0, PAGE_CLASS_OFFSET + 0x2a3);

  for (let page = 0x120; page < 0x123; page++)
    bytes.writeBigUInt64LE(BigInt(heapBase + 0x8000), PAGE_TO_SPAN_OFFSET + page * 8);

  for (let page = 0x2a0; page < 0x2a3; page++)
    bytes.writeBigUInt64LE(BigInt(heapBase + 0x9000), PAGE_TO_SPAN_OFFSET + page * 8);
  assert.deepEqual(classSpanStarts(bytes, heapBase, 51),
    [heapBase + 0x120000, heapBase + 0x2a0000]);
  bytes[0] ^= 1;
  assert.throws(() => classSpanStarts(bytes, heapBase, 51), /wrong central header/);
});

test('verified memory writes use one exact nonoverlapping transaction', async () => {
  const base = 0x4010000000, requests = [];
  const memory = new Memory(async () => { throw Error('outer read was used'); }, null,
    async writes => {
      requests.push(writes);

      return {verified: true};
    });
  const writes = [
    {address: base, expected: Buffer.alloc(8, 1), replacement: Buffer.alloc(8, 2)},
    {address: base + 0x20, expected: Buffer.alloc(4, 3), replacement: Buffer.alloc(4, 4)},
  ];

  assert.deepEqual(await memory.writeMany(writes), {verified: true});
  assert.deepEqual(requests, [writes]);
  await memory.write(base + 0x40, Buffer.alloc(8, 5), Buffer.alloc(8, 6));
  assert.equal(requests.length, 2);
  assert.equal(requests[1].length, 1);
  await assert.rejects(memory.writeMany([
    writes[0], {...writes[1], address: base + 4},
  ]), /must not overlap/);
  await assert.rejects(memory.write(base, Buffer.alloc(8), Buffer.alloc(8)), /distinct/);
});

test('payloads have their declared hashes and contain NSO images', () => {
  for (const folder of ['engine/switch2/ro/payload']) {
    const directory = path.join(__dirname, folder);
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json')));
    const bytes = fs.readFileSync(path.join(directory, 'main'));

    assert.equal(bytes.subarray(0, 4).toString(), 'NSO0');
    assert.equal(bytes.length, manifest.payloadBytes);
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), manifest.payloadSha256);
  }
});

test('scratch ownership journal lists only active exact records', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ns2-scratch-test-'));

  t.after(() => fsp.rm(root, {recursive: true, force: true}));
  const runs = path.join(root, 'runs');
  const current = path.join(runs, 'switch2-Ij56Kl', 'attempts', 'attempt-001');
  const source = path.join(current, 'switch2', 'memory', 'reserved-gap-123.json');

  await fsp.mkdir(path.dirname(source), {recursive: true});
  await fsp.writeFile(source, '{}');
  const first = await registerScratchOwner(current, {session: 'switch2-Ij56Kl-a001', source,
    scratch: '/NS2_GAP_1234567890123'});

  assert.equal(first.source, source);
  assert.deepEqual(first.mounts, ['save', 'tmp']);
  assert.deepEqual(await previousScratch(current), await listScratchOwners(current));
  assert.equal((await listScratchOwners(current)).length, 1);
  assert.equal((await registerScratchOwner(current, {session: first.session, source,
    scratch: first.scratch})).file, first.file);
  await assert.rejects(registerScratchOwner(current, {session: first.session, source,
    scratch: '/NS2_GAP_1234567890124'}), /session was reused/);
  assert.equal((await retireScratchOwner(current, first)).session, first.session);
  assert.deepEqual(await listScratchOwners(current), []);
});

test('scratch discovery finds reserved paths created by another host', () => {
  const owned = [{scratch: '/NS2_GAP_1234567890123'}];
  const roots = {
    save: [
      {name: 'PROJECT', type: 0, size: '0'},
      {name: 'NS2_GAP_1234567890124', type: 0, size: '0'},
    ],
    tmp: [{name: 'NS2_GAP_1234567890125', type: 0, size: '0'}],
  };
  const result = discoverScratch(owned, roots);

  assert.deepEqual(result.paths, [
    '/NS2_GAP_1234567890123', '/NS2_GAP_1234567890124', '/NS2_GAP_1234567890125',
  ]);
  assert.deepEqual(result.discovered.save.map(item => item.path), ['/NS2_GAP_1234567890124']);
  assert.deepEqual(result.discovered.tmp.map(item => item.path), ['/NS2_GAP_1234567890125']);
  assert.deepEqual(discoverScratch([], {save: [
    {name: 'NS2_GAP_legacy', type: 1, size: '1'},
  ], tmp: []}).paths, ['/NS2_GAP_legacy']);
});

test('a stop prevents the next operation but still permits restoration', async t => {
  const {RunControl, StopRequested} = require('./engine/switch2/memory/run-control.cjs');
  const snapshots = [], control = new RunControl({id: 'host-test', save: async () => snapshots.push({...control.state})});

  await control.start();
  t.after(async () => {if (control.started) await control.close();});
  const directory = control.state.directory;

  await control.begin('first');
  await control.end('first');
  const durableSnapshots = snapshots.length;

  control.beginRequest('local request');
  control.endRequest('local request');
  assert.equal(snapshots.length, durableSnapshots);
  assert.equal(control.state.active, false);
  assert.equal(control.state.checkpoint, 'after local request');
  control.stopSignal();
  assert.throws(() => control.beginRequest('blocked request'), StopRequested);
  await assert.rejects(control.begin('next'), StopRequested);
  control.retire();
  await control.begin('restore');
  await control.end('restore');
  await control.close();
  assert.equal(fs.existsSync(directory), false);
  assert.equal(control.state.mode, 'closed');
  assert.ok(snapshots.some(row => row.mode === 'stopping'));
  assert.ok(snapshots.some(row => row.mode === 'retiring' && row.checkpoint === 'restore'));
});

test('firmware dumps use a dedicated directory and clear only marked prior dumps', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ns2jb-dump-test-'));

  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const root = path.join(base, 'dumps', 'switch2-Test');

  fs.mkdirSync(root, {recursive: true});
  fs.writeFileSync(path.join(root, 'user-file'), 'keep');
  await assert.rejects(prepareDumpDirectory(root), /unrecognized nonempty/);
  assert.equal(fs.readFileSync(path.join(root, 'user-file'), 'utf8'), 'keep');
  fs.unlinkSync(path.join(root, 'user-file'));
  assert.deepEqual(await prepareDumpDirectory(root), {root, cleaned: true});
  fs.writeFileSync(path.join(root, 'old-capture'), 'old');
  assert.deepEqual(await prepareDumpDirectory(root), {root, cleaned: true});
  assert.equal(fs.existsSync(path.join(root, 'old-capture')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.ns2jb-firmware-dump.json'))).kind,
    'ns2jb-system-code-dump');
  fs.rmSync(root, {recursive: true});
  fs.symlinkSync(base, root);
  await assert.rejects(prepareDumpDirectory(root), /symlink/);
});

test('tag-language repair changes exactly the saved language byte', () => {
  const {CONFIG_BYTES, LANGUAGE_OFFSET, repairConfig} = require('./engine/switch2/tag-language.cjs');
  const original = crypto.randomBytes(CONFIG_BYTES);

  original[LANGUAGE_OFFSET] = 0;
  const repaired = repairConfig(original, 1);

  assert.equal(repaired.changed, true);
  assert.equal(repaired.before, 0);
  assert.equal(repaired.after, 1);
  assert.equal(repaired.bytes[LANGUAGE_OFFSET], 1);
  const differences = [];

  for (let i = 0; i < original.length; i++) if (original[i] !== repaired.bytes[i]) differences.push(i);
  assert.deepEqual(differences, [LANGUAGE_OFFSET]);
  assert.equal(repairConfig(repaired.bytes, 1).changed, false);
  assert.throws(() => repairConfig(Buffer.alloc(CONFIG_BYTES - 1), 1), /size/);
  assert.throws(() => repairConfig(original, 256), /language/);
});

test('release and test code has only local or Node dependencies, all present in the package', () => {
  const root = __dirname, files = ['run.cjs', 'rpc.cjs', 'dump-firmware.cjs'];

  function walk(folder) {
    for (const item of fs.readdirSync(path.join(root, folder), {withFileTypes: true})) {
      const name = folder + '/' + item.name;

      if (item.isDirectory()) walk(name);
      else files.push(name);
    }
  }

  walk('engine');
  walk('test');
  const present = new Set(files), generated = new Set(['engine/connection.json', 'engine/switch2/app/mounts.json']);

  assert.ok(!files.some(name => name.includes('switch1')));

  for (const name of files.filter(name => name.endsWith('.cjs'))) {
    for (const match of fs.readFileSync(path.join(root, name), 'utf8').matchAll(/require\(['"]([^'"]+)['"]\)/g)) {
      const dependency = match[1];

      if (!dependency.startsWith('.')) {
        assert.ok(dependency.startsWith('node:'), name + ': external dependency ' + dependency);
      } else {
        const relative = path.relative(root,
          path.resolve(root, path.dirname(name), dependency)).split(path.sep).join('/');

        assert.ok(present.has(relative) || generated.has(relative), name + ': missing ' + relative);
      }
    }
  }

  const pipeline = fs.readFileSync(path.join(root, 'engine/switch2/pipeline.cjs'), 'utf8');

  for (const match of pipeline.matchAll(/\bscript\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*\)/g)) {
    const relative = `engine/switch2/${match[1]}/${match[2]}.cjs`;

    assert.ok(present.has(relative), 'pipeline: missing dynamic stage ' + relative);
  }
});
