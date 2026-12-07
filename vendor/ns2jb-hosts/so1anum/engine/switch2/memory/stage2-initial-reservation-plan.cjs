const reservationPlan = require('./stage2-reservation-plan.cjs');

function build(options) {
  const {sdk, code, functions, stateBase} = options;
  const reservation = reservationPlan.build(options);
  const call = (name, args) => ({function: sdk + code[name].offset,
    args, name: 'initial-reservation-' + name});
  const jump = (prefix, target) => ({prefix,
    test: call('identity64', [1, 0, 0, 0]), normalized: true,
    zero: target, nonzero: target});
  const branch = (prefix, test, zero, nonzero) =>
    ({prefix, test, normalized: true, zero, nonzero});
  const blocks = {};
  const addLoop = (name, operation, complete) => {
    blocks[name] = branch(operation.prefix, operation.test,
      complete, name);
  };
  const sync = reservation.synchronization;

  blocks.start = jump(reservation.before, 'open-temporary');
  addLoop('open-temporary', reservation.loop, 'prepare-retired-first');
  blocks['prepare-retired-first'] = jump(sync.prepareRetiredFirst,
    'copy-retired-first');
  addLoop('copy-retired-first', sync.copyLoop,
    'prepare-retired-second');
  blocks['prepare-retired-second'] = jump(sync.prepareRetiredSecond,
    'copy-retired-second');
  addLoop('copy-retired-second', sync.copyLoop,
    'prepare-retired-sends');
  blocks['prepare-retired-sends'] = jump(sync.prepareRetiredSends,
    'close-retired');
  addLoop('close-retired', reservation.loop,
    'prepare-reservation-prefix');
  blocks['prepare-reservation-prefix'] = jump(
    sync.prepareReservationPrefix, 'open-prefix');
  addLoop('open-prefix', reservation.loop, 'prepare-release-patches');
  blocks['prepare-release-patches'] = jump(
    sync.prepareReleasePatches, 'patch-release');
  addLoop('patch-release', sync.copyLoop, 'finish');
  blocks.finish = jump(sync.finish, 'check');

  const checks = [...reservation.checks, reservation.rebuildCheck];
  const checkCalls = [...checks];
  let result = 0;

  for (let index = 1; index < checks.length; index++) {
    checkCalls.push(call('and32', [
      {result, bits: 32}, {result: index, bits: 32}, 0, 0,
    ]));
    result = checkCalls.length - 1;
  }
  blocks.check = branch(checkCalls, {result}, 'failure', 'success');
  blocks.failure = {calls: [call('identity64', [0, 0, 0, 0])]};
  blocks.success = {calls: [call('identity64', [1, 0, 0, 0])]};

  return {program: {state: reservation.state, entry: 'start',
    prefix: [call('identity64', [1, 0, 0, 0])], blocks},
  reservation, state: reservationPlan.STATE, stateBase};
}

module.exports = {build};
