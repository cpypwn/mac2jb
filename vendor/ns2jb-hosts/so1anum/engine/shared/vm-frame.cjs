// Lower a VM program into one stack-first arena. Potentially stack-using
// reusable blocks execute from one entry-restored call island; every other
// block has a permanent stack above it, and all persistent data lives above
// every native stack.
const crypto = require('node:crypto');
const {isStacklessCallSequence} = require('./frames.cjs');
const {layoutVMArena, buildVMArena} = require('./vm-arena.cjs');
const {ROW_BYTES, FIELD} = require('./vm-program.cjs');

const PAGE = 4096;
const RUNTIME = Object.freeze({branchStorage: 0});

const check = (ok, message) => { if (!ok) throw Error(message); };
const align = value => Math.ceil(value / PAGE) * PAGE;
const u64 = (buffer, offset, value) => buffer.writeBigUInt64LE(BigInt(value), offset);

function differingAddressByte(left, right) {
  let difference = null;
  for (let index = 0; index < 8; index++) {
    const shift = BigInt(index * 8), mask = 0xffn;
    if ((BigInt(left) >> shift & mask) === (BigInt(right) >> shift & mask)) continue;
    if (difference !== null) return null;
    difference = index;
  }
  return difference;
}

function absoluteStateCalls(calls, stateBase) {
  return calls.map(call => {
    const fn = call.function && typeof call.function === 'object' &&
      !Array.isArray(call.function) && Object.keys(call.function).sort().join() === 'state64' ?
      {u64: stateBase + call.function.state64} : call.function;
    return {...call, function: fn, args: call.args.map(argument => {
      if (!argument || typeof argument !== 'object' || Array.isArray(argument)) return argument;
      const kind = Object.keys(argument).sort().join();
      if (kind === 'state32') return {u32: stateBase + argument.state32};
      if (kind === 'state64') return {u64: stateBase + argument.state64};
      if (kind === 'stateAddress') return stateBase + argument.stateAddress;
      return argument;
    })};
  });
}

function oneShotOrder(rows) {
  const indices = rows.map((row, index) => ({row, index}))
    .filter(({row}) => row.calls && !row.reusable).map(({index}) => index);
  const set = new Set(indices), edges = new Map(indices.map(index => [index, new Set()]));
  const indegree = new Map(indices.map(index => [index, 0]));
  for (const source of indices) {
    const row = rows[source];
    const targets = row.op === 'jump' ? [row.nextRow] :
      row.op === 'branch' ? [row.zeroRow, row.nonzeroRow] : [];
    for (const target of new Set(targets)) {
      if (!set.has(target) || edges.get(source).has(target)) continue;
      edges.get(source).add(target);
      indegree.set(target, indegree.get(target) + 1);
    }
  }
  const ready = indices.filter(index => indegree.get(index) === 0)
    .sort((left, right) => left - right), ordered = [];
  while (ready.length) {
    const source = ready.shift();
    ordered.push(source);
    for (const target of edges.get(source)) {
      indegree.set(target, indegree.get(target) - 1);
      if (indegree.get(target) === 0) {
        ready.push(target);
        ready.sort((left, right) => left - right);
      }
    }
  }
  check(ordered.length === indices.length,
    'One-shot VM blocks contain a dependency cycle');
  return ordered;
}

function buildVMFrame(base, sdk, compiled, code, options = {}) {
  check(Number.isSafeInteger(base) && base % PAGE === 0 &&
    Number.isSafeInteger(sdk) && sdk % PAGE === 0 &&
    compiled?.proof?.kind === 'vm-program' &&
    compiled.proof.architecture === 'basic-block' &&
    Buffer.isBuffer(compiled.image) && Buffer.isBuffer(compiled.state),
  'VM frame does not match the basic-block compiler output');
  const synchronousReturn = options.returnContext === undefined ? null : {
    context: options.returnContext,
    value: options.returnValue ?? 1,
  };
  check(!synchronousReturn ||
    Number.isSafeInteger(synchronousReturn.context) &&
    synchronousReturn.context > 0 && synchronousReturn.context % 8 === 0 &&
    Number.isInteger(synchronousReturn.value) && synchronousReturn.value > 0 &&
    synchronousReturn.value <= 0xffffffff,
  'VM synchronous return violates the longjmp ABI');

  const rowName = index => 'body-' + index;
  const budgetName = index => 'budget-' + index;
  const restoreName = index => 'restore-' + index;
  const reusableBranchIndices = compiled.rows.map((row, index) => ({row, index}))
    .filter(({row}) => row.reusable && row.op === 'branch').map(({index}) => index);
  const budgetIndices = compiled.rows.map((row, index) => ({row, index}))
    .filter(({row}) => row.counterOffset !== undefined).map(({index}) => index);
  const orderedOneShot = oneShotOrder(compiled.rows);

  function makePlan(addresses) {
    const directContexts = addresses.directContexts;
    const runtime = addresses.runtime;
    const branchStorage = new Map(reusableBranchIndices.map((index, order) => {
      const selected = runtime.branchStorage + order * 24;
      return [index, {selected, alternate: selected + 8, zeroSource: selected + 16}];
    }));
    const directBranches = new Map();
    const call = (offset, args = [0, 0, 0, 0], name) =>
      ({function: sdk + offset, args, name});
    const copy = (destination, source, bytes, name) =>
      call(code.memcpy.offset, [destination, source, bytes, 0], name);
    const pivot = (context, name) =>
      call(code.longjmp.offset, [context, 1, 0, 0], name);

    function bodyCalls(row, index) {
      const rowBase = compiled.proof.tableBase + index * ROW_BYTES;
      const rowResult = rowBase + FIELD.result;
      const calls = row.calls.map(item => ({...item, args: [...item.args]}));
      const resultCall = row.resultCall ?? calls.length - 1;
      check(Number.isInteger(resultCall) && resultCall >= 0 &&
        resultCall < calls.length,
      'VM row result does not name one of its calls: ' + index);
      if (resultCall === calls.length - 1 &&
          calls[resultCall].saveResultTo === undefined)
        calls[resultCall].saveResultTo = rowResult;
      else calls.push({function: sdk + code.identity64.offset,
        args: [calls[resultCall].saveResultTo === undefined ?
          {result: resultCall, bits: 64} : {u64: calls[resultCall].saveResultTo}, 0, 0, 0],
        name: 'vmBlockSelectPriorResult', saveResultTo: rowResult});
      const zero = directContexts.get(row.op === 'jump' ? row.nextRow : row.zeroRow);
      const nonzero = directContexts.get(row.nonzeroRow);
      const storage = branchStorage.get(index);
      if (row.reusable && row.op === 'branch' && zero && nonzero) {
        const byte = differingAddressByte(zero, nonzero);
        if (byte !== null && row.normalized) {
          calls.push(copy(storage.selected, storage.zeroSource, 8, 'vmBlockBranchReset'),
            copy(storage.selected + byte, storage.alternate + byte,
              {u32: rowResult}, 'vmBlockBranchSelect'));
          directBranches.set(index, {mode: 'reusable-byte', selectorByte: byte,
            zero, nonzero, ...storage});
        } else {
          let condition = {u32: rowResult};
          if (!row.normalized) {
            calls.push(call(code.normalizeStatus.offset,
              [condition, 0, 0, 0], 'vmBlockBranchNormalize'));
            condition = {result: calls.length - 1, bits: 32};
          }
          calls.push(call(code.scaleBool8.offset,
            [0, condition, 0, 0], 'vmBlockBranchSelectBytes'),
          copy(storage.selected, storage.zeroSource, 8, 'vmBlockBranchReset'));
          const scaled = calls.length - 2;
          calls.push(copy(storage.selected, storage.alternate,
            {result: scaled, bits: 32}, 'vmBlockBranchSelect'));
          directBranches.set(index, {mode: 'reusable-pointer', zero, nonzero, ...storage});
        }
      } else if (!row.reusable && row.op === 'jump' && zero)
        directBranches.set(index, {mode: 'direct', zero});
      else if (!row.reusable && row.op === 'branch' && zero && nonzero) {
        if (zero === nonzero) directBranches.set(index, {mode: 'fixed', zero, nonzero});
        else {
          const byte = differingAddressByte(zero, nonzero);
          if (byte !== null) directBranches.set(index,
            {mode: 'byte', selectorByte: byte, zero, nonzero});
          else {
            let condition = {u32: rowResult};
            if (!row.normalized) {
              calls.push(call(code.normalizeStatus.offset,
                [condition, 0, 0, 0], 'vmBlockDirectNormalize'));
              condition = {result: calls.length - 1, bits: 32};
            }
            const entry = directContexts.get(index);
            const selected = entry + 0xb0, alternate = entry + 0xb8;
            calls.push(call(code.scaleBool8.offset,
              [0, condition, 0, 0], 'vmBlockDirectSelectBytes'));
            const scaled = calls.length - 1;
            calls.push(copy(selected, alternate,
              {result: scaled, bits: 32}, 'vmBlockDirectSelect'),
            pivot({u64: selected}, 'vmBlockDirectBranch'));
            directBranches.set(index, {mode: 'pointer', selected, alternate, zero, nonzero});
          }
        }
      } else if (!row.reusable && row.op === 'halt') {
        directBranches.set(index, {mode: 'exit'});
        if (synchronousReturn) calls.push(call(code.longjmp.offset,
          [synchronousReturn.context, synchronousReturn.value, 0, 0],
          'vmSynchronousReturn'));
      }
      else throw Error('VM block could not be linked directly');
      return calls;
    }

    function bodyDefinition(index) {
      const row = compiled.rows[index];
      const calls = absoluteStateCalls(bodyCalls(row, index), compiled.proof.stateBase);
      const stackless = row.reusable && isStacklessCallSequence(calls, sdk, code);
      const branch = directBranches.get(index);
      let tail = {kind: 'exit'};
      if (branch?.mode === 'direct' || branch?.mode === 'fixed')
        tail = {kind: 'pivot', context: branch.zero};
      else if (branch?.mode === 'byte') tail = {kind: 'branch-byte',
        normalized: row.normalized, selectorByte: branch.selectorByte,
        zeroContext: branch.zero, nonzeroContext: branch.nonzero};
      else if (branch?.mode === 'reusable-byte' || branch?.mode === 'reusable-pointer')
        tail = {kind: 'pivot-memory', contextAddress: branch.selected};
      return {name: rowName(index), row: index, calls, continuation: tail,
        kind: !row.reusable ? 'one-shot' : stackless ? 'stackless' : 'island', stackless};
    }

    const bodyDefinitions = [
      ...orderedOneShot.map(bodyDefinition),
      ...compiled.rows.map((row, index) => ({row, index}))
        .filter(({row}) => row.reusable).map(({index}) => bodyDefinition(index)),
    ];
    const islandBodies = bodyDefinitions.filter(definition => definition.kind === 'island');
    const islandSet = new Set(islandBodies.map(definition => definition.row));
    const restoreDefinitions = [];
    for (const body of islandBodies) {
      const placement = addresses.layout?.segments[body.name];
      restoreDefinitions.push({name: restoreName(body.row), row: body.row,
        kind: 'stackless', calls: [copy(addresses.island,
          placement ? base + placement.templateOffset : addresses.template,
          placement?.stackBytes || addresses.templateBytes, 'vmRestoreIsland')],
        continuation: {kind: 'pivot', context:
          addresses.contexts.get(body.name) || addresses.bodyContext}});
    }

    const budgetDefinitions = budgetIndices.map(index => {
      const row = compiled.rows[index];
      const selected = runtime.budgetStorage + budgetIndices.indexOf(index) * 24;
      const counter = compiled.proof.stateBase + row.counterOffset;
      return {name: budgetName(index), row: index, kind: 'stackless', calls: [
        call(code.decrement64.offset, [{u64: counter}, 0, 0, 0], 'vmBudgetDebit'),
        copy(counter, {resultAddress: 0}, 8, 'vmBudgetStore'),
        call(code.equal64.offset,
          [{result: 0, bits: 64}, 0xffffffffffffffffn, 0, 0], 'vmBudgetEmpty'),
        call(code.scaleBool8.offset,
          [0, {result: 2, bits: 32}, 0, 0], 'vmBudgetSelectBytes'),
        copy(selected, selected + 8, 8, 'vmBudgetReset'),
        copy(selected, selected + 16, {result: 3, bits: 32}, 'vmBudgetSelect'),
      ], continuation: {kind: 'pivot-memory', contextAddress: selected}};
    });
    const definitions = [...bodyDefinitions, ...restoreDefinitions, ...budgetDefinitions];
    const publicName = index => budgetIndices.includes(index) ? budgetName(index) :
      islandSet.has(index) ? restoreName(index) : rowName(index);
    const directNames = compiled.rows.map((_, index) => publicName(index));
    return {definitions, directBranches, publicName, directNames, branchStorage, islandSet};
  }

  const branchBytes = reusableBranchIndices.length * 24;
  const budgetStorageOffset = branchBytes;
  const budgetBytes = budgetIndices.length * 24;
  const runtimeShape = runtimeBase => ({branchStorage: runtimeBase + RUNTIME.branchStorage,
    budgetStorage: runtimeBase + budgetStorageOffset});
  const provisionalContexts = new Map(compiled.rows.map((_, index) =>
    [index, 0x7000000000 + index * 0x100]));
  const provisionalNamed = new Map(compiled.rows.map((_, index) =>
    [rowName(index), 0x7001000000 + index * 0x100]));
  const provisional = makePlan({directContexts: provisionalContexts,
    contexts: provisionalNamed, runtime: runtimeShape(0x7100000000),
    island: 0x7003000000, template: 0x7004000000, templateBytes: PAGE,
    bodyContext: 0x7005000000});
  const runtimeBytes = align(budgetStorageOffset + budgetBytes || 1);
  let layout = layoutVMArena(base, sdk, provisional.definitions, code, {
    stateBase: compiled.proof.stateBase, stateBytes: compiled.state.length,
    directNames: provisional.directNames, runtimeBytes, discardCompilerResults: true});

  let finalPlan;
  for (let pass = 0; pass < 3; pass++) {
    const directContexts = new Map(compiled.rows.map((_, index) =>
      [index, layout.contexts.get(provisional.directNames[index])]));
    const named = layout.contexts;
    finalPlan = makePlan({directContexts, contexts: named,
      runtime: runtimeShape(base + layout.runtimeOffset), island: base + layout.islandOffset,
      layout, template: base + layout.templatesOffset, templateBytes: layout.islandBytes,
      bodyContext: named.get(rowName(0))});
    const next = layoutVMArena(base, sdk, finalPlan.definitions, code, {
      stateBase: compiled.proof.stateBase, stateBytes: compiled.state.length,
      directNames: finalPlan.directNames, runtimeBytes, discardCompilerResults: true});
    const stable = next.bytes === layout.bytes && next.runtimeOffset === layout.runtimeOffset &&
      next.islandBytes === layout.islandBytes && next.contextOrder.every(name =>
        next.contexts.get(name) === layout.contexts.get(name));
    layout = next;
    if (stable) break;
    check(pass < 2, 'VM combined-arena layout did not converge');
  }

  const runtimeBase = base + layout.runtimeOffset;
  const runtime = runtimeShape(runtimeBase);
  const initialWords = [], runtimeMutations = [];
  for (const [index, storage] of finalPlan.branchStorage) {
    const branch = finalPlan.directBranches.get(index);
    initialWords.push({offset: storage.selected - base, value: branch.zero},
      {offset: storage.alternate - base, value: branch.nonzero},
      {offset: storage.zeroSource - base, value: branch.zero});
    runtimeMutations.push({offset: storage.selected - base, bytes: 8});
  }
  for (const index of budgetIndices) {
    const row = compiled.rows[index];
    const selected = runtime.budgetStorage + budgetIndices.indexOf(index) * 24;
    const bodyEntry = finalPlan.islandSet.has(index) ?
      layout.contexts.get(restoreName(index)) : layout.contexts.get(rowName(index));
    const exhausted = layout.contexts.get(finalPlan.publicName(row.exhaustedRow));
    initialWords.push({offset: selected - base, value: bodyEntry},
      {offset: selected + 8 - base, value: bodyEntry},
      {offset: selected + 16 - base, value: exhausted});
    runtimeMutations.push({offset: selected - base, bytes: 8});
  }
  const extraMutations = [...finalPlan.directBranches.values()]
    .filter(branch => branch.mode === 'pointer')
    .map(branch => ({offset: branch.selected - base, bytes: 8}));
  const built = buildVMArena(base, sdk, finalPlan.definitions, code, layout, {
    stateBase: compiled.proof.stateBase, stateBytes: compiled.state.length,
    discardCompilerResults: true, runtimeMutations, extraMutations, initialWords});
  const frame = built.frame;
  const entryContext = layout.contexts.get(finalPlan.publicName(compiled.proof.entryRow));

  check(Number.isSafeInteger(entryContext),
    'VM entry row has no generated context');

  const image = Buffer.from(compiled.image), blocks = {};
  for (const [index, row] of compiled.rows.entries()) {
    const publicContext = layout.contexts.get(finalPlan.publicName(index));
    u64(image, index * ROW_BYTES + FIELD.handler, publicContext);
    const body = built.proof.segments[rowName(index)];
    const restore = finalPlan.islandSet.has(index) ?
      built.proof.segments[restoreName(index)] : null;
    const budget = budgetIndices.includes(index) ? built.proof.segments[budgetName(index)] : null;
    blocks[index] = {row: index, scope: row.scope, op: row.op,
      reusable: row.reusable, base: publicContext,
      bodyBase: layout.contexts.get(rowName(index)), logicalCalls: row.calls.length,
      bodyNativeCalls: body.nativeCalls,
      entryNativeCalls: restore?.nativeCalls || 0,
      nativeCalls: body.nativeCalls + (restore?.nativeCalls || 0) +
        (budget?.nativeCalls || 0),
      frameCalls: body.logicalCalls,
      lowering: finalPlan.directBranches.get(index)?.mode,
      arenaSegment: rowName(index),
      ...(row.reusable ? {reuseMode: finalPlan.islandSet.has(index) ? 'island' : 'stackless',
        reusableFrame: body} : {}),
      ...(restore ? {restoreSegment: restoreName(index), restoreFrame: restore} : {}),
      ...(budget ? {budget: {counterOffset: row.counterOffset,
        initial: compiled.state.readBigUInt64LE(row.counterOffset),
        nativeCalls: budget.nativeCalls, arenaSegment: budgetName(index), frame: budget}} : {}),
    };
  }
  const proof = {kind: 'vm-frame', architecture: 'basic-block', base,
    bytes: frame.length, runtimeBase, runtimeBytes,
    runtime: {branchStorage: RUNTIME.branchStorage, budgetStorage: budgetStorageOffset},
    entryContext, arena: built.proof,
    blocks, reusableBlocks: compiled.rows.filter(row => row.reusable).length,
    stacklessReusableBlocks: Object.values(blocks)
      .filter(block => block.reuseMode === 'stackless').length,
    islandReusableBlocks: Object.values(blocks)
      .filter(block => block.reuseMode === 'island').length,
    directBlocks: Object.keys(blocks).length,
    directReusableBranches: Object.values(blocks)
      .filter(block => ['reusable-byte', 'reusable-pointer'].includes(block.lowering)).length,
    tableBase: compiled.proof.tableBase, tableBytes: image.length,
    stateBase: compiled.proof.stateBase, stateBytes: compiled.state.length,
    rows: compiled.proof.rows, instructions: compiled.proof.instructions,
    terminals: compiled.proof.terminals, terminalRows: compiled.proof.terminalRows,
    counters: compiled.proof.counters, userStateBytes: compiled.proof.userStateBytes,
    startResultAddress: compiled.proof.tableBase +
      compiled.proof.entryRow * ROW_BYTES + FIELD.result,
    synchronousReturn,
    frameSha256: crypto.createHash('sha256').update(frame).digest('hex'),
    imageSha256: crypto.createHash('sha256').update(image).digest('hex'),
    stateSha256: crypto.createHash('sha256').update(compiled.state).digest('hex')};
  return {frame, image, state: Buffer.from(compiled.state), proof};
}

module.exports = {buildVMFrame};
