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
async function staged(root, {ro = BASE_RO, bootstrap = BASE_BOOTSTRAP} = {}) {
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

test('the fork replaces the HEN the card gets, and the official one is kept beside it', async t => {
  const root = await staged(await temporary(t));
  const done = await henSource.applyFork(root, 'fork.zip',
    {extract: forkExtract(), requireRegular: regularFile, ...harness});
  assert.equal(done.henSource, 'nx2flow');
  assert.equal(done.flatReplaced, true);
  // what the ns2jb and Seedsow hosts push, and what the Civ7 host reads
  assert.deepEqual(await fs.readFile(path.join(root, henSource.HEN_CARD_PATH)), FORK);
  assert.deepEqual(await fs.readFile(path.join(root, henSource.HEN_FLAT_PATH)), FORK);
  // the official HEN is still there to put back
  assert.deepEqual(await fs.readFile(path.join(root, `${henSource.HEN_CARD_PATH}.official`)), OFFICIAL);
  // and nothing else in the release was touched
  assert.deepEqual(await fs.readFile(path.join(root, 'sdcard/kaihen/bin/ro/main')), BASE_RO);
  assert.deepEqual(await fs.readFile(path.join(root, 'sdcard/kaihen/bin/game/main')), Buffer.from('game'));
  // the unpacked copy is not left in the tree the hosts push
  await assert.rejects(fs.lstat(path.join(root, '.nx2flow-hen')));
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
  await assert.rejects(fs.lstat(path.join(root, `${henSource.HEN_CARD_PATH}.official`)));
});

test('the base is held by digest, not by the release\'s name', async t => {
  const root = await staged(await temporary(t));
  assert.deepEqual(await henSource.baseMatches(root, BASE), {ok: true});
  const other = await staged(await temporary(t), {ro: Buffer.from('ro of another release')});
  assert.equal((await henSource.baseMatches(other, BASE)).ok, false);
  const missing = await temporary(t);
  assert.equal((await henSource.baseMatches(missing, BASE)).ok, false);
});

// withFork, as the launchers call it: fetch, check, replace; and say what happened.

function collect() {
  const lines = [];
  return {lines, emit: value => lines.push(value.message)};
}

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
