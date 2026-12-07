const {performance} = require('node:perf_hooks');
const {buildScratchPreflightPlan, STATE, ENTRY_BYTES} = require('./scratch-preflight-plan.cjs');

const check = (ok, message) => {if (!ok) throw Error(message);};

function parseEntries(bytes, offset, count) {
  check(Number.isInteger(count) && count >= 0 && count <= 32,
    'Scratch preflight returned an invalid directory count');
  return Array.from({length: count}, (_, index) => {
    const entry = bytes.subarray(offset + index * ENTRY_BYTES,
      offset + (index + 1) * ENTRY_BYTES);
    const name = entry.subarray(0, 0x301).toString('utf8').split('\0')[0];
    check(name && !name.includes('/') && !name.includes('\\') && !['.', '..'].includes(name),
      'Scratch preflight returned an invalid directory name');
    return {name, type: entry[0x304], size: entry.readBigUInt64LE(0x308).toString()};
  });
}

async function inventory(s, live, synchronous, code, handles, label) {
  const started = performance.now();
  const transport = require('../../shared/rpc.cjs');
  const rpcBefore = await transport.counters();
  const geometry = {
    stateBase: s.base + 0x2200000,
    tableBase: s.base + 0x220d000,
    packetBase: s.base + 0x2230000,
  };
  const plan = buildScratchPreflightPlan({sdk: live.sdk, code,
    stateBase: geometry.stateBase, packetBase: geometry.packetBase,
    saveHandle: handles.save, tmpHandle: handles.tmp});
  await s.write(geometry.packetBase, plan.packetImage);
  const prepared = await synchronous.prepareResidentVM(s,
    {program: plan.program, stateBase: geometry.stateBase,
      tableBase: geometry.tableBase, tableLimit: geometry.packetBase},
    label + '-scratch-preflight');
  const preparedMs = performance.now() - started;
  const result = await synchronous.runResidentVM(s, prepared);
  const totalMs = performance.now() - started;
  const state = Buffer.from(result.stateHex, 'hex');
  const status = state.readUInt32LE(STATE.status);
  check(status === 1 && result.terminal === 'success' && result.result === 1n ||
    status === 2 && result.terminal === 'needs-host-inspection' && result.result === 2n,
  'Scratch preflight did not reach a safe terminal');
  const roots = status === 1 ? {
    save: parseEntries(state, STATE.saveEntries, Number(state.readBigUInt64LE(STATE.saveCount))),
    tmp: parseEntries(state, STATE.tmpEntries, Number(state.readBigUInt64LE(STATE.tmpCount))),
  } : null;
  const summary = {complete: status === 1, needsHostInspection: status === 2,
    terminal: result.terminal, frameBytes: prepared.bytes,
    tableBytes: prepared.vm.tableBytes, packetBytes: plan.packetImage.length,
    counts: roots ? {save: roots.save.length, tmp: roots.tmp.length} : null,
    timing: {preparedMs, totalMs},
    rpc: transport.counterDelta(rpcBefore, await transport.counters())};
  await s.record({operation: 'scratchPreflightCompleted', ...summary});
  return {roots, summary};
}

module.exports = {inventory};
