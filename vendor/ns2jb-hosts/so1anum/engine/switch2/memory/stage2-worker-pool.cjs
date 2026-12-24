// Persistent stage-2 race workers. The workers alternate between two start
// events, so a still-signalled event from the completed generation cannot
// release the next one. Each worker signals its own completion event only
// after every externally-audited result has been stored.
const {SENTINEL} = require('../../shared/frames.cjs');

const check = (ok, message) => { if (!ok) throw Error(message); };

function repeatSentinel(bytes) {
  const buffer = Buffer.alloc(bytes);

  for (let offset = 0; offset < bytes; offset += 8)
    buffer.writeBigUInt64LE(SENTINEL, offset);

  return buffer;
}

function buildProgram({sdk, code, eventCode, plan, startGates,
  completionGate, stopFlag, resultBases, completionResultBases}) {
  const wait = address => ({function: sdk + eventCode.wait.offset,
    args: [address, 0, 0, 0]});
  const signal = address => ({function: sdk + eventCode.signal.offset,
    args: [address, 0, 0, 0]});
  const equal = (left, right) => ({function: sdk + code.equal64.offset,
    args: [left, right, 0, 0]});
  const body = plan.slice(1);
  const savedBody = generation => body.map((call, index) => {
    const resultBase = resultBases[generation];
    const args = call.args.map(argument => {
      if (!argument || typeof argument !== 'object' ||
          argument.workerResult === undefined) return argument;
      const source = Number(argument.workerResult);

      check(Number.isInteger(source) && source >= 0 && source < body.length,
        'Persistent worker result reference is outside its body');

      return {u32: resultBase + source * 8};
    });

    return {...call, args, saveResultTo: resultBase + index * 8};
  });
  const finish = (generation, nextGeneration, nextRun, prefix) => ({
    // Store the completion signal's return immediately before entering the
    // next wait. A timeout can then distinguish a completed body from a worker
    // that never returned from its signal tail.
    prefix: [...prefix, {...signal(completionGate),
      saveResultTo: completionResultBases[generation]},
      wait(startGates[nextGeneration])],
    test: equal({u64: stopFlag}, 1),
    normalized: true,
    zero: nextRun,
    nonzero: 'stopped',
  });
  const addFinish = (blocks, label, generation, nextGeneration, nextRun,
      calls) => {
    let current = label, cursor = 0, waitIndex = 0;

    for (;;) {
      const relative = calls.slice(cursor)
        .findIndex(call => call.waitAddressCall !== undefined);

      if (relative < 0) {
        blocks[current] = finish(generation, nextGeneration, nextRun,
          calls.slice(cursor));
        return;
      }

      const index = cursor + relative;
      const wait = calls[index];
      const loop = label + 'Wait' + waitIndex;
      const next = label + 'AfterWait' + waitIndex;
      const readyOnZero = wait.waitAddressReadyOnZero === true;

      check(wait.waitAddressCall &&
        Number.isSafeInteger(wait.waitAddressCall.function) &&
        Array.isArray(wait.waitAddressCall.args),
      'Persistent worker address wait is malformed');
      blocks[current] = {
        prefix: calls.slice(cursor, index),
        test: wait,
        normalized: false,
        zero: readyOnZero ? next : loop,
        nonzero: readyOnZero ? loop : next,
      };
      blocks[loop] = {
        prefix: [wait.waitAddressCall],
        test: wait,
        normalized: false,
        zero: readyOnZero ? next : loop,
        nonzero: readyOnZero ? loop : next,
      };
      current = next;
      cursor = index + 1;
      waitIndex++;
    }
  };
  const conditionalStart = plan.conditionalStart;
  const conditional = Number.isInteger(conditionalStart);
  const conditionalEnd = plan.conditionalEnd ?? plan.length;

  check(!conditional || conditionalStart >= 1 &&
    conditionalStart < conditionalEnd && conditionalEnd <= plan.length &&
    Number.isSafeInteger(plan.conditionalFlag),
  'Persistent worker conditional range is inconsistent');
  const run = (generation, nextGeneration, nextRun, suffix) => {
    const saved = savedBody(generation);

    if (!conditional) {
      const blocks = {};

      addFinish(blocks, 'run' + suffix, generation, nextGeneration,
        nextRun, saved);
      return {blocks};
    }
    const split = conditionalStart - 1;
    const end = conditionalEnd - 1;
    const simple = 'finishSimple' + suffix;
    const compound = 'finishCompound' + suffix;
    const tail = saved.slice(end);
    const blocks = {
      ['run' + suffix]: {
        prefix: saved.slice(0, split),
        test: equal({u64: plan.conditionalFlag}, 0),
        normalized: true,
        zero: compound,
        nonzero: simple,
      },
    };

    check(!saved.slice(0, split).some(call =>
      call.waitAddressCall !== undefined),
    'Persistent worker address waits cannot precede their conditional range');
    addFinish(blocks, simple, generation, nextGeneration, nextRun, tail);
    addFinish(blocks, compound, generation, nextGeneration, nextRun,
      [...saved.slice(split, end), ...tail]);
    return {blocks};
  };
  const runA = run(0, 1, 'runB', 'A');
  const runB = run(1, 0, 'runA', 'B');

  return {
    state: Buffer.alloc(8),
    entry: 'checkA',
    prefix: [wait(startGates[0])],
    blocks: {
      checkA: {
        prefix: [],
        test: equal({u64: stopFlag}, 1),
        normalized: true,
        zero: 'runA',
        nonzero: 'stopped',
      },
      ...runA.blocks,
      ...runB.blocks,
      stopped: {calls: [equal(1, 1)]},
    },
  };
}

async function prepare(s, live, native, affinity, events, code, options) {
  const {plans, base, masks, label, state} = options;
  const workers = state?.workers;
  const {startGates, completionGates, stopFlag, resultBanks, sentinelTemplate,
    completionResultBanks} = state;
  const frameBases = plans.map((_, index) =>
    base + 0x100000 + index * 0x40000);
  // Ordinary workers retain their compact slots. The trigger is last and has
  // otherwise unused space before the worker-state bank, so allow its larger
  // accounting gate to use a second slot without moving any shared address.
  const frameLimits = plans.map((_, index) =>
    index + 1 === plans.length ? 0x80000 : 0x40000);
  const slots = plans.map((_, index) => base + 0x2000 + index * 16);
  const storageBases = plans.map((_, index) => base + 0x500000 + index * 0x40000);
  frameBases.forEach((frameBase, index) => check(
    frameBase + frameLimits[index] <=
      (frameBases[index + 1] ?? storageBases[0]),
  'Persistent stage-2 worker frame reservations overlap'));
  const resultBytes = plans.map(plan => (plan.length - 1) * 8);
  const resultOffsets = [], totalResultBytes = resultBytes.reduce((total, bytes) => {
    resultOffsets.push(total);

    return total + bytes;
  }, 0);

  check(totalResultBytes > 0 && totalResultBytes <= 0x1000,
    'Persistent stage-2 worker evidence exceeds one generation page');
  const initial = repeatSentinel(totalResultBytes);
  const completionInitial = repeatSentinel(plans.length * 8);
  const initializationPages = [resultBanks[0], resultBanks[1],
    sentinelTemplate, completionResultBanks[0], completionResultBanks[1]];

  check(initializationPages.every((address, index) =>
    address % 0x1000 === 0 && (!index ||
      address === initializationPages[index - 1] + 0x1000)),
  'Persistent stage-2 result pages are not one dedicated arena');
  const initialization = Buffer.alloc(initializationPages.length * 0x1000);

  for (const address of [resultBanks[0], resultBanks[1], sentinelTemplate])
    initial.copy(initialization, address - initializationPages[0]);
  for (const address of completionResultBanks)
    completionInitial.copy(initialization, address - initializationPages[0]);
  await s.write(initializationPages[0], initialization);
  await s.rpc.store64(stopFlag, 0n);

  const specifications = plans.map((plan, index) => {
    const storage = storageBases[index];
    const resultBases = resultBanks.map(base => base + resultOffsets[index]);
    const completionResultBases = completionResultBanks.map(base => base + index * 8);
    const program = buildProgram({sdk: live.sdk, code, eventCode: events.code,
      plan, startGates, completionGate: completionGates[index],
      stopFlag, resultBases, completionResultBases});

    return {base: frameBases[index], limit: frameLimits[index], slot: slots[index],
      options: {program, stateBase: storage, tableBase: storage + 0x1000,
        auditFrame: false, verify: false},
      label: label + '-' + index + '-pool',
      calls: plan, resultBases, completionResultBases,
      resultBytes: resultBytes[index],
    };
  });
  const prepared = await native.prepareVMAll(s, specifications);

  prepared.forEach((worker, index) => {
    const specification = specifications[index];

    Object.assign(worker, {calls: specification.calls,
      resultBases: specification.resultBases,
      completionResultBases: specification.completionResultBases,
      resultBytes: specification.resultBytes,
      threadTryWait: live.sdk + code.tryWait.offset});
    workers.push(worker);
  });

  await native.verifyVMAll(s, workers);
  await native.launchVMAll(s, workers);
  await affinity.pinAll(s, workers, masks);
  Object.assign(state, {generation: 0, waves: 0, released: false,
    stopped: false, prepared: true});
}

function beginSeries(state) {
  const generation = state.generation;

  state.released = true;

  for (const worker of state.workers) {
    worker.captureResultBase = worker.resultBases[state.generation];
    worker.captureCompletionResultBase =
      worker.completionResultBases[state.generation];
  }

  return generation;
}

function finishSeries(state, {startGeneration, waves}) {
  state.waves += waves;
  state.generation = startGeneration ^ (waves & 1);
  state.released = false;
}

function cancelSeries(state, {startGeneration}) {
  state.released = false;
}

async function stop(s, native, events, state) {
  await s.rpc.store64(state.stopFlag, 1n);
  await events.signal(s, state.startGates[state.generation]);
  const results = await native.joinVMAll(s, state.workers);
  const joined = results.map((result, index) => {
    const worker = state.workers[index];

    check(result.terminal === 'stopped' && !result.exhausted,
      'Persistent stage-2 worker stopped through the wrong terminal');

    return {thread: worker.thread, terminal: result.terminal};
  });

  state.stopped = true;

  return {waves: state.waves, workers: joined};
}

module.exports = {buildProgram, prepare, beginSeries, finishSeries,
  cancelSeries, stop};
