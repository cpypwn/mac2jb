// Decode and validate the layout selected by the resident FS bootstrap.
const {MIN_FS_ADDRESS, FS_ADDRESS_LIMIT} = require('../memory/address-range.cjs');
const directory = __dirname;
const check = (ok, message) => { if (!ok) throw Error(message); };
const ptr = (bytes, offset = 0) => Number(bytes.readBigUInt64LE(offset));

function threadNode(bytes, address) {
  check(Buffer.isBuffer(bytes) && bytes.length === 0x1c0 &&
    Number.isSafeInteger(address) && address >= MIN_FS_ADDRESS &&
    address < FS_ADDRESS_LIMIT,
  'Native thread node capture is invalid');
  return {address, next: ptr(bytes), state: bytes[0x40], aliased: bytes[0x41],
    originalStack: ptr(bytes, 0x48), stack: ptr(bytes, 0x50),
    size: ptr(bytes, 0x58), argument: ptr(bytes, 0x60),
    entry: ptr(bytes, 0x68), handle: bytes.readUInt32LE(0x1b0),
    id: ptr(bytes, 0x1b8), hex: bytes.toString('hex')};
}

function validateSnapshot(layout, [manager, entry, domain, object]) {
  check(manager.readUInt32LE(0x10) === layout.count &&
    ptr(manager, 0x18) === layout.table, 'Live domain manager changed');
  check(ptr(entry, 0x18) === layout.target.domain &&
    ptr(entry, 0x20) === layout.target.object &&
    ptr(entry, 0x28) === layout.rootVptr + 0x5880,
  'Live Loader entry differs from the capture');
  check(ptr(domain) === layout.rootVptr + 0x28e0 &&
    ptr(domain, 8) === layout.rootVptr + 0x2938 &&
    ptr(domain, 0x18) === layout.manager, 'Live Loader domain changed');
  check(ptr(object) === layout.rootVptr + 0x1ea0 &&
    object.readBigUInt64LE(0x30) === 1n &&
    [1, 2].includes(object.readUInt32LE(0x38)),
  'Live Loader object identity differs');
}

module.exports = {directory, check, ptr, threadNode, validateSnapshot};
