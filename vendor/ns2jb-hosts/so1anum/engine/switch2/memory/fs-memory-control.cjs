// Bootstrap read endpoint, replaced by retained-object memory after promotion.
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const {check, u64} = require("./session.cjs");
const {StopRequested} = require("./run-control.cjs");
const {MIN_FS_ADDRESS, FS_ADDRESS_LIMIT} = require('./address-range.cjs');
const {endpoint, isFileSocket} = require('../../shared/local-endpoint.cjs');
const {attachCaptureBytes} = require('./capture-bytes.cjs');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

async function serve(context) {
  const {s, live, report, file, label, save, storageSize,
    candidateHandle} = context;
  const runControl = context.runControl;
  const bulk = require(path.join(__dirname, '../app/bulk-transfer.cjs'));
  const activePlan = context.initialPlan;
  let busy = false, serial = 0;
  const knownRanges = [[activePlan.target, activePlan.target + 0x4000]];
  const cycle = report.cacheAddress.bucketPeriod || 0x500000;
  const socketPath = endpoint(runControl.state.directory);
  const state = report.memoryControl = {socketPath, ready: false, session: live.session,
    phase: 'bootstrap', steadyStateReliable: false, operations: []};
  const retires = command => command === 'retire' || command === 'retire-handoff';
  if (context.nativeJournal) state.nativeJournal = context.nativeJournal;
  const describePlan = plan => ({target: plan.target, base: plan.base, entryOffset: plan.entryOffset,
    readOffset: plan.readOffset, addressBias: plan.addressBias, encoding: plan.encoding,
    header: plan.bytes.toString('hex'), headerFormat: plan.headerFormat || 'original'});
  state.plan = describePlan(activePlan);

  function rememberRange(address, length) {
    knownRanges.push([address, address + length]);
    knownRanges.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < knownRanges.length;) {
      const previous = knownRanges[i - 1], current = knownRanges[i];
      if (current[0] <= previous[1]) {
        previous[1] = Math.max(previous[1], current[1]);
        knownRanges.splice(i, 1);
      } else i++;
    }
  }

  function select(address, length) {
    check(Number.isSafeInteger(address) && address >= MIN_FS_ADDRESS &&
      address + length < FS_ADDRESS_LIMIT,
    'Memory address is outside the qualified width');
    const offset = address - activePlan.addressBias;
    const aligned = Math.floor(offset / 0x4000) * 0x4000;
    check(offset >= 0 && BigInt(aligned) >= BigInt(activePlan.entryOffset) &&
      offset + length <= storageSize && aligned % cycle === 0,
    'Memory address is outside the captured bootstrap window');
    return offset;
  }

  async function readBlock(address, length) {
    const offset = select(address, length);
    const output = s.base + 0xa00000;
    state.nativeRequest = {stage: 'poison', address, offset, length};
    await save();
    await s.call('memset', output, 0xa5, length);
    state.nativeRequest.stage = 'ipc';
    await save();
    const reply = await s.ipc('Read bounded FS memory window', candidateHandle, 0,
      Buffer.concat([u64(offset), u64(length)]),
      {receive: [{address: output, size: length, mode: 1}]});
    state.nativeRequest.stage = 'download';
    state.nativeRequest.result = reply.canonicalResult;
    await save();
    const bytes = length > 0x8000 ?
      await bulk.read(s, output, length) : await s.readOwned(output, length);
    if (reply.result) {
      const failedFile = path.join(__dirname,
        label + '-failed-read-' + Date.now() + '.bin');
      await fs.writeFile(failedFile, bytes, {mode: 0o600});
      state.failedRead = {address, offset, length,
        result: reply.canonicalResult, rawResult: reply.result,
        outputFile: failedFile,
        changedBytes: bytes.reduce((count, byte) => count + (byte !== 0xa5), 0)};
      await save();
      throw Object.assign(
        Error('FS memory read returned 0x' + reply.canonicalResult.toString(16)),
        {nativeResult: reply.canonicalResult});
    }
    delete state.nativeRequest;
    rememberRange(address, length);
    return bytes;
  }

  async function read(address, length) {
    check(Number.isInteger(length) && length > 0 && length <= 0x600000, 'Read length must be 1..6 MiB');
    // Stay below the observed large-read failure. With a qualified smaller
    // period, each chunk starts in the same cache bucket as the previous one.
    const step = cycle <= 0x40000 ? Math.floor(0x40000 / cycle) * cycle : 0x40000;
    const parts = [];
    try {
      for (let at = 0; at < length;) {
        const current = address + at;
        const offset = current - activePlan.addressBias;
        const start = Math.floor(offset / cycle) * cycle;
        const prefix = offset - start;
        // Read an overlapping qualified window when the requested address is
        // in another bucket. Slice locally instead of rebuilding the header.
        const direct = Math.floor(offset / 0x4000) * 0x4000 % cycle === 0;
        const prefixKnown = knownRanges.some(([begin, end]) => begin <= current - prefix && current <= end);
        const overlap = !direct && prefixKnown && cycle <= 0x40000 &&
          start >= 0 && BigInt(start) >= BigInt(activePlan.entryOffset) && start + cycle <= storageSize;
        const size = Math.min(overlap ? cycle - prefix : step, length - at);
        const bytes = await readBlock(overlap ? current - prefix : current, overlap ? prefix + size : size);
        parts.push(overlap ? bytes.subarray(prefix) : bytes);
        at += size;
      }
    } catch (error) {
      if (parts.length) {
        const bytes = Buffer.concat(parts);
        const outputFile = path.join(__dirname, label + '-memory-' + serial + '-partial-' + Date.now() + '.bin');
        await fs.writeFile(outputFile, bytes, {mode: 0o600});
        state.partialRead = {operation: serial, address, length: bytes.length, outputFile, sha256: hash(bytes)};
        await save();
      }
      throw error;
    }
    return Buffer.concat(parts);
  }

  async function dispatch(request) {
    if (request.command === 'info' && report.retainedMemory?.promoted)
      return require("../retained/retained-memory.cjs").dispatch(context, request);
    if (request.command === 'info') return {ready: state.ready, session: live.session, report: file, plan: state.plan, bucketPeriod: cycle,
      phase: state.phase, steadyStateReliable: state.steadyStateReliable,
      lastError: state.error || null,
      readVerified: report.cacheAddress.readVerified, writeVerified: report.cacheAddress.writeVerified};
    if (request.command?.startsWith('retained-') || report.retainedMemory?.ready)
      return require("../retained/retained-memory.cjs").dispatch(context, request);
    if (request.command === 'retire') return {retiring: true};
    if (typeof request.command === 'string' && request.command.startsWith('root-'))
      return require("./fs-root-control.cjs").dispatch(context, request);
    check(request.command === 'read', 'Unknown memory command');
    const address = Number(request.address);
    const entry = {id: ++serial, at: new Date().toISOString(),
      command: request.command, address, length: Number(request.length)};
    state.operations.push(entry);
    state.currentOperation = serial;
    await save();
    const bytes = await read(address, entry.length);
    entry.length = bytes.length;
    entry.outputFile = path.join(__dirname, label + '-memory-' + serial + '.bin');
    await fs.writeFile(entry.outputFile, bytes, {mode: 0o600});
    entry.sha256 = hash(bytes);
    entry.first64Hex = bytes.subarray(0, 64).toString('hex');
    attachCaptureBytes(entry, bytes);
    delete state.currentOperation;
    await save();
    return entry;
  }

  async function directRequest(request) {
    check(request && typeof request === 'object',
      'Memory controller request is invalid');
    check(!retiring, 'Memory controller is retiring');
    check(!busy, 'Another memory request is active');
    busy = true;
    const previousCaptureFiles = context.captureFiles;
    context.captureFiles = false;

    try {
      const controlled = runControl &&
        !['info', 'retire', 'retire-handoff'].includes(request.command);

      if (controlled) runControl.beginRequest('memory ' + request.command);
      const result = await dispatch(request);
      if (controlled) runControl.endRequest('memory ' + request.command);
      if (retires(request.command)) {
        server.close();
        finish();
      }

      return result;
    } catch (error) {
      if (error instanceof StopRequested) {
        server.close();
        finish();

        throw error;
      }
      state.error = error.stack;
      const entry = state.operations.find(item =>
        item.id === state.currentOperation);

      if (entry) entry.error = error.message;
      delete state.currentOperation;
      const unsafe = state.pending || !await s.ready();

      await save();
      if (unsafe) {
        server.close();
        fail(error);
      }

      throw error;
    } finally {
      context.captureFiles = previousCaptureFiles;
      busy = false;
      if (retiring) {
        server.close();
        finish();
      }
    }
  }

  let finish, fail, retiring = false;
  const done = new Promise((resolve, reject) => {finish = resolve; fail = reject;});
  const server = net.createServer(socket => {
    let text = '', handled = false;
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('data', async chunk => {
      if (handled) return;
      text += chunk;
      if (text.length > 0x100000) {handled = true; socket.end('{"error":"Request too large"}\n'); return;}
      if (!text.includes('\n')) return;
      handled = true;
      if (retiring) {socket.end('{"error":"Runner is retiring"}\n'); return;}
      if (busy) {socket.end('{"error":"Another memory request is active"}\n'); return;}
      busy = true;
      const previousCaptureFiles = context.captureFiles;
      context.captureFiles = true;
      try {
        const request = JSON.parse(text.slice(0, text.indexOf('\n')));
        const controlled = runControl &&
          !['info', 'retire', 'retire-handoff'].includes(request.command);
        // Each mutating retained command owns its preimage/pending journal and
        // saves it before touching native state. Keep the stop boundary here,
        // but do not rewrite the complete acquisition report three additional
        // times around every local controller request.
        if (controlled) runControl.beginRequest('memory ' + request.command);
        const result = await dispatch(request);
        if (controlled) runControl.endRequest('memory ' + request.command);
        busy = false;
        socket.end(JSON.stringify(result) + '\n');
        if (retires(request.command)) {server.close(); finish();}
      } catch (error) {
        if (error instanceof StopRequested) {
          if (!socket.writableEnded) socket.end('{"stopping":true}\n');
          server.close();
          finish();
          return;
        }
        state.error = error.stack;
        const entry = state.operations.find(item => item.id === state.currentOperation);
        if (entry) entry.error = error.message;
        delete state.currentOperation;
        const unsafe = state.pending || !await s.ready();
        await save();
        socket.end(JSON.stringify({error: error.message, nativeResult: error.nativeResult, retained: !unsafe}) + '\n');
        if (unsafe) {server.close(); fail(error);}
      } finally {
        context.captureFiles = previousCaptureFiles;
        busy = false;
        if (retiring) {server.close(); finish();}
      }
    });
  });
  server.on('error', fail);
  const stop = () => {
    retiring = true;
    if (!busy) {server.close(); finish();}
  };
  context.bootstrap = {getPlan: () => activePlan};
  try {
    await new Promise((resolve, reject) => {server.once('error', reject); server.listen(socketPath, resolve);});
    if (isFileSocket(socketPath)) await fs.chmod(socketPath, 0o600);
    state.ready = true;
    await save();
    context.artifacts ||= {};
    context.onController?.({request: directRequest, socketPath,
      report, reportFile: file, artifacts: context.artifacts,
      state: context.controllerState});
    const ready = {stage: 'memory-ready', socketPath, file, plan: state.plan};
    context.onStage?.(ready);
    console.log(JSON.stringify(ready));
    runControl?.events.on('stop', stop);
    if (runControl?.state.mode === 'stopping') stop();
    await done;
  } finally {
    context.onController?.(null);
    runControl?.events.off('stop', stop);
    state.ready = false;
    if (server.listening) server.close();
    if (isFileSocket(socketPath)) await fs.rm(socketPath, {force: true});
    await save();
  }
}

module.exports = {serve};
