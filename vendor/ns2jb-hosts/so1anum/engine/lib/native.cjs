const crypto = require('node:crypto');
const functions = require('../shared/sdk-functions.json');
const synchronous = require('../shared/synchronous-call.cjs');
const threadCode = require('../switch2/app/thread-code.json').functions;
const {buildLegacyBatchExecutor, MAX_CALLS: LEGACY_MAX_CALLS} =
  require('./legacy-batch.cjs');

const REQUEST_MAGIC = 0x32504352;
const REQUEST_OFFSET = 0x40000;
const REQUEST_HEADER_BYTES = 0x20;
const CALL_BYTES = 40;
const MAX_CALLS = 2048;
const DATA_OFFSET = REQUEST_HEADER_BYTES;
const MAX_DATA_BYTES = 0x20000;
const OUTPUT_OFFSET = 0x4300;
const RESULT_BYTES = MAX_CALLS * 8;
const OUTPUT_BYTES = 0x20000;
const LEGACY_REQUEST_BYTES = 0x8080;
const LEGACY_DATA_OFFSET = 0x80;
const LEGACY_DATA_BYTES = 0x8000;
const LEGACY_OUTPUT_OFFSET = 0x4040;
const LEGACY_OUTPUT_BYTES = 0x8000;
const LEGACY_RESPONSE_BYTES = 0x8010;
const READ_PIPELINE = 8;
const align8 = value => Math.ceil(value / 8) * 8;

function callOffset(inputBytes) {
  return REQUEST_HEADER_BYTES + align8(inputBytes);
}

function requestPacket(records, data = Buffer.alloc(0), outputBytes = 0) {
  if (!Array.isArray(records) || records.length < 1 ||
      records.length > MAX_CALLS || records.some(record =>
        !Buffer.isBuffer(record) || record.length !== CALL_BYTES) ||
      !Buffer.isBuffer(data) ||
      data.length > MAX_DATA_BYTES || !Number.isInteger(outputBytes) ||
      outputBytes < 0 || outputBytes > OUTPUT_BYTES)
    throw Error('Native request exceeds the protocol-v2 record or data layout');
  const callsAt = callOffset(data.length);
  const bytes = Buffer.alloc(callsAt + records.length * CALL_BYTES);
  bytes.writeBigUInt64LE(BigInt(REQUEST_MAGIC));
  bytes.writeBigUInt64LE(BigInt(records.length), 8);
  bytes.writeBigUInt64LE(BigInt(data.length), 16);
  bytes.writeBigUInt64LE(BigInt(outputBytes), 24);
  records.forEach((record, index) =>
    record.copy(bytes, callsAt + index * CALL_BYTES));
  data.copy(bytes, DATA_OFFSET);
  return bytes;
}

function stopPacket() {
  const bytes = Buffer.alloc(REQUEST_HEADER_BYTES);
  bytes.writeBigUInt64LE(BigInt(REQUEST_MAGIC));
  return bytes;
}

function parseResponse(bytes, count, outputBytes) {
  const resultsAt = align8(outputBytes);
  if (!Buffer.isBuffer(bytes) ||
      bytes.length !== resultsAt + count * 8 ||
      !Number.isInteger(count) || count < 1 || count > MAX_CALLS)
    throw Error('Invalid native response frame');
  return {results: Array.from({length: count}, (_, index) =>
    bytes.readBigUInt64LE(resultsAt + index * 8)),
  output: bytes.subarray(0, outputBytes)};
}

function legacyRequestPacket(records, data = Buffer.alloc(0), sdk, output) {
  const wire = [...records];
  if (wire.length === 1)
    wire.push(callRecord(sdk, 0x5872f0, [output, output, 0, 0]));
  const bytes = Buffer.alloc(LEGACY_REQUEST_BYTES);
  wire.forEach((record, index) => record.copy(bytes, index * CALL_BYTES));
  data.copy(bytes, LEGACY_DATA_OFFSET);
  return bytes;
}

function parseLegacyResponse(bytes, count, outputBytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length !== LEGACY_RESPONSE_BYTES ||
      !Number.isInteger(count) || count < 1 || count > 2 ||
      !Number.isInteger(outputBytes) || outputBytes < 0 ||
      outputBytes > LEGACY_OUTPUT_BYTES)
    throw Error('Invalid legacy native response frame');
  const results = [bytes.readBigUInt64LE(8), bytes.readBigUInt64LE()].slice(0, count);
  return {results, output: bytes.subarray(16, 16 + outputBytes)};
}
function callRecord(sdk, offset, args) {
  if (!Array.isArray(args) || args.length !== 4)
    throw Error('Native call records require exactly four arguments');
  const words = [BigInt(sdk + offset), ...args.map(BigInt)];
  const bytes = Buffer.alloc(40);
  words.forEach((value, index) => bytes.writeBigUInt64LE(value, index * 8));
  return bytes;
}

class NativeClient {
  constructor(connection, addresses) {
    this.connection = connection;
    this.addresses = addresses;
    this.protocol = addresses.protocol ?? 2;
    if (![1, 2].includes(this.protocol)) throw Error('Unsupported native protocol');
    this.wireMaxCalls = this.protocol === 1 ? 2 : MAX_CALLS;
    this.maxCalls = this.wireMaxCalls;
    this.maxInputBytes = this.protocol === 1 ? LEGACY_DATA_BYTES : MAX_DATA_BYTES;
    this.maxOutputBytes = this.protocol === 1 ? LEGACY_OUTPUT_BYTES : OUTPUT_BYTES;
    this.output = addresses.scratch +
      (this.protocol === 1 ? LEGACY_OUTPUT_OFFSET : OUTPUT_OFFSET);
    this.input = addresses.scratch + REQUEST_OFFSET +
      (this.protocol === 1 ? LEGACY_DATA_OFFSET : DATA_OFFSET);
    this.queue = Promise.resolve();
    this.requests = 0;
    this.completedRequests = 0;
    this.calls = 0;
    this.hostToConsoleBytes = 0;
    this.consoleToHostBytes = 0;
    this.functions = new Set();
    this.legacyBatch = null;
  }

  async legacyWire(records, data = Buffer.alloc(0), outputBytes = 0) {
    const packet = legacyRequestPacket(records, data, this.addresses.sdk, this.output);
    this.requests++;
    this.hostToConsoleBytes += packet.length;
    await this.connection.write(packet);
    const bytes = await this.connection.read(LEGACY_RESPONSE_BYTES);
    this.consoleToHostBytes += bytes.length;
    this.completedRequests++;
    return parseLegacyResponse(bytes, records.length, outputBytes);
  }

  exchange(calls, data = Buffer.alloc(0), outputBytes = 0) {
    if (!Array.isArray(calls) || calls.length < 1 ||
        calls.length > this.maxCalls || !Buffer.isBuffer(data) ||
        data.length > this.maxInputBytes || !Number.isInteger(outputBytes) ||
        outputBytes < 0 || outputBytes > this.maxOutputBytes)
      return Promise.reject(Error(
        'Native exchange exceeds the active protocol layout'));
    const records = calls.map(({offset, address, args}) => {
      if (address !== undefined && !this.functions.has(address))
        throw Error('Native function has not been verified');
      return callRecord(address ?? this.addresses.sdk, address === undefined ? offset : 0, args);
    });
    const accelerated = this.protocol === 1 && calls.length > this.wireMaxCalls;
    if (accelerated && !this.legacyBatch)
      return Promise.reject(Error('Legacy batch acceleration is unavailable for this request'));
    const task = this.queue.then(async () => {
      let reply;
      if (accelerated) {
        const invocation = this.legacyBatch.invocation(calls, outputBytes);
        const upload = callRecord(this.addresses.sdk, 0x5872f0,
          [this.legacyBatch.stateBase, this.input, invocation.bytes.length, 0]);
        await this.legacyWire([upload], invocation.bytes);
        const invoke = callRecord(this.addresses.sdk, threadCode.longjmp.offset,
          [this.legacyBatch.entryContext, 1, 0, 0]);
        const response = await this.legacyWire([invoke], data,
          invocation.responseBytes);
        const marker = response.output.readBigUInt64LE();
        if (marker !== this.legacyBatch.doneMagic) {
          if (marker === this.legacyBatch.exhaustedMagic)
            throw Error('Legacy batch executor exhausted its visit budget');
          throw Error('Legacy batch executor returned an invalid completion marker');
        }
        reply = {results: Array.from({length: calls.length}, (_, index) =>
          response.output.readBigUInt64LE(8 + index * 8)),
        output: response.output.subarray(invocation.callerOutputOffset,
          invocation.callerOutputOffset + outputBytes)};
      } else if (this.protocol === 1) reply = await this.legacyWire(records, data, outputBytes);
      else {
        const packet = requestPacket(records, data, outputBytes);
        this.requests++;
        this.hostToConsoleBytes += packet.length;
        await this.connection.write(packet);
        const bytes = await this.connection.read(
          align8(outputBytes) + calls.length * 8);
        this.consoleToHostBytes += bytes.length;
        this.completedRequests++;
        reply = parseResponse(bytes, calls.length, outputBytes);
      }
      this.calls += calls.length;
      return {...reply, result: reply.results[0]};
    });
    this.queue = task.catch(() => {});
    return task;
  }

  async enableLegacyBatch() {
    if (this.protocol !== 1) return null;
    if (this.legacyBatch) return this.legacyBatch.summary;
    const slot = this.addresses.scratch + 0x10000;
    const saved = await this.read(slot, 8);
    let base = 0;
    try {
      const allocated = await this.call(functions.allocate.offset,
        slot, 4096, 0x80000);
      if (allocated.result) throw Error('Legacy batch executor allocation failed');
      base = Number((await this.read(slot, 8)).readBigUInt64LE());
    } finally {
      if (!this.connection.error) await this.write(slot, saved);
    }
    try {
      if (!Number.isSafeInteger(base) || base < 0x1000 || base % 4096)
        throw Error('Legacy batch executor allocation returned an invalid address');
      const region = await this.query(base);
      if (region.type !== 5 || region.permissions !== 3 || region.attributes ||
          region.ipcReferences || region.deviceReferences ||
          Number(region.address) > base || Number(region.address + region.size) < base + 0x80000)
        throw Error('Legacy batch executor allocation is not ordinary writable memory');
      await this.call(functions.memset.offset, base, 0, 0x80000);
      const executor = buildLegacyBatchExecutor({...this.addresses, base});
      const raw = await this.read(this.addresses.scratch + synchronous.RAW_FRAME_OFFSET,
        synchronous.RAW_FRAME_BYTES);
      synchronous.verifyRawFrame(raw, this.addresses, threadCode);
      await this.writeVerified(executor.returnContext, executor.context);
      await this.writeVerified(executor.frameBase, executor.frame);
      const digest = crypto.createHash('sha256')
        .update(await this.readVerified(executor.frameBase, executor.frame.length)).digest('hex');
      if (digest !== executor.frameSha256)
        throw Error('Legacy batch executor upload differs');
      executor.summary = {enabled: true, base, bytes: executor.allocationBytes,
        frameBytes: executor.frame.length, invocationBytes: executor.invocation(
          Array.from({length: LEGACY_MAX_CALLS}, (_, index) =>
            ({offset: threadCode.identity64.offset, args: [index, 0, 0, 0]})), 0).bytes.length,
        maxCalls: LEGACY_MAX_CALLS};
      this.legacyBatch = executor;
      this.maxCalls = LEGACY_MAX_CALLS;
      const outputProbe = crypto.randomBytes(64);
      const values = Array.from({length: LEGACY_MAX_CALLS - 1},
        (_, index) => index + 1);
      const test = await this.exchange([
        {offset: 0x586fb0,
          args: [this.output, this.input, outputProbe.length, 0]},
        ...values.map(value =>
          ({offset: threadCode.identity64.offset, args: [value, 0, 0, 0]})),
      ], outputProbe, outputProbe.length);
      if (test.results[0] !== BigInt(this.output) ||
          !test.results.slice(1).every((value, index) =>
            value === BigInt(values[index])) ||
          !test.output.equals(outputProbe))
        throw Error('Legacy batch executor returned incorrect results');
      return executor.summary;
    } catch (error) {
      this.legacyBatch = null;
      this.maxCalls = this.wireMaxCalls;
      if (base && !this.connection.error) await this.call(functions.free.offset, base);
      throw error;
    }
  }

  call(offset, ...args) {
    while (args.length < 4) args.push(0);
    return this.exchange([{offset, args}]);
  }

  async verifyFunction(address, expected) {
    const region = await this.query(address);
    if (region.permissions !== 5 || region.attributes ||
        BigInt(address + expected.length) > region.address + region.size ||
        !(await this.read(address, expected.length)).equals(expected))
      throw Error('Native function mapping or instructions differ');
    this.functions.add(address);
  }

  callAddress(address, ...args) {
    while (args.length < 4) args.push(0);
    return this.exchange([{address, args}]);
  }

  async query(address) {
    const {result, output: bytes} = await this.exchange([
      {offset: 0x158314, args: [this.output, this.output + 0x40, address, 0]}], Buffer.alloc(0), 0x40);
    if (result) throw Error('QueryMemory failed: 0x' + result.toString(16));
    return {address: bytes.readBigUInt64LE(), size: bytes.readBigUInt64LE(8),
      type: bytes.readUInt32LE(16), attributes: bytes.readUInt32LE(20),
      permissions: bytes.readUInt32LE(24), ipcReferences: bytes.readUInt32LE(28),
      deviceReferences: bytes.readUInt32LE(32)};
  }

  async guard(address, length, permission) {
    for (let at = address; at < address + length;) {
      const region = await this.query(at);
      const end = Number(region.address + region.size);
      if (Number(region.address) > at || end <= at ||
          (region.permissions & permission) !== permission || region.ipcReferences ||
          [0, 1, 16].includes(region.type))
        throw Error('Application memory is inaccessible or reserved by IPC');
      at = end;
    }
  }

  async readVerified(address, length) {
    if (length === 0) return Buffer.alloc(0);
    const parts = [];
    for (let at = 0; at < length; at += this.maxOutputBytes) {
      const count = Math.min(this.maxOutputBytes, length - at);
      const reply = await this.exchange([
        {offset: 0x586fb0, args: [this.output, address + at, count, 0]}], Buffer.alloc(0), count);
      if (reply.result !== BigInt(this.output)) throw Error('Native memory read failed');
      parts.push(reply.output.subarray(0, count));
    }
    return Buffer.concat(parts);
  }

  streamReadVerified(address, length, sink) {
    if (this.protocol === 1)
      return this.readVerified(address, length).then(sink);

    const task = this.queue.then(async () => {
      for (let at = 0; at < length;) {
        const chunks = [];

        while (chunks.length < READ_PIPELINE && at < length) {
          const count = Math.min(this.maxOutputBytes, length - at);
          const record = callRecord(this.addresses.sdk, 0x586fb0,
            [this.output, address + at, count, 0]);
          const packet = requestPacket([record], Buffer.alloc(0), count);

          chunks.push({count, packet});
          at += count;
        }

        for (const chunk of chunks) {
          this.requests++;
          this.hostToConsoleBytes += chunk.packet.length;
          await this.connection.write(chunk.packet);
        }

        for (const chunk of chunks) {
          const bytes = await this.connection.read(align8(chunk.count) + 8);

          this.consoleToHostBytes += bytes.length;
          this.completedRequests++;
          this.calls++;
          const reply = parseResponse(bytes, 1, chunk.count);
          if (reply.results[0] !== BigInt(this.output))
            throw Error('Native streamed memory read failed');
          try {await sink(reply.output);}
          catch (error) {
            this.connection.fail(error);
            throw error;
          }
        }
      }
    });

    this.queue = task.catch(() => {});
    return task;
  }

  async streamRead(address, length, sink) {
    if (length === 0) return;
    await this.guard(address, length, 1);
    await this.streamReadVerified(address, length, sink);
  }

  async read(address, length) {
    if (length === 0) return Buffer.alloc(0);
    await this.guard(address, length, 1);
    return this.readVerified(address, length);
  }

  async writeVerified(address, bytes) {
    if (bytes.length === 0) return;
    for (let at = 0; at < bytes.length; at += this.maxInputBytes) {
      const part = bytes.subarray(at, at + this.maxInputBytes);
      const args = [address + at, this.input, part.length, 0];
      const reply = await this.exchange([{offset: 0x5872f0, args}], part);
      if (reply.result !== BigInt(address + at)) throw Error('Native memory write failed');
    }
  }

  async write(address, bytes) {
    if (bytes.length === 0) return;
    await this.guard(address, bytes.length, 2);
    await this.writeVerified(address, bytes);
  }

  async stop() {
    try {
      await this.queue;
      if (this.legacyBatch && !this.connection.error) {
        const base = this.legacyBatch.base;
        this.legacyBatch = null;
        this.maxCalls = this.wireMaxCalls;
        await this.call(functions.free.offset, base);
      }
      if (!this.connection.error) await this.connection.write(this.protocol === 1 ?
        Buffer.alloc(LEGACY_REQUEST_BYTES) : stopPacket());
    } finally {this.connection.close();}
  }
}

module.exports = {NativeClient, callRecord, requestPacket, parseResponse, stopPacket,
  REQUEST_MAGIC, REQUEST_HEADER_BYTES, MAX_CALLS, DATA_OFFSET, RESULT_BYTES,
  OUTPUT_OFFSET, MAX_DATA_BYTES, OUTPUT_BYTES, callOffset,
  LEGACY_REQUEST_BYTES, LEGACY_DATA_OFFSET,
  LEGACY_OUTPUT_OFFSET, LEGACY_RESPONSE_BYTES};
