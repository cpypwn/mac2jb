function classify(expectedFree, observedFree) {
  const released = observedFree - expectedFree;

  return [0, 0x2000].includes(released) ? {released} : null;
}

module.exports = {classify};
