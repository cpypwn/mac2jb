// Manual-reset light events stored entirely in our allocation.
const {live, check} = require("./session.cjs");
const code = require("./event-code.json").functions;
const copier = require('./thread-code.json').functions.memcpy;

function verificationEntries() {
  return Object.entries(code).map(([name, expected]) =>
    ({expected, label: 'Event ' + name}));
}

async function verify(s) {
  await s.verifyCodeMany(verificationEntries(), copier);
}

async function initialize(s, pointer) {
  await s.rpc.call3(live.sdk + code.initialize.offset, pointer, 0, 0);
  const bytes = await s.read(pointer, 8);
  check(bytes[0] === 0 && bytes[1] === 1 && bytes.readUInt32LE(4) === 0,
    'Manual-reset event did not initialize unsignaled');
}

async function initializeMany(s, pointers) {
  await s.rpc.batch(pointers.map(pointer => ({
    fn: live.sdk + code.initialize.offset, args: [pointer, 0, 0, 0],
  })));
  const values = await s.readOwnedMany(
    pointers.map(pointer => ({address: pointer, bytes: 8})));
  values.forEach(bytes => check(bytes[0] === 0 && bytes[1] === 1 &&
    bytes.readUInt32LE(4) === 0,
  'Manual-reset event did not initialize unsignaled'));
}

async function signal(s, pointer) {
  await s.rpc.call3(live.sdk + code.signal.offset, pointer, 0, 0);
}

async function clear(s, pointer) {
  await s.rpc.call3(live.sdk + code.clear.offset, pointer, 0, 0);
}

async function finalize(s, pointer) {
  await s.rpc.call3(live.sdk + code.finalize.offset, pointer, 0, 0);
}

module.exports = {verify, verificationEntries, initialize, initializeMany,
  signal, clear, finalize, code};
