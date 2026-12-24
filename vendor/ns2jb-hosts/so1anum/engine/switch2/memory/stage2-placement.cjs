const {check} = require('./session.cjs');
const stage2Reservation = require('./stage2-reservation-plan.cjs');
const initialReservationPlan = require('./stage2-initial-reservation-plan.cjs');
const {classify: classifyNativeLinkRefill} =
  require('./stage2-native-link-refill.cjs');
const transport = require('../../shared/rpc.cjs');

function createState() {
  return {
    targetRoot: null,
    groupSeed: null,
    fragmentDrainer: null,
    group: null,
    targets: [],
    preparationAccounting: null,
    gapRefill: null,
    gapAccounting: null,
    extentPressure: null,
    targetFence: null,
  };
}

const TARGET_FENCE_PAGE_LOW_WATER_BYTES =
  (2 * stage2Reservation.PAGE_OBJECTS - 2) * 0x20;

function create(context) {
  const {
    state, s, live, domain, synchronous, code, functions,
    save, label, b, getRoot,
    memoryRequest, memoryTemplate, requestTemplateBase,
    placementRequestArenaBase, placementRequestArenaLimit,
    class2ObjectsPerPage,
    memorySettlePolls, memorySettleIntervalMs,
    initialParkingGroups, initialFragmentGroups,
    fragmentObjectsPerSpan, fragmentAnchorObjects, manufacturedGapGroups,
    reservationBlockerObjects, gapBoundaryExtraObjects,
    parkingBatchObjects, parkingObjectCount,
    parkingBatchBytes, pinAllocationBytes,
    onePathLowWaterCharge,
    reservationReleaseBase,
    reservationReleaseTemplate,
    onAllocatorInterference = async () => {},
  } = context;
  let parking = null;
  let requestTemplate = null;
  const owner = group => ({label: 'Gap reservation group',
    handle: group.owner, root: group.rootObject});

  async function rejectAllocatorInterference(stage, message, details = {}) {
    const evidence = {stage, ...details,
      action: 'cleanup-quiesce-and-restart-stage2'};

    await onAllocatorInterference(evidence);
    const error = Error(message);

    error.stage2AllocatorInterference = evidence;
    throw error;
  }

  async function preparePageTemplate(request, operation) {
    if (requestTemplate?.equals(request)) return;
    const page = Buffer.alloc(4096);
    request.copy(page);
    await s.write(requestTemplateBase, page);
    const copies = [];
    for (let initialized = 1; initialized < 128;) {
      const batch = Math.min(initialized, 128 - initialized);
      copies.push({fn: live.sdk + code.memcpy.offset,
        args: [requestTemplateBase + initialized * 4096,
          requestTemplateBase, batch * 4096]});
      initialized += batch;
    }
    const copied = await s.rpc.batch(copies);
    check(copied.every((reply, index) => reply.result ===
      Number(BigInt.asUintN(32, BigInt(copies[index].args[0])))),
    operation + ' page-template replication failed');
    requestTemplate = Buffer.from(request);
  }

  async function populateRequestArena(request, count, operation) {
    await preparePageTemplate(request, operation);
    const copies = [];
    const first = Math.min(128, count);

    copies.push({fn: live.sdk + code.memcpy.offset,
      args: [placementRequestArenaBase, requestTemplateBase,
        first * 4096, 0]});
    for (let initialized = first; initialized < count;) {
      const batch = Math.min(initialized, count - initialized);

      copies.push({fn: live.sdk + code.memcpy.offset,
        args: [placementRequestArenaBase + initialized * 4096,
          placementRequestArenaBase, batch * 4096, 0]});
      initialized += batch;
    }
    const copied = await s.rpc.batch(copies);

    copied.forEach((reply, index) => check(reply.result === Number(
      BigInt.asUintN(32, BigInt(copies[index].args[0]))),
    operation + ' request-arena replication failed'));
    return Array.from({length: count}, (_, index) =>
      placementRequestArenaBase + index * 4096);
  }

  async function openDomainObjectsV2(owner, request, count, operation) {
    const replyBytes = 16;
    const setup = [], expectedSetup = [];
    let input = Buffer.alloc(0);
    const addCopy = (destination, source, bytes) => {
      setup.push({fn: live.sdk + code.memcpy.offset,
        args: [destination, source, bytes, 0]});
      expectedSetup.push(destination);
    };

    if (!requestTemplate?.equals(request)) {
      input = Buffer.alloc(4096);
      request.copy(input);
      addCopy(requestTemplateBase, s.rpc.inputAddress, 4096);
      for (let initialized = 1; initialized < 128;) {
        const batch = Math.min(initialized, 128 - initialized);

        addCopy(requestTemplateBase + initialized * 4096,
          requestTemplateBase, batch * 4096);
        initialized += batch;
      }
    }

    const first = Math.min(128, count);

    addCopy(placementRequestArenaBase, requestTemplateBase, first * 4096);
    for (let initialized = first; initialized < count;) {
      const batch = Math.min(initialized, count - initialized);

      addCopy(placementRequestArenaBase + initialized * 4096,
        placementRequestArenaBase, batch * 4096);
      initialized += batch;
    }

    const addresses = Array.from({length: count}, (_, index) =>
      placementRequestArenaBase + index * 4096);
    const replies = [];

    for (let firstObject = 0; firstObject < addresses.length;) {
      const setupCalls = firstObject ? [] : setup;
      const availableCalls = s.rpc.maxBatchCalls - setupCalls.length;
      const objectCount = Math.min(addresses.length - firstObject,
        Math.floor(availableCalls / 2),
        Math.floor(s.rpc.maxOutputBytes / replyBytes));

      check(objectCount > 0,
        operation + ' setup does not fit one native exchange');
      const group = addresses.slice(firstObject, firstObject + objectCount);
      const calls = [...setupCalls];

      group.forEach((address, index) => {
        const destination = transport.output + index * replyBytes;

        calls.push(
          {fn: live.sdk + functions.send.offset,
            args: [address, 4096, owner.handle, 0]},
          {fn: live.sdk + code.memcpy.offset,
            args: [destination, address + 0x28, replyBytes, 0]});
      });
      const outputBytes = group.length * replyBytes;
      const compact = input.length ?
        await s.rpc.exchange(calls, input, outputBytes) :
        await s.rpc.batchOutput(calls, outputBytes);

      setupCalls.forEach((_, index) => check(
        compact.replies[index].result === Number(BigInt.asUintN(32,
          BigInt(expectedSetup[index]))),
      operation + ' request-arena setup failed'));
      const resultOffset = setupCalls.length;
      for (let index = 0; index < group.length; index++) {
        const destination = transport.output + index * replyBytes;
        const send = compact.replies[resultOffset + index * 2];
        const copy = compact.replies[resultOffset + index * 2 + 1];

        check(send.result === 0 && copy.result === Number(
          BigInt.asUintN(32, BigInt(destination))),
        operation + ' compact reply gather failed');
        replies.push(Buffer.from(compact.output.subarray(
          index * replyBytes, (index + 1) * replyBytes)));
      }
      firstObject += group.length;
      input = Buffer.alloc(0);
    }
    requestTemplate = Buffer.from(request);

    return replies.map(bytes => {
      const result = bytes.readUInt32LE(0);
      const object = bytes.readUInt32LE(8);

      check(!result && object, operation + ' failed');
      return object;
    });
  }

  async function openDomainObjects(owner, command, count, operation) {
    const request = domain.wire.domain(owner.root, command);
    const compactReplies = s.rpc.protocol === 2 &&
      typeof s.rpc.batchOutput === 'function';

    if (compactReplies)
      return openDomainObjectsV2(owner, request, count, operation);
    let addresses, opened;

    if (count <= 127) {
      await preparePageTemplate(request, operation);
      addresses = Array.from({length: count}, (_, index) =>
        placementRequestArenaBase + index * 4096);
      const copy = {fn: live.sdk + code.memcpy.offset,
        args: [placementRequestArenaBase, requestTemplateBase,
          count * 4096, 0]};
      let copied;

      const results = await s.rpc.batch([copy, ...addresses.map(address => ({
        fn: live.sdk + functions.send.offset,
        args: [address, 4096, owner.handle, 0],
      }))]);

      [copied, ...opened] = results;

      check(copied.result === Number(BigInt.asUintN(32,
        BigInt(placementRequestArenaBase))),
      operation + ' request-template copy failed');
    } else {
      addresses = await populateRequestArena(request, count, operation);
      opened = await s.rpc.batch(addresses.map(address => ({
        fn: live.sdk + functions.send.offset,
        args: [address, 4096, owner.handle, 0],
      })));
    }

    const replies = [];

    check(opened.every(reply => reply.result === 0),
      operation + ' transport failed');
    for (let first = 0; first < addresses.length; first += 256)
      replies.push(...await s.readOwnedMany(addresses.slice(first, first + 256)
        .map(address => ({address, bytes: 64}))));
    return replies.map(bytes => {
      const reply = domain.wire.response(bytes, {domain: true});
      check(!reply.result && reply.objects.length === 1 &&
        !reply.moves.length && !reply.copies.length, operation + ' failed');
      return reply.objects[0];
    });
  }

  function memoryCalls() {
    const calls = [];
    for (let index = 0; index < 2; index++) calls.push(
      {fn: live.sdk + 0x586fb0, args: [memoryRequest, memoryTemplate, 4096, 0]},
      {fn: live.sdk + functions.send.offset,
        args: [memoryRequest, 4096, getRoot(), 0]},
      {fn: live.sdk + code.load32.offset,
        args: [memoryRequest + 24, 0, 0, 0]},
      {fn: live.sdk + code.load64.offset,
        args: [memoryRequest + stage2Reservation.MEMORY_FREE, 0, 0, 0]});

    return calls;
  }

  function checkedMemoryPair(results, first = 0) {
    const values = [0, 4].map(offset => {
      check(results[first + offset + 1].result === 0,
        'Allocation-counter transport failed');
      check(results[first + offset + 2].result === 0,
        'Allocation counters failed');
      return results[first + offset + 3].result;
    });

    return {lowWater: values[0], current: values[1]};
  }

  async function memoryPair() {
    const results = await s.rpc.batch(memoryCalls());

    return checkedMemoryPair(results);
  }

  async function memory() {
    return (await memoryPair()).current;
  }

  async function expectedMemorySamples(count, delayFirst,
      intervalNs = 1000000) {
    const calls = [], starts = [];

    for (let sample = 0; sample < count; sample++) {
      if (delayFirst || sample) calls.push({fn: live.sdk + code.sleep.offset,
        args: [intervalNs, 0, 0, 0]});
      starts.push(calls.length);
      calls.push(...memoryCalls());
    }
    const results = await s.rpc.batch(calls);

    return starts.map(first => checkedMemoryPair(results, first).current);
  }

  async function settledMemory() {
    if (s.rpc.protocol === 2) {
      let previous = null, polls = 0;

      while (polls < memorySettlePolls) {
        const count = Math.min(2, memorySettlePolls - polls +
          (previous === null ? 1 : 0));
        const samples = await expectedMemorySamples(count,
          previous !== null, memorySettleIntervalMs * 1000000);

        for (const current of samples) {
          if (previous !== null) {
            polls++;
            if (current === previous)
              return {stable: true, free: current, polls};
          }
          previous = current;
        }
      }
      return {stable: false, free: previous, polls: memorySettlePolls};
    }
    let previous = await memory();
    for (let poll = 1; poll <= memorySettlePolls; poll++) {
      await new Promise(resolve => setTimeout(resolve, memorySettleIntervalMs));
      const current = await memory();
      if (current === previous)
        return {stable: true, free: current, polls: poll};
      previous = current;
    }
    return {stable: false, free: previous, polls: memorySettlePolls};
  }

  async function expectedMemory(expected) {
    const pair = await memoryPair();

    return {stable: pair.lowWater === expected && pair.current === expected,
      free: pair.current, lowWater: pair.lowWater, current: pair.current,
      polls: 1, tail: [pair.lowWater, pair.current]};
  }

  async function expectedCurrentMemory(expected) {
    const pair = await memoryPair();

    return {stable: pair.current === expected,
      free: pair.current, lowWater: pair.lowWater, current: pair.current,
      polls: 1, tail: [pair.lowWater, pair.current]};
  }

  async function preparePersistentReservationOwner() {
    const handle = state.groupSeed;
    const current = {label: 'Gap reservation group', handle};
    const converted = await domain.send(s,
      'Gap reservation group ConvertToDomain', handle, domain.wire.control(0));
    const rootObject = converted.data.readUInt32LE();

    check(!converted.result && rootObject,
      'Gap reservation owner did not convert to a domain');
    const nextSeed = domain.oneHandle(await domain.copyObject(s,
      current, rootObject));
    const ownerHandleOutput = stage2Reservation.geometry(b).ownerHandleOutput;
    const ownerHandleBytes = Buffer.alloc(4);

    ownerHandleBytes.writeUInt32LE(handle);
    await s.write(ownerHandleOutput, ownerHandleBytes);

    state.groupSeed = nextSeed;
    state.group = {owner: handle, rootObject,
      persistentOwner: true, anchors: []};
    return state.group;
  }

  async function reservePlacementGroup() {
    const group = await preparePersistentReservationOwner();
    const geometry = stage2Reservation.geometry(b);
    const closeTemplate = Buffer.alloc(4096);

    domain.wire.closeObject(1).copy(closeTemplate);
    if (s.rpc.protocol === 2 && typeof s.rpc.exchange === 'function') {
      const templates = Buffer.concat([
        stage2Reservation.TEMPLATE_IMAGE, closeTemplate]);
      const uploaded = await s.rpc.exchange([
        {fn: live.sdk + code.memcpy.offset,
          args: [geometry.templateBase, s.rpc.inputAddress,
            stage2Reservation.TEMPLATE_IMAGE.length, 0]},
        {fn: live.sdk + code.memcpy.offset,
          args: [reservationReleaseTemplate, s.rpc.inputAddress +
            stage2Reservation.TEMPLATE_IMAGE.length,
          closeTemplate.length, 0]},
      ], templates, 0);

      check(uploaded.replies.every((reply, index) =>
        reply.result === ([geometry.templateBase,
          reservationReleaseTemplate][index] >>> 0)),
      'Initial reservation template upload failed');
    } else {
      await s.write(geometry.templateBase, stage2Reservation.TEMPLATE_IMAGE);
      await s.write(reservationReleaseTemplate, closeTemplate);
    }
    s.stage2ReservationTemplatesInstalled = true;
    const built = initialReservationPlan.build({sdk: live.sdk, code, functions,
      stateBase: geometry.stateBase, rootHandle: getRoot(),
      addresses: geometry.addresses,
      releaseRequestBase: reservationReleaseBase,
      releaseRequestTemplate: reservationReleaseTemplate,
      ownerHandleOutput: geometry.ownerHandleOutput});

    built.program.state.writeUInt32LE(group.owner,
      stage2Reservation.STATE.owner);
    built.program.state.writeUInt32LE(state.groupSeed,
      stage2Reservation.STATE.seed);
    built.program.state.writeUInt32LE(group.rootObject,
      stage2Reservation.STATE.rootObject);
    const prepared = await synchronous.prepareResidentVM(s, {
      program: built.program,
      stateBase: geometry.stateBase,
      tableBase: geometry.tableBase,
      tableLimit: geometry.addresses.convert,
    }, label + '-initial-reservation');
    const result = await synchronous.runResidentVM(s, prepared);
    const finalState = Buffer.from(result.stateHex, 'hex');
    const beforeFree = Number(finalState.readBigUInt64LE(
      stage2Reservation.STATE.beforeFree));
    const heldFree = Number(finalState.readBigUInt64LE(
      stage2Reservation.STATE.heldFree));
    const beforeIntervalLowWater = Number(finalState.readBigUInt64LE(
      stage2Reservation.STATE.beforeIntervalLowWater));
    const heldIntervalLowWater = Number(finalState.readBigUInt64LE(
      stage2Reservation.STATE.heldIntervalLowWater));

    check(result.terminal === 'success' && result.result === 1n &&
      beforeFree - heldFree === stage2Reservation.RESERVATION_BYTES,
    'Console reservation constructor did not produce one complete page');
    Object.assign(group, {beforeFree, heldFree,
      beforeIntervalLowWater, heldIntervalLowWater});
    const expectedBeforeIntervalLowWater = state.gapAccounting.heldFree;
    const expectedHeldIntervalLowWater = beforeFree -
      stage2Reservation.SYNCHRONIZER_LOW_WATER_BYTES;

    if (beforeIntervalLowWater !== expectedBeforeIntervalLowWater ||
        heldIntervalLowWater !== expectedHeldIntervalLowWater)
      await rejectAllocatorInterference('reservation-low-water',
        'Allocator activity crossed reservation construction', {
          beforeFree, heldFree,
          beforeIntervalLowWater, expectedBeforeIntervalLowWater,
          heldIntervalLowWater, expectedHeldIntervalLowWater,
          noFurtherCopy: true,
        });
    await s.record({operation: 'initialReservationConstructed',
      strategy: 'synchronous-resident-vm', beforeFree, heldFree,
      beforeIntervalLowWater, heldIntervalLowWater,
      objects: stage2Reservation.OBJECT_COUNT,
      tableBytes: prepared.vm.tableBytes});
    await save();
    return {qualified: true, strategy: 'synchronous-resident-vm'};
  }

  async function pinReservationOwner() {
    const before = await expectedMemory(state.group.heldFree);

    if (!before.stable)
      await rejectAllocatorInterference('reservation-owner-pin-baseline',
        'Reservation-owner baseline changed before pinning', {
          expectedFree: state.group.heldFree,
          lowWater: before.lowWater, observedFree: before.free,
          noFurtherCopy: true,
        });
    const beforeFree = before.free;

    const anchors = await openDomainObjects(owner(state.group), 400,
      class2ObjectsPerPage, 'Pin reservation owner and trailing page');
    const after = await expectedCurrentMemory(beforeFree - 0x1000);
    const heldFree = after.free;

    if (!after.stable)
      await rejectAllocatorInterference('reservation-owner-pin',
        'Reservation-owner anchors did not consume exactly one page', {
          beforeFree, expectedFree: beforeFree - 0x1000,
          lowWater: after.lowWater, observedFree: after.free,
          noFurtherCopy: true,
        });
    state.group.anchors.push(...anchors);
    // With the anchor page held, the enlarged reservation still accounts for
    // its independently releasable cushion plus target-adjacent page. Use
    // that state as every field-copy series' release baseline.
    state.group.beforeFree = heldFree +
      stage2Reservation.RESERVATION_BYTES;
    state.group.heldFree = heldFree;
    await save();

    return {objects: anchors.length, beforeFree, heldFree,
      allocated: beforeFree - heldFree,
      intervalLowWater: after.lowWater};
  }

  async function stabilizeReservation(reason, options = {}) {
    check(state.group?.reservationReusable !== false,
      'An unqualified terminal reservation cannot be stabilized');
    // The reusable VM now reconstructs the reservation with an ordered-free
    // sequence that is independent of the current sub-page phase. The host no
    // longer moves that phase by accumulating two permanent anchor pages before
    // every series; it only proves that the previous generation is quiescent.
    const expectedFree = state.group.heldFree;
    // The preceding semantic/cache operation can legitimately deepen the
    // interval reported by the first sample.  Its second sample is a fresh
    // quiet interval and must still return to this attempt's pinned baseline.
    const settled = await expectedCurrentMemory(expectedFree);
    const attempts = [{attempt: 1,
      status: settled.stable ? 'qualified' : 'baseline-not-stable',
      beforeFree: state.group.beforeFree, heldFree: settled.free,
      allocated: 0, beforePolls: settled.polls,
      postStable: settled.stable, objects: 0,
      ...(settled.stable ? {} : {observedTail: settled.tail})}];

    if (!settled.stable) {
      const delta = settled.free - expectedFree;
      const error = Error('Reservation baseline did not become quiescent');

      error.reservationStabilization = {reason, attempts};
      error.stage2AllocatorInterference = {stage: 'reservation-stabilization',
        reason, expectedFree,
        observedFree: settled.free, stable: settled.stable,
        ...(!settled.stable ? {observedTail: settled.tail} : {}),
        delta,
        action: 'cleanup-quiesce-and-restart-stage2'};
      await onAllocatorInterference(error.stage2AllocatorInterference);
      throw error;
    }

    return {reason, objects: 0, beforeFree: state.group.beforeFree,
      heldFree: settled.free, allocated: 0,
      anchors: state.group.anchors.length, attempts};
  }

  async function refillNativeLinkRelease() {
    const expectedFree = state.group.heldFree;
    const interval = await memoryPair();
    const observedFree = interval.current;
    const match = classifyNativeLinkRefill(expectedFree, observedFree);

    if (!match)
      await rejectAllocatorInterference('native-link-refill',
        'Native-link discovery changed an unexpected amount of central memory',
        {expectedFree, observedFree, intervalLowWater: interval.lowWater,
          delta: observedFree - expectedFree,
          noFurtherCopy: true});
    const {released} = match;
    if (!released)
      return {objects: 0, expectedFree, observedFree, released, allocated: 0};

    let heldFree = observedFree;
    let objects = 0;

    for (let round = 1; round <= 8 && heldFree > expectedFree;
      round++) {
      const anchors = await openDomainObjects(owner(state.group), 400,
        class2ObjectsPerPage,
        'Refill pages released by native-link discovery');

      state.group.anchors.push(...anchors);
      objects += anchors.length;
      const expectedHeldFree = heldFree - 0x1000;
      const after = await expectedCurrentMemory(expectedHeldFree);

      heldFree = after.free;
      if (!after.stable || heldFree < expectedFree ||
          (observedFree - heldFree) % 0x1000 !== 0)
        await rejectAllocatorInterference('native-link-refill',
          'Native-link refill changed an unexpected amount of central memory',
          {expectedFree, observedFree: heldFree,
            expectedHeldFree, lowWater: after.lowWater,
            delta: heldFree - expectedFree, noFurtherCopy: true});
    }

    if (heldFree !== expectedFree)
      await rejectAllocatorInterference('native-link-refill',
        'Native-link refill did not reoccupy the two released pages',
        {expectedFree, observedFree: heldFree,
          delta: heldFree - expectedFree, noFurtherCopy: true});
    await save();

    return {objects, expectedFree, observedFree,
      intervalLowWater: interval.lowWater, heldFree, released,
      allocated: observedFree - heldFree};
  }

  async function closeGroup() {
    if (!state.group) return;
    if (s.handles.has(state.group.owner)) await s.close(state.group.owner);
    state.group = null;
  }

  async function closeDomainObjects(owner, objects, operation) {
    if (objects.length <= 127) {
      const pages = Buffer.alloc(objects.length * 4096);

      objects.forEach((object, index) =>
        domain.wire.closeObject(object).copy(pages, index * 4096));
      await s.write(placementRequestArenaBase, pages);
      const closed = await s.rpc.batch(objects.map((_, index) => ({
        fn: live.sdk + functions.send.offset,
        args: [placementRequestArenaBase + index * 4096,
          4096, owner.handle, 0],
      })));

      check(closed.every(reply => reply.result === 0),
        operation + ' objects did not close');
      return;
    }
    const addresses = await populateRequestArena(
      domain.wire.closeObject(1), objects.length, operation);
    const patched = await s.rpc.batch(objects.map((object, index) => ({
      fn: live.sdk + code.store32.offset,
      args: [addresses[index] + 20, object, 0, 0],
    })));

    patched.forEach((reply, index) => check(reply.result === Number(
      BigInt.asUintN(32, BigInt(addresses[index] + 20))),
    operation + ' close-packet preparation failed'));
    const closed = await s.rpc.batch(addresses.map(address => ({
      fn: live.sdk + functions.send.offset,
      args: [address, 4096, owner.handle, 0],
    })));

    check(closed.every(reply => reply.result === 0),
      operation + ' objects did not close');
  }

  async function closeParkingObjects(objects) {
    return closeDomainObjects(parking, objects, 'Class-2 parking');
  }

  async function releaseParking(count) {
    // The first few objects can, on an unusual initial allocator phase, own a
    // small span by themselves.  Releasing that prefix would return a page to
    // the central allocator immediately before the target opens.  Take holes
    // from inside the densely retained pressure population instead: live
    // neighbors remain on either side even if these objects cross a page
    // boundary, so this creates chunk holes without changing span topology.
    const objects = parking.objects.splice(parkingBatchObjects, count);
    await closeParkingObjects(objects);
  }

  async function releaseTargetParking() {
    await releaseParking(parkingBatchObjects);
    const fence = state.targetFence;

    check(fence && !fence.released && fence.pages.length === 9,
      'One-Path target fence is outside its held boundary');
    // The reservation constructor leaves one exact page below P. Consume and
    // retain that page first; pages 2--4 are then E at P+1, while pages 7--8
    // form Commit's exact two-page decoy in the next eligible extent.
    await closeParkingObjects(fence.pages.slice(1, 4).flat());
    await closeParkingObjects(fence.pages.slice(6, 8).flat());
    fence.released = true;
    await save();
    return {parkingObjects: parkingBatchObjects,
      targetPages: 3, decoyPages: 2, retainedCaps: 4,
      releaseBytes: fence.releaseBytes};
  }

  async function constructTargetFence() {
    const before = await expectedMemory(state.group.heldFree);

    if (!before.stable)
      await rejectAllocatorInterference('target-fence-baseline',
        'Target-fence baseline differs from the held reservation', {
          expectedFree: state.group.heldFree,
          observedFree: before.free, lowWater: before.lowWater,
          noFurtherCopy: true,
        });
    const pages = [];
    let heldFree = before.free;

    for (let index = 0; index < 9; index++) {
      const prefix = await openDomainObjects(state.fragmentDrainer, 400,
        class2ObjectsPerPage - 1,
        'Target-fence synchronizer prefix ' + (index + 1));
      const first = await openDomainObjects(parking, 400, 1,
        'Target-fence page anchor ' + (index + 1));
      const suffix = await openDomainObjects(state.fragmentDrainer, 400,
        class2ObjectsPerPage - 1,
        'Target-fence synchronizer suffix ' + (index + 1));

      await closeDomainObjects(state.fragmentDrainer, [...prefix, ...suffix],
        'Retire target-fence synchronizer ' + (index + 1));
      const rest = await openDomainObjects(parking, 400,
        class2ObjectsPerPage - 1,
        'Fill synchronized target-fence page ' + (index + 1));
      const objects = [...first, ...rest];
      const expectedFree = heldFree - 0x1000;
      const expectedLowWater = heldFree -
        TARGET_FENCE_PAGE_LOW_WATER_BYTES;
      const after = await expectedCurrentMemory(expectedFree);

      if (!after.stable || after.lowWater !== expectedLowWater)
        await rejectAllocatorInterference('target-fence-page',
          'Allocator activity crossed target-fence construction', {
            page: index + 1, beforeFree: heldFree,
            expectedFree, observedFree: after.free,
            expectedLowWater, intervalLowWater: after.lowWater,
            noFurtherCopy: true,
          });
      pages.push(objects);
      heldFree = after.free;
      await save();
    }
    const retainedBytes = pages.length * 0x1000;

    state.targetFence = {pages, beforeFree: before.free, heldFree,
      retainedBytes, releaseBytes: 5 * 0x1000, released: false};
    state.gapAccounting.heldFree -= retainedBytes;
    state.group.beforeFree -= retainedBytes;
    state.group.heldFree -= retainedBytes;
    await save();
    return {pages: pages.length, beforeFree: before.free, heldFree,
      retainedBytes, releaseBytes: state.targetFence.releaseBytes};
  }

  async function compactFragmentDrainer() {
    const before = await expectedMemory(state.group.heldFree);

    if (!before.stable)
      await rejectAllocatorInterference('fragment-drainer-compaction-baseline',
        'Fragment-drainer baseline changed before compaction', {
          expectedFree: state.group.heldFree,
          observedFree: before.free, lowWater: before.lowWater,
          noFurtherCopy: true,
        });
    const objects = state.fragmentDrainer.objects;
    const retained = objects.filter((_, index) =>
      index % 16 === 0 || index === objects.length - 1);
    const retainedSet = new Set(retained);
    const retired = objects.filter(object => !retainedSet.has(object));
    const retiredBytes = retired.length * 0xd0;

    check(objects.length && retained.length && retired.length,
      'Fragment drainer cannot be compacted');
    await closeDomainObjects(state.fragmentDrainer, retired,
      'Retire spent three-page fragment drainer objects');
    const after = await expectedCurrentMemory(before.free + retiredBytes);

    if (!after.stable)
      await rejectAllocatorInterference('fragment-drainer-compaction',
        'Fragment-drainer compaction changed unexpected central memory', {
          beforeFree: before.free,
          expectedFree: before.free + retiredBytes,
          observedFree: after.free, lowWater: after.lowWater,
          retainedObjects: retained.length,
          retiredObjects: retired.length,
          retiredBytes,
          noFurtherCopy: true,
        });
    state.fragmentDrainer.objects = retained;
    state.gapAccounting.heldFree += retiredBytes;
    state.group.beforeFree += retiredBytes;
    state.group.heldFree += retiredBytes;
    await save();
    return {beforeFree: before.free, afterFree: after.free,
      retainedObjects: retained.length, retiredObjects: retired.length,
      retiredBytes};
  }

  async function placeOnePathTarget(open) {
    const expectedFree = state.gapAccounting.heldFree -
      stage2Reservation.RESERVATION_BYTES;
    const beforeTarget = await expectedMemory(expectedFree);

    if (!beforeTarget.stable) {
      const persistentDelta = expectedFree - beforeTarget.free;

      await rejectAllocatorInterference('persistent-target-baseline',
        'Persistent target baseline differs from the manufactured gap',
        {expectedFree, observedFree: beforeTarget.free,
          lowWater: beforeTarget.lowWater, persistentDelta,
          gapHeldFree: state.gapAccounting.heldFree,
          reservationBytes: stage2Reservation.RESERVATION_BYTES});
    }

    const placed = await open(state.targetRoot);
    const targets = [placed.target, placed.pin];

    check(targets.every((item, index) => item?.kind === 'domain' &&
      item.owner === state.targetRoot && item.command === 200 &&
      item.index === index && item.role === (index ? 'pin' : 'target')),
    'One-Path placement returned invalid target roles');
    state.targets.push(...targets);
    const expectedTargetBytes = pinAllocationBytes * targets.length;
    const fenceReleaseBytes = state.targetFence?.released ?
      state.targetFence.releaseBytes : 0;
    const expectedAfterFree = beforeTarget.free + parkingBatchBytes +
      fenceReleaseBytes - expectedTargetBytes;
    const afterTarget = await expectedCurrentMemory(expectedAfterFree);
    const observedTargetBytes = beforeTarget.free - afterTarget.free +
      parkingBatchBytes + fenceReleaseBytes;
    const expectedLowWaterCharge = onePathLowWaterCharge - fenceReleaseBytes;
    const expectedIntervalLowWater = beforeTarget.free -
      expectedLowWaterCharge;

    if (!afterTarget.stable || observedTargetBytes !== expectedTargetBytes)
      await rejectAllocatorInterference('persistent-target-allocation',
        'Persistent target allocation cost differs',
        {beforeFree: beforeTarget.free, afterFree: afterTarget.free,
          expectedAfterFree, lowWater: afterTarget.lowWater,
          expectedBytes: expectedTargetBytes,
          observedBytes: observedTargetBytes,
          fenceReleaseBytes});
    if (afterTarget.lowWater !== expectedIntervalLowWater)
      await rejectAllocatorInterference('persistent-target-low-water',
        'Allocator activity crossed one-Path target construction', {
          beforeFree: beforeTarget.free, afterFree: afterTarget.free,
          intervalLowWater: afterTarget.lowWater,
          expectedIntervalLowWater,
          expectedLowWaterCharge,
          observedLowWaterCharge: beforeTarget.free - afterTarget.lowWater,
          fenceReleaseBytes,
          noFurtherCopy: true,
        });
    placed.target.placementAccounting = {
      beforeFree: beforeTarget.free,
      afterFree: afterTarget.free,
      delta: beforeTarget.free - afterTarget.free,
      beforePolls: beforeTarget.polls,
      afterPolls: afterTarget.polls,
      intervalLowWater: afterTarget.lowWater,
      expectedIntervalLowWater,
      expectedLowWaterCharge,
      observedLowWaterCharge: beforeTarget.free - afterTarget.lowWater,
      fenceReleaseBytes,
    };
    state.group.beforeFree -= placed.target.placementAccounting.delta;
    state.group.heldFree -= placed.target.placementAccounting.delta;
    return placed;
  }

  async function takeTarget(target) {
    const index = state.targets.indexOf(target);
    const handle = domain.oneHandle(
      await domain.copyObject(s, target.owner, target.object));
    await domain.closeObject(s, target.owner, target.object);
    state.targets.splice(index, 1);
    return handle;
  }

  async function initialize() {
    state.targetRoot = {kind: 'domain',
      ...await domain.openDomain(s, 'Gap target root')};
    state.fragmentDrainer = {...await domain.openDomain(s,
      'Gap three-page fragment drainer'), objects: []};
    parking = await domain.openDomain(s, 'Gap class-2 parking');
    state.gapRefill = {...await domain.openDomain(s,
      'Gap class-2 boundary refill'), objects: []};
    parking.objects = await openDomainObjects(parking, 400,
      parkingBatchObjects, 'Prime class-2 pin holes');
  }

  async function prepareInitialPlacement(expectedFree) {
    check(Number.isSafeInteger(expectedFree),
      'Placement population has no pinned setup baseline');
    const before = await expectedCurrentMemory(expectedFree);

    if (!before.stable)
      await rejectAllocatorInterference('placement-population-baseline',
        'Placement population baseline differs from owned setup accounting',
        {expectedFree, observedFree: before.free,
          intervalLowWater: before.lowWater, polls: before.polls});
    const fragmentObjectCount =
      initialFragmentGroups * fragmentObjectsPerSpan + fragmentAnchorObjects;
    state.fragmentDrainer.objects.push(...await openDomainObjects(
      state.fragmentDrainer, 1200,
      fragmentObjectCount,
      'Fill three-page fragment groups and retain the Commit anchor'));
    check(state.fragmentDrainer.objects.length === fragmentObjectCount,
      'Three-page fragment population is incomplete');

    const pressureGroups = initialParkingGroups - manufacturedGapGroups;
    parking.objects.push(...await openDomainObjects(parking, 400,
      pressureGroups * class2ObjectsPerPage,
      'Fill early class-2 pressure groups'));
    check(parking.objects.length === parkingBatchObjects + parkingObjectCount,
      'Late class-2 parking population is incomplete');
    const fragmentBytes = fragmentObjectCount * 0xd0;
    const parkingBytes = pressureGroups * class2ObjectsPerPage * 0x20;
    const expectedBytes = fragmentBytes + parkingBytes;
    const after = await expectedCurrentMemory(before.free - expectedBytes);

    if (!after.stable)
      await rejectAllocatorInterference('placement-population',
        'Placement population changed an unexpected amount of central memory',
        {beforeFree: before.free, afterFree: after.free,
          intervalLowWater: after.lowWater,
          expectedBytes, observedBytes: before.free - after.free,
          polls: after.polls});
    state.preparationAccounting = {beforeFree: before.free,
      heldFree: after.free, fragmentBytes, parkingBytes,
      allocationBytes: expectedBytes,
      setupIntervalLowWater: before.lowWater,
      intervalLowWater: after.lowWater};
    await save();
  }

  async function manufactureInitialGap() {
    const before = await expectedMemory(
      state.preparationAccounting.heldFree);

    if (!before.stable)
      await rejectAllocatorInterference('placement-gap-baseline',
        'Manufactured-gap baseline differs from placement population',
        {expectedFree: state.preparationAccounting.heldFree,
          observedFree: before.free, polls: before.polls});
    await manufactureGap('Refill manufactured-gap boundary holes');
    check(state.gapRefill.objects.length === gapBoundaryExtraObjects,
      'Manufactured-gap boundary refill is incomplete');
    const expectedBytes = state.gapRefill.objects.length * 0x20;
    const after = await expectedCurrentMemory(before.free - expectedBytes);

    if (!after.stable)
      await rejectAllocatorInterference('initial-gap-accounting',
        'Manufactured-gap refill changed unexpected central memory', {
          beforeFree: before.free,
          afterFree: after.free,
          intervalLowWater: after.lowWater,
          expectedFree: before.free - expectedBytes,
          expectedBytes,
          observedBytes: before.free - after.free,
          polls: after.polls,
        });
    state.gapAccounting = {beforeFree: before.free,
      heldFree: after.free, allocationBytes: expectedBytes,
      intervalLowWater: after.lowWater};
    await save();
  }

  async function consumeShortReservationExtent() {
    const before = await expectedMemory(state.gapAccounting.heldFree);

    if (!before.stable)
      await rejectAllocatorInterference('reservation-extent-baseline',
        'Reservation-extent baseline differs from the manufactured gap', {
          expectedFree: state.gapAccounting.heldFree,
          observedFree: before.free, polls: before.polls,
        });
    const objectCount = stage2Reservation.EXTENT_PRESSURE_OBJECTS;
    const arenaObjects = Math.floor(
      (placementRequestArenaLimit - placementRequestArenaBase) / 4096);
    const objects = [];

    for (let opened = 0; opened < objectCount; opened += arenaObjects)
      objects.push(...await openDomainObjects(state.gapRefill, 400,
        Math.min(arenaObjects, objectCount - opened),
        'Consume short reservation extent'));
    const expectedBytes = objectCount * 0x20;
    const after = await expectedCurrentMemory(before.free - expectedBytes);

    if (!after.stable)
      await rejectAllocatorInterference('reservation-extent-pressure',
        'Reservation-extent pressure changed unexpected central memory', {
          beforeFree: before.free,
          afterFree: after.free,
          intervalLowWater: after.lowWater,
          expectedFree: before.free - expectedBytes,
          expectedBytes,
          observedBytes: before.free - after.free,
          polls: after.polls,
        });
    state.gapRefill.objects.push(...objects);
    // Keep the pressure population's final partial spans live while the
    // synchronizer selects P, so they cannot coalesce into an earlier extent.
    const blockers = reservationBlockerObjects ?
      await openDomainObjects(state.gapRefill, 400,
        reservationBlockerObjects,
        'Retain reservation dead-end blockers') : [];
    const blockerBytes = blockers.length * 0x20;
    const blocked = blockers.length ? await expectedCurrentMemory(
      after.free - blockerBytes) : after;

    if (!blocked.stable)
      await rejectAllocatorInterference('reservation-blocker-pressure',
        'Reservation blocker population changed unexpected central memory', {
          beforeFree: after.free,
          afterFree: blocked.free,
          intervalLowWater: blocked.lowWater,
          expectedFree: after.free - blockerBytes,
          expectedBytes: blockerBytes,
          observedBytes: after.free - blocked.free,
          blockerObjects: blockers.length,
          polls: blocked.polls,
        });
    state.gapRefill.objects.push(...blockers);
    state.extentPressure = {objects: objectCount,
      blockerObjects: blockers.length,
      beforeFree: before.free, pressureHeldFree: after.free,
      heldFree: blocked.free,
      pressureIntervalLowWater: after.lowWater,
      blockerIntervalLowWater: blocked.lowWater,
      allocationBytes: expectedBytes,
      blockerBytes};
    state.gapAccounting.heldFree = blocked.free;
    state.gapAccounting.extentPressureBytes = expectedBytes;
    state.gapAccounting.reservationBlockerBytes = blockerBytes;
    await save();
    return state.extentPressure;
  }

  async function manufactureGap(operation) {
    // Release the uninterrupted disposable burst before draining its split
    // prefix. The later extent pressure exhausts observed short competitors
    // before the reservation synchronizer chooses a span.
    const burstCount = class2ObjectsPerPage * manufacturedGapGroups +
      gapBoundaryExtraObjects;
    const burst = await openDomainObjects(parking, 400, burstCount,
      operation + ' population');
    await closeParkingObjects(burst);
    const refill = await openDomainObjects(state.gapRefill, 400,
      gapBoundaryExtraObjects,
      operation);
    state.gapRefill.objects.push(...refill);
  }

  async function closeTargets() {
    while (state.targets.length) {
      const target = state.targets.pop();
      if (s.handles.has(target.owner.handle))
        await domain.closeObject(s, target.owner, target.object);
    }
  }

  async function cleanup() {
    await closeGroup();
    if (state.groupSeed && s.handles.has(state.groupSeed))
      await s.close(state.groupSeed);
    state.groupSeed = null;
    if (state.fragmentDrainer?.objects?.length &&
        s.handles.has(state.fragmentDrainer.handle))
      await s.close(state.fragmentDrainer.handle);
    if (state.fragmentDrainer) state.fragmentDrainer.objects.length = 0;
    if (state.gapRefill?.objects?.length &&
        s.handles.has(state.gapRefill.handle))
      await s.close(state.gapRefill.handle);
    if (state.gapRefill) state.gapRefill.objects.length = 0;
    state.extentPressure = null;
    state.targetFence = null;
    await closeTargets();
    if (state.targetRoot && s.handles.has(state.targetRoot.handle))
      await s.close(state.targetRoot.handle);
    state.targetRoot = null;
  }

  function isClean() {
    return !state.group && !state.groupSeed &&
      !state.fragmentDrainer?.objects.length &&
      !state.gapRefill?.objects.length && !state.targets.length &&
      !state.targetRoot && !state.targetFence;
  }

  return {initialize, settledMemory,
    reservePlacementGroup, closeGroup, stabilizeReservation,
    refillNativeLinkRelease,
    placeOnePathTarget, releaseTargetParking,
    takeTarget, manufactureInitialGap, consumeShortReservationExtent,
    pinReservationOwner, compactFragmentDrainer, constructTargetFence,
    prepareInitialPlacement, cleanup, isClean};
}

module.exports = {createState, create};
