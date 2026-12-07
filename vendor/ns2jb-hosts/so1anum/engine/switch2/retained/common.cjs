// Shared capture and bootstrap-read evidence.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {attachCaptureBytes, captureBytes} = require('../memory/capture-bytes.cjs');
const check = (ok, message) => { if (!ok) throw Error(message); };
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function describe(plan) {
  return {target: plan.target, base: plan.base, entryOffset: plan.entryOffset,
    readOffset: plan.readOffset, addressBias: plan.addressBias,
    encoding: plan.encoding, header: plan.bytes.toString('hex'),
    headerFormat: plan.headerFormat, cycle: plan.cycle};
}

async function capturedSlice(state, address, length) {
  for (const capture of state.captures) {
    const range = capture.ranges ? capture.ranges.find(item =>
      item.address <= address && address + length <= item.address + item.length) :
      Number.isSafeInteger(capture.address) && capture.address <= address &&
        address + length <= capture.address + capture.length ?
        {address: capture.address, offset: 0, length: capture.length} : null;
    if (!range) continue;
    const bytes = captureBytes(capture) || await fs.readFile(capture.outputFile);
    check(hash(bytes) === capture.sha256, 'Captured native bytes differ');
    const offset = range.offset + address - range.address;
    return {capture, bytes: bytes.subarray(offset, offset + length), range};
  }
  return null;
}

async function saveCapture(context, state, address, bytes, command,
    persist = true, ranges = null, extra = null) {
  const id = ++state.captureCount;
  const forceFile = extra?.forceFile === true;
  const details = extra ? {...extra} : {};
  delete details.forceFile;
  const outputFile = context.captureFiles === false && !forceFile ? null :
    path.join(__dirname, context.label + '-retained-' + id + '.bin');
  if (outputFile) await fs.writeFile(outputFile, bytes, {mode: 0o600});
  const entry = {id, command, ...(ranges ? {ranges} : {address}),
    length: bytes.length, ...(outputFile ? {outputFile} : {}), sha256: hash(bytes),
    first64Hex: bytes.subarray(0, 64).toString('hex'), ...details};
  attachCaptureBytes(entry, bytes);
  // Bootstrap installation consumes these captures in-process. Once the
  // retained channel is ready, responses own their bytes and no cumulative
  // capture index belongs in the acquisition report.
  if (state.captures) state.captures.push(entry);
  if (persist) await context.save();
  return entry;
}

async function bootstrapRead(context, state, address, length) {
  const plan = state.bootstrapPlan, cycle = plan.cycle;
  const parts = [];
  try {
    for (let at = 0; at < length;) {
      const offset = address + at - plan.addressBias;
      const size = Math.min(cycle, length - at);
      state.nativeRequest = {address: address + at, offset, length: size};
      await context.save();
      const reply = await context.readStorage(context.candidateHandle, size, offset, 0xa5);
      check(!reply.result && reply.bytes?.length === size, 'Native bootstrap read failed');
      parts.push(reply.bytes);
      delete state.nativeRequest;
      at += size;
    }
  } catch (error) {
    if (parts.length) await saveCapture(context, state, address,
      Buffer.concat(parts), 'partial-bootstrap-read', true, null,
      {forceFile: true});
    throw error;
  }
  return Buffer.concat(parts);
}


module.exports = {check, hash, describe, capturedSlice, saveCapture, bootstrapRead};
