// Find a corroborated native buffer-arena link without host turns. Existing
// owners are tried first; the bounded 96-owner population is constructed only
// when those transitions do not contain a nearby pair.
const {packet} = require('../../shared/ipc.cjs');
const wire = require('../../shared/domain.cjs');
const functions = require('../../shared/sdk-functions.json');
const hashCode = require('../app/hash-code.json');
const {MIN_FS_ADDRESS, FS_ADDRESS_LIMIT} = require('./address-range.cjs');
const {PROGRESSIVE_SPAN} = require('./native-pool-proof.cjs');

const u64 = value => {
  const bytes = Buffer.alloc(8);

  bytes.writeBigUInt64LE(BigInt(value));

  return bytes;
};

const BLOCK = 0x4000, RANGE = 0x100000;
const NORMAL_RESULT = 0x18, NORMAL_DATA = 0x20;
const DOMAIN_RESULT = 0x28, DOMAIN_DATA = 0x30;
const OWNER_LIMIT = 96, OBJECTS_PER_DOMAIN = 10;
const OWNER_RECORD_BYTES = 8;
const OBSERVATION_BYTES = 0x48;
const SCAN_BLOCKS = RANGE / BLOCK - 1;
const OBSERVATIONS = 0x800;
const CORROBORATION_RANGE = PROGRESSIVE_SPAN;

const CONTINUATION = Object.freeze({
  FINAL_PRIME: 1, INVALIDATE: 2, NEIGHBOR: 3,
});

const STATE_FIELDS = Object.freeze({
  status: 0x00,
  phase: 0x08,
  expectedFree: 0x10,
  memoryPrevious: 0x18,
  memoryCurrent: 0x20,
  memoryRemaining: 0x28,
  serviceName: 0x30,
  domainHandles: 0x40,
  domainRoots: 0x70,
  // Every record contains object ID followed by its owning domain handle.
  objects: 0x100,
  scanCurrent: 0x400,
  scanPrevious: 0x408,
  scanCurrentTail: 0x410,
  scanPreviousTail: 0x418,
  scanEnd: 0x420,
  scanOffset: 0x428,
  scanTarget: 0x430,
  scanLow: 0x438,
  scanHigh: 0x440,
  observationCursor: 0x448,
  observationLimit: 0x450,
  observationCount: 0x458,
  scanPreviousTarget: 0x460,
  scanSelectable: 0x468,
  scanContinuation: 0x470,
  scanRemaining: 0x478,
  digestA: 0x480,
  digestB: 0x4a0,
  expectedDigest: 0x4c0,
  readDigest: 0x4e0,
  currentDomainHandle: 0x500,
  currentDomainRoot: 0x504,
  currentObject: 0x508,
  domainHandleCursor: 0x510,
  domainRootCursor: 0x518,
  ownerWriteCursor: 0x520,
  groupFirstOwner: 0x528,
  ownerReadCursor: 0x530,
  currentGroupSize: 0x538,
  groupObjectsRemaining: 0x540,
  fullGroupsRemaining: 0x548,
  ownersRemaining: 0x550,
  primeOutputCursor: 0x558,
  primeOutputTailCursor: 0x560,
  primeControlCursor: 0x568,
  primeControlTailCursor: 0x570,
  primeDescriptorTail: 0x578,
  controlBlocksRemaining: 0x580,
  invalidateGroupRemaining: 0x588,
  closeCursor: 0x590,
  closeRemaining: 0x598,
  domainCloseCursor: 0x5a0,
  domainCloseRemaining: 0x5a8,
  primeReadOffset: 0x5b0,
  candidateLimit: 0x5b8,
  candidateLimitReached: 0x5c0,
  neighborHandleCursor: 0x5c8,
  neighborRemaining: 0x5d0,
  neighborObservationCount: 0x5d8,
  pairCursor: 0x5e0,
  pairRemaining: 0x5e8,
  pairLow: 0x5f0,
  pairHigh: 0x5f8,
  pairFound: 0x600,
  fullNormalizerUsed: 0x608,
  borrowedCount: 0x610,
  ownedCount: 0x618,
  ownedDomainCount: 0x620,
  borrowedRemaining: 0x628,
  scanGeneration: 0x630,
  pairGenerationCursor: 0x638,
  neighborHandles: 0x680,
  observations: OBSERVATIONS,
});

function build(options) {
  const {
    sdk, code, stateBase, packetBase, packetLimit,
    rootHandle, candidateHandle, storageSize,
    output, controlSnapshot, rollingSnapshot, priorFailureSnapshot,
    cacheReadSize, leakOffset, poison, controlPrefixSha256,
    ownerLimit = OWNER_LIMIT, objectsPerDomain = OBJECTS_PER_DOMAIN,
    candidateLimit = 16,
    memorySettlePolls, memorySettleIntervalMs,
    releaseTargets = [],
    borrowedOwners = [],
  } = options;
  const borrowedCount = borrowedOwners.length;
  const ownedCount = ownerLimit - borrowedCount;
  const domainCount = Math.ceil(ownedCount / objectsPerDomain);
  const fullGroupsBeforeFinal = Math.max(0, domainCount - 1);
  const finalGroupObjects = ownedCount -
    fullGroupsBeforeFinal * objectsPerDomain;
  const scanCount = 1 + ownerLimit;
  const fullObservationCapacity = SCAN_BLOCKS * scanCount;

  if (borrowedCount > ownerLimit || ownedCount < 0 || !ownerLimit ||
      borrowedOwners.some(item =>
        !Number.isSafeInteger(item?.owner?.handle) ||
        !Number.isSafeInteger(item?.object)))
    throw Error('Native-link borrowed-owner population is invalid');

  // The ordinary path keeps a compact list while searching for a corroborated
  // pair. The exhaustive diagnostic fallback preserves every differential
  // observation only if that conservative list fills without finding one.
  const observationCapacity = candidateLimit ?
    candidateLimit + releaseTargets.length :
    fullObservationCapacity + releaseTargets.length * SCAN_BLOCKS;
  const expectedDigestOffset = OBSERVATIONS +
    observationCapacity * OBSERVATION_BYTES;
  const STATE = Object.freeze({...STATE_FIELDS,
    expectedDigestOffset,
    readDigestOffset: expectedDigestOffset + 0x20,
    bytes: expectedDigestOffset + 0x40});

  const state = Buffer.alloc(STATE.bytes);
  state.write('fsp-srv', STATE.serviceName, 'ascii');
  Buffer.from(controlPrefixSha256, 'hex').copy(state,
    STATE.expectedDigestOffset);
  state.writeBigUInt64LE(BigInt(stateBase + STATE.observations),
    STATE.observationCursor);
  state.writeBigUInt64LE(BigInt(stateBase + STATE.observations +
    observationCapacity * OBSERVATION_BYTES), STATE.observationLimit);
  state.writeBigUInt64LE(BigInt(MIN_FS_ADDRESS), STATE.scanLow);
  state.writeBigUInt64LE(BigInt(FS_ADDRESS_LIMIT), STATE.scanHigh);
  state.writeBigUInt64LE(BigInt(stateBase + STATE.domainHandles),
    STATE.domainHandleCursor);
  state.writeBigUInt64LE(BigInt(stateBase + STATE.domainRoots),
    STATE.domainRootCursor);
  state.writeBigUInt64LE(BigInt(stateBase + STATE.objects +
    borrowedCount * OWNER_RECORD_BYTES),
    STATE.ownerWriteCursor);
  state.writeBigUInt64LE(BigInt(fullGroupsBeforeFinal),
    STATE.fullGroupsRemaining);
  state.writeBigUInt64LE(BigInt(borrowedCount), STATE.borrowedCount);
  state.writeBigUInt64LE(BigInt(ownedCount), STATE.ownedCount);
  state.writeBigUInt64LE(BigInt(domainCount), STATE.ownedDomainCount);
  state.writeBigUInt64LE(BigInt(borrowedCount), STATE.borrowedRemaining);
  state.writeBigUInt64LE(BigInt(options.normalizationOutput),
    STATE.primeOutputCursor);
  state.writeBigUInt64LE(BigInt(options.normalizationOutput + 8),
    STATE.primeOutputTailCursor);
  state.writeBigUInt64LE(BigInt(controlSnapshot), STATE.primeControlCursor);
  state.writeBigUInt64LE(BigInt(controlSnapshot + 8),
    STATE.primeControlTailCursor);
  state.writeBigUInt64LE(64n, STATE.controlBlocksRemaining);
  state.writeBigUInt64LE(BigInt(stateBase + STATE.neighborHandles),
    STATE.neighborHandleCursor);
  state.writeBigUInt64LE(BigInt(releaseTargets.length),
    STATE.neighborRemaining);
  state.writeBigUInt64LE(BigInt(candidateLimit), STATE.candidateLimit);
  state.writeBigUInt64LE(releaseTargets.length ? 0n : 1n,
    STATE.fullNormalizerUsed);
  releaseTargets.forEach((handle, index) =>
    state.writeUInt32LE(handle, STATE.neighborHandles + index * 4));
  borrowedOwners.forEach((item, index) => {
    const at = STATE.objects + index * OWNER_RECORD_BYTES;

    state.writeUInt32LE(item.object, at);
    state.writeUInt32LE(item.owner.handle, at + 4);
  });

  const image = Buffer.alloc(packetLimit - packetBase);
  let cursor = packetBase;
  const page = (bytes, label) => {
    const address = cursor;

    bytes.copy(image, address - packetBase);
    cursor += 0x1000;

    return {address, label};
  };
  const reusable = (bytes, label) => ({
    template: page(bytes, `${label}-template`),
    active: page(Buffer.alloc(0x1000), `${label}-active`),
  });

  const setCurrentBytes = packet(1, u64(0), {pid: true});
  const convertBytes = wire.control(0);
  const memoryBytes = packet(1009);
  const candidateReadBytes = packet(0,
    Buffer.concat([u64(leakOffset), u64(cacheReadSize)]),
    {receive: [{address: output, size: cacheReadSize, mode: 1}]});
  const openBytes = wire.domain(1, 200);
  const primeBytes = wire.domain(1, 0,
    Buffer.concat([u64(0), u64(16)]), {receive: [{
      address: options.normalizationOutput, size: 16, mode: 1,
    }]});
  const invalidateBytes = wire.domain(1, 5,
    Buffer.concat([u64(2), u64(0), u64(storageSize)]));
  const neighborInvalidateBytes = packet(5,
    Buffer.concat([u64(2), u64(0), u64(storageSize)]));
  const closeBytes = wire.closeObject(1);
  const setCurrent = reusable(setCurrentBytes, 'set-current');
  const convert = reusable(convertBytes, 'convert');
  const memory = reusable(memoryBytes, 'memory');
  const candidateRead = reusable(candidateReadBytes, 'candidate-read');
  const open = reusable(openBytes, 'open');
  const prime = reusable(primeBytes, 'prime');
  const invalidate = reusable(invalidateBytes, 'invalidate');
  const neighborInvalidate = releaseTargets.length ?
    reusable(neighborInvalidateBytes, 'neighbor-invalidate') : null;
  const close = reusable(closeBytes, 'close');
  const sizePacket = page(wire.domain(1, 4), 'size');

  const objectPatch = bytes => wire.dataStart(bytes) + 4;
  setCurrent.patch = setCurrent.active.address +
    wire.dataStart(setCurrentBytes) + 4;
  open.patch = open.active.address + objectPatch(openBytes);
  prime.patch = prime.active.address + objectPatch(primeBytes);
  prime.readOffset = prime.active.address + wire.dataStart(primeBytes) + 32;
  invalidate.patch = invalidate.active.address + objectPatch(invalidateBytes);
  close.patch = close.active.address + 20;
  sizePacket.patch = sizePacket.address + objectPatch(wire.domain(1, 4));
  // The receive descriptor starts at byte eight. Its low address word and
  // encoded high/mode word form one incrementable u64 while the 96 outputs
  // remain in the same 4-GiB region.
  prime.descriptorTail = prime.active.address + 12;
  state.writeBigUInt64LE(primeBytes.readBigUInt64LE(12),
    STATE.primeDescriptorTail);

  const call = (name, args = [0, 0, 0, 0], label = name, saveResultTo) => ({
    function: sdk + code[name].offset, args, name: label,
    ...(saveResultTo === undefined ? {} : {saveResultTo}),
  });
  const sdkCall = (offset, args, label, saveResultTo) => ({
    function: sdk + offset, args, name: label,
    ...(saveResultTo === undefined ? {} : {saveResultTo}),
  });
  const prior = (result, bits = 64) => ({result, bits});
  const state64 = offset => ({state64: offset});
  const state32 = offset => ({state32: offset});
  const stateAddress = offset => ({stateAddress: offset});
  const copy = (destination, source, bytes, label = 'copy') =>
    sdkCall(code.memcpy.offset, [destination, source, bytes, 0], label);
  const always = label => call('equal64', [1, 1, 0, 0], label);
  const combine = (calls, indices, label) => {
    let result = indices[0];

    for (const index of indices.slice(1)) {
      calls.push(call('and32', [prior(result, 32), prior(index, 32), 0, 0],
        label));
      result = calls.length - 1;
    }

    return result;
  };
  const blocks = {};
  const branch = (name, prefix, test, zero, nonzero, normalized = false,
    maxVisits) => {
    blocks[name] = {prefix, test, zero, nonzero,
      ...(normalized ? {normalized: true} : {}),
      ...(maxVisits === undefined ? {} : {maxVisits})};
  };
  const jump = (name, prefix, next) =>
    branch(name, prefix, always(`${name}-next`), 'failure', next, true);
  const expectZero = (name, prefix, test, next) =>
    branch(name, prefix, test, next, 'failure');
  const expectNonzero = (name, prefix, test, next, normalized = false) =>
    branch(name, prefix, test, 'failure', next, normalized);

  function resetPacket(item, label) {
    return copy(item.active.address, item.template.address, 0x1000,
      `${label}-reset`);
  }

  function defineCandidateRead(prefix, next) {
    expectZero(`${prefix}-t`, [
      sdkCall(functions.memset.offset, [output, poison, cacheReadSize, 0],
        `${prefix}-poison`),
      resetPacket(candidateRead, prefix),
    ], sdkCall(functions.send.offset,
      [candidateRead.active.address, 0x1000, candidateHandle, 0],
      `${prefix}-t`), `${prefix}-r`);
    expectNonzero(`${prefix}-r`, [], call('memoryZero32',
      [candidateRead.active.address + NORMAL_RESULT, 0, 0, 0],
      `${prefix}-r`), `${prefix}-prefix`);
    const hashes = [sdkCall(hashCode.offset,
      [stateBase + STATE.readDigestOffset, 32, output, BLOCK],
      `${prefix}-hash`)];
    const equal = [];

    for (let at = 0; at < 32; at += 8) {
      hashes.push(call('memoryEqual64',
        [stateBase + STATE.readDigestOffset + at,
          stateBase + STATE.expectedDigestOffset + at, 0, 0],
        `${prefix}-hash-${at}`));
      equal.push(hashes.length - 1);
    }
    const result = combine(hashes, equal, `${prefix}-hash-and`);

    branch(`${prefix}-prefix`, hashes, {result}, 'failure', next);
  }

  function defineScanner() {
    defineCandidateRead('scan-read', 'scan-init');
    jump('scan-init', [
      call('store64', [stateBase + STATE.scanCurrent, output + BLOCK, 0, 0],
        'scan-current'),
      call('store64', [stateBase + STATE.scanPrevious,
        rollingSnapshot + BLOCK, 0, 0], 'scan-previous'),
      call('store64', [stateBase + STATE.scanCurrentTail,
        output + BLOCK + 8, 0, 0], 'scan-current-tail'),
      call('store64', [stateBase + STATE.scanPreviousTail,
        rollingSnapshot + BLOCK + 8, 0, 0], 'scan-previous-tail'),
      call('store64', [stateBase + STATE.scanEnd, output + RANGE, 0, 0],
        'scan-end'),
      call('store64', [stateBase + STATE.scanOffset, BLOCK, 0, 0],
        'scan-offset'),
      call('store64', [stateBase + STATE.scanTarget, 0, 0, 0],
        'scan-target'),
      call('store64', [stateBase + STATE.scanRemaining, SCAN_BLOCKS, 0, 0],
        'scan-remaining'),
    ], 'scan-different');
    branch('scan-different', [], call('memoryEqual64',
      [state64(STATE.scanCurrent), state64(STATE.scanPrevious), 0, 0],
      'scan-different'), 'scan-valid', 'scan-advance', true);
    const valid = [
      call('memoryLessThan64', [state64(STATE.scanCurrent),
        stateAddress(STATE.scanLow), 0, 0], 'scan-low-less'),
      call('equal64', [prior(0, 32), 0, 0, 0], 'scan-low-ok'),
      call('memoryLessThan64', [state64(STATE.scanCurrent),
        stateAddress(STATE.scanHigh), 0, 0], 'scan-high-ok'),
      call('load64', [state64(STATE.scanCurrent), 0, 0, 0],
        'scan-load-target'),
      call('and32', [prior(3), 0x3fff, 0, 0], 'scan-align'),
      call('equal64', [prior(4, 32), 0, 0, 0], 'scan-aligned'),
    ];
    const validResult = combine(valid, [1, 2, 5], 'scan-valid-and');

    branch('scan-valid', valid,
      call('equal64', [prior(validResult, 32), 1, 0, 0],
      'scan-valid-result'),
      'scan-advance', 'scan-tail', true);
    const differential = [
      sdkCall(hashCode.offset, [stateBase + STATE.digestA, 32,
        state64(STATE.scanCurrentTail), BLOCK - 8], 'scan-digest-a'),
      sdkCall(hashCode.offset, [stateBase + STATE.digestB, 32,
        state64(STATE.scanPreviousTail), BLOCK - 8], 'scan-digest-b'),
    ];
    const equalTail = [];

    for (let at = 0; at < 32; at += 8) {
      differential.push(call('memoryEqual64', [stateBase + STATE.digestA + at,
        stateBase + STATE.digestB + at, 0, 0], `scan-tail-${at}`));
      equalTail.push(differential.length - 1);
    }
    const tailResult = combine(differential, equalTail, 'scan-tail-and');

    differential.push(call('load64', [state64(STATE.scanCurrent), 0, 0, 0],
      'scan-capture-target'));
    const target = differential.length - 1;

    differential.push(call('store64', [stateBase + STATE.scanTarget,
      prior(target), 0, 0], 'scan-save-target'));
    differential.push(call('load64', [state64(STATE.scanPrevious), 0, 0, 0],
      'scan-capture-previous-target'));
    const previousTarget = differential.length - 1;

    differential.push(call('store64', [stateBase + STATE.scanPreviousTarget,
      prior(previousTarget), 0, 0], 'scan-save-previous-target'));
    branch('scan-tail', differential, {result: tailResult},
      'scan-advance', 'scan-transition-distinct');
    branch('scan-transition-distinct', [], call('memoryEqual64',
      [stateBase + STATE.scanTarget, stateBase + STATE.scanPreviousTarget,
        0, 0], 'scan-transition-distinct'),
    'scan-found', 'scan-advance', true);
    const recordObservation = [
      copy(state64(STATE.observationCursor), stateBase + STATE.scanTarget,
        8, 'scan-record-target'),
      call('addMemory64', [stateBase + STATE.observationCursor, 8, 0, 0],
        'scan-record-target-advance'),
      copy(state64(STATE.observationCursor), stateBase + STATE.scanOffset,
        8, 'scan-record-offset'),
      call('addMemory64', [stateBase + STATE.observationCursor, 8, 0, 0],
        'scan-record-offset-advance'),
      call('store64', [state64(STATE.observationCursor),
        state64(STATE.scanSelectable), 0, 0], 'scan-record-selectable'),
      call('addMemory64', [stateBase + STATE.observationCursor, 8, 0, 0],
        'scan-record-selectable-advance'),
      copy(state64(STATE.observationCursor),
        stateBase + STATE.scanPreviousTarget, 8,
        'scan-record-previous-target'),
      call('addMemory64', [stateBase + STATE.observationCursor, 8, 0, 0],
        'scan-record-previous-target-advance'),
      copy(state64(STATE.observationCursor), stateBase + STATE.digestA,
        32, 'scan-record-tail-digest'),
      call('addMemory64', [stateBase + STATE.observationCursor, 32, 0, 0],
        'scan-record-tail-digest-advance'),
      copy(state64(STATE.observationCursor),
        stateBase + STATE.scanGeneration, 8,
        'scan-record-generation'),
      call('addMemory64', [stateBase + STATE.observationCursor, 8, 0, 0],
        'scan-record-generation-advance'),
      call('addMemory64', [stateBase + STATE.observationCount, 1, 0, 0],
        'scan-record-count'),
    ];

    if (candidateLimit) {
      branch('scan-found', [], call('memoryNonzero64',
        [stateBase + STATE.scanSelectable, 0, 0, 0],
        'scan-record-selectable'), 'scan-advance', 'scan-pair-init', true);
      branch('scan-pair-init', [
        call('store64', [stateBase + STATE.pairCursor,
          stateBase + STATE.observations, 0, 0], 'scan-pair-cursor'),
        call('store64', [stateBase + STATE.pairGenerationCursor,
          stateBase + STATE.observations + 0x40, 0, 0],
        'scan-pair-generation-cursor'),
        copy(stateBase + STATE.pairRemaining,
          stateBase + STATE.observationCount, 8, 'scan-pair-count'),
        copy(stateBase + STATE.pairHigh,
          stateBase + STATE.scanTarget, 8, 'scan-pair-high'),
        call('addMemory64', [stateBase + STATE.pairHigh,
          CORROBORATION_RANGE, 0, 0], 'scan-pair-high-range'),
      ], call('memoryNonzero64',
        [stateBase + STATE.pairRemaining, 0, 0, 0], 'scan-pair-existing'),
      'scan-record-room', 'scan-pair-distinct', true);
      branch('scan-pair-distinct', [], call('memoryEqual64',
        [stateBase + STATE.scanTarget, state64(STATE.pairCursor), 0, 0],
        'scan-pair-distinct'), 'scan-pair-generation', 'scan-advance', true);
      branch('scan-pair-generation', [], call('memoryEqual64',
        [stateBase + STATE.scanGeneration,
          state64(STATE.pairGenerationCursor), 0, 0],
        'scan-pair-generation'), 'scan-pair-order', 'scan-pair-advance', true);
      branch('scan-pair-order', [], call('memoryLessThan64',
        [state64(STATE.pairCursor), stateBase + STATE.scanTarget, 0, 0],
        'scan-pair-order'), 'scan-pair-high', 'scan-pair-lower-bound', true);
      branch('scan-pair-lower-bound', [
        copy(stateBase + STATE.pairLow,
          state64(STATE.pairCursor), 8, 'scan-pair-lower-value'),
        call('addMemory64', [stateBase + STATE.pairLow,
          CORROBORATION_RANGE, 0, 0], 'scan-pair-lower-range'),
      ], call('memoryLessThan64',
        [stateBase + STATE.scanTarget, stateBase + STATE.pairLow, 0, 0],
        'scan-pair-lower-near'), 'scan-pair-advance', 'scan-record-pair', true);
      branch('scan-pair-high', [], call('memoryLessThan64',
        [state64(STATE.pairCursor), stateBase + STATE.pairHigh, 0, 0],
        'scan-pair-high'), 'scan-pair-advance', 'scan-record-pair', true);
      branch('scan-pair-advance', [
        call('addMemory64', [stateBase + STATE.pairCursor,
          OBSERVATION_BYTES, 0, 0], 'scan-pair-advance'),
        call('addMemory64', [stateBase + STATE.pairGenerationCursor,
          OBSERVATION_BYTES, 0, 0], 'scan-pair-generation-advance'),
        call('decrementMemory64',
          [stateBase + STATE.pairRemaining, 0, 0, 0],
          'scan-pair-decrement'),
      ], call('memoryNonzero64',
        [stateBase + STATE.pairRemaining, 0, 0, 0], 'scan-pair-more'),
      'scan-record-room', 'scan-pair-distinct', true);
      branch('scan-record-room', [], call('memoryLessThan64',
        [stateAddress(STATE.observationCursor),
          stateAddress(STATE.observationLimit), 0, 0], 'scan-record-room'),
      'failure', 'scan-record-new', true);
      branch('scan-record-new', recordObservation,
        call('memoryEqual64', [stateBase + STATE.observationCount,
          stateBase + STATE.candidateLimit, 0, 0], 'scan-candidate-limit'),
      'scan-advance', 'scan-candidate-limit', true);
      jump('scan-candidate-limit', [
        call('store64', [stateBase + STATE.candidateLimitReached, 1, 0, 0],
          'scan-candidate-limit-reached'),
      ], 'scan-stop-dispatch');
      jump('scan-record-pair', [...recordObservation,
        call('store64', [stateBase + STATE.pairFound, 1, 0, 0],
          'scan-pair-found'),
      ], 'scan-stop-dispatch');
      branch('scan-stop-dispatch', [], call('memoryEqualValue64',
        [stateBase + STATE.scanContinuation, CONTINUATION.NEIGHBOR, 0, 0],
        'scan-stop-neighbor'), ownedCleanup,
      releaseTargets.length ? 'neighbor-settle-init' : 'failure', true);
    } else {
      branch('scan-found', [], call('memoryLessThan64',
        [stateAddress(STATE.observationCursor),
          stateAddress(STATE.observationLimit), 0, 0], 'scan-record-room'),
      'failure', 'scan-record-full', true);
      jump('scan-record-full', recordObservation, 'scan-advance');
    }
    const advance = [STATE.scanCurrent, STATE.scanPrevious,
      STATE.scanCurrentTail, STATE.scanPreviousTail, STATE.scanOffset]
      .map(offset => call('addMemory64',
        [stateBase + offset, BLOCK, 0, 0], 'scan-advance'));

    advance.push(call('decrementMemory64',
      [stateBase + STATE.scanRemaining, 0, 0, 0], 'scan-decrement'));
    branch('scan-advance', advance, call('memoryNonzero64',
      [stateBase + STATE.scanRemaining, 0, 0, 0], 'scan-bounded-more'),
    'scan-finish', 'scan-more', true);
    branch('scan-more', [], call('memoryLessThan64',
      [stateAddress(STATE.scanCurrent), stateAddress(STATE.scanEnd), 0, 0],
      'scan-more'), 'scan-finish', 'scan-valid', true);
    jump('scan-finish', [
      copy(priorFailureSnapshot, rollingSnapshot, cacheReadSize,
        'scan-prior'),
      copy(rollingSnapshot, output, cacheReadSize, 'scan-rolling'),
    ], 'scan-dispatch-final');
    branch('scan-dispatch-final', [], call('memoryEqualValue64',
      [stateBase + STATE.scanContinuation, CONTINUATION.FINAL_PRIME, 0, 0],
      'scan-dispatch-final'), 'scan-dispatch-invalidate',
    'invalidate-init', true);
    branch('scan-dispatch-invalidate', [], call('memoryEqualValue64',
      [stateBase + STATE.scanContinuation, CONTINUATION.INVALIDATE, 0, 0],
      'scan-dispatch-invalidate'), 'scan-dispatch-neighbor',
    'after-invalidate-scan', true);
    branch('scan-dispatch-neighbor', [], call('memoryEqualValue64',
      [stateBase + STATE.scanContinuation, CONTINUATION.NEIGHBOR, 0, 0],
      'scan-dispatch-neighbor'), 'failure',
    releaseTargets.length ? 'after-neighbor-scan' : 'failure', true);
  }

  function defineSettle(name, phase, compareExpected, next) {
    const sample = (prefix, destination, leading = []) => {
      const calls = [...leading], sends = [];

      for (let copyIndex = 0; copyIndex < 2; copyIndex++) {
        calls.push(resetPacket(memory, `${prefix}-${copyIndex}`));
        sends.push(calls.length);
        calls.push(sdkCall(functions.send.offset,
          [memory.active.address, 0x1000, rootHandle, 0],
          `${prefix}-send-${copyIndex}`));
      }
      calls.push(copy(stateBase + destination,
        memory.active.address + NORMAL_DATA + 5 * 8, 8, `${prefix}-free`));
      const checks = [];

      for (const index of sends) {
        calls.push(call('equal64', [prior(index, 32), 0, 0, 0],
          `${prefix}-transport`));
        checks.push(calls.length - 1);
      }
      calls.push(call('memoryZero32',
        [memory.active.address + NORMAL_RESULT, 0, 0, 0], `${prefix}-reply`));
      checks.push(calls.length - 1);

      return {calls, result: combine(calls, checks, `${prefix}-and`)};
    };
    const initial = sample(`${name}-initial`, STATE.memoryPrevious, [
      call('store64', [stateBase + STATE.phase, phase, 0, 0],
        `${name}-phase`),
    ]);

    initial.calls.push(call('store64', [stateBase + STATE.memoryRemaining,
      memorySettlePolls, 0, 0], `${name}-remaining`));
    branch(`${name}-init`, initial.calls, {result: initial.result},
      'failure', `${name}-poll`);
    const current = sample(`${name}-current`, STATE.memoryCurrent, [
      call('sleep', [memorySettleIntervalMs * 1000000, 0, 0, 0],
        `${name}-sleep`),
    ]);

    branch(`${name}-poll`, current.calls, {result: current.result},
      'failure', `${name}-compare`);
    branch(`${name}-compare`, [], call('memoryEqual64',
      [stateBase + STATE.memoryPrevious, stateBase + STATE.memoryCurrent, 0, 0],
      `${name}-stable`), `${name}-advance`,
    compareExpected ? `${name}-expected` : next, true);
    branch(`${name}-advance`, [
      copy(stateBase + STATE.memoryPrevious, stateBase + STATE.memoryCurrent,
        8, `${name}-advance-value`),
      call('decrementMemory64', [stateBase + STATE.memoryRemaining, 0, 0, 0],
        `${name}-decrement`),
    ], call('memoryNonzero64',
      [stateBase + STATE.memoryRemaining, 0, 0, 0], `${name}-remaining-test`),
    'failure', `${name}-poll`, true);
    if (compareExpected) branch(`${name}-expected`, [], call('memoryEqual64',
      [stateBase + STATE.memoryCurrent, stateBase + STATE.expectedFree, 0, 0],
      `${name}-expected`), 'failure', next, true);
  }

  const firstOwnedGroup = fullGroupsBeforeFinal ?
    'full-group-init' : 'final-group-init';
  const ownedCleanup = ownedCount ?
    'close-objects-init' : 'final-settle-init';
  const normalizerEntry = borrowedCount ?
    'borrowed-invalidate-init' : firstOwnedGroup;
  const initialNext = releaseTargets.length ? 'neighbor-load' :
    normalizerEntry;

  defineSettle('initial-settle', 7, false, 'initial-settle-capture');
  jump('initial-settle-capture', [
    copy(stateBase + STATE.expectedFree,
      stateBase + STATE.memoryCurrent, 8, 'initial-settle-baseline'),
  ], initialNext);

  if (releaseTargets.length) {
    jump('neighbor-load', [
      copy(stateBase + STATE.currentDomainHandle,
        state64(STATE.neighborHandleCursor), 4, 'neighbor-load-handle'),
    ], 'neighbor-invalidate-t');
    expectZero('neighbor-invalidate-t', [
      resetPacket(neighborInvalidate, 'neighbor-invalidate'),
    ], sdkCall(functions.send.offset,
      [neighborInvalidate.active.address, 0x1000,
        state32(STATE.currentDomainHandle), 0], 'neighbor-invalidate-t'),
    'neighbor-invalidate-r');
    expectNonzero('neighbor-invalidate-r', [], call('memoryZero32',
      [neighborInvalidate.active.address + NORMAL_RESULT, 0, 0, 0],
      'neighbor-invalidate-r'), 'neighbor-scan-setup');
    jump('neighbor-scan-setup', [
      call('addMemory64', [stateBase + STATE.scanGeneration, 1, 0, 0],
        'neighbor-scan-generation'),
      call('store64', [stateBase + STATE.scanSelectable, 1, 0, 0],
        'neighbor-scan-selectable'),
      call('store64', [stateBase + STATE.scanContinuation,
        CONTINUATION.NEIGHBOR, 0, 0], 'neighbor-scan-continuation'),
    ], 'scan-read-t');
    branch('after-neighbor-scan', [
      call('addMemory64', [stateBase + STATE.neighborHandleCursor, 4, 0, 0],
        'neighbor-handle-advance'),
      call('decrementMemory64',
        [stateBase + STATE.neighborRemaining, 0, 0, 0],
        'neighbor-decrement'),
    ], call('memoryNonzero64',
      [stateBase + STATE.neighborRemaining, 0, 0, 0], 'neighbor-more'),
    'neighbor-settle-init', 'neighbor-load', true);
    defineSettle('neighbor-settle', 8, true, 'neighbor-decision');
    branch('neighbor-decision', [
      copy(stateBase + STATE.neighborObservationCount,
        stateBase + STATE.observationCount, 8,
        'neighbor-observation-count'),
    ], call('memoryNonzero64',
      [stateBase + STATE.pairFound, 0, 0, 0], 'neighbor-pair-found'),
    'neighbor-limit-decision', 'neighbor-success', true);
    branch('neighbor-limit-decision', [], call('memoryNonzero64',
      [stateBase + STATE.candidateLimitReached, 0, 0, 0],
      'neighbor-limit-reached'), 'normalizer-init', 'success', true);
    jump('normalizer-init', [
      call('store64', [stateBase + STATE.phase, 10, 0, 0],
        'normalizer-phase-reset'),
      call('store64', [stateBase + STATE.fullNormalizerUsed, 1, 0, 0],
        'normalizer-used'),
    ], normalizerEntry);
    jump('neighbor-success', [], 'success');
  }

  if (borrowedCount) {
    jump('borrowed-invalidate-init', [
      call('store64', [stateBase + STATE.ownerReadCursor,
        stateBase + STATE.objects, 0, 0], 'borrowed-invalidate-cursor'),
      call('store64', [stateBase + STATE.borrowedRemaining,
        borrowedCount, 0, 0], 'borrowed-invalidate-count'),
      call('store64', [stateBase + STATE.phase, 9, 0, 0],
        'borrowed-invalidate-phase'),
    ], 'borrowed-invalidate-load');
    jump('borrowed-invalidate-load', [
      copy(stateBase + STATE.currentObject,
        state64(STATE.ownerReadCursor), 4, 'borrowed-invalidate-object'),
      call('addMemory64', [stateBase + STATE.ownerReadCursor, 4, 0, 0],
        'borrowed-invalidate-handle-address'),
      copy(stateBase + STATE.currentDomainHandle,
        state64(STATE.ownerReadCursor), 4, 'borrowed-invalidate-handle'),
      call('addMemory64', [stateBase + STATE.ownerReadCursor, 4, 0, 0],
        'borrowed-invalidate-next'),
    ], 'borrowed-invalidate-t');
    expectZero('borrowed-invalidate-t', [
      resetPacket(invalidate, 'borrowed-invalidate'),
      copy(invalidate.patch, stateBase + STATE.currentObject, 4,
        'borrowed-invalidate-id'),
    ], sdkCall(functions.send.offset,
      [invalidate.active.address, 0x1000,
        state32(STATE.currentDomainHandle), 0], 'borrowed-invalidate-t'),
    'borrowed-invalidate-r');
    expectNonzero('borrowed-invalidate-r', [], call('memoryZero32',
      [invalidate.active.address + DOMAIN_RESULT, 0, 0, 0],
      'borrowed-invalidate-r'), 'borrowed-invalidate-count');
    branch('borrowed-invalidate-count', [
      call('decrementMemory64',
        [stateBase + STATE.borrowedRemaining, 0, 0, 0],
        'borrowed-invalidate-decrement'),
    ], call('memoryNonzero64',
      [stateBase + STATE.borrowedRemaining, 0, 0, 0],
      'borrowed-invalidate-more'), 'borrowed-prime-init',
    'borrowed-invalidate-load', true);
    jump('borrowed-prime-init', [
      call('store64', [stateBase + STATE.groupFirstOwner,
        stateBase + STATE.objects, 0, 0], 'borrowed-prime-first'),
      call('store64', [stateBase + STATE.currentGroupSize,
        borrowedCount, 0, 0], 'borrowed-prime-count'),
    ], 'prime-init');
  }

  // One generic domain setup feeds every full group and the final group.
  expectZero('group-service', [], sdkCall(functions.getService.offset,
    [state64(STATE.domainHandleCursor), stateBase + STATE.serviceName, 7, 0],
    'group-service'), 'group-handle');
  expectNonzero('group-handle', [], call('memoryNonzero32',
    [state64(STATE.domainHandleCursor), 0, 0, 0], 'group-handle'),
  'group-copy-handle');
  jump('group-copy-handle', [
    copy(stateBase + STATE.currentDomainHandle,
      state64(STATE.domainHandleCursor), 4, 'group-copy-handle'),
  ], 'group-pid-t');
  expectZero('group-pid-t', [resetPacket(setCurrent, 'group-pid')],
    sdkCall(functions.send.offset,
      [setCurrent.active.address, 0x1000,
        state32(STATE.currentDomainHandle), 0], 'group-pid-t'), 'group-pid-r');
  expectNonzero('group-pid-r', [], call('memoryZero32',
    [setCurrent.active.address + NORMAL_RESULT, 0, 0, 0], 'group-pid-r'),
  'group-convert-t');
  expectZero('group-convert-t', [resetPacket(convert, 'group-convert')],
    sdkCall(functions.send.offset,
      [convert.active.address, 0x1000,
        state32(STATE.currentDomainHandle), 0], 'group-convert-t'),
  'group-convert-r');
  expectNonzero('group-convert-r', [], call('memoryZero32',
    [convert.active.address + NORMAL_RESULT, 0, 0, 0], 'group-convert-r'),
  'group-capture-root');
  jump('group-capture-root', [
    copy(stateBase + STATE.currentDomainRoot,
      convert.active.address + NORMAL_DATA, 4, 'group-root'),
    copy(state64(STATE.domainRootCursor),
      convert.active.address + NORMAL_DATA, 4, 'group-root-record'),
    call('addMemory64', [stateBase + STATE.domainRootCursor, 4, 0, 0],
      'group-root-cursor'),
    call('addMemory64', [stateBase + STATE.domainHandleCursor, 4, 0, 0],
      'group-handle-cursor'),
    copy(stateBase + STATE.groupFirstOwner,
      stateBase + STATE.ownerWriteCursor, 8, 'group-first-owner'),
    copy(stateBase + STATE.groupObjectsRemaining,
      stateBase + STATE.currentGroupSize, 8, 'group-open-count'),
  ], 'open-t');

  expectZero('open-t', [
    resetPacket(open, 'open'),
    copy(open.patch, stateBase + STATE.currentDomainRoot, 4, 'open-root'),
  ], sdkCall(functions.send.offset,
    [open.active.address, 0x1000, state32(STATE.currentDomainHandle), 0],
    'open-t'), 'open-r');
  expectNonzero('open-r', [], call('memoryZero32',
    [open.active.address + DOMAIN_RESULT, 0, 0, 0], 'open-r'), 'open-id');
  expectNonzero('open-id', [
    copy(stateBase + STATE.currentObject,
      open.active.address + DOMAIN_DATA, 4, 'open-capture'),
  ], call('memoryNonzero32',
    [stateBase + STATE.currentObject, 0, 0, 0], 'open-id'), 'open-record');
  branch('open-record', [
    copy(state64(STATE.ownerWriteCursor), stateBase + STATE.currentObject,
      4, 'open-record-object'),
    call('addMemory64', [stateBase + STATE.ownerWriteCursor, 4, 0, 0],
      'open-record-object-advance'),
    copy(state64(STATE.ownerWriteCursor),
      stateBase + STATE.currentDomainHandle, 4, 'open-record-handle'),
    call('addMemory64', [stateBase + STATE.ownerWriteCursor, 4, 0, 0],
      'open-record-handle-advance'),
    call('decrementMemory64',
      [stateBase + STATE.groupObjectsRemaining, 0, 0, 0], 'open-decrement'),
  ], call('memoryNonzero64',
    [stateBase + STATE.groupObjectsRemaining, 0, 0, 0], 'open-more'),
  'after-open', 'open-t', true);

  // The first object alone supplies the unchanged storage-size check.
  branch('after-open', [], call('memoryEqualValue64',
    [stateBase + STATE.phase, 10, 0, 0], 'first-group'),
  'prime-init', 'size-t', true);
  expectZero('size-t', [
    copy(sizePacket.patch, state64(STATE.groupFirstOwner), 4, 'size-id'),
  ], sdkCall(functions.send.offset,
    [sizePacket.address, 0x1000, state32(STATE.currentDomainHandle), 0],
    'size-t'), 'size-r');
  expectNonzero('size-r', [], call('memoryZero32',
    [sizePacket.address + DOMAIN_RESULT, 0, 0, 0], 'size-r'), 'size-v');
  expectNonzero('size-v', [], call('memoryEqualValue64',
    [sizePacket.address + DOMAIN_DATA, BigInt(storageSize), 0, 0], 'size-v'),
  'prime-init');

  jump('prime-init', [
    copy(stateBase + STATE.ownerReadCursor,
      stateBase + STATE.groupFirstOwner, 8, 'prime-owner-cursor'),
    copy(stateBase + STATE.groupObjectsRemaining,
      stateBase + STATE.currentGroupSize, 8, 'prime-count'),
  ], 'prime-load');
  jump('prime-load', [
    copy(stateBase + STATE.currentObject, state64(STATE.ownerReadCursor),
      4, 'prime-load-object'),
    call('addMemory64', [stateBase + STATE.ownerReadCursor, 4, 0, 0],
      'prime-load-handle-address'),
    copy(stateBase + STATE.currentDomainHandle,
      state64(STATE.ownerReadCursor), 4, 'prime-load-handle'),
    call('addMemory64', [stateBase + STATE.ownerReadCursor, -4n, 0, 0],
      'prime-restore-record-address'),
  ], 'prime-t');
  expectZero('prime-t', [
    resetPacket(prime, 'prime'),
    copy(prime.patch, stateBase + STATE.currentObject, 4, 'prime-id'),
    copy(prime.readOffset, stateBase + STATE.primeReadOffset,
      8, 'prime-read-offset'),
    copy(prime.descriptorTail, stateBase + STATE.primeDescriptorTail,
      8, 'prime-output-descriptor'),
  ], sdkCall(functions.send.offset,
    [prime.active.address, 0x1000, state32(STATE.currentDomainHandle), 0],
    'prime-t'), 'prime-r');
  expectNonzero('prime-r', [], call('memoryZero32',
    [prime.active.address + DOMAIN_RESULT, 0, 0, 0], 'prime-r'),
  'prime-v0');
  expectNonzero('prime-v0', [], call('memoryEqual64',
    [state64(STATE.primeOutputCursor), state64(STATE.primeControlCursor), 0, 0],
    'prime-v0'), 'prime-v1');
  expectNonzero('prime-v1', [], call('memoryEqual64',
    [state64(STATE.primeOutputTailCursor),
      state64(STATE.primeControlTailCursor), 0, 0], 'prime-v1'),
  'prime-advance');
  branch('prime-advance', [
    call('addMemory64', [stateBase + STATE.ownerReadCursor,
      OWNER_RECORD_BYTES, 0, 0], 'prime-owner-advance'),
    call('addMemory64', [stateBase + STATE.primeOutputCursor, 16, 0, 0],
      'prime-output-advance'),
    call('addMemory64', [stateBase + STATE.primeOutputTailCursor, 16, 0, 0],
      'prime-output-tail-advance'),
    call('addMemory64', [stateBase + STATE.primeDescriptorTail, 16, 0, 0],
      'prime-descriptor-advance'),
    call('addMemory64', [stateBase + STATE.primeReadOffset, BLOCK, 0, 0],
      'prime-read-offset-advance'),
    call('addMemory64', [stateBase + STATE.primeControlCursor, BLOCK, 0, 0],
      'prime-control-advance'),
    call('addMemory64', [stateBase + STATE.primeControlTailCursor, BLOCK, 0, 0],
      'prime-control-tail-advance'),
    call('decrementMemory64',
      [stateBase + STATE.controlBlocksRemaining, 0, 0, 0],
      'prime-control-decrement'),
  ], call('memoryNonzero64',
    [stateBase + STATE.controlBlocksRemaining, 0, 0, 0],
    'prime-control-more'), 'prime-control-wrap', 'prime-count', true);
  jump('prime-control-wrap', [
    call('store64', [stateBase + STATE.primeControlCursor,
      controlSnapshot, 0, 0], 'prime-control-reset'),
    call('store64', [stateBase + STATE.primeControlTailCursor,
      controlSnapshot + 8, 0, 0], 'prime-control-tail-reset'),
    call('store64', [stateBase + STATE.controlBlocksRemaining,
      64, 0, 0], 'prime-control-count-reset'),
    call('store64', [stateBase + STATE.primeReadOffset,
      0, 0, 0], 'prime-read-offset-reset'),
  ], 'prime-count');
  branch('prime-count', [
    call('decrementMemory64',
      [stateBase + STATE.groupObjectsRemaining, 0, 0, 0], 'prime-decrement'),
  ], call('memoryNonzero64',
    [stateBase + STATE.groupObjectsRemaining, 0, 0, 0], 'prime-more'),
  'after-prime', 'prime-load', true);
  branch('after-prime', [], call('memoryEqualValue64',
    [stateBase + STATE.phase, 9, 0, 0], 'borrowed-group'),
  'after-owned-prime', 'after-borrowed-prime', true);
  jump('after-borrowed-prime', [
    call('store64', [stateBase + STATE.phase, 10, 0, 0],
      'owned-phase-reset'),
  ], ownedCount ? firstOwnedGroup : 'prime-settle-init');
  branch('after-owned-prime', [], call('memoryNonzero64',
    [stateBase + STATE.fullGroupsRemaining, 0, 0, 0], 'full-group'),
  'prime-settle-init', 'after-full-group', true);
  branch('after-full-group', [
    call('decrementMemory64',
      [stateBase + STATE.fullGroupsRemaining, 0, 0, 0],
      'group-decrement'),
    call('addMemory64', [stateBase + STATE.phase, 1, 0, 0],
      'group-phase-advance'),
  ], call('memoryNonzero64',
    [stateBase + STATE.fullGroupsRemaining, 0, 0, 0], 'more-full-groups'),
  'final-group-init', 'full-group-init', true);
  jump('full-group-init', [
    call('store64', [stateBase + STATE.currentGroupSize,
      objectsPerDomain, 0, 0], 'full-group-size'),
  ], 'group-service');
  jump('final-group-init', [
    call('store64', [stateBase + STATE.currentGroupSize,
      finalGroupObjects, 0, 0], 'final-group-size'),
  ], 'group-service');

  defineSettle('prime-settle', 30, false, 'final-prime-scan-setup');
  jump('final-prime-scan-setup', [
    call('addMemory64', [stateBase + STATE.scanGeneration, 1, 0, 0],
      'final-prime-scan-generation'),
    call('store64', [stateBase + STATE.phase, 31, 0, 0],
      'final-prime-phase'),
    call('store64', [stateBase + STATE.scanSelectable, 0, 0, 0],
      'final-prime-selectable'),
    call('store64', [stateBase + STATE.scanContinuation,
      CONTINUATION.FINAL_PRIME, 0, 0], 'final-prime-continuation'),
  ], 'scan-read-t');

  jump('invalidate-init', [
    call('store64', [stateBase + STATE.ownerReadCursor,
      stateBase + STATE.objects, 0, 0], 'invalidate-owner-cursor'),
    call('store64', [stateBase + STATE.ownersRemaining,
      ownerLimit, 0, 0], 'invalidate-owner-count'),
    call('store64', [stateBase + STATE.invalidateGroupRemaining,
      objectsPerDomain, 0, 0], 'invalidate-group-count'),
    call('store64', [stateBase + STATE.phase, 40, 0, 0],
      'invalidate-phase'),
  ], 'invalidate-load');
  jump('invalidate-load', [
    copy(stateBase + STATE.currentObject, state64(STATE.ownerReadCursor),
      4, 'invalidate-load-object'),
    call('addMemory64', [stateBase + STATE.ownerReadCursor, 4, 0, 0],
      'invalidate-record-handle'),
    copy(stateBase + STATE.currentDomainHandle,
      state64(STATE.ownerReadCursor), 4, 'invalidate-load-handle'),
    call('addMemory64', [stateBase + STATE.ownerReadCursor, 4, 0, 0],
      'invalidate-next-record'),
  ], 'invalidate-t');
  expectZero('invalidate-t', [
    resetPacket(invalidate, 'invalidate'),
    copy(invalidate.patch, stateBase + STATE.currentObject, 4,
      'invalidate-id'),
  ], sdkCall(functions.send.offset,
    [invalidate.active.address, 0x1000,
      state32(STATE.currentDomainHandle), 0], 'invalidate-t'),
  'invalidate-r');
  expectNonzero('invalidate-r', [], call('memoryZero32',
    [invalidate.active.address + DOMAIN_RESULT, 0, 0, 0], 'invalidate-r'),
  'invalidate-scan-setup');
  jump('invalidate-scan-setup', [
    call('addMemory64', [stateBase + STATE.scanGeneration, 1, 0, 0],
      'invalidate-scan-generation'),
    call('store64', [stateBase + STATE.scanSelectable, 1, 0, 0],
      'invalidate-scan-selectable'),
    call('store64', [stateBase + STATE.scanContinuation,
      CONTINUATION.INVALIDATE, 0, 0], 'invalidate-scan-continuation'),
  ], 'scan-read-t');
  branch('after-invalidate-scan', [
    call('decrementMemory64', [stateBase + STATE.ownersRemaining, 0, 0, 0],
      'invalidate-owner-decrement'),
  ], call('memoryNonzero64',
    [stateBase + STATE.ownersRemaining, 0, 0, 0], 'invalidate-more-owners'),
  ownedCleanup, 'invalidate-group-count', true);
  branch('invalidate-group-count', [
    call('decrementMemory64',
      [stateBase + STATE.invalidateGroupRemaining, 0, 0, 0],
      'invalidate-group-decrement'),
  ], call('memoryNonzero64',
    [stateBase + STATE.invalidateGroupRemaining, 0, 0, 0],
    'invalidate-group-more'), 'invalidate-next-group', 'invalidate-load', true);
  jump('invalidate-next-group', [
    call('store64', [stateBase + STATE.invalidateGroupRemaining,
      objectsPerDomain, 0, 0], 'invalidate-group-reset'),
    call('addMemory64', [stateBase + STATE.phase, 1, 0, 0],
      'invalidate-phase-advance'),
  ], 'invalidate-load');

  jump('close-objects-init', [
    call('store64', [stateBase + STATE.phase, 60, 0, 0],
      'close-object-phase'),
    call('store64', [stateBase + STATE.closeCursor,
      stateBase + STATE.objects + (ownerLimit - 1) * OWNER_RECORD_BYTES,
      0, 0], 'close-object-cursor'),
    call('store64', [stateBase + STATE.closeRemaining,
      ownedCount, 0, 0], 'close-object-count'),
  ], 'close-load');
  jump('close-load', [
    copy(stateBase + STATE.currentObject, state64(STATE.closeCursor),
      4, 'close-load-object'),
    call('addMemory64', [stateBase + STATE.closeCursor, 4, 0, 0],
      'close-record-handle'),
    copy(stateBase + STATE.currentDomainHandle,
      state64(STATE.closeCursor), 4, 'close-load-handle'),
    call('addMemory64', [stateBase + STATE.closeCursor, -12n, 0, 0],
      'close-previous-record'),
  ], 'close-t');
  expectZero('close-t', [
    resetPacket(close, 'close'),
    copy(close.patch, stateBase + STATE.currentObject, 4, 'close-id'),
  ], sdkCall(functions.send.offset,
    [close.active.address, 0x1000, state32(STATE.currentDomainHandle), 0],
    'close-t'), 'close-count');
  branch('close-count', [
    call('decrementMemory64', [stateBase + STATE.closeRemaining, 0, 0, 0],
      'close-decrement'),
  ], call('memoryNonzero64',
    [stateBase + STATE.closeRemaining, 0, 0, 0], 'close-more'),
  'close-domains-init', 'close-load', true);

  jump('close-domains-init', [
    call('store64', [stateBase + STATE.domainCloseCursor,
      stateBase + STATE.domainHandles + (domainCount - 1) * 4,
      0, 0], 'close-domain-cursor'),
    call('store64', [stateBase + STATE.domainCloseRemaining,
      domainCount, 0, 0], 'close-domain-count'),
  ], 'close-domain-load');
  jump('close-domain-load', [
    copy(stateBase + STATE.currentDomainHandle,
      state64(STATE.domainCloseCursor), 4, 'close-domain-load'),
  ], 'close-domain-call');
  expectZero('close-domain-call', [], sdkCall(functions.close.offset,
    [state32(STATE.currentDomainHandle), 0, 0, 0], 'close-domain-call'),
  'close-domain-clear');
  expectNonzero('close-domain-clear', [
    call('store32', [state64(STATE.domainCloseCursor), 0, 0, 0],
      'close-domain-clear'),
  ], call('memoryZero32',
    [state64(STATE.domainCloseCursor), 0, 0, 0],
    'close-domain-clear-check'), 'close-domain-count');
  branch('close-domain-count', [
    call('addMemory64', [stateBase + STATE.domainCloseCursor, -4n, 0, 0],
      'close-domain-previous'),
    call('decrementMemory64',
      [stateBase + STATE.domainCloseRemaining, 0, 0, 0],
      'close-domain-decrement'),
  ], call('memoryNonzero64',
    [stateBase + STATE.domainCloseRemaining, 0, 0, 0],
    'close-domain-more'), 'final-settle-init', 'close-domain-load', true);

  defineSettle('final-settle', 61, true, 'success');
  defineScanner();
  blocks.success = {calls: [
    call('store32', [stateBase + STATE.status, 1, 0, 0], 'success-status'),
    call('identity64', [1, 0, 0, 0], 'success'),
  ]};
  blocks.failure = {calls: [
    call('store32', [stateBase + STATE.status, 2, 0, 0], 'failure-status'),
    call('identity64', [0, 0, 0, 0], 'failure'),
  ]};

  return {
    program: {state,
      entry: 'initial-settle-init',
      prefix: [
        call('store32', [stateBase + STATE.status, 0, 0, 0], 'start'),
        call('store64', [stateBase + STATE.phase, 10, 0, 0], 'start-phase'),
        copy(rollingSnapshot, output, cacheReadSize,
          'start-rolling-snapshot'),
      ], blocks,
      exhausted: [call('identity64', [0, 0, 0, 0], 'exhausted')]},
    packetImage: image.subarray(0, cursor - packetBase),
    state: STATE,
    scans: scanCount + releaseTargets.length,
    observationCapacity,
    observationBytes: OBSERVATION_BYTES,
    domainCount,
    borrowedCount,
    ownedCount,
    candidateLimit,
  };
}

module.exports = {build, STATE_FIELDS, OWNER_LIMIT, OBJECTS_PER_DOMAIN,
  OBSERVATION_BYTES};
