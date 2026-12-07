// Launch through the legitimate PM path while one bounded SmileBASIC worker
// performs the repeated Loader gate steps on-console.
const fs = require('node:fs/promises');
const path = require('node:path');
const {exportHandle} = require('./export-handle.cjs');
const {Gate} = require('./gate.cjs');
const {directory, check} = require('./layout.cjs');
const completedGate = status => status?.gateFinished === true && status.pmFinished === false &&
  status.terminalHint !== null;

async function main(memory = null, artifacts = null, options = {}) {
  const started = process.hrtime.bigint();
  const elapsed = () => Number(process.hrtime.bigint() - started) / 1e6;
  const {connect, encodeU64} = require('../tools/fs-memory.cjs');
  memory ||= await connect();
  artifacts ||= memory.artifacts;
  const read = suffix => fs.readFile(path.join(directory, memory.info.session + suffix)).then(JSON.parse);
  const layout = artifacts?.layout || await read('-layout.json');
  const root = artifacts?.loader || await read('-loader-root-copy.json');
  const bound = artifacts?.binding || await read('-bound-sessions.json');
  const types = artifacts?.types || await read('-filesystem-types.json');
  const event = artifacts?.event || await read('-gate-event.json');

  check([layout, root, bound, types, event].every(proof => proof.report === memory.reportFile) &&
    root.verified && types.codeAdapterValidation === 'fast-loader-gate' && event.verified,
  'Current native proofs are incomplete');
  const state = await memory.request({command: 'root-native-info'});
  // Let PM start the accepted replacement as part of this LaunchProgram call.
  // Starting suspended would require a later pm:dmnt StartProcess request,
  // which asks Loader for the program metadata a second time after the gate.
  const target = options.targetTitle || '0x0400000000000037';
  const flags = Number(options.flags || 0);
  const shell = state.services.find(service => service.name === 'pm:shell').handle;
  const row = bound.rows.find(item => item.domain === root.targetDomain);
  const donor = types.rows.find(item => item.name === 'donor');
  const server = await exportHandle(memory, row.receive, 'Fast Loader server readiness');
  const gate = new Gate(memory, row, bound.waiters, server.handle, event);
  const rootId = (root.targetEntry - layout.table) / 0x30 + 1;
  const proof = {session: memory.info.session, report: memory.reportFile, target, flags,
    row, donor, server, rootId, fastPath: true,
    swapped: false, restored: false, timings: {preparedMs: elapsed()}};
  const file = path.join(directory, memory.info.session + '-fast-launch-' + Date.now() + '.json');
  const save = () => fs.writeFile(file, JSON.stringify(proof, null, 2) + '\n', {mode: 0o600});

  await save();
  console.log(JSON.stringify({stage: 'fast-launch-prepared', file}));

  try {
    await gate.parkSession();
    proof.parkTiming = gate.parkTiming;
    proof.arming = gate.arming;
    proof.parked = true;
    proof.timings.sessionParkedMs = elapsed();
    const parked = await gate.inspect();

    proof.parkedParent = parked.parent;
    const plan = {layout: {table: layout.table, count: layout.count,
        heapRange: layout.heapRange, target: {domain: root.targetDomain}},
      row: {...row, parent: parked.parent, park: gate.park}, parent: parked.parent,
      waiters: bound.waiters,
      serverHandle: server.handle,
      event: {read: event.read, write: event.write},
      donor, rootId, targetTitle: target,
      pm: {handle: shell, title: target, flags, storage: 3}};

    proof.worker = await memory.request({command: 'root-native-worker-prepare',
      kind: 'loader-fast-gate', plan});
    proof.timings.workerPreparedMs = elapsed();
    // A failed release reply does not prove the worker stayed behind its gate.
    proof.workerReleaseAttempted = true;
    await save();
    proof.releaseObservation = await memory.request({command: 'root-native-worker-release'});
    proof.timings.workerReleasedMs = elapsed();
    proof.released = true;

    const until = Date.now() + 30000;
    let status, lastState;

    for (;;) {
      status = await memory.request({command: 'root-native-worker-state'});
      proof.lastWorkerState = status;
      const stateKey = JSON.stringify({finished: status.finished,
        gateFinished: status.gateFinished, pmFinished: status.pmFinished,
        terminalHint: status.terminalHint, progress: status.progress});
      if (status.finished || stateKey !== lastState) {
        lastState = stateKey;
        await save();
      }
      if (status.finished) break;
      if (completedGate(status)) {
        if (status.terminalHint === 'failure-2') {
          proof.wakeFailure = {at: new Date().toISOString(), status};
          await save();
          throw Error('Fast Loader gate stopped with uncertain event state; clean reboot required');
        }
        if (!proof.gateCompletion) {
          proof.gateCompletion = await memory.request({command: 'root-native-worker-gate-join'});
          check(proof.gateCompletion.failure === 0 &&
            proof.gateCompletion.terminal === 'success',
          'Fast Loader gate did not reach its success terminal');
          // The fused graph deliberately stops with the Loader session parked.
          // Consume the final queued receipt and return the client to its idle
          // state after PM's single LaunchProgram request has completed.
          proof.postGatePendingBefore = await gate.pending();
          proof.gateSettlement = await gate.settle(0x1000006);
          await gate.restore();
          proof.gateRestoration = gate.restoration;
          proof.restored = true;
          proof.parked = false;
          await save();
        }
      }

      check(Date.now() < until,
        'Fast Loader workers did not finish; last state: ' + JSON.stringify(status));
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    proof.timings.workerFinishedMs = elapsed();
    proof.completion = await memory.request({command: 'root-native-worker-join'});
    proof.timings.workerJoinedMs = elapsed();
    proof.pm = proof.completion.pm;
    proof.restored = proof.completion.fastGate?.gateRestored === true;
    if (proof.restored) gate.parked = false;
    check(proof.pm?.transport === 0, 'Fast Loader PM sender transport failed');
    proof.result = proof.pm.result;
    if (!proof.result) proof.pid = Buffer.from(proof.pm.hex, 'hex').readBigUInt64LE().toString();
    proof.swapped = proof.completion.failure === 0 && proof.completion.fastGate?.swapped === true;
    proof.imageAccepted = proof.swapped && proof.result === 0;
    await save();

    if (proof.swapped && proof.result !== 0) {
      const codeObject = proof.completion.fastGate.codeObject;

      await memory.writeU64(donor.entry + 0x20, codeObject, donor.object);
      if (proof.completion.fastGate.postPmFields.code === donor.object)
        await memory.writeU64(proof.completion.fastGate.codeEntryField,
          donor.object, codeObject);
      proof.failedLaunchRollback = true;
      proof.swapped = false;
      await save();
    }

    if (!proof.imageAccepted && !proof.result && proof.pid) {
      proof.unmodifiedProcessCleanup = await memory.request({command: 'root-native-ipc', handle: shell,
        id: 1, hex: encodeU64(BigInt(proof.pid)).toString('hex')});
      await save();
    }

    check(proof.imageAccepted, 'Fast Loader gate did not launch the replacement image');
  } catch (error) {
    proof.error = error.stack;
    await save();

    throw error;
  } finally {
    const active = proof.lastWorkerState && !proof.completion ? proof.lastWorkerState : null;
    const workerMayStillRun = proof.workerReleaseAttempted &&
      !proof.completion && active?.finished !== true;

    if (proof.wakeFailure) {
      proof.restorationUnverified = {reason: 'Loader wake event could not be cleared',
        state: proof.wakeFailure.status};
    } else if (gate.parked && workerMayStillRun) {
      if (completedGate(active)) {
        proof.restorationUnverified = {
          reason: 'completed gate still requires receipt settlement and restoration',
          state: active,
        };
      } else proof.restorationUnverified = {
        reason: active ? 'native workers remain active' :
          'worker release attempted without a completion status',
        state: active,
      };
    } else if (gate.parked && active?.gateFinished !== false) {
      const wait = await memory.u32(row.address + 0x30);

      if (wait === row.wait) { gate.parked = false; proof.restored = true; }
      else {
        check(wait === gate.park, 'Fast Loader gate left an unknown native wait handle');
        await gate.restore();
        proof.restored = true;
      }
    }

    if (!workerMayStillRun && !proof.wakeFailure) {
      for (const [name, handle] of [['server', server.handle]]) {
        try { await memory.request({command: 'root-native-close-handle', handle}); }
        catch (error) { proof[name + 'CloseError'] = error.stack; }
      }
    } else proof.handleCloseDeferred = true;
    proof.timings.completedMs = elapsed();
    await save();
  }

  console.log(JSON.stringify({stage: 'fast-launch-complete', file,
    states: proof.worker.states, frameBytes: proof.worker.frameBytes,
    packetBytes: proof.worker.packetBytes, result: proof.result, pid: proof.pid,
    imageAccepted: proof.imageAccepted, restored: proof.restored}));

  const result = {file, ...proof};

  if (artifacts) artifacts.launch = result;
  return result;
}

module.exports = {main};
if (require.main === module) main().catch(error => {console.error(error.stack); process.exitCode = 1;});
