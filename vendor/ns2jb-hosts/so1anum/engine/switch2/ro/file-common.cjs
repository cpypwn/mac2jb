// Shared donor/CodeFS path encoding and payload identity checks.
const crypto = require('node:crypto');
const {pointerPacket} = require('../../shared/ipc.cjs');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const payloadMarker = Buffer.from('NS2ROEXE');

function ownedPayload(bytes) {
  if (bytes.length < 0x110 || bytes.length > 0x10000 ||
      !bytes.subarray(0, 4).equals(Buffer.from('NSO0')) ||
      !bytes.subarray(0x100, 0x110).equals(Buffer.from('main\0'.padEnd(16, '\0')))) return false;
  let cursor = 0x110;
  for (let i = 0; i < 3; i++) {
    const offset = bytes.readUInt32LE(0x10 + i * 0x10);
    const size = bytes.readUInt32LE(0x18 + i * 0x10);
    if (offset !== cursor || !size || bytes.readUInt32LE(0x60 + i * 4) !== size ||
        offset + size > bytes.length ||
        hash(bytes.subarray(offset, offset + size)) !==
          bytes.subarray(0xa0 + i * 0x20, 0xc0 + i * 0x20).toString('hex')) return false;
    cursor += size;
  }
  const marker = bytes.indexOf(payloadMarker);
  return cursor === bytes.length && marker >= 0 && bytes.indexOf(payloadMarker, marker + 1) < 0;
}

function pathRequest(command, input, address, length = 0x301) {
  return pointerPacket(command, input, [{address, size: length}]);
}


module.exports = {hash, ownedPayload, pathRequest};
