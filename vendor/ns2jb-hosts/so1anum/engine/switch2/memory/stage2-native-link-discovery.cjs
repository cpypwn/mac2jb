// Discover one absolute FS buffer-arena address from a widened cache read.
// This module owns only buddy-arena observation and recovery. StandardAllocator
// placement and the race that creates the widened entry remain outside it.
const fs = require('node:fs/promises');
const path = require('node:path');
const discoveryProgram =
  require('./stage2-native-link-normalizer-compact-plan.cjs');
const {PROGRESSIVE_SPAN, candidateProof} =
  require('./native-pool-proof.cjs');
const {lowerWindow} = require('../retained/lower-window.cjs');
const functions = require('../../shared/sdk-functions.json');

const check = (ok, message) => { if (!ok) throw Error(message); };

async function closeNormalizerDomains(s, closeAddress, stateBytes, built) {
  const found = [], closed = [], errors = [];

  for (let group = built.domainCount - 1; group >= 0; group--) {
    const handle = stateBytes.readUInt32LE(
      built.state.domainHandles + group * 4);

    if (!handle) continue;
    found.push({group, handle});
    try {
      const result = await s.rpc.call3(closeAddress, handle, 0, 0);

      if (result) errors.push({group, handle, result});
      else closed.push({group, handle});
    } catch (error) {
      errors.push({group, handle, exception: error.stack});
    }
  }

  return {found, closed, errors};
}

function classifyNormalizerFailure({checkpoint, restored, cleanup}) {
  const parentsClosed = cleanup.errors.length === 0 &&
    cleanup.found.length === cleanup.closed.length;

  if (!parentsClosed) return {kind: 'unsafe-owned-domain-cleanup'};
  if ([7, 8, 61].includes(checkpoint))
    return {kind: 'interference', reason: 'normalizer-accounting-check'};
  if (!restored)
    return {kind: 'interference', reason: 'post-cleanup-residual'};
  return {kind: 'ordinary-failure'};
}

function qualifyObservations(rows, storageSize, addressPlanner) {
  const valid = rows.filter(row => Number.isSafeInteger(row.target) &&
    row.target % 0x4000 === 0 && row.changed === true &&
    Number.isSafeInteger(row.attempt) && row.attempt >= 0 &&
    Number.isSafeInteger(row.generation) && row.generation > 0);
  const pairs = [];

  for (const row of valid) {
    if (!row.selectable) continue;
    let cycle;

    try { cycle = addressPlanner(row.target, storageSize).cycle; }
    catch { continue; }

    for (const other of valid) {
      const span = Math.abs(other.target - row.target);

      if (other === row || (other.attempt === row.attempt &&
          other.generation === row.generation) ||
          !span || span >= PROGRESSIVE_SPAN) continue;
      const targets = [row.target, other.target];
      let plan;

      try { plan = lowerWindow(row.target, storageSize, cycle, targets); }
      catch { continue; }
      const proof = candidateProof(plan, targets);

      if (proof.progresses) pairs.push({row, other, span, proof});
    }
  }

  pairs.sort((a, b) => a.span - b.span ||
    Math.min(a.row.target, a.other.target) -
      Math.min(b.row.target, b.other.target));
  const pair = pairs[0];

  if (!pair) return null;
  const selectable = [pair.row, pair.other]
    .filter(row => row.selectable).sort((a, b) => a.target - b.target);
  const selected = selectable[0] || pair.row;
  const corroborator = selected === pair.row ? pair.other : pair.row;

  return {target: selected.target, corroborator: corroborator.target,
    targetAttempt: selected.attempt,
    targetGeneration: selected.generation,
    corroboratorAttempt: corroborator.attempt,
    corroboratorGeneration: corroborator.generation,
    span: pair.span,
    candidateCount: pair.proof.candidates.length,
    candidateFirst: pair.proof.candidates[0],
    candidateLast: pair.proof.candidates.at(-1)};
}

async function discover(options) {
  const {
    s, live, native, synchronous, code, bulk,
    label, report, storage, storages, originalRom,
    candidateHandle, storageSize, output, cacheReadSize, leakOffset,
    poison, controlPrefixSha256,
    normalizationOwnerLimit, normalizationObjectsPerDomain,
    controlSnapshot, rollingSnapshot, priorFailureSnapshot, normalizationOutput,
    settledMemory,
    addressPlanner, save, hash, expectedFree,
    borrowedOwners = [],
  } = options;
  const linkObservations = [];

  const releaseTargets = [storage, ...storages, originalRom].filter(Boolean);

  const geometry = {
    stateBase: s.base + 0x2200000,
    tableBase: s.base + 0x2280000,
    tableLimit: s.base + 0x2400000,
    packetBase: s.base + 0x2700000,
    packetLimit: s.base + 0x2a00000,
  };
  const closeAddress = live.sdk + functions.close.offset;
  async function runDiscovery(candidateLimit, attempt, neighbors,
    ownerLimit = normalizationOwnerLimit) {
    const built = discoveryProgram.build({sdk: live.sdk, code, ...geometry,
      rootHandle: options.rootHandle, candidateHandle, storageSize,
      output,
      controlSnapshot: options.controlSnapshot,
      rollingSnapshot, priorFailureSnapshot, normalizationOutput,
      cacheReadSize, leakOffset, poison, controlPrefixSha256,
      expectedFree,
      ownerLimit,
      objectsPerDomain: normalizationObjectsPerDomain,
      candidateLimit,
      releaseTargets: neighbors,
      memorySettleIntervalMs: options.memorySettleIntervalMs,
      borrowedOwners});
    const packetUpload = await native.writePackedPages(s,
      geometry.packetBase, built.packetImage);
    const prepared = await synchronous.prepareResidentVM(s, {
      program: built.program, stateBase: geometry.stateBase,
      tableBase: geometry.tableBase, tableLimit: geometry.tableLimit,
    }, label + '-native-link-normalizer-' + attempt);
    let result, stateBytes;

    try {
      result = await synchronous.runResidentVM(s, prepared);
      stateBytes = Buffer.from(result.stateHex, 'hex');
      check(stateBytes.length === built.state.bytes,
        'Native-link normalizer returned an incomplete state image');
    } catch (error) {
      let cleanup, cleanupException;

      try {
        stateBytes = await s.readOwned(geometry.stateBase, built.state.bytes);
        cleanup = await closeNormalizerDomains(
          s, closeAddress, stateBytes, built);
        report.nativeLinkNormalizerCleanup = cleanup;
      } catch (cleanupError) {
        cleanupException = cleanupError.stack;
      }

      // A transport/VM exception does not prove that the resident program
      // stopped before this state snapshot. Best-effort parent cleanup cannot
      // make that uncertain execution replay-safe.
      report.replayUnsafe = {
        stage: 'native-link-normalizer-exception',
        reason: 'resident-vm-completion-uncertain',
        ...(cleanup?.errors.length ? {cleanupErrors: cleanup.errors} : {}),
        ...(cleanupException ? {cleanupException} : {}),
      };
      if (cleanup?.errors.length)
        error.nativeLinkCleanupErrors = cleanup.errors;
      await save();
      throw error;
    }

    const status = stateBytes.readUInt32LE(built.state.status);
    const phase = stateBytes.readUInt32LE(built.state.phase);
    const graphSucceeded = result.terminal === 'success' && status === 1;
    const cleanup = graphSucceeded ? {found: [], closed: [], errors: []} :
      await closeNormalizerDomains(s, closeAddress, stateBytes, built);
    const cleanupErrors = cleanup.errors;
    const observationCount = Number(stateBytes.readBigUInt64LE(
      built.state.observationCount));
    const neighborObservationCount = Number(stateBytes.readBigUInt64LE(
      built.state.neighborObservationCount));
    const observationCursor = Number(stateBytes.readBigUInt64LE(
      built.state.observationCursor));

    const observationTableValid = Number.isSafeInteger(observationCount) &&
      observationCount >= 0 && observationCount <= built.observationCapacity &&
      Number.isSafeInteger(neighborObservationCount) &&
      neighborObservationCount >= 0 &&
      neighborObservationCount <= observationCount &&
      observationCursor === geometry.stateBase + built.state.observations +
        observationCount * built.observationBytes;

    if (!observationTableValid) {
      report.replayUnsafe = {
        stage: 'native-link-normalizer',
        reason: 'returned-state-invalid',
        cleanupErrors,
      };
      await save();
      throw Error('Native-link normalizer observation table is invalid');
    }
    const observations = [];

    for (let index = 0; index < observationCount; index++) {
      const at = built.state.observations + index * built.observationBytes;
      const target = Number(stateBytes.readBigUInt64LE(at));
      const offset = Number(stateBytes.readBigUInt64LE(at + 8));
      const selectable = Boolean(stateBytes.readBigUInt64LE(at + 16));
      const previous = stateBytes.readBigUInt64LE(at + 24);
      const previousHex = stateBytes.subarray(at + 24, at + 32)
        .toString('hex');
      const tailDigest = stateBytes.subarray(at + 32, at + 64)
        .toString('hex');
      const generation = Number(stateBytes.readBigUInt64LE(at + 64));

      observations.push({attempt, index, target, offset, selectable,
        previousHex, tailDigest, generation,
        changed: previous !== BigInt(target),
        source: index < neighborObservationCount ?
          'neighbor' : 'normalizer'});
    }

    const pairFound = Boolean(stateBytes.readBigUInt64LE(
      built.state.pairFound));
    const candidateLimitReached = Boolean(stateBytes.readBigUInt64LE(
      built.state.candidateLimitReached));
    const fullNormalizerUsed = Boolean(stateBytes.readBigUInt64LE(
      built.state.fullNormalizerUsed));
    const baselineFree = Number(stateBytes.readBigUInt64LE(
      built.state.expectedFree));
    const allocatorAccounting = {
      expectedFree: baselineFree,
      operationLowWater: Number(stateBytes.readBigUInt64LE(
        built.state.memoryLowWater)),
      current: Number(stateBytes.readBigUInt64LE(
        built.state.memoryCurrent)),
      quiet: Number(stateBytes.readBigUInt64LE(
        built.state.memoryQuiet)),
    };
    const recordedDomainHandles = Array.from(
      {length: built.domainCount}, (_, index) =>
        stateBytes.readUInt32LE(built.state.domainHandles + index * 4))
      .filter(Boolean);
    const failureState = graphSucceeded ? undefined : {
      phase,
      ...allocatorAccounting,
      // This state snapshot precedes host cleanup. These are recorded handles,
      // not a claim that successful close calls left the handles live.
      recordedDomainHandles,
    };

    if (!Number.isSafeInteger(baselineFree) || baselineFree < 0) {
      report.replayUnsafe = {
        stage: 'native-link-normalizer',
        reason: 'returned-state-invalid',
        cleanupErrors,
      };
      await save();
      throw Error('Native-link baseline accounting is invalid');
    }
    const summary = {
      attempt, route: fullNormalizerUsed ?
        built.ownedCount ? 'arena-normalization' :
          'borrowed-owner-normalization' : 'existing-neighbors',
      ownerLimit,
      candidateLimit, pairFound, candidateLimitReached, baselineFree,
      allocatorAccounting,
      execution: {terminal: result.terminal, status,
        result: result.result.toString(),
        ...(graphSucceeded ? {} : {failureCheckpoint: phase})},
      ...(failureState ? {failureState} : {}),
      packetUpload, packetBytes: built.packetImage.length,
      rows: prepared.vm.rows, instructions: prepared.vm.instructions,
      scans: built.scans, borrowedOwners: built.borrowedCount,
      freshOwners: built.ownedCount,
      observationCount, neighborObservationCount,
      cleanupErrors, cleanup,
    };

    return {built, graphSucceeded, cleanupErrors, observations, summary};
  }

  const attempts = [];
  let selected = null;

  const searches = [
    ...(borrowedOwners.length ? [{limit: 16,
      ownerLimit: borrowedOwners.length}] : []),
    {limit: 16, ownerLimit: normalizationOwnerLimit},
    {limit: 0, ownerLimit: normalizationOwnerLimit},
  ];

  for (const {limit, ownerLimit} of searches) {
    const neighbors = attempts.length ? [] : releaseTargets;
    const attempt = await runDiscovery(limit, attempts.length, neighbors,
      ownerLimit);
    const neighborRows = attempt.observations.filter(row =>
      row.source === 'neighbor');
    const normalizerRows = attempt.observations.filter(row =>
      row.source === 'normalizer');

    if (!attempts.length) linkObservations.push(...neighborRows);

    attempts.push(attempt.summary);
    report.nativeLinkNormalization = {...attempt.summary,
      observations: normalizerRows,
      attempts: attempts.map(item => ({...item}))};
    report.nativeLinkObservations = linkObservations;
    selected = qualifyObservations([...linkObservations, ...normalizerRows],
      storageSize, addressPlanner);
    if (selected) report.nativeLinkSelection = selected;
    await save();
    if (!attempt.graphSucceeded) {
      if (attempt.cleanupErrors.length) {
        report.replayUnsafe = {
          stage: 'native-link-normalizer',
          reason: 'owned-domain-cleanup-failed',
          checkpoint: attempt.summary.execution.failureCheckpoint,
          cleanupErrors: attempt.cleanupErrors,
        };
        await save();
        throw Error(
          'Failed native-link normalizer did not close every owned domain');
      }
      const afterFailure = await settledMemory();
      const expectedFree = attempt.summary.baselineFree;
      const restored = afterFailure.stable && afterFailure.free === expectedFree &&
        !attempt.cleanupErrors.length;

      attempt.summary.afterFailure = afterFailure;
      report.nativeLinkNormalization.afterFailure = afterFailure;
      report.nativeLinkNormalization.attempts.at(-1).afterFailure = afterFailure;
      const interferenceCheckpoint =
        attempt.summary.execution.failureCheckpoint;
      const classification = classifyNormalizerFailure({
        checkpoint: interferenceCheckpoint,
        restored,
        cleanup: attempt.summary.cleanup,
      });

      if (classification.kind === 'interference') {
        const delta = afterFailure.free - expectedFree;
        const evidence = {
          stage: 'native-link-normalizer',
          checkpoint: interferenceCheckpoint,
          expectedFree,
          observedFree: afterFailure.free,
          delta,
          stable: afterFailure.stable,
          ownedDomainsClosed: true,
          reason: classification.reason,
          interval: attempt.summary.failureState,
          noFurtherCopy: true,
          action: 'cleanup-and-restart-stage2',
        };

        report.allocatorInterference = evidence;
        await save();
        const error = Error(
          'FS allocator activity interrupted native-link discovery');

        error.stage2AllocatorInterference = evidence;
        throw error;
      }
      if (classification.kind === 'unsafe-owned-domain-cleanup') {
        report.replayUnsafe = {
          stage: 'native-link-normalizer',
          reason: 'owned-domain-cleanup-failed',
          checkpoint: attempt.summary.execution.failureCheckpoint,
          expectedFree,
          observedFree: afterFailure.free,
          stable: afterFailure.stable,
          cleanupErrors: attempt.cleanupErrors,
        };
        await save();

        throw Error(
          'Failed native-link normalizer did not close every owned domain');
      }
      else
        throw Error('On-console native-link normalization failed');
    }
    if (selected || !limit) break;
  }

  if (!selected) {
    const currentFile = path.join(__dirname,
      label + '-native-link-failure-current.bin');
    const previousFile = path.join(__dirname,
      label + '-native-link-failure-previous.bin');
    const currentBytes = await bulk.read(s, output, cacheReadSize);
    const previousBytes = await bulk.read(
      s, priorFailureSnapshot, cacheReadSize);

    await fs.writeFile(currentFile, currentBytes, {mode: 0o600});
    await fs.writeFile(previousFile, previousBytes, {mode: 0o600});
    report.nativeLinkFailure = {
      currentFile,
      currentSha256: hash(currentBytes),
      previousFile,
      previousSha256: hash(previousBytes),
      transition: 'final-domain-normalization-invalidation',
      attempts: attempts.length,
      compactAttemptReachedLimit:
        Boolean(attempts[0]?.candidateLimitReached),
    };
    await save();
  }

  return {candidates: selected ? [selected] : []};
}

module.exports = {discover, qualifyObservations, closeNormalizerDomains,
  classifyNormalizerFailure};
