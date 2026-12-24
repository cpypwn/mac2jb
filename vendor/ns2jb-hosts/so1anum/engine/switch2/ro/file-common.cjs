// Shared CodeFS hashing and path encoding.
const crypto = require('node:crypto');
const {pointerPacket} = require('../../shared/ipc.cjs');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function pathRequest(command, input, address, length = 0x301) {
  return pointerPacket(command, input, [{address, size: length}]);
}


module.exports = {hash, pathRequest};
