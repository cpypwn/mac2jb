// Reclaim the reserved on-console namespace and reconcile local crash owners.
const fs = require('node:fs/promises');
const path = require('node:path');
const check = (ok, message) => {if (!ok) throw Error(message);};
const {listScratchOwners, retireScratchOwner} = require('./scratch-owners.cjs');
const SCRATCH_NAME = 'NS2_GAP';

async function previousScratch(current = path.resolve(__dirname, '..')) {
  return listScratchOwners(current);
}

function discoverScratch(previous, roots) {
  check(Array.isArray(previous) && roots && ['save', 'tmp'].every(name => Array.isArray(roots[name])),
    'Scratch discovery needs both mounted roots');
  const paths = new Set(previous.map(record => record.scratch));
  const discovered = {save: [], tmp: []};
  for (const name of ['save', 'tmp']) {
    for (const entry of roots[name]) {
      if (!entry.name.startsWith(SCRATCH_NAME)) continue;
      const scratch = '/' + entry.name;
      paths.add(scratch);
      discovered[name].push({path: scratch, type: entry.type, size: entry.size});
    }
  }
  return {paths: [...paths].sort(), discovered};
}

async function reconcileMounted(s, handles, options = {}) {
  const previous = options.previous || await previousScratch();
  const proof = {started: new Date().toISOString(), previous, roots: {}, absent: [], removed: [],
    retiredOwners: [], sessionRetained: true, verified: false};
  const {live} = require('./app/session.cjs');
  const filesystem = require('./app/filesystem.cjs');
  const domain = require('./app/domain.cjs');
  const {paths} = require('./memory/paths.cjs');
  proof.session = live.session;
  const file = options.file || path.join(__dirname, 'scratch-cleanup.json');
  const save = () => fs.writeFile(file, JSON.stringify(proof, null, 2) + '\n', {mode: 0o600});
  const mountNames = handles.save === handles.tmp ? ['save'] : ['save', 'tmp'];
  try {
    const {normal} = paths(s, domain);
    let roots = options.roots;
    if (!roots) {
      roots = {};
      for (const name of mountNames)
        roots[name] = await filesystem.listDirectory(s, handles[name], '/');
      if (mountNames.length === 1) roots.tmp = roots.save;
      proof.inventory = {backend: 'host-fallback', reason: options.fallbackReason || null};
    } else {
      check(['save', 'tmp'].every(name => Array.isArray(roots[name])),
        'Scratch preflight returned incomplete roots');
      proof.inventory = {backend: 'console', ...(options.inventory || {})};
    }
    for (const name of ['save', 'tmp']) proof.roots[name] = {entries: roots[name].length};
    const discovery = discoverScratch(previous, roots);
    proof.discovered = discovery.discovered;
    proof.candidates = discovery.paths;
    await save();
    for (const name of mountNames) {
      const handle = handles[name], entries = roots[name];
      const byName = new Map(entries.map(entry => ['/' + entry.name, entry]));
      for (const scratch of discovery.paths) {
        const entry = byName.get(scratch);
        if (!entry) {
          proof.absent.push({name, path: scratch});
          continue;
        }
        const command = entry.type === 0 ? 4 : entry.type === 1 ? 1 : null;
        check(command !== null, 'Reserved scratch path has an unsupported type: ' + scratch);
        proof.pending = {name, path: scratch, type: entry.type}; await save();
        check(!(await normal(handle, command, scratch)).result, 'Previous scratch removal failed');
        check(!(await s.ipc('Commit previous scratch removal', handle, 10)).result,
          'Scratch cleanup commit failed');
        check((await normal(handle, 7, scratch)).canonicalResult === 0x202,
          'Previous scratch still exists');
        proof.removed.push(proof.pending); delete proof.pending; await save();
      }
    }
    for (const record of previous) {
      try {proof.retiredOwners.push(await retireScratchOwner(__dirname, record));}
      catch (error) {(proof.ownerRetirementErrors ||= []).push({owner: record.file, error: error.stack});}
    }
    proof.verified = true;
  } catch (error) {
    proof.error = error.stack;
    throw error;
  } finally {
    proof.completed = new Date().toISOString();
    await save();
  }
  return proof;
}

module.exports = {reconcileMounted, previousScratch, discoverScratch};
