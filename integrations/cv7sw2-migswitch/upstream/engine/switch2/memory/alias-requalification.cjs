const assert = require('node:assert/strict');

function classify(result, bytes, selectedBytes, ordinaryBytes) {
  if (result || !Buffer.isBuffer(bytes)) return 'unexpected';
  if (bytes.equals(selectedBytes)) return 'selected';
  if (bytes.equals(ordinaryBytes)) return 'ordinary';
  return 'unexpected';
}

async function requalify({limit, install, read, restore, selectedBytes,
  ordinaryBytes, onAttempt = async () => {}}) {
  assert(Number.isInteger(limit) && limit > 0, 'Alias retry limit must be positive');
  assert(Buffer.isBuffer(selectedBytes) && Buffer.isBuffer(ordinaryBytes),
    'Alias controls must be buffers');
  const attempts = [];
  for (let attempt = 0; attempt < limit; attempt++) {
    await install(attempt);
    const observed = await read(attempt);
    const state = classify(observed.result, observed.bytes, selectedBytes, ordinaryBytes);
    const record = {attempt, result: observed.result,
      observedHex: observed.bytes?.toString('hex'), state,
      selected: state === 'selected', ordinary: state === 'ordinary'};
    attempts.push(record);
    await onAttempt(record, attempts);
    if (state === 'selected') {
      await restore(attempt, state);
      return {attempts, selected: record};
    }
    if (state !== 'ordinary') {
      const error = Error('Owned cache alias requalification returned an unexpected state');
      error.attempts = attempts;
      throw error;
    }
    await restore(attempt, state);
  }
  const error = Error('Owned cache alias did not qualify within its attempt limit');
  error.attempts = attempts;
  throw error;
}

module.exports = {classify, requalify};
