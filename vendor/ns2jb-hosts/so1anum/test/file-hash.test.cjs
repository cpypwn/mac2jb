const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {buildVMProgram} = require('../engine/shared/vm-program.cjs');
const {lowerResidentProgram} = require('../engine/shared/resident-vm.cjs');
const code = require('../engine/switch2/app/thread-code.json').functions;
const functions = require('../engine/shared/sdk-functions.json');
const hashCode = require('../engine/switch2/app/hash-context-code.json');
const {build, S, CHUNK} = require('../engine/switch2/app/file-hash.cjs');

// Execute the actual lowered instruction image, including its dynamic argument
// copies and branches. Only the SDK calls and SD file are simulated.
function prepare() {
  const sdk = 0, base = 0x10000, stateBase = 0x40000, tableBase = 0x41000;
  const program = build({sdk, base, stateBase, sd: 7});
  const compiled = buildVMProgram({sdk, code, program, stateBase, tableBase});
  const lowered = lowerResidentProgram({compiled, sdk, code,
    stateBase, base: tableBase, limit: 0x60000});
  const memory = Buffer.alloc(0x80000);
  lowered.image.copy(memory, tableBase);
  return {base, stateBase, lowered, memory};
}

function run(source, options = {}, machine = prepare()) {
  const {base, stateBase, lowered, memory} = machine;
  // Reset only per-file state, as the real reusable routine does. Instruction
  // arguments and result slots may still contain the preceding invocation.
  lowered.state.copy(memory, stateBase);
  const expectedSize = options.expectedSize ?? source.length;
  memory.writeBigUInt64LE(BigInt(expectedSize), stateBase + S.expectedSize);
  memory.writeBigUInt64LE(BigInt(expectedSize - expectedSize % CHUNK), stateBase + S.fullEnd);
  memory.writeBigUInt64LE(BigInt(expectedSize % CHUNK), stateBase + S.tail);
  memory.write('/test.bin', stateBase + S.path);
  const get = at => memory.readBigUInt64LE(Number(at));
  const put = (at, n) => memory.writeBigUInt64LE(BigInt.asUintN(64, BigInt(n)), Number(at));
  let digest, destroyed = 0, closed = 0, readCount = 0, updates = 0;
  function invoke(fn, args) {
    const [a, b, c] = args.map(Number);
    if (fn === code.memcpy.offset) {memory.copy(memory, a, b, b + c); return args[0];}
    if (fn === code.store64.offset) {put(a, args[1]); return 0n;}
    if (fn === code.identity64.offset) return args[0];
    if (fn === code.and32.offset) return BigInt.asUintN(32, args[0] & args[1]);
    if (fn === code.equal64.offset) return BigInt(args[0] === args[1]);
    if (fn === code.memoryZero32.offset) return BigInt(memory.readUInt32LE(a) === 0);
    if (fn === code.memoryZero64.offset) return BigInt(get(a) === 0n);
    if (fn === code.memoryEqual64.offset) return BigInt(get(a) === get(b));
    if (fn === code.memoryLessThan64.offset) return BigInt(get(a) < get(b));
    if (fn === code.addMemory64.offset) {put(a, get(a) + args[1]); return 0n;}
    if (fn === hashCode.initialize.offset) {digest = crypto.createHash('sha256'); return 0n;}
    if (fn === hashCode.update.offset) {updates++; digest.update(memory.subarray(b, b + c)); return 0n;}
    if (fn === hashCode.finish.offset) {digest.digest().copy(memory, b); return 0n;}
    if (fn === hashCode.destroy.offset) {destroyed++; return 0n;}
    if (fn === functions.close.offset) {assert.equal(a, 9); closed++; return BigInt(options.closeError || 0);}
    assert.equal(fn, functions.send.offset, 'unexpected SDK function');
    assert.equal(a, base);
    const command = memory.readUInt32LE(base + 0x18);
    const isRead = c === 9 && Boolean(memory.readUInt32LE(base) & 0x1000000);
    if (isRead) {
      readCount++;
      const offset = Number(get(base + 0x38)), length = Number(get(base + 0x40));
      assert.equal(offset, (readCount - 1) * CHUNK);
      assert.ok(length > 0 && length <= CHUNK);
      if (options.transportError) return BigInt(options.transportError);
      source.copy(memory, base + 0x6000, offset, offset + length);
      memory.fill(0, base, base + 256);
      memory.write('SFCO', base + 16);
      memory.writeUInt32LE(options.readError || 0, base + 24);
      put(base + 32, options.shortRead ? length - 1 : length);
    } else if (command === 8) {
      assert.equal(c, 7);
      assert.equal(memory.subarray(stateBase + S.path, stateBase + S.path + 9).toString(), '/test.bin');
      memory.fill(0, base, base + 256);
      memory.write('SFCO', base + 16);
      memory.writeUInt32LE(options.openError || 0, base + 24);
      if (!options.openError) {
        memory.writeUInt32LE(0x80000000, base + 4);
        memory.writeUInt32LE(0x20, base + 8);
        memory.writeUInt32LE(9, base + 12);
      }
    } else {
      assert.equal(command, 4); assert.equal(c, 9);
      memory.fill(0, base, base + 256);
      memory.write('SFCO', base + 16);
      memory.writeUInt32LE(options.sizeError || 0, base + 24);
      put(base + 32, source.length);
    }
    return 0n;
  }
  let row = lowered.entry;
  for (let steps = 0; steps < 100000; steps++) {
    const fn = Number(get(row));
    const args = [0, 1, 2, 3].map(i => get(row + 8 + i * 8));
    const result = invoke(fn, args);
    put(get(row + 40), result);
    const mode = Number(get(row + 48));
    if (mode === 3) return {status: Number(result), closed, destroyed, readCount, updates,
      closeError: Number(get(stateBase + S.closeError)),
      digest: memory.subarray(stateBase + S.digest, stateBase + S.digest + 32).toString('hex')};
    assert.ok(mode === 1 || mode === 2);
    row = Number(get(row + (mode === 1 ? 56 : BigInt.asUintN(32, result) ? 72 : 64)));
  }
  throw Error('File hash loop did not finish');
}

test('whole-file worker hashes empty, partial, exact, and multi-batch files', () => {
  const machine = prepare();
  for (const size of [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 64 * CHUNK + 3, 0, 1]) {
    const bytes = Buffer.alloc(size);
    for (let i = 0; i < size; i++) bytes[i] = (i * 13 + (i >>> 16)) & 255;
    const result = run(bytes, {}, machine);
    assert.equal(result.status, 0);
    assert.equal(result.digest, crypto.createHash('sha256').update(bytes).digest('hex'));
    assert.equal(result.readCount, Math.ceil(size / CHUNK));
    assert.equal(result.closed, 1); assert.equal(result.destroyed, 1);
  }
});

test('missing or differently sized files skip hashing; failures release resources', () => {
  const machine = prepare();
  const bytes = Buffer.alloc(CHUNK + 7, 42);
  for (const options of [{openError: 0x202}, {expectedSize: bytes.length + 1}]) {
    const result = run(bytes, options, machine);
    assert.equal(result.status, 1); assert.equal(result.readCount, 0);
    assert.equal(result.closed, options.openError ? 0 : 1);
    assert.equal(result.destroyed, 1);
  }
  for (const options of [{openError: 123}, {sizeError: 123},
    {readError: 123}, {transportError: 123}, {shortRead: true}]) {
    const result = run(bytes, options, machine);
    assert.equal(result.status, 2); assert.equal(result.updates, 0);
    assert.equal(result.closed, options.openError ? 0 : 1);
    assert.equal(result.destroyed, 1);
  }
  assert.equal(run(bytes, {closeError: 123}, machine).closeError, 123);
  assert.equal(run(bytes, {}, machine).status, 0);
});
