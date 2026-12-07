const KEY = Symbol.for('ns2jb.operation-accounting');

function create() {
  return {bridgeOperations: 0, bridgeByKind: {}, controllerCommands: 0,
    controllerByKind: {}, uploadTransactions: 0, uploadChunks: 0, uploadBytes: 0,
    downloadTransactions: 0, downloadChunks: 0, downloadBytes: 0};
}

function state() {return globalThis[KEY] ||= create();}

function increment(map, key) {map[key] = (map[key] || 0) + 1;}

function bridge(kind) {
  const current = state();
  current.bridgeOperations++;
  increment(current.bridgeByKind, kind);
}

function transfer(direction, bytes, chunks) {
  const current = state();
  current[direction + 'Transactions']++;
  current[direction + 'Chunks'] += chunks;
  current[direction + 'Bytes'] += bytes;
}

function controller(command) {
  const kind = typeof command === 'string' ? command : command?.command;
  const current = state();
  current.controllerCommands++;
  increment(current.controllerByKind, kind);
}

function snapshot() {
  const current = state();
  return {...current, bridgeByKind: {...current.bridgeByKind},
    controllerByKind: {...current.controllerByKind}};
}

function mapDelta(before = {}, after = {}) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return Object.fromEntries([...keys].sort().map(key =>
    [key, (after[key] || 0) - (before[key] || 0)]).filter(([, value]) => value));
}

function delta(before = create(), after = create()) {
  const result = {};
  for (const key of ['bridgeOperations', 'controllerCommands',
    'uploadTransactions', 'uploadChunks', 'uploadBytes',
    'downloadTransactions', 'downloadChunks', 'downloadBytes'])
    result[key] = (after[key] || 0) - (before[key] || 0);
  result.bridgeByKind = mapDelta(before.bridgeByKind, after.bridgeByKind);
  result.controllerByKind = mapDelta(before.controllerByKind, after.controllerByKind);
  return result;
}

module.exports = {bridge, transfer, controller, snapshot, delta};
