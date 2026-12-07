// Layout shared by the original and compact Switch 2 SmileBASIC RAW# wrappers.
const RAW_FRAME_OFFSET = 0x3e000;
const RAW_FRAME_BYTES = 0x250;
const RAW_CALL_SP_OFFSET = RAW_FRAME_OFFSET + 0x140;
const CALL4_AFTER_CALL = 0x1c;

const check = (ok, message) => {if (!ok) throw Error(message);};
const word = (bytes, offset) => bytes.readBigUInt64LE(offset);

function expectedRawWords(addresses, code) {
  const {scratch, sdk, got, memmove} = addresses;
  return new Map([
    [0x008, memmove],
    [0x010, got],
    [0x018, scratch + 0x880],
    [0x060, sdk + 0x11fd20],
    [0x0f8, sdk + 0x4bd90],
    [0x118, sdk + code.call4.offset],
    [0x1e8, sdk + code.saveResult64.offset],
    [0x220, scratch + 0x100],
    [0x228, scratch + 0x4030],
    [0x238, sdk + 0x31548],
    [0x240, scratch + 0x200],
  ]);
}

function verifyRawFrame(bytes, addresses, code) {
  check(Buffer.isBuffer(bytes) && bytes.length === RAW_FRAME_BYTES,
    'RAW context frame has the wrong size');
  for (const [offset, expected] of expectedRawWords(addresses, code))
    check(word(bytes, offset) === BigInt(expected),
      'RAW context frame differs at 0x' + offset.toString(16));
  return true;
}

function returnContext(addresses, code) {
  const bytes = Buffer.alloc(0xb0);
  const pc = addresses.sdk + code.call4.offset + CALL4_AFTER_CALL;
  const sp = addresses.scratch + RAW_CALL_SP_OFFSET;
  bytes.writeBigUInt64LE(BigInt(pc), 0x58); // x30
  bytes.writeBigUInt64LE(BigInt(sp), 0x68);
  return {bytes, pc, sp};
}

module.exports = {RAW_FRAME_OFFSET, RAW_FRAME_BYTES, RAW_CALL_SP_OFFSET,
  CALL4_AFTER_CALL, expectedRawWords, verifyRawFrame, returnContext};
