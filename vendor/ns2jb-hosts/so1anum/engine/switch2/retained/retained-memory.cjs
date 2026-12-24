// Route retained-channel lifecycle and steady-state memory commands.
const {describe} = require('./common.cjs');
const bootstrap = require('./bootstrap.cjs');
const lifecycle = require('./lifecycle.cjs');
const {access} = require('./access.cjs');

function stateFor(context) {
  const {report, bootstrap} = context;
  return report.retainedMemory ||= {phase: 'bootstrap', ready: false,
    bootstrapPlan: describe(bootstrap.getPlan()), operations: [], captures: [],
    operationCount: 0, captureCount: 0};
}

async function dispatch(context, request) {
  const state = stateFor(context);
  if (request.command === 'retained-info' || request.command === 'info')
    return state.ready ? lifecycle.retainedInfo(context, state) : state;
  if (request.command === 'retained-bootstrap-fused') {
    const conversion = await bootstrap.moveBootstrapFused(
      context, state, request);
    const installation = await lifecycle.install(context, state, {
      array: conversion.discovery.array,
      owner: conversion.discovery.owner,
    });

    return {...conversion, installation};
  }
  if (request.command === 'retire-handoff')
    return lifecycle.retireForHandoff(context, state, request.handles);
  if (request.command === 'retire') return lifecycle.retire(context, state);
  if (state.ready) return access(context, state, request);
  throw Error('Unknown retained-memory command');
}


module.exports = {dispatch, retire: lifecycle.retire};
