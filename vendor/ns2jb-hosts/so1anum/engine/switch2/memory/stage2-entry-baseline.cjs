const monotonicMilliseconds = () => Number(process.hrtime.bigint()) / 1e6;

async function sampleEntryBaseline({sample,
  pollLimit = 500, stableWindowMs = 100, pollDelayMs = 20,
  now = monotonicMilliseconds,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms))}) {
  const read = async () => {
    const free = await sample();

    if (!Number.isSafeInteger(free))
      throw Error('Initial Stage-2 allocator sample is invalid');
    return {free, sampledAt: now()};
  };

  // Command 1009 returns the low-water free size accumulated since its prior
  // report. Clear that interval before comparing entry states; otherwise a
  // retry compares the preceding attempt's allocation peak with current free
  // space and mistakes ordinary Stage-2 traffic for background interference.
  const resetSample = await read();
  const samples = [];
  let candidateFree = null, candidateSince = 0;
  let effectiveFree = null;

  for (let poll = 1; poll <= pollLimit; poll++) {
    const current = await read();

    samples.push({poll, ...current});
    if (current.free !== candidateFree) {
      candidateFree = current.free;
      candidateSince = current.sampledAt;
    } else if (current.sampledAt - candidateSince >= stableWindowMs) {
      effectiveFree = current.free;
    }
    if (effectiveFree !== null)
      break;
    await sleep(pollDelayMs);
  }

  const observedFree = samples.at(-1).free;
  const stableMs = effectiveFree === null ? 0 :
    samples.at(-1).sampledAt - candidateSince;

  return {
    resetSample,
    observedFree,
    effectiveFree,
    accepted: effectiveFree !== null,
    profile: effectiveFree === null ? null : 'calibrated',
    stableWindowMs,
    stableMs,
    polls: samples.length,
    samples,
  };
}

module.exports = {sampleEntryBaseline};
