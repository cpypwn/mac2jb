#!/usr/bin/env node
// Pointer inspection over the retained two-cache FS memory endpoint.
const fs = require('node:fs/promises');
const path = require('node:path');
const {request: requestOnce} = require('./endpoint.cjs');
const crypto = require('node:crypto');
const {MIN_FS_ADDRESS, FS_ADDRESS_LIMIT} = require('../memory/address-range.cjs');
const accounting = require('../../shared/accounting.cjs');
const {captureBytes} = require('../memory/capture-bytes.cjs');

const check = (ok, message) => { if (!ok) throw Error(message); };
const hex = value => '0x' + value.toString(16);

function address(value, length = 1) {
  check(Number.isSafeInteger(value) && value >= MIN_FS_ADDRESS &&
    Number.isSafeInteger(length) && length > 0 && value + length <= FS_ADDRESS_LIMIT,
  'Expected a canonical FS address and a positive length');
  return value;
}

function encodeU64(value) {
  check(typeof value === 'bigint' || Number.isSafeInteger(value), 'Use BigInt for large integers');
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

class Memory {
  constructor(read, readMany, writeMany) {
    this.readBytes = read;
    this.readManyBytes = readMany;
    this.writeManyBytes = writeMany;
  }

  async read(at, length) {
    address(at, length);
    const bytes = await this.readBytes(at, length);
    check(Buffer.isBuffer(bytes) && bytes.length === length, 'Memory read was truncated');
    return bytes;
  }

  async readMany(ranges) {
    check(Array.isArray(ranges) && ranges.length > 0 && ranges.length <= 32,
      'Read-many requires 1..32 ranges');
    let length = 0;
    const normalized = ranges.map(range => {
      check(range && typeof range === 'object', 'Read-many ranges must be objects');
      address(range.address, range.length);
      length += range.length;
      check(length <= 0x600000, 'Read-many is limited to 6 MiB total');
      return {address: range.address, length: range.length};
    });
    let parts;
    if (this.readManyBytes) parts = await this.readManyBytes(normalized);
    else {
      parts = [];
      for (const range of normalized) parts.push(await this.read(range.address, range.length));
    }
    check(Array.isArray(parts) && parts.length === normalized.length,
      'Read-many returned the wrong number of ranges');
    return parts.map((bytes, index) => {
      check(Buffer.isBuffer(bytes) && bytes.length === normalized[index].length,
        'A read-many range was truncated');
      return bytes;
    });
  }

  async u32(at) { return (await this.read(at, 4)).readUInt32LE(); }
  async u64(at) { return (await this.read(at, 8)).readBigUInt64LE(); }

  async pointer(at) {
    const value = await this.u64(at);
    if (value === 0n) return 0;
    // Do not silently strip PAC or tag bits from a value that is not a pointer.
    check(value >= BigInt(MIN_FS_ADDRESS) && value < BigInt(FS_ADDRESS_LIMIT),
      'Noncanonical pointer at ' + hex(at) + ': ' + hex(value));
    return Number(value);
  }

  // Each offset is added before dereferencing: chase(root, [0x10, 8]).
  async chase(base, offsets) {
    address(base);
    check(Array.isArray(offsets) && offsets.length <= 64, 'A chain may have at most 64 offsets');
    const trace = [];
    let target = base;
    for (const offset of offsets) {
      check(Number.isSafeInteger(offset), 'Pointer offsets must be integers');
      const field = target + offset;
      target = await this.pointer(field);
      trace.push({address: field, offset, target});
      check(target !== 0, 'Null pointer at ' + hex(field));
    }
    return {address: target, trace};
  }

  // Follow an intrusive list until null or an explicitly supplied sentinel.
  async walk(first, {nextOffset = 0, sentinel = 0, maxNodes = 128} = {}) {
    check(Number.isSafeInteger(nextOffset) && Number.isInteger(maxNodes) && maxNodes > 0 && maxNodes <= 4096,
      'Invalid list bounds');
    if (sentinel) address(sentinel);
    const nodes = [], seen = new Set();
    for (let node = first; node && node !== sentinel;) {
      address(node);
      check(!seen.has(node), 'Unexpected list cycle at ' + hex(node));
      check(nodes.length < maxNodes, 'List exceeds its node limit');
      seen.add(node);
      const next = await this.pointer(node + nextOffset);
      nodes.push({address: node, next});
      node = next;
    }
    return nodes;
  }

  async write(at, expected, replacement) {
    check(Buffer.isBuffer(expected) && Buffer.isBuffer(replacement) &&
      expected.length === replacement.length, 'Writes require equal-sized expected and replacement bytes');
    return this.writeMany([{address: at, expected, replacement}]);
  }

  async writeMany(writes) {
    check(this.writeManyBytes && Array.isArray(writes) && writes.length > 0 && writes.length <= 16,
      'Write-many requires 1..16 ranges and a verified backend');
    let total = 0;
    const normalized = writes.map((item, index) => {
      check(item && Buffer.isBuffer(item.expected) && Buffer.isBuffer(item.replacement) &&
        item.expected.length > 0 && item.expected.length === item.replacement.length &&
        !item.expected.equals(item.replacement),
      'Write-many range ' + index + ' requires distinct equal-sized buffers');
      address(item.address, item.expected.length);
      total += item.expected.length;
      check(total <= 0x10000, 'Write-many is limited to 64 KiB total');
      return item;
    });
    const ordered = [...normalized].sort((left, right) => left.address - right.address);
    check(ordered.every((item, index) => !index ||
      ordered[index - 1].address + ordered[index - 1].expected.length <= item.address),
    'Write-many ranges must not overlap');
    return this.writeManyBytes(normalized);
  }

  async writeU64(at, expected, replacement) {
    return this.write(at, encodeU64(expected), encodeU64(replacement));
  }
}

async function connect(reportFile, options = {}) {
  const rpc = require('../../shared/rpc.cjs');
  if (!reportFile) {
    const current = JSON.parse(await fs.readFile(path.join(__dirname, '../current-acquisition.json')));
    reportFile = current.report;
  }
  reportFile = path.resolve(reportFile);
  const controller = options.controller || null;
  const report = controller?.report ||
    JSON.parse(await fs.readFile(reportFile));
  const boot = {...rpc.a, ...await rpc.request({command: 'status'})};
  check(boot.ready && boot.platform === 2 && boot.session === report.session && report.retainedMemory?.ready &&
    report.retainedMemory.zeroCountVerified && !report.retainedMemory.pending,
  'A ready retained endpoint on the current boot is required');
  const socketPath = report.memoryControl.socketPath;
  let queue = Promise.resolve();
  const request = command => {
    // A full CodeFS file can require hundreds of bounded console reads inside
    // one serialized controller request. Keep its host deadline above that
    // expected transfer time without changing ordinary request deadlines.
    const largeRetainedRead =
      (command.command === 'retained-read' && command.length > 0x100000) ||
      (command.command === 'retained-read-many' && command.ranges?.reduce(
        (sum, range) => sum + range.length, 0) > 0x100000);
    const timeoutMs = command.command === 'root-native-file-capture' ? 15 * 60 * 1000 :
      largeRetainedRead ? 5 * 60 * 1000 : 60000;
    const result = queue.then(() => {
      if (!controller) return requestOnce(socketPath, command, timeoutMs);
      accounting.controller(command);
      return controller.request(command);
    });
    queue = result.catch(() => {});
    return result;
  };
  const info = await request({command: 'retained-info'});
  check(info.ready && info.steadyStateReliable && info.requiresCorruption === false &&
    info.session === report.session && info.report === reportFile && info.corruptionCount === report.cases.length,
  'The endpoint does not confirm the retained two-cache interface');

  let memory;
  const read = async (at, length) => {
    check(length <= 0x600000, 'One read is limited to 6 MiB');
    const result = await request({command: 'retained-read', address: at, length});
    check(result.address === at && result.length === length && result.requiresCorruption === false &&
      result.corruptionCount === info.corruptionCount, 'Memory response does not match its request');
    const bytes = captureBytes(result) || await fs.readFile(result.outputFile);
    check(bytes.length === length && crypto.createHash('sha256').update(bytes).digest('hex') === result.sha256,
      'Saved capture length or hash differs');
    memory.captures.push(result);
    return bytes;
  };
  const readMany = async ranges => {
    const result = await request({command: 'retained-read-many', ranges});
    let length = 0;
    const expected = ranges.map(range => {
      const item = {address: range.address, length: range.length, offset: length};
      length += range.length;
      return item;
    });
    check(result.length === length && result.requiresCorruption === false &&
      result.corruptionCount === info.corruptionCount && Array.isArray(result.ranges) &&
      result.ranges.length === expected.length && result.ranges.every((range, index) =>
        range.address === expected[index].address && range.length === expected[index].length &&
        range.offset === expected[index].offset),
    'Read-many response does not match its request');
    const bytes = captureBytes(result) || await fs.readFile(result.outputFile);
    check(bytes.length === length && crypto.createHash('sha256').update(bytes).digest('hex') === result.sha256,
      'Saved read-many capture length or hash differs');
    memory.captures.push(result);
    return expected.map(range => bytes.subarray(range.offset, range.offset + range.length));
  };
  const writeMany = async writes => {
    const expected = writes.map((item, index) => ({index, address: item.address,
      length: item.expected.length, expectedHex: item.expected.toString('hex'),
      hex: item.replacement.toString('hex')}));
    const result = await request({command: 'retained-write-many', writes: expected});
    check(result.verified && result.length === expected.reduce((sum, item) => sum + item.length, 0) &&
      result.requiresCorruption === false && result.corruptionCount === info.corruptionCount &&
      Array.isArray(result.writes) && result.writes.length === expected.length &&
      result.writes.every((item, index) => item.index === expected[index].index &&
        item.address === expected[index].address && item.length === expected[index].length &&
        item.expectedHex === expected[index].expectedHex && item.hex === expected[index].hex &&
        item.verified === true),
    'Write-many response does not prove every requested replacement');
    return result;
  };
  memory = new Memory(read, readMany, writeMany);
  Object.assign(memory, {info, report, reportFile, request, captures: [],
    artifacts: controller?.artifacts || null, direct: Boolean(controller)});
  return memory;
}

module.exports = {Memory, connect, encodeU64};
