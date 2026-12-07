// Build and refresh one one-page DeviceOperator reservation entirely from
// native calls. The owner and root stay live across field-copy waves; each
// refresh recreates its child objects. Accounting mismatches poll that pinned
// generation instead of releasing and relocating it.
const wire = require('../../shared/domain.cjs');
const {packet} = require('../../shared/ipc.cjs');

const u32 = value => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; };

const slots = (start, names) => Object.fromEntries(
  names.split(' ').map((name, index) => [name, start + index * 8]));
const STATE = Object.freeze({
  ...slots(0, 'owner seed rootObject outerObject beforeFree heldFree'),
  allocationCheck: 0x38, transport: 0x40,
  ...slots(0x88, 'devicePointer deviceRemaining extendedCommit waveBefore waveHeld reservedMargin completionPollLimit fileHandle dirtyTransport fileOpenTransport fileCloseResult startGeneration acceptedRemaining fieldsRemaining copiesPerField payloadPointer descriptorPointer waveRemaining phaseRemaining phaseTransport'),
  phaseCandidateHandle: 0x150, finalizeMode: 0x160,
  keepReservationPage: 0x168,
  completionPollsMinimum: 0x170,
  releaseSettleDelayNs: 0x178,
  ...slots(0x1d0, 'selectionReadable completionPollsRemaining outcomePointer invalidReason observedFree settlePollsUsed seriesTerminal'),
  ...slots(0x210, 'baselinePrevious baselineSamples reservationAccountingPollsRemaining completionIndex completionResultSource expectedBeforeFree completionResults'),
  ...slots(0x4c0, 'syncSource syncDestination'),
  reservationRebuildMatched: 0x4d0,
  deferredRestorationExpectedFree: 0x4d8,
  deferredRestorationHeldFree: 0x4e0,
  deferredRestorationObserved: 0x4e8,
  beforeIntervalLowWater: 0x730,
  heldIntervalLowWater: 0x738,
});
const TRANSPORT = Object.freeze(slots(0,
  'closeOwner convert copyObject before0 before1 deviceLast held0 held1 wrap'));
// Keep the qualified state layout; the final words capture the low-water
// samples that prove no allocator activity crossed reservation construction.
const STATE_BYTES = 0x740;
const NORMAL_RESULT = 24;
const NORMAL_DATA = 32;
const MOVED_HANDLE = 12;
const DOMAIN_RESULT = 40;
const DOMAIN_OBJECT = 48;
const MEMORY_FREE = NORMAL_DATA + 5 * 8;
const PAGE_OBJECTS = 128;
const EXTENT_PRESSURE_OBJECTS = PAGE_OBJECTS * 100;
const SYNCHRONIZER_PERMANENT_INDEX = PAGE_OBJECTS * 2 - 1;
const SYNCHRONIZER_OBJECTS = SYNCHRONIZER_PERMANENT_INDEX + PAGE_OBJECTS;
const SYNCHRONIZER_LOW_WATER_BYTES =
  (SYNCHRONIZER_OBJECTS - 1) * 0x20;
const SYNCHRONIZER_RETIRED = Object.freeze(Array.from(
  {length: SYNCHRONIZER_OBJECTS}, (_, index) => index)
  .filter(index => index !== SYNCHRONIZER_PERMANENT_INDEX));
const SYNCHRONIZER = Object.freeze({
  permanentIndex: SYNCHRONIZER_PERMANENT_INDEX,
  objects: SYNCHRONIZER_OBJECTS,
  lowWaterBytes: SYNCHRONIZER_LOW_WATER_BYTES,
  retired: SYNCHRONIZER_RETIRED,
});
// A rebuild admits at most one non-empty partial class-2 span before the
// just-released target-adjacent page. Allocation 127 therefore always lands
// in that page; retiring its neighbors and opening 127 permanent children
// fills the page exactly.
const TARGET_ADJACENT_SYNCHRONIZER_PERMANENT_INDEX = PAGE_OBJECTS - 1;
const TARGET_ADJACENT_SYNCHRONIZER_OBJECTS =
  TARGET_ADJACENT_SYNCHRONIZER_PERMANENT_INDEX + PAGE_OBJECTS;
const TARGET_ADJACENT_SYNCHRONIZER_LOW_WATER_BYTES =
  (TARGET_ADJACENT_SYNCHRONIZER_OBJECTS - 1) * 0x20;
const TARGET_ADJACENT_SYNCHRONIZER_RETIRED = Object.freeze(Array.from(
  {length: TARGET_ADJACENT_SYNCHRONIZER_OBJECTS}, (_, index) => index)
  .filter(index => index !== TARGET_ADJACENT_SYNCHRONIZER_PERMANENT_INDEX));
const TARGET_ADJACENT_SYNCHRONIZER = Object.freeze({
  permanentIndex: TARGET_ADJACENT_SYNCHRONIZER_PERMANENT_INDEX,
  objects: TARGET_ADJACENT_SYNCHRONIZER_OBJECTS,
  lowWaterBytes: TARGET_ADJACENT_SYNCHRONIZER_LOW_WATER_BYTES,
  retired: TARGET_ADJACENT_SYNCHRONIZER_RETIRED,
});
const OBJECT_COUNT = PAGE_OBJECTS;
const RESERVATION_BYTES = OBJECT_COUNT * 0x20;
const FINAL_OBJECT_INDEX = PAGE_OBJECTS - 1;

// Allocation 256 remains live while every temporary around it retires. It is
// in the first or second new class-2 span for every prior-hole phase in
// 0..255. At most one complete temporary page is returned below it, which is
// too small for the three-page target. Its 127 freed neighbors become the
// list head and receive the remaining permanent children, so the resulting
// group owns the complete retained page.
const RELEASE_ORDER = Object.freeze([
  ...Array.from({length: FINAL_OBJECT_INDEX}, (_, index) => index),
  FINAL_OBJECT_INDEX,
]);
const CONVERT = wire.control(0);
const COPY_OBJECT = wire.control(1, u32(1));
const DEVICE = wire.domain(1, 400);
const TEMPLATE_IMAGE = Buffer.alloc(5 * 4096);
[CONVERT, COPY_OBJECT, DEVICE, packet(1009), wire.control(0)]
  .forEach((bytes, index) => bytes.copy(TEMPLATE_IMAGE, index * 4096));

function geometry(base) {
  const templateBase = base + 0x1b20000;
  return {
    frameBase: base + 0x1a00000, frameLimit: 0x80000,
    frameSnapshot: base + 0x1a80000,
    stateBase: base + 0x1b00000, tableBase: base + 0x1b01000,
    tableSnapshot: base + 0x1b03000, contextAddress: base + 0x1b05000,
    slot: base + 0x2b30, templateBase, ownerHandleOutput: base + 0x2a00,
    addresses: {
      convert: base + 0x1b10000, convertTemplate: templateBase,
      copyObject: base + 0x1b11000, copyObjectTemplate: templateBase + 0x1000,
      deviceBase: base + 0x1c00000, deviceTemplate: templateBase + 0x2000,
      synchronizerBase: base + 0x1100000,
      synchronizerCloseBase: base + 0x1280000,
      memory: base + 0x1b12000, memoryTemplate: templateBase + 0x3000,
      wrap: base + 0x1b13000, wrapTemplate: templateBase + 0x4000,
    },
  };
}

function build({sdk, code, functions, stateBase, rootHandle, addresses,
  closeCurrent = true, reuseCurrent = false, wrapCurrent = true,
  synchronizeCurrent = false,
  synchronizer = SYNCHRONIZER,
  releaseRequestBase = null, releaseRequestTemplate = null,
  ownerHandleOutput}) {
  const synchronizerPermanentIndex = synchronizer.permanentIndex;
  const synchronizerObjects = synchronizer.objects;
  const synchronizerRetired = synchronizer.retired;
  const synchronizerSuffixObjects =
    synchronizerObjects - synchronizerPermanentIndex - 1;
  const state = Buffer.alloc(STATE_BYTES);
  const call = (offset, args = [0, 0, 0, 0], saveResultTo, intrinsic) => ({
    function: sdk + offset, args,
    ...(saveResultTo === undefined ? {} : {saveResultTo}),
    ...(intrinsic === undefined ? {} : {intrinsic}),
  });
  const copy = (destination, source, bytes) =>
    call(code.memcpy.offset, [destination, source, bytes, 0]);
  const load32 = (source, stateOffset) =>
    call(code.load32.offset, [source, 0, 0, 0], stateBase + stateOffset);
  const load64 = (source, stateOffset) =>
    call(code.load64.offset, [source, 0, 0, 0], stateBase + stateOffset);
  const send = (address, handle, transportOffset) =>
    call(functions.send.offset, [address, 4096, handle, 0],
      stateBase + STATE.transport + transportOffset);
  const resetAndSendMemory = (transportOffset, lowWaterStateOffset) => [
    copy(addresses.memory, addresses.memoryTemplate, 4096),
    send(addresses.memory, rootHandle, transportOffset),
    ...(lowWaterStateOffset === undefined ? [] : [
      load64(addresses.memory + MEMORY_FREE, lowWaterStateOffset),
    ]),
  ];
  const replicatePages = (destination, source, count) => {
    const calls = [copy(destination, source, 4096)];

    for (let initialized = 1; initialized < count;) {
      const batch = Math.min(initialized, count - initialized);

      calls.push(copy(destination + initialized * 4096,
        destination, batch * 4096));
      initialized += batch;
    }
    return calls;
  };
  const rootObjectOffset = wire.dataStart(DEVICE) + 4;
  const currentOwner = {state32: STATE.owner};

  const before = [
    ...(!reuseCurrent && closeCurrent ? [call(functions.close.offset,
      [{state32: STATE.owner}, 0, 0, 0],
      stateBase + STATE.transport + TRANSPORT.closeOwner)] : []),
    ...(!reuseCurrent ? [
      load32(stateBase + STATE.seed, STATE.owner),
      copy(addresses.convert, addresses.convertTemplate, 4096),
      send(addresses.convert, {state32: STATE.owner}, TRANSPORT.convert),
      load32(addresses.convert + NORMAL_DATA, STATE.rootObject),
      copy(addresses.copyObject, addresses.copyObjectTemplate, 4096),
      copy(addresses.copyObject + NORMAL_DATA, stateBase + STATE.rootObject, 4),
      send(addresses.copyObject, {state32: STATE.owner}, TRANSPORT.copyObject),
      load32(addresses.copyObject + MOVED_HANDLE, STATE.seed),
    ] : []),
    ...resetAndSendMemory(TRANSPORT.before0,
      STATE.beforeIntervalLowWater),
    ...resetAndSendMemory(TRANSPORT.before1),
    load64(addresses.memory + MEMORY_FREE, STATE.beforeFree),
  ];

  if (synchronizeCurrent) {
    before.push(
      copy(addresses.synchronizerBase, addresses.deviceTemplate, 4096),
      copy(addresses.synchronizerBase + rootObjectOffset,
        stateBase + STATE.rootObject, 4));
    for (let initialized = 1; initialized < synchronizerObjects;) {
      const count = Math.min(initialized,
        synchronizerObjects - initialized);

      before.push(copy(addresses.synchronizerBase + initialized * 4096,
        addresses.synchronizerBase, count * 4096));
      initialized += count;
    }
    before.push(
      call(code.identity64.offset,
        [addresses.synchronizerBase, 0, 0, 0],
        stateBase + STATE.devicePointer),
      call(code.identity64.offset, [synchronizerObjects, 0, 0, 0],
        stateBase + STATE.deviceRemaining));
  } else {
    before.push(
      copy(addresses.deviceBase, addresses.deviceTemplate, 4096),
      copy(addresses.deviceBase + rootObjectOffset,
        stateBase + STATE.rootObject, 4));
    for (let initialized = 1; initialized < OBJECT_COUNT;) {
      const count = Math.min(initialized, OBJECT_COUNT - initialized);

      before.push(copy(addresses.deviceBase + initialized * 4096,
        addresses.deviceBase, count * 4096));
      initialized += count;
    }
    before.push(
      call(code.identity64.offset, [addresses.deviceBase, 0, 0, 0],
        stateBase + STATE.devicePointer),
      call(code.identity64.offset, [OBJECT_COUNT, 0, 0, 0],
        stateBase + STATE.deviceRemaining));
  }
  const loop = {
    prefix: [
      send({state64: STATE.devicePointer}, {state32: STATE.owner},
        TRANSPORT.deviceLast),
      call(code.addMemory64.offset,
        [stateBase + STATE.devicePointer, 4096, 0, 0]),
      call(code.decrementMemory64.offset,
        [stateBase + STATE.deviceRemaining, 0, 0, 0]),
    ],
    test: call(code.memoryNonzero64.offset,
      [stateBase + STATE.deviceRemaining, 0, 0, 0]),
    normalized: true,
  };
  const copyLoop = {
    prefix: [
      copy({state64: STATE.syncDestination},
        {state64: STATE.syncSource}, 4),
      call(code.addMemory64.offset,
        [stateBase + STATE.syncSource, 4096, 0, 0]),
      call(code.addMemory64.offset,
        [stateBase + STATE.syncDestination, 4096, 0, 0]),
      call(code.decrementMemory64.offset,
        [stateBase + STATE.deviceRemaining, 0, 0, 0]),
    ],
    test: call(code.memoryNonzero64.offset,
      [stateBase + STATE.deviceRemaining, 0, 0, 0]),
    normalized: true,
  };
  const setSendRange = (pointer, count) => [
    call(code.identity64.offset, [pointer, 0, 0, 0],
      stateBase + STATE.devicePointer),
    call(code.identity64.offset, [count, 0, 0, 0],
      stateBase + STATE.deviceRemaining),
  ];
  const setCopyRange = (source, destination, count) => [
    call(code.identity64.offset, [source, 0, 0, 0],
      stateBase + STATE.syncSource),
    call(code.identity64.offset, [destination, 0, 0, 0],
      stateBase + STATE.syncDestination),
    call(code.identity64.offset, [count, 0, 0, 0],
      stateBase + STATE.deviceRemaining),
  ];
  let synchronization = null;

  if (synchronizeCurrent) {
    const prepareReservationPrefix = [
      copy(addresses.deviceBase, addresses.deviceTemplate, 4096),
      copy(addresses.deviceBase + rootObjectOffset,
        stateBase + STATE.rootObject, 4),
    ];

    for (let initialized = 1; initialized < OBJECT_COUNT;) {
      const count = Math.min(initialized, OBJECT_COUNT - initialized);

      prepareReservationPrefix.push(copy(
        addresses.deviceBase + initialized * 4096,
        addresses.deviceBase, count * 4096));
      initialized += count;
    }
    prepareReservationPrefix.push(...setSendRange(
      addresses.deviceBase, FINAL_OBJECT_INDEX));

    synchronization = {
      copyLoop,
      prepareRetiredFirst: [
        ...replicatePages(addresses.synchronizerCloseBase,
          releaseRequestTemplate, synchronizerRetired.length),
        ...setCopyRange(
          addresses.synchronizerBase + DOMAIN_OBJECT,
          addresses.synchronizerCloseBase + 20,
          synchronizerPermanentIndex),
      ],
      prepareRetiredSecond: [
        call(code.addMemory64.offset,
          [stateBase + STATE.syncSource, 4096, 0, 0]),
        call(code.identity64.offset, [synchronizerSuffixObjects, 0, 0, 0],
          stateBase + STATE.deviceRemaining),
      ],
      prepareRetiredSends: setSendRange(
        addresses.synchronizerCloseBase, synchronizerRetired.length),
      prepareReservationPrefix,
    };
  }
  const restoreReleaseRequests = [];
  if (releaseRequestBase !== null) {
    restoreReleaseRequests.push(copy(releaseRequestBase,
      releaseRequestTemplate, 4096));
    for (let initialized = 1; initialized < OBJECT_COUNT;) {
      const count = Math.min(initialized, OBJECT_COUNT - initialized);

      restoreReleaseRequests.push(copy(
        releaseRequestBase + initialized * 4096,
        releaseRequestBase, count * 4096));
      initialized += count;
    }
  }

  const afterPrefix = [
    ...resetAndSendMemory(TRANSPORT.held0,
      STATE.heldIntervalLowWater),
    ...resetAndSendMemory(TRANSPORT.held1),
    load64(addresses.memory + MEMORY_FREE, STATE.heldFree),
    load64(stateBase + STATE.heldFree, STATE.allocationCheck),
    call(code.addMemory64.offset,
      [stateBase + STATE.allocationCheck, RESERVATION_BYTES, 0, 0]),
    ...restoreReleaseRequests,
  ];
  const afterSuffix = [
    ...(wrapCurrent ? [
      copy(addresses.wrap, addresses.wrapTemplate, 4096),
      send(addresses.wrap, {state32: STATE.owner}, TRANSPORT.wrap),
      load32(addresses.wrap + NORMAL_DATA, STATE.outerObject),
    ] : [call(code.store32.offset,
      [stateBase + STATE.outerObject, 0, 0, 0])]),
    call(code.store32.offset,
      [ownerHandleOutput, {state32: STATE.owner}, 0, 0]),
  ];
  let after;

  if (synchronizeCurrent) {
    synchronization.prepareReleasePatches = [
      ...afterPrefix,
      copy(releaseRequestBase + 20,
        addresses.synchronizerBase +
          synchronizerPermanentIndex * 4096 + DOMAIN_OBJECT, 4),
      ...setCopyRange(
        addresses.deviceBase + DOMAIN_OBJECT,
        releaseRequestBase + 4096 + 20,
        FINAL_OBJECT_INDEX),
    ];
    synchronization.finish = afterSuffix;
    after = null;
  } else {
    after = [
      ...afterPrefix,
      ...(releaseRequestBase !== null ?
        RELEASE_ORDER.map((objectIndex, slot) =>
          copy(releaseRequestBase + slot * 4096 + 20,
            addresses.deviceBase + objectIndex * 4096 + DOMAIN_OBJECT, 4)) : []),
      ...afterSuffix,
    ];
  }

  const equal32 = (address, value) =>
    call(code.equal64.offset, [{u32: address}, value, 0, 0]);
  const nonzero32 = address =>
    call(code.memoryNonzero32.offset, [address, 0, 0, 0]);
  const zeroTransport = offset => call(code.memoryZero64.offset,
    [stateBase + STATE.transport + offset, 0, 0, 0]);
  const checks = [
    ...Object.values(TRANSPORT).map(zeroTransport),
    ...['owner', 'seed', 'rootObject', ...(wrapCurrent ? ['outerObject'] : [])]
      .map(field => nonzero32(stateBase + STATE[field])),
    call(code.equal64.offset,
      [{u32: ownerHandleOutput}, {state32: STATE.owner}, 0, 0]),
    ...(!reuseCurrent ? [
      equal32(addresses.convert + NORMAL_RESULT, 0),
      equal32(addresses.copyObject + NORMAL_RESULT, 0),
    ] : []),
    equal32(addresses.memory + NORMAL_RESULT, 0),
    ...(wrapCurrent ? [equal32(addresses.wrap + NORMAL_RESULT, 0)] : []),
    ...(synchronizeCurrent ? [
      equal32(addresses.synchronizerBase + DOMAIN_RESULT, 0),
      equal32(addresses.synchronizerBase +
        (synchronizerObjects - 1) * 4096 + DOMAIN_RESULT, 0),
      nonzero32(addresses.synchronizerBase + DOMAIN_OBJECT),
      nonzero32(addresses.synchronizerBase +
        synchronizerPermanentIndex * 4096 + DOMAIN_OBJECT),
      nonzero32(addresses.synchronizerBase +
        (synchronizerObjects - 1) * 4096 + DOMAIN_OBJECT),
      equal32(addresses.synchronizerCloseBase + DOMAIN_RESULT, 0),
      equal32(addresses.synchronizerCloseBase +
        (synchronizerRetired.length - 1) * 4096 + DOMAIN_RESULT, 0),
    ] : []),
    equal32(addresses.deviceBase + DOMAIN_RESULT, 0),
    equal32(addresses.deviceBase + (FINAL_OBJECT_INDEX - 1) * 4096 + DOMAIN_RESULT,
      0),
    nonzero32(addresses.deviceBase + DOMAIN_OBJECT),
    nonzero32(addresses.deviceBase +
      (FINAL_OBJECT_INDEX - 1) * 4096 + DOMAIN_OBJECT),
  ];
  const rebuildCheck = call(code.memoryEqual64.offset,
    [stateBase + STATE.beforeFree, stateBase + STATE.allocationCheck, 0, 0]);
  const expectedCheck = call(code.memoryEqual64.offset,
    [stateBase + STATE.expectedBeforeFree,
      stateBase + STATE.allocationCheck, 0, 0]);
  const restoreExpected = [copy(stateBase + STATE.beforeFree,
    stateBase + STATE.expectedBeforeFree, 8)];
  const poll = [
    ...resetAndSendMemory(TRANSPORT.held0),
    ...resetAndSendMemory(TRANSPORT.held1),
    load64(addresses.memory + MEMORY_FREE, STATE.heldFree),
    load64(stateBase + STATE.heldFree, STATE.allocationCheck),
    call(code.addMemory64.offset,
      [stateBase + STATE.allocationCheck, RESERVATION_BYTES, 0, 0]),
  ];
  const pollChecks = [
    zeroTransport(TRANSPORT.held0),
    zeroTransport(TRANSPORT.held1),
    equal32(addresses.memory + NORMAL_RESULT, 0),
  ];

  return {state, before, loop, after, synchronization, checks, rebuildCheck,
    expectedCheck, restoreExpected, poll, pollChecks, synchronizer};
}

module.exports = {build, geometry, TEMPLATE_IMAGE,
  STATE, TRANSPORT, MEMORY_FREE, DOMAIN_OBJECT, PAGE_OBJECTS,
  OBJECT_COUNT, RESERVATION_BYTES,
  EXTENT_PRESSURE_OBJECTS,
  FINAL_OBJECT_INDEX,
  SYNCHRONIZER_OBJECTS, SYNCHRONIZER_PERMANENT_INDEX,
  SYNCHRONIZER_LOW_WATER_BYTES,
  SYNCHRONIZER_RETIRED, SYNCHRONIZER,
  TARGET_ADJACENT_SYNCHRONIZER_OBJECTS,
  TARGET_ADJACENT_SYNCHRONIZER_PERMANENT_INDEX,
  TARGET_ADJACENT_SYNCHRONIZER_LOW_WATER_BYTES,
  TARGET_ADJACENT_SYNCHRONIZER_RETIRED,
  TARGET_ADJACENT_SYNCHRONIZER,
  RELEASE_ORDER};
