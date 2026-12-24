// Promote the temporary mapping into a stable channel and retire it safely.
const {u64} = require('../memory/session.cjs');
const {cacheEntry: cacheEntryForProof} = require('./promotion-plan.cjs');
const {cacheShape: classifyCacheShape} = require('./cache-shape.cjs');
const {check, capturedSlice, bootstrapRead} = require('./common.cjs');
const {setPointer, logicalRead, controlRead, verifyOwner} = require('./io.cjs');

function sealHistory(state) {
  state.operationCount = Math.max(state.operationCount || 0,
    state.operations?.length || 0);
  delete state.operations;
  delete state.captures;
}

async function install(context, state, request) {
  const array = Number(request.array), owner = Number(request.owner);
  const arrayLength = 0x5a0, dataBucket = 1, dataEntryOffset = dataBucket * 0x90;
  const captured = await capturedSlice(state, array, arrayLength);
  const before = captured?.bytes || await bootstrapRead(context, state, array, arrayLength);
  check(before.subarray(0, 16).toString('hex') === state.bootstrapPlan.header.slice(0, 32) &&
    before[0x10] === 0 && !before.subarray(0x18, 0x30).some(Boolean),
  'The control read does not expose its own borrowed descriptor');
  const cacheShape = classifyCacheShape(before);
  check(cacheShape, 'The remaining cache entries have no safely classified shape');
  state.array = array;
  state.owner = owner;
  state.arrayLength = arrayLength;
  state.dataOffset = dataBucket * 0x4000;
  state.dataEntryOffset = dataEntryOffset;
  state.scratchOffset = arrayLength - 0x18;
  state.corruptionCount = context.report.cases.length;
  state.installation = {started: new Date().toISOString(), cacheShape, checks: []};
  if (cacheShape.preserve)
    state.preservedCacheAuxHex = before.subarray(0x30, 0x90).toString('hex');
  state.phase = 'installing';
  // From this point, cleanup must handle both descriptors and never call the
  // legacy one-entry path overwrite. Incomplete installation stays retained.
  state.promoted = true;
  await context.save();
  const checkStage = async name => {
    state.installation.checks.push(name);
    await context.save();
  };
  if (cacheShape.clear) {
    state.installation.replacedPathTailHex = before.subarray(0x30).toString('hex');
  }
  const scratch = array + state.scratchOffset;
  const original = before.subarray(state.scratchOffset, state.scratchOffset + 16);
  state.scratchBeforeHex = original.toString('hex');
  state.pending = {operation: 'retained-promotion-graph', array, owner};
  context.report.memoryControl.pending = {operation: 'retained-promotion-graph', array, owner};
  await context.save();
  let promotion;
  try {
    promotion = await require('./promotion.cjs').execute(context, state, before, cacheShape);
  } catch (error) {
    state.installation.promotionError = error.stack;
    await context.save();
    throw error;
  }
  check(promotion.result.terminal === 'success' && promotion.result.result === 1n,
    'Retained promotion graph selected its failure terminal');
  const output = name => {
    const bytes = promotion.outputs[name];
    check(Buffer.isBuffer(bytes), 'Retained promotion output is missing: ' + name);
    return bytes;
  };
  if (cacheShape.clear)
    check(!output('capture-cleared-tail').some(Boolean),
      'The unused path-filled entries did not clear');
  check(output('read-data-descriptor').equals(promotion.plan.dataHeader) &&
    output('read-data-marker').equals(promotion.plan.marker) &&
    output('read-second-marker').equals(promotion.plan.secondMarker) &&
    output('read-first-restoration').equals(original),
  'Retained promotion data-channel evidence differs');
  const releasedControl = output('read-borrowed-control');
  check(releasedControl.subarray(0, 16).toString('hex') ===
    state.bootstrapPlan.header.slice(0, 32),
  'Data channel did not reach the control descriptor');
  state.controlBeforeCanonicalHex = releasedControl.toString('hex');
  const control = output('read-canonical-control');
  check(control.readBigUInt64LE(0) === 0n &&
    control.readBigUInt64LE(8) === 0x4000n && control[0x10] === 0 &&
    control.subarray(dataEntryOffset, dataEntryOffset + 0x30)
      .equals(cacheEntryForProof(state.dataOffset, array)) &&
    (!state.preservedCacheAuxHex ||
      control.subarray(0x30, 0x90).toString('hex') === state.preservedCacheAuxHex),
    'Canonical control, preserved auxiliary state, or data descriptor differs');
  const ownerBefore = output('read-owner-before');
  verifyOwner(ownerBefore, state, context.storageSize);
  check(ownerBefore.readInt32LE(0x58) === 10, 'Unexpected native cache bucket count');
  state.ownerBeforeHex = ownerBefore.toString('hex');
  const ownerAfter = output('read-owner-after');
  verifyOwner(ownerAfter, state, context.storageSize);
  check(ownerAfter.readInt32LE(0x58) === 0, 'Cache loop disabling did not read back');
  check(output('read-owner-pointer').equals(u64(owner)) &&
    output('read-scratch-before').equals(original) &&
    output('read-canonical-marker').equals(promotion.plan.marker) &&
    output('read-final-scratch').equals(original),
  'Retained promotion retarget or scratch restoration differs');
  check(context.report.cases.length === state.corruptionCount, 'Installation repeated path corruption');
  state.installation.promotionGraph = promotion.proof;
  state.scratchRestored = true;
  state.canonical = true;
  state.pointer = scratch;
  state.zeroCountVerified = true;
  state.installation.checks.push(...[
    ...(cacheShape.clear ? ['cleared the recognized pathname from unused cache entries'] : []),
    'independent data read, write, and exact restoration',
    'cross-channel canonical control mapping',
    'native count-zero lookup and release',
    'canonical binary retarget, write, and restoration',
  ]);
  delete state.pending;
  delete context.report.memoryControl.pending;
  await context.save();
  if (context.stopStage2Workers) {
    state.installation.workerPoolStop = await context.stopStage2Workers();
    check(!context.s.threads.size, 'Stage-2 workers remain after retained installation');
    const audited = state.installation.workerPoolStop.workers.every(worker => worker.audited);
    await checkStage(audited ? 'stage-2 workers stopped, joined, and deeply audited' :
      'stage-2 workers stopped and joined');
  }
  state.installation.finished = new Date().toISOString();
  state.phase = 'retained';
  state.ready = true;
  sealHistory(state);
  context.report.memoryControl.phase = 'retained';
  context.report.memoryControl.steadyStateReliable = true;
  await context.save();
  return {ready: true, phase: state.phase, array, owner, dataOffset: state.dataOffset,
    corruptionCount: state.corruptionCount, installation: state.installation,
    info: retainedInfo(context, state)};
}

async function retire(context, state = context.report.retainedMemory) {
  if (state.retired) return {retired: true};
  await setPointer(context, state, state.owner);
  const owner = await logicalRead(context, state, state.dataOffset, 0x78);
  verifyOwner(owner, state, context.storageSize);
  check(owner.readInt32LE(0x58) === 0, 'Synthetic buffers are not excluded from finalization');
  if (state.preservedCacheAuxHex)
    check((await controlRead(context, state, 0x30, 0x60)).toString('hex') === state.preservedCacheAuxHex,
      'Preserved cache auxiliary state changed before retirement');
  check(context.report.cases.length === state.corruptionCount, 'Retained lifecycle repeated path corruption');
  state.ready = false;
  state.retired = true;
  state.phase = 'retired';
  context.report.memoryControl.phase = 'retired';
  await context.save();
  return {retired: true, corruptionCount: state.corruptionCount};
}

async function retireForHandoff(context, state, handles) {
  check(Array.isArray(handles) && handles.length > 0 &&
    handles.every(Number.isSafeInteger),
  'HEN handoff requires an explicit handle set');
  const unique = [...new Set(handles)];
  check(unique.length === handles.length &&
    unique.every(handle => context.s.handles.has(handle)),
  'HEN handoff includes a duplicate or unowned handle');

  // Validate and retire the retained descriptor before changing ownership.
  // If validation fails, ordinary acquisition cleanup still owns every handle.
  const result = await retire(context, state);
  state.handoff = {handles: unique, transferred: new Date().toISOString()};
  context.report.handoff = state.handoff;
  await context.save();
  context.transferredHandles = new Set(unique);
  for (const handle of unique) context.s.handles.delete(handle);
  return {...result, handles: unique};
}

function retainedInfo(context, state) {
  return {ready: state.ready, session: context.live.session, report: context.file,
    phase: state.phase, steadyStateReliable: state.ready && state.zeroCountVerified,
    readVerified: state.ready, writeVerified: state.ready, requiresCorruption: false,
    corruptionCount: state.corruptionCount, controlAddress: state.array,
    dataOffset: state.dataOffset, currentTarget: state.pointer,
    plan: {encoding: 'retained-two-bucket', target: state.pointer,
      pointerAddress: state.array + state.dataEntryOffset + 0x20}};
}


module.exports = {install, retire, retireForHandoff, retainedInfo, sealHistory};
