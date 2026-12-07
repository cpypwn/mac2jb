const crypto = require('node:crypto');
const {expandLinearCalls, LINEAR_STEP: STEP, SENTINEL} = require('./frames.cjs');

// Address order is deliberate: a shared downward-stack reserve, one live
// stackful call island, one-shot stacks, verified-stackless stacks, persistent
// metadata, then immutable templates. Native stacks can therefore grow only
// into disposable lower memory, while reusable source material stays above
// every live stack.
const PAGE = 4096;
const CONTROL_STEP = 0x100;
const TABLE_STEP = 0x80;
const FILL_ARGUMENT_STEP = 0x180;

const align = (value, bytes = PAGE) => Math.ceil(value / bytes) * bytes;
const check = (ok, message) => { if (!ok) throw Error(message); };

function continuation(value, code) {
  const tail = value || {kind: 'exit'};
  check(tail && typeof tail === 'object' && !Array.isArray(tail),
    'VM arena continuation must be an object');
  if (tail.kind === 'exit') return {...tail, tables: 0, stackBytes: 0, nativeCalls: 0};
  if (tail.kind === 'pivot') {
    check(Number.isSafeInteger(tail.context) && tail.context > 0 &&
      tail.context % 8 === 0,
    'VM arena pivot context is invalid');
    return {...tail, tables: 0, stackBytes: 0x30, nativeCalls: 0};
  }
  if (tail.kind === 'pivot-memory') {
    check(Number.isSafeInteger(tail.contextAddress) &&
      tail.contextAddress > 0 && tail.contextAddress % 8 === 0 &&
      code?.discardResult64 && code?.longjmp,
    'VM arena memory pivot is invalid');
    return {...tail, tables: 0, stackBytes: 0x30, nativeCalls: 0};
  }
  if (tail.kind === 'branch-byte') {
    check(typeof tail.normalized === 'boolean' &&
      Number.isSafeInteger(tail.zeroContext) && tail.zeroContext > 0 &&
      tail.zeroContext % 8 === 0 &&
      Number.isSafeInteger(tail.nonzeroContext) && tail.nonzeroContext > 0 &&
      tail.nonzeroContext % 8 === 0 &&
      Number.isInteger(tail.selectorByte) && tail.selectorByte >= 0 &&
      tail.selectorByte <= 7 && code?.discardResult64 && code?.callX19 &&
      code?.normalizeStatus && code?.memcpy && code?.longjmp,
    'VM arena byte branch is invalid');
    return {...tail, tables: 1,
      stackBytes: tail.normalized ? 0x190 : 0x1e0, nativeCalls: 1};
  }
  throw Error('Unknown VM arena continuation');
}

function prepareDefinitions(definitions, sdk, code, options) {
  const stateBase = options.stateBase ?? null, stateBytes = options.stateBytes ?? 0;
  const discardCompilerResults = options.discardCompilerResults === true;
  return definitions.map(definition => {
    const expanded = expandLinearCalls(definition.calls, sdk, stateBase, stateBytes);
    if (discardCompilerResults) {
      check(code?.discardResult64,
        'Discarded VM arena results need a verified epilogue');
      const loads = new Set([
        ...expanded.patches.map(patch => patch.load),
        ...expanded.functionPatches.map(patch => patch.load),
      ]);
      for (const index of loads) expanded.expanded[index].discardResult = true;
    }
    const stackOffsets = [];
    let stackBytes = 0;
    for (const [index, call] of expanded.expanded.entries()) {
      stackOffsets.push(stackBytes);
      if (call.intrinsic) {
        const intrinsic = call.intrinsic;
        const fill = intrinsic.kind === 'fill-next-argument32' &&
          Number.isInteger(intrinsic.count) && intrinsic.count > 0 &&
          intrinsic.argument === 2 && index + intrinsic.count < expanded.expanded.length &&
          expanded.patches.some(patch => patch.target === index &&
            patch.argument === 1 && patch.bytes === 4) &&
          expanded.expanded.slice(index + 1, index + 1 + intrinsic.count)
            .every(target => !target.intrinsic && target.args[2] === 0n);
        check(call.function === sdk + code.identity64.offset && fill &&
          code?.store32 && code?.fillStride32Loop,
          'VM fill intrinsic does not match its following argument run');
        stackBytes += FILL_ARGUMENT_STEP;
      } else stackBytes += STEP;
    }
    const tail = continuation(definition.continuation, code);
    return {...definition, ...expanded, continuation: tail,
      stackOffsets, stackBytes: stackBytes + tail.stackBytes};
  });
}

function contextOffset(base, cursor, directBytes) {
  cursor = align(cursor, CONTROL_STEP);
  if (!directBytes || directBytes > 0x10000) return cursor;
  const within = (base + cursor) & 0xffff;
  return within + directBytes <= 0x10000 ? cursor : cursor + 0x10000 - within;
}

function layoutVMArena(base, sdk, definitions, code, options = {}) {
  check(Number.isSafeInteger(base) && base % PAGE === 0 &&
    Number.isSafeInteger(sdk) && sdk % PAGE === 0 &&
    Array.isArray(definitions) && definitions.length > 0,
  'VM arena bases or definitions violate the generated-frame layout');
  const names = definitions.map(definition => definition?.name);
  const directNames = options.directNames || names;
  check(names.every(name => typeof name === 'string') &&
    new Set(names).size === names.length,
  'VM arena segment names must be unique');
  check(definitions.every(definition =>
    ['one-shot', 'stackless', 'island'].includes(definition.kind)),
  'VM arena segment has an unknown lifetime kind');
  check(Array.isArray(directNames) &&
    new Set(directNames).size === directNames.length &&
    directNames.every(name => names.includes(name)),
  'VM arena direct contexts must name unique segments');
  const prepared = prepareDefinitions(definitions, sdk, code, options);
  const contextOrder = [...directNames, ...names.filter(name => !directNames.includes(name))];
  const stackReserveBytes = options.stackReserveBytes ?? 0x10000;
  const runtimeBytes = options.runtimeBytes ?? PAGE;
  check(stackReserveBytes >= PAGE && stackReserveBytes % PAGE === 0 &&
    runtimeBytes >= 0 && runtimeBytes % PAGE === 0,
  'VM arena reserve sizes violate the page layout');

  let cursor = stackReserveBytes;
  const stackful = prepared.filter(segment => segment.kind === 'island');
  const islandOffset = cursor;
  const islandBytes = stackful.length ?
    align(Math.max(...stackful.map(segment => segment.stackBytes))) : 0;
  cursor += islandBytes;
  const oneShotOffset = cursor;
  for (const segment of prepared.filter(segment => segment.kind === 'one-shot')) {
    segment.stackOffset = cursor;
    cursor += segment.stackBytes;
  }
  const oneShotBytes = cursor - oneShotOffset;
  const stacklessOffset = cursor;
  for (const segment of prepared.filter(segment => segment.kind === 'stackless')) {
    segment.stackOffset = cursor;
    cursor += segment.stackBytes;
  }
  const stacklessBytes = cursor - stacklessOffset;
  for (const segment of stackful) segment.stackOffset = islandOffset;
  cursor = align(cursor);

  const controlsOffset = contextOffset(base, cursor, directNames.length * CONTROL_STEP);
  const contexts = new Map(contextOrder.map((name, index) =>
    [name, base + controlsOffset + index * CONTROL_STEP]));
  cursor = controlsOffset + contextOrder.length * CONTROL_STEP;
  const resultsOffset = align(cursor, 8);
  cursor = resultsOffset;
  for (const segment of prepared) {
    segment.resultsOffset = cursor;
    cursor += segment.expanded.length * 8;
  }
  const resultsBytes = cursor - resultsOffset;
  const tablesOffset = align(cursor, 0x100);
  cursor = tablesOffset;
  for (const segment of prepared) {
    segment.tablesOffset = cursor;
    cursor += (segment.expanded.length + segment.continuation.tables) * TABLE_STEP;
  }
  const tablesBytes = cursor - tablesOffset;
  const runtimeOffset = align(cursor);
  cursor = runtimeOffset + runtimeBytes;
  const templatesOffset = align(cursor, 0x100);
  cursor = templatesOffset;
  for (const segment of stackful) {
    segment.templateOffset = cursor;
    cursor += segment.stackBytes;
  }
  const templateBytes = cursor - templatesOffset;
  const frameBytes = align(cursor);
  const segments = Object.fromEntries(prepared.map(segment => [segment.name, {
    kind: segment.kind, context: contexts.get(segment.name),
    contextOffset: contexts.get(segment.name) - base,
    stackOffset: segment.stackOffset, stackBytes: segment.stackBytes,
    resultsOffset: segment.resultsOffset, tablesOffset: segment.tablesOffset,
    expandedCalls: segment.expanded.length,
    ...(segment.templateOffset === undefined ? {} : {templateOffset: segment.templateOffset}),
  }]));
  return {kind: 'vm-combined-arena-layout', base, bytes: frameBytes,
    stackReserveOffset: 0, stackReserveBytes, islandOffset, islandBytes,
    oneShotOffset, oneShotBytes, stacklessOffset, stacklessBytes,
    controlsOffset,
    controlsBytes: contextOrder.length * CONTROL_STEP,
    directControlsBytes: directNames.length * CONTROL_STEP,
    contextOrder, directNames: [...directNames], contexts,
    resultsOffset, resultsBytes, tablesOffset, tablesBytes,
    runtimeOffset, runtimeBytes, templatesOffset, templateBytes, segments};
}

function mergeRanges(ranges, frameBytes) {
  const sorted = ranges.map(({offset, bytes}) => {
    check(Number.isInteger(offset) && Number.isInteger(bytes) &&
      offset >= 0 && bytes > 0 && offset + bytes <= frameBytes,
    'VM arena mutation is outside its frame');
    return {offset, bytes};
  })
    .sort((left, right) => left.offset - right.offset || left.bytes - right.bytes);
  const merged = [];
  for (const range of sorted) {
    const prior = merged.at(-1);
    if (!prior || range.offset > prior.offset + prior.bytes) merged.push({...range});
    else prior.bytes = Math.max(prior.offset + prior.bytes, range.offset + range.bytes) - prior.offset;
  }
  return merged;
}

function normalizedHash(frame, ranges) {
  const copy = Buffer.from(frame);
  for (const range of ranges) copy.fill(0, range.offset, range.offset + range.bytes);
  return crypto.createHash('sha256').update(copy).digest('hex');
}

function buildVMArena(base, sdk, definitions, code, layout, options = {}) {
  check(layout?.kind === 'vm-combined-arena-layout' && layout.base === base,
    'VM arena build does not match its computed layout');
  const prepared = prepareDefinitions(definitions, sdk, code, options);
  const frame = Buffer.alloc(layout.bytes), proofs = {}, mutations = [
    {offset: layout.stackReserveOffset, bytes: layout.stackReserveBytes},
    ...(layout.islandBytes ? [{offset: layout.islandOffset, bytes: layout.islandBytes}] : []),
    ...(layout.oneShotBytes ? [{offset: layout.oneShotOffset, bytes: layout.oneShotBytes}] : []),
    ...(options.runtimeMutations || []), ...(options.extraMutations || []),
  ];
  const put = (offset, value, target = frame, origin = 0) => {
    const word = BigInt(value);
    check(Number.isInteger(offset) && offset >= origin && offset + 8 <= origin + target.length &&
      word >= 0n && word <= 0xffffffffffffffffn, 'VM arena word is outside its region');
    target.writeBigUInt64LE(word, offset - origin);
  };

  for (const segment of prepared) {
    const placed = layout.segments[segment.name];
    check(placed && placed.expandedCalls === segment.expanded.length &&
      placed.stackBytes === segment.stackBytes, 'VM arena changed after layout');
    const contextAt = placed.contextOffset;
    const stackAt = placed.stackOffset;
    const template = segment.kind === 'island' ? Buffer.alloc(placed.stackBytes) : null;
    const stackTarget = template || frame;
    const stackOrigin = template ? stackAt : 0;
    const stackPut = (offset, value) => put(offset, value, stackTarget, stackOrigin);
    const dynamicWrites = [];
    const callStack = index => stackAt + segment.stackOffsets[index];
    const argumentSlot = (target, argument) => argument === 0 ?
      (target === 0 ? contextAt + 0x30 : callStack(target - 1) + 0xe8) :
      callStack(target) + [0, 0x10, 0x20, 0x28][argument];

    for (const patch of segment.functionPatches) {
      const offset = placed.tablesOffset + patch.target * TABLE_STEP + 0x78;
      segment.expanded[patch.load].args[0] = base + offset;
      dynamicWrites.push({kind: 'function', load: patch.load, target: patch.target,
        offset, bytes: 8});
    }
    for (const patch of segment.addressPatches)
      segment.expanded[patch.target].args[patch.argument] =
        base + placed.resultsOffset + patch.nativeResult * 8;
    for (const patch of segment.forwardPatches) {
      const offset = argumentSlot(patch.target, patch.argument);
      check(!(patch.argument === 0 && patch.target <= patch.nativeResult + 1),
        'Forwarded VM x0 requires an intervening call');
      segment.expanded[patch.nativeResult].saveResultTo = base + offset;
      dynamicWrites.push({kind: 'forward', source: patch.nativeResult,
        target: patch.target, argument: patch.argument, offset, bytes: patch.bytes});
    }
    for (const patch of segment.patches) {
      const offset = argumentSlot(patch.target, patch.argument);
      const source = patch.source.address ??
        base + placed.resultsOffset + patch.source.nativeResult * 8;
      segment.expanded[patch.load].args[0] = base + offset;
      segment.expanded[patch.load].args[1] = source;
      dynamicWrites.push({kind: 'argument', load: patch.load, target: patch.target,
        argument: patch.argument, offset, bytes: patch.bytes});
    }

    put(contextAt + 0x10, base + placed.tablesOffset);
    put(contextAt + 0x30, segment.expanded[0].args[0]);
    put(contextAt + 0x58, sdk + code.loadTable.offset);
    put(contextAt + 0x68, base + stackAt);
    segment.expanded.forEach((call, index) => {
      const intrinsicDiscards = call.intrinsic?.kind === 'fill-next-argument32';
      const resultAddress = intrinsicDiscards || call.discardResult ? null : call.saveResultTo ??
        base + placed.resultsOffset + index * 8;
      check(!(call.discardResult && call.saveResultTo !== undefined) &&
        (resultAddress === null || Number.isSafeInteger(resultAddress) &&
          resultAddress > 0 && resultAddress % 8 === 0),
      'VM arena result destination is inconsistent');
      const table = placed.tablesOffset + index * TABLE_STEP;
      const sp = callStack(index);
      put(table, base + table + 0x10);
      put(table + 0x78, call.function);
      put(placed.resultsOffset + index * 8, SENTINEL);
      stackPut(sp + 8, sdk + code.call4.offset);
      [0x10, 0x20, 0x28].forEach((offset, argument) =>
        stackPut(sp + offset, call.args[argument + 1]));
      if (call.intrinsic) {
        const {count} = call.intrinsic;
        check(index + 1 < segment.expanded.length &&
          segment.stackOffsets[index + 1] - segment.stackOffsets[index] ===
            FILL_ARGUMENT_STEP &&
          Array.from({length: count - 1}, (_, item) =>
            segment.stackOffsets[index + item + 2] -
              segment.stackOffsets[index + item + 1]).every(bytes => bytes === STEP),
        'VM fill intrinsic does not own one standard call run');
        const firstArgument = callStack(index + 1) + 0x20;
        stackPut(sp + 0x100, base + firstArgument); // x22: first x2 slot
        stackPut(sp + 0x110, STEP);                 // x20: slot stride
        stackPut(sp + 0x118, sdk + code.store32.offset); // x19: callback
        for (let target = index + 1; target <= index + count; target++)
          dynamicWrites.push({kind: 'fill-argument32', source: index,
            target, argument: 2, offset: callStack(target) + 0x20, bytes: 4});
        stackPut(sp + 0x108, count);                 // x21: iterations
        stackPut(sp + 0xd0, base + sp + 0x150);      // x29: loop counter + 8
        stackPut(sp + 0xd8, sdk + code.fillStride32Loop.offset);
        stackPut(sp + 0xe8, segment.expanded[index + 1].args[0]); // next x25
        stackPut(sp + 0x168,
          base + placed.tablesOffset + (index + 1) * TABLE_STEP); // next x21
        stackPut(sp + 0x158, sdk + code.loadTable.offset);
      } else {
        stackPut(sp + 0xd8,
          sdk + (call.discardResult ? code.discardResult64 : code.saveResult64).offset);
        if (resultAddress !== null) stackPut(sp + 0x118, resultAddress);
        if (index + 1 < segment.expanded.length) {
          stackPut(sp + 0x108, base + placed.tablesOffset + (index + 1) * TABLE_STEP);
          stackPut(sp + 0xe8, segment.expanded[index + 1].args[0]);
          stackPut(sp + 0x128, sdk + code.loadTable.offset);
        } else if (segment.continuation.kind === 'exit')
          stackPut(sp + 0x128, sdk + code.exit.offset);
      }
    });

    const tail = segment.continuation;
    const finalSp = callStack(segment.expanded.length - 1);
    if (tail.kind === 'pivot' || tail.kind === 'pivot-memory') {
      let address = tail.contextAddress;
      if (tail.kind === 'pivot') {
        put(contextAt + 0xb0, tail.context);
        address = base + contextAt + 0xb0;
      }
      stackPut(finalSp + 0x108, address);
      if (tail.kind === 'pivot-memory')
        stackPut(finalSp + 0xd8, sdk + code.discardResult64.offset);
      stackPut(finalSp + 0x128, sdk + code.loadTable.offset);
      stackPut(finalSp + STEP + 8, sdk + code.longjmp.offset);
    } else if (tail.kind === 'branch-byte') {
      const table = placed.tablesOffset + segment.expanded.length * TABLE_STEP;
      const alternate = contextAt + 0xb0;
      const raw = !tail.normalized;
      const selectorArgument = finalSp + (raw ? 0x1d0 : 0x180);
      const selected = finalSp + (raw ? 0x298 : 0x248);
      put(alternate, tail.nonzeroContext);
      stackPut(selected, tail.zeroContext);
      put(table, base + table + 0x10);
      put(table + 0x78, sdk + code.memcpy.offset);
      stackPut(finalSp + 0xe8, base + selected + tail.selectorByte);
      if (raw) {
        stackPut(finalSp + 0x128, sdk + code.callX19.offset);
        stackPut(finalSp + 0x130, sdk + code.normalizeStatus.offset);
        stackPut(finalSp + 0x168, sdk + code.saveResult64.offset);
        stackPut(finalSp + 0x170, base + table);
        stackPut(finalSp + 0x188, base + selectorArgument);
        stackPut(finalSp + 0x198, sdk + code.loadTable.offset);
        stackPut(finalSp + 0x1b8, sdk + code.call4.offset);
        stackPut(finalSp + 0x1c0, base + alternate + tail.selectorByte);
      } else {
        stackPut(finalSp + 0x108, base + table);
        stackPut(finalSp + 0x128, sdk + code.saveResult64.offset);
        stackPut(finalSp + 0x130, base + selectorArgument);
        stackPut(finalSp + 0x148, sdk + code.loadTable.offset);
        stackPut(finalSp + 0x168, sdk + code.call4.offset);
        stackPut(finalSp + 0x170, base + alternate + tail.selectorByte);
      }
      const callSp = finalSp + (raw ? 0x1e0 : 0x190);
      stackPut(callSp + 0xa8, sdk + code.discardResult64.offset);
      stackPut(callSp + 0xb8, tail.zeroContext);
      stackPut(callSp + 0xd8, base + callSp + 0xb8);
      stackPut(callSp + 0xf8, sdk + code.loadTable.offset);
      stackPut(callSp + 0x118, sdk + code.longjmp.offset);
    }

    if (template) {
      template.copy(frame, placed.templateOffset);
      proofs[segment.name] = {templateOffset: placed.templateOffset,
        templateBytes: template.length,
        templateSha256: crypto.createHash('sha256').update(template).digest('hex')};
    }
    const resultOffsets = segment.expanded.map((_, index) => placed.resultsOffset + index * 8);
    const resultAddresses = segment.expanded.map((call, index) =>
      call.intrinsic?.kind === 'fill-next-argument32' || call.discardResult ? null :
      call.saveResultTo ?? base + resultOffsets[index]);
    for (const address of resultAddresses)
      if (address !== null && address >= base && address + 8 <= base + frame.length)
        mutations.push({offset: address - base, bytes: 8});
    for (const write of dynamicWrites)
      if (write.offset >= 0 && write.offset + write.bytes <= frame.length)
        mutations.push({offset: write.offset, bytes: write.bytes});
    Object.assign(proofs[segment.name] ||= {}, {
      name: segment.name, kind: segment.kind, entryContext: base + contextAt,
      entryContextOffset: contextAt, logicalCalls: segment.calls.length,
      nativeCalls: segment.expanded.length + tail.nativeCalls,
      resultOffsets, resultAddresses, logicalResultIndices: segment.logicalResultIndices,
      resultOffset: resultOffsets.at(-1), tablesOffset: placed.tablesOffset,
      stackOffset: stackAt, stackBytes: placed.stackBytes,
      stackOffsets: [...segment.stackOffsets],
      dynamicFunctions: segment.functionPatches.length, dynamicWrites,
      intrinsics: segment.expanded.flatMap((call, index) =>
        call.intrinsic ? [{index, ...call.intrinsic}] : []),
      continuation: tail, controlFlow: segment.kind === 'island' ?
        'shared-call-island-template' : segment.kind === 'stackless' ?
          'reusable-stackless' : 'one-shot',
    });
  }

  for (const word of options.initialWords || [])
    put(word.offset, word.value);
  const allowedMutations = mergeRanges(mutations, frame.length);
  return {frame, proof: {kind: 'vm-combined-arena', base, bytes: frame.length,
    layout: {...layout, contexts: Object.fromEntries(layout.contexts)},
    segments: proofs, allowedMutations,
    immutableSha256: normalizedHash(frame, allowedMutations)}};
}

function auditVMArena(frame, proof) {
  check(Buffer.isBuffer(frame) && proof?.kind === 'vm-combined-arena' &&
    frame.length === proof.bytes && Array.isArray(proof.allowedMutations),
  'VM combined-arena audit does not match its proof');
  const templates = {};
  for (const segment of Object.values(proof.segments)) if (segment.templateOffset !== undefined) {
    const bytes = frame.subarray(segment.templateOffset,
      segment.templateOffset + segment.templateBytes);
    templates[segment.name] = crypto.createHash('sha256').update(bytes).digest('hex') ===
      segment.templateSha256;
  }
  return {immutableMatches: normalizedHash(frame, proof.allowedMutations) === proof.immutableSha256,
    templates, templatesMatch: Object.values(templates).every(Boolean),
    mutableBytes: proof.allowedMutations.reduce((sum, range) => sum + range.bytes, 0)};
}

module.exports = {layoutVMArena, buildVMArena, auditVMArena};
