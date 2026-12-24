const {runPath} = require('../../shared/paths.cjs');
// Start clean kaiHEN through the mapped native bootstrap.
const fs = require('node:fs');
const frontend = require('./nro.cjs');
const thread = require('./sdk-thread.cjs');
const {check, live} = require('../app/session.cjs');
const {connect} = require('../tools/fs-memory.cjs');
const {exportHandle} = require('./export-handle.cjs');
const {code: sdkThread} = require('../app/worker.cjs');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitForAcquisitionCleanup(reportFile, timeoutMs = 5 * 60 * 1000) {
  const deadline = Date.now() + timeoutMs;
  let modified = -1;
  for (;;) {
    const next = fs.statSync(reportFile).mtimeMs;
    if (next !== modified) {
      modified = next;
      const report = JSON.parse(fs.readFileSync(reportFile));
      if (report.cleanedUp && !report.cleanupError) return report;
      if (report.finished || report.cleanupError)
        throw Error(`FS handoff cleanup failed; inspect ${reportFile}`);
    }
    check(Date.now() < deadline, `FS handoff cleanup timed out; inspect ${reportFile}`);
    await sleep(50);
  }
}

function handoffRecorded(reportFile, handles) {
  try {
    const recorded = JSON.parse(fs.readFileSync(reportFile)).handoff?.handles;
    return Array.isArray(recorded) && recorded.length === handles.length &&
      recorded.every((handle, index) => handle === handles[index]);
  } catch {return false;}
}

function makeBootstrapImage(text) {
  check(text.length <= 0xff80, 'Native bootstrap exceeds text segment');
  const image = Buffer.alloc(0x12000);
  image.write('NRO0', 0x10);
  image.writeUInt32LE(image.length, 0x18);
  image.writeUInt32LE(0x10000, 0x24);
  image.writeUInt32LE(0x10000, 0x28);
  image.writeUInt32LE(0x1000, 0x2c);
  image.writeUInt32LE(0x11000, 0x30);
  image.writeUInt32LE(0x1000, 0x34);
  image.writeUInt32LE(0x1000, 0x38);
  text.copy(image, 0x80);
  return image;
}

async function main(bootstrapPath, sdcardFiles = [], deletedFiles = []) {
  const text = fs.readFileSync(bootstrapPath);
  const memory = await connect();
  const read = suffix => JSON.parse(fs.readFileSync(runPath('switch2', 'ro', live.session + suffix)));
  const bound = read('-bound-sessions.json');
  const root = read('-loader-root-copy.json');
  const layout = read('-layout.json');
  const event = read('-gate-event.json');
  const row = bound.rows.find(item => item.domain === root.targetDomain);
  const state = await memory.request({command: 'root-native-info'});
  check(state.worker?.joined && state.donor?.ready && row, 'Current setup is not idle');
  const shell = state.services.find(item => item.name === 'pm:shell');
  const monitor = state.services.find(item => item.name === 'pm:dmnt');
  check(shell && monitor, 'Required PM sessions are missing');
  check(state.notifiers.length === 1, 'Owned FS notifier is missing');
  const notifierProof = read('-notifier-proof.json');
  check(notifierProof.identityVerified && notifierProof.session === live.session &&
    notifierProof.report === memory.reportFile &&
    Number.isSafeInteger(notifierProof.E) && Number.isSafeInteger(notifierProof.B),
    'FS native allocator proof is not from this boot');
  check(await memory.pointer(notifierProof.E + 8) === notifierProof.B &&
    await memory.u32(notifierProof.E + 16) === 1,
    'Owned FS notifier changed after its identity proof');
  console.log('FS notifier qualified; exporting Loader handle');
  const exported = await exportHandle(memory, row.receive, 'Native launch Loader readiness');
  console.log('Exporting FS process handle');
  const fsProcess = await exportHandle(memory, 0xffff8001, 'Native RO reader FS process');
  const current = JSON.parse(fs.readFileSync(runPath('switch2', 'current-acquisition.json')));
  const report = JSON.parse(fs.readFileSync(current.report));
  const channel = report.retainedMemory;
  const args = Buffer.alloc(432);
  args.writeUInt32LE(report.retained.candidateHandle, 0);
  args.writeBigInt64LE(BigInt(channel.dataOffset), 8);
  args.writeBigInt64LE(BigInt(channel.dataEntryOffset + 0x20), 16);
  const gate = [row.address, Number(Buffer.from(row.raw, 'hex').readBigUInt64LE()),
    row.domain, row.metadata, row.request, ...bound.waiters];
  gate.forEach((value, index) => args.writeBigUInt64LE(BigInt(value), 24 + index * 8));
  state.apiWorkers.forEach((worker, index) => args.writeUInt32LE(worker.handle, 120 + index * 4));
  [row.receive, row.wait, event.sourceHandle, exported.handle, event.read, event.write]
    .forEach((value, index) => args.writeUInt32LE(value, 148 + index * 4));
  const donor = read('-filesystem-types.json').rows.find(item => item.name === 'donor');
  const mount = [layout.table, root.targetDomain, (root.targetEntry - layout.table) / 0x30 + 1,
    donor.entry, donor.object, donor.metadata, donor.vptr, 0x040000000000003an];
  mount.forEach((value, index) => args.writeBigUInt64LE(BigInt(value), 176 + index * 8));
  args.writeUInt32LE(shell.handle, 240);
  args.writeBigUInt64LE(0x040000000000003an, 248);
  args.writeUInt32LE(0x14, 256);
  args.writeUInt8(3, 260);
  args.writeUInt32LE(monitor.handle, 244);
  for (const [index, name] of ['create', 'tryWait', 'join'].entries())
    args.writeBigUInt64LE(BigInt(live.sdk + sdkThread[name].offset), 264 + index * 8);
  args.writeUInt32LE(shell.sm, 288);
  const acquisition = JSON.parse(fs.readFileSync(memory.reportFile));
  const fsRoot = acquisition.ownedRoot.clones[0];
  const packagePath = '@Sdcard:/kaihen/bin/hen/exefs.nsp';
  args.writeUInt32LE(fsRoot, 296);
  args.write(packagePath, 300, 'utf8');
  args.writeUInt32LE(fsProcess.handle, 396);
  args.writeUInt32LE(state.notifiers[0], 400);
  args.writeUInt32LE(root.copy.handle, 404);
  const handoffHandles = [
    report.retained.candidateHandle,
    ...state.apiWorkers.map(worker => worker.handle),
    exported.handle, event.read, event.write,
    shell.handle, monitor.handle, shell.sm, fsRoot, fsProcess.handle,
    state.notifiers[0], root.copy.handle,
  ];
  check(new Set(handoffHandles).size === handoffHandles.length,
    'HEN handoff handle set contains aliases');
  // Every SD-card file of the release, each to its own path on the card.
  // HEN's bootstrap reads /kaihen/bin/hen/main here; the rest, including
  // the menu and the shared libraries, are in place before any launch.
  // Files of an older release that this one replaced go first.
  const removedFiles = [];
  for (const target of deletedFiles) {
    const removed = await memory.request({command: 'root-native-file-delete',
      root: fsRoot, target});
    if (removed.removed) console.log(`Deleted ${target}`);
    removedFiles.push(removed);
  }
  const stagedFiles = [];
  console.log('Checking SD-card files');
  const matchingFiles = await memory.request({command: 'root-native-files-match',
    root: fsRoot, files: sdcardFiles});
  for (const [index, file] of sdcardFiles.entries()) {
    if (matchingFiles[index]) {
      console.log(`Unchanged ${file.target}`);
      stagedFiles.push({path: `@Sdcard:${file.target}`, unchanged: true});
      continue;
    }
    console.log(`Staging ${file.target}`);
    stagedFiles.push(await memory.request({command: 'root-native-file-stage',
      root: fsRoot, target: file.target, source: file.source}));
  }
  console.log('Starting native bootstrap');
  const image = makeBootstrapImage(text);
  const launched = await frontend.main({
    label: 'hen-startup',
    filename: 'hen-startup.json',
    image,
    async execute(session, entry, record, save) {
      args.writeUInt32LE(record.handle, 292);
      record.removedFiles = removedFiles;
      record.stagedFiles = stagedFiles;
      record.package = '@Sdcard:/kaihen/bin/hen/exefs.nsp';
      record.handoff = {started: new Date().toISOString(), handles: handoffHandles};
      await save();
      let handoffTransferred = false;
      let result, executionError, closeError;
      try {
        try {
          const retired = await memory.request({command: 'retire-handoff',
            handles: handoffHandles});
          check(retired.retired && retired.handles?.length === handoffHandles.length &&
            retired.handles.every((handle, index) => handle === handoffHandles[index]),
            'FS handoff retirement did not adopt the requested handles');
          handoffTransferred = true;
        } catch (error) {
          handoffTransferred = handoffRecorded(memory.reportFile, handoffHandles);
          if (!handoffTransferred) throw error;
          record.handoff.retirementResponseError = error.stack;
        }
        record.handoff.ownershipTransferred = new Date().toISOString();
        const cleaned = await waitForAcquisitionCleanup(memory.reportFile);
        record.handoff.cleanedUp = cleaned.cleanedUp === true;
        record.handoff.cleanupFinished = cleaned.finished;
        await save();
        result = await thread.execute(session, entry, record, save, {
          waitMs: 60000,
          async prepare(session, address) {
            record.argumentsAddress = address;
            await save();
            await session.write(address, args);
          },
          async verify(session, address, record) {
            const out = await session.readOwned(address + 408, 24);
            record.operation = out.readUInt32LE(0);
            record.result = out.readUInt32LE(4);
            record.pid = out.readBigUInt64LE(8).toString();
            record.gateRestoreResult = out.readUInt32LE(16);
            record.channelRestoreResult = out.readUInt32LE(20);
            // Bootstrap can transfer a receipt-pending Loader restore to
            // kaiHEN after publishing the original wait and signalling
            // the park event. HEN then owns the eventual acknowledgement.
            record.gateRestorePending = record.operation === 10 &&
              record.gateRestoreResult === 0xea01;
            await save();
            check(!record.result &&
              (!record.gateRestoreResult || record.gateRestorePending) &&
              !record.channelRestoreResult && record.operation === 10,
              `Startup operation ${record.operation} failed: 0x${record.result.toString(16)}`);
          },
        });
      } catch (error) {
        executionError = error;
        record.handoff.error = error.stack;
        await save();
      }
      // Once no bootstrap thread can still touch the borrowed inputs, close
      // the originals retained across acquisition cleanup. HEN has already
      // adopted the copies it needs through the stock bootstrap protocol.
      if (handoffTransferred && (!record.thread || record.joined)) {
        try {
          await session.closeMany(handoffHandles);
          record.handoff.inputsClosed = new Date().toISOString();
          await save();
        } catch (error) {
          closeError = error;
          record.handoff.closeError = error.stack;
          await save();
        }
      } else if (handoffTransferred) {
        record.handoff.closeDeferred = 'native bootstrap thread did not join';
        await save();
      }
      if (executionError) throw executionError;
      if (closeError) throw closeError;
      return result;
    },
  });
  const record = JSON.parse(fs.readFileSync(launched.file));
  return {pid: record.pid, file: launched.file};
}
module.exports = {main};
