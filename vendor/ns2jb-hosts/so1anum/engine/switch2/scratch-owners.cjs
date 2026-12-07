const fs = require('node:fs/promises');
const path = require('node:path');
const check = (ok, message) => {if (!ok) throw Error(message);};

const VERSION = 1;
const SESSION = /^switch2-[A-Za-z0-9]{6}(?:-a[0-9]{3})?$/;
const SCRATCH = /^\/NS2_GAP_[0-9]{13}$/;
const REPORT = /^reserved-gap-[0-9]+\.json$/;
const MOUNTS = ['save', 'tmp'];

function runsWorkspace(current) {
  for (let directory = path.resolve(current);;) {
    if (path.basename(directory) === 'runs') return directory;
    const parent = path.dirname(directory);
    if (parent === directory) throw Error('Scratch owner is not inside the runs workspace');
    directory = parent;
  }
}

function ownerDirectory(current) {
  return path.join(runsWorkspace(current), '.scratch-owners');
}

function ownerFile(current, session) {
  check(SESSION.test(session), 'Scratch owner session differs');
  return path.join(ownerDirectory(current), 'owner-' + session + '.json');
}

function sameStrings(left, right) {
  return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
    left.every((value, index) => value === right[index]);
}

function normalize(current, value, file) {
  const workspace = runsWorkspace(current);
  check(value?.version === VERSION && SESSION.test(value.session) && SCRATCH.test(value.scratch),
    'Scratch owner identity differs');
  check(sameStrings(value.mounts, MOUNTS), 'Scratch owner mounts differ');
  check(typeof value.source === 'string' && !path.isAbsolute(value.source),
    'Scratch owner source differs');
  const source = path.resolve(workspace, value.source), relative = path.relative(workspace, source);
  check(relative === value.source && relative && !relative.startsWith('..') &&
    REPORT.test(path.basename(source)), 'Scratch owner source differs');
  check(typeof value.createdAt === 'string' && Number.isFinite(Date.parse(value.createdAt)),
    'Scratch owner timestamp differs');
  const expected = ownerFile(current, value.session);
  if (file) check(path.resolve(file) === path.resolve(expected), 'Scratch owner filename differs');
  return {...value, source, file: expected};
}

function sameOwner(left, right) {
  return left.session === right.session && left.scratch === right.scratch &&
    left.source === right.source && sameStrings(left.mounts, right.mounts);
}

async function readOwner(current, file) {
  return normalize(current, JSON.parse(await fs.readFile(file, 'utf8')), file);
}

async function registerScratchOwner(current, {session, source, scratch}) {
  const workspace = runsWorkspace(current), absolute = path.resolve(source);
  const relative = path.relative(workspace, absolute);
  check(relative && !relative.startsWith('..') && !path.isAbsolute(relative) &&
    REPORT.test(path.basename(absolute)), 'Scratch owner source differs');
  const record = normalize(current, {version: VERSION, session, source: relative, scratch,
    mounts: MOUNTS, createdAt: new Date().toISOString()});
  await fs.mkdir(ownerDirectory(current), {recursive: true, mode: 0o700});
  const temporary = record.file + '.tmp-' + process.pid + '-' + Date.now();
  try {
    await fs.writeFile(temporary, JSON.stringify({...record, source: relative, file: undefined}, null, 2) + '\n',
      {flag: 'wx', mode: 0o600});
    try {await fs.link(temporary, record.file);}
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await readOwner(current, record.file);
      check(sameOwner(existing, record), 'Scratch owner session was reused');
      return existing;
    }
  } finally {await fs.rm(temporary, {force: true});}
  return readOwner(current, record.file);
}

async function listScratchOwners(current) {
  const directory = ownerDirectory(current);
  let entries;
  try {entries = await fs.readdir(directory, {withFileTypes: true});}
  catch (error) {if (error.code === 'ENOENT') return []; throw error;}
  const files = entries.filter(entry => entry.isFile() &&
    /^owner-switch2-[A-Za-z0-9]{6}(?:-a[0-9]{3})?\.json$/.test(entry.name))
    .map(entry => path.join(directory, entry.name)).sort();
  return Promise.all(files.map(file => readOwner(current, file)));
}

async function retireScratchOwner(current, record) {
  const existing = await readOwner(current, ownerFile(current, record.session));
  check(sameOwner(existing, record), 'Scratch owner changed before retirement');
  await fs.unlink(existing.file);
  return {session: existing.session, scratch: existing.scratch, retiredAt: new Date().toISOString()};
}

module.exports = {registerScratchOwner, listScratchOwners, retireScratchOwner};
