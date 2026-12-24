// Host-side batching and measurements for an already connected session.
const {performance} = require('node:perf_hooks');

function check(ok, message) { if (!ok) throw Error(message); }

function packPages(base, size, writes) {
  const bytes = Buffer.alloc(size);

  for (const item of writes) {
    const offset = item.address - base;

    item.bytes.copy(bytes, offset);
  }

  return bytes;
}

function install(s, live, bulk, transport = null) {
  if (s.metrics) return s;
  transport ||= require('../../shared/rpc.cjs');
  const rpc = s.rpc;
  const counters = {requests: 0, elapsedMs: 0, methods: {}};

  for (const name of Object.keys(rpc).filter(name => typeof rpc[name] === 'function')) {
    const original = rpc[name].bind(rpc);

    rpc[name] = async (...args) => {
      const started = performance.now();

      counters.requests++;
      counters.methods[name] = (counters.methods[name] || 0) + 1;

      try { return await original(...args); }
      finally {
        counters.elapsedMs += performance.now() - started;
      }
    };
  }

  s.metrics = counters;
  s.measure = async (stage, work) => {
    const started = performance.now(), requests = counters.requests;
    const rpcBefore = transport.counterSnapshot();
    let passed = false;

    try {
      const value = await work();

      passed = true;

      return value;
    }
    finally {
      const rpc = transport.counterDelta(rpcBefore, transport.counterSnapshot());

      await s.record({operation: 'timing', stage, passed,
        elapsedMs: performance.now() - started,
        requests: counters.requests - requests, rpc});
    }
  };

  s.rpcCounters = transport.counterSnapshot;
  s.rpcCounterDelta = transport.counterDelta;
  s.store64Many = async entries => {
    const store = require('../app/thread-code.json').functions.store64;
    const replies = await s.rpc.batch(entries.map(([address, value]) => ({
      fn: live.sdk + store.offset, args: [address, value, 0, 0],
    })));

    replies.forEach((reply, index) => check(reply.result === Number(
      BigInt.asUintN(32, BigInt(entries[index][0]))),
    'Bulk 64-bit store failed'));
  };

  // The caller must wait until every producer of these ranges is finished.
  s.readOwnedMany = async ranges => {
    const gatherSize = 0x10000, gather = s.base + s.bytes - gatherSize;
    const results = new Array(ranges.length);
    const batchCalls = s.rpc.maxBatchCalls || 32;
    let spans = [], offset = 0;
    const flush = async () => {
      if (!spans.length) return;
      let bytes;
      if (s.rpc.exchange && spans.length <= batchCalls &&
          offset <= s.rpc.maxOutputBytes) {
        const calls = spans.map(span => ({fn: live.sdk + 0x586fb0,
          args: [s.rpc.outputAddress + span.offset,
            span.source, span.bytes, 0]}));
        const exchanged = await s.rpc.exchange(calls, Buffer.alloc(0), offset);
        exchanged.replies.forEach((reply, index) => check(
          reply.result === Number(BigInt.asUintN(32,
            BigInt(s.rpc.outputAddress + spans[index].offset))),
        'Owned range gather failed'));
        bytes = exchanged.output;
      } else {
        for (let first = 0; first < spans.length; first += batchCalls) {
          await s.rpc.batch(spans.slice(first, first + batchCalls).map(span => ({
            fn: live.sdk + 0x586fb0,
            args: [span.destination, span.source, span.bytes],
          })));
        }
        bytes = await s.readOwned(gather, offset);
      }

      for (const span of spans)
        results[span.index] = Buffer.from(bytes.subarray(
          span.offset, span.offset + span.bytes));
      spans = [];
      offset = 0;
    };

    for (const [index, range] of ranges.entries()) {
      const overlapsGather = !s.rpc.exchange && range.address < gather + gatherSize &&
        range.address + range.bytes > gather;

      if (range.bytes > gatherSize || overlapsGather) {
        await flush();
        results[index] = await s.readOwned(range.address, range.bytes);
        continue;
      }

      if (offset + range.bytes > gatherSize) await flush();
      const span = {index, source: range.address,
        destination: gather + offset, bytes: range.bytes, offset};

      spans.push(span);
      offset += range.bytes;
    }

    await flush();

    return results;
  };

  // The allocation was already checked by initialize and remains owned until
  // cleanup. Avoid querying the same mapping before every small hash/result.
  const originalRead = s.read.bind(s);

  s.read = (address, bytes) => {
    if (s.base && Number.isSafeInteger(address) && Number.isInteger(bytes) && bytes > 0 && bytes <= 524288 &&
        address >= s.base && address + bytes <= s.base + s.bytes)
      return s.readOwned(address, bytes);

    return originalRead(address, bytes);
  };

  // Keep scalar stores for small words; use the existing authenticated upload
  // channel for buffers. This changes transport only, not their destinations.
  const originalWrite = s.write.bind(s);

  s.uploadThreshold = 512;
  s.write = (address, bytes) => {
    if (s.bulkUploads && bytes.length >= s.uploadThreshold && s.base &&
        address >= s.base && address + bytes.length <= s.base + s.bytes)
      return bulk.write(s, address, bytes);

    return originalWrite(address, bytes);
  };

  return s;
}

module.exports = {install, packPages};
