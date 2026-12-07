// Lower a control-flow program to compact basic-block descriptors. Native
// calls stay grouped in their source blocks; an optional maxVisits value adds
// an explicit entry budget to that block.
const crypto = require('node:crypto');

const ROW_BYTES = 0x50;
const RESULT_OFFSET = 0x20;
const SENTINEL = 0xfedcba9876543210n;
const MAX_SDK_BYTES = 0x5e1000;
// This is the current host transport's per-buffer ceiling, not an address or
// instruction-count limitation.
const MAX_IMAGE_BYTES = 0x4000000;

const OP = Object.freeze({jump: 2, branch: 3, halt: 4});
const FIELD = Object.freeze({
  handler: 0x00,
  opcode: 0x08,
  zero: 0x10,
  nonzero: 0x18,
  result: RESULT_OFFSET,
  counter: 0x28,
  terminal: 0x30,
  flags: 0x38,
  resultAddress: 0x40,
});

const check = (ok, message) => { if (!ok) throw Error(message); };

const align8 = value => Math.ceil(value / 8) * 8;
const word = value => BigInt.asUintN(64, BigInt(value));

function put(buffer, offset, value) { buffer.writeBigUInt64LE(word(value), offset); }

function validateCalls(calls) {
  check(Array.isArray(calls), 'VM block calls are missing');
  return calls.map((call, index) => {
    check(call && call.function !== undefined &&
      Array.isArray(call.args) && call.args.length === 4,
      'VM call ' + index + ' must provide four arguments');
    return {...call, args: [...call.args]};
  });
}

function analyze(program) {
  check(program && typeof program === 'object' && !Array.isArray(program),
    'VM program must be a graph object');
  check(program.state === undefined || Buffer.isBuffer(program.state),
    'VM state must be a byte buffer');
  const state = program.state === undefined ? Buffer.alloc(0) :
    Buffer.from(program.state);
  check(state.length <= MAX_IMAGE_BYTES,
    'VM state exceeds the current transfer bound');
  const definitions = program.blocks;
  check(definitions && typeof definitions === 'object' &&
    !Array.isArray(definitions),
  'VM program must contain named blocks');
  const labels = Object.keys(definitions);

  const blocks = new Map();
  let terminalCount = 0;

  for (const label of labels) {
    const definition = definitions[label];
    check(definition && typeof definition === 'object' &&
      !Array.isArray(definition),
    'VM block is not an object: ' + label);

    const guarded = definition.maxVisits !== undefined;
    const terminal = Array.isArray(definition.calls);

    if (terminal) {
      terminalCount++;
    }

    blocks.set(label, {label, definition, terminal, guarded});
  }

  check(blocks.has(program.entry),
    'VM entry block is missing: ' + program.entry);
  for (const block of blocks.values()) {
    const {definition} = block;
    if (block.terminal) {
      check(definition.calls.length > 0,
        'VM terminal block has no call: ' + block.label);
      check(definition.test === undefined && definition.zero === undefined &&
        definition.nonzero === undefined && definition.prefix === undefined,
      'VM terminal block also contains branch fields: ' + block.label);
    } else {
      check(definition.test !== undefined,
        'VM branch has no test: ' + block.label);
      check(blocks.has(definition.zero) && blocks.has(definition.nonzero),
        'VM branch target is missing: ' + block.label);
    }
    if (block.guarded)
      check(Number.isSafeInteger(definition.maxVisits) && definition.maxVisits > 0,
        'VM visit budget must be a positive integer: ' + block.label);
  }
  check(terminalCount > 0 || [...blocks.values()].some(block => block.guarded),
    'VM graph has no terminal path');

  const reachable = new Set(), pending = [program.entry];

  while (pending.length) {
    const label = pending.pop();

    if (reachable.has(label)) continue;
    reachable.add(label);
    const block = blocks.get(label);

    if (!block.terminal) pending.push(block.definition.zero, block.definition.nonzero);
  }

  // A block is reusable exactly when it belongs to a cycle. Find strongly
  // connected components once instead of traversing the graph per block.
  const outgoing = new Map(), incoming = new Map(labels.map(label => [label, []]));

  for (const block of blocks.values()) {
    const next = block.terminal ? [] :
      [block.definition.zero, block.definition.nonzero];
    outgoing.set(block.label, next);
    for (const label of next) incoming.get(label).push(block.label);
  }

  const visited = new Set(), order = [];

  for (const label of labels) {
    if (visited.has(label)) continue;
    visited.add(label);
    const stack = [{label, index: 0}];

    while (stack.length) {
      const frame = stack.at(-1), next = outgoing.get(frame.label);
      if (frame.index === next.length) {
        order.push(frame.label);
        stack.pop();
      } else {
        const target = next[frame.index++];
        if (!visited.has(target)) {
          visited.add(target);
          stack.push({label: target, index: 0});
        }
      }
    }
  }

  const assigned = new Set();

  for (let index = order.length - 1; index >= 0; index--) {
    const label = order[index];
    if (assigned.has(label)) continue;
    const component = [], pending = [label];
    assigned.add(label);

    while (pending.length) {
      const current = pending.pop();
      component.push(current);
      for (const parent of incoming.get(current)) {
        if (!assigned.has(parent)) {
          assigned.add(parent);
          pending.push(parent);
        }
      }
    }

    const cyclic = component.length > 1 || outgoing.get(label).includes(label);
    for (const member of component) {
      const block = blocks.get(member);
      block.cyclic = cyclic;
      block.reusable = cyclic;
    }
  }

  const guarded = labels.map(label => blocks.get(label)).filter(block => block.guarded);

  return {state, labels, blocks, guarded};
}

function buildVMProgram({sdk, tableBase, stateBase, program, code}) {
  check(Number.isSafeInteger(sdk) && sdk % 4096 === 0 &&
    Number.isSafeInteger(tableBase) && tableBase > 0 && tableBase % 8 === 0 &&
    Number.isSafeInteger(stateBase) && stateBase > 0 && stateBase % 8 === 0,
  'VM program bases violate the generated-frame alignment');
  const analysis = analyze(program), userStateBytes = analysis.state.length;
  const counterOffset = align8(userStateBytes);
  const guarded = analysis.guarded;

  guarded.forEach((block, index) => { block.counterOffset = counterOffset + index * 8; });
  const stateBytes = counterOffset + guarded.length * 8;

  const rows = [], labels = new Map(), terminalNames = [];
  const emit = row => {
    rows.push(row);

    return rows.length - 1;
  };

  const mark = label => {
    labels.set(label, rows.length);
  };

  mark('$start');
  check(Array.isArray(program.prefix) && program.prefix.length > 0,
    'VM entry prefix must contain at least one call');
  emit({op: 'jump', calls: validateCalls(program.prefix),
    scope: '$start', next: {$label: '$entry'}, reusable: false});

  for (const label of analysis.labels) {
    const block = analysis.blocks.get(label), definition = block.definition;

    mark('$block:' + label);
    if (block.terminal) {
      const terminal = terminalNames.length;

      terminalNames.push(label);
      emit({op: 'halt', calls: validateCalls(definition.calls),
        scope: label, terminal, reusable: block.reusable,
        ...(block.guarded ? {counterOffset: block.counterOffset,
          exhausted: {$label: '$exhausted'}} : {})});
    } else {
      const prefix = definition.prefix || [];
      const directResult = definition.test && typeof definition.test === 'object' &&
        !Array.isArray(definition.test) &&
        Object.keys(definition.test).join() === 'result';
      const calls = validateCalls(directResult ? prefix : [...prefix, definition.test]);
      const resultCall = directResult ? definition.test.result : calls.length - 1;
      const normalized = definition.normalized === true;

      check(Number.isInteger(resultCall) && resultCall >= 0 &&
        resultCall < calls.length,
      'VM branch result is not produced by its block: ' + label);

      emit({op: 'branch', calls, resultCall, scope: label,
        normalized, reusable: block.reusable,
        zero: {$label: '$block:' + definition.zero},
        nonzero: {$label: '$block:' + definition.nonzero},
        ...(block.guarded ? {counterOffset: block.counterOffset,
          exhausted: {$label: '$exhausted'}} : {})});
    }
  }

  if (guarded.length) {
    check(Array.isArray(program.exhausted) && program.exhausted.length > 0,
      'VM visit budgets require a nonempty exhaustion sequence');
    mark('$exhausted');
    const exhaustedTerminal = terminalNames.length;

    terminalNames.push('$exhausted');
    emit({op: 'halt', calls: validateCalls(program.exhausted),
      scope: '$exhausted', terminal: exhaustedTerminal, reusable: false});
  }

  labels.set('$entry', labels.get('$block:' + program.entry));

  function resolveTarget(target) {
    const row = labels.get(target.$label);
    check(Number.isInteger(row), 'VM target was not lowered: ' + target.$label);
    return row;
  }

  const encoded = rows.map(row => {
    const budget = row.counterOffset === undefined ? {} :
      {counterOffset: row.counterOffset, exhaustedRow: resolveTarget(row.exhausted)};

    if (row.op === 'jump') return {...row, ...budget,
      opcode: OP.jump, nextRow: resolveTarget(row.next)};
    if (row.op === 'branch') return {...row, ...budget, opcode: OP.branch,
      zeroRow: resolveTarget(row.zero), nonzeroRow: resolveTarget(row.nonzero)};
    if (row.op === 'halt') return {...row, ...budget, opcode: OP.halt};

    throw Error('Unknown VM operation');
  });

  check(encoded.length * ROW_BYTES <= MAX_IMAGE_BYTES,
    'VM descriptor image exceeds the current 64 MiB transfer bound');

  const state = Buffer.alloc(stateBytes);

  analysis.state.copy(state);

  for (const block of guarded) put(state, block.counterOffset, block.definition.maxVisits);
  const image = Buffer.alloc(encoded.length * ROW_BYTES);

  check(stateBase + stateBytes <= tableBase || tableBase + image.length <= stateBase,
    'VM state and descriptor image overlap');
  const rowAddress = row => tableBase + row * ROW_BYTES;

  for (const [index, row] of encoded.entries()) {
    const at = index * ROW_BYTES;

    put(image, at + FIELD.opcode, row.opcode);
    put(image, at + FIELD.result, SENTINEL);
    put(image, at + FIELD.resultAddress, tableBase + at + FIELD.result);
    if (row.counterOffset !== undefined)
      put(image, at + FIELD.counter, stateBase + row.counterOffset);
    if (row.op === 'jump') put(image, at + FIELD.zero, rowAddress(row.nextRow));
    else if (row.op === 'branch') {
      put(image, at + FIELD.zero, rowAddress(row.zeroRow));
      put(image, at + FIELD.nonzero, rowAddress(row.nonzeroRow));
      put(image, at + FIELD.flags, row.normalized ? 1 : 0);
    } else put(image, at + FIELD.terminal, row.terminal);
  }

  const terminalRows = Object.fromEntries(encoded.map((row, index) => ({row, index}))
    .filter(({row}) => row.op === 'halt').map(({row, index}) => [row.terminal, index]));

  check(Object.keys(terminalRows).length === terminalNames.length,
    'Every VM terminal must have exactly one halt block');
  const proof = {kind: 'vm-program', architecture: 'basic-block', sdk, rows: encoded.length,
    rowBytes: ROW_BYTES, bytes: image.length, tableBase, stateBase, stateBytes,
    userStateBytes, counterOffset, entryRow: labels.get('$start'), entry: program.entry,
    terminals: terminalNames, terminalRows, instructions:
      encoded.reduce((sum, row) => sum + (row.calls?.length || 0), 0),
    dynamicCalls: encoded.reduce((sum, row) => sum +
      (row.calls?.filter(call => typeof call.function === 'object').length || 0), 0),
    reusableBlocks: encoded.filter(row => row.reusable).length,
    counters: guarded.map(block => ({label: block.label,
      offset: block.counterOffset, initial: block.definition.maxVisits})),
    labels: Object.fromEntries(labels),
    imageSha256: crypto.createHash('sha256').update(image).digest('hex'),
    stateSha256: crypto.createHash('sha256').update(state).digest('hex')};

  return {image, state, rows: encoded, proof};
}

module.exports = {buildVMProgram,
  ROW_BYTES, RESULT_OFFSET, FIELD, OP, SENTINEL};
