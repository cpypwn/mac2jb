// Ordinary IPC on a dedicated owned root, serialized by the memory controller.
const {check, u64} = require("./session.cjs");

async function dispatch(context, request) {
  if (request.command.startsWith('root-native-'))
    return require("../ro/control.cjs").dispatch(context, request);
  check(request.command === 'root-open', 'Unknown dedicated-root command');
  const {s, live, report, save} = context;
  const state = report.ownedRoot ||= {session: live.session, clones: []};
  check(await s.ready(), 'The native bridge is not ready');

  if (!state.clones.length) {
    state.clones.push(await s.openService('fsp-srv'));
    state.initialized = false;
    state.created = new Date().toISOString();
    await save();
  }
  check(state.clones.every(handle => s.handles.has(handle)),
    'No dedicated root is retained');
  if (!state.initialized) {
    const initialized = await s.ipc('Initialize dedicated root',
      state.clones[0], 1, u64(0), {pid: true});
    check(!initialized.result, 'Dedicated root initialization failed');
    state.initialized = true;
    state.initializedAt = new Date().toISOString();
    await save();
  }
  return state;
}

module.exports = {dispatch};
