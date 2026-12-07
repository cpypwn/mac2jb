// Own allocations and handles in the freshly paired application.
const fs = require('node:fs/promises');
const path = require('node:path');
const {client, live} = require('./rpc.cjs');
const transport = require('../../shared/rpc.cjs');
const functions = require("../../shared/sdk-functions.json");
const {packet, response} = require("../../shared/ipc.cjs");
const u32 = value => {const b = Buffer.alloc(4); b.writeUInt32LE(value); return b;};
const u64 = value => {const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b;};
const check = (condition, message) => {if (!condition) throw Error(message);};

class Session {
  constructor(label, bytes = 0x10000) {
    this.label = label;
    this.handles = new Set();
    this.threads = new Set();
    this.base = 0;
    this.bytes = bytes;
    this.memoryCapability = null;
    this.log = path.join(__dirname, label + '-events.jsonl');
    this.recordBuffer = [];
    this.recordBytes = 0;
    this.recordQueue = Promise.resolve();
    this.recordTimer = null;
    this.recordError = null;
  }
  queueRecordFlush() {
    if (this.recordTimer) {
      clearTimeout(this.recordTimer);
      this.recordTimer = null;
    }
    if (!this.recordBuffer.length) return this.recordQueue;
    const bytes = this.recordBuffer.join('');

    this.recordBuffer.length = 0;
    this.recordBytes = 0;
    this.recordQueue = this.recordQueue.then(() =>
      fs.appendFile(this.log, bytes, {mode: 0o600}))
      .catch(error => {this.recordError ||= error;});
    return this.recordQueue;
  }
  record(entry) {
    const line = JSON.stringify({at: new Date().toISOString(), ...entry}) + '\n';

    this.recordBuffer.push(line);
    this.recordBytes += Buffer.byteLength(line);
    if (this.recordBytes >= 0x8000) this.queueRecordFlush();
    else if (!this.recordTimer) this.recordTimer = setTimeout(() => {
      this.recordTimer = null;
      this.queueRecordFlush();
    }, 5);
  }
  async flushRecords() {
    await this.queueRecordFlush();
    if (this.recordError) throw this.recordError;
  }
  async loadCodeCache() {
    if (this.codeCache) return;
    const file = path.join(__dirname, 'verified-instructions.json');
    let cached;
    try {cached = JSON.parse(await fs.readFile(file, 'utf8'));}
    catch (error) {if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;}
    this.codeCache = cached?.session === live.session && cached.sdk === live.sdk &&
      cached.code && typeof cached.code === 'object' ? cached :
        {session: live.session, sdk: live.sdk, code: {}};
  }
  async verifyCode(expected, label = 'SDK helper') {
    const file = path.join(__dirname, 'verified-instructions.json');
    await this.loadCodeCache();
    if (this.codeCache.code[expected.offset] === expected.bytes) return;
    const address = live.sdk + expected.offset, size = expected.bytes.length / 2;
    const region = await this.rpc.query(address);
    check(!region.result && region.permissions === 5 && region.address <= address &&
      address + size <= region.address + region.size, 'Code is not in the current executable mapping');
    check((await this.read(address, size)).toString('hex') === expected.bytes, label + ' instructions differ');
    this.codeCache.code[expected.offset] = expected.bytes;
    await fs.writeFile(file, JSON.stringify(this.codeCache, null, 2) + '\n', {mode: 0o600});
  }
  async verifyCodeMany(entries, copier) {
    await this.verifyCode(copier, 'Bulk code-verification copier');
    await this.loadCodeCache();
    const pending = entries.filter(({expected}) =>
      this.codeCache.code[expected.offset] !== expected.bytes);
    if (!pending.length) return;
    const regions = [];
    for (const {expected, label = 'SDK helper'} of pending) {
      const address = live.sdk + expected.offset;
      const size = expected.bytes.length / 2;
      let region = regions.find(item => item.address <= address &&
        address + size <= item.address + item.size);
      if (!region) {
        const queried = await this.rpc.query(address);
        region = {...queried, address: Number(queried.address),
          size: Number(queried.size)};
        regions.push(region);
      }
      check(!region.result && region.permissions === 5 && !region.attributes &&
        region.address <= address && address + size <= region.address + region.size,
      label + ' is not in the current executable mapping');
    }
    let bytes = 0;
    const rows = pending.map(entry => {
      const source = live.sdk + entry.expected.offset;
      const size = entry.expected.bytes.length / 2;
      const row = {...entry, source, size, destination: this.base + 0x3000 + bytes};
      bytes += Math.ceil(size / 8) * 8;
      return row;
    });
    check(this.base && bytes <= 0x10000 && this.base + 0x3000 + bytes <=
      this.base + this.bytes, 'Bulk code verification exceeds temporary storage');
    const copied = await this.rpc.batch(rows.map(row => ({
      fn: live.sdk + copier.offset,
      args: [row.destination, row.source, row.size, 0],
    })));
    copied.forEach((reply, index) => check(reply.result ===
      Number(BigInt(rows[index].destination) & 0xffffffffn),
    rows[index].label + ' capture failed'));
    const captured = await this.readOwned(this.base + 0x3000, bytes);
    for (const row of rows) {
      const offset = row.destination - (this.base + 0x3000);
      check(captured.subarray(offset, offset + row.size).toString('hex') ===
        row.expected.bytes, row.label + ' instructions differ');
      this.codeCache.code[row.expected.offset] = row.expected.bytes;
    }
    await fs.writeFile(path.join(__dirname, 'verified-instructions.json'),
      JSON.stringify(this.codeCache, null, 2) + '\n', {mode: 0o600});
  }
  async ready() {
    if (live.platform !== 2) return false;
    try {return (await transport.request({command: 'status'})).ready;}
    catch (error) {
      // Status is read-only. A bridge connection can reset between native
      // operations, so replay this probe once without replaying any cleanup.
      if (error.code !== 'ECONNRESET') throw error;
      return (await transport.request({command: 'status'})).ready;
    }
  }
  call(name, ...args) {return this.rpc.call3(live.sdk + functions[name].offset, ...args);}
  read(address, bytes) {return this.rpc.read(address, bytes);}
  // Callers must wait for any IPC operation touching this range to finish.
  async readOwned(address, bytes) {
    return this.rpc.readOwned(this.memoryCapability, address, bytes);
  }
  write(address, bytes) {
    if (this.memoryCapability && this.base && address >= this.base &&
        address + bytes.length <= this.base + this.bytes)
      return this.rpc.writeOwned(this.memoryCapability, address, bytes);
    return this.rpc.write(address, bytes);
  }
  async initialize() {
    check(await this.ready(), 'Switch 2 application connection is not ready');
    this.rpc = await client();
    for (const name of ['allocate', 'free', 'getService', 'send', 'close', 'memset']) {
      const expected = functions[name];
      await this.verifyCode(expected, name);
    }
    // This slot is inside this process's owned scratch, outside the RPC frames.
    const temporary = live.scratch + 0x5300;
    const region = await this.rpc.query(temporary);
    check(!region.result && region.type === 5 && region.permissions === 3 &&
      !region.attributes && !region.ipcReferences && !region.deviceReferences,
      'Allocation output is not ordinary owned memory');
    const saved = await this.read(temporary, 8);
    try {
      check(!await this.call('allocate', temporary, 4096, this.bytes), 'Allocation failed');
      this.base = Number((await this.read(temporary, 8)).readBigUInt64LE());
    } finally {await this.write(temporary, saved);}
    check(this.base > 0 && this.base % 4096 === 0, 'Invalid allocation');
    const registration = await this.rpc.registerOwned(this.base, this.bytes);
    const allocated = registration.region;
    check(!allocated.result && allocated.type === 5 && allocated.permissions === 3 &&
      !allocated.attributes && Number(BigInt(allocated.address) + BigInt(allocated.size)) >= this.base + this.bytes,
      'New allocation is not ordinary owned memory');
    this.memoryCapability = registration.capability;
    await this.call('memset', this.base, 0, this.bytes);
    await this.record({operation: 'initialize', session: live.session, base: this.base, bytes: this.bytes});
  }
  async openService(name) {
    const values = this.base + 0x1000;
    const bytes = Buffer.alloc(32); bytes.write(name, 8);
    await this.write(values, bytes);
    const result = await this.call('getService', values, values + 8, name.length);
    const handle = result ? null : (await this.readOwned(values, 4)).readUInt32LE();
    await this.record({operation: 'GetService', name, result, handle});
    check(!result && handle > 0 && handle < 0xffff8000, 'Service unavailable: ' + name);
    this.handles.add(handle);
    return handle;
  }
  async transact(handle, request, outputBytes = 256) {
    if (!this.rpc.exchange) {
      await this.write(this.base, request);
      const result = await this.call('send', this.base, 4096, handle);
      return {result, output: outputBytes ?
        await this.readOwned(this.base, outputBytes) : Buffer.alloc(0)};
    }
    const calls = [
      {fn: live.sdk + 0x586fb0,
        args: [this.base, this.rpc.inputAddress, request.length, 0]},
      {fn: live.sdk + functions.send.offset,
        args: [this.base, 4096, handle, 0]},
      ...(outputBytes ? [{fn: live.sdk + 0x586fb0,
        args: [this.rpc.outputAddress, this.base, outputBytes, 0]}] : []),
    ];
    const exchanged = await this.rpc.exchange(calls, request, outputBytes);
    check(exchanged.replies[0].result === Number(
      BigInt.asUintN(32, BigInt(this.base))),
    'Native IPC request staging failed');
    const transport = exchanged.replies[1].result;
    if (outputBytes)
      check(exchanged.replies[2].result === Number(
        BigInt.asUintN(32, BigInt(this.rpc.outputAddress))),
      'Native IPC response capture failed');
    return {result: transport, output: exchanged.output};
  }
  async ipc(label, handle, command, data = Buffer.alloc(0), options = {}) {
    const exchanged = await this.transact(handle, packet(command, data, options));
    const transport = exchanged.result;
    await this.record({operation: label, handle, command, transport});
    check(!transport, label + ': transport 0x' + transport.toString(16));
    const raw = exchanged.output;
    const reply = response(raw);
    reply.kernelPid = raw.readUInt32LE(4) >>> 31 && raw.readUInt32LE(8) & 1 ?
      raw.readBigUInt64LE(12).toString() : null;
    reply.interfaceId = raw.readUInt32LE(raw.length - reply.data.length - 4);
    for (const child of [...reply.copies, ...reply.moves]) this.handles.add(child);
    await this.record({operation: label + ' reply', result: reply.result, copies: reply.copies,
      moves: reply.moves, interfaceId: reply.interfaceId,
      data: reply.data.subarray(0, 32).toString('hex')});
    return reply;
  }
  async close(handle) {
    const result = await this.call('close', handle, 0, 0);
    await this.record({operation: 'CloseHandle', handle, result});
    check(!result, 'Owned handle did not close');
    this.handles.delete(handle);
  }
  async closeMany(handles) {
    const results = await this.rpc.batch(handles.map(handle => ({
      fn: live.sdk + functions.close.offset, args: [handle, 0, 0, 0],
    })));
    const failures = [];

    for (let index = 0; index < handles.length; index++) {
      const handle = handles[index], result = results[index].result;

      await this.record({operation: 'CloseHandle', handle, result, bulk: true});
      if (result) failures.push({handle, result});
      else this.handles.delete(handle);
    }
    check(!failures.length,
      'Owned handles did not close: ' + failures.map(item =>
        item.handle + '=0x' + item.result.toString(16)).join(', '));
  }
  async closeUpload() {}
  async cleanup() {
    await this.closeUpload();
    if (!await this.ready() || this.threads.size) {
      await this.record({operation: 'cleanupDeferred', base: this.base,
        handles: [...this.handles], threads: [...this.threads]});
      await this.flushRecords();
      return;
    }
    if (this.handles.size) await this.closeMany([...this.handles].reverse());
    if (this.base) {
      if (this.memoryCapability) {
        await this.rpc.unregisterOwned(this.memoryCapability);
        this.memoryCapability = null;
      }
      await this.call('free', this.base, 0, 0);
      await this.record({operation: 'Free', base: this.base});
      this.base = 0;
    }
    await this.flushRecords();
  }
}

module.exports = {Session, live, u32, u64, check};
