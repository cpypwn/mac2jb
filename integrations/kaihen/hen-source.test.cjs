'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const henSource = require('./hen-source.cjs');

const OFFICIAL = Buffer.from('official kaiHEN HEN');
const FORK = Buffer.from('nx2-flow HEN');
// What a release of the fork's base has in the two files that must not change.
const BASE_RO = Buffer.from('ro of 20261201');
const BASE_BOOTSTRAP = Buffer.from('bootstrap of 20261201');

function digest(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// What the staged releases below are held to: the fork's base and the fork's HEN, as
// the digests of the bytes this test makes. The pinned ones are checked against the
// real asset in the test above; here it is the logic that is under test.
const BASE = Object.freeze({release: '20261201',
  roSha256: digest(BASE_RO), bootstrapSha256: digest(BASE_BOOTSTRAP)});
const FORK_SHA256 = digest(FORK);
const harness = {base: BASE, henSha256: FORK_SHA256};

async function temporary(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mac2jb-hen-source-test-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  return root;
}

async function regularFile(file, label) {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.isSymbolicLink()) throw Error(`Missing ${label}`);
}

// A staged release as normalizeRelease leaves it: the sdcard/ tree, and the flat
// copies the hosts that read the flat paths expect.
async function staged(parent, {ro = BASE_RO, bootstrap = BASE_BOOTSTRAP} = {}) {
  const root = path.join(parent, 'tree');
  for (const [name, bytes] of [
    ['sdcard/kaihen/bin/hen/main', OFFICIAL], ['hen/main', OFFICIAL],
    ['sdcard/kaihen/bin/ro/main', ro], ['bootstrap.bin', bootstrap],
    ['sdcard/kaihen/bin/game/main', Buffer.from('game')], ['game/main', Buffer.from('game')],
  ]) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), {recursive: true});
    await fs.writeFile(file, bytes);
  }
  return root;
}

// Every file in a tree, dotfiles too, with its digest: what a host that sends the
// tree could send.
async function snapshot(root) {
  const files = {};
  const walk = async (dir, prefix) => {
    for (const entry of await fs.readdir(dir, {withFileTypes: true})) {
      const child = path.join(dir, entry.name), name = prefix + entry.name;
      if (entry.isDirectory()) await walk(child, name + '/');
      else files[name] = digest(await fs.readFile(child));
    }
  };
  await walk(root, '');
  return files;
}

// The real file operations, with one call made to fail: `failAt` names the operation
// and which of its calls fails (1 is the first). `short` makes that copy write only
// part of the file instead of failing.
function failingIo(op, failAt, {short = false} = {}) {
  const calls = {copyFile: 0, rename: 0, rm: 0};
  const io = {};
  for (const name of Object.keys(calls)) {
    io[name] = async (...args) => {
      if (name === op && ++calls[name] === failAt) {
        if (short) {
          const bytes = await fs.readFile(args[0]);
          await fs.writeFile(args[1], bytes.subarray(0, Math.max(1, bytes.length >> 1)));
          return;
        }
        throw Object.assign(Error(`${name} failed on cue`), {code: 'EIO'});
      }
      if (name !== op) calls[name]++;
      return henSource.FILE_IO[name](...args);
    };
  }
  return io;
}

function collect() {
  const lines = [];
  return {lines, emit: value => lines.push(value.message)};
}

// The fork asset as extractArchive would unpack it into a destination.
function forkExtract(bytes = FORK) {
  return async (_archive, destination) => {
    const file = path.join(destination, henSource.HEN_CARD_PATH);
    await fs.mkdir(path.dirname(file), {recursive: true});
    await fs.writeFile(file, bytes);
  };
}

test('the HEN source is official unless the fork is asked for by name', () => {
  assert.equal(henSource.henSourceFrom(undefined), 'official');
  assert.equal(henSource.henSourceFrom(''), 'official');
  assert.equal(henSource.henSourceFrom('nightly'), 'official');
  assert.equal(henSource.henSourceFrom('official'), 'official');
  assert.equal(henSource.henSourceFrom('nx2flow'), 'nx2flow');
});

test('the fork is pinned to the asset of a release, and the HEN in it', () => {
  const spec = henSource.forkSpec();
  assert.equal(spec.henSource, 'nx2flow');
  assert.equal(spec.url,
    `https://github.com/${henSource.NX2FLOW.repository}/releases/download/${henSource.NX2FLOW.release}/${henSource.NX2FLOW.filename}`);
  assert.match(spec.sha256, /^[0-9a-f]{64}$/);
  assert.match(henSource.NX2FLOW.henSha256, /^[0-9a-f]{64}$/);
  assert.ok(spec.maxBytes > 0 && spec.maxBytes <= 64 * 1024 * 1024);
});

// The pinned digests against the real files, which is the only thing that catches a
// stale pin. It downloads, so it is not part of a build: run it with
// MAC2JB_LIVE_ASSETS=1 node --test integrations/kaihen/hen-source.test.cjs
test('the pinned digests are those of the real asset and the real kaiHEN release',
  {skip: process.env.MAC2JB_LIVE_ASSETS === '1' ? false : 'set MAC2JB_LIVE_ASSETS=1 to download and check'}, async () => {
  const spec = henSource.forkSpec();
  const {execFileSync} = require('node:child_process');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mac2jb-hen-asset-'));
  try {
    const file = path.join(root, henSource.NX2FLOW.filename);
    execFileSync('/usr/bin/curl', ['-sL', '--max-time', '60', '-o', file, spec.url]);
    assert.equal(await henSource.digest(file), spec.sha256, 'the asset is not the one pinned');
    const unpack = path.join(root, 'unpack');
    await fs.mkdir(unpack, {recursive: true});
    execFileSync('/usr/bin/unzip', ['-q', file, '-d', unpack]);
    assert.equal(await henSource.digest(path.join(unpack, henSource.HEN_CARD_PATH)),
      henSource.NX2FLOW.henSha256, 'the HEN in the asset is not the one pinned');
    // (and the base of the pinned release: the staged release has to have these two)
    const release = await fs.mkdtemp(path.join(os.tmpdir(), 'mac2jb-hen-base-'));
    try {
      execFileSync('/usr/bin/curl', ['-sL', '--max-time', '120', '-o', path.join(release, 'kaiHEN.zip'),
        'https://github.com/ouncebrew/kaihen/releases/download/20261201.1/kaiHEN-20261201.1.zip']);
      execFileSync('/usr/bin/unzip', ['-q', path.join(release, 'kaiHEN.zip'), '-d', release]);
      assert.deepEqual(await henSource.baseMatches(release),
        {ok: true}, 'the pinned kaiHEN release is not the base the fork is held to');
    } finally {
      await fs.rm(release, {recursive: true, force: true});
    }
  } finally {
    await fs.rm(root, {recursive: true, force: true});
  }
});

test('the fork replaces the HEN in both layouts, and adds no file to the tree', async t => {
  const parent = await temporary(t);
  const root = await staged(parent);
  const before = await snapshot(root);
  const done = await henSource.applyFork(root, 'fork.zip',
    {extract: forkExtract(), requireRegular: regularFile, ...harness});
  assert.deepEqual(done, {henSource: 'nx2flow'});
  const after = await snapshot(root);
  // the same files, and only the two HEN copies changed: what the ns2jb and Seedsow
  // hosts send, and what the Civ7 host reads
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
  for (const [name, sum] of Object.entries(after)) {
    const changed = name === henSource.HEN_CARD_PATH || name === henSource.HEN_FLAT_PATH;
    assert.equal(sum, changed ? FORK_SHA256 : before[name], name);
  }
  // and the work folder beside the tree is gone
  assert.deepEqual((await fs.readdir(parent)).sort(), ['tree']);
});

test('a staged release whose RO is not the fork\'s base is refused', async t => {
  const root = await staged(await temporary(t), {ro: Buffer.from('ro of another release')});
  await assert.rejects(henSource.applyFork(root, 'fork.zip',
    {extract: forkExtract(), requireRegular: regularFile, ...harness}), /not the one of kaiHEN 20261201/);
  // nothing was replaced
  assert.deepEqual(await fs.readFile(path.join(root, henSource.HEN_CARD_PATH)), OFFICIAL);
  assert.deepEqual(await fs.readFile(path.join(root, henSource.HEN_FLAT_PATH)), OFFICIAL);
});

test('a staged release whose bootstrap is not the fork\'s base is refused', async t => {
  const root = await staged(await temporary(t), {bootstrap: Buffer.from('bootstrap of another release')});
  await assert.rejects(henSource.applyFork(root, 'fork.zip',
    {extract: forkExtract(), requireRegular: regularFile, ...harness}), /not the one of kaiHEN 20261201/);
  assert.deepEqual(await fs.readFile(path.join(root, henSource.HEN_CARD_PATH)), OFFICIAL);
});

test('an asset whose HEN is not the pinned one is refused, and the official HEN stays', async t => {
  const root = await staged(await temporary(t));
  await assert.rejects(henSource.applyFork(root, 'fork.zip',
    {extract: forkExtract(Buffer.from('some other HEN')), requireRegular: regularFile, ...harness}),
    /does not match its pinned SHA-256/);
  assert.deepEqual(await fs.readFile(path.join(root, henSource.HEN_CARD_PATH)), OFFICIAL);
  assert.deepEqual(await fs.readFile(path.join(root, henSource.HEN_FLAT_PATH)), OFFICIAL);
});

test('the base is held by digest, not by the release\'s name', async t => {
  const root = await staged(await temporary(t));
  assert.deepEqual(await henSource.baseMatches(root, BASE), {ok: true});
  const other = await staged(await temporary(t), {ro: Buffer.from('ro of another release')});
  assert.equal((await henSource.baseMatches(other, BASE)).ok, false);
  const missing = await temporary(t);
  assert.equal((await henSource.baseMatches(missing, BASE)).ok, false);
});

test('a release without the flat copy, or with two different HENs, is refused before anything is written', async t => {
  const noFlat = await staged(await temporary(t));
  await fs.rm(path.join(noFlat, henSource.HEN_FLAT_PATH));
  const before = await snapshot(noFlat);
  await assert.rejects(henSource.applyFork(noFlat, 'fork.zip',
    {extract: forkExtract(), requireRegular: regularFile, ...harness}), /Missing kaiHEN hen\/main|ENOENT/);
  assert.deepEqual(await snapshot(noFlat), before);
  const twoHens = await staged(await temporary(t));
  await fs.writeFile(path.join(twoHens, henSource.HEN_FLAT_PATH), 'another HEN');
  const was = await snapshot(twoHens);
  await assert.rejects(henSource.applyFork(twoHens, 'fork.zip',
    {extract: forkExtract(), requireRegular: regularFile, ...harness}), /two different HENs/);
  assert.deepEqual(await snapshot(twoHens), was);
});

// Each file operation in turn made to fail, before and after the first HEN is replaced:
// the tree is always the official release again, whole, and the error is an ordinary
// one, so the launcher may go on with the official HEN.
for (const [op, at, what] of [
  ['copyFile', 1, 'keeping the official HEN aside'],
  ['copyFile', 2, 'copying the fork for the first layout'],
  ['rename', 1, 'putting the fork in the first layout'],
  ['copyFile', 3, 'copying the fork for the second layout'],
  ['rename', 2, 'putting the fork in the second layout'],
]) {
  test(`a failure ${what} leaves the official release, whole`, async t => {
    const parent = await temporary(t);
    const root = await staged(parent);
    const before = await snapshot(root);
    const error = await henSource.applyFork(root, 'fork.zip',
      {extract: forkExtract(), requireRegular: regularFile, ...harness, io: failingIo(op, at)})
      .then(() => null, e => e);
    assert.ok(error, 'it did not fail');
    assert.equal(error.stagedStateUnknown, undefined);
    assert.deepEqual(await snapshot(root), before);
    assert.deepEqual((await fs.readdir(parent)).sort(), ['tree']);
  });
}

test('a copy of the fork that comes out short is caught, and the official release stays whole', async t => {
  const root = await staged(await temporary(t));
  const before = await snapshot(root);
  await assert.rejects(henSource.applyFork(root, 'fork.zip',
    {extract: forkExtract(), requireRegular: regularFile, ...harness,
      io: failingIo('copyFile', 3, {short: true})}), /not copied whole/);
  assert.deepEqual(await snapshot(root), before);
});

test('when the official HEN cannot be put back, the stage is said to be unknown', async t => {
  const root = await staged(await temporary(t));
  // (the second layout fails, and so does putting the first one back)
  let renames = 0;
  const io = {...henSource.FILE_IO, rename: async (...args) => {
    renames++;
    if (renames >= 2) throw Object.assign(Error('rename failed on cue'), {code: 'EIO'});
    return henSource.FILE_IO.rename(...args);
  }};
  const error = await henSource.applyFork(root, 'fork.zip',
    {extract: forkExtract(), requireRegular: regularFile, ...harness, io}).then(() => null, e => e);
  assert.equal(error?.stagedStateUnknown, true);
  assert.match(error.message, /could not be put back/);
});

test('a work folder that cannot be removed does not change what was done', async t => {
  const root = await staged(await temporary(t));
  const {emit, lines} = collect();
  const done = await henSource.withFork(root, 'cache', {henSource: 'nx2flow'}, {
    pinnedArchive: async () => 'fork.zip', extract: forkExtract(), requireRegular: regularFile,
    emit, ...harness, io: failingIo('rm', 1),
  });
  assert.deepEqual(done, {henSource: 'nx2flow'});
  assert.ok(lines.some(line => /^Using the nx2-flow HEN/.test(line)));
  assert.ok(!lines.some(line => /official kaiHEN HEN instead/.test(line)));
  assert.equal((await snapshot(root))[henSource.HEN_CARD_PATH], FORK_SHA256);
});

// withFork, as the launchers call it: fetch, check, replace; and say what happened.

test('asking for the official HEN leaves the staged release as it is', async t => {
  const root = await staged(await temporary(t));
  const {emit, lines} = collect();
  let fetched = 0;
  const done = await henSource.withFork(root, 'cache', {henSource: 'official'}, {
    pinnedArchive: async () => { fetched++; return 'fork.zip'; },
    extract: forkExtract(), requireRegular: regularFile, emit, ...harness,
  });
  assert.equal(done, null);
  assert.equal(fetched, 0);
  assert.deepEqual(lines, []);
  assert.deepEqual(await fs.readFile(path.join(root, henSource.HEN_CARD_PATH)), OFFICIAL);
});

test('asking for the fork fetches it once, pinned, and puts it in place', async t => {
  const root = await staged(await temporary(t));
  const cache = await temporary(t);
  const {emit, lines} = collect();
  const fetched = [];
  const done = await henSource.withFork(root, cache, {henSource: 'nx2flow'}, {
    pinnedArchive: async (cacheRoot, spec) => {
      fetched.push({cacheRoot, spec});
      const file = path.join(cacheRoot, spec.filename);
      await fs.writeFile(file, 'fork asset');
      return file;
    },
    extract: forkExtract(), requireRegular: regularFile, emit, ...harness,
  });
  assert.equal(done.henSource, 'nx2flow');
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].cacheRoot, cache);
  assert.deepEqual(fetched[0].spec, henSource.forkSpec());
  assert.ok(lines.some(line => /nx2-flow HEN/.test(line)));
  assert.deepEqual(await fs.readFile(path.join(root, henSource.HEN_CARD_PATH)), FORK);
});

test('a fork that cannot be had says so, and the official HEN is what the card gets', async t => {
  const root = await staged(await temporary(t));
  const {emit, lines} = collect();
  const done = await henSource.withFork(root, 'cache', {henSource: 'nx2flow', emit}, {
    pinnedArchive: async () => { throw Error('nx2-flow HEN download did not match its pinned SHA-256'); },
    extract: forkExtract(), requireRegular: regularFile, emit, ...harness,
  });
  assert.equal(done, null);
  assert.ok(lines.some(line => /Could not use the nx2-flow HEN/.test(line) && /pinned SHA-256/.test(line)));
  assert.deepEqual(await fs.readFile(path.join(root, henSource.HEN_CARD_PATH)), OFFICIAL);
  assert.deepEqual(await fs.readFile(path.join(root, henSource.HEN_FLAT_PATH)), OFFICIAL);
});

test('a stop while the fork is being fetched leaves the official HEN and says nothing', async t => {
  const root = await staged(await temporary(t));
  const controller = new AbortController();
  controller.abort();
  const {emit, lines} = collect();
  const done = await henSource.withFork(root, 'cache',
    {henSource: 'nx2flow', abortSignal: controller.signal}, {
      pinnedArchive: async () => { throw Object.assign(Error('stopped'), {name: 'AbortError'}); },
      extract: forkExtract(), requireRegular: regularFile, emit, ...harness,
    });
  assert.equal(done, null);
  assert.deepEqual(lines, []);
  assert.deepEqual(await fs.readFile(path.join(root, henSource.HEN_CARD_PATH)), OFFICIAL);
});

test('a failure after the first layout was replaced, put back, is the official HEN and said', async t => {
  const root = await staged(await temporary(t));
  const before = await snapshot(root);
  const {emit, lines} = collect();
  const done = await henSource.withFork(root, 'cache', {henSource: 'nx2flow'}, {
    pinnedArchive: async () => 'fork.zip', extract: forkExtract(), requireRegular: regularFile,
    emit, ...harness, io: failingIo('rename', 2),
  });
  assert.equal(done, null);
  assert.ok(lines.some(line => /Using the official kaiHEN HEN instead/.test(line)));
  assert.deepEqual(await snapshot(root), before);
});

test('a stage left unknown is thrown, not reported as the official HEN', async t => {
  const root = await staged(await temporary(t));
  const {emit, lines} = collect();
  let renames = 0;
  const io = {...henSource.FILE_IO, rename: async (...args) => {
    if (++renames >= 2) throw Object.assign(Error('rename failed on cue'), {code: 'EIO'});
    return henSource.FILE_IO.rename(...args);
  }};
  await assert.rejects(henSource.withFork(root, 'cache', {henSource: 'nx2flow'}, {
    pinnedArchive: async () => 'fork.zip', extract: forkExtract(), requireRegular: regularFile,
    emit, ...harness, io,
  }), error => error.stagedStateUnknown === true);
  assert.ok(!lines.some(line => /official kaiHEN HEN instead/.test(line)));
});

// The launchers, end to end on this point: a stage left unknown reaches the launcher's
// own staging, which removes its run folder, so nothing of it is handed to a host.
test('a stage left unknown is never handed on: each launcher removes its run folder', async t => {
  const original = henSource.withFork;
  henSource.withFork = async () => { throw Object.assign(Error('unknown on cue'), {stagedStateUnknown: true}); };
  t.after(() => { henSource.withFork = original; });
  const extract = async (_archive, destination, archiveRoot) => {
    await fs.mkdir(archiveRoot ? path.join(destination, archiveRoot) : destination, {recursive: true});
  };
  const quiet = () => {};
  const cases = [
    ['ns2jb (SmileBASIC)', support => require('./ns2jb-launch.cjs').stagePackage(support, 'kaihen.zip',
      {extract, emit: quiet}), 'ns2jb-runs'],
    ['Civilization VII', support => require('./launch.cjs').stageArchives(support,
      {source: 'source.zip', kaihen: 'kaihen.zip'}, {extract, emit: quiet}), 'runs'],
    ['Seedsow', support => require('../seedsow-kaihen/launch.cjs').stage(support,
      {source: 'source.zip', kaihen: 'kaihen.zip'}, {extract, emit: quiet, skipSetupGuard: true}), 'runs'],
  ];
  for (const [name, stage, runs] of cases) {
    const support = await temporary(t);
    await assert.rejects(stage(support), /unknown on cue/, name);
    assert.deepEqual(await fs.readdir(path.join(support, runs)), [], `${name} left its run folder`);
  }
});

test('a stop while the fork is being put in place, which then fails, says the official HEN is staged', async t => {
  const root = await staged(await temporary(t));
  const before = await snapshot(root);
  const controller = new AbortController();
  const {emit, lines} = collect();
  // (the stop comes while the second layout is being replaced, and that replacement fails)
  let renames = 0;
  const io = {...henSource.FILE_IO, rename: async (...args) => {
    if (++renames === 2) { controller.abort(); throw Object.assign(Error('rename failed on cue'), {code: 'EIO'}); }
    return henSource.FILE_IO.rename(...args);
  }};
  const done = await henSource.withFork(root, 'cache', {henSource: 'nx2flow', abortSignal: controller.signal}, {
    pinnedArchive: async () => 'fork.zip', extract: forkExtract(), requireRegular: regularFile,
    emit, ...harness, io,
  });
  assert.equal(done, null);
  assert.ok(lines.some(line => /^Stopped while putting the nx2-flow HEN in place/.test(line) &&
    /official kaiHEN HEN is staged/.test(line)), JSON.stringify(lines));
  assert.deepEqual(await snapshot(root), before);
});
