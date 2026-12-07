// Canonical Stage-2 accounting states for the persistent BCAT allocation.
const BCAT_ALLOCATION_BYTES = 0xe040;
const BACKGROUND_STATES = Object.freeze([0, -BCAT_ALLOCATION_BYTES]);

const knownBackground = value => BACKGROUND_STATES.includes(value);

function backgroundStateForProfile(profile) {
  if (profile === 'ordinary') return 0;
  if (profile === 'stable-bcat') return -BCAT_ALLOCATION_BYTES;
  return null;
}

const backgroundOptions = initialPersistentState => ({
  allowedPersistentStates: [...BACKGROUND_STATES],
  initialPersistentState,
});

function oppositeBackgroundDelta(state) {
  if (state === 0) return -BCAT_ALLOCATION_BYTES;
  if (state === -BCAT_ALLOCATION_BYTES) return BCAT_ALLOCATION_BYTES;
  throw Error('Unknown Stage-2 background state');
}

function classifyBackgroundTransition(previousBackgroundDelta, delta) {
  const backgroundDelta = previousBackgroundDelta + delta;
  const knownBackgroundTransition =
    backgroundDelta !== previousBackgroundDelta &&
    knownBackground(backgroundDelta);

  return {previousBackgroundDelta, backgroundDelta,
    knownBackgroundTransition};
}

module.exports = {BCAT_ALLOCATION_BYTES, BACKGROUND_STATES,
  knownBackground, backgroundStateForProfile, backgroundOptions,
  oppositeBackgroundDelta,
  classifyBackgroundTransition};
