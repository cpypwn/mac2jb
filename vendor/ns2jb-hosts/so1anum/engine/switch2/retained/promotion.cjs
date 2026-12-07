const crypto = require('node:crypto');
const {performance} = require('node:perf_hooks');
const {buildPromotionPlan} = require('./promotion-plan.cjs');

const check = (ok, message) => { if (!ok) throw Error(message); };
async function execute(context, state, before, cacheShape) {
  const timing = {phases: []};
  const started = performance.now();
  let prior = started;
  const mark = name => {
    const now = performance.now();
    timing.phases.push({name, elapsedMs: now - prior, totalMs: now - started});
    prior = now;
  };
  const {s, live} = context, base = s.base;
  const geometry = {
    stateBase: base + 0x2200000,
    tableBase: base + 0x2201000,
    packetBase: base + 0x2220000,
    packetLimit: base + 0x23e0000,
  };
  const plan = buildPromotionPlan({sdk: live.sdk,
    code: require('../app/thread-code.json').functions,
    stateBase: geometry.stateBase,
    packetBase: geometry.packetBase, packetLimit: geometry.packetLimit,
    candidateHandle: context.candidateHandle,
    bootstrapOffset: state.bootstrapPlan.readOffset,
    array: state.array, owner: state.owner,
    storageSize: context.storageSize, before, cacheShape});
  mark('build-plan');
  await s.write(plan.packetBase, plan.image);
  mark('upload-packets');
  const packetSha256 = crypto.createHash('sha256').update(plan.image).digest('hex');
  const nativeHash = require('../app/filesystem.cjs').nativeHash;
  check(await nativeHash(s, plan.packetBase, plan.image.length) === packetSha256,
    'Retained promotion packet image differs');
  mark('verify-packets');
  const synchronous = require('../app/synchronous.cjs');
  const prepared = await synchronous.prepareResidentVM(s,
    {program: plan.program, stateBase: geometry.stateBase,
      tableBase: geometry.tableBase, tableLimit: geometry.packetBase},
    context.label + '-retained-promotion');
  mark('prepare-vm');
  const result = await synchronous.runResidentVM(s, prepared);
  mark('run-vm');
  const parts = await s.readOwnedMany(plan.outputs.map(output => ({
    address: output.address, bytes: output.bytes,
  })));
  mark('gather-results');
  const outputs = {};
  plan.outputs.forEach((output, index) => {
    const name = output.label.replace(/:output$/, '');
    outputs[name] = parts[index];
  });
  await s.record({operation: 'retainedPromotionGraphReturned',
    terminal: result.terminal, result: result.result.toString(),
    frameBytes: prepared.bytes, tableBytes: prepared.vm.tableBytes,
    packetBytes: plan.packetBytes, operations: plan.operations,
    steps: plan.steps, packetSha256});
  mark('record-result');
  timing.totalMs = performance.now() - started;
  return {result, plan, outputs, proof: {
    terminal: result.terminal, result: result.result.toString(),
    frameBytes: prepared.bytes, tableBytes: prepared.vm.tableBytes,
    packetBytes: plan.packetBytes, operations: plan.operations,
    steps: plan.steps, packetSha256, timing,
  }};
}

module.exports = {execute};
