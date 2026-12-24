const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
// The filesystem adapter normally loads the live connection at import time.
const filesystem = {};
require.cache[require.resolve('../engine/switch2/app/filesystem.cjs')] = {exports: filesystem};
let hashFile;
require.cache[require.resolve('../engine/switch2/app/file-hash.cjs')] = {
  exports: {createFileHasher: async () => (...args) => hashFile(...args)},
};
const {dispatch} = require('../engine/switch2/ro/package.cjs');

test('SD comparison skips identical files and closes handles on errors', async () => {
  const dir = await fs.mkdtemp(path.join(__dirname, '.hen-files-'));
  const original = {...filesystem};
  const bytes = Buffer.alloc(0x10001, 42);
  let remote = bytes, result = 0, shortRead = false;
  const closed = [];
  const s = {base: 0x100000, handles: new Set([1]),
    async ipc() { return {result: 0, moves: [2], copies: []}; },
    async close(handle) { closed.push(handle); },
    async record() {},
  };
  hashFile = async ({size}) => {
    if (result === 0x202) return null;
    if (result) throw Error('Open failed');
    if (size !== remote.length) return null;
    if (shortRead) throw Error('Short read');
    return crypto.createHash('sha256').update(remote).digest('hex');
  };
  const request = {command: 'root-native-files-match', root: 1,
    files: [{target: '/test', source: path.join(dir, 'file')}]};
  const compare = () => dispatch({s}, request, {}, {oneHandle: reply => reply.moves[0]});
  try {
    await fs.writeFile(request.files[0].source, bytes);
    assert.deepEqual(await compare(), [true]);
    remote = Buffer.from(bytes); remote[0x10000]++;
    assert.deepEqual(await compare(), [false]);
    remote = bytes.subarray(1);
    assert.deepEqual(await compare(), [false]);
    result = 0x202;
    assert.deepEqual(await compare(), [false]);
    result = 123;
    await assert.rejects(compare(), /Open/);
    result = 0; remote = bytes; shortRead = true;
    closed.length = 0;
    await assert.rejects(compare(), /Short read/);
    assert.deepEqual(closed, [2]);
  } finally {
    Object.assign(filesystem, original);
    await fs.rm(dir, {recursive: true, force: true});
  }
});
