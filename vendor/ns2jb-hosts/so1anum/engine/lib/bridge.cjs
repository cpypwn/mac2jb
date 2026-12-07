const http = require('node:http');
const crypto = require('node:crypto');
const {once} = require('node:events');

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_STREAM_BYTES = 64 * 1024 * 1024;

// Stage programs share one native connection through this loopback-only,
// serialized bridge.
async function serve(native) {
  const ownedRanges = new Map();
  let queue = Promise.resolve();
  let heartbeatRequests = 0;
  const enqueue = task => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };
  const counters = () => ({
    'X-NS2-Native-Requests': String(native.requests),
    'X-NS2-Native-Completed': String(native.completedRequests),
    'X-NS2-Native-Calls': String(native.calls),
    'X-NS2-Native-Heartbeats': String(heartbeatRequests),
    'X-NS2-Host-To-Console-Bytes': String(native.hostToConsoleBytes),
    'X-NS2-Console-To-Host-Bytes': String(native.consoleToHostBytes),
  });
  const writeCounterHeaders = res => {
    for (const [name, value] of Object.entries(counters()))
      res.setHeader(name, value);
  };
  const readRequest = async req => {
    const parts = [];
    let length = 0;

    for await (const part of req) {
      length += part.length;
      if (length > MAX_REQUEST_BYTES)
        throw Error('Bridge request is too large');
      parts.push(part);
    }

    return JSON.parse(Buffer.concat(parts));
  };
  const rawRead = async (request, res, owned) => {
    const {address, length} = request;

    if (!Number.isSafeInteger(address) || address < 0x1000 ||
        !Number.isInteger(length) || length < 1 || length > MAX_STREAM_BYTES ||
        address + length >= 2 ** 39)
      throw Error('Invalid streamed memory span');
    if (owned) {
      const range = typeof request.capability === 'string' ?
        ownedRanges.get(request.capability) : null;

      if (!range || address < range.address || address + length > range.end)
        throw Error('Transfer is outside the registered owned allocation');
    }

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('X-NS2-Expected-Bytes', String(length));
    res.setHeader('Trailer', Object.keys(counters()).join(', '));
    res.writeHead(200);
    const write = async bytes => {
      if (!res.write(bytes)) await once(res, 'drain');
    };

    if (owned) await native.streamReadVerified(address, length, write);
    else await native.streamRead(address, length, write);
    res.addTrailers(counters());
    res.end();
  };
  async function handle(request) {
    const {command} = request;
    if (command === 'status') return {ready: !native.connection.error,
      requests: native.requests, completedRequests: native.completedRequests,
      calls: native.calls, heartbeatRequests,
      hostToConsoleBytes: native.hostToConsoleBytes,
      consoleToHostBytes: native.consoleToHostBytes,
      protocol: native.protocol, maxBatchCalls: native.maxCalls,
      maxInputBytes: native.maxInputBytes,
      maxOutputBytes: native.maxOutputBytes,
      inputAddress: native.input, outputAddress: native.output};
    if (command === 'call') {
      const reply = await native.call(request.offset, ...request.args);
      return {result: reply.result.toString(), output: reply.output.toString('base64')};
    }
    if (command === 'verify-function') {
      if (typeof request.hex !== 'string' || !/^(?:[0-9a-f]{2}){4,256}$/i.test(request.hex))
        throw Error('Expected original native instruction bytes');
      await native.verifyFunction(request.address, Buffer.from(request.hex, 'hex'));
      return {verified: true};
    }
    if (command === 'call-address') {
      const reply = await native.callAddress(request.address, ...request.args);
      return {result: reply.result.toString(), output: reply.output.toString('base64')};
    }
    if (command === 'pair') {
      const data = request.data === undefined ? Buffer.alloc(0) :
        typeof request.data === 'string' ? Buffer.from(request.data, 'base64') : null;
      if (!data || data.toString('base64') !== (request.data || ''))
        throw Error('Invalid native exchange input');
      const reply = await native.exchange(request.calls, data,
        request.outputBytes ?? 0);
      return {results: reply.results.map(String), output: reply.output.toString('base64')};
    }
    if (command === 'register-owned') {
      const {address, length} = request;
      if (!Number.isSafeInteger(address) || address < 0x1000 ||
          !Number.isInteger(length) || length < 1 || address + length >= 2 ** 39)
        throw Error('Invalid owned allocation span');
      const region = await native.query(address);
      const end = Number(region.address + region.size);
      if (region.type !== 5 || region.permissions !== 3 || region.attributes ||
          region.ipcReferences || region.deviceReferences ||
          Number(region.address) > address || end < address + length)
        throw Error('Owned allocation is not ordinary writable memory');
      const capability = crypto.randomBytes(32).toString('hex');
      ownedRanges.set(capability, {address, end: address + length});
      return {capability, region};
    }
    if (command === 'unregister-owned') {
      if (typeof request.capability !== 'string' || !ownedRanges.delete(request.capability))
        throw Error('Unknown owned allocation capability');
      return {unregistered: true};
    }
    if (command === 'read-owned' || command === 'write-owned') {
      const range = typeof request.capability === 'string' ?
        ownedRanges.get(request.capability) : null;
      const data = command === 'write-owned' && typeof request.data === 'string' ?
        Buffer.from(request.data, 'base64') : null;
      const length = command === 'read-owned' ? request.length :
        data ? data.length : -1;
      if (!range || !Number.isSafeInteger(request.address) ||
          !Number.isInteger(length) || length < 0 || request.address < range.address ||
          request.address + length > range.end)
        throw Error('Transfer is outside the registered owned allocation');
      if (command === 'read-owned')
        return {data: (await native.readVerified(request.address, length)).toString('base64')};
      await native.writeVerified(request.address, data);
      return {written: true};
    }
    if (command === 'read') return {data: (await native.read(request.address, request.length)).toString('base64')};
    if (command === 'write') {
      await native.write(request.address, Buffer.from(request.data, 'base64'));
      return {written: true};
    }
    if (command === 'query') return native.query(request.address);
    throw Error('Unknown bridge command');
  }
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || !['/', '/read', '/read-owned'].includes(req.url)) {
      res.writeHead(403).end(); return;
    }
    try {
      const request = await readRequest(req);

      if (req.url !== '/') {
        await enqueue(() => rawRead(request, res, req.url === '/read-owned'));
        return;
      }
      const result = await enqueue(() => handle(request));
      writeCounterHeaders(res);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(result, (_, value) => typeof value === 'bigint' ? value.toString() : value));
    } catch (error) {
      if (res.headersSent) {
        res.destroy(error);
        return;
      }
      writeCounterHeaders(res);
      res.writeHead(400, {'Content-Type': 'application/json'}).end(JSON.stringify({error: error.message}));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  let activity;
  let lastActivity = 0;
  const heartbeat = setInterval(() => {
    enqueue(async () => {
      if (native.connection.error) return;
      const before = native.requests;
      if (activity && Date.now() - lastActivity > 30000) {
        const reply = await native.call(activity.offset, activity.controller);
        if (reply.result) throw Error('Console activity report failed');
        lastActivity = Date.now();
      } else await native.call(0x5872f0, native.output, native.output, 0);
      heartbeatRequests += native.requests - before;
    }).catch(error => native.connection.fail(error));
  }, 5000);
  heartbeat.unref();
  return {
    port: server.address().port,
    keepAwake(value) {activity = value;},
    async close() {
      clearInterval(heartbeat);
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await queue;
    },
  };
}

module.exports = {serve};
