// Move the temporary Stage-2 mapping onto allocator metadata and the owned array.
const {retarget} = require('../memory/signed-cache-plan.cjs');
const {allocatorHeader} = require('../memory/standard-allocator-state.cjs');
const {SDK_TO_HEAP_BASE} = require('./cache-discovery.cjs');
const {BCAT_ALLOCATION_BYTES, BACKGROUND_STATES,
  oppositeBackgroundDelta} =
  require('../memory/stage2-background-state.cjs');
const {candidateProof} = require('../memory/native-pool-proof.cjs');
const {check, hash, describe, saveCapture, bootstrapRead} =
  require('./common.cjs');

async function moveBootstrapFused(context, state, request) {
  check(context.report.placementUncertain !== true,
    'Fused retained conversion started from uncertain Stage-2 state');
  check(request.dynamicBootstrap === true,
    'Fused retained conversion requires console-side discovery');
  const diagnosticBackgroundDelta =
      Number.isSafeInteger(request.diagnosticBackgroundDelta) ?
    Number(request.diagnosticBackgroundDelta) : null;
  const address = state.bootstrapPlan.target;
  const captureLength = Number(request.captureLength);
  let sdk, heapBase;
  const old = state.bootstrapPlan;
  let anchor;
  const oldHeader = Buffer.from(old.header, 'hex');
  const rollbackControl = oldHeader.subarray(0, 16);
  let allocatorLayout;
  const entry = {command: request.command, address, length: 0x40,
    oldPlan: old,
    strategy: 'fused-native-heap-array',
    ...(diagnosticBackgroundDelta === null ? {} : {
      diagnosticBackgroundDelta,
    }),
    started: new Date().toISOString(),
    casesBefore: context.report.cases.length};
  const previousAllocatorLayout = state.allocatorLayout;
  const fusedWorker = require('./fused-discovery-worker.cjs');
  const nativeLinkSelection = context.report.nativeLinkSelection;
  const targets = [nativeLinkSelection?.target,
    nativeLinkSelection?.corroborator];

  check(targets.every(Number.isSafeInteger) &&
    nativeLinkSelection.target === old.target,
  'Dynamic retained bootstrap lacks its qualified native-link pair');
  const poolProof = candidateProof({...old, cycle: old.cycle}, targets);

  check(poolProof.progresses && poolProof.candidates.length,
    'Dynamic retained bootstrap has no bounded pool-node search');
  entry.poolProof = {targets, candidates: poolProof.candidates,
    commonStart: poolProof.commonStart, commonEnd: poolProof.commonEnd};

  state.operations.push(entry);
  await context.save();
  const attempt = 1;
  const allowedPersistentStates = [...BACKGROUND_STATES,
    ...(diagnosticBackgroundDelta === null ? [] :
      [diagnosticBackgroundDelta])];
  const row = {attempt,
    stabilization: await context.stabilizeReservation?.(
      request.command, {allowedPersistentStates,
        acceptKnownTransition: diagnosticBackgroundDelta !== null})};
  const stabilizedBackground = row.stabilization?.backgroundDelta;

  row.expectedDeferredDelta = BACKGROUND_STATES.includes(stabilizedBackground) ?
    oppositeBackgroundDelta(stabilizedBackground) :
    diagnosticBackgroundDelta !== null && stabilizedBackground ===
      diagnosticBackgroundDelta ?
      -BCAT_ALLOCATION_BYTES - diagnosticBackgroundDelta :
      -BCAT_ALLOCATION_BYTES;
  const prepared = await fusedWorker.prepare(context,
    {heapBase, heapPlan: null, oldPlan: old, dynamicBootstrap: true,
      poolCandidates: poolProof?.candidates});

  (entry.attempts ||= []).push(row);
  state.pending = entry;
  await context.save();
  let selection, selectionError, helper;

  try {
    selection = await context.copyFields({
      name: 'retained-bootstrap-transaction',
      tails: [oldHeader, oldHeader, oldHeader],
      copies: 1,
      compoundTriggers: true,
      consoleTransaction: true,
      consoleTransactionPhases: 2,
      auditLastWaveSummary: true,
      preserveReservation: true,
      completion: {kind: 'selection', offset: old.readOffset,
        expected: rollbackControl, attempts: 1},
      deferRestorationDeltaToSemanticVerification:
        row.expectedDeferredDelta,
    });
  } catch (error) {selectionError = error;}
  if (selectionError?.stage2PreWaveSafe) {
    row.helperCancellation = await fusedWorker.cancel(context, prepared);
    row.terminal = 'pre-trigger-cancelled';
    entry.terminal = {reason: 'pre-trigger-abort', replaySafe: true,
      action: 'cleanup-and-restart-stage2'};
    context.report.allocatorInterference.action =
      'cleanup-and-restart-stage2';
    delete state.pending;
    delete context.report.memoryControl.pending;
    await context.save();
    throw selectionError;
  }

  try {helper = await fusedWorker.join(context, prepared);}
  catch (error) {
    context.report.placementUncertain = true;
    entry.helperJoinError = error.stack;
    try {entry.helperDiagnostic = await fusedWorker.diagnose(
      context, prepared);}
    catch (diagnosticError) {
      entry.helperDiagnosticError = diagnosticError.stack;
    }
    await context.save();
    throw selectionError || error;
  }
  row.helper = helper;
  entry.helper = helper;
  context.report.cacheAddress.install.triggered = true;
  await context.save();
  await context.save();
  if (selectionError) throw selectionError;

  const deferredVerification = selection.deferredVerification || null;

  entry.selection = {waves: selection.waves,
    selected: selection.accepted,
    terminal: selection.terminal,
    baseline: selection.baseline,
    memoryRestoration: selection.memoryRestoration,
    ...(deferredVerification ? {deferredVerification} : {})};
  if (helper.status === 2) {
    state.bootstrapPlan = old;
    if (previousAllocatorLayout) state.allocatorLayout = previousAllocatorLayout;
    else delete state.allocatorLayout;
    context.report.memoryControl.plan = old;
    context.report.memoryControl.phase = 'bootstrap';
    delete state.discovery;
    if (selection.accepted) {
      entry.terminal = {reason: 'console-discovery-restored', replaySafe: true,
        helperError: helper.error};
      delete state.pending;
      delete context.report.memoryControl.pending;
      await context.save();
      const error = Error('Fused retained discovery rejected its heap view and restored the original mapping');

      error.retainedTransactionRestored = true;
      throw error;
    }
    context.report.placementUncertain = true;
    entry.terminal = {reason: 'transaction-rollback-failed', replaySafe: false,
      helperError: helper.error};
    await context.save();
    throw Error('Fused retained discovery could not verify its rollback');
  }
  sdk = helper.sdk;
  heapBase = helper.heapBase;
  check(Number.isSafeInteger(sdk) && Number.isSafeInteger(heapBase) &&
    sdk % 0x4000 === 0 && sdk - heapBase === SDK_TO_HEAP_BASE &&
    heapBase % 0x200000 === 0xd9000,
  'Dynamic fused helper derived an invalid FS layout');
  anchor = allocatorHeader(heapBase);
  allocatorLayout = {sdk, heapBase, relation: SDK_TO_HEAP_BASE,
    headerHex: anchor.toString('hex')};
  entry.allocatorLayout = allocatorLayout;
  entry.anchorHex = anchor.toString('hex');
  check(helper.status === 1 &&
    (selection.accepted || deferredVerification) &&
    Number.isSafeInteger(helper.array) && Number.isSafeInteger(helper.owner),
    'Fused retained conversion did not reach its final mapping');
  const discovery = {discovered: true, array: helper.array,
    owner: helper.owner, graph: {terminal: 'success', result: '1',
      strategy: 'fused-console-worker', helper}};
  const selectedHeader = Buffer.from(helper.headerHex, 'hex');
  const arrayPlan = retarget({bytes: selectedHeader,
    readOffset: helper.headerReadOffset, cycle: old.cycle},
  discovery.array, context.storageSize, old.cycle);

  check(arrayPlan && helper.headerAddress === discovery.array &&
    helper.headerReadOffset === arrayPlan.readOffset &&
    arrayPlan.bytes.equals(selectedHeader),
  'Fused helper selected an invalid signed-header plan');
  state.bootstrapPlan = describe(arrayPlan);
  state.allocatorLayout = allocatorLayout;
  state.discovery = {finished: new Date().toISOString(),
    array: discovery.array, owner: discovery.owner,
    shape: 'console-worker-pending-host-classification',
    graph: discovery.graph};
  context.report.memoryControl.plan = state.bootstrapPlan;
  context.report.memoryControl.phase = 'bootstrap-metadata';
  const allocatorBytes = await context.s.readOwned(
    prepared.geometry.indexOutput, captureLength);

  check(allocatorBytes.subarray(0, anchor.length).equals(anchor),
    'Fused helper allocator snapshot differs after selection');
  const finalBytes = await bootstrapRead(context, state,
    discovery.array, 0x5a0);
  const consumedHeader = Buffer.from(arrayPlan.bytes);

  consumedHeader[0x10] = 0;
  consumedHeader.fill(0, 0x18);
  check(finalBytes.subarray(0, consumedHeader.length).equals(consumedHeader),
    'Fused conversion final mapping changed after selection');
  Object.assign(context.report.cacheAddress.install, {
    deferred: false, accepted: true, verified: true,
    transaction: 'native-heap-array',
  });
  context.report.cacheAddress.readVerified = true;
  context.report.cacheAddress.finalDigest = hash(finalBytes);

  if (deferredVerification) {
    check(deferredVerification.delta === row.expectedDeferredDelta &&
      context.report.deferredFieldCopyVerification?.profile ===
        'cache-retained-bootstrap-transaction',
    'Fused conversion deferred an unknown field-copy terminal');
    entry.persistentAllocatorInterference = {
      ...deferredVerification,
      semanticVerification: 'exact-final-header',
    };
    state.deferredFieldCopyVerification = {
      operation: state.operations.length,
      ...entry.persistentAllocatorInterference,
    };
  }
  entry.allocatorCapture = await saveCapture(context, state,
    heapBase, allocatorBytes, request.command + '-allocator', false);
  entry.capture = await saveCapture(context, state,
    discovery.array, finalBytes, request.command + '-array', false);
  entry.discovery = discovery;
  entry.finalPlan = state.bootstrapPlan;
  entry.casesAfter = context.report.cases.length;
  entry.verified = true;
  delete state.pending;
  delete context.report.memoryControl.pending;
  await context.save();

  return {verified: true, discovery,
    allocatorLayout, allocatorCapture: entry.allocatorCapture,
    capture: entry.capture, finalPlan: entry.finalPlan};
}


module.exports = {moveBootstrapFused};
