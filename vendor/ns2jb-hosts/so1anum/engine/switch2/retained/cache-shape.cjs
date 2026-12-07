// Classify only cache-array tails that are empty or have an observed,
// bounded representation whose ownership behavior is understood.
const aliasOffsetPrefix = Buffer.from('0000400100000000', 'hex'); // little-endian 0x01400000

function knownPath(tail) {
  let start, exactAliasPath = false;
  // The stale pathname can begin at any byte within the first aligned word.
  let zeroPrefix = 0;
  while (zeroPrefix < 8 && tail[zeroPrefix] === 0) zeroPrefix++;
  if (zeroPrefix < 8 && tail[zeroPrefix] === 0x41) start = zeroPrefix;
  else if (tail.subarray(0, aliasOffsetPrefix.length).equals(aliasOffsetPrefix)) {
    start = aliasOffsetPrefix.length;
    exactAliasPath = true;
  } else if (tail.subarray(0, 5).toString('hex') === '0000400100')
    start = tail[5] === 0 ? 6 : 5;
  else return null;
  const text = tail.subarray(start), end = text.indexOf(0);
  if (end <= 0 || exactAliasPath && end !== 552 ||
      !text.subarray(0, end).every(byte => byte === 0x41 || byte === 0x2f) ||
      !text.subarray(0, end).includes(0x2f) || text.subarray(end).some(Boolean)) return null;
  return {kind: 'known-path', clear: true, pathOffset: start, pathLength: end};
}

function cacheShape(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length !== 0x5a0) return null;
  const tail = bytes.subarray(0x30);
  if (!tail.some(Boolean)) return {kind: 'empty', clear: false};
  const path = knownPath(tail);
  if (path) return path;

  // Natural acquisitions can leave one retired auxiliary slot while every
  // later bucket remains empty. Its offset and range may contain a partial
  // field-copy prefix, but its bounded state word remains non-pointer data and
  // its backing pointer and length are both zero. Preserve the complete slot;
  // installation and retirement prove that it remains byte-exact.
  const auxiliary = bytes.subarray(0x30, 0x90);
  const words = Array.from({length: auxiliary.length / 8}, (_, index) =>
    auxiliary.readBigUInt64LE(index * 8));
  if (!bytes.subarray(0x90).some(Boolean) && words[2] === 0x10000n &&
      words[3] > 0n && words[3] <= 0x40000n && words.slice(4).every(word => word === 0n))
    return {kind: 'bounded-unbacked-auxiliary', clear: false, preserve: true,
      auxiliaryHex: auxiliary.toString('hex'), offset: words[0].toString(),
      range: words[1].toString(), value: words[3].toString()};
  return null;
}

module.exports = {cacheShape};
