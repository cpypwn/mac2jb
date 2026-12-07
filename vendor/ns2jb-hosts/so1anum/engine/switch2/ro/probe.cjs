// Two fresh challenges, attributed to the server by the kernel's PID descriptor.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {connect} = require("../tools/fs-memory.cjs");
const check = (ok, message) => { if (!ok) throw Error(message); };

async function main(pid, memory = null, serviceManager = null) {
  check(typeof pid === 'string' && /^\d+$/.test(pid), 'Expected the accepted RO process ID');
  const name = 'ro:dmnt';
  memory ||= await connect();
  const proof = {session: memory.info.session, report: memory.reportFile, pid, name,
    started: new Date().toISOString(), challenges: [], verified: false};
  const file = path.join(__dirname, memory.info.session + '-execution-proof-' + Date.now() + '.json');
  const save = () => fs.writeFile(file, JSON.stringify(proof, null, 2) + '\n', {mode: 0o600});
  await save();
  try {
    check(Number.isInteger(serviceManager) && serviceManager > 0,
      'The borrowed FS SM client is missing');
    proof.lookup = await memory.request({command: 'root-native-sm-service',
      handle: serviceManager, name});
    await save();
    const lookup = proof.lookup;
    check(!lookup.transport && !lookup.result && lookup.moves?.length === 1,
      'The service lookup failed');
    proof.handle = lookup.moves[0];
    for (let i = 0; i < 2; i++) {
      const nonce = crypto.randomBytes(8);
      proof.challenges.push({nonce: nonce.toString('hex')});
    }
    await save();
    proof.batch = await memory.request({command: 'root-native-ro-probe-direct',
      handle: proof.handle, challenges: proof.challenges.map(row => row.nonce)});
    await save();
    check(!proof.batch.failure && proof.batch.responses.length === proof.challenges.length,
      'The native challenge batch did not complete every request');
    let previousTick = 0n;
    for (const [index, row] of proof.challenges.entries()) {
      const nonce = Buffer.from(row.nonce, 'hex'), reply = row.reply = proof.batch.responses[index];
      check(!reply.transport && !reply.result && reply.kernelPid === pid, 'The challenge did not return from the expected kernel PID');
      const data = Buffer.from(reply.data, 'hex');
      check(data.length >= 48 && data.readBigUInt64LE() === 0x4558454f5232534en &&
        data.readBigUInt64LE(8) === (nonce.readBigUInt64LE() ^ 0x9d7c3a51e6b2048fn) &&
        data.readBigUInt64LE(16) === BigInt(pid), 'The native payload response differs');
      row.threadId = data.readBigUInt64LE(24).toString();
      row.tick = data.readBigUInt64LE(32).toString();
      row.registration = data.subarray(40, 48).toString('hex');
      check(BigInt(row.tick) > previousTick, 'The native tick did not advance');
      previousTick = BigInt(row.tick);
      row.verified = true; await save();
    }
    proof.verified = true;
    proof.completed = new Date().toISOString();
    await save();
    proof.closed = await memory.request({command: 'root-native-close-handle', handle: proof.handle});
    await save();
    return {file, verified: true, pid, challenges: proof.challenges.length, completed: proof.completed};
  } catch (error) {
    proof.error = error.stack; await save();
    error.proofFile = file;
    throw error;
  }
}
module.exports = {main};
