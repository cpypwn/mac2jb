const crypto = require('node:crypto');
const {performance} = require('node:perf_hooks');
const {buildDonorPlan} = require('./donor-plan.cjs');
const hashCode = require('../app/hash-code.json');

const check = (ok, message) => {if (!ok) throw Error(message);};

async function execute(context, state, files) {
  const {s, live, save} = context, donor = state.donor;
  const timing = {}, rpcPhases = {}, started = performance.now();
  const transport = require('../../shared/rpc.cjs');
  let rpcMark = await transport.counters();
  const markRpc = async name => {
    const next = await transport.counters();
    rpcPhases[name] = transport.counterDelta(rpcMark, next);
    rpcMark = next;
  };
  const base = s.base;
  const geometry = {
    stateBase: base + 0x2200000,
    tableBase: base + 0x2201000,
    packetBase: base + 0x2220000,
    packetLimit: base + 0x23e0000,
  };
  await s.verifyCode(hashCode, 'Native SHA-256');
  const plan = buildDonorPlan({sdk: live.sdk,
    code: require('../app/thread-code.json').functions,
    hashOffset: hashCode.offset, stateBase: geometry.stateBase,
    packetBase: geometry.packetBase, packetLimit: geometry.packetLimit,
    donorHandle: donor.handle, files});
  timing.planMs = performance.now() - started;
  await markRpc('plan');
  donor.graph = {pending: true, started: new Date().toISOString(),
    packetBytes: plan.packetBytes, operations: plan.operations};
  await save();
  try {
    await s.write(plan.packetBase, plan.image);
    const packetSha256 = crypto.createHash('sha256').update(plan.image).digest('hex');
    check(await require('../app/filesystem.cjs').nativeHash(
      s, plan.packetBase, plan.image.length) === packetSha256,
    'Donor graph packet image differs');
    timing.packetsMs = performance.now() - started;
    await markRpc('packets');
    const synchronous = require('../app/synchronous.cjs');
    const prepared = await synchronous.prepareResidentVM(s,
      {program: plan.program, stateBase: geometry.stateBase,
        tableBase: geometry.tableBase, tableLimit: geometry.packetBase},
      live.session + '-donor-clean');
    timing.preparedMs = performance.now() - started;
    await markRpc('prepare');
    const result = await synchronous.runResidentVM(s, prepared);
    timing.executedMs = performance.now() - started;
    await markRpc('execute');
    const output = Buffer.from(result.stateHex, 'hex');
    check(output.length >= 8, 'Donor graph returned an incomplete state');
    const status = output.readUInt32LE(plan.state.status);
    const root = output.readUInt32LE(plan.state.root);
    const completion = {pending: false, finished: new Date().toISOString(),
      status, root, terminal: result.terminal, result: result.result.toString(),
      frameBytes: prepared.bytes, tableBytes: prepared.vm.tableBytes,
      packetBytes: plan.packetBytes, operations: plan.operations,
      packetSha256, rpcPhases,
      timing: {...timing, totalMs: performance.now() - started}};
    donor.graph = completion;
    await save();
    if (status === 2 && result.terminal === 'needs-host-inspection')
      return {clean: false, needsHostInspection: true, ...completion};
    check(status === 1 && result.terminal === 'success' && result.result === 1n && root > 0,
      'Donor graph failed: ' + JSON.stringify(completion));
    return {clean: true, needsHostInspection: false, ...completion};
  } catch (error) {
    donor.graph = {...donor.graph, pending: false,
      failed: new Date().toISOString(), error: error.stack};
    await save();
    throw error;
  }
}

module.exports = {execute};
