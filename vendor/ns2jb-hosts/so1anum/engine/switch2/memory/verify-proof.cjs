// Verify the current on-device read and retained-promotion proof.
const fs = require('node:fs/promises');
const assert = require('node:assert/strict');
const {MIN_FS_ADDRESS, FS_ADDRESS_LIMIT} = require('./address-range.cjs');

async function verifyProof(file, session, report = null) {
  report ||= JSON.parse(await fs.readFile(file, 'utf8'));
  if (session) assert.equal(report.session, session, 'Proof belongs to another boot');
  const proof = report.cacheAddress;
  assert.ok(proof, 'No address-access proof was recorded');
  assert.ok(Number.isSafeInteger(proof.target) && proof.target >= MIN_FS_ADDRESS &&
    proof.target < FS_ADDRESS_LIMIT && proof.target % 0x4000 === 0, 'Invalid proof address');
  if (proof.qualification === 'deferred-fused-transaction') {
    assert.equal(proof.install?.deferred, true,
      'Deferred address access has no pending fused transaction');
    assert.match(proof.controlSha256, /^[0-9a-f]{64}$/,
      'The ordinary-content digest is missing');
    assert.equal(proof.writeQualification, 'retained-promotion',
      'Write access was not assigned to retained promotion');
    return {session: report.session, report: file,
      target: '0x' + proof.target.toString(16), bytes: 0x4000,
      encoding: proof.encoding, nativeReadVerified: false,
      writeQualification: proof.writeQualification,
      proofTransport: 'fused-transaction-pending',
      readWriteRestoreVerified: false, restartReliabilityVerified: false};
  }
  assert.equal(proof.qualification, 'on-device-hash',
    'Address access was not qualified by the current on-device proof');
  assert.equal(proof.writeQualification, 'retained-promotion',
    'Write access was not qualified by retained promotion');
  assert.deepEqual(proof.readResults, [0],
    'The on-device bootstrap native read must succeed');
  assert.match(proof.outputSha256, /^[0-9a-f]{64}$/,
    'The on-device native digest is missing');
  assert.match(proof.controlSha256, /^[0-9a-f]{64}$/,
    'The ordinary-content digest is missing');
  assert.equal(proof.differsFromContent, true,
    'The bootstrap read was not distinguished from ordinary content');
  assert.equal(proof.differsFromPoison, true,
    'The bootstrap read was not distinguished from output poison');
  return {session: report.session, report: file,
    target: '0x' + proof.target.toString(16), bytes: 0x4000,
    originalSha256: proof.outputSha256, encoding: proof.encoding,
    nativeReadVerified: true, writeQualification: proof.writeQualification,
    proofTransport: 'on-device-hash',
    readWriteRestoreVerified: false, restartReliabilityVerified: false};
}

module.exports = {verifyProof};
