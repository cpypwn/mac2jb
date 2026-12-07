// These are candidates from captured native bytes, not inferred mappings.
const {MIN_FS_ADDRESS, FS_ADDRESS_LIMIT} =
  require('../memory/address-range.cjs');

function allocatorNode(bytes, offset, address) {
  if (!Buffer.isBuffer(bytes) || !Number.isSafeInteger(offset) || offset < 0 || offset + 64 > bytes.length)
    return {valid: false};
  const next = Number(bytes.readBigUInt64LE(offset));
  const previous = Number(bytes.readBigUInt64LE(offset + 8));
  const extent = Number(bytes.readBigUInt64LE(offset + 16));
  const valid = Number.isSafeInteger(next) && next >= MIN_FS_ADDRESS &&
    next < FS_ADDRESS_LIMIT &&
    next % 0x100000 === 0xee978 &&
    next === previous &&
    extent === 0xe00000;
  return {valid, next, previous, extent, observedHex: bytes.subarray(offset, offset + 64).toString('hex')};
}

module.exports = {allocatorNode};
