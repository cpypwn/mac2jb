const {check} = require('./session.cjs');
const stage2Reservation = require('./stage2-reservation-plan.cjs');
const initialReservationPlan = require('./stage2-initial-reservation-plan.cjs');
const {classify: classifyNativeLinkRefill} =
  require('./stage2-native-link-refill.cjs');
const transport = require('../../shared/rpc.cjs');

function createState() {
  return {
    targetRoots: [],
    groupSeed: null,
    fragmentDrainer: null,
    group: null,
    targets: [],
    normalizers: [],
    primers: [],
    normalization: null,
    priming: null,
    primingWarmup: null,
    preparationAccounting: null,
    gapRefill: null,
    gapAccounting: null,
    extentPressure: null,
    prepared: false,
  };
}

function create(context) {
  const {
    state, s, live, domain, synchronous, code, functions,
    save, label, b, getRoot,
    memoryRequest, memoryTemplate, requestTemplateBase,
    placementRequestArenaBase, placementRequestArenaLimit,
    class2ObjectsPerPage, reservationObjectsPerWave,
    memorySettlePolls, memorySettleIntervalMs,
    initialParkingGroups, initialFragmentGroups,
    fragmentObjectsPerSpan, fragmentAnchorObjects, manufacturedGapGroups,
    reservationBlockerObjects, gapBoundaryExtraObjects,
    parkingBatchObjects, parkingObjectCount,
    parkingBatchBytes, pinAllocationBytes, targetObjectCapacity,
    targetNormalizationLight, targetPrimerHeavy, targetPrimerReplacements,
    dataFilesystemAllocationBytes,
    knownBackgroundAllocationBytes = 0,
    reservationReleaseBase,
    reservationReleaseTemplate,
    onAllocatorInterference = async () => {},
  } = context;
  let parking = null;
  let requestTemplate = null;
  let releaseTemplateInstalled = false;
  let activeReservationObjects = [];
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
        args: [memoryRequest, 4096, getRoot(), 0]});
    calls.push(
      {fn: live.sdk + code.load32.offset,
        args: [memoryRequest + 24, 0, 0, 0]},
      {fn: live.sdk + code.load64.offset,
        args: [memoryRequest + stage2Reservation.MEMORY_FREE, 0, 0, 0]});

    return calls;
  }

  function checkedMemoryResult(results, first = 0) {
    check(results[first + 1].result === 0 && results[first + 3].result === 0,
      'Allocation-counter transport failed');
    check(results[first + 4].result === 0, 'Allocation counters failed');
    return results[first + 5].result;
  }

  async function memory() {
    const results = await s.rpc.batch(memoryCalls());

    return checkedMemoryResult(results);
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

    return starts.map(first => checkedMemoryResult(results, first));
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

  async function settledExpectedStates(expectedValues, options = {}) {
    const intervalMs = options.intervalMs ?? 1;
    const durationMs = options.durationMs ??
      memorySettlePolls * memorySettleIntervalMs / 2;
    const limit = Math.ceil(durationMs / intervalMs);
    const expected = new Set(expectedValues);
    let consecutive = 0, current = null, previous = null;
    const batch = s.rpc.protocol === 2 ? 4 : 1;
    const tail = [];

    for (let first = 1; first <= limit; first += batch) {
      const samples = s.rpc.protocol === 2 ?
        await expectedMemorySamples(Math.min(batch, limit - first + 1),
          first !== 1, intervalMs * 1000000) :
        [await memory()];

      for (const sample of samples) {
        tail.push(sample);
        if (tail.length > 16) tail.shift();
        current = sample;
        consecutive = expected.has(current) && current === previous ?
          consecutive + 1 : expected.has(current) ? 1 : 0;
        previous = current;
      }
      if (consecutive >= 2)
        return {stable: true, free: current,
          polls: first + samples.length - 1, tail};
      if (s.rpc.protocol !== 2)
        await new Promise(resolve => setTimeout(resolve, 1));
    }

    return {stable: false, free: current, polls: limit, tail};
  }

  async function settledExpectedMemory(expected) {
    return settledExpectedStates([expected]);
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
    state.group = {owner: handle, rootObject, outerObject: null,
      persistentOwner: true, anchors: []};
    return state.group;
  }

  async function installReservationReleaseRequests(objects) {
    const template = Buffer.alloc(4096);

    domain.wire.closeObject(1).copy(template);
    if (!releaseTemplateInstalled) {
      await s.write(reservationReleaseTemplate, template);
      releaseTemplateInstalled = true;
    }
    const calls = [{fn: live.sdk + code.memcpy.offset,
      args: [reservationReleaseBase, reservationReleaseTemplate, 4096, 0]}];
    for (let initialized = 1; initialized < objects.length;) {
      const pages = Math.min(initialized, objects.length - initialized);

      calls.push({fn: live.sdk + code.memcpy.offset,
        args: [reservationReleaseBase + initialized * 4096,
          reservationReleaseBase, pages * 4096, 0]});
      initialized += pages;
    }
    stage2Reservation.RELEASE_ORDER.forEach((objectIndex, slot) =>
      calls.push({fn: live.sdk + code.store32.offset,
        args: [reservationReleaseBase + slot * 4096 + 20,
          objects[objectIndex], 0, 0]}));
    const prepared = await s.rpc.batch(calls);

    prepared.forEach((reply, index) => check(reply.result === Number(
      BigInt.asUintN(32, BigInt(calls[index].args[0]))),
    'Synchronized reservation release-page preparation failed'));
  }

  async function reserveSynchronizedGroup() {
    const group = await preparePersistentReservationOwner();

    check(group, 'Reservation rebuild has no persistent owner');
    const baseline = await settledMemory();

    check(baseline.stable,
      'Synchronized reservation baseline did not become quiescent');
    const temporaryPrefix = await openDomainObjects(parking, 400,
      stage2Reservation.SYNCHRONIZER_PERMANENT_INDEX,
      'Synchronize reservation class-2 prefix');
    const firstPermanent = await openDomainObjects(owner(group), 400, 1,
      'Anchor first synchronized reservation span');
    const temporarySuffix = await openDomainObjects(parking, 400,
      stage2Reservation.SYNCHRONIZER_OBJECTS -
        stage2Reservation.SYNCHRONIZER_PERMANENT_INDEX - 1,
      'Synchronize reservation class-2 suffix');
    const temporary = [...temporaryPrefix, ...temporarySuffix];
    const afterTemporary = await settledExpectedMemory(
      baseline.free - (temporary.length + firstPermanent.length) * 0x20);

    check(afterTemporary.stable,
      'Temporary class-2 synchronizer charge differs');
    await closeParkingObjects(temporary);
    const onePermanent = await settledExpectedMemory(baseline.free - 0x20);
    const onePermanentDelta = baseline.free - 0x20 - onePermanent.free;

    if (!onePermanent.stable) {
      await rejectAllocatorInterference('reservation-one-permanent',
        'Class-2 synchronizer accounting changed during reservation', {
          expectedFree: baseline.free - 0x20,
          observedFree: onePermanent.free,
          persistentDelta: onePermanentDelta,
          polls: onePermanent.polls,
        });
    }
    const objects = [...firstPermanent,
      ...await openDomainObjects(owner(group), 400,
        class2ObjectsPerPage - 1, 'Fill synchronized reservation span')];
    const held = await settledExpectedMemory(
      baseline.free - stage2Reservation.RESERVATION_BYTES);
    const heldDelta = baseline.free -
      stage2Reservation.RESERVATION_BYTES - held.free;

    if (!held.stable) {
      await rejectAllocatorInterference('reservation-complete-page',
        'Class-2 synchronizer accounting changed while filling reservation', {
          expectedFree: baseline.free -
            stage2Reservation.RESERVATION_BYTES,
          observedFree: held.free,
          persistentDelta: heldDelta,
          polls: held.polls,
        });
    }
    activeReservationObjects = [...objects];
    await installReservationReleaseRequests(objects);
    Object.assign(group, {beforeFree: baseline.free, heldFree: held.free});
    await save();
    return {qualified: true};
  }

  async function reserveSynchronizedGroupConsole() {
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
    releaseTemplateInstalled = true;
    const built = initialReservationPlan.build({sdk: live.sdk, code, functions,
      stateBase: geometry.stateBase, rootHandle: getRoot(),
      addresses: geometry.addresses, closeCurrent: false, reuseCurrent: true,
      wrapCurrent: false, synchronizeCurrent: true,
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

  async function reserveGroup() {
    await reserveSynchronizedGroup();
  }

  async function reservePlacementGroup() {
    await reserveSynchronizedGroupConsole();
  }

  async function protectCandidatePlacement() {
    if (state.group) return;
    await s.measure('reservation:protect-candidate', reserveGroup);
    await save();
  }

  async function pinReservationOwner() {
    const beforeFree = await memory();

    const anchors = await openDomainObjects(owner(state.group), 400,
      class2ObjectsPerPage, 'Pin reservation owner and trailing page');
    const heldFree = await memory();

    check(beforeFree - heldFree === 0x1000,
      'Reservation-owner anchors did not consume exactly one page');
    state.group.anchors.push(...anchors);
    // With the anchor page held, the enlarged reservation still accounts for
    // its independently releasable cushion plus target-adjacent page. Use
    // that state as every field-copy series' release/held baseline.
    state.group.beforeFree = heldFree +
      stage2Reservation.RESERVATION_BYTES;
    state.group.heldFree = heldFree;
    await save();

    return {objects: anchors.length, beforeFree, heldFree,
      allocated: beforeFree - heldFree};
  }

  async function stabilizeReservation(reason, options = {}) {
    // The reusable VM now reconstructs the reservation with an ordered-free
    // sequence that is independent of the current sub-page phase. The host no
    // longer moves that phase by accumulating two permanent anchor pages before
    // every series; it only proves that the previous generation is quiescent.
    const allowed = options.allowedPersistentStates || [];
    if (state.group.backgroundDelta === undefined &&
        Number.isSafeInteger(options.initialPersistentState))
      state.group.backgroundDelta = options.initialPersistentState;
    const currentState = state.group.backgroundDelta ?? 0;
    const states = allowed.length ? allowed : [currentState];
    const expectedStates = new Map(states.map(background => [
      state.group.heldFree + background - currentState, background,
    ]));
    const settled = await settledExpectedStates([...expectedStates.keys()],
      options.settlement);
    const nextState = settled.stable ? expectedStates.get(settled.free) : null;
    const attempts = [{attempt: 1,
      status: !settled.stable ? 'baseline-not-stable' :
        nextState === currentState ? 'qualified' : 'known-background-transition',
      beforeFree: state.group.beforeFree, heldFree: settled.free,
      allocated: 0, beforePolls: settled.polls,
      postStable: settled.stable, objects: 0,
      ...(settled.stable ? {} : {observedTail: settled.tail})}];

    if (!settled.stable || nextState !== currentState) {
      const knownTransition = settled.stable && nextState !== undefined;
      const expectedFree = state.group.heldFree;
      const delta = settled.free - expectedFree;
      const error = Error(knownTransition ?
        'Reservation background state changed before copy' :
        'Reservation baseline did not become quiescent');

      if (knownTransition) {
        state.group.beforeFree += delta;
        state.group.heldFree = settled.free;
        state.group.backgroundDelta = nextState;
      }

      if (knownTransition && options.acceptKnownTransition)
        return {reason, objects: 0, beforeFree: state.group.beforeFree,
          heldFree: state.group.heldFree, allocated: 0,
          anchors: state.group.anchors.length, attempts,
          delta, previousBackgroundDelta: currentState,
          backgroundDelta: nextState, knownBackgroundTransition: true};

      error.reservationStabilization = {reason, attempts};
      error.stage2AllocatorInterference = {stage: 'reservation-stabilization',
        reason, expectedFree,
        observedFree: settled.free, stable: settled.stable,
        ...(!settled.stable ? {observedTail: settled.tail} : {}),
        ...(knownTransition ? {delta, backgroundDelta: nextState,
          knownBackgroundTransition: true,
          cleanupBaselineAdopted: true} : {}),
        action: 'cleanup-quiesce-and-restart-stage2'};
      await onAllocatorInterference(error.stage2AllocatorInterference);
      throw error;
    }

    return {reason, objects: 0, beforeFree: state.group.beforeFree,
      heldFree: settled.free, allocated: 0,
      anchors: state.group.anchors.length, attempts,
      backgroundDelta: state.group.backgroundDelta ??
        options.initialPersistentState ?? 0};
  }

  async function refillNativeLinkRelease(options = {}) {
    const expectedFree = state.group.heldFree;
    const observedFree = await memory();
    const currentBackground = state.group.backgroundDelta ?? 0;
    const match = classifyNativeLinkRefill(expectedFree, observedFree,
      currentBackground);

    if (!match || match.backgroundChange &&
        options.acceptKnownBackgroundTransition !== true)
      await rejectAllocatorInterference('native-link-refill',
        'Native-link discovery changed an unexpected amount of central memory',
        {expectedFree, observedFree, delta: observedFree - expectedFree,
          noFurtherCopy: true});
    const {backgroundDelta, backgroundChange, released} = match;

    if (backgroundChange) {
      state.group.beforeFree += backgroundChange;
      state.group.heldFree += backgroundChange;
      state.group.backgroundDelta = backgroundDelta;
      const backgroundTransition = {
        previousBackgroundDelta: currentBackground,
        backgroundDelta,
        delta: backgroundChange,
        knownBackgroundTransition: true,
      };

      await save();

      return {objects: 0, expectedFree, observedFree, released, allocated: 0,
        refillDeferred: true, backgroundTransition};
    }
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
      heldFree = await memory();
      if (heldFree < expectedFree ||
          (observedFree - heldFree) % 0x1000 !== 0)
        await rejectAllocatorInterference('native-link-refill',
          'Native-link refill changed an unexpected amount of central memory',
          {expectedFree, observedFree: heldFree,
            delta: heldFree - expectedFree, noFurtherCopy: true});
    }

    if (heldFree !== expectedFree)
      await rejectAllocatorInterference('native-link-refill',
        'Native-link refill did not reoccupy the two released pages',
        {expectedFree, observedFree: heldFree,
          delta: heldFree - expectedFree, noFurtherCopy: true});
    await save();

    return {objects, expectedFree, observedFree, heldFree, released,
      allocated: observedFree - heldFree};
  }

  async function closeGroupOuterObject() {
    if (!state.group) return;
    if (state.group.outerObject !== null) {
      await domain.closeObject(s, owner(state.group), state.group.outerObject);
      state.group.outerObject = null;
    }
  }

  async function closeGroupOwner() {
    if (!state.group) return;
    if (s.handles.has(state.group.owner)) await s.close(state.group.owner);
    state.group = null;
  }

  async function closeGroup() {
    await closeGroupOuterObject();
    await closeGroupOwner();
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
  }

  async function ensureTargetCapacity(ownerCount) {
    // Ten content objects fit in one domain. Primers and the eventual target
    // remain domain objects so no service session is published inside the
    // protected interval.
    const requiredRoots = Math.ceil(ownerCount / 10);
    while (state.targetRoots.length < requiredRoots) {
      const index = state.targetRoots.length;
      const root = await domain.openDomain(s, 'Gap target root ' + index);
      state.targetRoots.push({kind: 'domain', ...root});
    }
  }

  function targetRoot(index) {
    return state.targetRoots[Math.floor(index / 10)];
  }

  async function openTarget(index) {
    const root = targetRoot(index);
    const reply = await domain.send(s,
      'Open persistent command-200 target ' + index,
      root.handle, domain.wire.domain(root.root, 200), {domain: true});
    check(!reply.result && reply.objects.length === 1,
      'Persistent domain target did not return one object');
    return {kind: 'domain', owner: root, object: reply.objects[0], index};
  }

  async function openPersistentTargets(count, opener = openTarget) {
    const opened = [];
    for (let item = 0; item < count; item++) {
      const index = state.targets.length;
      const beforeTargetPromise = settledMemory();
      const openerPreparation = typeof opener.prepare === 'function' ?
        opener.prepare(index, targetRoot(index)) : null;
      let beforeTarget = await beforeTargetPromise;
      const prepared = openerPreparation ? await openerPreparation : null;
      if (!beforeTarget.stable)
        await rejectAllocatorInterference('persistent-target-baseline',
          'Persistent target baseline allocation count did not settle',
          {observedFree: beforeTarget.free, polls: beforeTarget.polls});
      if (index === 0 && Number.isSafeInteger(state.gapAccounting?.heldFree)) {
        const expectedFree = state.gapAccounting.heldFree -
          stage2Reservation.RESERVATION_BYTES;

        if (beforeTarget.free !== expectedFree) {
          const persistentDelta = expectedFree - beforeTarget.free;

          await rejectAllocatorInterference(
            'persistent-target-baseline',
            'Persistent target baseline differs from the manufactured gap',
            {expectedFree, observedFree: beforeTarget.free, persistentDelta,
              knownBcatOverlap:
                persistentDelta === knownBackgroundAllocationBytes,
              gapHeldFree: state.gapAccounting.heldFree,
              reservationBytes: stage2Reservation.RESERVATION_BYTES});
        }
      }
      if (!opener.managesParking)
        await releaseParking(parkingBatchObjects);
      const target = await opener(index, targetRoot(index), prepared);
      const additionalTargets = target.additionalTargets || [];

      delete target.additionalTargets;
      const placedTargets = [target, ...additionalTargets];
      state.targets.push(...placedTargets);
      const afterTarget = await settledMemory();
      if (!afterTarget.stable)
        await rejectAllocatorInterference('persistent-target-allocation',
          'Persistent target final allocation count did not settle',
          {beforeFree: beforeTarget.free, observedFree: afterTarget.free,
            polls: afterTarget.polls});
      const observedTargetBytes = beforeTarget.free - afterTarget.free +
        parkingBatchBytes;

      const expectedTargetBytes = pinAllocationBytes * placedTargets.length;

      if (observedTargetBytes !== expectedTargetBytes)
        await rejectAllocatorInterference('persistent-target-allocation',
          'Persistent target allocation cost differs',
          {beforeFree: beforeTarget.free, afterFree: afterTarget.free,
            expectedBytes: expectedTargetBytes,
            observedBytes: observedTargetBytes});
      target.placementAccounting = {
        beforeFree: beforeTarget.free,
        afterFree: afterTarget.free,
        delta: beforeTarget.free - afterTarget.free,
        beforePolls: beforeTarget.polls,
        afterPolls: afterTarget.polls,
      };
      state.group.beforeFree -= target.placementAccounting.delta;
      state.group.heldFree -= target.placementAccounting.delta;
      opened.push(...placedTargets);
    }
    return opened;
  }

  async function normalizeTargetDependencies() {
    const before = await memory();
    const root = state.targetRoots[1];
    const light = await openDomainObjects(root, 2, targetNormalizationLight,
      'Normalize target dependencies before gap construction');
    state.normalizers.push(...light.map(object =>
      ({kind: 'domain', owner: root, object, command: 2})));
    const after = await memory();
    const expected = targetNormalizationLight * dataFilesystemAllocationBytes;
    if (before - after !== expected)
      await rejectAllocatorInterference('target-normalizer',
        'Early target-normalizer allocation cost differs',
        {beforeFree: before, afterFree: after,
          expectedBytes: expected, observedBytes: before - after});
    state.normalization = {light: targetNormalizationLight,
      allocationBytes: expected};
    await save();
  }

  async function primeTargetDependencies() {
    const root = targetRoot(0);
    const warmupBefore = await settledMemory();

    if (!warmupBefore.stable)
      await rejectAllocatorInterference('target-primer-warmup-baseline',
        'Target-primer warm-up baseline did not settle', warmupBefore);
    const warmup = await openDomainObjects(root, 200, targetPrimerHeavy,
      'Warm target dependencies');

    state.primers.push(...warmup.map(object =>
      ({kind: 'domain', owner: root, object, command: 200})));
    const warmupAfter = await settledMemory();
    const expectedWarmup = targetPrimerHeavy * pinAllocationBytes;
    const observedWarmup = warmupBefore.free - warmupAfter.free;
    const knownBackgroundOverlap = knownBackgroundAllocationBytes > 0 &&
      warmupAfter.stable &&
      observedWarmup - expectedWarmup === knownBackgroundAllocationBytes;

    if (!warmupAfter.stable ||
        observedWarmup !== expectedWarmup && !knownBackgroundOverlap)
      await rejectAllocatorInterference('target-primer-warmup-allocation',
        'Target-primer warm-up allocation cost differs', {
          beforeFree: warmupBefore.free,
          afterFree: warmupAfter.free,
          expectedBytes: expectedWarmup,
          observedBytes: observedWarmup,
          polls: warmupAfter.polls,
        });
    if (knownBackgroundOverlap) {
      const replaced = warmup.slice(0, targetPrimerReplacements);

      await closeDomainObjects(root, replaced,
        'Replace BCAT-overlapped heavy target primers');
      state.primers = state.primers.filter(item =>
        !replaced.includes(item.object));
      const light = await openDomainObjects(root, 2,
        targetPrimerReplacements,
        'Install BCAT-overlapped light target primers');

      state.primers.push(...light.map(object =>
        ({kind: 'domain', owner: root, object, command: 2})));
      const afterReplacement = await settledMemory();
      const evidence = {
        beforeFree: warmupBefore.free,
        warmupFree: warmupAfter.free,
        afterFree: afterReplacement.free,
        expectedBytes: expectedWarmup,
        observedBytes: observedWarmup,
        backgroundBytes: knownBackgroundAllocationBytes,
        heavy: targetPrimerHeavy - targetPrimerReplacements,
        light: targetPrimerReplacements,
        polls: afterReplacement.polls,
      };

      await rejectAllocatorInterference(
        'target-primer-bcat-retained-replacement',
        'BCAT overlapped the retained target-primer warm-up', evidence);
    }
    await closeDomainObjects(root, warmup, 'Retire target dependency warm-up');
    state.primers.length = 0;
    const stabilized = await settledMemory();

    if (!stabilized.stable)
      await rejectAllocatorInterference('target-primer-warmup-retirement',
        'Target-primer post-warm-up baseline did not settle', stabilized);
    state.primingWarmup = {
      beforeFree: warmupBefore.free,
      heldFree: warmupAfter.free,
      afterFree: stabilized.free,
      allocationBytes: warmupBefore.free - warmupAfter.free,
      persistentDelta: warmupBefore.free - stabilized.free,
      heavy: targetPrimerHeavy,
    };
    await save();
    if (state.primingWarmup.persistentDelta)
      await rejectAllocatorInterference('target-primer-warmup-transition',
        'Target-primer warm-up changed the persistent allocator baseline',
        state.primingWarmup);
    const before = stabilized.free;

    const heavy = await openDomainObjects(root, 200, targetPrimerHeavy,
      'Prime target dependencies');
    state.primers.push(...heavy.map(object =>
      ({kind: 'domain', owner: root, object, command: 200})));
    const expectedHeavy = targetPrimerHeavy * pinAllocationBytes;
    const afterHeavy = await settledExpectedMemory(before - expectedHeavy);
    const observedHeavy = before - afterHeavy.free;

    if (!afterHeavy.stable) {
      state.primingAttempt = {beforeFree: before,
        afterHeavyFree: afterHeavy.free,
        observedBytes: observedHeavy, expectedBytes: expectedHeavy,
        polls: afterHeavy.polls, heavy: targetPrimerHeavy};
      await save();
    }
    if (!afterHeavy.stable)
      await rejectAllocatorInterference('target-primer-heavy',
        'Heavy target-primer allocation cost differs', state.primingAttempt);

    const replaced = heavy.slice(0, targetPrimerReplacements);
    await closeDomainObjects(root, replaced, 'Replace heavy target primers');
    state.primers = state.primers.filter(item => !replaced.includes(item.object));
    const light = await openDomainObjects(root, 2, targetPrimerReplacements,
      'Install light target primers');
    state.primers.push(...light.map(object =>
      ({kind: 'domain', owner: root, object, command: 2})));
    const retainedHeavy = targetPrimerHeavy - targetPrimerReplacements;
    const expected = retainedHeavy * pinAllocationBytes +
      targetPrimerReplacements * dataFilesystemAllocationBytes;
    const after = await settledExpectedMemory(before - expected);

    if (!after.stable)
      await rejectAllocatorInterference('target-primer-balanced',
        'Balanced target-primer allocation cost differs',
        {beforeFree: before, afterFree: after.free,
          expectedBytes: expected, observedBytes: before - after.free,
          polls: after.polls});
    state.priming = {heavy: retainedHeavy,
      light: targetPrimerReplacements, allocationBytes: expected,
      heldFree: after.free};
    await save();
  }

  function targetSaturationDomains() {
    const live = [...state.normalizers, ...state.primers, ...state.targets];

    return state.targetRoots.map(root => ({
      owner: root,
      heavyCapacity: 10 - live.filter(item =>
        item.owner.handle === root.handle && item.command === 200).length,
    }));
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
    await ensureTargetCapacity(targetObjectCapacity);
    state.fragmentDrainer = {...await domain.openDomain(s,
      'Gap three-page fragment drainer'), objects: []};
    parking = await domain.openDomain(s, 'Gap class-2 parking');
    state.gapRefill = {...await domain.openDomain(s,
      'Gap class-2 boundary refill'), objects: []};
    parking.objects = await openDomainObjects(parking, 400,
      parkingBatchObjects, 'Prime class-2 pin holes');
  }

  async function prepareInitialPlacement() {
    const before = await settledExpectedMemory(state.priming.heldFree);

    if (!before.stable)
      await rejectAllocatorInterference('placement-population-baseline',
        'Placement population baseline differs from target priming',
        {expectedFree: state.priming.heldFree,
          observedFree: before.free, polls: before.polls});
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
    const after = await settledExpectedMemory(before.free - expectedBytes);

    if (!after.stable)
      await rejectAllocatorInterference('placement-population',
        'Placement population changed an unexpected amount of central memory',
        {beforeFree: before.free, afterFree: after.free,
          expectedBytes, observedBytes: before.free - after.free,
          polls: after.polls});
    state.preparationAccounting = {beforeFree: before.free,
      heldFree: after.free, fragmentBytes, parkingBytes,
      allocationBytes: expectedBytes};
    state.prepared = true;
    await save();
  }

  async function manufactureInitialGap() {
    const before = await settledExpectedMemory(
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
    const after = await settledExpectedMemory(before.free - expectedBytes);

    if (!after.stable)
      await rejectAllocatorInterference('initial-gap-accounting',
        'Manufactured-gap refill changed unexpected central memory', {
          beforeFree: before.free,
          afterFree: after.free,
          expectedFree: before.free - expectedBytes,
          expectedBytes,
          observedBytes: before.free - after.free,
          polls: after.polls,
        });
    state.gapAccounting = {beforeFree: before.free,
      heldFree: after.free, allocationBytes: expectedBytes};
    await save();
  }

  async function consumeShortReservationExtent() {
    const before = await settledExpectedMemory(state.gapAccounting.heldFree);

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
    const after = await settledExpectedMemory(before.free - expectedBytes);

    if (!after.stable)
      await rejectAllocatorInterference('reservation-extent-pressure',
        'Reservation-extent pressure changed unexpected central memory', {
          beforeFree: before.free,
          afterFree: after.free,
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
    const blocked = blockers.length ? await settledExpectedMemory(
      after.free - blockerBytes) : after;

    if (!blocked.stable)
      await rejectAllocatorInterference('reservation-blocker-pressure',
        'Reservation blocker population changed unexpected central memory', {
          beforeFree: after.free,
          afterFree: blocked.free,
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
    await closeTargets();
    while (state.targetRoots.length) {
      const root = state.targetRoots.pop();
      if (s.handles.has(root.handle)) await s.close(root.handle);
    }
    state.normalizers.length = 0;
    state.primers.length = 0;
  }

  function isClean() {
    return !state.group && !state.groupSeed &&
      !state.fragmentDrainer?.objects.length &&
      !state.gapRefill?.objects.length && !state.targets.length &&
      !state.normalizers.length &&
      !state.primers.length &&
      !state.targetRoots.length;
  }

  return {initialize, memory, settledMemory, settledExpectedMemory,
    reserveGroup, reservePlacementGroup,
    closeGroup, closeGroupOuterObject, closeGroupOwner,
    protectCandidatePlacement,
    stabilizeReservation,
    refillNativeLinkRelease,
    targetSaturationDomains,
    closeTargets,
    openPersistentTargets, releaseTargetParking, normalizeTargetDependencies,
    primeTargetDependencies,
    takeTarget, manufactureInitialGap, consumeShortReservationExtent,
    pinReservationOwner,
    prepareInitialPlacement, cleanup, isClean};
}

module.exports = {createState, create};
