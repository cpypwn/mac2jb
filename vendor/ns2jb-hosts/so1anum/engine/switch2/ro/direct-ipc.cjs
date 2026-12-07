// Short post-launch IPC does not need a disposable pthread/ROP frame. Stage
// packets execute as one native RPC batch and retain a pending journal until
// every response has been gathered and attributed.
const {packet, response} = require('../../shared/ipc.cjs');
const functions = require('../../shared/sdk-functions.json');
const {count} = require('./activity.cjs');
const check = (ok, message) => {if (!ok) throw Error(message);};

async function exchange(context, state, kind, handle, packets) {
  const {s, live, save} = context;
  const base = s.base + 0x100000, image = Buffer.alloc(packets.length * 0x1000);
  packets.forEach((bytes, index) => {
    bytes.copy(image, index * 0x1000);
  });
  state.directIpc = {kind, handle, packets: packets.length,
    started: new Date().toISOString(), pending: true};
  await save();
  try {
    await s.write(base, image);
    const calls = packets.map((_, index) => ({fn: live.sdk + functions.send.offset,
      args: [base + index * 0x1000, 0x1000, handle, 0]}));
    const transports = await s.rpc.batch(calls);
    check(Array.isArray(transports) && transports.length === packets.length,
      'Direct native IPC returned the wrong transport count');
    const ranges = packets.map((_, index) =>
      ({address: base + index * 0x1000, bytes: 0x100}));
    const raws = s.readOwnedMany ? await s.readOwnedMany(ranges) : [];
    if (!s.readOwnedMany)
      for (const range of ranges) raws.push(await s.readOwned(range.address, range.bytes));
    const results = raws.map((raw, index) => {
      const transport = Number(transports[index].result);
      if (transport) return {transport, raw: raw.toString('hex')};
      const parsed = response(raw);
      const kernelPid = raw.readUInt32LE(4) >>> 31 && raw.readUInt32LE(8) & 1 ?
        raw.readBigUInt64LE(12).toString() : null;
      for (const child of [...parsed.copies, ...parsed.moves]) s.handles.add(child);
      return {...parsed, kernelPid, data: parsed.data.toString('hex'), raw: raw.toString('hex')};
    });
    const completed = state.directIpc = {...state.directIpc, pending: false,
      finished: new Date().toISOString(),
      transports: results.map(result => result.transport || 0)};
    delete state.directIpc;
    count(state, kind);
    try { await save(); }
    catch (error) {
      state.activity[kind]--;
      state.directIpc = completed;
      throw error;
    }
    return results;
  } catch (error) {
    state.directIpc = {...state.directIpc, error: error.stack};
    await save();
    throw error;
  }
}

async function processRequest(context, state, request) {
  const handle = Number(request.handle), id = Number(request.id);
  const input = Buffer.from(request.hex, 'hex');
  const target = Number(request.processHandle);
  return (await exchange(context, state, 'process', handle,
    [packet(id, input, {pid: true, copies: [target]})]))[0];
}

async function notifier(context, state, request) {
  const handle = Number(request.handle), candidates = request.candidates;
  const values = candidates || [null];
  const packets = values.map(value => {
    const input = Buffer.alloc(value === null ? 0 : 4);
    if (value !== null) input.writeUInt32LE(value);
    return packet(0, input);
  });
  const results = await exchange(context, state, 'notifier', handle, packets);
  for (const result of results) for (const child of [...(result.copies || []), ...(result.moves || [])])
    state.events.push({handle: child, operation: 'direct-notifier'});
  await context.save();
  return results;
}

async function roProbe(context, state, request) {
  const handle = Number(request.handle), challenges = request.challenges;
  const results = await exchange(context, state, 'ro-probe', handle,
    challenges.map(hex => packet(0x524f0001, Buffer.from(hex, 'hex'))));
  return {failure: 0, responses: results};
}

module.exports = {packet, exchange, processRequest, notifier, roProbe};
