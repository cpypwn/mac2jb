const PAGE = 4096;
const STEP = 0x140;
const RESULT = 0x800;
const MEMCPY = 0x586fb0;
const SENTINEL = 0xfedcba9876543210n;
const align = value => Math.ceil(value / PAGE) * PAGE;
const check = (ok, message) => {if (!ok) throw Error(message);};

function immediateArgument(value) {
  return BigInt.asUintN(64, BigInt(value));
}

function resultIndex(reference, logicalResultIndices, label) {
  check(Number.isInteger(reference) && reference >= 0 &&
    reference < logicalResultIndices.length,
  label + ' must reference an earlier call result');
  return logicalResultIndices[reference];
}

function resultBytes(bits, label) {
  check(bits === 32 || bits === 64, label + ' must select 32 or 64 bits');
  return bits / 8;
}

function stateAddress(stateBase, stateBytes, offset, bytes, label) {
  check(Number.isSafeInteger(stateBase) && Number.isInteger(offset) &&
    offset >= 0 && offset + bytes <= stateBytes,
  label + ' is outside the declared VM state');
  return stateBase + offset;
}

function dynamicArgument(argument, base, logicalResultIndices, fixed) {
  const keys = Object.keys(argument).sort().join();
  let source, bytes;
  if (keys === 'u32' || keys === 'u64') {
    bytes = keys === 'u32' ? 4 : 8;
    source = argument[keys];
  } else if (keys === 'bits,result') {
    bytes = resultBytes(argument.bits, 'Dynamic result');
    source = base + RESULT +
      resultIndex(argument.result, logicalResultIndices, 'Dynamic result') * 8;
  } else if (keys === 'resultAddress') {
    return {immediate: base + RESULT +
      resultIndex(argument.resultAddress, logicalResultIndices,
        'Dynamic result address') * 8};
  } else throw Error('Unknown dynamic argument');
  return {source, bytes};
}

// Each call uses a table entry and a saved register frame. Dynamic arguments
// are loaded by preceding memcpy calls, using the same checked SDK functions.
function build(base, sdk, calls, code, fixed = false) {
  check(Number.isSafeInteger(base) && base % PAGE === 0 &&
    Number.isSafeInteger(sdk) && sdk % PAGE === 0,
  'Linear worker bases must be page-aligned addresses');
  check(Array.isArray(calls) && calls.length > 0,
    'Linear worker must contain at least one call');
  const expanded = [], logicalResultIndices = [], patches = [], functionPatches = [];
  for (const [callIndex, call] of calls.entries()) {
    check(call && Array.isArray(call.args) && call.args.length === 4,
      'Linear call ' + callIndex + ' must provide four arguments');
    let fn = call.function;
    if (typeof fn === 'object') {
      check(fn && !Array.isArray(fn) &&
        Object.keys(fn).sort().join() === 'u64',
      'Dynamic linear function must use an absolute u64 source');
      functionPatches.push({load: expanded.length, source: fn.u64});
      expanded.push({function: sdk + MEMCPY, args: [0, fn.u64, 8, 0]});
      fn = sdk + MEMCPY;
    }
    const loads = [], args = [...call.args];
    call.args.forEach((argument, index) => {
      if (typeof argument !== 'object') return;
      const dynamic = dynamicArgument(argument, base, logicalResultIndices, fixed);
      if (dynamic.immediate !== undefined) { args[index] = dynamic.immediate; return; }
      loads.push({load: expanded.length, argument: index});
      expanded.push({function: sdk + MEMCPY, args: [0, dynamic.source, dynamic.bytes, 0]});
    });
    const target = expanded.length;
    if (functionPatches.length && functionPatches.at(-1).target === undefined)
      functionPatches.at(-1).target = target;
    patches.push(...loads.map(load => ({...load, target})));
    logicalResultIndices.push(target);
    expanded.push({...call, function: fn,
      args: args.map(value => typeof value === 'object' ? 0n : immediateArgument(value))});
  }
  const count = expanded.length;
  const tables = fixed ? 0x1000 : align(RESULT + count * 8);
  const stack = fixed ? 0x28000 : align(tables + count * 0x100) + 0x10000;
  const size = fixed ? 0x30000 : align(stack + count * STEP + 0x4000);
  if (size > 0x2000000 || RESULT + count * 8 > tables || tables + count * 0x100 > stack || stack + count * STEP > size)
    throw Error('Worker regions overlap or exceed the allocation');
  for (const {load, target, argument} of patches) {
    const slot = argument === 0 ? (target === 0 ? 0x30 : stack + (target - 1) * STEP + 0xe8)
      : stack + target * STEP + [0, 0x10, 0x20, 0x28][argument];
    expanded[load].args[0] = base + slot;
  }
  for (const patch of functionPatches)
    expanded[patch.load].args[0] = base + tables + patch.target * 0x100 + 0x78;
  const frame = Buffer.alloc(size);
  function put(offset, value) {
    frame.writeBigUInt64LE(BigInt(value), offset);
  }
  put(0x10, base + tables); // x21: first dispatch table
  put(0x30, expanded[0].args[0]); // x25: first call's x0
  put(0x58, sdk + code.loadTable.offset);
  put(0x68, base + stack);
  expanded.forEach((call, index) => {
    const table = tables + index * 0x100, sp = stack + index * STEP;
    put(table, base + table + 0x10);
    put(table + 0x78, call.function);
    put(RESULT + index * 8, SENTINEL);
    put(sp + 8, sdk + code.call4.offset);
    [0x10, 0x20, 0x28].forEach((offset, argument) => put(sp + offset, call.args[argument + 1]));
    put(sp + 0xd8, sdk + code.saveResult64.offset);
    put(sp + 0x118, base + RESULT + index * 8);
    if (index + 1 < count) {
      put(sp + 0x108, base + tables + (index + 1) * 0x100);
      put(sp + 0xe8, expanded[index + 1].args[0]);
      put(sp + 0x128, sdk + code.loadTable.offset);
    } else put(sp + 0x128, sdk + code.exit.offset);
  });
  return {frame, proof: {controlFlow: 'linear', bytes: size,
    logicalCalls: calls.length, nativeCalls: count,
    resultOffsets: expanded.map((_, index) => RESULT + index * 8), logicalResultIndices,
    resultOffset: RESULT + (count - 1) * 8, stackOffset: stack, tablesOffset: tables,
    dynamicFunctions: functionPatches.length}};
}

// Expand one linear segment without assigning its shared-arena addresses yet.
// Result references remain local to the segment, as they were when every tree
// node was a separate build().
function expandSegment(calls, sdk, stateBase = null, stateBytes = 0, compilerPrefix = []) {
  check(Array.isArray(calls) && calls.length > 0,
    'VM arena segments must contain at least one call');
  const expanded = [], logicalResultIndices = [], patches = [], addressPatches = [],
    forwardPatches = [], functionPatches = [];
  expanded.push(...compilerPrefix.map((call, index) => {
    check(call && Array.isArray(call.args) && call.args.length === 4,
      'Compiler-prefix call ' + index + ' must provide four arguments');
    return {...call, args: call.args.map(immediateArgument)};
  }));
  for (const [callIndex, call] of calls.entries()) {
    check(call && Array.isArray(call.args) && call.args.length === 4,
      'VM call ' + callIndex + ' must provide four arguments');
    let fn = call.function;
    if (typeof fn === 'object') {
      const mode = !fn || Array.isArray(fn) ? '' : Object.keys(fn).sort().join();
      let source;
      if (mode === 'state64') {
        source = stateAddress(stateBase, stateBytes, fn.state64, 8,
          'Dynamic function source');
      } else if (mode === 'u64') {
        source = fn.u64;
      } else throw Error('Dynamic functions require an aligned graph-state or absolute u64');
      functionPatches.push({load: expanded.length, source});
      expanded.push({function: sdk + MEMCPY, args: [0, source, 8, 0]});
      fn = sdk + MEMCPY;
    }
    const loads = [], addresses = [], forwards = [];
    call.args.forEach((argument, index) => {
      if (typeof argument !== 'object') return;
      const keys = Object.keys(argument).sort().join();
      let source, bytes;
      if (keys === 'stateAddress') {
        stateAddress(stateBase, stateBytes, argument.stateAddress, 0,
          'VM state address');
        return;
      } else if (keys === 'resultAddress') {
        addresses.push({argument: index,
          nativeResult: resultIndex(argument.resultAddress,
            logicalResultIndices, 'VM result address')});
        return;
      } else if (keys === 'bits,forward') {
        forwards.push({argument: index,
          nativeResult: resultIndex(argument.forward,
            logicalResultIndices, 'VM forwarded result'),
          bytes: resultBytes(argument.bits, 'VM forwarded result')});
        return;
      } else if (keys === 'state32' || keys === 'state64') {
        bytes = keys === 'state32' ? 4 : 8;
        const offset = argument[keys];
        source = {address: stateAddress(stateBase, stateBytes, offset, bytes,
          'VM state load')};
      } else if (keys === 'u32' || keys === 'u64') {
        bytes = keys === 'u32' ? 4 : 8;
        source = {address: argument[keys]};
      } else if (keys === 'bits,result') {
        bytes = resultBytes(argument.bits, 'VM result load');
        source = {nativeResult: resultIndex(argument.result,
          logicalResultIndices, 'VM result load')};
      } else throw Error('Unknown dynamic argument');
      loads.push({load: expanded.length, argument: index, source, bytes});
      expanded.push({function: sdk + MEMCPY, args: [0, 0, bytes, 0]});
    });
    const target = expanded.length;
    if (functionPatches.length && functionPatches.at(-1).target === undefined)
      functionPatches.at(-1).target = target;
    patches.push(...loads.map(load => ({...load, target})));
    addressPatches.push(...addresses.map(address => ({...address, target})));
    forwardPatches.push(...forwards.map(forward => ({...forward, target})));
    logicalResultIndices.push(target);
    expanded.push({...call, function: fn, args: call.args.map(value => {
      if (typeof value !== 'object') return immediateArgument(value);
      if (value && Object.keys(value).length === 1 && Object.hasOwn(value, 'stateAddress'))
        return immediateArgument(stateBase + value.stateAddress);
      return 0n;
    })});
  }
  const forwarded = new Set();
  for (const patch of forwardPatches) {
    check(!forwarded.has(patch.nativeResult) &&
      !patches.some(other => other.source.nativeResult === patch.nativeResult) &&
      !addressPatches.some(other => other.nativeResult === patch.nativeResult) &&
      !expanded[patch.nativeResult].saveResultTo &&
      !expanded[patch.nativeResult].discardResult,
    'A forwarded VM result must have one direct consumer');
    forwarded.add(patch.nativeResult);
  }
  return {calls, expanded, logicalResultIndices, patches, addressPatches, forwardPatches,
    functionPatches, compilerCalls: compilerPrefix.length};
}

function stacklessWorkerFunctions(sdk, code) {
  check(code?.memcpy?.offset === MEMCPY,
    'Reusable workers require the qualified stackless memcpy');
  return new Set(['memcpy', 'longjmp', 'normalizeStatus', 'equal64',
    'decrement64', 'subtract8', 'scaleBool8', 'identity64', 'identityArgument2',
    'load64', 'load32', 'store64', 'store32',
    'memoryEqualValue64', 'memoryEqual64', 'memoryNonzero64', 'memoryZero64',
    'memoryNonzero32', 'memoryZero32', 'memoryLessThan64',
    'incrementMemory64', 'addMemory64', 'decrementMemory64', 'send']
    .map(name => code[name]).filter(Boolean)
    .map(helper => sdk + helper.offset));
}

function isStacklessCallSequence(calls, sdk, code) {
  const stackless = stacklessWorkerFunctions(sdk, code);
  return calls.every(call =>
    !call?.intrinsic && Number.isSafeInteger(call?.function) && stackless.has(call.function));
}

module.exports = {build, expandLinearCalls: expandSegment, LINEAR_STEP: STEP,
  isStacklessCallSequence, SENTINEL};
