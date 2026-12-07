const CONFIG_BYTES = 4416;
const LANGUAGE_OFFSET = 3473;

function repairConfig(bytes, language) {
  if (!Buffer.isBuffer(bytes) || bytes.length !== CONFIG_BYTES)
    throw Error('Unexpected SmileBASIC config.dat size');
  if (!Number.isInteger(language) || language < 0 || language > 0xff)
    throw Error('Invalid SmileBASIC language value');
  if (bytes[LANGUAGE_OFFSET] === language) return {bytes: Buffer.from(bytes), changed: false,
    before: language, after: language};
  const repaired = Buffer.from(bytes), before = repaired[LANGUAGE_OFFSET];
  repaired[LANGUAGE_OFFSET] = language;
  return {bytes: repaired, changed: true, before, after: language};
}

module.exports = {CONFIG_BYTES, LANGUAGE_OFFSET, repairConfig};
