// Discover the native pool and active cache array/owner while the first
// retained trigger's Commit and guards remain live. Transaction phase words
// use the address arbiter so a publish that precedes a wait cannot be lost.
const {packet} = require('../../shared/ipc.cjs');
const functions = require('../../shared/sdk-functions.json');
const {allocatorHeader, TOTAL_PAGES, PAGE_TO_SPAN_OFFSET,
  PAGE_CLASS_OFFSET} = require('../memory/standard-allocator-state.cjs');

const u64 = value => {
  const bytes = Buffer.alloc(8);

  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};

const STATE = Object.freeze({
  status: 0x00,
  error: 0x08,
  pageRemaining: 0x10,
  classCursor: 0x18,
  spanCursor: 0x20,
  pageAddress: 0x28,
  currentSpan: 0x30,
  last51: 0x38,
  last55: 0x40,
  count51: 0x48,
  count55: 0x50,
  list51Cursor: 0x58,
  list55Cursor: 0x60,
  readCursor: 0x68,
  readRemaining: 0x70,
  outputCursor: 0x78,
  logicalOffset: 0x80,
  recordAddress: 0x88,
  recordOutput: 0x90,
  recordStore: 0x98,
  spanRemaining: 0xa0,
  chunkAddress: 0xa8,
  chunkBuffer: 0xb0,
  chunkRemaining: 0xb8,
  arrayCount: 0xc0,
  array: 0xc8,
  arrayBuffer: 0xd0,
  ownerCount: 0xd8,
  owner: 0xe0,
  ownerBuffer: 0xe8,
  fieldCursor: 0xf0,
  headerCursor: 0xf8,
  headerRemaining: 0x100,
  headerReadOffset: 0x108,
  headerAddress: 0x110,
  readPages: 0x118,
  ipcResult: 0x120,
  pageBuffer: 0x128,
  pageHeaderCursor: 0x130,
  headerBaseScratch: 0x138,
  poolRecordCursor: 0x140,
  poolRemaining: 0x148,
  poolReadOffset: 0x150,
  poolNodeOffset: 0x158,
  poolNodeCursor: 0x160,
  poolMatchCount: 0x168,
  sdk: 0x170,
  heapBase: 0x178,
  expectedSpanIndex: 0x180,
  expectedClassIndex: 0x188,
  templateCursor: 0x190,
  templateRemaining: 0x198,
  templateDelta: 0x1a0,
  dfaState: 0x1a8,
  dfaCursor: 0x1b0,
  transactionPhase: 0x1b8,
  poolReadLength: 0x1c0,
  spanDescriptorCursor: 0x1c8,
  poolLinkResidue: 0x1e0,
  list51: 0x200,
  list55: 0x400,
  bytes: 0x800,
});

const MAX_CLASS51 = 16;
const MAX_CLASS55 = 32;
const HEADER_RECORD_BYTES = 8;
const HEADER_TEMPLATE_BYTES = 0x30;

function build(options) {
  const {sdk, code, candidateHandle, storageSize, heapBase, bootstrapOffset,
    bucketPeriod,
    stateBase, packetBase, indexOutput, spanOutput, headerTable,
    headerRecords, secondPayload, markerOffset, phaseReadTemplate,
    phaseReadExpected, pausedFlag, continueFlag, activeHeader} =
    options;
  const dynamic = options.dynamicBootstrap || null;
  const heapBytes = TOTAL_PAGES * 0x1000;
  const readGroups = Math.ceil(heapBytes / bucketPeriod);
  const indexTemplate = packetBase;
  const indexActive = packetBase + 0x1000;
  const spanTemplate = packetBase + 0x2000;
  const spanActive = packetBase + 0x3000;
  const poolTemplate = packetBase + 0x4000;
  const poolActive = packetBase + 0x5000;
  const spanDescriptorTable = packetBase + (dynamic ? 0x6000 : 0x4000);

  const state = Buffer.alloc(STATE.bytes);
  state.writeBigUInt64LE(BigInt(TOTAL_PAGES), STATE.pageRemaining);
  state.writeBigUInt64LE(BigInt(indexOutput + PAGE_CLASS_OFFSET),
    STATE.classCursor);
  state.writeBigUInt64LE(BigInt(indexOutput + PAGE_TO_SPAN_OFFSET),
    STATE.spanCursor);
  state.writeBigUInt64LE(BigInt(heapBase || 0), STATE.pageAddress);
  state.writeBigUInt64LE(BigInt(spanOutput), STATE.pageBuffer);
  state.writeBigUInt64LE(BigInt(stateBase + STATE.list51), STATE.list51Cursor);
  state.writeBigUInt64LE(BigInt(stateBase + STATE.list55), STATE.list55Cursor);
  state.writeBigUInt64LE(BigInt(spanOutput), STATE.outputCursor);
  state.writeBigUInt64LE(BigInt(spanDescriptorTable),
    STATE.spanDescriptorCursor);
  state.writeBigUInt64LE(BigInt(headerTable), STATE.pageHeaderCursor);
  if (dynamic) {
    state.writeBigUInt64LE(BigInt(dynamic.poolTable), STATE.poolRecordCursor);
    state.writeBigUInt64LE(BigInt(dynamic.poolRecords), STATE.poolRemaining);
    state.writeBigUInt64LE(BigInt(dynamic.templateTable), STATE.templateCursor);
    state.writeBigUInt64LE(BigInt(dynamic.templateRecords),
      STATE.templateRemaining);
  }

  const image = Buffer.alloc(dynamic ? 0x7000 : 0x5000);
  const indexPacket = packet(0,
    Buffer.concat([u64(bootstrapOffset || 0), u64(0x5000)]),
    {receive: [{address: indexOutput, size: 0x5000, mode: 1}]});
  const spanPacket = packet(0, Buffer.concat([u64(0), u64(bucketPeriod)]),
    {receive: [{address: spanOutput, size: bucketPeriod, mode: 1}]});

  indexPacket.copy(image, indexTemplate - packetBase);
  spanPacket.copy(image, spanTemplate - packetBase);
  if (dynamic) packet(0, Buffer.concat([u64(0), u64(bucketPeriod)]),
    {receive: [{address: spanOutput, size: bucketPeriod, mode: 1}]})
    .copy(image, poolTemplate - packetBase);
  for (let index = 0; index < readGroups; index++) {
    const encoded = packet(0, Buffer.concat([u64(0), u64(bucketPeriod)]),
      {receive: [{address: spanOutput + index * bucketPeriod,
        size: bucketPeriod, mode: 1}]});

    encoded.copy(image, spanDescriptorTable - packetBase + index * 8,
      12, 20);
  }

  const call = (name, args = [0, 0, 0, 0], label = name) =>
    ({function: sdk + code[name].offset, args, name: label});
  const sdkCall = (offset, args, label) =>
    ({function: sdk + offset, args, name: label});
  const prior = (result, bits = 64) => ({result, bits});
  const state64 = field => ({state64: STATE[field]});
  const copy = (destination, source, bytes, label) =>
    sdkCall(code.memcpy.offset, [destination, source, bytes, 0], label);
  const always = label => call('equal64', [1, 1, 0, 0], label);
  const waitWord = (name, address, next) => {
    const sleep = name + '-sleep';

    branch(name, [],
      sdkCall(options.eventCode.signalAddress.offset,
        [address, 1, 1, 1], name + '-consume'),
      next, sleep);
    branch(sleep, [], sdkCall(options.eventCode.waitAddress.offset,
      [address, 2, 0, -1], name + '-address-wait'), name, name);
  };
  // SignalAndIncrementIfEqual changes zero to one and wakes a waiter while the
  // address arbiter holds the scheduler lock. The waiter uses the same
  // operation to consume one to two, giving the protected transaction data a
  // release/acquire handoff as well as preventing a lost wake.
  const publishWord = (address, label) => [
    sdkCall(options.eventCode.signalAddress.offset,
      [address, 1, 0, 1], label + '-publish'),
  ];
  const blocks = {};
  const branch = (name, prefix, test, zero, nonzero, normalized = false,
    maxVisits) => {
    blocks[name] = {prefix, test, zero, nonzero,
      ...(normalized ? {normalized: true} : {}),
      ...(maxVisits === undefined ? {} : {maxVisits})};
  };
  const jump = (name, prefix, next) =>
    branch(name, prefix, always(name + '-next'), 'failure', next, true);
  const combine = (calls, indices, label) => {
    let result = indices[0];

    for (const index of indices.slice(1)) {
      calls.push(call('and32', [prior(result, 32), prior(index, 32), 0, 0],
        label));
      result = calls.length - 1;
    }
    return result;
  };
  const send = (name, active, next) => {
    branch(name + '-transport', [],
      sdkCall(functions.send.offset, [active, 0x1000, candidateHandle, 0],
        name + '-send'), next, 'failure');
    branch(name + '-result', [], call('memoryZero32',
      [active + 24, 0, 0, 0], name + '-result'),
    'failure', next, true);
  };

  function addTemplateScan(name, targetField, payload, success, failure) {
    const init = name + '-init';
    const candidate = name + '-candidate';
    const valid = name + '-valid';
    const advance = name + '-advance';
    const more = name + '-more';

    jump(init, [
      call('store64', [stateBase + STATE.templateCursor,
        dynamic.templateTable, 0, 0], name + '-table'),
      call('store64', [stateBase + STATE.templateRemaining,
        dynamic.templateRecords, 0, 0], name + '-count'),
    ], candidate);

    const materialize = [
      copy(stateBase + STATE.headerReadOffset,
        state64('templateCursor'), 8, name + '-read-offset'),
      copy(stateBase + STATE.dfaCursor,
        stateBase + STATE.templateCursor, 8, name + '-delta-cursor'),
      call('addMemory64', [stateBase + STATE.dfaCursor, 8, 0, 0],
        name + '-delta-offset'),
      copy(stateBase + STATE.templateDelta,
        state64('dfaCursor'), 8, name + '-delta'),
      copy(stateBase + STATE.dfaCursor,
        stateBase + STATE.templateCursor, 8, name + '-prefix-cursor'),
      call('addMemory64', [stateBase + STATE.dfaCursor, 16, 0, 0],
        name + '-prefix-offset'),
      copy(payload + markerOffset, state64('dfaCursor'), 0x20,
        name + '-prefix'),
      copy(stateBase + STATE.headerBaseScratch,
        stateBase + STATE[targetField], 8, name + '-target'),
      call('addMemory64', [stateBase + STATE.headerBaseScratch,
        state64('templateDelta'), 0, 0], name + '-base'),
      copy(payload + markerOffset + 0x20,
        stateBase + STATE.headerBaseScratch, 8, name + '-patch-base'),
      call('store64', [stateBase + STATE.dfaState,
        dynamic.utf8Accept, 0, 0], name + '-dfa-start'),
    ];

    for (let offset = 0; offset < 8; offset++) {
      const byte = materialize.push(call('load32',
        [stateBase + STATE.headerBaseScratch + offset, 0, 0, 0],
        name + '-byte-' + offset)) - 1;
      const masked = materialize.push(call('and32',
        [prior(byte, 32), 0xff, 0, 0], name + '-mask-' + offset)) - 1;
      const scaled = materialize.push(call('scaleBool8',
        [0, prior(masked, 32), 0, 0], name + '-scale-' + offset)) - 1;

      materialize.push(
        call('store64', [stateBase + STATE.dfaCursor,
          dynamic.utf8Table, 0, 0], name + '-dfa-table-' + offset),
        call('addMemory64', [stateBase + STATE.dfaCursor,
          state64('dfaState'), 0, 0], name + '-dfa-row-' + offset),
        call('addMemory64', [stateBase + STATE.dfaCursor,
          prior(scaled), 0, 0], name + '-dfa-byte-' + offset),
        copy(stateBase + STATE.dfaState,
          state64('dfaCursor'), 8, name + '-dfa-next-' + offset));
    }
    branch(candidate, materialize, call('memoryEqualValue64',
      [stateBase + STATE.dfaState, dynamic.utf8Accept, 0, 0],
      name + '-utf8-valid'), advance, valid, true,
    dynamic.templateRecords);
    jump(valid, [], success);
    jump(advance, [
      call('addMemory64', [stateBase + STATE.templateCursor,
        HEADER_TEMPLATE_BYTES, 0, 0], name + '-next-template'),
      call('decrementMemory64', [stateBase + STATE.templateRemaining,
        0, 0, 0], name + '-remaining'),
    ], more);
    branch(more, [], call('memoryNonzero64',
      [stateBase + STATE.templateRemaining, 0, 0, 0], name + '-more'),
    failure, candidate, true, dynamic.templateRecords);
    return init;
  }

  if (dynamic) {
    jump('pool-read-prepare', [
      copy(stateBase + STATE.poolReadOffset,
        state64('poolRecordCursor'), 8, 'pool-read-offset'),
      call('addMemory64', [stateBase + STATE.poolRecordCursor, 8, 0, 0],
        'pool-node-offset-field'),
      copy(stateBase + STATE.poolNodeOffset,
        state64('poolRecordCursor'), 8, 'pool-node-offset'),
      call('addMemory64', [stateBase + STATE.poolRecordCursor, 8, 0, 0],
        'pool-read-length-field'),
      copy(stateBase + STATE.poolReadLength,
        state64('poolRecordCursor'), 8, 'pool-read-length'),
      copy(poolActive, poolTemplate, 0x1000, 'pool-request-reset'),
      copy(poolActive + 0x30, stateBase + STATE.poolReadOffset, 8,
        'pool-request-offset'),
      copy(poolActive + 0x38, stateBase + STATE.poolReadLength, 8,
        'pool-request-length'),
      copy(poolActive + 8, stateBase + STATE.poolReadLength, 4,
        'pool-receive-length'),
    ], 'pool-read-send');
    branch('pool-read-send', [], sdkCall(functions.send.offset,
      [poolActive, 0x1000, candidateHandle, 0], 'pool-read-send'),
    'pool-read-result', 'bootstrap-failure');
    branch('pool-read-result', [], call('memoryZero32',
      [poolActive + 24, 0, 0, 0], 'pool-read-result'),
    'bootstrap-failure', 'pool-node-check', true);

    const poolChecks = [
      call('store64', [stateBase + STATE.poolNodeCursor,
        spanOutput, 0, 0], 'pool-node-base'),
      call('addMemory64', [stateBase + STATE.poolNodeCursor,
        state64('poolNodeOffset'), 0, 0], 'pool-node-address'),
      copy(stateBase + STATE.dfaCursor,
        stateBase + STATE.poolNodeCursor, 8, 'pool-previous-cursor'),
      call('addMemory64', [stateBase + STATE.dfaCursor, 8, 0, 0],
        'pool-previous-offset'),
      call('memoryEqual64', [state64('poolNodeCursor'),
        state64('dfaCursor'), 0, 0], 'pool-links-equal'),
      call('addMemory64', [stateBase + STATE.dfaCursor, 8, 0, 0],
        'pool-extent-offset'),
      call('memoryEqualValue64', [state64('dfaCursor'),
        0xe00000, 0, 0], 'pool-extent'),
      call('load32', [state64('poolNodeCursor'), 0, 0, 0],
        'pool-next-low'),
      call('and32', [prior(7, 32), 0xfffff, 0, 0],
        'pool-next-residue'),
      call('store64', [stateBase + STATE.poolLinkResidue,
        prior(8, 32), 0, 0], 'pool-save-residue'),
      copy(stateBase + STATE.dfaCursor,
        stateBase + STATE.poolNodeCursor, 8, 'pool-high-cursor'),
      call('addMemory64', [stateBase + STATE.dfaCursor, 4, 0, 0],
        'pool-high-offset'),
      call('load32', [state64('dfaCursor'), 0, 0, 0], 'pool-next-high'),
      call('and32', [prior(12, 32), 0xffffff80, 0, 0],
        'pool-next-high-bits'),
      call('equal64', [prior(13, 32), 0, 0, 0], 'pool-next-range'),
    ];
    const poolMatch = combine(poolChecks, [4, 6, 14], 'pool-node-match');

    branch('pool-node-check', poolChecks, {result: poolMatch},
      'pool-record-advance', 'pool-profile-b', true,
    dynamic.poolRecords);
    branch('pool-profile-b', [], call('memoryEqualValue64',
      [stateBase + STATE.poolLinkResidue,
        dynamic.poolProfiles[0].linkResidue, 0, 0], 'pool-profile-b'),
    'pool-profile-a', 'pool-node-record-b', true);
    branch('pool-profile-a', [], call('memoryEqualValue64',
      [stateBase + STATE.poolLinkResidue,
        dynamic.poolProfiles[1].linkResidue, 0, 0], 'pool-profile-a'),
    'pool-record-advance', 'pool-node-record-a', true);
    const recordPool = (name, profile) => jump(name, [
      copy(stateBase + STATE.sdk, state64('poolNodeCursor'), 8,
        name + '-sdk-pointer'),
      call('addMemory64', [stateBase + STATE.sdk,
        -profile.sdkFromLink, 0, 0], name + '-sdk-base'),
      copy(stateBase + STATE.heapBase, stateBase + STATE.sdk, 8,
        name + '-heap-base'),
      call('addMemory64', [stateBase + STATE.heapBase,
        -profile.sdkToHeapBase, 0, 0], name + '-heap-relation'),
      call('addMemory64', [stateBase + STATE.poolMatchCount, 1, 0, 0],
        name + '-match-count'),
    ], 'pool-layout');
    recordPool('pool-node-record-b', dynamic.poolProfiles[0]);
    recordPool('pool-node-record-a', dynamic.poolProfiles[1]);
    jump('pool-record-advance', [
      call('addMemory64', [stateBase + STATE.poolRecordCursor, 8, 0, 0],
        'pool-next-record'),
      call('decrementMemory64', [stateBase + STATE.poolRemaining, 0, 0, 0],
        'pool-record-count'),
    ], 'pool-record-more');
    branch('pool-record-more', [], call('memoryNonzero64',
      [stateBase + STATE.poolRemaining, 0, 0, 0], 'pool-record-more'),
    'bootstrap-failure', 'pool-read-prepare', true, dynamic.poolRecords);
    jump('pool-layout', [
      copy(stateBase + STATE.pageAddress, stateBase + STATE.heapBase, 8,
        'pool-page-address'),
      copy(stateBase + STATE.expectedSpanIndex,
        stateBase + STATE.heapBase, 8, 'pool-span-index'),
      call('addMemory64', [stateBase + STATE.expectedSpanIndex,
        PAGE_TO_SPAN_OFFSET, 0, 0], 'pool-span-index-offset'),
      copy(stateBase + STATE.expectedClassIndex,
        stateBase + STATE.heapBase, 8, 'pool-class-index'),
      call('addMemory64', [stateBase + STATE.expectedClassIndex,
        PAGE_CLASS_OFFSET, 0, 0], 'pool-class-index-offset'),
    ], 'heap-header-template-init');

    addTemplateScan('heap-header-template', 'heapBase', secondPayload,
      'heap-header-ready', 'bootstrap-failure');
    jump('heap-header-ready', [
      copy(indexTemplate + 0x30,
        stateBase + STATE.headerReadOffset, 8, 'heap-index-read-offset'),
      call('store64', [stateBase + STATE.transactionPhase, 1, 0, 0],
        'heap-phase-one'),
      ...publishWord(continueFlag, 'heap-release-trigger'),
    ], 'heap-wait-trigger');
    waitWord('heap-wait-trigger', dynamic.pausedFlag2, 'heap-trigger-ready');
    jump('heap-trigger-ready', [
      call('store64', [stateBase + STATE.transactionPhase, 2, 0, 0],
        'heap-phase-two'),
    ], 'index-read');
  }

  // Read and authenticate the allocator index exposed by trigger one.
  branch('index-read', [copy(indexActive, indexTemplate, 0x1000,
    'index-reset')], sdkCall(functions.send.offset,
    [indexActive, 0x1000, candidateHandle, 0], 'index-send'),
  'index-result', 'failure');
  branch('index-result', [], call('memoryZero32',
    [indexActive + 24, 0, 0, 0], 'index-result'),
  'failure', 'index-header', true);
  const indexChecks = dynamic ? [
    call('memoryEqualValue64', [indexOutput, TOTAL_PAGES, 0, 0],
      'index-header-pages'),
    call('memoryEqual64', [indexOutput + 8,
      stateBase + STATE.expectedSpanIndex, 0, 0], 'index-header-spans'),
    call('memoryEqual64', [indexOutput + 16,
      stateBase + STATE.expectedClassIndex, 0, 0], 'index-header-classes'),
  ] : [];
  if (!dynamic) {
    const expectedHeader = allocatorHeader(heapBase);

    for (let offset = 0; offset < expectedHeader.length; offset += 8) {
      indexChecks.push(call('memoryEqualValue64',
        [indexOutput + offset, expectedHeader.readBigUInt64LE(offset), 0, 0],
        'index-header-' + offset.toString(16)));
    }
  }
  const indexHeader = combine(indexChecks,
    indexChecks.map((_, index) => index), 'index-header-all');

  branch('index-header', indexChecks, {result: indexHeader},
    'failure', 'page-class', true);

  // Walk the allocator page index once and retain each unique class span.
  const classCalls = [
    call('load32', [state64('classCursor'), 0, 0, 0], 'page-class-load'),
    call('and32', [prior(0, 32), 0xff, 0, 0], 'page-class-byte'),
    call('equal64', [prior(1, 32), 51, 0, 0], 'page-class-51'),
  ];
  branch('page-class', classCalls, {result: 2}, 'page-class-55',
    'page-record-51', true, TOTAL_PAGES);
  const class55 = [
    call('load32', [state64('classCursor'), 0, 0, 0], 'page-class55-load'),
    call('and32', [prior(0, 32), 0xff, 0, 0], 'page-class55-byte'),
    call('equal64', [prior(1, 32), 55, 0, 0], 'page-class-55'),
  ];
  branch('page-class-55', class55, {result: 2}, 'page-advance',
    'page-record-55', true, TOTAL_PAGES);

  function recordClass(name, lastField, cursorField, countField, next,
      includeHeader = false) {
    const capture = [
      copy(stateBase + STATE.currentSpan, state64('spanCursor'), 8,
        name + '-span'),
      call('memoryEqual64', [stateBase + STATE.currentSpan,
        stateBase + STATE[lastField], 0, 0], name + '-repeat'),
    ];
    branch(name, capture, {result: 1}, name + '-new', next, true,
      TOTAL_PAGES);
    jump(name + '-new', [
      copy(stateBase + STATE[lastField], stateBase + STATE.currentSpan, 8,
        name + '-remember-span'),
      copy(state64(cursorField), stateBase + STATE.pageAddress, 8,
        name + '-store-address'),
      call('addMemory64', [stateBase + STATE[cursorField], 8, 0, 0],
        name + '-select-output-field'),
      copy(state64(cursorField), stateBase + STATE.pageBuffer, 8,
        name + '-store-output'),
      call('addMemory64', [stateBase + STATE[cursorField], 8, 0, 0],
        name + '-advance-list'),
      ...(includeHeader ? [
        copy(state64(cursorField), stateBase + STATE.pageHeaderCursor, 8,
          name + '-store-header'),
        call('addMemory64', [stateBase + STATE[cursorField], 8, 0, 0],
          name + '-advance-header'),
      ] : []),
      call('addMemory64', [stateBase + STATE[countField], 1, 0, 0],
        name + '-count'),
    ], next);
  }
  recordClass('page-record-51', 'last51', 'list51Cursor', 'count51',
    'page-advance', true);
  recordClass('page-record-55', 'last55', 'list55Cursor', 'count55',
    'page-advance');
  const advancePage = [
    call('addMemory64', [stateBase + STATE.classCursor, 1, 0, 0],
      'page-class-next'),
    call('addMemory64', [stateBase + STATE.spanCursor, 8, 0, 0],
      'page-span-next'),
    call('addMemory64', [stateBase + STATE.pageAddress, 0x1000, 0, 0],
      'page-address-next'),
    call('addMemory64', [stateBase + STATE.pageBuffer, 0x1000, 0, 0],
      'page-buffer-next'),
    call('addMemory64', [stateBase + STATE.pageHeaderCursor,
      8 * HEADER_RECORD_BYTES, 0, 0], 'page-header-next'),
    call('decrementMemory64', [stateBase + STATE.pageRemaining, 0, 0, 0],
      'page-count-next'),
  ];
  branch('page-advance', advancePage, call('memoryNonzero64',
    [stateBase + STATE.pageRemaining, 0, 0, 0], 'page-more'),
  'span-counts', 'page-class', true, TOTAL_PAGES);
  const countChecks = [
    call('memoryNonzero64', [stateBase + STATE.count51, 0, 0, 0],
      'class51-present'),
    call('memoryNonzero64', [stateBase + STATE.count55, 0, 0, 0],
      'class55-present'),
    call('memoryLessThan64', [stateBase + STATE.count51,
      stateBase + STATE.count55, 0, 0], 'count-order-diagnostic'),
  ];
  // The third call is diagnostic only; bounds are enforced when list cursors
  // reach their fixed limits below.
  const present = combine(countChecks, [0, 1], 'span-counts-present');

  branch('span-counts', countChecks, {result: present}, 'failure',
    'read-all-init', true);

  // The retained mapping permits reads only at bucket-period boundaries.
  // Snapshot the complete bounded allocator region into one linear application
  // buffer, then use the page-position pointers recorded above.
  jump('read-all-init', [
    ...(dynamic ? [copy(stateBase + STATE.logicalOffset,
      stateBase + STATE.headerReadOffset, 8, 'read-all-offset')] :
      [call('store64', [stateBase + STATE.logicalOffset,
        bootstrapOffset, 0, 0], 'read-all-offset')]),
    call('store64', [stateBase + STATE.outputCursor,
      spanOutput, 0, 0], 'read-all-output'),
    call('store64', [stateBase + STATE.readRemaining,
      readGroups, 0, 0], 'read-all-count'),
  ], 'read-group-prepare');
  const prepareGroup = [
    copy(spanActive, spanTemplate, 0x1000, 'span-reset'),
    copy(spanActive + 0x30, stateBase + STATE.logicalOffset, 8,
      'span-patch-offset'),
    copy(spanActive + 12, state64('spanDescriptorCursor'), 8,
      'span-patch-output-descriptor'),
  ];
  branch('read-group-prepare', prepareGroup,
    sdkCall(functions.send.offset,
      [spanActive, 0x1000, candidateHandle, 0], 'span-send'),
  'read-group-result', 'failure', false, readGroups);
  branch('read-group-result', [copy(stateBase + STATE.ipcResult,
    spanActive + 24, 4, 'span-capture-result')], call('memoryZero32',
    [stateBase + STATE.ipcResult, 0, 0, 0], 'span-result'),
  'failure', 'read-group-advance', true, readGroups);
  jump('read-group-advance', [
    call('addMemory64', [stateBase + STATE.logicalOffset,
      bucketPeriod, 0, 0],
      'span-logical-next'),
    call('addMemory64', [stateBase + STATE.outputCursor,
      bucketPeriod, 0, 0],
      'span-output-next'),
    call('addMemory64', [stateBase + STATE.spanDescriptorCursor,
      8, 0, 0], 'span-descriptor-next'),
    call('decrementMemory64', [stateBase + STATE.readRemaining, 0, 0, 0],
      'span-group-count'),
  ], 'read-group-more');
  branch('read-group-more', [], call('memoryNonzero64',
    [stateBase + STATE.readRemaining, 0, 0, 0], 'span-group-more'),
  'scan-array-init', 'read-group-prepare', true, readGroups);

  // Scan the bounded class-51 chunks for the unique active descriptor.
  jump('scan-array-init', [
    call('store64', [stateBase + STATE.readCursor,
      stateBase + STATE.list51, 0, 0], 'array-list'),
    copy(stateBase + STATE.spanRemaining,
      stateBase + STATE.count51, 8, 'array-spans'),
  ], 'scan-array-span');
  jump('scan-array-span', [
    copy(stateBase + STATE.chunkAddress, state64('readCursor'), 8,
      'array-span-address'),
    copy(stateBase + STATE.recordStore,
      stateBase + STATE.readCursor, 8, 'array-output-field'),
    call('addMemory64', [stateBase + STATE.recordStore, 8, 0, 0],
      'array-output-offset'),
    copy(stateBase + STATE.chunkBuffer, state64('recordStore'), 8,
      'array-span-output'),
    call('addMemory64', [stateBase + STATE.recordStore, 8, 0, 0],
      'array-header-field'),
    copy(stateBase + STATE.headerCursor, state64('recordStore'), 8,
      'array-span-header'),
    call('store64', [stateBase + STATE.chunkRemaining, 8, 0, 0],
      'array-chunks'),
  ], 'scan-array-check');
  const arrayChecks = [
    ...(dynamic ? [call('memoryEqual64', [state64('chunkBuffer'),
      secondPayload + markerOffset, 0, 0], 'array-header-0')] :
      [call('memoryEqualValue64', [state64('chunkBuffer'),
        activeHeader.readBigUInt64LE(0), 0, 0], 'array-header-0')]),
    copy(stateBase + STATE.fieldCursor,
      stateBase + STATE.chunkBuffer, 8, 'array-header-cursor'),
    call('addMemory64', [stateBase + STATE.fieldCursor, 8, 0, 0],
      'array-header-offset'),
    ...(dynamic ? [call('memoryEqual64', [state64('fieldCursor'),
      secondPayload + markerOffset + 8, 0, 0], 'array-header-8')] :
      [call('memoryEqualValue64', [state64('fieldCursor'),
        activeHeader.readBigUInt64LE(8), 0, 0], 'array-header-8')]),
  ];
  const arrayMatch = combine(arrayChecks, [0, 3], 'array-header-match');

  branch('scan-array-check', arrayChecks, {result: arrayMatch},
    'scan-array-next', 'scan-array-record', true, MAX_CLASS51 * 8);
  jump('scan-array-record', [
    copy(stateBase + STATE.array,
      stateBase + STATE.chunkAddress, 8, 'array-select-address'),
    copy(stateBase + STATE.arrayBuffer,
      stateBase + STATE.chunkBuffer, 8, 'array-select-buffer'),
    copy(stateBase + STATE.recordAddress,
      stateBase + STATE.headerCursor, 8, 'array-select-header'),
    call('addMemory64', [stateBase + STATE.arrayCount, 1, 0, 0],
      'array-count'),
  ], 'scan-array-next');
  jump('scan-array-next', [
    call('addMemory64', [stateBase + STATE.chunkAddress, 0x600, 0, 0],
      'array-address-next'),
    call('addMemory64', [stateBase + STATE.chunkBuffer, 0x600, 0, 0],
      'array-buffer-next'),
    call('addMemory64', [stateBase + STATE.headerCursor,
      HEADER_RECORD_BYTES, 0, 0], 'array-header-next'),
    call('decrementMemory64', [stateBase + STATE.chunkRemaining, 0, 0, 0],
      'array-chunk-count'),
  ], 'scan-array-chunks');
  branch('scan-array-chunks', [], call('memoryNonzero64',
    [stateBase + STATE.chunkRemaining, 0, 0, 0], 'array-more-chunks'),
  'scan-array-span-next', 'scan-array-check', true, MAX_CLASS51 * 8);
  jump('scan-array-span-next', [
    call('addMemory64', [stateBase + STATE.readCursor, 16, 0, 0],
      'array-record-next'),
    call('addMemory64', [stateBase + STATE.readCursor, 8, 0, 0],
      'array-header-record-next'),
    call('decrementMemory64', [stateBase + STATE.spanRemaining, 0, 0, 0],
      'array-span-count'),
  ], 'scan-array-spans');
  branch('scan-array-spans', [], call('memoryNonzero64',
    [stateBase + STATE.spanRemaining, 0, 0, 0], 'array-more-spans'),
  'scan-array-exact', 'scan-array-span', true, MAX_CLASS51);
  branch('scan-array-exact', [], call('memoryEqualValue64',
    [stateBase + STATE.arrayCount, 1, 0, 0], 'array-exact'),
  'failure', 'scan-owner-init', true);

  // Scan class-55 owners and require the exact owner pointing to that array.
  jump('scan-owner-init', [
    call('store64', [stateBase + STATE.readCursor,
      stateBase + STATE.list55, 0, 0], 'owner-list'),
    copy(stateBase + STATE.spanRemaining,
      stateBase + STATE.count55, 8, 'owner-spans'),
  ], 'scan-owner-span');
  jump('scan-owner-span', [
    copy(stateBase + STATE.chunkAddress, state64('readCursor'), 8,
      'owner-span-address'),
    copy(stateBase + STATE.recordStore,
      stateBase + STATE.readCursor, 8, 'owner-output-field'),
    call('addMemory64', [stateBase + STATE.recordStore, 8, 0, 0],
      'owner-output-offset'),
    copy(stateBase + STATE.chunkBuffer, state64('recordStore'), 8,
      'owner-span-output'),
    call('store64', [stateBase + STATE.chunkRemaining, 5, 0, 0],
      'owner-chunks'),
  ], 'scan-owner-check');
  const ownerChecks = [];
  const ownerField = (offset, value, label, bytes = 8) => {
    ownerChecks.push(copy(stateBase + STATE.fieldCursor,
      stateBase + STATE.chunkBuffer, 8, label + '-cursor'));
    ownerChecks.push(call('addMemory64', [stateBase + STATE.fieldCursor,
      0x7a0 + offset, 0, 0], label + '-offset'));
    if (bytes === 4) {
      ownerChecks.push(call('load32', [state64('fieldCursor'), 0, 0, 0],
        label + '-load'));
      ownerChecks.push(call('equal64',
        [prior(ownerChecks.length - 1, 32), value, 0, 0], label));
    } else ownerChecks.push(call('memoryEqualValue64',
      [state64('fieldCursor'), value, 0, 0], label));
    return ownerChecks.length - 1;
  };
  const ownerResults = [
    ownerField(0x20, storageSize, 'owner-size'),
    ownerField(0x28, 0x4000, 'owner-block'),
    ownerField(0x50, 0x5a0, 'owner-array-size'),
    ownerField(0x58, 10, 'owner-count', 4),
    ownerField(0x60, 14, 'owner-shift'),
  ];
  ownerChecks.push(copy(stateBase + STATE.fieldCursor,
    stateBase + STATE.chunkBuffer, 8, 'owner-array-cursor'));
  ownerChecks.push(call('addMemory64', [stateBase + STATE.fieldCursor,
    0x7a0 + 0x48, 0, 0], 'owner-array-offset'));
  ownerChecks.push(call('memoryEqual64', [state64('fieldCursor'),
    stateBase + STATE.array, 0, 0], 'owner-array'));
  ownerResults.push(ownerChecks.length - 1);
  const ownerMatch = combine(ownerChecks, ownerResults, 'owner-match');

  branch('scan-owner-check', ownerChecks, {result: ownerMatch},
    'scan-owner-next', 'scan-owner-record', true, MAX_CLASS55 * 5);
  jump('scan-owner-record', [
    copy(stateBase + STATE.owner,
      stateBase + STATE.chunkAddress, 8, 'owner-select-address'),
    call('addMemory64', [stateBase + STATE.owner, 0x7a0, 0, 0],
      'owner-select-member'),
    copy(stateBase + STATE.ownerBuffer,
      stateBase + STATE.chunkBuffer, 8, 'owner-select-buffer'),
    call('addMemory64', [stateBase + STATE.ownerBuffer, 0x7a0, 0, 0],
      'owner-select-buffer-member'),
    call('addMemory64', [stateBase + STATE.ownerCount, 1, 0, 0],
      'owner-match-count'),
  ], 'scan-owner-next');
  jump('scan-owner-next', [
    call('addMemory64', [stateBase + STATE.chunkAddress, 0x990, 0, 0],
      'owner-address-next'),
    call('addMemory64', [stateBase + STATE.chunkBuffer, 0x990, 0, 0],
      'owner-buffer-next'),
    call('decrementMemory64', [stateBase + STATE.chunkRemaining, 0, 0, 0],
      'owner-chunk-count'),
  ], 'scan-owner-chunks');
  branch('scan-owner-chunks', [], call('memoryNonzero64',
    [stateBase + STATE.chunkRemaining, 0, 0, 0], 'owner-more-chunks'),
  'scan-owner-span-next', 'scan-owner-check', true, MAX_CLASS55 * 5);
  jump('scan-owner-span-next', [
    call('addMemory64', [stateBase + STATE.readCursor, 16, 0, 0],
      'owner-record-next'),
    call('decrementMemory64', [stateBase + STATE.spanRemaining, 0, 0, 0],
      'owner-span-count'),
  ], 'scan-owner-spans');
  branch('scan-owner-spans', [], call('memoryNonzero64',
    [stateBase + STATE.spanRemaining, 0, 0, 0], 'owner-more-spans'),
  'scan-owner-exact', 'scan-owner-span', true, MAX_CLASS55);
  branch('scan-owner-exact', [], call('memoryEqualValue64',
    [stateBase + STATE.ownerCount, 1, 0, 0], 'owner-exact'),
  'failure', dynamic ? 'array-header-template-init' : 'header-install', true);

  if (dynamic) {
    addTemplateScan('array-header-template', 'array', dynamic.thirdPayload,
      'dynamic-header-install', 'failure');
    jump('dynamic-header-install', [
      copy(phaseReadExpected,
        dynamic.thirdPayload + markerOffset, 16, 'header-patch-expected'),
      copy(phaseReadTemplate + 0x30,
        stateBase + STATE.headerReadOffset, 8, 'header-patch-read-offset'),
      copy(stateBase + STATE.headerAddress,
        stateBase + STATE.array, 8, 'header-selected-address'),
      copy(stateBase + STATE.recordAddress,
        stateBase + STATE.templateCursor, 8, 'header-selected-template'),
      call('store64', [stateBase + STATE.status, 1, 0, 0],
        'header-success'),
      call('store64', [stateBase + STATE.error, 0, 0, 0],
        'header-clear-error'),
    ], 'success');
  }

  // Each page/chunk row points to a reusable offset template. Materialize the
  // target-dependent base word only after the unique array is known.
  const installHeader = [
    copy(stateBase + STATE.recordStore,
      stateBase + STATE.recordAddress, 8, 'header-read-offset-cursor'),
    copy(stateBase + STATE.recordStore,
      state64('recordStore'), 8, 'header-select-template'),
    copy(stateBase + STATE.headerReadOffset,
      state64('recordStore'), 8, 'header-read-offset'),
    call('addMemory64', [stateBase + STATE.recordStore, 8, 0, 0],
      'header-delta-field'),
  ];
  const deltaResult = installHeader.push(
    call('load64', [state64('recordStore'), 0, 0, 0],
      'header-load-delta')) - 1;

  installHeader.push(
    copy(stateBase + STATE.headerBaseScratch,
      stateBase + STATE.array, 8, 'header-base-target'),
    call('addMemory64', [stateBase + STATE.headerBaseScratch,
      prior(deltaResult), 0, 0], 'header-add-delta'),
    call('addMemory64', [stateBase + STATE.recordStore, 8, 0, 0],
      'header-prefix-field'),
    copy(secondPayload + markerOffset, state64('recordStore'), 0x20,
      'header-patch-trigger'),
    copy(phaseReadExpected, state64('recordStore'), 16,
      'header-patch-expected'),
    copy(secondPayload + markerOffset + 0x20,
      stateBase + STATE.headerBaseScratch, 8, 'header-patch-base'),
    copy(phaseReadTemplate + 0x30,
      stateBase + STATE.headerReadOffset, 8, 'header-patch-read-offset'),
    copy(stateBase + STATE.headerAddress,
      stateBase + STATE.array, 8, 'header-selected-address'),
    call('store64', [stateBase + STATE.status, 1, 0, 0],
      'header-success'),
    call('store64', [stateBase + STATE.error, 0, 0, 0],
      'header-clear-error'),
    call('identity64', [1, 0, 0, 0], 'header-success-result'),
  );
  jump('header-install', installHeader, 'success');

  const rollback = [
    call('store64', [stateBase + STATE.status, 2, 0, 0],
      'rollback-status'),
    call('store64', [stateBase + STATE.error, 1, 0, 0],
      'rollback-error'),
    call('identity64', [0, 0, 0, 0], 'rollback-result'),
  ];
  branch('start', [], call('memoryNonzero64',
    [stateBase + STATE.error, 0, 0, 0], 'cancel-requested'),
  dynamic ? 'pool-read-prepare' : 'index-read', 'cancel', true);
  blocks.cancel = {calls: [
    call('store64', [stateBase + STATE.status, 2, 0, 0],
      'cancel-status'),
    call('store64', [stateBase + STATE.error, 3, 0, 0],
      'cancel-error'),
    ...(dynamic ? publishWord(dynamic.continueFlag2,
      'release-second-cancel') : []),
    ...publishWord(continueFlag, 'release-cancel'),
    call('identity64', [0, 0, 0, 0], 'cancel-result'),
  ]};
  blocks.failure = {calls: [...rollback,
    ...publishWord(dynamic ? dynamic.continueFlag2 : continueFlag,
      'release-rollback'),
    call('identity64', [0, 0, 0, 0], 'failure-result')]};
  blocks.success = {calls: [
    ...publishWord(dynamic ? dynamic.continueFlag2 : continueFlag,
      'release-success'),
    call('identity64', [1, 0, 0, 0], 'success-result'),
  ]};
  if (dynamic) {
    blocks['bootstrap-failure'] = {calls: [
      ...rollback,
      ...publishWord(dynamic.continueFlag2,
        'release-second-bootstrap-rollback'),
      ...publishWord(continueFlag, 'release-bootstrap-rollback'),
      call('identity64', [0, 0, 0, 0], 'bootstrap-failure-result'),
    ]};
  }

  waitWord('wait-first-trigger', pausedFlag, 'start');
  const program = {state, entry: 'wait-first-trigger',
    prefix: [sdkCall(options.eventCode.waitAddress.offset,
      [pausedFlag, 2, 0, -1], 'transaction-entry-wait')],
    blocks,
    exhausted: [
      call('store64', [stateBase + STATE.status, 2, 0, 0],
        'budget-rollback-status'),
      call('store64', [stateBase + STATE.error, 2, 0, 0],
        'budget-rollback-error'),
      ...(dynamic ? publishWord(dynamic.continueFlag2,
        'budget-release-second-rollback') : []),
      ...publishWord(continueFlag, 'budget-release-rollback'),
      call('identity64', [0, 0, 0, 0], 'budget-rollback-result'),
    ]};

  return {program, image, packetBase, state: STATE,
    packetAddresses: {indexTemplate, indexActive, spanTemplate, spanActive,
      poolTemplate, poolActive, spanDescriptorTable},
    limits: {class51: MAX_CLASS51, class55: MAX_CLASS55},
  };
}

module.exports = {build, STATE, HEADER_RECORD_BYTES, HEADER_TEMPLATE_BYTES};
