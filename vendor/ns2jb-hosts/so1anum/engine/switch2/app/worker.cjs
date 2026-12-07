// Verify the original SDK entry points used by owned native worker frames.
const code = require('./thread-code.json').functions;
const {SENTINEL} = require('../../shared/frames.cjs');
const cancelCode = Object.freeze({offset: 0x158414, bytes: '210300d4c0035fd6'});
const names = ['create', 'join', 'current', 'longjmp', 'loadTable',
  'normalizeStatus', 'equal64', 'and32', 'decrement64', 'subtract8', 'scaleBool8', 'identity64',
  'identityArgument2',
  'load64', 'load32', 'store64', 'store32',
  'memoryEqualValue64', 'memoryEqual64', 'memoryNonzero64', 'memoryZero64',
  'memoryNonzero32', 'memoryZero32', 'memoryLessThan64',
  'incrementMemory64', 'addMemory64',
  'fillStride32Loop',
  'memcpy', 'call4', 'saveResult64', 'discardResult64', 'callX19', 'exit',
  'tryWait', 'tryWaitImplementation', 'sleep'];

function verificationEntries() {
  return names.map(name => ({expected: code[name], label: name}));
}

async function verifyWorkerCode(session) {
  await session.verifyCodeMany(verificationEntries(), code.memcpy);
  await session.record({operation: 'workerCodeVerified'});
}
module.exports = {verifyWorkerCode, verificationEntries, code, cancelCode, SENTINEL};
