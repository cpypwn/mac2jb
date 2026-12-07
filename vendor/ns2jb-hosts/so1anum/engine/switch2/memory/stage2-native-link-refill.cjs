const {BACKGROUND_STATES} = require('./stage2-background-state.cjs');

function classify(expectedFree, observedFree, currentBackground) {
  const matches = [];

  for (const backgroundDelta of BACKGROUND_STATES) {
    const backgroundChange = backgroundDelta - currentBackground;

    for (const released of [0, 0x2000])
      if (observedFree - expectedFree === backgroundChange + released)
        matches.push({backgroundDelta, backgroundChange, released});
  }

  return matches.length === 1 ? matches[0] : null;
}

module.exports = {classify};
