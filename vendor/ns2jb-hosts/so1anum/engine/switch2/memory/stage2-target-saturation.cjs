const {check} = require('./session.cjs');
const domainRootsPlan = require('./stage2-domain-roots-plan.cjs');
const {BCAT_ALLOCATION_BYTES} = require('./stage2-background-state.cjs');

const TARGETS = 15;
const PHASE_LIGHT = 4;
const PHASE_HEAVY = 35;
const BCAT_PHASE_LIGHT = 3;
const BCAT_PHASE_HEAVY = 5;

function create(context) {
  const {s, live, code, functions, domain, placement, synchronous, b, report, save,
    heavyBytes, lightBytes,
    ordinaryPhaseFree = null} = context;
  const state = {roots: [], targets: [], phaseOwners: [], prepared: false,
    completed: false, pools: [], profile: null};
  const requests = b + 0x2da0000;

  async function openRoots(count) {
    const geometry = {
      stateBase: requests - 0x21000,
      tableBase: requests - 0x20000,
      tableLimit: requests,
      packetBase: requests,
    };
    const plan = domainRootsPlan.build({sdk: live.sdk, code,
      stateBase: geometry.stateBase, packetBase: geometry.packetBase, count});

    await s.write(geometry.packetBase, plan.packetImage);
    const prepared = await synchronous.prepareResidentVM(s, {
      program: plan.program,
      stateBase: geometry.stateBase,
      tableBase: geometry.tableBase,
      tableLimit: geometry.tableLimit,
    }, 'stage2-target-saturation-domain-roots');
    const result = await synchronous.runResidentVM(s, prepared);
    const bytes = Buffer.from(result.stateHex, 'hex');
    const roots = [];

    for (let index = 0; index < count; index++) {
      const handle = bytes.readUInt32LE(plan.state.handles + index * 4);
      const root = bytes.readUInt32LE(plan.state.roots + index * 4);

      if (!handle) continue;
      s.handles.add(handle);
      roots.push({owner: {label: 'Target-saturation root ' + index,
        handle, root}, root});
    }
    await s.record({operation: 'targetSaturationRootsOpened', count,
      opened: roots.length, terminal: result.terminal,
      result: result.result.toString(),
      status: bytes.readUInt32LE(plan.state.status),
      phase: bytes.readUInt32LE(plan.state.current),
      tableBytes: prepared.vm.tableBytes});
    check(result.terminal === 'success' && result.result === 1n &&
      bytes.readUInt32LE(plan.state.status) === 1 && roots.length === count &&
      roots.every(item => item.root),
    'Target-saturation domain-root program failed');
    return roots.map(item => item.owner);
  }

  function reserveRoot(command) {
    const pool = command === 200 ?
      state.pools.find(item => item.heavyUsed < item.heavyCapacity) :
      state.pools[0];

    check(pool, 'Target-saturation domain capacity exhausted');
    if (command === 200) pool.heavyUsed++;
    return pool.owner;
  }

  function initializePools() {
    if (state.pools.length) return;
    state.pools.push(...placement.targetSaturationDomains().map(item =>
      ({...item, heavyUsed: 0, borrowed: true})));
    state.pools.push(...state.roots.map(owner =>
      ({owner, heavyCapacity: 10, heavyUsed: 0, borrowed: false})));
  }

  async function rejectAllocatorInterference(stage, message, details = {}) {
    const evidence = {stage, ...details,
      action: 'cleanup-and-restart-stage2'};

    report.allocatorInterference = evidence;
    await save();
    const error = Error(message);

    error.stage2AllocatorInterference = evidence;
    throw error;
  }

  async function ensureRoots(count, expectedBeforeFree = null) {
    if (state.roots.length >= count) return;
    const before = await placement.settledMemory();
    const beforeFree = before.free;

    if (!before.stable || Number.isSafeInteger(expectedBeforeFree) &&
        beforeFree !== expectedBeforeFree)
      await rejectAllocatorInterference('target-saturation-root-entry',
        'Allocator activity changed target-saturation root entry', {
          expectedFree: expectedBeforeFree,
          observedFree: beforeFree,
          delta: Number.isSafeInteger(expectedBeforeFree) ?
            beforeFree - expectedBeforeFree : null,
          stable: before.stable,
          polls: before.polls,
        });

    const opened = await openRoots(count - state.roots.length);

    for (const owner of opened) {
      state.roots.push(owner);
      if (state.pools.length)
        state.pools.push({owner, heavyCapacity: 10, heavyUsed: 0,
          borrowed: false});
    }
    const expectedBytes = count * 448;
    const after = await placement.settledExpectedMemory(
      beforeFree - expectedBytes);
    const afterFree = after.free;

    report.targetSaturation.rootAccounting = {
      roots: state.roots.length,
      beforeFree,
      afterFree,
      allocationBytes: beforeFree - afterFree,
    };
    if (!after.stable)
      await rejectAllocatorInterference('target-saturation-roots',
        'Allocator activity overlapped target-saturation root setup', {
          expectedBytes,
          observedBytes: beforeFree - afterFree,
          beforeFree,
          afterFree,
          stable: after.stable,
          polls: after.polls,
        });
  }

  async function openMany(commands) {
    const replyBytes = 16;
    initializePools();
    const owners = commands.map(command => reserveRoot(command));
    if (s.rpc.protocol === 2 && typeof s.rpc.exchange === 'function') {
      const template = Buffer.alloc(4096);
      const request = domain.wire.domain(1, 2);
      const data = domain.wire.dataStart(request);
      const calls = [];

      request.copy(template);
      owners.forEach((owner, index) => {
        const address = requests + index * 4096;
        const output = s.rpc.outputAddress + index * replyBytes;

        calls.push(
          {fn: live.sdk + code.memcpy.offset,
            args: [address, s.rpc.inputAddress, 4096, 0]},
          {fn: live.sdk + code.store32.offset,
            args: [address + data + 4, owner.root, 0, 0]},
          {fn: live.sdk + code.store32.offset,
            args: [address + data + 24, commands[index], 0, 0]},
          {fn: live.sdk + functions.send.offset,
            args: [address, 4096, owner.handle, 0]},
          {fn: live.sdk + code.memcpy.offset,
            args: [output, address + 0x28, replyBytes, 0]},
        );
      });
      const compact = await s.rpc.exchange(calls, template,
        commands.length * replyBytes);
      const replies = commands.map((command, index) => {
        const first = index * 5;
        const address = requests + index * 4096;
        const output = s.rpc.outputAddress + index * replyBytes;

        check(compact.replies[first].result === Number(
          BigInt.asUintN(32, BigInt(address))) &&
          compact.replies[first + 1].result === Number(
            BigInt.asUintN(32, BigInt(address + data + 4))) &&
          compact.replies[first + 2].result === Number(
            BigInt.asUintN(32, BigInt(address + data + 24))) &&
          compact.replies[first + 3].result === 0 &&
          compact.replies[first + 4].result === Number(
            BigInt.asUintN(32, BigInt(output))),
        'Target-saturation compact open ' + index + ' failed');
        return compact.output.subarray(index * replyBytes,
          (index + 1) * replyBytes);
      });

      return replies.map((reply, index) => {
        const result = reply.readUInt32LE(0);
        const object = reply.readUInt32LE(8);

        check(!result && object,
        'Target saturation open ' + index + ' command ' + commands[index] +
          ' returned an invalid domain reply');
        return {kind: 'domain', owner: owners[index],
          object, command: commands[index]};
      });
    }
    const image = Buffer.alloc(commands.length * 4096);

    commands.forEach((command, index) =>
      domain.wire.domain(owners[index].root, command)
        .copy(image, index * 4096));
    await s.write(requests, image);
    const transports = await s.rpc.batch(owners.map((owner, index) => ({
      fn: live.sdk + functions.send.offset,
      args: [requests + index * 4096, 4096, owner.handle, 0],
    })));

    check(transports.every(reply => reply.result === 0),
      'Target-saturation transport failed');
    const replies = await s.readOwnedMany(owners.map((_, index) => ({
      address: requests + index * 4096, bytes: 64,
    })));

    return replies.map((bytes, index) => {
      const reply = domain.wire.response(bytes, {domain: true});

      check(!reply.result && reply.objects.length === 1 &&
        !reply.moves.length && !reply.copies.length,
      'Target saturation open ' + index + ' command ' + commands[index] +
        ' returned result 0x' + reply.result.toString(16) + ', ' +
        reply.objects.length + ' objects, ' + reply.moves.length +
        ' move handles, and ' + reply.copies.length + ' copy handles');
      return {kind: 'domain', owner: owners[index],
        object: reply.objects[0], command: commands[index]};
    });
  }

  async function prepare() {
    check(!state.prepared, 'Target saturation was prepared twice');
    state.prepared = true;
    report.targetSaturation = {strategy: 'class51-complete-span',
      targets: TARGETS, phaseMix: {profiles: {
        ordinary: {light: PHASE_LIGHT, heavy: PHASE_HEAVY},
        stableBcat: {light: BCAT_PHASE_LIGHT, heavy: BCAT_PHASE_HEAVY},
      }}};
    await save();
  }

  async function conditionPhase() {
    const classification = await placement.settledMemory();

    check(classification.stable,
      'Target-saturation phase classification did not settle');
    const classificationFree = classification.free;
    let profile;

    check(Number.isSafeInteger(ordinaryPhaseFree),
      'Target-saturation ordinary phase baseline is unavailable');
    if (classificationFree === ordinaryPhaseFree)
      profile = {name: 'ordinary', light: PHASE_LIGHT,
        heavy: PHASE_HEAVY};
    else if (classificationFree ===
        ordinaryPhaseFree - BCAT_ALLOCATION_BYTES)
      profile = {name: 'stable-bcat', light: BCAT_PHASE_LIGHT,
        heavy: BCAT_PHASE_HEAVY};
    else
      check(false, 'Target-saturation clean-entry phase is unrecognized: ' +
        classificationFree + ' (ordinary ' + ordinaryPhaseFree + ')');
    if (profile.name !== 'stable-bcat')
      await ensureRoots(3, classificationFree);
    const expectedBeforeFree = profile.name === 'stable-bcat' ?
      classificationFree : report.targetSaturation.rootAccounting.afterFree;
    const before = await placement.settledExpectedMemory(expectedBeforeFree);

    if (!before.stable)
      await rejectAllocatorInterference('target-saturation-phase-entry',
        'Target-saturation phase baseline changed after classification', {
          expectedFree: expectedBeforeFree,
          observedFree: before.free,
          delta: before.free - expectedBeforeFree,
          stable: before.stable,
          polls: before.polls,
        });
    const beforeFree = before.free;
    const commands = [
      ...Array(profile.light).fill(2),
      ...Array(profile.heavy).fill(200),
    ];

    state.phaseOwners.push(...await openMany(commands));
    const expectedBytes = profile.light * lightBytes +
      profile.heavy * heavyBytes;
    const after = await placement.settledExpectedMemory(
      beforeFree - expectedBytes);
    const afterFree = after.free;

    if (!after.stable)
      await rejectAllocatorInterference('target-saturation-phase',
        'Target-saturation phase conditioning changed unexpected central memory', {
          expectedBytes,
          observedBytes: beforeFree - afterFree,
          beforeFree,
          afterFree,
          stable: after.stable,
          polls: after.polls,
        });
    state.profile = profile;
    report.targetSaturation.phaseMix = {
      ...report.targetSaturation.phaseMix,
      selected: profile.name,
      classificationFree,
      ordinaryPhaseFree,
    };
    report.targetSaturation.phaseOwners = {
      profile: profile.name,
      light: profile.light,
      heavy: profile.heavy,
      beforeFree,
      afterFree,
      allocationBytes: beforeFree - afterFree,
    };
    await save();
    return report.targetSaturation.phaseOwners;
  }

  async function placeTarget(index) {
    check(state.prepared && !state.completed,
      'Target saturation is outside its prepared boundary');
    await placement.releaseTargetParking();

    state.targets = await openMany(Array(TARGETS - 1).fill(200));
    state.targets.push(...await openMany([200]));
    state.targets.forEach((target, targetIndex) => {
      target.index = index + targetIndex;
      target.selectionOnly = true;
    });

    const primary = state.targets.pop();

    primary.additionalTargets = state.targets.splice(0);
    primary.controlledHole = {class51Saturation: true, targets: TARGETS,
      phaseMix: state.profile?.name};
    report.targetSaturation.domainHeavyUsage = state.pools.map(pool => ({
      label: pool.owner.label,
      used: pool.heavyUsed,
      capacity: pool.heavyCapacity,
      borrowed: pool.borrowed,
    }));
    state.completed = true;
    await save();
    return primary;
  }
  placeTarget.managesParking = true;

  async function openAdditionalTarget(index) {
    const [target] = await openMany([200]);

    target.index = index;
    return target;
  }

  async function cleanup() {
    for (const target of state.targets.splice(0).reverse())
      if (s.handles.has(target.owner.handle))
        await domain.closeObject(s, target.owner, target.object);
    for (const target of state.phaseOwners.splice(0).reverse())
      if (s.handles.has(target.owner.handle))
        await domain.closeObject(s, target.owner, target.object);
    for (const root of state.roots.splice(0).reverse())
      if (s.handles.has(root.handle)) await s.close(root.handle);
    state.pools.length = 0;
    state.profile = null;
    state.prepared = false;
  }

  const isClean = () => !state.roots.length && !state.targets.length &&
    !state.phaseOwners.length;
  return {state, prepare, conditionPhase, placeTarget,
    openAdditionalTarget, cleanup, isClean};
}

module.exports = {TARGETS, PHASE_LIGHT, PHASE_HEAVY,
  BCAT_PHASE_LIGHT, BCAT_PHASE_HEAVY, create};
