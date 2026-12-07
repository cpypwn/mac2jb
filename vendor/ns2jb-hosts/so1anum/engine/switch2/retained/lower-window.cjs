// Keep the native proof at an observed buffer address while leaving room below
// it in the initial mapping. The lower address is a search hypothesis only.
const {plan} = require("../memory/signed-cache-plan.cjs");
const {MIN_FS_ADDRESS} = require('../memory/address-range.cjs');

function lowerWindow(target, storageSize, cycle, pointers, variant = 0,
  plannerMemo = null) {
  const low = Math.min(...pointers);
  // The first leak may expose only the middle of the pool. Keep a broad
  // backward window without assuming that its lowest pointer is a boundary.
  const maximumPrefix = Math.min(0x4000000, storageSize - 0x8000,
    target - MIN_FS_ADDRESS);
  const prefix = Math.floor(maximumPrefix / cycle) * cycle - variant * cycle;
  const proposedStart = target - prefix;
  const result = plan(target - prefix, storageSize, cycle, plannerMemo);
  result.target = target;
  result.readOffset += prefix;
  const effectiveAddress = BigInt.asUintN(64, BigInt(result.base) +
    BigInt(result.readOffset) - BigInt(result.entryOffset));
  if (result.addressBias + result.readOffset !== target ||
      Math.floor(result.readOffset / 0x4000) * 0x4000 % cycle !== 0 ||
      result.readOffset + 0x4000 > storageSize || effectiveAddress !== BigInt(target))
    throw Error('Generated lower-window plan failed address verification');
  result.lowerWindow = {variant, lowestObservedPointer: low, proposedStart, prefix,
    addressBias: result.addressBias,
    qualification: 'Lower mapping has not been read. Proof remains at the observed buffer address.'};
  return result;
}

module.exports = {lowerWindow};
