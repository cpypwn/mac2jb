// Place the sole command-200 target at the first chunk of a fresh class-51
// span.  A pending 0x600-byte Path assigns the protected extent to class 51;
// a command-200 pin retains chunk 1 while the Path releases chunk 0; the real
// target then reuses chunk 0.  No malformed request is sent by this module.
const {u64} = require('./session.cjs');
const {pathPacket} = require('./paths.cjs');
const normalizedPath = require('./normalized-path.cjs');
const functions = require('../../shared/sdk-functions.json');
const {packet} = require('../../shared/ipc.cjs');
const workerCode = require('../app/thread-code.json').functions;
const {REPORT_REFERENCE_CREDIT} =
  require('./stage2-placement-accounting.cjs');

const PATH_BYTES = 0x5ff;
const PATH_ALLOCATION_BYTES = 0x600;
const PIN_ALLOCATION_BYTES = 0x3530;
const PARKING_OBJECTS = 7;
const PARKING_RELEASE_BYTES = PARKING_OBJECTS * 0x20;
// Commit's six overlapping scratch-buffer pairs reach an owned 0x8000 peak.
// At that point the Path and pin are live and the parking holes are released.
// The quiet reference report already includes its own 0x20 request.
const COMMIT_LOW_WATER_BYTES = 0x8000;
const LOW_WATER_CHARGE = COMMIT_LOW_WATER_BYTES + PATH_ALLOCATION_BYTES +
  PIN_ALLOCATION_BYTES - PARKING_RELEASE_BYTES - REPORT_REFERENCE_CREDIT;
const EXPECTED_PATH_RESULT = 0x2ee602;
const WORKER_TRANSPORT_RESULTS = Object.freeze({commit: 3, path: 5, pin: 5});
const DIRTY_REQUEST_BASE_OFFSET = 0x2d0000;
const DIRTY_REQUEST_ARENA_BYTES = 0x40000;
const DIRTY_REQUEST_BYTES = 0x100;

function dirtyExchangePlan({commitWrites, writeData, dirtyRequestBase,
  fileHandle, rpc, live}) {
  const input = Buffer.alloc(commitWrites.length * DIRTY_REQUEST_BYTES);

  commitWrites.forEach((write, index) => packet(1,
    Buffer.concat([u64(0), u64(write.offset), u64(write.size)]),
    {send: [{address: writeData, size: write.size, mode: 1}]})
    .copy(input, index * DIRTY_REQUEST_BYTES));
  const calls = [{fn: live.sdk + functions.memset.offset,
    args: [dirtyRequestBase, 0, commitWrites.length * 0x1000, 0]},
  ...commitWrites.map((_, index) => ({
    fn: live.sdk + workerCode.memcpy.offset,
    args: [dirtyRequestBase + index * 0x1000,
      rpc.inputAddress + index * DIRTY_REQUEST_BYTES,
      DIRTY_REQUEST_BYTES, 0],
  })),
  ...commitWrites.map((_, index) => ({
    fn: live.sdk + functions.send.offset,
    args: [dirtyRequestBase + index * 0x1000, 0x1000, fileHandle, 0],
  })),
  ...commitWrites.map((_, index) => ({
    fn: live.sdk + workerCode.memcpy.offset,
    args: [rpc.outputAddress + index * DIRTY_REQUEST_BYTES,
      dirtyRequestBase + index * 0x1000, DIRTY_REQUEST_BYTES, 0],
  }))];

  return {input, calls,
    outputBytes: commitWrites.length * DIRTY_REQUEST_BYTES};
}

function setupExchangePlan({setup, commitRequest, eventPointers,
  rpc, live, eventCode}) {
  return {input: setup, calls: [
    {fn: live.sdk + workerCode.memcpy.offset,
      args: [commitRequest, rpc.inputAddress, setup.length, 0]},
    ...eventPointers.map(pointer => ({
      fn: live.sdk + eventCode.initialize.offset,
      args: [pointer, 0, 0, 0],
    })),
    ...eventPointers.map((pointer, index) => ({
      fn: live.sdk + workerCode.memcpy.offset,
      args: [rpc.outputAddress + index * 8, pointer, 8, 0],
    }))],
    outputBytes: eventPointers.length * 8};
}

function create(context) {
  const {
    s, live, domain, normal, native, events, timing, code,
    b, saved, filename, writeData, commitWrites,
    commitClient, pathClient, placement, report, save, check,
  } = context;
  const gate = b + 0x2bf000;
  const commitStarted = b + 0x2bf100;
  const pathStarted = b + 0x2bf200;
  const pinStarted = b + 0x2bf300;
  const commitRequest = b + 0x2c0000;
  const pathRequest = b + 0x2c1000;
  const pinRequest = b + 0x2c2000;
  const pathAddress = b + 0x2c3000;
  const dirtyRequestBase = b + DIRTY_REQUEST_BASE_OFFSET;
  const frames = Array.from({length: 3},
    (_, index) => b + 0x2f00000 + index * 0x40000);
  const slots = Array.from({length: 3},
    (_, index) => b + 0x2bee00 + index * 0x20);
  const frameBytes = 0x40000;
  const pathDelayNs = 3000000;
  const pinDelayNs = 1000000;
  const path = normalizedPath(`/${'N'.repeat(0x41)}`, PATH_BYTES);
  const initializedEvents = [];
  let prepared = false;

  check(path.length === PATH_BYTES && path[0] === '/' &&
    path.slice(1).split('/')[0].length === 0x41,
  'One-Path placement path has an invalid early-rejection shape');

  const call = (offset, args) => ({function: live.sdk + offset, args});
  const wait = address => call(events.code.wait.offset,
    [address, 0, 0, 0]);
  const signal = address => call(events.code.signal.offset,
    [address, 0, 0, 0]);
  const sleep = nanoseconds => call(code.sleep.offset,
    [nanoseconds, 0, 0, 0]);
  const tick = () => call(timing.code.tick.offset, [0, 0, 0, 0]);
  const send = (address, handle) => call(functions.send.offset,
    [address, 4096, handle, 0]);

  async function dirtyCommitBlocks() {
    const file = await normal(saved, 8, filename,
      Buffer.from([3, 0, 0, 0]));

    check(!file.result && file.moves.length === 1,
      'One-Path Commit file did not open');
    const fileHandle = file.moves[0];

    try {
      const requestBytes = commitWrites.length * 0x1000;

      check(requestBytes <= DIRTY_REQUEST_ARENA_BYTES,
        'One-Path dirty writes exceed their request arena');
      const plan = dirtyExchangePlan({commitWrites, writeData,
        dirtyRequestBase, fileHandle, rpc: s.rpc, live});

      if (s.rpc.exchange) {
        const exchanged = await s.rpc.exchange(
          plan.calls, plan.input, plan.outputBytes);
        const sendBase = 1 + commitWrites.length;

        check(commitWrites.every((_, index) =>
          exchanged.replies[sendBase + index].result === 0),
        'One-Path dirty-write transport failed');
        const writeReplies = commitWrites.map((_, index) =>
          exchanged.output.subarray(index * DIRTY_REQUEST_BYTES,
            (index + 1) * DIRTY_REQUEST_BYTES));

        check(writeReplies.every(bytes => !domain.wire.response(bytes).result),
          'One-Path dirty write failed');
        await s.record({operation: 'Dirty one-Path Commit blocks',
          requests: commitWrites.length, fused: true});
        return;
      }
      const image = Buffer.alloc(requestBytes);
      commitWrites.forEach((_, index) => plan.input.copy(image,
        index * 0x1000, index * DIRTY_REQUEST_BYTES,
        (index + 1) * DIRTY_REQUEST_BYTES));
      await s.write(dirtyRequestBase, image);
      const transports = await s.rpc.batch(commitWrites.map((_, index) => ({
        fn: live.sdk + functions.send.offset,
        args: [dirtyRequestBase + index * 0x1000, 0x1000, fileHandle, 0],
      })));

      check(transports.every(item => item.result === 0),
        'One-Path dirty-write transport failed');
      const replies = await s.readOwnedMany(commitWrites.map((_, index) => ({
        address: dirtyRequestBase + index * 0x1000, bytes: 256,
      })));

      check(replies.every(bytes => !domain.wire.response(bytes).result),
        'One-Path dirty write failed');
      await s.record({operation: 'Dirty one-Path Commit blocks',
        requests: commitWrites.length});
    } finally {
      await s.close(fileHandle);
    }
  }

  async function prepare() {
    check(!prepared, 'One-Path placement was prepared twice');
    await dirtyCommitBlocks();
    const pathImage = Buffer.from(path + '\0');

    check(pathImage.length === PATH_ALLOCATION_BYTES,
      'One-Path request does not allocate exactly one class-51 chunk');
    const setup = Buffer.alloc(pathAddress - commitRequest + pathImage.length);

    packet(10).copy(setup);
    pathPacket(7, Buffer.alloc(0), pathAddress, pathImage.length)
      .copy(setup, pathRequest - commitRequest);
    pathImage.copy(setup, pathAddress - commitRequest);
    const eventPointers = [gate, commitStarted, pathStarted, pinStarted];

    if (s.rpc.exchange) {
      initializedEvents.push(...eventPointers);
      const plan = setupExchangePlan({setup, commitRequest, eventPointers,
        rpc: s.rpc, live, eventCode: events.code});
      const exchanged = await s.rpc.exchange(
        plan.calls, plan.input, plan.outputBytes);
      for (let index = 0; index < eventPointers.length; index++) {
        const bytes = exchanged.output.subarray(index * 8, (index + 1) * 8);

        check(bytes[0] === 0 && bytes[1] === 1 &&
          bytes.readUInt32LE(4) === 0,
        'Manual-reset event did not initialize unsignaled');
      }
    } else {
      await s.write(commitRequest, setup);
      initializedEvents.push(...eventPointers);
      await events.initializeMany(s, eventPointers);
    }
    prepared = true;
    report.onePathPlacement = {
      strategy: 'path-pin-release-target',
      pathBytes: path.length,
      requestedBytes: pathImage.length,
      expectedPathResult: EXPECTED_PATH_RESULT,
      pathDelayNs,
      pinDelayNs,
      prepared: true,
    };
    await save();
  }

  async function open(targetOwner) {
    check(prepared && initializedEvents.length === 4,
      'One-Path placement was not prepared');
    await s.write(pinRequest, domain.wire.domain(targetOwner.root, 200));
    const workers = [];
    let pinReply = null;
    let pin = null;
    let target = null;
    let complete = false;
    let error = null;

    try {
      const prepared = await native.prepareLinearAll(s, [
        {base: frames[0], limit: frameBytes, slot: slots[0],
          calls: [wait(gate), signal(commitStarted), tick(),
            send(commitRequest, commitClient), tick()],
          label: 'one-path-commit'},
        {base: frames[1], limit: frameBytes, slot: slots[1],
          calls: [wait(gate), wait(commitStarted), sleep(pathDelayNs),
            signal(pathStarted), tick(), send(pathRequest, pathClient), tick()],
          label: 'one-path-path'},
      ]);

      workers.push(await native.launch(s, prepared[0]));
      workers.push(await native.launch(s, prepared[1]));
      await placement.releaseTargetParking();
      workers.push(await native.start(s, frames[2], frameBytes, slots[2],
        [wait(pinStarted), wait(pathStarted), sleep(pinDelayNs), tick(),
          call(code.tryWait.offset, [workers[1].thread, 0, 0, 0]),
          send(pinRequest, targetOwner.handle),
          call(code.tryWait.offset, [workers[1].thread, 0, 0, 0]), tick()],
        'one-path-pin'));
      await events.signal(s, pinStarted);
      await events.signal(s, gate);

      const pinResults = await native.join(s, workers[2], 30000);
      pinReply = domain.wire.response(
        await s.readOwned(pinRequest, 256), {domain: true});
      const pathPendingBeforePin = pinResults[4] === 0n;
      const pathPendingAfterPin = pinResults[6] === 0n;

      check(pinResults[WORKER_TRANSPORT_RESULTS.pin] === 0n &&
        !pinReply.result && pinReply.objects.length === 1 &&
        pinReply.objects[0] && pathPendingBeforePin && pathPendingAfterPin,
      'One-Path pin did not open while the Path remained pending');
      pin = {kind: 'domain', owner: targetOwner,
        object: pinReply.objects[0], index: 1,
        command: 200, role: 'pin'};

      const commitResults = await native.join(s, workers[0], 30000);
      const pathResults = await native.join(s, workers[1], 30000);
      const [commitReplyBytes, pathReplyBytes] = await s.readOwnedMany([
        {address: commitRequest, bytes: 256},
        {address: pathRequest, bytes: 256},
      ]);
      const commitReply = domain.wire.response(commitReplyBytes);
      const pathReply = domain.wire.response(pathReplyBytes);

      check(commitResults[WORKER_TRANSPORT_RESULTS.commit] === 0n &&
        pathResults[WORKER_TRANSPORT_RESULTS.path] === 0n &&
        !commitReply.result &&
        pathReply.canonicalResult === EXPECTED_PATH_RESULT,
      'One-Path requests did not retire through the qualified result');

      const targetReply = await domain.send(s,
        'Open one-Path command-200 target',
        targetOwner.handle, domain.wire.domain(targetOwner.root, 200),
        {domain: true});

      check(!targetReply.result && targetReply.objects.length === 1 &&
        targetReply.objects[0],
      'One-Path target did not return one domain object');
      target = {kind: 'domain', owner: targetOwner,
        object: targetReply.objects[0], index: 0,
        command: 200, role: 'target'};
      Object.assign(report.onePathPlacement, {
        commitResult: commitReply.canonicalResult,
        pathResult: pathReply.canonicalResult,
        pinResult: pinReply.canonicalResult,
        pinObject: pin.object,
        targetObject: target.object,
        pathPendingBeforePin,
        pathPendingAfterPin,
        workers: {
          commit: commitResults.map(String),
          path: pathResults.map(String),
          pin: pinResults.map(String),
        },
        completed: true,
      });
      await save();
      complete = true;
      return {target, pin};
    } catch (caught) {
      error = caught;
      report.onePathPlacement.failure = caught.stack;
      throw caught;
    } finally {
      if (!complete)
        for (const event of [gate, commitStarted, pathStarted, pinStarted])
          try {await events.signal(s, event);} catch {}
      for (const worker of workers)
        if (!worker.joined) try {await native.join(s, worker, 30000);}
        catch (joinError) {error ||= joinError;}
      if (!complete) {
        const objects = new Set([
          ...(pinReply?.objects || []),
          ...(pin ? [pin.object] : []),
          ...(target ? [target.object] : []),
        ]);
        const closeErrors = [];

        for (const object of objects) try {
          await domain.closeObject(s, targetOwner, object);
        } catch (closeError) {closeErrors.push(closeError);}
        report.onePathPlacement.failureCleanup = {
          objects: [...objects], closeErrors: closeErrors.map(item => item.stack),
        };
        try {await save();} catch {}
        if (closeErrors.length)
          throw new AggregateError([error, ...closeErrors].filter(Boolean),
            'One-Path placement failed and could not retire its objects');
      }
    }
  }
  async function cleanup() {
    const failures = [];

    while (initializedEvents.length) {
      const event = initializedEvents.pop();
      try {await events.finalize(s, event);}
      catch (error) {failures.push(error);}
    }
    if (report.onePathPlacement)
      report.onePathPlacement.eventsFinalized = true;
    if (failures.length)
      throw new AggregateError(failures,
        'One-Path placement events did not all finalize');
  }

  return {prepare, open, cleanup};
}

module.exports = {create, PATH_BYTES, PATH_ALLOCATION_BYTES,
  PIN_ALLOCATION_BYTES, PARKING_OBJECTS, PARKING_RELEASE_BYTES,
  COMMIT_LOW_WATER_BYTES, LOW_WATER_CHARGE,
  EXPECTED_PATH_RESULT, WORKER_TRANSPORT_RESULTS,
  dirtyExchangePlan, setupExchangePlan};
