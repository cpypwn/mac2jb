// Variable-size original-SDK worker frames. All memory belongs to this Session.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {performance} = require('node:perf_hooks');
const {live, check} = require("./session.cjs");
const {nativeHash, nativeHashMany} = require("./filesystem.cjs");
const {code, SENTINEL} = require("./worker.cjs");
const {build} = require('../../shared/frames.cjs');
const {buildVMProgram, ROW_BYTES: VM_ROW_BYTES,
  FIELD: VM_FIELD, SENTINEL: VM_SENTINEL} =
  require('../../shared/vm-program.cjs');
const {buildVMFrame} = require('../../shared/vm-frame.cjs');
const {auditVMArena} = require('../../shared/vm-arena.cjs');
const functions = require('../../shared/sdk-functions.json');

function ownedRange(s, address, bytes, label) {
  check(Number.isSafeInteger(address) && Number.isInteger(bytes) && bytes >= 0 &&
    address >= s.base && address + bytes <= s.base + s.bytes,
  label + ' is outside the owned allocation');
}

function disjoint(left, leftBytes, right, rightBytes) {
  return left + leftBytes <= right || right + rightBytes <= left;
}

async function writeSparse(s, address, bytes) {
  check(Buffer.isBuffer(bytes), 'Sparse worker image must be a byte buffer');
  ownedRange(s, address, bytes.length, 'Sparse worker image');
  // start() has already cleared the whole allocation. Send only occupied
  // pages; the native hash below still checks every byte, including zeroes.
  let first = null;
  for (let offset = 0; offset <= bytes.length; offset += 4096) {
    const occupied = offset < bytes.length && bytes.subarray(offset, offset + 4096).some(Boolean);
    if (occupied && first === null) first = offset;
    if (!occupied && first !== null) {
      await s.write(address + first, bytes.subarray(first, offset));
      first = null;
    }
  }
}

async function writePackedPages(s, address, bytes) {
  check(Buffer.isBuffer(bytes), 'Packed worker image must be a byte buffer');
  ownedRange(s, address, bytes.length, 'Packed worker image');
  const spans = [], parts = [];
  let packedBytes = 0;
  for (let page = 0; page < bytes.length; page += 4096) {
    const source = bytes.subarray(page, Math.min(page + 4096, bytes.length));
    let first = 0;
    while (first < source.length && source[first] === 0) first++;
    if (first === source.length) continue;
    let end = source.length;
    while (end > first && source[end - 1] === 0) end--;
    first &= ~7;
    end = Math.min(source.length, (end + 7) & ~7);
    const part = source.subarray(first, end);
    spans.push({destination: address + page + first,
      sourceOffset: packedBytes, bytes: part.length});
    parts.push(part);
    packedBytes += part.length;
  }
  const stagingBytes = 0x10000;
  const staging = s.base + s.bytes - stagingBytes;
  check(packedBytes <= stagingBytes,
    'Packed worker image exceeds its upload staging area');
  check(disjoint(address, bytes.length, staging, stagingBytes),
    'Packed worker image overlaps its upload staging area');
  await s.call('memset', address, 0, bytes.length);
  await s.write(staging, Buffer.concat(parts, packedBytes));
  const batchCalls = s.rpc.maxBatchCalls || 32;
  for (let first = 0; first < spans.length; first += batchCalls) {
    const copied = await s.rpc.batch(spans.slice(first, first + batchCalls)
      .map(span => ({fn: live.sdk + code.memcpy.offset,
        args: [span.destination, staging + span.sourceOffset, span.bytes, 0]})));
    copied.forEach((reply, index) => check(reply.result === Number(BigInt.asUintN(32,
      BigInt(spans[first + index].destination))),
    'Packed image scatter copy failed'));
  }
  return {ranges: spans.length, uploadedBytes: packedBytes,
    imageBytes: bytes.length};
}

async function writePackedRanges(s, ranges) {
  const ordered = [...ranges].sort((left, right) => left.address - right.address);
  const stagingBytes = Math.max(0x10000, s.rpc.maxInputBytes || 0);
  const staging = s.base + s.bytes - stagingBytes;
  for (const [index, range] of ordered.entries()) {
    check(Buffer.isBuffer(range.bytes), 'Packed range must be a byte buffer');
    ownedRange(s, range.address, range.bytes.length, 'Packed range');
    check(disjoint(range.address, range.bytes.length, staging, stagingBytes),
      'Packed range overlaps its upload staging area');
    if (index) check(disjoint(ordered[index - 1].address,
      ordered[index - 1].bytes.length, range.address, range.bytes.length),
    'Packed upload ranges overlap');
  }
  const cleared = await s.rpc.batch(ordered.map(range => ({
    fn: live.sdk + functions.memset.offset,
    args: [range.address, 0, range.bytes.length, 0],
  })));

  cleared.forEach((reply, index) => check(reply.result === Number(
    BigInt.asUintN(32, BigInt(ordered[index].address))),
  'Packed range clear failed'));
  let pending = [], parts = [], pendingBytes = 0;
  let uploadedBytes = 0, copies = 0, chunks = 0;

  async function flush() {
    if (!pending.length) return;
    await s.write(staging, Buffer.concat(parts, pendingBytes));
    const copied = await s.rpc.batch(pending.map(span => ({
      fn: live.sdk + code.memcpy.offset,
      args: [span.destination, staging + span.sourceOffset, span.bytes, 0],
    })));

    copied.forEach((reply, index) => check(reply.result === Number(
      BigInt.asUintN(32, BigInt(pending[index].destination))),
    'Packed range scatter copy failed'));
    uploadedBytes += pendingBytes;
    copies += pending.length;
    chunks++;
    pending = [];
    parts = [];
    pendingBytes = 0;
  }

  for (const range of ordered) {
    for (let page = 0; page < range.bytes.length; page += 4096) {
      const source = range.bytes.subarray(page,
        Math.min(page + 4096, range.bytes.length));
      let first = 0;

      while (first < source.length && source[first] === 0) first++;
      if (first === source.length) continue;
      let end = source.length;

      while (end > first && source[end - 1] === 0) end--;
      first &= ~7;
      end = Math.min(source.length, (end + 7) & ~7);
      const part = source.subarray(first, end);

      if (pendingBytes + part.length > stagingBytes) await flush();
      pending.push({destination: range.address + page + first,
        sourceOffset: pendingBytes, bytes: part.length});
      parts.push(part);
      pendingBytes += part.length;
    }
  }
  await flush();

  return {ranges: ordered.length, copies, chunks, uploadedBytes,
    imageBytes: ordered.reduce((total, range) => total + range.bytes.length, 0)};
}

function compileLinear(s, base, limit, slot, calls, label) {
  const started = performance.now();
  check(base % 4096 === 0 && base >= s.base &&
    base + limit <= s.base + s.bytes,
  'Worker frame reservation is outside the owned allocation');
  check(slot % 8 === 0 && slot >= s.base && slot + 16 <= base,
    'Worker output slot overlaps its frame reservation');
  const {frame, proof} = build(base, live.sdk, calls, code);
  const preparationTiming = {compiledMs: performance.now() - started};
  check(frame.length === proof.bytes && frame.length <= limit, 'Worker frame exceeds reserved space');
  const frameSha256 = crypto.createHash('sha256').update(frame).digest('hex');
  const prepared = {label, base, slot, calls, ...proof, frameSha256};

  return {started, frame, proof, prepared, preparationTiming};
}

async function recordLinearPrepared(s, item) {
  const {prepared, proof, preparationTiming, started} = item;

  preparationTiming.preparedMs = performance.now() - started;
  prepared.preparationTiming = preparationTiming;
  await s.record({operation: 'workerPrepared', label: prepared.label,
    base: prepared.base, slot: prepared.slot, ...proof,
    frameSha256: prepared.frameSha256, preparationTiming});
  return prepared;
}

async function prepare(s, base, limit, slot, calls, label) {
  const item = compileLinear(s, base, limit, slot, calls, label);
  const {frame, prepared, preparationTiming, started} = item;

  // Only the hashed frame is reachable. Clearing the caller's larger reserved
  // capacity needlessly dominated compact-worker preparation.
  await s.call('memset', base, 0, frame.length);
  await writeSparse(s, base, frame);
  preparationTiming.uploadedMs = performance.now() - started;
  check(await nativeHash(s, base, frame.length) === prepared.frameSha256,
    'Full worker frame hash differs');
  preparationTiming.verifiedMs = performance.now() - started;
  return recordLinearPrepared(s, item);
}

async function prepareLinearAll(s, specifications) {
  const started = performance.now();
  const items = specifications.map(specification => compileLinear(s,
    specification.base, specification.limit, specification.slot,
    specification.calls, specification.label));
  const upload = await writePackedRanges(s, items.map(item => ({
    address: item.prepared.base, bytes: item.frame,
  })));
  const uploadedMs = performance.now() - started;
  const hashes = await nativeHashMany(s, items.map(item => ({
    buffer: item.prepared.base, count: item.frame.length,
  })));
  const verifiedMs = performance.now() - started;

  items.forEach((item, index) => {
    check(hashes[index] === item.prepared.frameSha256,
      'Full worker frame hash differs');
    Object.assign(item.preparationTiming,
      {uploadedMs, verifiedMs, bulkUpload: upload});
  });
  return Promise.all(items.map(item => recordLinearPrepared(s, item)));
}

async function start(s, base, limit, slot, calls, label, options) {
  const started = performance.now();
  const prepared = await prepare(s, base, limit, slot, calls, label);
  const beforeLaunch = performance.now();
  const worker = await launch(s, prepared, options);
  worker.preparationTiming = {...prepared.preparationTiming,
    threadLaunchMs: performance.now() - beforeLaunch,
    totalMs: performance.now() - started};
  return worker;
}

function compileVM(s, base, limit, slot,
  {program, stateBase, tableBase, auditFrame = false, frameOptions = {}}, label) {
  const started = performance.now();
  check(base % 4096 === 0 && base >= s.base &&
    base + limit <= s.base + s.bytes,
  'VM frame reservation is outside the owned allocation');
  check(slot % 8 === 0 && slot >= s.base && slot + 16 <= base,
    'VM output slot overlaps its frame reservation');
  const compiled = buildVMProgram({sdk: live.sdk, tableBase, stateBase, program, code});
  const built = buildVMFrame(base, live.sdk, compiled, code, frameOptions);
  const preparationTiming = {compiledMs: performance.now() - started};
  const ranges = [
    {name: 'frame', address: base, bytes: built.frame.length},
    {name: 'state', address: stateBase, bytes: built.state.length},
    {name: 'table', address: tableBase, bytes: built.image.length},
  ];
  for (const range of ranges)
    check(range.address >= s.base && range.address + range.bytes <= s.base + s.bytes,
      'VM ' + range.name + ' is outside the owned allocation');
  for (let left = 0; left < ranges.length; left++) for (let right = left + 1; right < ranges.length; right++)
    check(ranges[left].address + ranges[left].bytes <= ranges[right].address ||
      ranges[right].address + ranges[right].bytes <= ranges[left].address,
    'VM worker ranges overlap');
  check(built.frame.length <= limit, 'VM worker frame exceeds reserved space');
  const runtimeProof = auditFrame ? built.proof : {
    kind: built.proof.kind, architecture: built.proof.architecture,
    bytes: built.proof.bytes,
    runtimeBase: built.proof.runtimeBase, runtimeBytes: built.proof.runtimeBytes,
    runtime: built.proof.runtime,
    tableBase: built.proof.tableBase, tableBytes: built.proof.tableBytes,
    stateBase: built.proof.stateBase, stateBytes: built.proof.stateBytes,
    rows: built.proof.rows, instructions: built.proof.instructions,
    reusableBlocks: built.proof.reusableBlocks, directBlocks: built.proof.directBlocks,
    synchronousReturn: built.proof.synchronousReturn,
    terminals: built.proof.terminals, terminalRows: built.proof.terminalRows,
    counters: built.proof.counters, userStateBytes: built.proof.userStateBytes,
    rowMetadata: Object.values(built.proof.blocks).map(({row, scope, op}) =>
      ({row, scope, op})),
  };
  const prepared = {label, base, slot, controlFlow: 'vm', bytes: built.frame.length,
    entryContext: built.proof.entryContext,
    startResultOffset: built.proof.startResultAddress - base,
    resultOffset: built.proof.startResultAddress - base,
    vm: runtimeProof, auditFrame,
    frameSha256: built.proof.frameSha256, imageSha256: built.proof.imageSha256,
    stateSha256: built.proof.stateSha256};

  return {started, built, ranges, prepared, preparationTiming};
}

async function recordVMPrepared(s, item) {
  const {built, prepared, preparationTiming, started} = item;

  preparationTiming.preparedMs = performance.now() - started;
  prepared.preparationTiming = preparationTiming;
  await s.record({operation: 'vmWorkerPrepared', label: prepared.label,
    base: prepared.base, slot: prepared.slot,
    entryContext: built.proof.entryContext,
    kind: built.proof.kind, architecture: built.proof.architecture,
    bytes: built.proof.bytes, rows: built.proof.rows,
    instructions: built.proof.instructions, reusableBlocks: built.proof.reusableBlocks,
    directBlocks: built.proof.directBlocks,
    arenaBytes: built.proof.arena.bytes,
    islandBytes: built.proof.arena.layout.islandBytes,
    oneShotBytes: built.proof.arena.layout.oneShotBytes,
    stacklessBytes: built.proof.arena.layout.stacklessBytes,
    templateBytes: built.proof.arena.layout.templateBytes,
    tableBytes: built.proof.tableBytes, stateBytes: built.proof.stateBytes,
    frameSha256: built.proof.frameSha256,
    imageSha256: built.proof.imageSha256, stateSha256: built.proof.stateSha256,
    preparationTiming});

  return prepared;
}

async function prepareVM(s, base, limit, slot, options, label) {
  const item = compileVM(s, base, limit, slot, options, label);
  const {built, ranges, preparationTiming, started} = item;

  await s.call('memset', base, 0, built.frame.length);
  await writeSparse(s, base, built.frame);
  await s.write(options.stateBase, built.state);
  await s.write(options.tableBase, built.image);
  preparationTiming.uploadedMs = performance.now() - started;
  if (options.verify !== false) {
    const expected = [built.proof.frameSha256, built.proof.stateSha256,
      built.proof.imageSha256];
    const observed = await nativeHashMany(s, ranges.map((range, index) => ({
      buffer: range.address, count: range.bytes, expected: expected[index],
    })));
    ranges.forEach((range, index) => check(observed[index] === expected[index],
      'VM ' + range.name + ' hash differs'));
  }
  preparationTiming.verifiedMs = performance.now() - started;

  return recordVMPrepared(s, item);
}

async function prepareVMAll(s, specifications, options = {}) {
  const started = performance.now();
  const items = specifications.map(specification => compileVM(s,
    specification.base, specification.limit, specification.slot,
    specification.options, specification.label));
  const ranges = [
    ...(options.ranges || []),
    ...items.flatMap(item => [
    {address: item.ranges[0].address, bytes: item.built.frame},
    {address: item.ranges[1].address, bytes: item.built.state},
    {address: item.ranges[2].address, bytes: item.built.image},
    ]),
  ];
  const upload = await writePackedRanges(s, ranges);
  const uploadedMs = performance.now() - started;

  for (const item of items) {
    item.preparationTiming.uploadedMs = uploadedMs;
    item.preparationTiming.verifiedMs = uploadedMs;
    item.preparationTiming.bulkUpload = upload;
  }

  return Promise.all(items.map(item => recordVMPrepared(s, item)));
}

async function startVM(s, base, limit, slot, options, label) {
  const prepared = await prepareVM(s, base, limit, slot, options, label);
  const beforeLaunch = performance.now();
  const worker = await launch(s, prepared);
  worker.preparationTiming = {...prepared.preparationTiming,
    threadLaunchMs: performance.now() - beforeLaunch,
    totalMs: prepared.preparationTiming.preparedMs +
      (performance.now() - beforeLaunch)};
  return worker;
}

async function launchVM(s, prepared) {
  check(prepared?.controlFlow === 'vm' && !prepared.thread &&
    prepared.vm?.kind === 'vm-frame',
  'VM launch requires a prepared VM worker');
  return launch(s, prepared);
}

async function verifyVMAll(s, workers) {
  check(workers.length > 0 && workers.every(worker =>
    worker.controlFlow === 'vm' && !worker.thread &&
    worker.vm?.kind === 'vm-frame'),
  'Bulk VM verification requires prepared VM workers');
  const ranges = workers.flatMap(worker => [
    {buffer: worker.base, count: worker.vm.bytes,
      expected: worker.frameSha256, label: 'core frame'},
    {buffer: worker.vm.stateBase, count: worker.vm.stateBytes,
      expected: worker.stateSha256, label: 'initial state'},
    {buffer: worker.vm.tableBase, count: worker.vm.tableBytes,
      expected: worker.imageSha256, label: 'instruction image'},
  ]);
  const hashes = await nativeHashMany(s, ranges);
  ranges.forEach((range, index) => check(hashes[index] === range.expected,
    'VM ' + range.label + ' hash differs'));
  return workers;
}

async function launchPreparedAll(s, prepared) {
  check(prepared.length > 0 && prepared.every(worker => {
    const entry = worker.entryContext ?? worker.base;
    return !worker.thread && ['linear', 'vm'].includes(worker.controlFlow) &&
      Number.isSafeInteger(entry) && entry % 8 === 0 &&
      entry >= worker.base && entry + 0xb0 <= worker.base + worker.bytes;
  }), 'Bulk launch requires prepared workers with in-frame entry contexts');
  const slotAddresses = prepared.map(worker => worker.slot)
    .sort((left, right) => left - right);
  const slotRanges = [];

  for (const slot of slotAddresses) {
    const previous = slotRanges.at(-1);

    check(!previous || slot >= previous.end,
      'Bulk worker output slots overlap');
    if (previous && slot === previous.end) previous.end += 16;
    else slotRanges.push({start: slot, end: slot + 16});
  }
  await Promise.all(slotRanges.map(range =>
    s.write(range.start, Buffer.alloc(range.end - range.start))));
  const pending = prepared.map(worker => worker.label + ':creating');
  for (const label of pending) s.threads.add(label);
  const createCalls = prepared.map(worker => ({
    fn: live.sdk + code.create.offset,
    args: [worker.slot, 0, live.sdk + code.longjmp.offset,
      worker.entryContext ?? worker.base],
  }));
  const captureCalls = prepared.flatMap((worker, index) => [
    {fn: live.sdk + code.memcpy.offset,
      args: [s.rpc.outputAddress + index * 24, worker.slot, 16, 0]},
    {fn: live.sdk + code.memcpy.offset,
      args: [s.rpc.outputAddress + index * 24 + 16, worker.base +
        (worker.startResultOffset ?? worker.resultOffset), 8, 0]},
  ]);
  const launched = await s.rpc.batchOutput(
    [...createCalls, ...captureCalls], prepared.length * 24);
  const created = launched.replies.slice(0, prepared.length);
  const slots = launched.output, errors = [], workers = [];
  for (let index = 0; index < prepared.length; index++) {
    const worker = prepared[index], result = created[index].result;
    if (result) {
      s.threads.delete(pending[index]);
      errors.push(worker.label + ' pthread_create failed: ' + result);
      continue;
    }
    const thread = Number(slots.readBigUInt64LE(index * 24));
    if (!Number.isSafeInteger(thread) || thread <= 0 || thread >= 2 ** 39 || thread % 8) {
      errors.push(worker.label + ' returned an invalid worker pointer');
      continue;
    }
    s.threads.delete(pending[index]);
    s.threads.add(thread);
    Object.assign(worker, {thread, joined: false});
    workers.push(worker);
    if (slots.readBigUInt64LE(index * 24 + 16) !== SENTINEL)
      errors.push(worker.label + ' passed its start gate');
    await s.record({operation: 'workerStarted', label: worker.label,
      thread, base: worker.base, entryContext: worker.entryContext, bulk: true});
  }
  check(!errors.length, errors.join('; '));
  return workers;
}

async function launchVMAll(s, prepared) {
  check(prepared.every(worker => worker.controlFlow === 'vm'),
    'Bulk VM launch received a different worker type');
  return launchPreparedAll(s, prepared);
}

function requireActiveWorker(s, worker, controlFlow) {
  check(worker?.controlFlow === controlFlow && !worker.joined &&
    s.threads.has(worker.thread),
  'Native worker is not active under the requested control flow');
}

async function launch(s, prepared, {allowEarlyCompletion = false} = {}) {
  const {label, base, slot} = prepared;
  const entryContext = prepared.entryContext ?? base;
  check(!prepared.thread && ['linear', 'vm'].includes(prepared.controlFlow) &&
    Number.isSafeInteger(entryContext) && entryContext % 8 === 0 &&
    entryContext >= base && entryContext + 0xb0 <= base + prepared.bytes,
  'Worker entry context is outside its prepared frame');
  await s.write(slot, Buffer.alloc(16));
  const pending = label + ':creating';
  s.threads.add(pending);
  const result = await s.rpc.call4(live.sdk + code.create.offset, slot, 0,
    live.sdk + code.longjmp.offset, entryContext);
  if (result) s.threads.delete(pending);
  check(!result, 'pthread_create failed: ' + result);
  const thread = Number((await s.readOwned(slot, 8)).readBigUInt64LE());
  check(Number.isSafeInteger(thread) && thread > 0 && thread < 2 ** 39 && thread % 8 === 0, 'Invalid worker pointer');
  s.threads.delete(pending); s.threads.add(thread);
  const worker = {...prepared, thread, joined: false};
  const sentinelOffset = worker.startResultOffset ?? worker.resultOffset;
  const completedBeforeReturn =
    (await s.readOwned(base + sentinelOffset, 8)).readBigUInt64LE() !== SENTINEL;
  check(allowEarlyCompletion || !completedBeforeReturn,
    'Worker passed its start gate');
  if (completedBeforeReturn) worker.completedBeforeReturn = true;
  await s.record({operation: 'workerStarted', label, thread, base, entryContext});
  return worker;
}

async function join(s, worker, timeoutMs = 15000) {
  requireActiveWorker(s, worker, 'linear');
  const until = Date.now() + timeoutMs;
  let finished;
  do {
    finished = await s.rpc.call3(live.sdk + code.tryWait.offset, worker.thread, 0, 0);
    check(finished === 0 || finished === 1, 'Unexpected thread state');
    if (finished) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (Date.now() < until);
  check(finished, 'Native batch did not terminate; resources retained');
  return joinFinished(s, worker);
}

async function joinFinished(s, worker) {
  requireActiveWorker(s, worker, 'linear');
  const raw = await s.readOwned(worker.base + worker.resultOffsets[0], worker.resultOffsets.length * 8);
  const values = worker.resultOffsets.map((_, i) => raw.readBigUInt64LE(i * 8));
  check(values.every(value => value !== SENTINEL), 'Native batch did not store every result');
  check(!await s.rpc.call3(live.sdk + code.join.offset, worker.thread, worker.slot + 8, 0), 'pthread_join failed');
  s.threads.delete(worker.thread);
  worker.joined = true;
  check((await s.readOwned(worker.slot + 8, 8)).readBigUInt64LE() === values.at(-1), 'Thread exit result differs');
  worker.results = worker.logicalResultIndices.map(i => values[i]);
  await s.record({operation: 'workerJoined', label: worker.label, thread: worker.thread,
    values: worker.results.map(String), nativeCalls: values.length});
  return worker.results;
}

async function inspectVM(s, worker, options = {}) {
  check(worker?.controlFlow === 'vm' && worker.vm?.kind === 'vm-frame',
    'VM inspection requires VM worker evidence');
  const {exitResult, operation = 'vmExecutionCompleted',
    image: suppliedImage = null, state: suppliedState = null,
    core: suppliedCore = null} = options;
  const proof = worker.vm;
  let image = suppliedImage;
  if (image) check(Buffer.isBuffer(image) && image.length === proof.tableBytes,
    'Supplied VM image does not match its proof');
  if (!image) {
    const imageParts = [];
    for (let offset = 0; offset < proof.tableBytes; offset += 524288)
      imageParts.push(await s.readOwned(proof.tableBase + offset,
        Math.min(524288, proof.tableBytes - offset)));
    image = Buffer.concat(imageParts, proof.tableBytes);
  }
  const completedTerminals = Object.entries(proof.terminalRows)
    .filter(([, row]) => image.readBigUInt64LE(row * VM_ROW_BYTES + VM_FIELD.result) !== VM_SENTINEL);
  check(completedTerminals.length === 1,
    'VM worker must execute exactly one terminal');
  const terminalId = Number(completedTerminals[0][0]);
  const terminal = proof.terminals[terminalId], terminalRow = completedTerminals[0][1];
  check(Number.isInteger(terminalId) && terminalId >= 0 && terminalId < proof.terminals.length &&
    Number.isInteger(terminalRow) && terminalRow >= 0 && terminalRow < proof.rows,
  'VM terminal identity is invalid');
  const result = image.readBigUInt64LE(terminalRow * VM_ROW_BYTES + VM_FIELD.result);
  check(result !== VM_SENTINEL, 'VM terminal call did not store its result');
  const normalized = Buffer.from(image);
  const rowResults = [];
  for (let index = 0; index < proof.rows; index++)
    {
      const at = index * VM_ROW_BYTES;
      const value = image.readBigUInt64LE(at + VM_FIELD.result);
      if (value !== VM_SENTINEL) rowResults.push({index,
        opcode: Number(image.readBigUInt64LE(at + VM_FIELD.opcode)), value: value.toString()});
      normalized.writeBigUInt64LE(VM_SENTINEL, at + VM_FIELD.result);
    }
  const rowEvidence = Buffer.alloc(rowResults.length * 16);
  rowResults.forEach((item, index) => {
    rowEvidence.writeUInt32LE(item.index, index * 16);
    rowEvidence.writeUInt32LE(item.opcode, index * 16 + 4);
    rowEvidence.writeBigUInt64LE(BigInt(item.value), index * 16 + 8);
  });
  const rowResultSha256 = crypto.createHash('sha256').update(rowEvidence).digest('hex');
  check(crypto.createHash('sha256').update(normalized).digest('hex') === worker.imageSha256,
    'VM instruction fields outside result slots changed');
  let state = suppliedState;
  if (state) check(Buffer.isBuffer(state) && state.length === proof.stateBytes,
    'Supplied VM state does not match its proof');
  if (!state) state = proof.stateBytes ?
    await s.readOwned(proof.stateBase, proof.stateBytes) : Buffer.alloc(0);
  const visits = {};
  for (const counter of proof.counters) {
    const remaining = state.readBigUInt64LE(counter.offset);
    const exhaustedCounter = terminal === '$exhausted' && remaining === 0xffffffffffffffffn;
    check(exhaustedCounter || remaining <= BigInt(counter.initial),
      'VM visit counter increased unexpectedly');
    visits[counter.label] = exhaustedCounter ? counter.initial :
      counter.initial - Number(remaining);
  }
  let reusableAudit = null, reusableAuditValid = true, auditCapture = null;
  if (worker.auditFrame) {
    let core = suppliedCore;
    if (core) check(Buffer.isBuffer(core) && core.length === proof.bytes,
      'Supplied VM core does not match its proof');
    if (!core) {
      const parts = [];
      for (let offset = 0; offset < proof.bytes; offset += 524288)
        parts.push(await s.readOwned(worker.base + offset,
          Math.min(524288, proof.bytes - offset)));
      core = Buffer.concat(parts, proof.bytes);
    }
    reusableAudit = {combinedArena: auditVMArena(core, proof.arena)};
    reusableAuditValid = reusableAudit.combinedArena.immutableMatches &&
      reusableAudit.combinedArena.templatesMatch;
    if (!reusableAuditValid) {
      auditCapture = path.join(__dirname, worker.label + '-vm-core-after.bin');
      await fs.writeFile(auditCapture, core, {flag: 'wx', mode: 0o600});
    }
    await s.record({operation: 'vmReusableAudit', label: worker.label,
      thread: worker.thread || null, valid: reusableAuditValid, capture: auditCapture,
      audit: reusableAudit});
  }
  if (exitResult !== undefined)
    check(exitResult === result, 'VM thread exit result differs');
  worker.terminal = terminal;
  worker.exhaustedRun = terminal === '$exhausted';
  for (const name of proof.terminals)
    if (name !== '$exhausted' && visits[name] === undefined) visits[name] = 0;
  if (!worker.exhaustedRun) visits[terminal] = 1;
  worker.visits = visits;
  worker.results = [result];
  worker.stateHex = state.subarray(0, proof.userStateBytes).toString('hex');
  await s.record({operation, label: worker.label,
    thread: worker.thread || null, terminal, exhausted: worker.exhaustedRun,
    visits, result: result.toString(), stateHex: worker.stateHex,
    rowResultCount: rowResults.length, rowResultSha256,
    reusableAudit, reusableAuditValid, auditCapture});
  check(reusableAuditValid,
    'VM audit found an unexpected reusable-frame mutation');
  return {terminal, exhausted: worker.exhaustedRun, visits, result,
    stateHex: worker.stateHex, rowResults, rowResultSha256, reusableAudit};
}

async function joinVM(s, worker, timeoutMs = 15000) {
  requireActiveWorker(s, worker, 'vm');
  const until = Date.now() + timeoutMs;
  let finished;
  do {
    finished = await s.rpc.call3(live.sdk + code.tryWait.offset, worker.thread, 0, 0);
    check(finished === 0 || finished === 1, 'Unexpected VM worker state');
    if (finished) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (Date.now() < until);
  check(finished, 'Bounded VM worker did not terminate; resources retained');
  return joinVMFinished(s, worker);
}

async function joinVMFinished(s, worker) {
  requireActiveWorker(s, worker, 'vm');
  check(!await s.rpc.call3(live.sdk + code.join.offset, worker.thread, worker.slot + 8, 0),
    'pthread_join failed');
  s.threads.delete(worker.thread);
  worker.joined = true;
  const exitResult = (await s.readOwned(worker.slot + 8, 8)).readBigUInt64LE();
  return inspectVM(s, worker, {exitResult, operation: 'vmWorkerJoined'});
}

async function joinVMAll(s, workers, timeoutMs = 15000) {
  workers.forEach(worker => requireActiveWorker(s, worker, 'vm'));
  const until = Date.now() + timeoutMs;
  for (;;) {
    const states = await s.rpc.batch(workers.map(worker => ({
      fn: live.sdk + code.tryWait.offset, args: [worker.thread, 0, 0]})));
    check(states.every(item => item.result === 0 || item.result === 1),
      'Unexpected VM worker state');
    if (states.every(item => item.result === 1)) break;
    check(Date.now() < until, 'Bounded VM workers did not terminate; resources retained');
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  const joined = await s.rpc.batch(workers.map(worker => ({
    fn: live.sdk + code.join.offset, args: [worker.thread, worker.slot + 8, 0]})));
  check(joined.every(item => item.result === 0), 'Bulk VM pthread_join failed');
  for (const worker of workers) {
    s.threads.delete(worker.thread);
    worker.joined = true;
  }

  const compact = await s.readOwnedMany(workers.flatMap(worker => [
    {address: worker.slot + 8, bytes: 8},
    {address: worker.vm.tableBase, bytes: worker.vm.tableBytes},
    ...(worker.vm.stateBytes ? [{address: worker.vm.stateBase,
      bytes: worker.vm.stateBytes}] : []),
  ]));
  let compactIndex = 0;
  const evidence = [];
  for (const worker of workers) {
    const exitResult = compact[compactIndex++].readBigUInt64LE();
    const image = compact[compactIndex++];
    const state = worker.vm.stateBytes ? compact[compactIndex++] : Buffer.alloc(0);
    const core = worker.auditFrame ? await s.readOwned(worker.base, worker.vm.bytes) : null;
    evidence.push({worker, exitResult, image, state, core});
  }
  const results = [];
  for (const item of evidence)
    results.push(await inspectVM(s, item.worker, {...item,
      operation: 'vmWorkerJoined'}));
  return results;
}

module.exports = {start, prepareLinearAll, launch,
  prepareVM, prepareVMAll, startVM, launchVM,
  writeSparse, writePackedPages, writePackedRanges, verifyVMAll, launchVMAll,
  join, joinFinished, inspectVM,
  joinVM, joinVMFinished, joinVMAll};
