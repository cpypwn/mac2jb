// Compact counters for completed native operations. Detailed results belong
// to the stage that requested them, not to the retained acquisition state.
function count(state, name, amount = 1) {
  state.activity ||= {};
  state.activity[name] = (state.activity[name] || 0) + amount;
}

module.exports = {count};
