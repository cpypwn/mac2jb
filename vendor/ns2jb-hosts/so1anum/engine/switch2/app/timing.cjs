const code = require("./timing-code.json").functions;
const copier = require('./thread-code.json').functions.memcpy;
const FREQUENCY = 31_250_000;

function verificationEntries() {
  return [{expected: code.tick, label: 'Timing tick'}];
}

async function verify(s) {
  await s.verifyCodeMany(verificationEntries(), copier);
  await s.record({operation: 'counterFrequency', frequency: FREQUENCY,
    source: 'Switch 2 platform constant'});
  return FREQUENCY;
}

module.exports = {verify, verificationEntries, code, FREQUENCY};
