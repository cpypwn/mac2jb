// Bounded filesystem methods using this session's owned buffers.
const crypto = require('node:crypto');
const {live, u32, u64, check} = require("./session.cjs");
const domain = require("./domain.cjs");
const hashCode = require("./hash-code.json");
const {pointerPacket} = require("../../shared/ipc.cjs");

function pathPacket(command, input, address) {
  return pointerPacket(command, input, [{address, size: 0x301}]);
}

async function pathMethod(s, handle, command, filename, input = Buffer.alloc(0)) {
  const text = Buffer.from(filename, 'utf8');
  const buffer = Buffer.alloc(0x304);
  text.copy(buffer);
  await s.write(s.base + 0x2000, buffer);
  return domain.send(s, 'Filesystem path ' + command + ' ' + filename, handle,
    pathPacket(command, input, s.base + 0x2000));
}

async function openFile(s, handle, filename, mode = 1) {
  const reply = await pathMethod(s, handle, 8, filename, u32(mode));
  return reply.result ? {result: reply.result, handle: null} :
    {result: 0, handle: domain.oneHandle(reply)};
}

async function writeFile(s, handle, offset, bytes, buffer = s.base + 0x6000) {
  await s.write(buffer, bytes);
  const input = Buffer.alloc(24);
  input.writeBigUInt64LE(BigInt(offset), 8);
  input.writeBigUInt64LE(BigInt(bytes.length), 16);
  const reply = await s.ipc('WriteFile', handle, 1, input,
    {send: [{address: buffer, size: bytes.length, mode: 1}]});
  check(!reply.result, 'File write failed: ' + reply.result);
}

async function flushFile(s, handle) {
  const reply = await s.ipc('FlushFile', handle, 2);
  check(!reply.result, 'File flush failed: ' + reply.result);
}

async function commit(s, handle) {
  const reply = await s.ipc('CommitFileSystem', handle, 10);
  check(!reply.result, 'Filesystem commit failed: ' + reply.result);
}

async function readFile(s, handle, offset, size, buffer = s.base + 0x6000) {
  const reply = await s.ipc('ReadFile', handle, 0,
    Buffer.concat([u64(0), u64(offset), u64(size)]),
    {receive: [{address: buffer, size, mode: 1}]});
  check(!reply.result, 'File read failed: ' + reply.result);
  const count = Number(reply.data.readBigUInt64LE());
  check(count >= 0 && count <= size, 'Invalid returned file byte count');
  return verifiedBytes(s, buffer, count, {handle, offset});
}

async function nativeHash(s, buffer, count) {
  if (!s.hashCodeVerified) {
    await s.verifyCode(hashCode, 'Native SHA-256');
    s.hashCodeVerified = true;
  }
  await s.rpc.call4(live.sdk + hashCode.offset, s.base + 0x1800, 32, buffer, count);
  return (await s.read(s.base + 0x1800, 32)).toString('hex');
}

async function nativeHashMany(s, ranges) {
  if (!s.hashCodeVerified) {
    await s.verifyCode(hashCode, 'Native SHA-256');
    s.hashCodeVerified = true;
  }
  const output = s.base + 0x1800;
  await s.rpc.batch(ranges.map((range, index) => ({
    fn: live.sdk + hashCode.offset,
    args: [output + index * 32, 32, range.buffer, range.count],
  })));
  const bytes = await s.readOwned(output, ranges.length * 32);
  return ranges.map((_, index) =>
    bytes.subarray(index * 32, index * 32 + 32).toString('hex'));
}

async function verifiedBytes(s, buffer, count, origin) {
  const expected = await nativeHash(s, buffer, count);
  const bytes = count ? (s.bulkDownloads ? await require("./bulk-transfer.cjs").read(s, buffer, count) :
    await s.read(buffer, count)) : Buffer.alloc(0);
  const actual = crypto.createHash('sha256').update(bytes).digest('hex');
  check(actual === expected, 'File bytes differ from the console-computed hash');
  await s.record({operation: 'fileReadVerified', ...origin, count, sha256: actual});
  return bytes;
}

async function fileSize(s, handle) {
  const reply = await s.ipc('FileGetSize', handle, 4);
  check(!reply.result, 'File size failed');
  return reply.data.readBigUInt64LE();
}

async function listDirectory(s, handle, filename = '/') {
  const opened = await pathMethod(s, handle, 9, filename, u32(3));
  const directory = domain.oneHandle(opened);
  const entries = [];
  try {
    while (entries.length < 4096) {
      const reply = await s.ipc('ReadDirectory', directory, 0, Buffer.alloc(0),
        {receive: [{address: s.base + 0x6000, size: 4 * 0x310, mode: 0}]});
      check(!reply.result, 'Directory read failed');
      const count = Number(reply.data.readBigUInt64LE());
      check(count >= 0 && count <= 4, 'Invalid directory entry count');
      if (!count) return entries;
      const bytes = await s.read(s.base + 0x6000, count * 0x310);
      for (let i = 0; i < count; i++) {
        const entry = bytes.subarray(i * 0x310, (i + 1) * 0x310);
        const name = entry.subarray(0, 0x301).toString('utf8').split('\0')[0];
        check(name && !name.includes('/') && !name.includes('\\') && !['.', '..'].includes(name),
          'Unexpected directory entry name');
        entries.push({name, type: entry[0x304], size: entry.readBigUInt64LE(0x308).toString()});
      }
    }
    throw Error('Directory exceeds the 4096-entry limit');
  } finally {await s.close(directory);}
}

module.exports = {pathMethod, openFile,
  readFile, writeFile, flushFile, commit, fileSize,
  listDirectory, nativeHash, nativeHashMany};
