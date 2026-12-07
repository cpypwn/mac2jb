const {BCAT_ALLOCATION_BYTES} = require('./stage2-background-state.cjs');

const ORDINARY_FREE_BY_TEMPORARY_MOUNT = Object.freeze({
  tmp: 0x368f40,
  save: 0x36ff60,
});

function entryStatesForTemporaryMount(temporaryMount) {
  if (!Object.hasOwn(ORDINARY_FREE_BY_TEMPORARY_MOUNT, temporaryMount))
    throw Error(`Unknown Stage-2 temporary mount ${temporaryMount}`);
  const ordinaryFree = ORDINARY_FREE_BY_TEMPORARY_MOUNT[temporaryMount];

  return {temporaryMount, ordinaryFree,
    stableBcatFree: ordinaryFree - BCAT_ALLOCATION_BYTES};
}

const monotonicMilliseconds = () => Number(process.hrtime.bigint()) / 1e6;

async function sampleEntryBaseline({sample, entryStates,
  pollLimit = 500, stableWindowMs = 100, pollDelayMs = 20,
  now = monotonicMilliseconds,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms))}) {
  const {ordinaryFree, stableBcatFree} = entryStates;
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
    const admissible = current.free === ordinaryFree ||
      current.free === stableBcatFree;

    if (!admissible) {
      candidateFree = null;
      candidateSince = 0;
    } else if (current.free !== candidateFree) {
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
    entryStates,
    resetSample,
    observedFree,
    effectiveFree,
    accepted: effectiveFree !== null,
    profile: effectiveFree === ordinaryFree ? 'ordinary' :
      effectiveFree === stableBcatFree ? 'stable-bcat' : null,
    stableMs,
    polls: samples.length,
    samples,
  };
}

module.exports = {ORDINARY_FREE_BY_TEMPORARY_MOUNT,
  entryStatesForTemporaryMount, sampleEntryBaseline};
