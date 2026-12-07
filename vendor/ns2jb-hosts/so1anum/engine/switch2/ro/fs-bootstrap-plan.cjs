// Combine console-side FS layout discovery with root/notifier setup.  The
// layout program feeds its selected address slots directly into the setup
// program; the host does not download or interpret intermediate memory.
const {buildFsLayoutPlan} = require('./fs-layout-plan.cjs');
const {buildFsSetupPlan} = require('./fs-setup-plan.cjs');

function renamed(program, prefix) {
  const name = label => prefix + label;
  const blocks = {};

  for (const [label, block] of Object.entries(program.blocks)) {
    blocks[name(label)] = Array.isArray(block.calls) ?
      {...block, calls: [...block.calls]} :
      {...block, prefix: [...(block.prefix || [])],
        zero: name(block.zero), nonzero: name(block.nonzero)};
  }

  return {state: Buffer.from(program.state), entry: name(program.entry),
    prefix: [...program.prefix], blocks,
    ...(program.exhausted ? {exhausted: [...program.exhausted]} : {})};
}

function buildFsBootstrapPlan(options) {
  const {sdk, fsSdk, code, stateBase, layoutPacketBase, setupPacketBase,
    packetLimit, candidateHandle, retained, rootHandle} = options;

  const layout = buildFsLayoutPlan({sdk, fsSdk, code, stateBase,
    packetBase: layoutPacketBase, packetLimit: setupPacketBase,
    candidateHandle, retained});
  const setupStateBase = stateBase + layout.program.state.length;
  const dynamic = address => ({u64: address});
  const setup = buildFsSetupPlan({sdk, code, stateBase: setupStateBase,
    packetBase: setupPacketBase, packetLimit, candidateHandle, retained,
    rootHandle, layout: {
      count: 0x4000,
      table: dynamic(layout.slots.table),
      manager: dynamic(layout.slots.manager),
      rootVptr: dynamic(layout.slots.rootVptr),
      rootDomainVptr0: dynamic(layout.slots.rootDomainVptr0),
      rootDomainVptr1: dynamic(layout.slots.rootDomainVptr1),
      notifierVptr: dynamic(layout.slots.notifierVptr),
      ranges: {
        heapLow: layout.slots.heapLow,
        heapHigh: layout.slots.heapHigh,
        dataLow: layout.slots.dataLow,
        dataHigh: layout.slots.dataHigh,
      },
    }});
  const left = renamed(layout.program, 'l:');
  const right = renamed(setup.program, 'f:');
  const layoutSuccess = left.blocks['l:success'];
  left.blocks['l:success'] = {prefix: [
    ...layoutSuccess.calls,
    ...right.prefix,
  ], test: {function: sdk + code.equal64.offset, args: [1, 1, 0, 0],
    name: 'fs-bootstrap-enter-setup'}, normalized: true,
  zero: 'l:failure', nonzero: right.entry};
  const blocks = {...left.blocks, ...right.blocks};
  const program = {state: Buffer.concat([layout.program.state,
    setup.program.state]), entry: left.entry, prefix: left.prefix, blocks};

  return {program, layout, setup,
    state: {layout: layout.state, setup: {
      status: layout.program.state.length + setup.state.status,
    }},
    packetBytes: layout.packetBytes + setup.packetBytes,
    operations: layout.operations + setup.operations,
    images: [
      {address: layout.packetBase, bytes: layout.image, kind: 'layout'},
      {address: setup.packetBase, bytes: setup.image, kind: 'setup'},
    ]};
}

module.exports = {buildFsBootstrapPlan};
