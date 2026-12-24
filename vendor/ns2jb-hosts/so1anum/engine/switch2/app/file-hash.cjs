// Open, hash and close one SD file entirely on the existing RPC thread.
const {packet, pointerPacket} = require('../../shared/ipc.cjs');
const functions = require('../../shared/sdk-functions.json');
const hashCode = require('./hash-context-code.json');
const code = require('./thread-code.json').functions;
const CHUNK = 0x10000;
const S = {handle: 0, expectedSize: 8, offset: 16, fullEnd: 24, tail: 32,
  count: 40, status: 48, error: 56, closeError: 64, stage: 72,
  digest: 0x60, context: 0x80, path: 0x100,
  open: 0x410, size: 0x510, read: 0x610, bytes: 0x710};

function build({sdk, base, stateBase, sd}) {
  const at = name => stateBase + S[name];
  const value = name => ({state64: S[name]});
  const call = (name, args) => ({function: sdk + code[name].offset, args, name});
  const hash = (name, args) => ({function: sdk + hashCode[name].offset, args, name});
  const copy = (to, from, size) => call('memcpy', [to, from, size, 0]);
  const store = (name, value) => call('store64', [at(name), value, 0, 0]);
  const blocks = {};
  const branch = (name, prefix, test, zero, nonzero) => {
    blocks[name] = {prefix, test, zero, nonzero};
  };
  const jump = (name, prefix, next) => branch(name, prefix,
    call('identity64', [0, 0, 0, 0]), next, next);
  const ipc = (name, handle, next, failure = 'cleanup', patches = []) => {
    branch(name, [copy(base, at(name), 256), ...patches],
      {function: sdk + functions.send.offset, args: [base, 4096, handle, 0],
        saveResultTo: at('error')}, name + '-result', 'cleanup');
    branch(name + '-result', [copy(at('error'), base + 24, 4)],
      call('memoryZero32', [at('error'), 0, 0, 0]), failure, next);
  };
  const state = Buffer.alloc(S.bytes);
  state.writeBigUInt64LE(2n, S.status); // 0: digest, 1: missing/size differs, 2: error.
  state.writeBigUInt64LE(1n, S.stage);
  const mode = Buffer.alloc(4);
  mode.writeUInt32LE(1); // Read-only.
  pointerPacket(8, mode, [{address: at('path'), size: 0x301}]).copy(state, S.open);
  packet(4).copy(state, S.size);
  packet(0, Buffer.alloc(24),
    {receive: [{address: base + 0x6000, size: CHUNK, mode: 1}]}).copy(state, S.read);

  ipc('open', sd, 'size', 'open-missing');
  branch('open-missing', [call('and32', [{state32: S.error}, 0x3fffff, 0, 0])],
    call('equal64', [{result: 0, bits: 32}, 0x202, 0, 0]), 'cleanup', 'mismatch');
  ipc('size', value('handle'), 'size-match', 'cleanup', [store('stage', 2)]);
  // OpenFile returns one moved handle at +12. Save it before replacing the reply.
  blocks.size.prefix.unshift(copy(at('handle'), base + 12, 4));
  branch('size-match', [], call('memoryEqual64',
    [base + 32, at('expectedSize'), 0, 0]), 'mismatch', 'next');
  branch('next', [], call('memoryLessThan64',
    [at('offset'), at('fullEnd'), 0, 0]), 'tail', 'full');
  jump('full', [store('count', CHUNK)], 'read');
  branch('tail', [], call('memoryZero64', [at('tail'), 0, 0, 0]),
    'last', 'finish');
  jump('last', [copy(at('count'), at('tail'), 8), store('tail', 0)], 'read');
  ipc('read', value('handle'), 'read-count', 'cleanup', [store('stage', 3),
    copy(base + 0x38, at('offset'), 8), copy(base + 0x40, at('count'), 8)]);
  branch('read-count', [], call('memoryEqual64',
    [base + 32, at('count'), 0, 0]), 'cleanup', 'update');
  jump('update', [hash('update', [at('context'), base + 0x6000, value('count'), 0]),
    call('addMemory64', [at('offset'), value('count'), 0, 0])], 'next');
  jump('finish', [hash('finish', [at('context'), at('digest'), 32, 0]),
    store('status', 0)], 'cleanup');
  jump('mismatch', [store('status', 1)], 'cleanup');
  branch('cleanup', [hash('destroy', [at('context'), 0, 0, 0])],
    call('memoryZero64', [at('handle'), 0, 0, 0]), 'close', 'done');
  jump('close', [{function: sdk + functions.close.offset,
    args: [value('handle'), 0, 0, 0], saveResultTo: at('closeError')}], 'done');
  blocks.done = {calls: [call('identity64', [value('status'), 0, 0, 0])]};
  return {state, entry: 'open',
    prefix: [hash('initialize', [at('context'), 0, 0, 0])], blocks};
}

async function createFileHasher(s, sd) {
  const {live, check} = require('./session.cjs');
  const synchronous = require('./synchronous.cjs');
  await s.verifyCodeMany(['initialize', 'update', 'finish', 'destroy'].map(name =>
    ({expected: hashCode[name], label: 'SHA-256 ' + name})), code.memcpy);
  // Reuse the completed setup program's arena. Ordinary host-controlled IPC
  // may use the low scratch between files; it does not touch this program.
  const stateBase = s.base + 0x2200000, tableBase = stateBase + 0x1000;
  const program = build({sdk: live.sdk, base: s.base, stateBase, sd});
  const prepared = await synchronous.prepareResidentVM(s,
    {program, stateBase, tableBase, tableLimit: s.base + 0x2220000}, 'file-hash');
  return async ({target, size}) => {
    check(Buffer.byteLength(target) <= 0x300 && !target.includes('\0'),
      'SD file path exceeds the request buffer');
    const state = Buffer.from(prepared.initialState);
    state.writeBigUInt64LE(BigInt(size), S.expectedSize);
    state.writeBigUInt64LE(BigInt(size - size % CHUNK), S.fullEnd);
    state.writeBigUInt64LE(BigInt(size % CHUNK), S.tail);
    state.write(target, S.path, 0x301);
    const result = await synchronous.runResidentVM(s, prepared, {state});
    const output = Buffer.from(result.stateHex, 'hex');
    const closeError = output.readUInt32LE(S.closeError);
    if (closeError) s.handles.add(output.readUInt32LE(S.handle));
    check(!closeError, `Close ${target} failed: ${closeError}`);
    check(result.terminal === 'done' && result.result <= 1n,
      `${['', 'Open', 'Get size', 'Read'][output.readUInt32LE(S.stage)]} ${target} failed or was short: ${output.readUInt32LE(S.error)}`);
    return result.result === 0n ? output.subarray(S.digest, S.digest + 32).toString('hex') : null;
  };
}

module.exports = {createFileHasher, build, S, CHUNK};
