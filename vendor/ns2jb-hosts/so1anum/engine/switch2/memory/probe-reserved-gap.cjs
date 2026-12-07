// Coordinate Stage 2: inspect the application, shape FS allocations, launch
// persistent workers, publish a retained memory channel, and own cleanup.
const fs = require('node:fs/promises');
const path = require('node:path');
const {connect, check, u64} = require("./session.cjs");
const {RunControl, StopRequested, reportWriter} = require("./run-control.cjs");
const {paths, pathPackets, pathBatch} = require("./paths.cjs");
const stage2WorkerPool = require("./stage2-worker-pool.cjs");
const stage2WaveSummary = require("./stage2-wave-summary.cjs");
const stage2Placement = require("./stage2-placement.cjs");
const stage2TargetSaturation = require('./stage2-target-saturation.cjs');
const {BCAT_ALLOCATION_BYTES} = require('./stage2-background-state.cjs');
const stage2Reservation = require("./stage2-reservation-plan.cjs");
const {entryStatesForTemporaryMount, sampleEntryBaseline} =
  require('./stage2-entry-baseline.cjs');
const {packet} = require("../../shared/ipc.cjs");
const transport = require("../../shared/rpc.cjs");
const functions = require("../../shared/sdk-functions.json");
const scratchOwners = require("../scratch-owners.cjs");
const fieldCopyMachine = require('./stage2-field-copy-machine.cjs');
const normalizedPath = require('./normalized-path.cjs');

async function main(options = {}) {
  const announce = row => {
    options.onStage?.(row);
    console.log(JSON.stringify(row));
  };

  // Fixed geometry and bounded attempts from the Switch 2 hardware run.
  const markerOffset = 0x340;
  const cacheReadSize = 0x100000;
  const normalizationOwnerLimit = 96, normalizationObjectsPerDomain = 10;
  const releaseSettleDelayNs = 8000000;
  const releaseLeadDelayNs = 2000000;
  const triggerDelayNs = 2000000;
  // The wave predicate proves scheduling and allocator restoration, not the
  // write destination. A semantic miss after one accepted header copy is an
  // uncertain terminal. A proven no-copy miss cleans up and restarts Stage 2.
  const class2ObjectsPerPage = stage2Reservation.PAGE_OBJECTS;
  const reservationObjectsPerWave = stage2Reservation.OBJECT_COUNT;

  const fieldCopies = 1;
  const maxFieldCopies = fieldCopies;
  const maxFieldSequence = 7;

  const pinAllocationBytes = 13616, parkingBatchObjects = 7;
  const parkingBatchBytes = parkingBatchObjects * 0x20;

  const targetNormalizationLight = 8;
  const targetPrimerHeavy = 8, targetPrimerReplacements = 1;
  const dataFilesystemAllocationBytes = 7584;

  // Retain enough early one-page pressure to consume the measured central
  // fragmentation before constructing the gap.
  // Retained full-heap snapshots contain at most 193 pre-existing class-2
  // holes and no active thread caches. Earlier smaller populations left the
  // reservation in a shorter central extent than the following class-51
  // allocation. The retained pressure and three-page drainer cover the
  // measured central fragmentation before the protected reservation.
  // Keep eleven retained pressure groups, then use fifteen disposable groups.
  // The later hundred-page pressure burst exhausts every empirically observed
  // short extent while retaining the proven reservation/target geometry.
  const capturedMounts = options.mounts || require('../app/mounts.json');
  const temporaryMount = capturedMounts.temporaryMount ||
    (capturedMounts.mounts.some(item => item.name === 'tmp') ? 'tmp' : 'save');
  const entryAllocatorStates = entryStatesForTemporaryMount(temporaryMount);
  // After the retained normalizers and primers, 100 qualified clean boots
  // converged on one exact free-byte value per edition. The only natural
  // alternate observed at this boundary is the persistent BCAT/news graph at
  // exactly -0xe040. Unknown clean-entry populations stop before placement.
  const ordinaryTargetPhaseFree = temporaryMount === 'tmp' ?
    3381904 : 3410608;
  const initialParkingGroups = 26;
  const initialFragmentGroups = 8, fragmentObjectsPerSpan = 59;
  // Retain one extra class-13 object so Commit's transient allocation reuses
  // that partial span instead of splitting another central extent.
  const fragmentAnchorObjects = 1;
  const manufacturedGapGroups = 15;
  // Preserve the established full/demo boundary population. Reservation
  // ownership is synchronized independently of this residual class-2 phase.
  const gapBoundaryExtraObjects = temporaryMount === 'tmp' ? 28 : 33;
  const reservationBlockerObjects = 440;

  // Keep eleven one-page pressure groups live, but create the disposable burst
  // from a fresh uninterrupted population only after every other setup
  // allocation.
  const parkingObjectCount = class2ObjectsPerPage *
    (initialParkingGroups - manufacturedGapGroups);

  // Preserve the qualified target-root capacity while the obsolete local
  // target-phase continuation is removed from the control flow.
  const initialTargetOwners = 1;
  const targetObjectCapacity = 3 +
    targetNormalizationLight + targetPrimerHeavy + 8;

  // A wave that aborts before IPC is safe to repeat, while exhausting the
  // series after one or more qualified copies leaves a multi-field update
  // incomplete.  Use the complete 8-KiB outcome ledger (168 entries for the
  // seven-field sequence) so normal accounting jitter cannot manufacture an
  // avoidable unsafe terminal.  This does not add work to the fast path: the
  // coordinator still exits as soon as every required copy qualifies.
  const fieldCopyAttemptFactor = 24;
  const reservationAccountingPollLimit = 16;
  const reservationAccountingPollDelayMs = 10;

  // This path runs only when a completed wave has not yet restored the exact
  // pre-wave free-byte count. Keep the equality requirement, but allow a rare
  // delayed release up to two seconds before declaring the session unsafe.
  const memorySettlePolls = 100, memorySettleIntervalMs = 20;

  const plannerCycle = 0x28000;
  const addressPlanner = (target, size) => require('./signed-cache-plan.cjs').plan(target, size, plannerCycle);
  const label = 'reserved-gap-' + Date.now(), file = path.join(__dirname, label + '.json');

  const sessionBytes = 0x3300000;
  const {s, live, directory} = await connect(label, sessionBytes);

  s.bulkUploads = true;
  s.uploadThreshold = (256);
  const domain = require(path.join(directory, 'domain.cjs'));
  const mounted = require(path.join(directory, 'mounted-save.cjs'));
  const events = require(path.join(directory, 'events.cjs'));
  const timing = require(path.join(directory, 'timing.cjs'));
  const affinity = require(path.join(directory, 'affinity.cjs'));
  const native = require(path.join(directory, 'native-worker.cjs'));
  const synchronous = require(path.join(directory, 'synchronous.cjs'));
  const bulk = require(path.join(directory, 'bulk-transfer.cjs'));
  const {verifyWorkerCode, verificationEntries: workerVerificationEntries, code} =
    require(path.join(directory, 'worker.cjs'));
  const {normal, raw} = paths(s, domain);

  const b = s.base, master = b + 0x3000,
    groupReleased = b + 0x3020;
  const commitLaunched = b + 0x3040,
    commitRelease = b + 0x3090,
    alternateMaster = b + 0x3070;

  // SignalLightEvent uses an exclusive load/store loop. Keep the independently
  // signaled worker completions out of the same reservation granule.
  const completionEventSpacing = 0x100;
  const completionGates = Array.from({length: 4}, (_, index) =>
    b + 0x50000 + index * completionEventSpacing);

  const poolStopFlag = b + 0x2a28;
  const poolResultBanks = [b + 0x4a000, b + 0x4b000], poolSentinel = b + 0x4c000;
  const poolCompletionResultBanks = [b + 0x4d000, b + 0x4e000];

  const completedFlag = b + 0x2a08, completedDecision = b + 0x2a0c;
  const zeroByte = b + 0x2a1c;
  const guardExpectedFree = b + 0x2a40;
  const guardExpectedTransient70 = b + 0x2a48;
  const guardExpectedTransientB0 = b + 0x2a50;
  const guardAccountingCharge = 0xcc0;
  const guardAccountingDelayNs = triggerDelayNs;

  const gates = [], workers = [], created = [], storages = [];
  const scratch = '/NS2_GAP_' + Date.now();

  // Touch distinct 16-KiB save blocks with minimal writes. Direct FS hooks
  // show that this makes Commit hold the save-wide mutex continuously without
  // paying for a large contiguous File.Write.
  const writeSize = fieldCopyMachine.RETAINED_COMMIT_DIRTY_BLOCKS * 0x4000;
  const commitWrites = Array.from({
    length: fieldCopyMachine.RETAINED_COMMIT_DIRTY_BLOCKS,
  }, (_, index) =>
    ({offset: index * 0x4000, size: 1}));
  const writeData = b + 0x1000000, output = b + 0xa00000;
  const requestIndex = Object.freeze({commit: 0, guard0: 1,
    guard1: 2, trigger: 3});
  const requests = Array.from({length: 4}, (_, i) => b + 0x10000 + i * 4096);
  const guardAccountingBuffer = b + 0x1c000,
    guardAccountingResetBuffer = b + 0x1b000;
  const triggerInput = b + 0x30000;
  const fieldMachineStateBase = b + 0x2000000;
  const compoundTriggerFlag = b + 0x2a58;
  const compoundTriggerRunFlag = b + 0x2a60;
  // The fused retained helper and trigger worker exchange persistent phase
  // words through Horizon's raw address arbiter, avoiding both a host round
  // trip and the LightEvent state machine that hung in hardware trials.
  const transactionPaused = b + 0x50400;
  const transactionContinue = b + 0x50500;
  const transactionPaused2 = b + 0x50600;
  const transactionContinue2 = b + 0x50700;
  const compoundTriggerInputs = Array.from({length: maxFieldSequence},
    (_, index) => triggerInput + index * 0x800);
  const compoundTriggerRequests = [requests[requestIndex.trigger],
    ...Array.from({length: maxFieldSequence - 1},
      (_, index) => b + 0x34000 + index * 0x1000)];
  const compoundTriggerTemplates = [requests[requestIndex.trigger],
    ...Array.from({length: maxFieldSequence - 1},
      (_, index) => b + 0x3a000 + index * 0x1000)];
  const memoryRequest = b + 0x48000, memoryTemplate = b + 0x49000;
  const pathSetupBase = b + 0x800000, requestTemplateBase = b + 0x900000;
  const placementRequestArenaBase = b + 0x1100000;
  const placementRequestArenaLimit = b + 0x1800000;
  const reservationReleaseBase = b + 0x1f00000;
  const reservationReleaseTemplate = b + 0x1fa0000;

  const report = {session: live.session, scratch,
    started: new Date().toISOString(), cases: []};
  let saved, temporary, root, originalRom, scratchOwner, placement;
  let targetSaturation = null;
  const state = {
    placement: stage2Placement.createState(),
    workerPool: null,
    candidateHandle: null,
    cacheNeedsRestore: false,
    restoreCandidate: null,
    abandoned: false,
  };
  let addressPlan;

  function persistentWorkersParked() {
    const parked = (state.workerPool?.workers || [])
      .filter(worker => !worker.joined);

    return !state.workerPool?.released &&
      parked.length === s.threads.size &&
      parked.every(worker => s.threads.has(worker.thread));
  }

  const save = reportWriter(file, () => ({...report, metrics: s.metrics, retained: {
    base: s.base, bytes: s.bytes, handles: [...s.handles], threads: [...s.threads],
    saved, temporary, root,
    placement: state.placement,
    candidateHandle: state.candidateHandle,
    originalRom, cacheNeedsRestore: state.cacheNeedsRestore,
    created, storages, gates, workers: workers.map(worker => ({label: worker.label,
      thread: worker.thread, joined: worker.joined,
      controlFlow: worker.controlFlow})),
    released: state.workerPool?.released || false,
    targetSaturation: targetSaturation?.state || null,
  }}));
  const runControl = new RunControl({id: label, save});

  options.onControl?.({
    abandon() {
      state.abandoned = true;
      report.placementUncertain = true;
      runControl.stopSignal();
    },
    stopping() {return runControl.state.mode !== 'running';},
  });
  report.control = runControl.state;
  const call = (offset, args = [0, 0, 0, 0], name) => ({function: live.sdk + offset, args, name});
  const wait = address => call(events.code.wait.offset, [address, 0, 0, 0]);
  const signal = address => call(events.code.signal.offset, [address, 0, 0, 0]);
  const sleep = nanoseconds => call(code.sleep.offset, [nanoseconds, 0, 0, 0]);
  const waitWord = (address, name) => ({
    ...call(events.code.signalAddress.offset,
      [address, 1, 1, 1], name + 'Consume'),
    waitAddressCall: call(events.code.waitAddress.offset,
      [address, 2, 0, -1], name + 'AddressWait'),
    waitAddressReadyOnZero: true,
  });
  // The address word advances atomically from 0 (waiting) to 1 (published),
  // then the waiter consumes it from 1 to 2. This keeps both publication and
  // consumption inside the address arbiter and supplies release/acquire
  // ordering for the transaction data protected by the handoff.
  const publishWord = (address, name) => [
    call(events.code.signalAddress.offset,
      [address, 1, 0, 1], name + 'Publish'),
  ];
  const tick = name => call(timing.code.tick.offset, undefined, name);
  const send = (address, handle, name) => ({...call(functions.send.offset,
    [address, 4096, handle, 0], name), kind: 'ipc'});
  const copyWord = (destination, source, name) => call(0x586fb0, [destination, source, 4, 0], name);
  const setByte = (destination, value, name) => call(functions.memset.offset, [destination, value, 1, 0], name);

  function context(bytes, value = 9) {
    const at = domain.wire.dataStart(bytes);

    bytes.writeUInt32LE((bytes.readUInt32LE() & 0xffff0000) | 6);
    bytes.writeUInt32LE(1, at + 4);
    bytes.writeUInt32LE(value, at + 12);

    return bytes;
  }

  async function cloneMany(handles) {
    const base = b + 0x700000;
    const image = Buffer.alloc(handles.length * 4096);

    for (let index = 0; index < handles.length; index++)
      domain.wire.control(2).copy(image, index * 4096);
    await s.write(base, image);
    const transports = await s.rpc.batch(handles.map((handle, index) => ({
      fn: live.sdk + functions.send.offset,
      args: [base + index * 4096, 4096, handle, 0],
    })));

    check(transports.every(reply => reply.result === 0),
      'Gap client clone batch transport failed');
    const replies = await s.readOwnedMany(handles.map((_, index) =>
      ({address: base + index * 4096, bytes: 64})));
    const clones = replies.map(bytes => domain.oneHandle(domain.wire.response(bytes)));

    clones.forEach(handle => s.handles.add(handle));

    return clones;
  }

  async function put(address, bytes) {
    const aligned = Buffer.alloc(Math.ceil(bytes.length / 4) * 4);

    bytes.copy(aligned);
    await s.write(address, aligned);

    return bytes.length;
  }

  placement = stage2Placement.create({
    state: state.placement, s, live, domain, synchronous, code, functions,
    save, label, b, getRoot: () => root,
    persistentWorkersParked, memoryRequest, memoryTemplate, requestTemplateBase,
    placementRequestArenaBase, placementRequestArenaLimit,
    class2ObjectsPerPage, reservationObjectsPerWave,
    memorySettlePolls, memorySettleIntervalMs,
    initialParkingGroups,
    initialFragmentGroups, fragmentObjectsPerSpan, fragmentAnchorObjects,
    manufacturedGapGroups,
    gapBoundaryExtraObjects, reservationBlockerObjects,
    parkingBatchObjects,
    parkingObjectCount, parkingBatchBytes, pinAllocationBytes,
    targetNormalizationLight, targetPrimerHeavy, targetPrimerReplacements,
    dataFilesystemAllocationBytes,
    knownBackgroundAllocationBytes: BCAT_ALLOCATION_BYTES,
    targetObjectCapacity,
    persistentReservationOwner: true,
    reservationReleaseBase,
    reservationReleaseTemplate,
    onAllocatorInterference: async evidence => {
      const delta = Number.isFinite(evidence.observedBytes) &&
          Number.isFinite(evidence.expectedBytes) ?
        evidence.observedBytes - evidence.expectedBytes :
        Number.isFinite(evidence.persistentDelta) ?
          evidence.persistentDelta : null;
      const knownBcatOverlap = delta === BCAT_ALLOCATION_BYTES;

      if (knownBcatOverlap) {
        evidence = {...evidence, knownBcatOverlap: true,
          action: evidence.recovered === true ? evidence.action :
            'cleanup-and-restart-stage2'};
      }
      report.allocatorInterference = evidence;
      await save();
    },
  });

  try {
    await runControl.start();
    announce({stage: 'connected', file, control: runControl.state});
    await runControl.checkpoint('before setup');
    await s.verifyCodeMany([
      ...workerVerificationEntries(),
      ...events.verificationEntries(),
      ...timing.verificationEntries(),
      ...affinity.verificationEntries(),
    ], code.memcpy);
    await verifyWorkerCode(s);
    await events.verify(s);
    const frequency = await timing.verify(s), mask = await affinity.available(s);
    const cores = Array.from({length: 32}, (_, i) => 1n << BigInt(i)).filter(bit => bit & mask);

    check(cores.length >= 6, 'Stage-2 requires six application CPU cores');
    check(capturedMounts.session === live.session,
      'Mount inspection belongs to another boot');
    const copiedFilesystems = await mounted.cloneMountedObjects(s,
      temporaryMount === 'tmp' ? ['save', 'tmp'] : ['save'], capturedMounts);

    saved = copiedFilesystems.save.handle;
    temporary = temporaryMount === 'tmp' ? copiedFilesystems.tmp.handle : saved;
    report.mountPlan = {save: 'save', temporary: temporaryMount};
    report.placementConfig = {initialParkingGroups, manufacturedGapGroups,
      gapBoundaryExtraObjects,
      reservationBlockerObjects,
      extentPressureObjects: stage2Reservation.EXTENT_PRESSURE_OBJECTS};
    const cleanupScratch = require('../cleanup-scratch.cjs');
    const previousScratch = await cleanupScratch.previousScratch();
    const inventory = await require('./scratch-preflight.cjs').inventory(
      s, live, synchronous, code, {save: saved, tmp: temporary}, label);
    const scratchPreflight = await cleanupScratch.reconcileMounted(s,
      {save: saved, tmp: temporary}, {
        previous: previousScratch,
        roots: inventory.roots,
        inventory: inventory.summary,
        fallbackReason: inventory.summary.needsHostInspection ?
          'console inventory exceeded its bounded root capacity' : null,
      });

    report.scratchPreflight = {inventory: inventory.summary,
      candidates: scratchPreflight.candidates,
      removed: scratchPreflight.removed,
      retiredOwners: scratchPreflight.retiredOwners,
      verified: scratchPreflight.verified};
    scratchOwner = await scratchOwners.registerScratchOwner(__dirname,
      {session: live.session, source: file, scratch});
    report.scratchOwner = scratchOwner;
    await save();
    root = await s.openService('fsp-srv');
    check(!(await s.ipc('Initialize gap root', root, 1, u64(0), {pid: true})).result, 'Root initialization failed');
    const initialAllocatorBaseline = await sampleEntryBaseline({
      entryStates: entryAllocatorStates,
      async sample() {
        const reply = await s.ipc(
          'Sample initial Stage-2 allocator', root, 1009);

        check(!reply.result && reply.data.length >= 48,
          'Initial Stage-2 allocator sample failed');
        return Number(reply.data.readBigUInt64LE(40));
      },
    });

    report.initialAllocatorBaseline = initialAllocatorBaseline;
    if (!initialAllocatorBaseline.accepted) {
      report.allocatorInterference = {
        stage: 'stage2-entry',
        expectedStates: entryAllocatorStates,
        observedFree: initialAllocatorBaseline.observedFree,
        stable: initialAllocatorBaseline.samples.length >= 2 &&
          initialAllocatorBaseline.samples.at(-1).free ===
            initialAllocatorBaseline.samples.at(-2).free,
        action: 'cleanup-and-restart-stage2',
      };
      await save();
      const hex = value => '0x' + value.toString(16);

      throw Error('Unrecognized FS allocator baseline for ' + temporaryMount +
        ': observed ' + hex(initialAllocatorBaseline.observedFree) +
        '; expected ordinary ' + hex(entryAllocatorStates.ordinaryFree) +
        ' or stable BCAT ' + hex(entryAllocatorStates.stableBcatFree) +
        '. Stage 2 stopped before heap placement; please report this value.');
    }
    if (report.initialAllocatorBaseline.profile === 'stable-bcat') {
      report.allocatorInterference = {
        stage: 'stage2-entry',
        expectedFree: entryAllocatorStates.ordinaryFree,
        observedFree: initialAllocatorBaseline.effectiveFree,
        delta: initialAllocatorBaseline.effectiveFree -
          entryAllocatorStates.ordinaryFree,
        stable: true,
        stableMs: initialAllocatorBaseline.stableMs,
        recovered: true,
        knownBcatTransition: true,
        action: 'accept-stable-bcat-entry',
      };
    }
    await save();
    await placement.initialize();
    const memoryTemplateBytes = Buffer.alloc(4096);

    packet(1009).copy(memoryTemplateBytes);
    await s.write(memoryTemplate, memoryTemplateBytes);
    originalRom = (await mounted.cloneMountedObjects(s, ['rom'],
      capturedMounts)).rom.handle;
    const spaceRequirements = temporary === saved ?
      [['save', saved, writeSize + 0x400000 + 0x10000]] :
      [['save', saved, writeSize + 0x400000]];

    for (const [name, handle, bytes] of spaceRequirements) {
      const space = await normal(handle, 11, '/');
      const free = space.result ? 0n : space.data.readBigUInt64LE();

      check(!space.result && free > BigInt(bytes),
        'Insufficient ' + name + ' space');
      check((await normal(handle, 7, scratch)).canonicalResult === 0x202, 'Scratch already exists');
    }

    created.push({name: 'save', handle: saved, path: scratch});
    if (temporary !== saved)
      created.push({name: 'tmp', handle: temporary, path: scratch});
    await save();
    const filename = scratch + '/commit_data';
    const setup = [
      {label: 'save scratch', handle: saved, command: 2, filename: scratch},
      ...(temporary === saved ? [] :
        [{label: 'tmp scratch', handle: temporary, command: 2, filename: scratch}]),
      {label: 'commit file', handle: saved, command: 0, filename,
        input: Buffer.concat([u64(0), u64(writeSize)])},
      {label: 'empty-path control', handle: saved, command: 7, filename: ''},
    ];

    await s.measure('scratch:create-batch', async () => {
      const rows = await pathBatch(s, domain, live, pathSetupBase, setup);
      const byLabel = new Map(rows.map(row => [row.label, row.reply]));

      check(!byLabel.get('save scratch').result &&
        (temporary === saved || !byLabel.get('tmp scratch').result),
      'Scratch creation failed');
      check(!byLabel.get('commit file').result, 'Commit file creation failed');
    });
    await save();
    const storage = domain.oneHandle(await s.ipc('Open own gap content', root, 200));
    const storageSize = await domain.storageSize(s, storage);

    report.storageSize = storageSize.toString();
    check(await domain.storageSize(s, originalRom) === storageSize,
      'Mounted RomFS size differs');
    async function prepareAddressControl(target, candidates) {
      addressPlan = (require("../retained/lower-window.cjs").lowerWindow(
        target, Number(storageSize), plannerCycle,
        candidates.flatMap(item => [item.target, item.corroborator])
          .filter(Number.isSafeInteger)));
      report.cacheAddress = {target: addressPlan.target,
        encoding: addressPlan.encoding, readOffset: addressPlan.readOffset};
      // Read the ordinary content before replacing the still-live widened
      // entry with the final signed header.
      await s.call('memset', output, 0xa5, 0x4000);
      const ordinary = await s.ipc('Read the ordinary address-window control', storage, 0,
        Buffer.concat([u64(addressPlan.readOffset), u64(0x4000)]),
        {receive: [{address: output, size: 0x4000, mode: 1}]});

      check(!ordinary.result, 'Ordinary address-window control failed');
      report.cacheAddress.controlSha256 = await require('../app/filesystem.cjs')
        .nativeHash(s, output, 0x4000);
      report.cacheAddress.controlPrefixHex =
        (await s.readOwned(output, 16)).toString('hex');

      return addressPlan;
    }

    const clones = await cloneMany([root,
      saved, saved, saved, saved,
      ...Array(maxFieldSequence - 1).fill(saved)]);

    state.placement.groupSeed = clones[0];
    const clients = [clones[1], clones[2], clones[3],
      {u32: b + 0x2a04}];
    const compoundTriggerClients = [clients[3],
      ...clones.slice(5, 5 + maxFieldSequence - 1)];
    const savedTrigger = clones[4];
    const phaseGates = [commitLaunched, commitRelease];

    gates.push(master, alternateMaster, ...completionGates,
      groupReleased, ...phaseGates);
    await events.initializeMany(s, gates);
    // Ordinary waves pass these phase words immediately. A retained
    // conversion qualifier clears them so the trigger worker pauses between
    // compound requests while the already-launched Commit and guards remain
    // pending.
    await s.rpc.store64(transactionPaused, 0n);
    await s.rpc.store64(transactionPaused2, 0n);
    await s.rpc.store64(transactionContinue, 1n);
    await s.rpc.store64(transactionContinue2, 1n);
    await s.call('memset', writeData, 0x66,
      Math.max(8, ...commitWrites.map(item => item.size)));

    const guard = normalizedPath(scratch + '/absent', 0x300);
    for (let i = 0; i < 2; i++) await put(b + 0x42000 + i * 4096,
      Buffer.from((i ? guard.slice(0, -1) + 'C' : guard) + '\0'));
    const guardRequest = pathPackets(5, Buffer.alloc(0), [0, 1].map(i =>
      ({address: b + 0x42000 + i * 4096, size: 0x301})));

    for (const bytes of [guardRequest]) check((await domain.send(s,
      'Ordinary gap path control', saved, bytes)).canonicalResult === 0x202, 'Path control differs');
    storages.push(domain.oneHandle(await s.ipc(
      'Reserve own gap content', root, 200)));

    const roles = ['commit', 'guard0', 'guard1', 'trigger'];
    // The field VM establishes the reservation state before launching these
    // workers. The trigger worker performs one synchronous control request
    // before releasing two interchangeable guard workers.
    const coreByRole = {commit: 1, guard0: 4, guard1: 4,
      trigger: 5};
    const workerMasks = roles.map(role => cores[coreByRole[role]]);

    const releaseControlRequest =
      stage2Reservation.geometry(b).addresses.wrap;
    const triggerBeforeSend = [
      copyWord(compoundTriggerRunFlag, compoundTriggerFlag,
        'resetCompoundTrigger'),
      tick('releaseStart'),
      send(releaseControlRequest, {u32: b + 0x2a00}, 'release'),
      tick('releaseEnd'),
      sleep({u64: fieldMachineStateBase +
        stage2Reservation.STATE.releaseSettleDelayNs}),
      signal(commitRelease),
      wait(commitLaunched),
      sleep(releaseLeadDelayNs),
      signal(groupReleased),
      sleep(guardAccountingDelayNs),
      tick('guardAccountingResetStart'),
      send(guardAccountingResetBuffer, root, 'guardAccountingReset'),
      tick('guardAccountingResetEnd'),
      tick('guardAccountingStart'),
      send(guardAccountingBuffer, root, 'guardAccounting'),
      tick('guardAccountingEnd')];
    const accountingReject = (buffer, label) => {
      const matches = [guardExpectedFree, guardExpectedTransient70,
        guardExpectedTransientB0].map((expected, index) =>
        triggerBeforeSend.push(call(code.memoryEqual64.offset,
          [buffer + 72, expected, 0, 0],
          'sample' + label + index)) - 1);
      const mismatches = matches.map((match, index) =>
        triggerBeforeSend.push(call(code.equal64.offset,
          [{workerResult: match, bits: 32}, 0, 0, 0],
          'reject' + label + index)) - 1);
      const firstTwoReject = triggerBeforeSend.push(call(code.and32.offset,
        mismatches.slice(0, 2).map(result =>
          ({workerResult: result, bits: 32})).concat([0, 0]),
      'reject' + label + '01')) - 1;

      return triggerBeforeSend.push(call(code.and32.offset,
        [{workerResult: firstTwoReject, bits: 32},
          {workerResult: mismatches[2], bits: 32}, 0, 0],
      'reject' + label)) - 1;
    };
    const resetReject = accountingReject(
      guardAccountingResetBuffer, 'GuardAccountingReset');
    const sampleReject = accountingReject(
      guardAccountingBuffer, 'GuardAccounting');
    const resetValid = triggerBeforeSend.push(call(code.equal64.offset,
      [{workerResult: resetReject, bits: 32}, 0, 0, 0],
      'acceptGuardAccountingReset')) - 1;
    const sampleValid = triggerBeforeSend.push(call(code.equal64.offset,
      [{workerResult: sampleReject, bits: 32}, 0, 0, 0],
      'acceptGuardAccounting')) - 1;
    const bothValid = triggerBeforeSend.push(call(code.and32.offset,
      [{workerResult: resetValid, bits: 32},
        {workerResult: sampleValid, bits: 32}, 0, 0],
      'acceptGuardAccountingInterval')) - 1;
    const guardAccountingRejectIndex = triggerBeforeSend.push(
      call(code.equal64.offset,
        [{workerResult: bothValid, bits: 32}, 0, 0, 0],
        'rejectGuardAccountingInterval')) - 1;
    triggerBeforeSend.push(
      copyWord(completedDecision, completedFlag, 'sampleCompleted'),
      // A zero-length copy preserves the payload. A one-byte copy makes it an
      // ordinary empty path before the kernel receives the buffer.
      call(0x586fb0,
        [triggerInput, zeroByte, {u32: completedDecision}, 0],
        'abortCompleted'),
      call(0x586fb0,
        [triggerInput, zeroByte,
          {workerResult: guardAccountingRejectIndex, bits: 32}, 0],
        'abortGuardAccounting'),
      call(0x586fb0,
        [compoundTriggerRunFlag, zeroByte, {u32: completedDecision}, 0],
        'skipCompoundCompleted'),
      call(0x586fb0,
        [compoundTriggerRunFlag, zeroByte,
          {workerResult: guardAccountingRejectIndex, bits: 32}, 0],
        'skipCompoundAccounting'),
      );

    const beforeSend = {
      commit: [wait(commitRelease), signal(commitLaunched)],
      guard0: [wait(groupReleased)],
      guard1: [wait(groupReleased)],
      // These command-1009 requests check aggregate accounting; they cannot
      // establish guard placement by address.
      trigger: triggerBeforeSend,
    };

    const completed = [setByte(completedFlag, 1, 'protectedRequestFinished')];
    const afterSend = {commit: completed, guard0: completed, guard1: completed};

    const plans = roles.map((role, index) => {
      const request = requests[requestIndex[role]];
      const plan = [wait(master), ...beforeSend[role], tick('start'),
        send(request, clients[index], role), tick('end'),
        ...(afterSend[role] || [])];

      if (role === 'trigger') {
        plan.conditionalStart = plan.length;
        plan.conditionalFlag = compoundTriggerRunFlag;
        plan.push(
          ...publishWord(transactionPaused, 'publishTransactionPaused'),
          waitWord(transactionContinue, 'waitTransactionContinue'));
        for (let extra = 1; extra < compoundTriggerRequests.length; extra++) {
          plan.push(tick('trigger' + extra + 'Start'),
            send(compoundTriggerRequests[extra],
              compoundTriggerClients[extra],
              'trigger' + extra),
            tick('trigger' + extra + 'End'));
          if (extra === 1 && extra + 1 < compoundTriggerRequests.length)
            plan.push(
              ...publishWord(transactionPaused2, 'publishTransactionPaused2'),
              waitWord(transactionContinue2, 'waitTransactionContinue2'));
        }
        plan.conditionalEnd = plan.length;
      }

      return plan;
    });

    const waveSummaryBase = b + 0x1890000;
    const waveLayout = stage2WaveSummary.layout(plans);
    const triggerWorker = waveLayout.byRole.trigger.workerIndex;
    const guardAccountingResultOffset =
      waveLayout.workers[triggerWorker].resultOffset +
      guardAccountingRejectIndex * 8;
    const ipcPlanSteps = waveLayout.ipc;
    const poolResultBytes = waveLayout.resultBytes;
    const replySummaryOffsets = ipcPlanSteps.map(item => item.replyOffset);
    const guardSummaryOffset = waveLayout.guardOffset;
    const memorySummaryOffset = waveLayout.memoryOffset;
    const memoryTransportSummaryOffset = waveLayout.memoryTransportOffset;

    const summaryCopy = (destination, source, bytes, name) => ({
      ...call(0x586fb0, [destination, source, bytes, 0], name), discardResult: true});
    const makeWaveSummaryCalls = resultBank => [
      summaryCopy(waveSummaryBase,
        resultBank, poolResultBytes, 'gather-result-bank'),
      ...ipcPlanSteps.map(({step}, index) => summaryCopy(
        waveSummaryBase + replySummaryOffsets[index], step.args[0],
        waveLayout.replyBytes,
        'gather-' + step.name)),
      summaryCopy(waveSummaryBase + guardSummaryOffset,
        completedFlag, 32, 'gather-guard'),
      summaryCopy(memoryRequest, memoryTemplate, 4096, 'post-memory-reset-0'),
      {...call(functions.send.offset, [memoryRequest, 4096, root, 0],
        'post-memory-send-0'),
      saveResultTo: waveSummaryBase + memoryTransportSummaryOffset},
      summaryCopy(memoryRequest, memoryTemplate, 4096, 'post-memory-reset-1'),
      {...call(functions.send.offset, [memoryRequest, 4096, root, 0],
        'post-memory-send-1'),
      saveResultTo: waveSummaryBase + memoryTransportSummaryOffset + 8},
      summaryCopy(waveSummaryBase + memorySummaryOffset,
        memoryRequest, 256, 'gather-post-memory'),
    ];

    const fieldMachineGeometry = {
      stateBase: fieldMachineStateBase,
      residentTableBase: b + 0x2400000,
      residentTableLimit: b + 0x2700000,
      requestTemplate: b + 0x2010000,
      dirtyRequest: b + fieldCopyMachine.DIRTY_BANK_OFFSETS.request,
      dirtyTemplate: b + fieldCopyMachine.DIRTY_BANK_OFFSETS.template,
      dirtyTransport: b + fieldCopyMachine.DIRTY_BANK_OFFSETS.transport,
      openRequest: b + 0x2022000, openTemplate: b + 0x2023000,
      filename: b + 0x2024000,
      payloads: b + 0x2030000, descriptors: b + 0x2033800,
      phaseReadRequest: b + 0x2035000,
      phaseReadTemplate: b + 0x2036000,
      phaseReadOutput: b + 0x2037000,
      phaseReadExpected: b + 0x2037010,
      waveOutcomes: b + fieldCopyMachine.DIRTY_BANK_OFFSETS.waveOutcomes,
    };

    const raceLayout = {
      field: fieldMachineGeometry,
      gates,
      startGates: [master, alternateMaster],
      completionGates,
      pool: {stopFlag: poolStopFlag, resultBanks: poolResultBanks,
        completionResultBanks: poolCompletionResultBanks,
        sentinel: poolSentinel, resultBytes: poolResultBytes},
      summary: {base: waveSummaryBase,
        layout: waveLayout, replyOffsets: replySummaryOffsets,
        guardOffset: guardSummaryOffset,
        memoryOffset: memorySummaryOffset,
        memoryTransportOffset: memoryTransportSummaryOffset,
        copy: summaryCopy, gather: makeWaveSummaryCalls},
      memory: {request: memoryRequest, template: memoryTemplate},
      guard: {completedFlag, completedDecision,
        guardExpectedFree, guardExpectedTransient70,
        guardExpectedTransientB0, guardAccountingCharge,
        guardAccountingResultOffset},
      requests: {addresses: requests, indices: requestIndex,
        triggerInput, compoundTriggerFlag, compoundTriggerRunFlag,
        compoundTriggerInputs, compoundTriggerRequests,
        compoundTriggerTemplates,
        reservationReleaseBase, reservationReleaseTemplate,
        guardAccountingBuffer,
        guardAccountingResetBuffer},
      transaction: {paused: transactionPaused,
        continue: transactionContinue,
        paused2: transactionPaused2,
        continue2: transactionContinue2},
    };

    const fieldCompiler = fieldCopyMachine.create({
      s, live, native, code, events, label, b, root, saved,
      writeData, filename, plannerCycle, commitWrites,
      fieldCopyAttemptFactor, maxFieldSequence, maxFieldCopies,
      reservationAccountingPollDelayMs,
      memorySettleIntervalMs,
      call, memorySettlePolls, raceLayout,
    });

    const runSeries = require('./stage2-wave-runner.cjs').create({
      state, runControl, s, live, native, synchronous, affinity, events, code,
      report, save, label, b, workers, plans, workerMasks,
      fieldCompiler, reserveGroup: placement.reserveGroup,
      closeGroup: placement.closeGroup,
      savedTrigger, domainContext: context, fieldCopyAttemptFactor,
      reservationAccountingPollLimit,
      guardRequest, raceLayout, frequency, releaseSettleDelayNs,
    }).runSeries;
    targetSaturation = stage2TargetSaturation.create({
      s, live, code, functions, domain, placement, synchronous,
      b, report, save,
      heavyBytes: pinAllocationBytes,
      lightBytes: dataFilesystemAllocationBytes,
      ordinaryPhaseFree: ordinaryTargetPhaseFree,
    });
    await s.measure('placement:prepare-target-saturation',
      targetSaturation.prepare);
    const transaction = {
      paused: transactionPaused,
      continue: transactionContinue,
      paused2: transactionPaused2,
      continue2: transactionContinue2,
      secondPayload: compoundTriggerInputs[1],
      thirdPayload: compoundTriggerInputs[2],
      markerOffset,
      phaseReadTemplate: fieldMachineGeometry.phaseReadTemplate,
      phaseReadExpected: fieldMachineGeometry.phaseReadExpected,
    };

    // Manufacture a late free interval for the reservation and target.
    // Aggregate accounting cannot prove adjacency if another live class-2
    // page splits that interval; the benign observer has seen such a layout.
    if (!state.placement.normalization)
      await s.measure('placement:normalize-target-dependencies',
        placement.normalizeTargetDependencies);

    // Prime every heterogeneous target dependency before the final fragment
    // and one-page pressure. Otherwise priming can leave a smaller central
    // extent after that pressure, splitting the disposable five-page burst.
    if (!state.placement.priming)
      await s.measure('placement:prime-target-dependencies',
        placement.primeTargetDependencies);

    const conditioned = await s.measure(
      'placement:condition-target-saturation-phase',
      targetSaturation.conditionPhase);

    state.placement.priming.heldFree = conditioned.afterFree;

    if (!state.placement.prepared)
      await s.measure('placement:prepare-persistent-targets',
        placement.prepareInitialPlacement);

    await s.measure('placement:manufacture-gap',
      placement.manufactureInitialGap);

    await s.measure('placement:consume-short-reservation-extent',
      placement.consumeShortReservationExtent);

    if (!state.placement.group)
      await s.measure('reservation:persistent-targets',
        placement.reservePlacementGroup);

    const openedTargets = await placement.openPersistentTargets(
      initialTargetOwners, targetSaturation.placeTarget);
    report.controlledTargetPlacement = {
      controlledHole: openedTargets[0].controlledHole,
      directSeed: false,
      class51Saturation: true,
    };
    report.controlledTargetPlacement.accounting =
      openedTargets[0].placementAccounting;
    await placement.pinReservationOwner();

    // Preserve the qualified scheduling gap before target conversion.
    await new Promise(resolve => setTimeout(resolve, 10));

    await save();
    await require('./stage2-cache-channel.cjs').run({
      s, live, native, synchronous, events, code, domain, bulk,
      report, save, label, file, b, root, saved, storage, storageSize,
      output, markerOffset, cacheReadSize,
      state, targets: state.placement.targets, storages,
      fieldCopies,
      normalizationOwnerLimit,
      normalizationObjectsPerDomain, plannerCycle, runSeries,
      memorySettlePolls, memorySettleIntervalMs,
      settledMemory: placement.settledMemory, addressPlanner, raw,
      takeTarget: placement.takeTarget,
      protectCandidatePlacement: placement.protectCandidatePlacement,
      stabilizeReservation: placement.stabilizeReservation,
      refillNativeLinkRelease: placement.refillNativeLinkRelease,
      prepareAddressControl, put, runControl,
      onStage: options.onStage, onController: options.onMemoryController,
      originalRom, mounts: capturedMounts,
      transaction,
      borrowedNativeLinkOwners: () => {
        const owners = [
          ...targetSaturation.state.phaseOwners,
          ...state.placement.targets,
          ...state.placement.primers,
        ].filter(item => item.command === 200);
        const keys = new Set(owners.map(item =>
          item.owner.handle + ':' + item.object));
        const phaseHeavy = targetSaturation.state.phaseOwners.filter(
          item => item.command === 200).length;
        const targetHeavy = state.placement.targets.filter(
          item => item.command === 200).length;
        const primerHeavy = state.placement.primers.filter(
          item => item.command === 200).length;
        const expectedPhaseHeavy =
          report.targetSaturation.phaseOwners.heavy;
        const expected = phaseHeavy + targetHeavy + primerHeavy;

        check(phaseHeavy === expectedPhaseHeavy && targetHeavy === 14 &&
          primerHeavy === 7 && owners.length === expected &&
          keys.size === owners.length &&
          owners.every(item => item.kind === 'domain' &&
            Number.isSafeInteger(item.object) && item.object > 0 &&
            s.handles.has(item.owner.handle)),
        'Native-link borrowed-owner population is invalid');
        return owners;
      },
    });
    report.completed = true;
  } catch (error) {
    if (error instanceof StopRequested) report.stopped = true;
    else {
      report.error = error.stack;
      report.failure = error.message;
      if (runControl.started && await s.ready()) {
        if (s.threads.size && workers.length) {
          try {
            const capture = await require("./capture-workers.cjs")
              .captureWorkers(s, workers, state.workerPool);

            report.workerCaptureFile = path.join(__dirname, label + '-worker-failure.json');
            await fs.writeFile(report.workerCaptureFile, JSON.stringify(capture, null, 2) + '\n', {mode: 0o600});
          } catch (captureError) {report.workerCaptureError = captureError.stack;}

          await save();
        }

        announce({stage: 'bounded-failure', file, error: error.message});
      }
    }
  }
  finally {
    runControl.retire();

    try {
      if (!report.placementUncertain && state.cacheNeedsRestore &&
          state.restoreCandidate && state.workerPool &&
          !state.workerPool.stopped && persistentWorkersParked() && await s.ready()) {
        try {await state.restoreCandidate();}
        catch (error) {report.cacheRestoreError = error.stack; report.failure ||= error.message;}
      }

      if (state.workerPool && !state.workerPool.released &&
          !state.workerPool.stopped &&
          state.workerPool.workers.some(worker =>
            !worker.joined && s.threads.has(worker.thread)) &&
          await s.ready()) {
        report.workerPoolStop = await stage2WorkerPool.stop(s, native, events,
          state.workerPool);
        if (!state.workerPool.prepared) report.setupCancelled = true;
      }

      if (!state.workerPool && s.threads.size &&
          await s.ready()) {
        const parked = workers.filter(worker => !worker.joined && s.threads.has(worker.thread));

        for (const worker of parked) await s.rpc.store64(worker.base + worker.tablesOffset +
          worker.logicalResultIndices[1] * 0x100 + 0x78, BigInt(live.sdk + code.exit.offset));

        for (const gate of gates) await events.signal(s, gate);

        for (const worker of parked) {
          const until = Date.now() + 5000;

          while (!await s.rpc.call3(live.sdk + code.tryWait.offset, worker.thread, 0, 0))
            check(Date.now() < until, 'Cancelled gap worker remains pending');
          check(!await s.rpc.call3(live.sdk + code.join.offset, worker.thread, worker.slot + 8, 0), 'Cancellation join failed');
          s.threads.delete(worker.thread);
          worker.joined = true;
        }

        report.setupCancelled = true;
      }

      if (!report.placementUncertain && !state.workerPool && !s.threads.size &&
          state.cacheNeedsRestore && state.restoreCandidate && await s.ready()) {
        try {await state.restoreCandidate();}
        catch (error) {report.cacheRestoreError = error.stack; report.failure ||= error.message;}
      }

      if (!report.placementUncertain && !s.threads.size &&
          !state.cacheNeedsRestore && await s.ready()) {
        if (targetSaturation) await placement.closeTargets();
        if (targetSaturation) await targetSaturation.cleanup();
        await placement.cleanup();

        for (const item of [...created].reverse()) {
          check(!(await normal(item.handle, 4, item.path)).result, 'Gap scratch removal failed');
          check(!(await s.ipc('Commit gap scratch removal', item.handle, 10)).result, 'Gap cleanup commit failed');
          check((await normal(item.handle, 7, item.path)).canonicalResult === 0x202, 'Gap scratch remains');
          created.splice(created.indexOf(item), 1);
        }

        for (const gate of gates) await events.finalize(s, gate);
        await s.cleanup();
      }
    } catch (error) {report.cleanupError = error.stack; report.failure ||= error.message;}

    await s.closeUpload();
    report.cleanedUp = !s.base && !s.handles.size && !s.threads.size &&
      !created.length && placement.isClean() &&
      (!targetSaturation || targetSaturation.isClean());
    if (report.cleanedUp && scratchOwner) {
      try {report.scratchOwnerRetired = await scratchOwners.retireScratchOwner(__dirname, scratchOwner);}
      catch (error) {report.scratchOwnerRetirementError = error.stack;}
    }

    report.finished = new Date().toISOString();
    await runControl.close();
    await save();
    announce({stage: 'finished', file, completed: report.completed, cleanedUp: report.cleanedUp,
      error: report.error,
      cleanupError: report.cleanupError});
  }

  if (report.failure) throw Object.assign(Error(report.failure), {reportFile: file});

  return report;
}

module.exports = {main};
if (require.main === module)
  main().catch(error => {console.error(error.stack); process.exitCode = 1;});
