// Convert the selected cache owner into the retained FS memory channel. This
// owns target selection, native-link discovery, header installation, and
// semantic restoration checks.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {performance} = require('node:perf_hooks');
const {check, u64} = require('./session.cjs');
const ipc = require('../../shared/ipc.cjs');
const {StopRequested, reportWriter} = require('./run-control.cjs');
const stage2WorkerPool = require('./stage2-worker-pool.cjs');
const {knownBackground, backgroundStateForProfile, backgroundOptions,
  oppositeBackgroundDelta} = require('./stage2-background-state.cjs');
const functions = require('../../shared/sdk-functions.json');
const {nulWrites} = require('./cache-address-plan.cjs');
const {DIRTY_BANK_OFFSETS} = require('./stage2-field-copy-machine.cjs');

async function run(context) {
  const {
    state, s, live, native, synchronous, events, code, domain, bulk,
    report, save, label, file, b, root, saved, storage, storageSize,
    output, markerOffset, cacheReadSize, targets,
    storages, fieldCopies,
    normalizationOwnerLimit, normalizationObjectsPerDomain,
    plannerCycle, runSeries, settledMemory, addressPlanner, raw,
    memorySettlePolls, memorySettleIntervalMs,
    takeTarget, protectCandidatePlacement,
    refillNativeLinkRelease,
    stabilizeReservation,
    prepareAddressControl, put, runControl, onStage, onController,
    originalRom, mounts,
    borrowedNativeLinkOwners,
  } = context;
  let addressPlan = null;
  const aliasOffset = (0x1400000);
  const leakOffset = (aliasOffset);
  const outputPoison = 0xa5;
  const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const stabilizePlacement = async (reason, options) => {
    const started = performance.now();
    const result = await stabilizeReservation(reason, options);

    result.elapsedMs = performance.now() - started;
    (report.reservationStabilizations ||= []).push(result);
    await save();
    return result;
  };
  async function storageRequest(label, target, command, data = Buffer.alloc(0),
    options = {}) {
    if (typeof target === 'number')
      return s.ipc(label, target, command, data, options);
    if (target?.kind === 'session')
      return s.ipc(label, target.handle, command, data, options);
    return domain.send(s, label, target.owner.handle,
      domain.wire.domain(target.object, command, data, options),
      {domain: true});
  }

  async function readStorage(target, size, offset = 0, poison = outputPoison,
    downloadSize = size) {
    if (s.rpc.exchange && size <= 0x100 && downloadSize === size) {
      const requestBase = b + 0x2c00000;
      const handle = typeof target === 'number' ? target : target.handle ??
        target.owner.handle;
      const request = target?.kind === 'domain' ? domain.wire.domain(
        target.object, 0, Buffer.concat([u64(offset), u64(size)]),
        {receive: [{address: output, size, mode: 1}]}) : ipc.packet(0,
        Buffer.concat([u64(offset), u64(size)]),
        {receive: [{address: output, size, mode: 1}]});
      const resultOffset = target?.kind === 'domain' ? 0x28 : 0x18;
      const calls = [
        {fn: live.sdk + code.memcpy.offset,
          args: [requestBase, s.rpc.inputAddress, request.length, 0]},
        {fn: live.sdk + functions.memset.offset,
          args: [output, poison, size, 0]},
        {fn: live.sdk + functions.send.offset,
          args: [requestBase, 0x1000, handle, 0]},
        {fn: live.sdk + code.load32.offset,
          args: [requestBase + resultOffset, 0, 0, 0]},
        {fn: live.sdk + code.memcpy.offset,
          args: [s.rpc.outputAddress, output, size, 0]},
      ];
      const exchanged = await s.rpc.exchange(calls, request, size);

      check(exchanged.replies[0].result === Number(BigInt.asUintN(32,
        BigInt(requestBase))), 'Candidate-read request staging failed');
      check(exchanged.replies[1].result === Number(BigInt.asUintN(32,
        BigInt(output))), 'Candidate-read output poisoning failed');
      check(!exchanged.replies[2].result, 'Candidate-read transport failed');
      check(exchanged.replies[4].result === Number(BigInt.asUintN(32,
        BigInt(s.rpc.outputAddress))), 'Candidate-read output capture failed');
      const result = exchanged.replies[3].result;

      await s.record({operation: 'Read candidate content', result,
        offset, size, batched: true});
      return {result: result & 0x3fffff,
        bytes: result ? null : Buffer.from(exchanged.output)};
    }

    // Distinguish a real copy from a successful call that leaves the
    // receive buffer untouched after a malformed cache lookup.
    await s.call('memset', output, poison, size);
    const reply = await storageRequest('Read candidate content', target, 0,
      Buffer.concat([u64(offset), u64(size)]),
      {receive: [{address: output, size, mode: 1}]});

    if (reply.result) return {result: reply.canonicalResult, bytes: null};
    const bytes = !downloadSize ? null : downloadSize >= 0x8000 ?
      await bulk.read(s, output, downloadSize) :
      await s.readOwned(output, downloadSize);

    return {result: reply.canonicalResult, bytes};
  }

  async function readDomainStorageMany(items, size, offset = 0,
    poison = outputPoison) {
    if (!s.rpc.exchange || items.some(item => item?.kind !== 'domain')) {
      const results = [];

      for (const item of items)
        results.push(await readStorage(item, size, offset, poison));
      return results;
    }

    const requestBase = b + 0x2c00000;
    const receiveBase = b + 0x2c10000;
    const stride = Math.ceil(size / 16) * 16;
    const image = Buffer.alloc(items.length * 0x1000);

    items.forEach((item, index) => domain.wire.domain(item.object, 0,
      Buffer.concat([u64(offset), u64(size)]), {receive: [{
        address: receiveBase + index * stride,
        size,
        mode: 1,
      }]}).copy(image, index * 0x1000));

    const calls = [
      {fn: live.sdk + code.memcpy.offset,
        args: [requestBase, s.rpc.inputAddress, image.length, 0]},
      {fn: live.sdk + functions.memset.offset,
        args: [receiveBase, poison, items.length * stride, 0]},
    ];
    items.forEach((item, index) => calls.push(
      {fn: live.sdk + functions.send.offset,
        args: [requestBase + index * 0x1000, 0x1000,
          item.owner.handle, 0]},
      {fn: live.sdk + code.load32.offset,
        args: [requestBase + index * 0x1000 + 0x28, 0, 0, 0]},
    ));
    calls.push({fn: live.sdk + code.memcpy.offset,
      args: [s.rpc.outputAddress, receiveBase, items.length * stride, 0]});

    const exchanged = await s.rpc.exchange(calls, image,
      items.length * stride);

    check(exchanged.replies[0].result === Number(BigInt.asUintN(32,
      BigInt(requestBase))), 'Candidate-read request staging failed');
    check(exchanged.replies[1].result === Number(BigInt.asUintN(32,
      BigInt(receiveBase))), 'Candidate-read output poisoning failed');
    const results = items.map((_, index) => {
      const transport = exchanged.replies[2 + index * 2].result;
      const result = exchanged.replies[3 + index * 2].result;

      check(!transport, 'Candidate-read transport failed');
      return {result, bytes: result ? null : Buffer.from(
        exchanged.output.subarray(index * stride,
          index * stride + size))};
    });
    const final = exchanged.replies[calls.length - 1].result;

    check(final === Number(BigInt.asUintN(32, BigInt(s.rpc.outputAddress))),
      'Candidate-read output capture failed');
    await s.record({operation: 'Read candidate contents',
      count: items.length, size, offset, batched: true});
    return results;
  }

  const nativeHash = require('../app/filesystem.cjs').nativeHash;
  const control = await readStorage(storage, cacheReadSize, 0, outputPoison, 16);

  check(!control.result, 'Cache-range content control failed');
  const controlSha256 = await nativeHash(s, output, cacheReadSize);
  const controlPrefixSha256 = await nativeHash(s, output, 0x4000);
  const controlSnapshot = b + 0xc00000;
  const copiedControl = await s.rpc.call3(live.sdk + code.memcpy.offset,
    controlSnapshot, output, cacheReadSize);

  check(copiedControl === Number(BigInt(controlSnapshot) & 0xffffffffn),
    'Cache-range control snapshot failed');
  const aliasControl = await readStorage(storage, 16, aliasOffset);

  check(!aliasControl.result && !aliasControl.bytes.equals(control.bytes.subarray(0, 16)),
    'Alias control does not distinguish the two offsets');
  const primeBytes = control.bytes.subarray(0, 16);
  async function primeTargets(targets) {
    const primes = await readDomainStorageMany(targets, 16);

    for (const prime of primes) {
      const matches = !prime.result && prime.bytes.equals(primeBytes);

      check(matches, 'Persistent target content differs');
    }
  }

  await primeTargets(targets);
  const reservationGroup = state.placement.group;
  if (reservationGroup.backgroundDelta === undefined)
    reservationGroup.backgroundDelta = backgroundStateForProfile(
      report.targetSaturation?.phaseMix?.selected) ?? 0;

  function fieldPayload(tail) {
    const bytes = Buffer.alloc(markerOffset + tail.length + 1, 'B');
    bytes.write('/..\\');
    tail.copy(bytes, markerOffset);

    return bytes;
  }

  async function copyFields({name, tails, copies = fieldCopies,
    completion = null, preserveReservation = false,
    armReplayUnsafe = null,
    auditLastWaveSummary = false, compoundTriggers = false,
    consoleTransaction = false, consoleTransactionPhases = 1,
    deferRestorationDeltaToSemanticVerification = null}) {
    const phases = [{payloads: tails.map(fieldPayload),
      copies}];
    return runSeries({name: 'cache-' + name,
      phases, completion,
      preserveReservation,
      // Every wave releases the proved target-adjacent page before its guards,
      // then reconstructs that same first-fresh page before semantic readback.
      keepReservationPage: false,
      armReplayUnsafe,
      auditLastWaveSummary, compoundTriggers,
      consoleTransaction, consoleTransactionPhases,
      deferRestorationDeltaToSemanticVerification,
    });
  }

  const copyField = ({tail, ...series}) =>
    copyFields({...series, tails: [tail]});

  async function installCombinedLeak(name) {
    const prefix = Buffer.alloc(0x12);
    prefix.writeBigUInt64LE(BigInt(aliasOffset));
    prefix.writeBigUInt64LE(0x4141414141414141n, 8);
    prefix[0x10] = 1;
    // The last NUL leaves dirty=0 and preserves the genuine handle.
    const steps = nulWrites(prefix);

    return copyFields({name, tails: steps.map(step => step.bytes),
      copies: fieldCopies, preserveReservation: true,
      compoundTriggers: true, auditLastWaveSummary: true,
      deferRestorationDeltaToSemanticVerification:
        oppositeBackgroundDelta(reservationGroup.backgroundDelta)});
  }

  const restoreAliases = async candidates => {
    // A zero-progress copy miss can occur before one target has been selected.
    // Every candidate is already owned, so invalidate and verify all of them
    // at that boundary. A semantic miss after accepted writes never enters
    // this path because its write destination is unknown.
    for (const target of candidates) {
      const reset = await storageRequest('Reset a clean alias cache', target, 5,
        Buffer.concat([u64(2), u64(0), u64(storageSize)]));

      check(!reset.result, 'Clean alias cache invalidation failed');
      const restored = await readStorage(target, 16);

      check(!restored.result && restored.bytes.equals(primeBytes),
        'Candidate prefix changed after restoration');
    }

    state.cacheNeedsRestore = false;
  };

  const restoreAlias = () => restoreAliases([state.candidateHandle]);
  async function selectTargetOwner() {
    state.restoreCandidate = () => restoreAliases([...targets]);
    state.cacheNeedsRestore = true;
    let selectedOwner = null;
    let sequence = 0;

    while (!selectedOwner) {
      const currentAttempt = sequence;
      const backgroundBeforeCopy = reservationGroup.backgroundDelta ?? 0;

      let copied;

      try {
        await stabilizePlacement('target-selection-' + currentAttempt);
        copied = await installCombinedLeak(
          'combined-leak-select-target-' + currentAttempt);
      } catch (error) {
        if (!error.stage2PreWaveSafe) throw error;

        const interference = report.allocatorInterference;

        sequence++;
        (report.targetSelection ||= []).push({attempt: currentAttempt,
          sequence: sequence - 1, owners: targets.length,
          phaseAttempt: 0, selected: [], ordinary: 0,
          miss: 'pre-wave-allocator-interference', interference});
        await save();
        throw error;
      }

      sequence++;
      if (copied.noCopyExhaustion) {
        (report.targetSelection ||= []).push({attempt: currentAttempt,
          sequence: sequence - 1, owners: targets.length,
          phaseAttempt: 0, selected: [], ordinary: 0,
          miss: 'no-copy-exhaustion',
          lastAbortDecisions: copied.lastAbortDecisions,
          lastWave: copied.lastWave,
          lastWaveSummary: copied.lastWaveSummary});
        report.targetSelectionTerminal = {
          afterSequence: sequence - 1,
          owners: targets.length,
          reason: 'no-copy-exhaustion',
          action: 'cleanup-and-restart-stage2',
          replaySafe: true,
        };
        await save();
        break;
      }

      const observations = [];

      const aliases = await readDomainStorageMany(targets, 16, aliasOffset);

      for (const [index, target] of targets.entries()) {
        const aliased = aliases[index];
        const selectedAlias = Boolean(aliased.bytes?.equals(primeBytes));
        const unchanged = Boolean(aliased.bytes?.equals(aliasControl.bytes));

        observations.push({index, target, result: aliased.result,
          observedHex: aliased.bytes?.toString('hex'),
          selectedAlias, unchanged});
      }

      const selected = observations.filter(item => item.selectedAlias);
      const ordinaryOrSelected = observations.every(item =>
        item.selectedAlias || item.unchanged);

      (report.targetSelection ||= []).push({attempt: currentAttempt,
        sequence: sequence - 1,
        owners: observations.length,
        phaseAttempt: 0,
        selected: selected.map(item => item.index),
        ordinary: observations.filter(item => item.unchanged).length,
        evidence: {
          baseline: copied.baseline,
          waveOutcomes: copied.waveOutcomes,
          waveEvidence: copied.waveEvidence,
          lastWaveSummary: copied.lastWaveSummary,
          lastWaveSummaryError: copied.lastWaveSummaryError,
        }});
      if (selected.length > 1 || !ordinaryOrSelected) {
        report.placementUncertain = true;
        await save();

        throw Error('Owned target selection produced ambiguous cache state');
      }

      if (copied.deferredVerification && selected.length === 1) {
        check(report.placementUncertain === true &&
          report.deferredFieldCopyVerification?.profile ===
            'cache-combined-leak-select-target-' + currentAttempt,
        'Target selection lost its deferred semantic marker');
        const finalBackground = await stabilizePlacement(
          'target-selection-semantic-commit', {
            ...backgroundOptions(reservationGroup.backgroundDelta),
            acceptKnownTransition: true,
            settlement: {intervalMs: 10, durationMs: 15000},
          });

        check(knownBackground(finalBackground.backgroundDelta),
          'Target-selection semantic commit ended in an unknown background state');
        report.resolvedTargetSelectionFieldCopyVerification = {
          ...copied.deferredVerification,
          finalBackground,
          semanticVerification: 'exactly-one-owned-target',
        };
        const interference = {
          stage: 'target-selection-semantic-commit',
          expectedFree: copied.baseline.originalBeforeFree,
          observedFree: finalBackground.beforeFree,
          delta: finalBackground.backgroundDelta - backgroundBeforeCopy,
          observedDuringCopyDelta: copied.deferredVerification.delta,
          previousBackgroundDelta: backgroundBeforeCopy,
          backgroundDelta: finalBackground.backgroundDelta,
          knownBcatTransition: true,
          copySemanticallyVerified: true,
          action: 'cleanup-and-restart-stage2',
        };

        report.allocatorInterference = interference;
        report.targetSelectionTerminal = {
          afterSequence: sequence - 1,
          owners: targets.length,
          reason: 'known-background-transition-after-verified-copy',
          semanticVerification: 'exactly-one-owned-target',
          action: 'cleanup-and-restart-stage2',
          replaySafe: true,
        };
        delete report.deferredFieldCopyVerification;
        delete report.placementUncertain;
        await save();

        const error = Error(
          'Known FS allocator activity overlapped target selection');

        error.stage2AllocatorInterference = interference;
        throw error;
      }

      if (selected.length === 1) selectedOwner = selected[0];
      else {
        report.placementUncertain = true;
        report.targetSelectionTerminal = {
          afterSequence: sequence - 1,
          owners: targets.length,
          reason: 'ordinary-after-accepted-writes',
          action: 'clean-reboot-required',
        };
        await save();
        break;
      }
    }

    if (!selectedOwner) {
      if (!report.placementUncertain && state.cacheNeedsRestore)
        await restoreAliases([...targets]);
      await save();

      throw Error('Owned target selection did not identify a clean alias');
    }

    const selectedTarget = targets[selectedOwner.index];

    for (const target of [...targets]) {
      if (target === selectedTarget) continue;
      if (!target.selectionOnly) storages.push(await takeTarget(target));
    }
    state.candidateHandle = await takeTarget(selectedTarget);
    state.restoreCandidate = restoreAlias;
    await save();
    await protectCandidatePlacement();
  }

  await selectTargetOwner();

  async function discoverNativeLink() {
    // Keep this entry clean: its original allocation size is not yet
    // read from native memory, so no content Flush is appropriate.
    state.restoreCandidate = async () => {
      {
        const invalidated = await storageRequest(
          'Invalidate the widened clean cache', state.candidateHandle, 5,
          Buffer.concat([u64(2), u64(0), u64(storageSize)]));

        check(!invalidated.result, 'Widened cache invalidation failed');
        const restored = await readStorage(state.candidateHandle,
          cacheReadSize, 0,
          outputPoison, 0);

        check(!restored.result &&
          await nativeHash(s, output, cacheReadSize) === controlSha256,
        'Content differs after widened cache invalidation');
      }

      state.cacheNeedsRestore = false;
      await save();
    };

    state.cacheNeedsRestore = true;
    await save();
    const beforeRelease = await readStorage(state.candidateHandle,
      cacheReadSize, leakOffset, outputPoison, 0);
    let prefixMatches = false, firstDifference = null;

    if (!beforeRelease.result) {
      const prefixSha256 = await nativeHash(s, output, 0x4000);
      const fullSha256 = await nativeHash(s, output, cacheReadSize);

      prefixMatches = prefixSha256 === controlPrefixSha256;
      firstDifference = fullSha256 !== controlSha256 ? 0x4000 : -1;
    }

    // Adjacent cached blocks can match ordinary content too. Require a
    // matching first block and a later real difference.
    check(!beforeRelease.result && prefixMatches && firstDifference >= 0x4000,
      'Neighbor release did not produce the qualified native over-read');
    await protectCandidatePlacement();
    const discovery = await require('./stage2-native-link-discovery.cjs').discover({
      s, live, native, synchronous, code, domain, bulk,
      label, report, storage, storages, originalRom,
      candidateHandle: state.candidateHandle,
      storageSize: Number(storageSize),
      output, cacheReadSize, leakOffset, poison: outputPoison,
      controlPrefixSha256, controlSnapshot, rootHandle: root,
      normalizationOwnerLimit, normalizationObjectsPerDomain,
      rollingSnapshot: b + 0xd00000,
      priorFailureSnapshot: b + 0xe00000,
      normalizationOutput: b + DIRTY_BANK_OFFSETS.normalizationOutput,
      readStorage, invalidateStorage: (target, operation) => storageRequest(
        operation, target, 5,
        Buffer.concat([u64(2), u64(0), u64(storageSize)])),
      settledMemory, nativeHash, memorySettlePolls, memorySettleIntervalMs,
      addressPlanner,
      borrowedOwners: borrowedNativeLinkOwners?.() || [],
      initialBackgroundState: reservationGroup.backgroundDelta,
      forceNormalizer:
        process.env.NS2_STAGE2_FORCE_NATIVE_LINK_NORMALIZER === '1',
      save, hash,
    });

    const liveAlias = await readStorage(state.candidateHandle, 16,
      leakOffset);

    check(!liveAlias.result && liveAlias.bytes.equals(primeBytes),
      'The widened cache entry changed before final-header installation');
    check(discovery.candidates.length === 1,
      'Native-link discovery found no qualified address pair');

    return discovery;
  }

  const nativeLinkDiscovery = await discoverNativeLink();
  let candidates = nativeLinkDiscovery.candidates;
  const nativeLinkRefill = await refillNativeLinkRelease({
    acceptKnownBackgroundTransition: true,
  });

  if (nativeLinkRefill.backgroundTransition) {
    const interference = {
      stage: 'native-link-refill',
      ...nativeLinkRefill.backgroundTransition,
      action: 'cleanup-and-restart-stage2',
    };
    const error = Error(
      'Known FS allocator activity overlapped native-link refill');

    report.allocatorInterference = interference;
    await save();
    error.stage2AllocatorInterference = interference;
    throw error;
  }

  report.nativeLinkRefill = nativeLinkRefill;

  async function installSignedHeader() {
    const selected = candidates[0];

    addressPlan = await prepareAddressControl(selected.target, candidates);

    // A short input exercises native UTF-8 validation without an overflow.
    // The widened cache entry must survive these ordinary path operations so
    // it can be replaced directly.
    const prefix = Buffer.from('/..\\');
    const invalid = await raw(saved, 7,
      Buffer.concat([prefix, Buffer.from([0xff, 0])]));
    const encodedBytes = Buffer.concat(
      [prefix, addressPlan.writes[0].bytes, Buffer.from([0])]);
    const encoded = await raw(saved, 7, encodedBytes);
    const inputMatches = (await s.readOwned(b + 0x4000,
      encodedBytes.length)).equals(encodedBytes);

    check(invalid.canonicalResult === 0x2eea02 &&
      encoded.canonicalResult === 0x2eec02 && inputMatches,
    'Native pointer encoding control failed');

    const preparedAlias = await readStorage(state.candidateHandle, 16,
      aliasOffset);

    check(!preparedAlias.result && preparedAlias.bytes.equals(primeBytes),
      'The widened cache entry did not survive address preparation');
    report.cacheAddress.install = {deferred: true,
      strategy: 'fused-native-heap-array'};
    report.cacheAddress.bucketPeriod = plannerCycle;
    state.cacheNeedsRestore = false;
    await save();
  }

  await installSignedHeader();

  async function publishRetainedChannel() {
    const address = report.cacheAddress, length = 0x4000;

    let memoryContext;

    async function restoreAddressEntry() {
      const cleanup = address.cleanup ||= {attempts: []};

      for (let attempt = 1; attempt <= 4; attempt++) {
        for (let transition = 1; transition <= 4; transition++) {
          try {
            cleanup.stabilization = await stabilizePlacement(
              'retire-address-entry', backgroundOptions(
                reservationGroup.backgroundDelta));
            break;
          } catch (error) {
            const evidence = error.stage2AllocatorInterference;

            if (!evidence?.knownBackgroundTransition || transition === 4)
              throw error;
            (cleanup.backgroundTransitions ||= []).push({...evidence});
          }
        }

        try {
          const result = await copyField({
            name: 'retire-address-entry',
            tail: Buffer.alloc(0x10, 'B'),
            copies: 1,
            auditLastWaveSummary: true,
            completion: {kind: 'selection', offset: addressPlan.readOffset,
              expected: Buffer.from(address.controlPrefixHex, 'hex'),
              attempts: 10},
            deferRestorationDeltaToSemanticVerification:
              oppositeBackgroundDelta(reservationGroup.backgroundDelta),
          });

          cleanup.attempts.push({attempt, accepted: result.accepted});
          if (result.deferredVerification) {
            check(report.placementUncertain === true &&
              report.deferredFieldCopyVerification?.profile ===
                'cache-retire-address-entry',
            'Address cleanup lost its deferred semantic marker');
            const finalBackground = await stabilizePlacement(
              'retire-address-entry-semantic-commit', {
                ...backgroundOptions(reservationGroup.backgroundDelta),
                acceptKnownTransition: true,
                settlement: {intervalMs: 10, durationMs: 15000},
              });

            check(knownBackground(finalBackground.backgroundDelta),
              'Address cleanup ended in an unknown background state');
            cleanup.resolvedFieldCopyVerification = {
              ...result.deferredVerification,
              finalBackground,
              semanticVerification: 'exact-restored-control-prefix',
            };
            delete report.deferredFieldCopyVerification;
            delete report.placementUncertain;
          }
          if (report.allocatorInterference?.knownBackgroundTransition) {
            report.allocatorInterference.recovered = true;
            report.allocatorInterference.action =
              'continued-cleanup-after-known-background-transition';
          }
          return;
        } catch (error) {
          cleanup.attempts.push({attempt, error: error.message,
            noCopy: error.stage2PreWaveSafe === true});
          if (error.stage2PlacementInvalidated) {
            report.allocatorInterference.action =
              'clean-reboot-required-after-cache-restoration-placement-loss';
            await save();
            throw error;
          }
          if (!error.stage2PreWaveSafe || attempt === 4) throw error;
        }
      }
    }

    // Never flush or invalidate a redirected dirty entry. Clearing
    // its valid byte makes finalization skip the synthetic pointer.
    state.restoreCandidate = async () => {
      if (report.retainedMemory?.promoted) {
        await require("../retained/retained-memory.cjs").retire(memoryContext);
        state.cacheNeedsRestore = false;
        await save();

        return;
      }
      if (deferredSignedBootstrap && !address.install.triggered) {
        state.cacheNeedsRestore = false;
        await save();
        return;
      }

      await restoreAddressEntry();
      state.cacheNeedsRestore = false;
      await save();
    };

    const deferredSignedBootstrap = address.install?.deferred === true;

    state.cacheNeedsRestore = !deferredSignedBootstrap;
    address.readResults = [0];
    if (deferredSignedBootstrap) {
      address.qualification = 'deferred-fused-transaction';
      address.readVerified = false;
    } else {
      address.outputSha256 = address.finalDigest;
      address.qualification = 'on-device-hash';
      address.differsFromContent = address.outputSha256 !==
        address.controlSha256;
      address.differsFromPoison = address.outputSha256 !==
        hash(Buffer.alloc(length, 0xa5));
      address.readVerified = address.readResults[0] === 0 &&
        address.differsFromContent && address.differsFromPoison;
    }
    await save();
    check(deferredSignedBootstrap || address.readVerified,
      'The native address read did not pass its poison and content controls');
    address.writeQualification = 'retained-promotion';
    const controller = require("./fs-memory-control.cjs");
    const nativeJournal = path.join(__dirname,
      label + '-retained-native-request.json');
    let nativeEntry = null;
    const writeNativeRequest = reportWriter(nativeJournal, () => nativeEntry);

    async function saveNativeRequest(retainedState) {
      nativeEntry = {session: live.session, report: file,
        at: new Date().toISOString(),
        corruptionCount: retainedState.corruptionCount,
        pointer: retainedState.pointer,
        pending: retainedState.pending || report.memoryControl?.pending || null,
        request: retainedState.nativeRequest};
      await writeNativeRequest();
    }

    async function retainedSave() {
      await save();
      if (!report.retainedMemory?.nativeRequest)
        await fs.rm(nativeJournal, {force: true});
    }

    async function stopStage2Workers() {
      const workerPool = state.workerPool;

      if (!workerPool || workerPool.stopped)
        return report.workerPoolStop || null;
      report.workerPoolStop = await stage2WorkerPool.stop(
        s, native, events, workerPool);
      await save();

      return report.workerPoolStop;
    }

    const controllerState = () => ({
      threads: [...s.threads],
      workers: (state.workerPool?.workers || []).map(worker => ({
        thread: worker.thread, joined: worker.joined,
        controlFlow: worker.controlFlow,
      })),
      released: state.workerPool?.released || false,
    });

    memoryContext = {s, live, report, file, label,
      storageSize: Number(storageSize), initialPlan: addressPlan,
      copyField, copyFields,
      readStorage, candidateHandle: state.candidateHandle,
      input: b + 0xb0000, put, runControl, nativeJournal,
      save: retainedSave, saveNativeRequest, stopStage2Workers,
      stabilizeReservation: stabilizePlacement, onStage,
      onController, controllerState, artifacts: {mounts},
      transaction: context.transaction};
    await controller.serve(memoryContext);
    if (state.abandoned) throw new StopRequested();
    await state.restoreCandidate();
  }

  await publishRetainedChannel();

  await s.close(state.candidateHandle);
  state.candidateHandle = null;
  report.cacheAddress.backingAudit = {performed: false};
}

module.exports = {run};
