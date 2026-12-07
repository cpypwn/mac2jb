const http = require('node:http');
const path = require('node:path');
const accounting = require('./accounting.cjs');
const {port, addresses} = require('../connection.json');
const OUTPUT_OFFSET = 0x4300;
let latestCounters = {requests: 0, completedRequests: 0, calls: 0,
  heartbeatRequests: 0, hostToConsoleBytes: 0, consoleToHostBytes: 0};

function updateCounters(headers) {
  const names = {requests: 'x-ns2-native-requests', completedRequests: 'x-ns2-native-completed',
    calls: 'x-ns2-native-calls', heartbeatRequests: 'x-ns2-native-heartbeats',
    hostToConsoleBytes: 'x-ns2-host-to-console-bytes',
    consoleToHostBytes: 'x-ns2-console-to-host-bytes'};
  const next = {};
  for (const [key, name] of Object.entries(names)) {
    const value = Number(headers[name]);
    if (!Number.isSafeInteger(value) || value < 0) return;
    next[key] = value;
  }
  latestCounters = next;
}

function requestRaw(body) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: '/', method: 'POST',
      headers: {'content-type': 'application/json'}}, res => {
      const parts = [];
      res.on('data', part => parts.push(part));
      res.on('error', reject);
      res.on('end', () => {
        try {
          updateCounters(res.headers);
          const value = JSON.parse(Buffer.concat(parts));
          if (res.statusCode !== 200) throw Error(value.error || 'Native bridge failed');
          resolve(value);
        } catch (error) {reject(error);}
      });
    });
    req.setTimeout(60000, () => req.destroy(Error('Native request timed out; it was not replayed')));
    req.on('error', reject);
    req.end(JSON.stringify(body, (_, value) => typeof value === 'bigint' ? value.toString() : value));
  });
}

function requestBytes(endpoint, body, expectedBytes) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: endpoint,
      method: 'POST', headers: {'content-type': 'application/json'}}, res => {
      const output = res.statusCode === 200 ? Buffer.allocUnsafe(expectedBytes) : null;
      const errorParts = [];
      let received = 0;

      res.on('data', part => {
        if (output && received + part.length > expectedBytes) {
          req.destroy(Error('Native bridge returned too much memory'));
          return;
        }
        if (output) part.copy(output, received);
        else errorParts.push(part);
        received += part.length;
      });
      res.on('aborted', () => reject(Error(
        'Native bridge memory stream ended before completion')));
      res.on('error', reject);
      res.on('end', () => {
        try {
          updateCounters({...res.headers, ...res.trailers});

          if (res.statusCode !== 200) {
            const value = JSON.parse(Buffer.concat(errorParts));
            throw Error(value.error || 'Native bridge failed');
          }
          if (Number(res.headers['x-ns2-expected-bytes']) !== expectedBytes ||
              received !== expectedBytes)
            throw Error('Native bridge memory stream was truncated');
          resolve(output);
        } catch (error) {reject(error);}
      });
    });

    req.setTimeout(60000, () => req.destroy(Error(
      'Native memory stream timed out; it was not replayed')));
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

function request(body) {
  if (body?.command !== 'status') accounting.bridge(body?.command || 'unknown');
  return requestRaw(body);
}

async function call(offset, args) {
  accounting.bridge('call');
  const reply = await requestRaw({command: 'call', offset, args});
  return {result: BigInt(reply.result), output: Buffer.from(reply.output, 'base64')};
}
async function exchange(calls, data = Buffer.alloc(0), outputBytes = 0) {
  accounting.bridge(data.length ? 'exchange' : 'batch');
  const reply = await requestRaw({command: 'pair', calls,
    ...(data.length ? {data: data.toString('base64')} : {}), outputBytes});
  return {results: reply.results.map(BigInt), output: Buffer.from(reply.output, 'base64')};
}
async function batch(calls, outputBytes = 0) {
  return exchange(calls, Buffer.alloc(0), outputBytes);
}
async function callAddress(address, args) {
  accounting.bridge('call-address');
  const reply = await requestRaw({command: 'call-address', address, args});
  return {result: BigInt(reply.result), output: Buffer.from(reply.output, 'base64')};
}
async function read(address, length) {
  if (!length) return Buffer.alloc(0);
  accounting.bridge('read');
  accounting.transfer('download', length, 1);
  return requestBytes('/read', {address, length}, length);
}
async function write(address, bytes) {
  if (!bytes.length) return;
  const chunks = Math.ceil(bytes.length / 0x80000);
  accounting.bridge('write');
  accounting.transfer('upload', bytes.length, chunks);
  for (let offset = 0; offset < bytes.length; offset += 0x80000)
    await requestRaw({command: 'write', address: address + offset,
      data: bytes.subarray(offset, offset + 0x80000).toString('base64')});
}
async function registerOwned(address, length) {
  accounting.bridge('register-owned');
  const result = await requestRaw({command: 'register-owned', address, length});
  if (typeof result.capability !== 'string' || !/^[0-9a-f]{64}$/.test(result.capability))
    throw Error('Invalid owned allocation capability');
  return {...result, region: {...result.region,
    address: Number(result.region.address), size: Number(result.region.size)}};
}
async function unregisterOwned(capability) {
  accounting.bridge('unregister-owned');
  const result = await requestRaw({command: 'unregister-owned', capability});
  if (!result.unregistered) throw Error('Owned allocation was not unregistered');
}
async function readOwned(capability, address, length) {
  if (!length) return Buffer.alloc(0);
  accounting.bridge('read-owned');
  accounting.transfer('download', length, 1);
  return requestBytes('/read-owned', {capability, address, length}, length);
}
async function writeOwned(capability, address, bytes) {
  if (!bytes.length) return;
  const chunks = Math.ceil(bytes.length / 0x80000);
  accounting.bridge('write-owned');
  accounting.transfer('upload', bytes.length, chunks);
  for (let offset = 0; offset < bytes.length; offset += 0x80000)
    await requestRaw({command: 'write-owned', capability, address: address + offset,
      data: bytes.subarray(offset, offset + 0x80000).toString('base64')});
}
async function query(address) {
  accounting.bridge('query');
  const result = await requestRaw({command: 'query', address});
  return {...result, result: 0, address: Number(result.address), size: Number(result.size)};
}

async function counters() {
  const status = await requestRaw({command: 'status'});
  return {requests: Number(status.requests || 0),
    completedRequests: Number(status.completedRequests || 0),
    calls: Number(status.calls || 0), heartbeatRequests: Number(status.heartbeatRequests || 0),
    hostToConsoleBytes: Number(status.hostToConsoleBytes || 0),
    consoleToHostBytes: Number(status.consoleToHostBytes || 0),
    accounting: accounting.snapshot()};
}

function counterSnapshot() {return {...latestCounters, accounting: accounting.snapshot()};}

function counterDelta(before, after) {
  const wireFrames = after.requests - before.requests;
  const heartbeatWireFrames = after.heartbeatRequests - before.heartbeatRequests;
  return {wireFrames, completedWireFrames: after.completedRequests - before.completedRequests,
    nativeCalls: after.calls - before.calls, heartbeatWireFrames,
    foregroundWireFrames: wireFrames - heartbeatWireFrames,
    hostToConsoleBytes: after.hostToConsoleBytes - before.hostToConsoleBytes,
    consoleToHostBytes: after.consoleToHostBytes - before.consoleToHostBytes,
    ...accounting.delta(before.accounting, after.accounting)};
}

module.exports = {request, call, callAddress, batch, exchange, read, write, query,
  registerOwned, unregisterOwned, readOwned, writeOwned,
  counters, counterSnapshot, counterDelta, a: addresses,
  output: addresses.scratch + OUTPUT_OFFSET,
  directory: path.resolve(__dirname, '..', 'switch' + addresses.platform)};
