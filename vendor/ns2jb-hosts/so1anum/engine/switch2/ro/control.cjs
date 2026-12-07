// Ordinary client IPC, serialized with the existing retained memory runner.
const path = require('node:path');
const {check} = require("../memory/session.cjs");
const {count} = require('./activity.cjs');

async function eventInstruction(s, live, state, command) {
  const bytes = command === 'event-signal' ? '210200d4c0035fd6' : '410200d4c0035fd6';
  state.eventCode ||= {};
  if (!state.eventCode[command]) {
    const offset = 0x1582fc, code = await s.read(live.sdk + offset, 0x120);
    const found = code.indexOf(Buffer.from(bytes, 'hex'));
    check(found >= 0 && found % 4 === 0 && found === code.lastIndexOf(Buffer.from(bytes, 'hex')),
      'The native event syscall wrapper is not unique');
    state.eventCode[command] = {offset: offset + found, bytes};
  }
  await s.verifyCode(state.eventCode[command], command);
  return state.eventCode[command];
}

async function dispatch(context, request) {
  const {s, live, report, save} = context;
  const domain = require(path.join(__dirname, '../app/domain.cjs'));
  const state = report.nativeRo ||= {session: live.session, notifiers: [],
    events: [], activity: {}};
  const command = request.command.slice('root-native-'.length);
  if (command === 'info') return state;
  check(await s.ready(), 'Current native bridge is not ready');
  if (command === 'event-clear') {
    const handle = Number(request.handle);
    const code = await eventInstruction(s, live, state, command);
    const result = await s.rpc.call3(live.sdk + code.offset, handle, 0, 0);
    const entry = {at: new Date().toISOString(), operation: command, handle, result};
    count(state, command); await save();
    return entry;
  }
  if (command === 'event-pulse') {
    const signal = await eventInstruction(s, live, state, 'event-signal');
    const clear = await eventInstruction(s, live, state, 'event-clear');
    const handle = {write: Number(request.write), read: Number(request.read)};
    const replies = await s.rpc.batch([
      {fn: live.sdk + signal.offset, args: [handle.write, 0, 0, 0]},
      {fn: live.sdk + clear.offset, args: [handle.read, 0, 0, 0]},
    ]);
    const entry = {at: new Date().toISOString(), operation: command, handle,
      signalResult: replies[0].result, clearResult: replies[1].result};
    count(state, command); await save();
    return entry;
  }
  if (command === 'process-request')
    return require('./direct-ipc.cjs').processRequest(context, state, request);
  if (command === 'notifier-request')
    return require('./direct-ipc.cjs').notifier(context, state, request);
  if (command === 'ro-probe-direct')
    return require('./direct-ipc.cjs').roProbe(context, state, request);
  if (command === 'fs-bootstrap')
    return require('./fs-setup-worker.cjs').execute(context, state, request);
  if (command === 'bootstrap-pre')
    return require('./bootstrap-worker.cjs').execute(context, state, request);
  if (command === 'file-stage' || command === 'file-delete' ||
      command.startsWith('package-'))
    return require('./package.cjs').dispatch(context, request, state, domain);
  if (command.startsWith('donor-'))
    return require('./donor-files.cjs').dispatch(context, request, state, domain);
  if (command.startsWith('code-') || command.startsWith('file-'))
    return require('./code-files.cjs').dispatch(context, request, state, domain);
  if (command === 'ncm-list-system')
    return require("./ncm.cjs").listSystem(context, request, state);
  if (command.startsWith('worker-'))
    return require("./worker-control.cjs").dispatch(context, request, state);
  if (command.startsWith('process-test-'))
    return require("./process-test.cjs").dispatch(context, request, state);
  if (command === 'notifier-event') {
    const reply = await s.ipc('RO pivot: raw GetEventHandle', state.notifiers[0], 0);
    check(!reply.result && reply.copies.length === 1 && !reply.moves.length, 'Expected one copied handle');
    const entry = {at: new Date().toISOString(), handle: reply.copies[0]};
    state.events.push(entry);
    await save();
    return entry;
  }
  if (command === 'ipc') {
    const handle = Number(request.handle), id = Number(request.id);
    const reply = await s.ipc('RO pivot: client command ' + id, handle, id, Buffer.from(request.hex, 'hex'));
    const entry = {at: new Date().toISOString(), operation: command, handle, id,
      result: reply.result, canonicalResult: reply.canonicalResult, copies: reply.copies,
      moves: reply.moves, hex: reply.data.toString('hex')};
    count(state, command);
    await save();
    return entry;
  }
  if (command === 'sm-service') {
    const handle = Number(request.handle), name = request.name;
    const bytes = Buffer.alloc(256);
    bytes.writeUInt32LE(0x11); bytes.writeUInt32LE(2, 4); bytes.write(name, 8);
    await s.write(s.base, bytes);
    const transport = await s.call('send', s.base, 4096, handle);
    const entry = {at: new Date().toISOString(), operation: command, handle, name, transport};
    state.pendingCall = entry;
    await save();
    if (transport) {
      delete state.pendingCall;
      count(state, command);
      await save();
      return entry;
    }
    const raw = await s.readOwned(s.base, 256);
    entry.raw = raw.subarray(0, 64).toString('hex');
    await save();
    const first = raw.readUInt32LE(), second = raw.readUInt32LE(4);
    check((first >>> 16) === 0 && (second & 0x3ff) >= 1, 'Unexpected TIPC response descriptors');
    let at = 8;
    const copies = [], moves = [];
    if (second >>> 31) {
      const special = raw.readUInt32LE(at); at += 4;
      check(!(special & 1), 'Unexpected TIPC reply PID');
      for (let i = 0; i < (special >>> 1 & 15); i++, at += 4) copies.push(raw.readUInt32LE(at));
      for (let i = 0; i < (special >>> 5 & 15); i++, at += 4) moves.push(raw.readUInt32LE(at));
    }
    entry.result = raw.readUInt32LE(at);
    entry.canonicalResult = entry.result & 0x3fffff;
    entry.copies = copies; entry.moves = moves;
    for (const child of [...copies, ...moves]) if (child) s.handles.add(child);
    if (!entry.result) {
      check(!copies.length && moves.length === 1, 'SM did not return one moved service handle');
      (state.services ||= []).push({name, handle: moves[0], sm: handle});
    }
    delete state.pendingCall;
    count(state, command);
    await save();
    return entry;
  }
  if (command === 'close-handle') {
    const handle = Number(request.handle);
    await s.close(handle);
    state.events = state.events.filter(item => item.handle !== handle);
    if (state.domainCopies) state.domainCopies = state.domainCopies.filter(item => item.handle !== handle);
    if (state.services) state.services = state.services.filter(item => item.handle !== handle);
    await save();
    return {closed: handle};
  }
  if (command === 'wait-zero') {
    const handle = Number(request.handle);
    const offset = 0x1583fc;
    const expected = 'e00f1ff8010300d4e20340f9410000b9ff430091c0035fd6';
    await s.verifyCode({offset, bytes: expected}, command);
    const output = s.base + 0x1000;
    const input = Buffer.alloc(16); input.writeUInt32LE(handle, 8);
    await s.write(output, input);
    const result = await s.rpc.call4(live.sdk + offset, output, output + 8, 1, 0);
    const value = (await s.readOwned(output, 8)).readBigUInt64LE().toString();
    const entry = {at: new Date().toISOString(), operation: command, handle, result, value};
    count(state, command);
    await save();
    return entry;
  }
  const extensionFile = process.env.NS2_ANALYSIS_EXTENSION;
  if (extensionFile) {
    const extension = require(path.resolve(extensionFile));
    const result = await extension.dispatch(context, request, state, {
      directIpc: require('./direct-ipc.cjs'),
      bulkTransfer: require('../app/bulk-transfer.cjs'),
      attachCaptureBytes:
        require('../memory/capture-bytes.cjs').attachCaptureBytes,
    });
    if (result !== undefined) return result;
  }
  throw Error('Unknown native RO command: ' + command);
}

module.exports = {dispatch};
