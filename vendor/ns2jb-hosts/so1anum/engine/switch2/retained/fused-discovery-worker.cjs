const {performance} = require('node:perf_hooks');
const crypto = require('node:crypto');
const {isUtf8} = require('node:buffer');
const {lowerWindow} = require('./lower-window.cjs');
const {build, STATE, HEADER_RECORD_BYTES, HEADER_TEMPLATE_BYTES} =
  require('./fused-discovery-plan.cjs');
const universalHeaders = require('./universal-header-table.cjs');
const {ALLOCATOR_NODE_OFFSET, FS_HEAP_BYTES, sourceFor} =
  require('../memory/native-pool-proof.cjs');
const {SDK_TO_HEAP_BASE} = require('./cache-discovery.cjs');

let cachedHeaderTable = null;

function validHeaderBase(bytes) {
  if (!isUtf8(bytes)) return false;
  for (const byte of bytes)
    if (byte === 0 || byte === 0x2f || byte === 0x5c) return false;
  return true;
}

function headerTable(heapBase, storageSize, cycle, tableBase) {
  const cacheKey = [heapBase, storageSize, cycle, tableBase].join(':');

  if (cachedHeaderTable?.key === cacheKey) return cachedHeaderTable.table;

  const records = [];
  const templates = [];
  const plannerMemo = new Map();
  const baseScratch = Buffer.allocUnsafe(8);

  // The discovery program walks allocator pages and then the eight chunks in
  // each class-51 span in this same order. Keep only the data needed after a
  // match; the page record carries the corresponding table pointer directly.
  for (let page = 0; page + 3 <= 0x600; page++) {
    for (let chunk = 0; chunk < 8; chunk++) {
      const address = heapBase + page * 0x1000 + chunk * 0x600;
      let plan = null, templateIndex = -1;
      const addressLow = address % 0x100000000;
      const addressHigh = Math.floor(address / 0x100000000);

      for (let index = 0; index < templates.length; index++) {
        const template = templates[index];
        const low = template.biasLow + addressLow;
        const carry = Math.floor(low / 0x100000000);

        baseScratch.writeUInt32LE(low - carry * 0x100000000, 0);
        baseScratch.writeUInt32LE(
          (template.biasHigh + addressHigh + carry) >>> 0, 4);
        if (validHeaderBase(baseScratch)) {
          plan = template;
          templateIndex = index;
          break;
        }
      }
      if (!plan) {
        plan = lowerWindow(address, storageSize, cycle,
          [Math.floor(address / 0x4000) * 0x4000], 0, plannerMemo);
        const bias = Buffer.allocUnsafe(8);

        bias.writeBigUInt64LE(BigInt.asUintN(64,
          plan.bytes.readBigInt64LE() - BigInt(plan.readOffset)));
        plan.biasLow = bias.readUInt32LE();
        plan.biasHigh = bias.readUInt32LE(4);
        templates.push(plan);
        templateIndex = templates.length - 1;
      }

      records.push(templateIndex);
    }
  }

  const pointerBytes = records.length * HEADER_RECORD_BYTES;
  const bytes = Buffer.alloc(pointerBytes +
    templates.length * HEADER_TEMPLATE_BYTES);

  records.forEach((templateIndex, index) => bytes.writeBigUInt64LE(BigInt(
    tableBase + pointerBytes + templateIndex * HEADER_TEMPLATE_BYTES),
  index * HEADER_RECORD_BYTES));
  templates.forEach((plan, index) => {
    const at = pointerBytes + index * HEADER_TEMPLATE_BYTES;
    const offset = plan.bytes.readBigInt64LE();

    bytes.writeBigUInt64LE(BigInt(plan.readOffset), at);
    bytes.writeBigInt64LE(offset - BigInt(plan.readOffset), at + 8);
    plan.bytes.copy(bytes, at + 16, 0, 0x20);
  });

  const table = {bytes, records: records.length,
    layout: 'allocator-page-class51-template-pointer',
    templates: templates.length,
    plannerMemoEntries: plannerMemo.size};

  cachedHeaderTable = {key: cacheKey, table};
  return table;
}

async function prepare(context, options) {
  const {s, live, transaction} = context;
  const {heapBase, heapPlan, oldPlan} = options;
  const dynamicBootstrap = options.dynamicBootstrap === true;

  const b = s.base;
  const geometry = {
    frameBase: b + 0x2b00000,
    frameLimit: 0x90000,
    stateBase: b + 0x2b90000,
    tableBase: b + 0x2b91000,
    packetBase: b + 0x2ba0000,
    indexOutput: b + 0x2bb0000,
    spanOutput: b + 0x2bc0000,
    poolTable: b + 0x31e0000,
    headerTable: b + 0x31f0000,
    utf8Table: b + 0x3200000,
    slot: b + 0x2b80,
  };
  const started = performance.now();
  const heapCaptureBytes = Math.ceil(0x600000 / oldPlan.cycle) *
    oldPlan.cycle;

  if (geometry.spanOutput + heapCaptureBytes > geometry.poolTable)
    throw Error('Fused helper heap capture overlaps its selector tables');
  let pool = null;
  if (dynamicBootstrap) {
    const records = [];
    let remaining = [...options.poolCandidates];

    // Match the host proof's progressive common-intersection search. A later
    // source becomes admissible only after every earlier candidate in the
    // current common heap has failed its exact allocator-node signature.
    while (remaining.length) {
      const commonStart = Math.max(...remaining);
      const commonEnd = Math.min(...remaining.map(candidate =>
        candidate + FS_HEAP_BYTES));
      const batch = remaining.map(candidate => {
        const node = candidate + ALLOCATOR_NODE_OFFSET;
        const source = sourceFor(oldPlan, node, 0x40);
        const logicalOffset = source.address - oldPlan.addressBias;
        const nodeOffset = node - source.address;
        const length = source.length;
        const admissible = source.address >= commonStart &&
          node + 0x40 <= commonEnd &&
          Number.isSafeInteger(logicalOffset) && logicalOffset >= 0 &&
          logicalOffset + length <= context.storageSize &&
          nodeOffset >= 0 && nodeOffset + 0x40 <= length;

        return admissible ?
          {candidate, node, logicalOffset, nodeOffset, length} : null;
      }).filter(Boolean);

      if (!batch.length) break;
      records.push(...batch);
      const consumed = new Set(batch.map(record => record.candidate));

      remaining = remaining.filter(candidate => !consumed.has(candidate));
    }
    if (!records.length)
      throw Error('The native-pool proof has no progressively safe node read');
    const bytes = Buffer.alloc(records.length * 24);

    records.forEach((record, index) => {
      bytes.writeBigUInt64LE(BigInt(record.logicalOffset), index * 24);
      bytes.writeBigUInt64LE(BigInt(record.nodeOffset), index * 24 + 8);
      bytes.writeBigUInt64LE(BigInt(record.length), index * 24 + 16);
    });
    pool = {records, bytes};
  }
  const universal = dynamicBootstrap ?
    universalHeaders.load(context.storageSize, oldPlan.cycle) : null;
  const table = dynamicBootstrap ? {
    bytes: universal.bytes,
    records: universal.templates,
    layout: 'universal-signed-header-template',
    templates: universal.templates,
    plannerMemoEntries: universal.plannerMemoEntries,
  } : headerTable(heapBase, context.storageSize,
    oldPlan.cycle, geometry.headerTable);
  const tableBytes = table.bytes;
  const tableSha256 = crypto.createHash('sha256').update(tableBytes).digest('hex');
  const plan = build({sdk: live.sdk,
    code: require('../app/thread-code.json').functions,
    eventCode: require('../app/event-code.json').functions,
    candidateHandle: context.candidateHandle,
    storageSize: context.storageSize,
    heapBase: heapBase || 0, bootstrapOffset: heapPlan?.readOffset || 0,
    bucketPeriod: oldPlan.cycle,
    ...geometry,
    headerRecords: table.records,
    secondPayload: transaction.secondPayload,
    markerOffset: transaction.markerOffset,
    phaseReadTemplate: transaction.phaseReadTemplate,
    phaseReadExpected: transaction.phaseReadExpected,
    pausedFlag: transaction.paused,
    continueFlag: transaction.continue,
    activeHeader: heapPlan?.bytes || oldPlan.bytes,
    ...(dynamicBootstrap ? {dynamicBootstrap: {
      poolTable: geometry.poolTable,
      poolRecords: pool.records.length,
      templateTable: geometry.headerTable,
      templateRecords: universal.templates,
      utf8Table: geometry.utf8Table,
      utf8Accept: universalHeaders.UTF8_ACCEPT,
      sdkToHeapBase: SDK_TO_HEAP_BASE,
      pausedFlag2: transaction.paused2,
      continueFlag2: transaction.continue2,
      thirdPayload: transaction.thirdPayload,
    }} : {}),
  });
  const native = require('../app/native-worker.cjs');

  await s.rpc.store64(transaction.paused, 0n);
  await s.rpc.store64(transaction.continue, 0n);
  await s.rpc.store64(transaction.paused2, 0n);
  await s.rpc.store64(transaction.continue2, 0n);
  const [prepared] = await native.prepareVMAll(s, [{
    base: geometry.frameBase, limit: geometry.frameLimit,
    slot: geometry.slot,
    options: {program: plan.program,
      stateBase: geometry.stateBase, tableBase: geometry.tableBase},
    label: context.label + '-retained-fused-discovery',
  }], {ranges: [
    {address: plan.packetBase, bytes: plan.image},
    {address: geometry.headerTable, bytes: tableBytes},
    ...(dynamicBootstrap ? [
      {address: geometry.poolTable, bytes: pool.bytes},
      {address: geometry.utf8Table, bytes: universal.utf8},
    ] : []),
  ]});
  const worker = await native.launchVM(s, prepared);

  return {worker, plan, geometry, pausedFlag: transaction.paused,
    headerImage: tableBytes,
    tableBytes: tableBytes.length,
    headerRecords: table.records, headerLayout: table.layout,
    headerTemplates: table.templates,
    plannerMemoEntries: table.plannerMemoEntries, tableSha256,
    dynamicBootstrap,
    ...(pool ? {poolRecords: pool.records} : {}),
    preparationMs: performance.now() - started};
}

async function cancel(context, prepared) {
  const native = require('../app/native-worker.cjs');

  await context.s.rpc.store64(
    prepared.geometry.stateBase + STATE.error, 3n);
  const eventCode = require('../app/event-code.json').functions;
  const wake = await context.s.rpc.call4(
    context.live.sdk + eventCode.signalAddress.offset,
    prepared.pausedFlag, 1, 0, 1);

  if (wake) throw Error('Fused helper cancellation wake failed: ' + wake);
  const result = await native.joinVM(context.s, prepared.worker, 5000);
  const state = Buffer.from(result.stateHex, 'hex');
  const status = Number(state.readBigUInt64LE(STATE.status));
  const error = Number(state.readBigUInt64LE(STATE.error));

  if (status !== 2 || error !== 3)
    throw Error('Fused helper did not reach its pre-trigger cancellation terminal');
  return {terminal: result.terminal, status, error};
}

async function join(context, prepared) {
  const result = await require('../app/native-worker.cjs')
    .joinVM(context.s, prepared.worker, 5000);
  const state = Buffer.from(result.stateHex, 'hex');
  const number = field => Number(state.readBigUInt64LE(STATE[field]));
  const status = number('status'), error = number('error');

  if (status === 2) {
    const templateCursor = number('templateCursor');
    const templateOffset = templateCursor - prepared.geometry.headerTable -
      HEADER_TEMPLATE_BYTES;
    const observedTemplate = prepared.dynamicBootstrap &&
      templateOffset >= 0 &&
      templateOffset + HEADER_TEMPLATE_BYTES <= prepared.headerImage.length ?
      await context.s.readOwned(templateCursor - HEADER_TEMPLATE_BYTES,
        HEADER_TEMPLATE_BYTES) : null;
    const expectedTemplate = observedTemplate ? prepared.headerImage.subarray(
      templateOffset, templateOffset + HEADER_TEMPLATE_BYTES) : null;

    return {
    result: {terminal: result.terminal,
      exhausted: result.exhausted, value: result.result.toString(),
      visits: result.visits, rowResultSha256: result.rowResultSha256},
    status, error, sdk: number('sdk'), heapBase: number('heapBase'),
    array: number('array'), owner: number('owner'),
    templateCursor,
    templateRemaining: number('templateRemaining'),
    templateDelta: state.readBigUInt64LE(STATE.templateDelta).toString(),
    headerBaseScratch:
      state.readBigUInt64LE(STATE.headerBaseScratch).toString(),
    dfaState: number('dfaState'), transactionPhase: number('transactionPhase'),
    tableBytes: prepared.tableBytes, headerRecords: prepared.headerRecords,
    headerLayout: prepared.headerLayout,
    headerTemplates: prepared.headerTemplates,
    plannerMemoEntries: prepared.plannerMemoEntries,
    tableSha256: prepared.tableSha256,
    preparationMs: prepared.preparationMs,
    ...(observedTemplate ? {
      previousTemplateIndex: templateOffset / HEADER_TEMPLATE_BYTES,
      observedPreviousTemplateHex: observedTemplate.toString('hex'),
      expectedPreviousTemplateHex: expectedTemplate.toString('hex'),
      previousTemplateMatches: observedTemplate.equals(expectedTemplate),
    } : {}),
    };
  }
  const recordAddress = number('recordAddress');
  const recordOffset = recordAddress - prepared.geometry.headerTable;
  let templateOffset, pointerBytes;

  if (prepared.dynamicBootstrap) {
    pointerBytes = 0;
    templateOffset = recordOffset;
  } else {
    if (recordOffset < 0 || recordOffset % HEADER_RECORD_BYTES !== 0 ||
        recordOffset + HEADER_RECORD_BYTES > prepared.headerImage.length)
      throw Error('Fused helper selected a header row outside its image');
    const templateAddress = Number(
      prepared.headerImage.readBigUInt64LE(recordOffset));

    templateOffset = templateAddress - prepared.geometry.headerTable;
    pointerBytes = prepared.headerRecords * HEADER_RECORD_BYTES;
  }

  if (templateOffset < pointerBytes ||
      (templateOffset - pointerBytes) % HEADER_TEMPLATE_BYTES !== 0 ||
      templateOffset + HEADER_TEMPLATE_BYTES > prepared.headerImage.length)
    throw Error('Fused helper selected a header template outside its image');
  const selected = prepared.headerImage.subarray(templateOffset,
    templateOffset + HEADER_TEMPLATE_BYTES);
  const headerReadOffset = Number(selected.readBigUInt64LE());
  const delta = selected.readBigInt64LE(8);
  const header = Buffer.alloc(0x28);

  selected.copy(header, 0, 16, 0x30);
  header.writeBigUInt64LE(BigInt.asUintN(64,
    BigInt(number('headerAddress')) + delta), 0x20);

  return {result: {terminal: result.terminal,
    exhausted: result.exhausted, value: result.result.toString(),
    visits: result.visits, rowResultSha256: result.rowResultSha256},
    status, error,
    sdk: number('sdk'), heapBase: number('heapBase'),
    array: number('array'), owner: number('owner'),
    class51Count: number('count51'), class55Count: number('count55'),
    firstClass51: Number(state.readBigUInt64LE(STATE.list51)),
    firstClass55: Number(state.readBigUInt64LE(STATE.list55)),
    recordAddress,
    logicalOffset: number('logicalOffset'),
    recordOutput: number('recordOutput'),
    outputCursor: number('outputCursor'),
    ipcResult: state.readUInt32LE(STATE.ipcResult),
    headerAddress: number('headerAddress'),
    headerReadOffset,
    headerHex: header.toString('hex'),
    tableBytes: prepared.tableBytes, headerRecords: prepared.headerRecords,
    headerLayout: prepared.headerLayout,
    headerTemplates: prepared.headerTemplates,
    plannerMemoEntries: prepared.plannerMemoEntries,
    tableSha256: prepared.tableSha256,
    preparationMs: prepared.preparationMs};
}

async function diagnose(context, prepared) {
  const fields = {};
  const state = await context.s.readOwned(
    prepared.geometry.stateBase, STATE.bytes);

  for (const [name, offset] of Object.entries(STATE)) {
    if (name !== 'bytes' && offset + 8 <= state.length)
      fields[name] = state.readBigUInt64LE(offset).toString();
  }
  const flagAddresses = [prepared.pausedFlag,
    context.transaction.continue,
    context.transaction.paused2,
    context.transaction.continue2];
  const flagBytes = await context.s.readOwnedMany(flagAddresses.map(address =>
    ({address, bytes: 8})));

  return {fields, phaseWords: flagBytes.map((bytes, index) => ({
    address: flagAddresses[index], hex: bytes.toString('hex'),
    set: bytes.readBigUInt64LE() !== 0n,
  }))};
}

module.exports = {prepare, join, cancel, diagnose,
  headerTable};
