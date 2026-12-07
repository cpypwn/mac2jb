// Discover one absolute FS buffer-arena address from a widened cache read.
// This module owns only buddy-arena observation and recovery. StandardAllocator
// placement and the race that creates the widened entry remain outside it.
const fs = require('node:fs/promises');
const path = require('node:path');
const discoveryProgram =
  require('./stage2-native-link-normalizer-compact-plan.cjs');
const {knownBackground, classifyBackgroundTransition} =
  require('./stage2-background-state.cjs');
const {PROGRESSIVE_SPAN, candidateProof} =
  require('./native-pool-proof.cjs');
const {lowerWindow} = require('../retained/lower-window.cjs');
const functions = require('../../shared/sdk-functions.json');

const check = (ok, message) => { if (!ok) throw Error(message); };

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
    addressPlanner, save, hash,
    borrowedOwners = [], initialBackgroundState,
  } = options;
  const linkObservations = [];

  const releaseTargets = options.forceNormalizer ? [] :
    [storage, ...storages, originalRom].filter(Boolean);

  const geometry = {
    stateBase: s.base + 0x2200000,
    tableBase: s.base + 0x2280000,
    tableLimit: s.base + 0x2400000,
    packetBase: s.base + 0x2700000,
    packetLimit: s.base + 0x2a00000,
  };
  async function closeNormalizerDomains(bytes, built) {
    const errors = [];

    for (let group = built.domainCount - 1; group >= 0; group--) {
      const handle = bytes.readUInt32LE(built.state.domainHandles + group * 4);

      if (!handle) continue;
      const closed = await s.rpc.call3(live.sdk + functions.close.offset,
        handle, 0, 0);

      if (closed) errors.push({group, handle, result: closed});
    }

    return errors;
  }
  async function runDiscovery(candidateLimit, attempt, neighbors,
    ownerLimit = normalizationOwnerLimit) {
    const built = discoveryProgram.build({sdk: live.sdk, code, ...geometry,
      rootHandle: options.rootHandle, candidateHandle, storageSize,
      output,
      controlSnapshot: options.controlSnapshot,
      rollingSnapshot, priorFailureSnapshot, normalizationOutput,
      cacheReadSize, leakOffset, poison, controlPrefixSha256,
      ownerLimit,
      objectsPerDomain: normalizationObjectsPerDomain,
      candidateLimit,
      releaseTargets: neighbors,
      memorySettlePolls: options.memorySettlePolls,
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
    } catch (error) {
      stateBytes = await s.readOwned(geometry.stateBase, built.state.bytes);
      await closeNormalizerDomains(stateBytes, built);

      throw error;
    }

    const status = stateBytes.readUInt32LE(built.state.status);
    const phase = stateBytes.readUInt32LE(built.state.phase);
    const graphSucceeded = result.terminal === 'success' && status === 1;
    const cleanupErrors = graphSucceeded ? [] :
      await closeNormalizerDomains(stateBytes, built);
    const observationCount = Number(stateBytes.readBigUInt64LE(
      built.state.observationCount));
    const neighborObservationCount = Number(stateBytes.readBigUInt64LE(
      built.state.neighborObservationCount));
    const observationCursor = Number(stateBytes.readBigUInt64LE(
      built.state.observationCursor));

    check(Number.isSafeInteger(observationCount) && observationCount >= 0 &&
      observationCount <= built.observationCapacity &&
      Number.isSafeInteger(neighborObservationCount) &&
      neighborObservationCount >= 0 &&
      neighborObservationCount <= observationCount &&
      observationCursor === geometry.stateBase + built.state.observations +
        observationCount * built.observationBytes,
    'Native-link normalizer observation table is invalid');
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
    const failureState = graphSucceeded ? undefined : {
      phase,
      expectedFree: baselineFree,
      memoryPrevious: Number(stateBytes.readBigUInt64LE(
        built.state.memoryPrevious)),
      memoryCurrent: Number(stateBytes.readBigUInt64LE(
        built.state.memoryCurrent)),
      memoryRemaining: Number(stateBytes.readBigUInt64LE(
        built.state.memoryRemaining)),
      liveDomainHandles: Array.from({length: built.domainCount}, (_, index) =>
        stateBytes.readUInt32LE(built.state.domainHandles + index * 4))
        .filter(Boolean),
    };

    check(Number.isSafeInteger(baselineFree) && baselineFree >= 0,
      'Native-link baseline accounting is invalid');
    const summary = {
      attempt, route: fullNormalizerUsed ?
        built.ownedCount ? 'arena-normalization' :
          'borrowed-owner-normalization' : 'existing-neighbors',
      ownerLimit,
      candidateLimit, pairFound, candidateLimitReached, baselineFree,
      execution: {terminal: result.terminal, status,
        result: result.result.toString(),
        ...(graphSucceeded ? {} : {failureCheckpoint: phase})},
      ...(failureState ? {failureState} : {}),
      packetUpload, packetBytes: built.packetImage.length,
      rows: prepared.vm.rows, instructions: prepared.vm.instructions,
      scans: built.scans, borrowedOwners: built.borrowedCount,
      freshOwners: built.ownedCount,
      observationCount, neighborObservationCount,
      cleanupErrors,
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
      const afterFailure = await settledMemory();
      const expectedFree = attempt.summary.baselineFree;
      const restored = afterFailure.stable && afterFailure.free === expectedFree &&
        !attempt.cleanupErrors.length;

      attempt.summary.afterFailure = afterFailure;
      report.nativeLinkNormalization.afterFailure = afterFailure;
      report.nativeLinkNormalization.attempts.at(-1).afterFailure = afterFailure;
      const interferenceCheckpoint =
        attempt.summary.execution.failureCheckpoint;
      const settledInterference = !restored &&
        [8, 61].includes(interferenceCheckpoint) &&
        !attempt.cleanupErrors.length &&
        attempt.summary.failureState?.liveDomainHandles.length === 0 &&
        afterFailure.stable;

      if (settledInterference) {
        const delta = afterFailure.free - expectedFree;
        const transition = knownBackground(initialBackgroundState) ?
          classifyBackgroundTransition(initialBackgroundState, delta) : null;
        const observedBackgroundState = transition?.backgroundDelta ?? null;
        const knownBcatTransition =
          transition?.knownBackgroundTransition === true;
        const evidence = {
          stage: 'native-link-normalizer',
          checkpoint: interferenceCheckpoint,
          expectedFree,
          observedFree: afterFailure.free,
          delta,
          stable: true,
          ownedDomainsClosed: true,
          knownBcatTransition,
          initialBackgroundState,
          observedBackgroundState,
          action: knownBcatTransition ? 'cleanup-and-restart-stage2' :
              'clean-reboot-required-after-post-placement-interference',
        };

        report.allocatorInterference = evidence;
        await save();
        if (knownBcatTransition) {
          const error = Error(
            'Known FS allocator activity interrupted native-link discovery');

          error.stage2AllocatorInterference = evidence;
          throw error;
        }

        // Aggregate restoration cannot reconstruct the dependency free-list
        // order after a post-placement transition. Do not let the generic
        // same-boot retry rebuild from that unknown topology.
        report.placementUncertain = true;
        await save();

        throw Error(
          'FS allocator activity overlapped native-link discovery');
      }
      if (!restored) {
        report.replayUnsafe = {
          stage: 'native-link-normalizer',
          reason: 'allocator-geometry-not-restored',
          checkpoint: attempt.summary.execution.failureCheckpoint,
          expectedFree,
          observedFree: afterFailure.free,
          stable: afterFailure.stable,
          cleanupErrors: attempt.cleanupErrors,
        };
        await save();

        throw Error(
          'Failed native-link normalizer did not restore general-heap geometry');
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

module.exports = {discover, qualifyObservations};
