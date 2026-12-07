'use strict';

const {ROW_BYTES, FIELD, OP} = require('../engine/shared/vm-program.cjs');

const MAX_SDK_BYTES = 0x5e1000;
const check = (ok, message) => { if (!ok) throw Error(message); };
const word = value => BigInt.asUintN(64, BigInt(value));

async function runVMProgram(compiled, options = {}) {
  const image = Buffer.from(compiled.image), state = Buffer.from(compiled.state);
  const {proof} = compiled;
  const call = options.call || (async () => 0n);
  const externalRead = options.read || (() => {
    throw Error('VM simulation needs a memory reader');
  });
  const trace = [];
  let rowIndex = proof.entryRow, steps = 0;
  const maximum = options.maximumSteps || 65536;

  async function read(address, bytes) {
    if (address >= proof.stateBase && address + bytes <= proof.stateBase + state.length) {
      const offset = address - proof.stateBase;

      return bytes === 4 ? state.readUInt32LE(offset) : state.readBigUInt64LE(offset);
    }

    if (address >= proof.tableBase && address + bytes <= proof.tableBase + image.length) {
      const offset = address - proof.tableBase;

      return bytes === 4 ? image.readUInt32LE(offset) : image.readBigUInt64LE(offset);
    }

    return externalRead(address, bytes);
  }

  async function executeCalls(row) {
    const results = [], addresses = [];

    for (const [callIndex, instruction] of row.calls.entries()) {
      addresses.push(proof.tableBase + image.length + rowIndex * 0x10000 + callIndex * 8);
      const args = [];

      for (const argument of instruction.args) {
        if (typeof argument === 'number' || typeof argument === 'bigint') args.push(word(argument));
        else {
          const kind = Object.keys(argument).sort().join();

          if (kind === 'u32' || kind === 'u64')
            args.push(word(await read(argument[kind], kind === 'u32' ? 4 : 8)));
          else if (kind === 'state32' || kind === 'state64')
            args.push(word(await read(proof.stateBase + argument[kind],
              kind === 'state32' ? 4 : 8)));
          else if (kind === 'stateAddress') args.push(word(proof.stateBase + argument.stateAddress));
          else if (kind === 'bits,result')
            args.push(argument.bits === 32 ? BigInt.asUintN(32, results[argument.result]) :
              results[argument.result]);
          else if (kind === 'resultAddress') args.push(word(addresses[argument.resultAddress]));
          else throw Error('Unknown VM argument');
        }
      }

      let fn = instruction.function;

      if (typeof fn === 'object') {
        const kind = Object.keys(fn).sort().join();
        const address = kind === 'state64' ? proof.stateBase + fn.state64 : fn.u64;

        fn = Number(await read(address, 8));
        check(Number.isSafeInteger(fn) && fn >= proof.sdk &&
          fn < proof.sdk + MAX_SDK_BYTES && !(fn % 4),
        'VM dynamic function resolved outside the SDK');
      }

      results.push(word(await call(fn, args)));
    }

    return results[row.resultCall ?? results.length - 1];
  }

  function targetRow(address) {
    const numeric = Number(address);
    const offset = numeric - proof.tableBase;

    check(Number.isSafeInteger(numeric) && Number.isSafeInteger(offset) &&
      offset >= 0 && !(offset % ROW_BYTES) &&
      offset < image.length,
    'Serialized VM target is outside the descriptor image');
    return offset / ROW_BYTES;
  }

  while (steps++ < maximum) {
    const row = compiled.rows[rowIndex], at = rowIndex * ROW_BYTES;
    const field = offset => image.readBigUInt64LE(at + offset);
    const opcode = Number(field(FIELD.opcode));
    const counterAddress = field(FIELD.counter);

    trace.push({row: rowIndex, opcode});
    if (counterAddress) {
      const counterOffset = Number(counterAddress) - proof.stateBase;

      check(row.counterOffset === counterOffset,
        'Serialized VM counter differs from the compiled row');
      const remaining = state.readBigUInt64LE(counterOffset);

      if (remaining) state.writeBigUInt64LE(remaining - 1n, counterOffset);
      if (!remaining) {
        rowIndex = row.exhaustedRow;
        continue;
      }
    } else check(row.counterOffset === undefined,
      'Compiled VM counter is absent from the descriptor image');

    const result = await executeCalls(row);

    image.writeBigUInt64LE(result, at + FIELD.result);
    if (opcode === OP.halt) return {
      terminal: proof.terminals[Number(field(FIELD.terminal))],
      result, steps, trace, image, state,
    };
    if (opcode === OP.jump) {
      rowIndex = targetRow(field(FIELD.zero));
      continue;
    }

    check(opcode === OP.branch, 'Unknown serialized VM opcode');
    const flags = field(FIELD.flags);

    check(flags === 0n || flags === 1n, 'Serialized VM branch has invalid flags');
    check(flags === 0n || result === 0n || result === 1n,
      'A normalized VM branch returned a non-boolean value');
    const truth = flags === 1n ? result === 1n : BigInt.asUintN(32, result) !== 0n;

    rowIndex = targetRow(field(truth ? FIELD.nonzero : FIELD.zero));
  }

  throw Error('VM execution exceeded its simulation budget');
}

module.exports = {runVMProgram};
