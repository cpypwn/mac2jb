// Verify the running accepted RO image, then retire the original and probe it.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {connect, encodeU64} = require("../tools/fs-memory.cjs");
const {directory, check, ptr, validateSnapshot} = require("./layout.cjs");
const {main: probe} = require("./probe.cjs");
const {writeFileAtomic} = require('../../shared/atomic-write.cjs');
const executionFile = path.join(directory, 'current-execution.json');
const read = file => fs.readFile(file, 'utf8').then(JSON.parse);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
async function save(file, value) {
  await writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n');
}
const local = (session, suffix) => path.join(directory, session + suffix);

async function activate(launchInput, memory = null) {
  memory ||= await connect();
  const launch = typeof launchInput === 'string' ?
    await read(launchInput) : launchInput;
  const launchFile = typeof launchInput === 'string' ?
    launchInput : launch?.file;
  check(launch.report === memory.reportFile && launch.session === memory.info.session &&
    launch.imageAccepted && launch.restored && launch.flags === 0 && /^\d+$/.test(launch.pid),
  'The current boot has no accepted, running RO image');
  const state = await memory.request({command: 'root-native-info'});
  check(state.worker?.joined, 'The launch worker has not joined');
  const sm = memory.artifacts?.sm ||
    await read(local(memory.info.session, '-sm-proof.json'));
  check(sm.report === memory.reportFile && !sm.program.result, 'The original RO identity is stale');
  const originalPid = Buffer.from(sm.program.hex, 'hex').readBigUInt64LE().toString();
  check(BigInt(originalPid) > 1n && BigInt(launch.pid) > 1n && originalPid !== launch.pid,
    'The original and replacement RO PIDs must be distinct');
  const shell = state.services.find(s => s.name === 'pm:shell')?.handle;
  const monitor = state.services.find(s => s.name === 'pm:dmnt')?.handle;
  check(shell && monitor, 'The owned PM sessions are missing');
  const proof = {session: memory.info.session, report: memory.reportFile, launch: launchFile,
    pid: launch.pid, originalPid, started: new Date().toISOString()};
  const file = local(memory.info.session, '-activation.json');
  const ipc = (handle, id, pid) => memory.request({command: 'root-native-ipc', handle, id,
    hex: encodeU64(BigInt(pid)).toString('hex')});
  await save(file, proof);
  for (const [name, pid] of [['identity', proof.pid], ['original', originalPid]]) {
    proof[name] = await ipc(monitor, 7, pid); await save(file, proof);
    check(!proof[name].result && Buffer.from(proof[name].hex, 'hex').readBigUInt64LE() === 0x0400000000000037n,
      'PM did not identify ' + name + ' as native RO');
  }
  proof.pending = 'terminate identified original'; await save(file, proof);
  proof.termination = await ipc(shell, 1, originalPid); await save(file, proof);
  check(!proof.termination.result, 'The original RO process did not release its services');
  delete proof.pending;
  proof.finished = new Date().toISOString(); await save(file, proof);
  const serviceManager = state.services.find(s => s.name === 'pm:shell')?.sm;
  check(serviceManager && state.services.find(s => s.name === 'pm:dmnt')?.sm ===
    serviceManager, 'The PM services do not share the qualified SM client');
  return {file, pid: proof.pid, originalPid, serviceManager, workerJoined: true};
}

async function handoff(memory = null, activation = null) {
  memory ||= await connect();
  const session = memory.info.session;
  const layout = memory.artifacts?.layout ||
    await read(local(session, '-layout.json'));
  check(layout.report === memory.reportFile && layout.session === session,
    'Layout belongs to another boot');
  const bound = memory.artifacts?.binding ||
    await read(local(session, '-bound-sessions.json'));
  check(bound.report === memory.reportFile, 'Session binding belongs to another boot');
  const row = bound.rows.find(r => r.domain === layout.target.domain);
  check(row, 'The Loader session is missing');
  const parts = await memory.readMany([
    {address: layout.manager, length: 0x20},
    {address: layout.target.entry, length: 0x30},
    {address: layout.target.domain, length: 0x20},
    {address: layout.target.object, length: 0x40},
    {address: row.address, length: 0x88},
  ]);
  validateSnapshot(layout, parts.slice(0, 4));
  const b = parts[4];
  check(ptr(b) === ptr(Buffer.from(row.raw, 'hex')) && ptr(b, 0x70) === row.domain &&
    ptr(b, 0x78) === row.metadata && ptr(b, 0x60) === row.request &&
    b.readUInt32LE(0x30) === row.receive && b.readUInt32LE(0x48) === row.receive &&
    b.readUInt32LE(0x40) === 1 && bound.waiters.includes(ptr(b, 0x28)),
  'Loader has not returned to its original idle receive session');
  check(activation?.workerJoined === true,
    'The launch worker has no joined-state handoff');
  const result = {session, report: memory.reportFile, at: new Date().toISOString(),
    fsReady: memory.info.ready, corruptionCount: memory.info.corruptionCount,
    loader: {address: row.address, wait: row.receive, receive: row.receive, state: 1}, workerJoined: true};
  const file = local(session, '-handoff.json'); await save(file, result);
  return {file, ...result};
}

module.exports = {directory, executionFile, read, save, hash, local, activate, handoff, probe};
