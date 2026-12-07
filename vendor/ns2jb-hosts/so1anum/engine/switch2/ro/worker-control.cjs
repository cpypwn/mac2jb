const path = require('node:path');
const {packet, response} = require("../../shared/ipc.cjs");
const functions = require('../../shared/sdk-functions.json');
const {count} = require('./activity.cjs');
const check = (ok, message) => { if (!ok) throw Error(message); };

function vmGateFailure(guards, stateRows, rowResults, terminal) {
  const evidence = new Map(rowResults.map(item => [item.index, item]));
  const terminalEdges = [];
  for (const [index, row] of stateRows.entries()) {
    const observed = evidence.get(row);
    if (!observed) continue;
    check(observed.opcode === 3, 'Loader VM state evidence is not a branch row');
    const value = BigInt(observed.value), guard = guards[index];
    if (guard.normalized)
      check(value === 0n || value === 1n,
        'Loader VM normalized state returned a non-boolean value');
    const outcome = (guard.normalized ? value === 1n :
      BigInt.asUintN(32, value) !== 0n) ? 'nonzero' : 'zero';
    const target = guard[outcome];

    check(typeof target === 'string',
      'Loader VM state is missing its resolved branch target');
    if (target.startsWith('failure-') || target === 'success')
      terminalEdges.push({index, target});
  }
  const matching = terminalEdges.filter(edge => edge.target === terminal);

  check(matching.length === 1 && terminalEdges.length === 1,
    'Loader VM branch evidence does not identify one terminal edge');
  return terminal === 'success' ? 0 : matching[0].index + 1;
}

function validateVMGate(worker, completion) {
  check(!completion.exhausted,
    'Loader gate exhausted an explicit visit budget');
  const failure = vmGateFailure(worker.guards,
    worker.fastGate.vm.stateRows, completion.rowResults,
    completion.terminal);
  const failed = failure ? worker.guards[failure - 1] : null;
  const expectedTerminal = !failed ? 'success' :
    failed.cleanup === 'swap' || failed.cleanup === 'restored' ? 'failure-1' :
      failed.cleanup === 'wake' ? 'failure-2' : 'failure-0';
  check(completion.terminal === expectedTerminal,
    'Loader gate terminal differs from its branch evidence');
  return {failure, failed: failed?.name || null, terminal: completion.terminal,
    visits: completion.visits, rowResultCount: completion.rowResults.length,
    rowResultSha256: completion.rowResultSha256,
    reusableAudit: completion.reusableAudit};
}

function serialVMCompletion(completion) {
  return {terminal: completion.terminal, exhausted: completion.exhausted,
    visits: completion.visits, stateHex: completion.stateHex,
    rowResults: completion.rowResults, rowResultSha256: completion.rowResultSha256,
    reusableAudit: completion.reusableAudit};
}

async function dispatch(context, request, state) {
  const {s, live, save} = context;
  const directory = path.join(__dirname, '../app');
  const native = require(path.join(directory, 'native-worker.cjs'));
  const events = require(path.join(directory, 'events.cjs'));
  const workerCode = require(path.join(directory, 'worker.cjs'));
  const command = request.command.slice('root-native-'.length);
  if (command === 'worker-prepare') {
    const area = s.base + 0x2100000, gate = area, slot = area + 0x10;
    // Loader workers deliberately reuse the Stage-3 frame arena occupied by
    // the resident synchronous interpreter. A later resident program must
    // reinstall its core rather than trust the overwritten session cache.
    delete s.residentVM;
    await events.initialize(s, gate);
    return require('./fast-gate-worker.cjs').prepare(context, state, request,
      {native, events, workerCode, area, gate, slot});
  }
  if (command === 'worker-ipc-start') {
    check(!state.worker || state.worker.joined,
      'A native worker is already active');
    const area = s.base + 0x2100000;
    const packetAddress = area + 0x4000;
    const input = Buffer.from(request.hex, 'hex');

    await s.write(packetAddress, Buffer.alloc(0x1000));
    await s.write(packetAddress, packet(Number(request.id), input));
    state.worker = await native.start(s, area + 0x220000, 0x40000,
      area + 0x1010, [{function: live.sdk + functions.send.offset,
        args: [packetAddress, 0x1000, Number(request.handle), 0]}],
      'ro-background-ipc-' + Date.now(), {allowEarlyCompletion: true});
    Object.assign(state.worker, {kind: 'ipc-background', packet: packetAddress,
      handle: Number(request.handle), id: Number(request.id)});
    await save();

    return {kind: state.worker.kind, thread: state.worker.thread,
      handle: state.worker.handle, id: state.worker.id,
      completedBeforeReturn: state.worker.completedBeforeReturn === true};
  }
  const worker = state.worker;
  const gateInspected = worker?.kind === 'loader-fast-gate' &&
    worker.gateInspected === true;
  if (command === 'worker-release') {
    if (worker.kind === 'loader-fast-gate') {
      worker.releaseAttempted = true;
      worker.pmWorker.releaseAttempted = true;
      // Persist the conservative lifecycle boundary while both workers are
      // still gated. Saving after the signals left the first progress sample
      // behind host serialization during rare, immediate system fatals.
      await save();
    }
    await events.signal(s, worker.gate);
    worker.released = true;
    if (worker.kind === 'loader-fast-gate') {
      // Let the gate worker leave its start event and arm server readiness
      // before the independent PM sender issues the launch request.
      await new Promise(resolve => setTimeout(resolve, 5));
      await events.signal(s, worker.pmGate);
      worker.pmWorker.released = true;
      const initialMarker = await s.readOwned(worker.marker, 2);

      return {released: true,
        pmReleased: true,
        initialMarker: {
          value: initialMarker[0], terminal: initialMarker[1],
          hex: initialMarker.toString('hex'),
        },
      };
    }
    await save();
    return {released: true};
  }
  if (command === 'worker-state' || command === 'worker-join' || command === 'worker-gate-join') {
    if (worker.kind === 'ipc-background') {
      const resultAddress = worker.base + worker.resultOffsets.at(-1);
      const finished = (await s.readOwned(resultAddress, 8)).readBigUInt64LE() !==
        workerCode.SENTINEL;
      const result = {finished, kind: worker.kind, handle: worker.handle,
        id: worker.id};

      if (command === 'worker-join') {
        check(finished, 'Background IPC worker is still pending');
        const values = await native.joinFinished(s, worker);
        const raw = await s.readOwned(worker.packet, 0x100);
        const reply = response(raw);

        check(!reply.copies.length && !reply.moves.length,
          'Background IPC unexpectedly returned handles');
        result.transport = Number(values.at(-1));
        result.result = reply.result;
        result.canonicalResult = reply.canonicalResult;
        result.hex = reply.data.toString('hex');
        state.worker = {kind: worker.kind, thread: worker.thread, joined: true,
          completion: {transport: result.transport, result: result.result,
            canonicalResult: result.canonicalResult}};
        await save();
      } else if (command === 'worker-gate-join')
        throw Error('Background IPC worker has no independent gate');

      return result;
    }
    if (worker.kind === 'loader-fast-gate') {
      // These values are already in application-owned memory. Read them
      // directly so status polling does not itself enter the native-call
      // executor, the path that timed out in both retained launch failures.
      const marker = await s.readOwned(worker.marker, 2);
      const value = marker[0];
      const progressRequest = worker.fastGate.progress.requests.find(item => item.value === value);
      const progressPhase = [
        ['secondEntry', 'second-entry'],
        ['secondEntryVerified', 'second-entry-verified'],
        ['swapCode', 'swap-code'],
        ['swapDonor', 'swap-donor'],
        ['verifySwap', 'verify-swap'],
      ].find(([name]) => worker.fastGate.progress[name] === value)?.[1];
      const terminalHint = ['success', 'failure-0', 'failure-1', 'failure-2',
        '$exhausted'][marker[1]] || null;
      const gateFinished = gateInspected || terminalHint !== null;
      const progress = {value, phase: progressRequest ? 'request' :
        progressPhase ? progressPhase :
        value === worker.fastGate.progress.restore ? 'restore' :
        value === worker.fastGate.progress.complete ? 'complete' : 'prepared',
        request: progressRequest?.name || null};
      const joinGate = async () => {
        const completion = serialVMCompletion(await native.joinVMFinished(s, worker));
        return {completion, gateResult: validateVMGate(worker, completion)};
      };
      const inspectGate = async () => {
        const completion = serialVMCompletion(await native.inspectVM(s, worker, {
          operation: 'vmWorkerFinishedBeforeJoin',
        }));
        return {completion, gateResult: validateVMGate(worker, completion)};
      };

      const pmResult = await s.readOwned(
        worker.pmWorker.base + worker.pmWorker.resultOffsets.at(-1), 8);
      const pmFinished = pmResult.readBigUInt64LE() !== workerCode.SENTINEL;
      const result = {finished: gateFinished && pmFinished,
        vm: true, gateFinished, pmFinished, progress, terminalHint};
      if (command === 'worker-gate-join') {
        // Do not pthread_join while PM's LaunchProgram request is still
        // pending. A rare completed VM remained join-blocked until its final
        // Loader receipt was restored. The immutable VM result image is
        // sufficient to validate the gate now; final completion joins both
        // threads after PM returns.
        let completion, gateResult;

        if (worker.gateInspected) {
          check(worker.gateCompletion && worker.gateResult,
            'Inspected Loader gate has no saved completion');
          completion = worker.gateCompletion;
          gateResult = worker.gateResult;
        } else ({completion, gateResult} = await inspectGate());

        worker.gateInspected = true;
        worker.gateCompletion = {...completion, rowResults: undefined};
        worker.gateResult = gateResult;
        worker.results = worker.results.map(String);
        Object.assign(result, gateResult, {frameBytes: worker.bytes,
          frameSha256: worker.frameSha256});
        result.fastGate = await require('./fast-gate-worker.cjs').snapshot(context, worker);
        await save();
        return result;
      }
      if (command === 'worker-join') {
        const priorCompletion = worker.gateCompletion;
        const priorGateResult = worker.gateResult;
        const {completion, gateResult} = await joinGate();
        if (priorCompletion) {
          check(completion.terminal === priorCompletion.terminal &&
            completion.rowResultSha256 === priorCompletion.rowResultSha256 &&
            gateResult.failure === priorGateResult.failure,
          'Joined Loader gate differs from its pre-PM inspection');
        }
        worker.gateCompletion = {...completion, rowResults: undefined};
        worker.gateResult = gateResult;
        Object.assign(result, gateResult, {frameBytes: worker.bytes,
          frameSha256: worker.frameSha256});
        const pmResults = await native.joinFinished(s, worker.pmWorker);
        check(pmResults.length === 2 && pmResults[0] === 0n && pmResults[1] === 0n,
          'Fast Loader PM sender failed');
        const raw = await s.readOwned(worker.pmPacket, 256);
        const reply = response(raw);
        check(!reply.copies.length && !reply.moves.length,
          'Fast Loader PM launch unexpectedly returned handles');
        result.pm = {transport: 0,
          result: reply.result, canonicalResult: reply.canonicalResult,
          copies: reply.copies, moves: reply.moves,
          hex: reply.data.toString('hex'), raw: raw.toString('hex')};
        worker.pmWorker.results = worker.pmWorker.results.map(String);
        await require('./fast-gate-worker.cjs').completion(context, state, worker, result);
        worker.results = worker.results.map(String);
        await events.finalize(s, worker.gate);
        await events.finalize(s, worker.pmGate);
        state.worker = {kind: worker.kind, thread: worker.thread, joined: true,
          completion: {failure: result.failure, terminal: result.terminal,
            pmResult: result.pm.result, pmTransport: result.pm.transport}};
        await save();
      }
      return result;
    }
    throw Error('Unknown active native worker');
  }
  throw Error('Unknown native worker command');
}

module.exports = {dispatch};
