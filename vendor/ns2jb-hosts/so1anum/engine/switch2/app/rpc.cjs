const transport = require('../../shared/rpc.cjs');
const live = transport.a;
const word = value => BigInt.asUintN(64, BigInt(value));
function args4(args) {
  if (!Array.isArray(args) || args.length > 4)
    throw Error('Native calls support at most four arguments');
  return [...args, ...Array(4 - args.length).fill(0)].map(word);
}
const result32 = value => Number(BigInt.asUintN(32, value));

async function client() {
  const status = await transport.request({command: 'status'});
  const expected = status.protocol === 1 ?
    {calls: 384, input: 0x8000, output: 0x8000} :
    {calls: 2048, input: 0x20000, output: 0x20000};
  if (![1, 2].includes(status.protocol) ||
      status.maxBatchCalls !== expected.calls ||
      status.maxInputBytes !== expected.input ||
      status.maxOutputBytes !== expected.output ||
      !Number.isSafeInteger(status.inputAddress) ||
      !Number.isSafeInteger(status.outputAddress))
    throw Error('Native bridge protocol differs');
  const rpc = {calls: 0, maxBatchCalls: status.maxBatchCalls,
    maxInputBytes: status.maxInputBytes, maxOutputBytes: status.maxOutputBytes,
    inputAddress: status.inputAddress, outputAddress: status.outputAddress,
    protocol: status.protocol, bridgeReady: status.ready};
  async function call(fn, args) {
    const reply = fn >= live.sdk && fn < live.sdk + 0x5e1000
      ? await transport.call(fn - live.sdk, args4(args))
      : await transport.callAddress(fn, args4(args));
    rpc.calls++;
    return result32(reply.result);
  }
  rpc.call3 = (fn, ...args) => call(fn, args);
  rpc.call4 = (fn, ...args) => call(fn, args);
  rpc.verifyFunction = (address, bytes) => transport.request({command: 'verify-function', address,
    hex: Buffer.isBuffer(bytes) ? bytes.toString('hex') : bytes});
  rpc.read = transport.read;
  rpc.write = transport.write;
  rpc.registerOwned = transport.registerOwned;
  rpc.unregisterOwned = transport.unregisterOwned;
  rpc.readOwned = transport.readOwned;
  rpc.writeOwned = transport.writeOwned;
  rpc.query = transport.query;
  rpc.store64 = (address, value) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(word(value));
    return transport.write(address, bytes);
  };
  rpc.batch = async calls => {
    const replies = [];
    for (let i = 0; i < calls.length;) {
      const item = calls[i];
      if (item.read !== undefined) {
        replies.push({bytes: await transport.read(item.read, item.size)});
        i++; continue;
      }
      const group = [];
      while (i + group.length < calls.length && group.length < rpc.maxBatchCalls) {
        const candidate = calls[i + group.length];
        if (candidate.read !== undefined || candidate.output !== undefined ||
            candidate.fn < live.sdk || candidate.fn >= live.sdk + 0x5e1000) break;
        group.push(candidate);
      }
      if (group.length) {
        const reply = await transport.batch(group.map(c => ({offset: c.fn - live.sdk, args: args4(c.args)})));
        replies.push(...reply.results.map(result => ({result: result32(result)})));
        rpc.calls += group.length; i += group.length;
      } else {replies.push({result: await call(item.fn, item.args)}); i++;}
    }
    return replies;
  };
  const exchange = status.protocol === 2 ? async (calls, data, outputBytes = 0) => {
    const reply = await transport.exchange(calls.map(call =>
      ({offset: call.fn - live.sdk, args: args4(call.args)})), data, outputBytes);

    if (reply.output.length !== outputBytes)
      throw Error('Native exchange output was truncated');
    rpc.calls += calls.length;

    return {replies: reply.results.map(result => ({result: result32(result)})),
      output: reply.output};
  } : null;
  rpc.exchange = exchange;
  rpc.batchOutput = async (calls, outputBytes) => {
    if (exchange)
      return exchange(calls, Buffer.alloc(0), outputBytes);
    const reply = await transport.batch(calls.map(call =>
      ({offset: call.fn - live.sdk, args: args4(call.args)})), outputBytes);
    if (reply.output.length !== outputBytes)
      throw Error('Native batch output was truncated');
    rpc.calls += calls.length;
    return {replies: reply.results.map(result => ({result: result32(result)})),
      output: reply.output};
  };
  return rpc;
}

module.exports = {client, live};
