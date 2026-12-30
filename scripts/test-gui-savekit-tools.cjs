const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const {spawnSync} = require('node:child_process');
const {request, archive, archiveArgs, selectedArchiveArgs, verifyPull,
  stageFiles, stageRestoredFiles, parseListing, parseInventory, parseTitleNames,
  validRun, validMigSwitchRun, bundledCatalog, extractZip} =
  require('./gui-savekit-tools.cjs');
const {assertPreservedFiles, assertMatchingFiles, verifyBackupFiles, safeRootName} =
  require('../vendor/ns2-savekit/tools/save-delete-root.cjs');
const {listApplications} = require('../vendor/ns2-savekit/tools/list-apps.cjs');
const {listSystem} = require('../vendor/ns2-savekit/overlay/engine/switch2/ro/ncm.cjs');
const saveTree = require('../vendor/ns2-savekit/tools/lib/save-tree.cjs');

async function loadSaveFilesystem() {
  const source = await fs.readFile(path.join(__dirname,
    '../vendor/ns2-savekit/overlay/engine/switch2/app/filesystem.cjs'), 'utf8');
  const patched = {exports: {}};
  vm.runInNewContext(source, {module: patched, Buffer, require: name => {
    if (name === 'node:crypto') return crypto;
    if (name === './session.cjs') return {live: {}, check: (condition, message) => {
      if (!condition) throw Error(message);
    }};
    if (name === './domain.cjs' || name === './hash-code.json') return {};
    if (name === '../../shared/ipc.cjs')
      return require('../vendor/ns2-savekit/overlay/engine/shared/ipc.cjs');
    throw Error('Unexpected native dependency: ' + name);
  }});
  return patched.exports;
}

test('save traversal rejects directory names that could escape an export', async () => {
  const api = {list: async () => [{name: '..', type: saveTree.DIRECTORY, size: 0}]};
  await assert.rejects(saveTree.walk({}, '/', api, {file: async () => {}}), /unsafe file name/);
});

test('save traversal accepts 791-byte paths and rejects paths over the native limit', async () => {
  const deep = '/' + ['a'.repeat(250), 'b'.repeat(250), 'c'.repeat(250)].join('/');
  const accepted = saveTree.join(deep, 'd'.repeat(37));
  assert.equal(Buffer.byteLength(accepted), 791);
  const overlong = '/' + Array.from({length: 8}, () => 'a'.repeat(250)).join('/');
  let opened = false;
  const api = {list: async () => [{name: 'b'.repeat(40), type: saveTree.FILE, size: 0}],
    open: async () => {opened = true;}};
  await assert.rejects(saveTree.walk({}, overlong, api,
    {file: async () => {opened = true;}}), /2047 bytes/);
  assert.equal(opened, false);
});

test('native SaveKit paths retain the short descriptor and expand for deep backups', async () => {
  const native = await loadSaveFilesystem();
  const short = native.pathBuffer('/short');
  assert.equal(short.size, 0x301);
  assert.equal(short.buffer.length, 0x304);
  const deep = native.pathBuffer('/' + 'x'.repeat(790));
  assert.equal(deep.size, 0x600);
  assert.equal(deep.buffer.length, 0x603);
  const packet = native.pathPacket(8, Buffer.alloc(4), 0x12000, deep.size);
  assert.equal(packet.readUInt32LE(8) >>> 16, 0x600);
  assert.throws(() => native.pathBuffer('/' + 'x'.repeat(2047)),
    /Invalid filesystem path/);
});

test('remote Balatro backup walks nested .lovegame files through expanded native paths', async t => {
  const native = await loadSaveFilesystem();
  const backup = await fs.mkdtemp(path.join(os.tmpdir(), 'mac2jb-balatro-pull-'));
  t.after(() => fs.rm(backup, {recursive: true, force: true}));
  const deep = '/.lovegame/' + ['a'.repeat(250), 'b'.repeat(250), 'c'.repeat(250)].join('/');
  const payload = deep + '/payload.lua';
  const files = new Map([
    ['/.lovegame/main.lua', Buffer.from('return true')],
    [payload, Buffer.from('return "nested"')]
  ]);
  const directories = new Map([
    ['/', [{name: '.lovegame', type: saveTree.DIRECTORY}]],
    ['/.lovegame', [{name: 'main.lua', type: saveTree.FILE},
      {name: 'a'.repeat(250), type: saveTree.DIRECTORY}]],
    ['/.lovegame/' + 'a'.repeat(250), [{name: 'b'.repeat(250), type: saveTree.DIRECTORY}]],
    ['/.lovegame/' + ['a'.repeat(250), 'b'.repeat(250)].join('/'),
      [{name: 'c'.repeat(250), type: saveTree.DIRECTORY}]],
    [deep, [{name: 'payload.lua', type: saveTree.FILE}]]
  ]);
  const visited = [];
  const api = {
    list: async (_, directory) => {
      native.pathBuffer(directory);
      return directories.get(directory) || [];
    },
    open: async (_, name) => {
      const descriptor = native.pathBuffer(name);
      visited.push({name, size: descriptor.size});
      return {name};
    },
    size: opened => files.get(opened.name).length,
    read: (opened, offset, size) => files.get(opened.name).subarray(offset, offset + size),
    close: async () => {}
  };
  await saveTree.walk({}, '/', api, {
    directory: full => fs.mkdir(path.join(backup, full), {recursive: true}),
    file: async full => {
      const opened = await api.open(null, full);
      const bytes = await api.read(opened, 0, await api.size(opened));
      await fs.writeFile(path.join(backup, full), bytes);
      await api.close(opened);
    }
  });
  assert.deepEqual(visited, [
    {name: '/.lovegame/main.lua', size: 0x301},
    {name: payload, size: 0x600}
  ]);
  for (const [name, expected] of files)
    assert.deepEqual(await fs.readFile(path.join(backup, name)), expected);
});

test('title names require a confirmed cleanup and stay within the title inventory', () => {
  const title = '010012900d38a000';
  const sentinel = value => 'Getting games list..\nMAC2JB_TITLE_NAMES ' + JSON.stringify(value) + '\n';
  assert.deepEqual(parseTitleNames(sentinel({cleanupConfirmed: true,
    titles: [{titleId: title, name: 'Nora Princess 2'}]}), [title]),
  {[title]: 'Nora Princess 2'});
  assert.deepEqual(parseTitleNames(sentinel({cleanupConfirmed: true, titles: []}), [title]), {});
  assert.throws(() => parseTitleNames('Getting games list..\n', [title]), /did not confirm/);
  assert.throws(() => parseTitleNames(sentinel({cleanupConfirmed: false, titles: []}), [title]),
    /did not confirm/);
  assert.throws(() => parseTitleNames(sentinel({cleanupConfirmed: true,
    titles: [{titleId: '0'.repeat(16), name: 'Foreign'}]}), [title]), /invalid game label/);
  assert.throws(() => parseTitleNames(sentinel({cleanupConfirmed: true,
    titles: [{titleId: title, name: 'Bad\nname'}]}), [title]), /invalid game label/);
  assert.throws(() => parseTitleNames(sentinel({cleanupConfirmed: true,
    titles: [{titleId: title, name: 'Bad\u202eName'}]}), [title]), /invalid game label/);
});

function listed(ids, total = ids.length) {
  return {total, written: ids.length, complete: total === ids.length,
    keys: ids.map(id => ({id: '0x' + id}))};
}

test('title inventory combines internal, SD and game-card applications', async () => {
  const calls = [];
  const replies = new Map([
    [4, listed(['010012900d38a000'])],
    [5, listed(['010042d022aea000', '010012900d38a000'])],
    [2, listed(['0100ee5021c9e000', '01005eb012fe2000'])]
  ]);
  const inventory = await listApplications({request: async command => {
    calls.push(command);
    return replies.get(command.storage);
  }}, 9);
  assert.deepEqual(calls.map(call => call.storage), [4, 5, 2]);
  assert.ok(calls.every(call => call.command === 'root-native-ncm-list-system' &&
    call.handle === 9 && call.metaType === 0x80 && call.installType === 0));
  assert.deepEqual(inventory.titles, ['0x010012900d38a000', '0x010042d022aea000',
    '0x01005eb012fe2000', '0x0100ee5021c9e000']);
  assert.deepEqual(inventory.inactive, []);
});

test('title inventory tolerates only matching inactive SD and game-card databases', async () => {
  const inventory = await listApplications({request: async command => {
    if (command.storage === 4) return listed(['010012900d38a000']);
    throw Error('NCM metadata database ' + command.storage + ' open failed: 0x' +
      (command.storage === 5 ? '21005' : '20a05'));
  }}, 9);
  assert.deepEqual(inventory.titles, ['0x010012900d38a000']);
  assert.deepEqual(inventory.inactive, ['SdCard', 'GameCard']);
  for (const message of ['NCM metadata database 5 open failed: 0x12345',
    'NCM metadata database 5 open failed: 0x20a05',
    'Memory request timed out; it was not replayed']) {
    await assert.rejects(listApplications({request: async command => {
      if (command.storage === 4) return listed([]);
      throw Error(message);
    }}, 9), error => error.message === message);
  }
});

test('title inventory rejects truncated metadata and deduplicates versions', async () => {
  await assert.rejects(listApplications({request: async command =>
    command.storage === 4 ? listed(['010012900d38a000'], 1025) : listed([])}, 9),
  /incomplete/);
  const inventory = await listApplications({request: async command =>
    command.storage === 4 ? listed(['010012900d38a000', '010012900d38a000']) : listed([])}, 9);
  assert.deepEqual(inventory.titles, ['0x010012900d38a000']);
  assert.equal(inventory.counts[0].records, 2);
});

test('NCM open errors preserve the canonical result for inactive storage handling', async () => {
  const context = {s: {handles: new Set([9]), threads: new Set(),
    ipc: async () => ({result: 0x20a05, canonicalResult: 0x20a05})},
  live: {}, save: async () => {}};
  await assert.rejects(listSystem(context, {handle: 9, storage: 2, metaType: 0x80},
    {services: [{name: 'ncm', handle: 9}]}),
  /NCM metadata database 2 open failed: 0x20a05/);
});

test('developer requests keep title, account and archive parameters bounded', () => {
  const titleId = '010012900d38a000', uid = 'a'.repeat(32);
  assert.deepEqual(request({action: 'backup', titleId, uid}),
    {action: 'backup', titleId, uid, archive: {space: 1, type: 1, rank: 0,
      index: 0, staticId: 0}, archiveSelection: {space: 1, type: 1, rank: 0,
      index: 0, staticId: 0}, all: false});
  assert.deepEqual(archiveArgs(archive({space: 4, type: 3, rank: 1, index: 4})),
    ['--space', '4', '--type', '3', '--rank', '1', '--index', '4', '--static-id', '0']);
  assert.equal(request({action: 'write', titleId: '01002eb00ce48000', uid,
    sourceFolder: '/tmp/nora1', allowReplace: true}).titleId, '01002eb00ce48000');
  assert.equal(request({action: 'write', titleId: '0400f5802371e000', uid,
    sourceFolder: '/tmp/elden-ring'}).titleId, '0400f5802371e000');
  assert.throws(() => request({action: 'backup', titleId, uid: 'zz'}), /account ID/);
  const sweep = request({action: 'backup', titleId, uid, all: true});
  assert.deepEqual(sweep.archiveSelection, {});
  assert.deepEqual(selectedArchiveArgs(sweep.archiveSelection, true), []);
  const narrowed = request({action: 'inspect', titleId, uid, all: true,
    archive: {space: 1, type: 1}});
  assert.deepEqual(selectedArchiveArgs(narrowed.archiveSelection, true),
    ['--space', '1', '--type', '1']);
  assert.deepEqual(selectedArchiveArgs(narrowed.archive, false),
    ['--space', '1', '--type', '1', '--rank', '0', '--index', '0', '--static-id', '0']);
  assert.throws(() => request({action: 'backup', titleId, uid, archive: {rank: 2}}), /rank/);
  assert.throws(() => request({action: 'write', titleId, uid, sourceFolder: 'relative'}), /absolute/);
  assert.equal(request({action: 'write', titleId, uid, sourceFolder: '/tmp/demo',
    allowReplace: true}).allowReplace, true);
  assert.equal(request({action: 'write', titleId, uid, sourceFolder: '/tmp/demo'}).allowReplace,
    false);
  assert.throws(() => request({action: 'write', titleId: '0100cd801ce5e000', uid,
    sourceFolder: '/tmp/balatro', allowReplace: true, noBackup: true}), /Unknown field/);
  assert.throws(() => request({action: 'delete', titleId, uid,
    fileName: 'save.dat'}), /Confirm/);
  assert.throws(() => request({action: 'delete', titleId, uid,
    fileName: '../save.dat', confirmDelete: true}), /save root/);
  assert.throws(() => request({action: 'delete', titleId, uid,
    fileName: 'save\n.dat', confirmDelete: true}), /save root/);
  assert.equal(request({action: 'delete', titleId, uid,
    fileName: 'save.dat', confirmDelete: true}).fileName, 'save.dat');
  assert.throws(() => request({action: 'inspect', titleId, uid, arbitrary: true}), /Unknown field/);
  assert.deepEqual(request({action: 'inventory'}), {action: 'inventory'});
  assert.deepEqual(request({action: 'restore', titleId: '0100c9100b06a000', uid,
    sourceFolder: '/tmp/backup', confirmRestore: true}).archive,
  {space: 1, type: 1, rank: 0, index: 0, staticId: 0});
  assert.throws(() => request({action: 'restore', titleId, uid,
    sourceFolder: '/tmp/backup'}), /Confirm/);
  assert.throws(() => request({action: 'restore', titleId, uid,
    sourceFolder: '/tmp/backup', confirmRestore: true, archive: {rank: 1}}), /rank 0/);
});

test('an arbitrary title reaches backup verification in the staged writer', async t => {
  const titleId = '0400f5802371e000';
  const uid = 'a'.repeat(32);
  assert.equal(request({action: 'write', titleId, uid, sourceFolder: '/tmp/nora1'}).titleId,
    titleId);

  const run = await fs.mkdtemp(path.join(os.tmpdir(), 'mac2jb-savekit-title-'));
  t.after(() => fs.rm(run, {recursive: true, force: true}));
  const engine = path.join(run, 'switch2');
  const app = path.join(engine, 'app');
  const root = path.join(engine, 'ro/root');
  const backup = path.join(run, 'backup');
  await Promise.all([fs.mkdir(app, {recursive: true}), fs.mkdir(root, {recursive: true}),
    fs.mkdir(backup)]);
  await Promise.all([
    fs.writeFile(path.join(engine, 'current-acquisition.json'), JSON.stringify({session: 'test',
      socketPath: path.join(run, 'missing-memory.sock')})),
    fs.writeFile(path.join(root, 'current-root.json'), JSON.stringify({session: 'test',
      pid: 1, rootHandle: 1})),
    fs.writeFile(path.join(app, 'session.cjs'), 'module.exports = {}'),
    fs.writeFile(path.join(app, 'filesystem.cjs'), 'module.exports = {}'),
    fs.writeFile(path.join(app, 'domain.cjs'), 'module.exports = {}'),
    fs.writeFile(path.join(backup, 'manifest.json'), '{}'),
    fs.writeFile(path.join(run, 'staged.dat'), 'test')
  ]);
  const staged = path.join(run, 'staged.dat');
  const manifest = path.join(run, 'write.json');
  await fs.writeFile(manifest, JSON.stringify({files: [{path: '/nora_01.dat',
    local: staged, replace: true}]}));
  const writer = path.join(__dirname, '../vendor/ns2-savekit/tools/save-write-stage.cjs');
  const invoke = id => spawnSync(process.execPath,
    [writer, run, id, uid, backup, manifest], {encoding: 'utf8'});
  for (const id of [titleId, '0100000000000000']) {
    const result = invoke(id);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /The backup does not prove the selected title/);
  }
  const unbacked = spawnSync(process.execPath,
    [writer, run, '0100cd801ce5e000', uid, backup, manifest, '--no-backup'],
    {encoding: 'utf8'});
  assert.equal(unbacked.status, 1);
  assert.match(unbacked.stderr, /A verified backup is required before writing/);
  assert.match(unbacked.stdout, /save write did not start/);
  const bytes = Buffer.from('test');
  const entry = {path: '/nora_01.dat', size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex')};
  const upstream = {archive: 'space=User type=Account rank=0 index=0 uid=' + uid.slice(0, 16),
    programId: titleId, uid, space: 1, type: 1, rank: 0, index: 0,
    files: 1, bytes: bytes.length, partial: false, failed: [], entries: [entry]};
  await fs.writeFile(path.join(backup, 'nora_01.dat'), bytes);
  await fs.writeFile(path.join(backup, 'manifest.json'), JSON.stringify(upstream));
  assert.match(invoke(titleId).stderr, /ENOENT.*missing-memory\.sock/);
  const legacy = {titleId, selection: {space: 1, type: 1, rank: 0,
    index: 0, staticId: 0, uid}, archive: upstream.archive, files: 1,
  entries: [entry]};
  await fs.writeFile(path.join(backup, 'manifest.json'), JSON.stringify(legacy));
  assert.match(invoke(titleId).stderr, /ENOENT.*missing-memory\.sock/);
  await fs.writeFile(path.join(backup, 'manifest.json'), JSON.stringify({...upstream,
    archive: 'space=User type=Account rank=0 index=0 uid=bbbbbbbbbbbbbbbb'}));
  assert.match(invoke(titleId).stderr, /The backup does not prove the selected title/);
});

test('pulled manifests are hash-verified and reject path traversal', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'mac2jb-savekit-pull-'));
  t.after(() => fs.rm(folder, {recursive: true, force: true}));
  const bytes = Buffer.from('save content');
  await fs.writeFile(path.join(folder, 'save.dat'), bytes);
  const good = {titleId: '010012900d38a000',
    archive: 'space=User type=Account rank=0 index=0 uid=' + 'a'.repeat(16),
    selection: {space: 1, type: 1, rank: 0, index: 0, staticId: 0, uid: 'a'.repeat(32)},
    files: 1, bytes: bytes.length,
    entries: [{path: '/save.dat', size: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex')}]};
  await fs.writeFile(path.join(folder, 'manifest.json'), JSON.stringify(good));
  assert.deepEqual((await verifyPull(folder, {titleId: good.titleId, uid: 'a'.repeat(32),
    selection: {space: 1, type: 1, rank: 0, index: 0, staticId: 0}})).entries, good.entries);
  const compatible = {...good, programId: good.titleId,
    uid: good.selection.uid, space: 1, type: 1, rank: 0, index: 0};
  await fs.writeFile(path.join(folder, 'manifest.json'), JSON.stringify(compatible));
  await verifyPull(folder);
  const upstream = {archive: good.archive, programId: good.titleId,
    uid: good.selection.uid, space: 1, type: 1, rank: 0, index: 0,
    files: good.files, bytes: good.bytes, partial: false, failed: [],
    entries: good.entries};
  await fs.writeFile(path.join(folder, 'manifest.json'), JSON.stringify(upstream));
  const verified = await verifyPull(folder, {titleId: good.titleId, uid: good.selection.uid,
    selection: good.selection});
  assert.equal(verified.titleId, good.titleId);
  assert.deepEqual(verified.selection, good.selection);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(folder, 'manifest.json'), 'utf8')),
    upstream);
  await assert.rejects(verifyPull(folder, {selection: {...good.selection, staticId: 7}}),
    /selected staticId/);
  const trusted = await verifyPull(folder, {selection: {...good.selection, staticId: 7},
    trustedStaticId: 7});
  assert.equal(trusted.selection.staticId, 7);
  for (const change of [{programId: '010042d022aea000'}, {uid: 'b'.repeat(32)}, {type: 3}]) {
    await fs.writeFile(path.join(folder, 'manifest.json'),
      JSON.stringify({...compatible, ...change}));
    await assert.rejects(verifyPull(folder), /conflicting/);
  }
  await fs.writeFile(path.join(folder, 'manifest.json'), JSON.stringify(good));
  await assert.rejects(verifyPull(folder, {titleId: '010042d022aea000'}), /program ID/);
  await assert.rejects(verifyPull(folder, {selection: {type: 3}}), /selected type/);
  await fs.writeFile(path.join(folder, 'manifest.json'), JSON.stringify({...good,
    partial: true, failed: [{path: '/missing.dat'}]}));
  await assert.rejects(verifyPull(folder), /incomplete manifest/);
  await fs.writeFile(path.join(folder, 'manifest.json'), JSON.stringify(good));
  await fs.writeFile(path.join(folder, 'save.dat'), 'changed');
  await assert.rejects(verifyPull(folder), /invalid file|SHA-256/);
  await fs.writeFile(path.join(folder, 'manifest.json'), JSON.stringify({...good,
    entries: [{...good.entries[0], path: '/../save.dat'}]}));
  await assert.rejects(verifyPull(folder), /unsafe path/);
});

test('save inventory accepts archive identities and rejects malformed records', () => {
  const entry = {id: '123', applicationId: '0x010012900d38a000', uid: 'a'.repeat(32),
    space: 1, type: 1, rank: 0, index: 0, size: '1536'};
  const report = {rootPid: 1, spaces: {1: {error: null}}, entries: [entry]};
  assert.deepEqual(parseInventory(report), {entries: [{id: '123', titleId: '010012900d38a000',
    uid: 'a'.repeat(32), space: 1, type: 1, rank: 0, index: 0, size: '1536'}], failedSpaces: 0});
  assert.throws(() => parseInventory({...report, entries: [{...entry, uid: '../bad'}]}),
    /invalid record/);
  assert.throws(() => parseInventory({...report, rootPid: 2}), /incomplete/);
});

test('restore staging preserves nested paths and rejects a changed backup', async t => {
  const source = await fs.mkdtemp(path.join(os.tmpdir(), 'mac2jb-savekit-restore-'));
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'mac2jb-savekit-stage-'));
  const changedStage = await fs.mkdtemp(path.join(os.tmpdir(), 'mac2jb-savekit-stage-'));
  t.after(async () => {
    await fs.rm(source, {recursive: true, force: true});
    await fs.rm(stage, {recursive: true, force: true});
    await fs.rm(changedStage, {recursive: true, force: true});
  });
  await fs.mkdir(path.join(source, 'debug/lua'), {recursive: true});
  await fs.writeFile(path.join(source, 'debug/lua/index.lua'), 'return 1');
  const digest = crypto.createHash('sha256').update('return 1').digest('hex');
  const manifest = {entries: [{path: '/debug/lua/index.lua', size: 8, sha256: digest}]};
  const files = await stageRestoredFiles(source, stage, manifest);
  assert.equal(files[0].path, '/debug/lua/index.lua');
  assert.equal(await fs.readFile(files[0].local, 'utf8'), 'return 1');
  await fs.writeFile(path.join(source, 'debug/lua/index.lua'), 'return 2');
  await assert.rejects(stageRestoredFiles(source, changedStage, manifest),
    /changed while preparing/);
});

test('delete verification catches changed, missing and newly added save files', () => {
  const before = [
    {path: '/selected.dat', size: 3, sha256: 'a'.repeat(64)},
    {path: '/profile.dat', size: 5, sha256: 'b'.repeat(64)},
    {path: '/nested/state.bin', size: 7, sha256: 'c'.repeat(64)}
  ];
  assertPreservedFiles(before, before.slice(1), '/selected.dat');
  assert.throws(() => assertPreservedFiles(before,
    [{...before[1], sha256: 'd'.repeat(64)}, before[2]], '/selected.dat'),
  /Another save file changed/);
  assert.throws(() => assertPreservedFiles(before, [before[1]], '/selected.dat'),
    /Other save files changed/);
  assert.throws(() => assertPreservedFiles(before,
    [...before.slice(1), {path: '/new.dat', size: 1, sha256: 'e'.repeat(64)}],
    '/selected.dat'), /Other save files changed/);
  assert.throws(() => assertPreservedFiles(before, before, '/selected.dat'),
    /still present/);
  assert.equal(safeRootName('save\r.dat'), false);
});

test('delete preflight requires a complete and unchanged backup', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'mac2jb-savekit-delete-'));
  t.after(() => fs.rm(folder, {recursive: true, force: true}));
  await fs.writeFile(path.join(folder, 'save.dat'), 'original');
  const entry = {path: '/save.dat', size: 8,
    sha256: crypto.createHash('sha256').update('original').digest('hex')};
  const valid = {files: 1, bytes: 8, partial: false, failed: [], entries: [entry]};
  await verifyBackupFiles(folder, valid);
  await assert.rejects(verifyBackupFiles(folder, {...valid, partial: true}), /partial or incomplete/);
  await assert.rejects(verifyBackupFiles(folder, {...valid, failed: ['/other.dat']}),
    /partial or incomplete/);
  await assert.rejects(verifyBackupFiles(folder, {...valid, files: 2}), /partial or incomplete/);
  await assert.rejects(verifyBackupFiles(folder, {...valid, entries: [entry, entry], files: 2}),
    /invalid file/);
  await fs.writeFile(path.join(folder, 'save.dat'), 'modified');
  await assert.rejects(verifyBackupFiles(folder, valid), /SHA-256 verification/);
});

test('delete preflight compares every live save file before mutation', () => {
  const before = [
    {path: '/selected.dat', size: 3, sha256: 'a'.repeat(64)},
    {path: '/other.dat', size: 5, sha256: 'b'.repeat(64)}
  ];
  assertMatchingFiles(before, before.slice().reverse());
  assert.throws(() => assertMatchingFiles(before, before.slice(0, 1)), /file list differs/);
  assert.throws(() => assertMatchingFiles(before,
    [before[0], {...before[1], sha256: 'c'.repeat(64)}]), /live save differs/);
  assert.throws(() => assertMatchingFiles(before,
    [before[0], {path: '/new.dat', size: 5, sha256: 'b'.repeat(64)}]), /live save differs/);
});

test('a full archive listing keeps each file associated with its archive', () => {
  const output = 'archive space=User type=Account rank=0 index=0 uid=aaaaaaaaaaaaaaaa\n' +
    '        3  /data.bin\nlisted 1 files, 3 bytes (read-only, nothing written)\n' +
    'archive space=User type=Device rank=1 index=0 uid=0000000000000000\n' +
    '    <dir>  /settings/\n        5  /settings/data.bin\n' +
    'listed 1 files, 5 bytes (read-only, nothing written)\n';
  const listing = parseListing(output, true);
  assert.equal(listing.archives.length, 2);
  assert.equal(listing.files, 2);
  assert.equal(listing.bytes, 8);
  assert.equal(listing.entries[0].archive, listing.archives[0].archive);
  assert.equal(listing.entries[2].archive, listing.archives[1].archive);
  assert.throws(() => parseListing('archive space=User type=Account\n', true),
    /no complete archive listing/);
});

test('local write staging preserves nested saves and excludes Finder metadata', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'mac2jb-savekit-source-'));
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'mac2jb-savekit-stage-'));
  t.after(async () => {
    await fs.rm(folder, {recursive: true, force: true});
    await fs.rm(stage, {recursive: true, force: true});
  });
  await fs.writeFile(path.join(folder, 'game save.dat'), 'original');
  await fs.writeFile(path.join(folder, '.DS_Store'), 'metadata');
  await fs.writeFile(path.join(folder, '.nx_save_meta.bin'), 'metadata');
  const files = await stageFiles(folder, stage);
  assert.equal(files.length, 1);
  assert.equal(files[0].name, 'game save.dat');
  await fs.writeFile(path.join(folder, 'game save.dat'), 'changed');
  assert.equal(await fs.readFile(files[0].path, 'utf8'), 'original');
  await fs.rm(files[0].path);
  await fs.mkdir(path.join(folder, '.lovegame/bl'), {recursive: true});
  await fs.writeFile(path.join(folder, '.lovegame/bl/app.lua'), 'return true');
  await fs.writeFile(path.join(folder, '.lovegame/.DS_Store'), 'metadata');
  await fs.mkdir(path.join(folder, '.Gravity Circuit/gc'), {recursive: true});
  await fs.writeFile(path.join(folder, '.Gravity Circuit/main.lua'), 'return "gravity"');
  await fs.writeFile(path.join(folder, '.Gravity Circuit/gc/offsets.lua'), 'return {}');
  await fs.writeFile(path.join(folder, '.Gravity Circuit/._main.lua'), 'metadata');
  const nestedStage = await fs.mkdtemp(path.join(os.tmpdir(), 'mac2jb-savekit-stage-'));
  t.after(() => fs.rm(nestedStage, {recursive: true, force: true}));
  const nested = await stageFiles(folder, nestedStage);
  assert.deepEqual(new Set(nested.map(file => file.name)), new Set([
    '.Gravity Circuit/gc/offsets.lua', '.Gravity Circuit/main.lua',
    '.lovegame/bl/app.lua', 'game save.dat'
  ]));
  assert.equal(await fs.readFile(path.join(nestedStage, '.lovegame/bl/app.lua'), 'utf8'),
    'return true');
  assert.equal(await fs.readFile(path.join(nestedStage, '.Gravity Circuit/main.lua'), 'utf8'),
    'return "gravity"');
  await fs.symlink(path.join(folder, 'game save.dat'), path.join(folder, '.lovegame/bl/link.lua'));
  const rejectStage = await fs.mkdtemp(path.join(os.tmpdir(), 'mac2jb-savekit-stage-'));
  t.after(() => fs.rm(rejectStage, {recursive: true, force: true}));
  await assert.rejects(stageFiles(folder, rejectStage), /symbolic link/);
});

const migRoot = path.join(__dirname, '../integrations/cv7sw2-migswitch');
const migUpstream = path.join(migRoot, 'upstream');
const migProvenance = require(path.join(migRoot, 'provenance.json'));

async function buildMigSwitchRun(t) {
  const run = await fs.mkdtemp(path.join(os.tmpdir(), 'mac2jb-migswitch-run-'));
  t.after(() => fs.rm(run, {recursive: true, force: true}));
  for (const name of ['switch2', 'shared'])
    await fs.cp(path.join(migUpstream, 'engine', name), path.join(run, name), {recursive: true});
  await fs.writeFile(path.join(run, 'result.json'), JSON.stringify({
    platform: 2, target: migProvenance.target, sourceSha256: migProvenance.sourceSha256,
    verified: true, rpc: {mode: 'held', state: 'listening'},
    fs: {verified: true, restored: true, retainedEndpoint: {ready: true}}
  }));
  const session = 'migtest';
  await fs.writeFile(path.join(run, 'switch2', 'current-acquisition.json'),
    JSON.stringify({session, socketPath: '127.0.0.1:50505'}));
  await fs.mkdir(path.join(run, 'switch2', 'ro', 'root'), {recursive: true});
  await fs.writeFile(path.join(run, 'switch2', 'ro', 'root', 'current-root.json'),
    JSON.stringify({session, pid: 1, rootHandle: 12345}));
  return run;
}

test('savekit accepts a verified held cv7sw2-migswitch fsp-srv run', async t => {
  const run = await buildMigSwitchRun(t);
  await assert.doesNotReject(validMigSwitchRun(run));
});

test('savekit rejects a cv7sw2-migswitch run that is not a held, listening session', async t => {
  const run = await buildMigSwitchRun(t);
  const result = JSON.parse(await fs.readFile(path.join(run, 'result.json'), 'utf8'));
  result.rpc.state = 'closed';
  await fs.writeFile(path.join(run, 'result.json'), JSON.stringify(result));
  await assert.rejects(validMigSwitchRun(run), /verified held fsp-srv session/);
});

test('savekit rejects a cv7sw2-migswitch run whose promoted root is not pid 1', async t => {
  const run = await buildMigSwitchRun(t);
  await fs.writeFile(path.join(run, 'switch2', 'ro', 'root', 'current-root.json'),
    JSON.stringify({session: 'migtest', pid: 2, rootHandle: 12345}));
  await assert.rejects(validMigSwitchRun(run), /promoted fsp-srv root/);
});

test('savekit rejects a cv7sw2-migswitch run with tampered engine code', async t => {
  const run = await buildMigSwitchRun(t);
  await fs.appendFile(path.join(run, 'switch2', 'app', 'session.cjs'), '\n// tampered\n');
  await assert.rejects(validMigSwitchRun(run), /engine code changed/);
});

test('savekit rejects an unexpected extra engine module in a cv7sw2-migswitch run', async t => {
  const run = await buildMigSwitchRun(t);
  await fs.writeFile(path.join(run, 'switch2', 'app', 'injected.cjs'), 'module.exports = {};');
  await assert.rejects(validMigSwitchRun(run), /unexpected engine code/);
});

test('savekit validRun accepts a migswitch run under the bundled engine runs folder', async t => {
  const runsDir = path.join(migUpstream, 'engine', 'runs');
  await fs.mkdir(runsDir, {recursive: true});
  const run = await fs.mkdtemp(path.join(runsDir, 'switch2-'));
  t.after(() => fs.rm(run, {recursive: true, force: true}));
  for (const name of ['switch2', 'shared'])
    await fs.cp(path.join(migUpstream, 'engine', name), path.join(run, name), {recursive: true});
  await fs.writeFile(path.join(run, 'result.json'), JSON.stringify({
    platform: 2, target: migProvenance.target, sourceSha256: migProvenance.sourceSha256,
    verified: true, rpc: {mode: 'held', state: 'listening'},
    fs: {verified: true, restored: true, retainedEndpoint: {ready: true}}
  }));
  await fs.writeFile(path.join(run, 'switch2', 'current-acquisition.json'),
    JSON.stringify({session: 'migtest', socketPath: '127.0.0.1:50505'}));
  await fs.mkdir(path.join(run, 'switch2', 'ro', 'root'), {recursive: true});
  await fs.writeFile(path.join(run, 'switch2', 'ro', 'root', 'current-root.json'),
    JSON.stringify({session: 'migtest', pid: 1, rootHandle: 12345}));
  assert.equal(await validRun(run), await fs.realpath(run));
});

test('bundled-list and bundled-write requests validate their fields', () => {
  assert.deepEqual(request({action: 'bundled-list'}), {action: 'bundled-list'});
  assert.deepEqual(request({action: 'bundled-write', bundledId: 'artemis-seedsow', uid: '1'.repeat(32)}),
    {action: 'bundled-write', bundledId: 'artemis-seedsow', uid: '1'.repeat(32)});
  assert.throws(() => request({action: 'bundled-write', uid: '1'.repeat(32)}), /bundled save/);
  assert.throws(() => request({action: 'bundled-write', bundledId: 'bad/id', uid: '1'.repeat(32)}), /bundled save/);
  assert.throws(() => request({action: 'bundled-write', bundledId: 'balatro', uid: 'nope'}), /account/);
  assert.throws(() => request({action: 'bundled-write', bundledId: 'balatro', uid: '1'.repeat(32),
    titleId: '0'.repeat(16)}), /Unknown field/);
});

test('bundled catalog exposes the Artemis and bedROP saves with pinned hashes', async () => {
  const catalog = await bundledCatalog();
  assert.deepEqual(catalog.map(entry => entry.id).sort(),
    ['artemis-hamidashi', 'artemis-nora1', 'artemis-nora2', 'artemis-seedsow', 'bedrop']);
  const titles = Object.fromEntries(catalog.map(entry => [entry.id, entry.titleId]));
  assert.equal(titles['artemis-seedsow'], '010042d022aea000');
  assert.equal(titles['artemis-nora2'], '010012900d38a000');
  assert.equal(titles['artemis-hamidashi'], '0100848014154000');
  assert.equal(titles['artemis-nora1'], '01002eb00ce48000');
  assert.equal(titles['bedrop'], '0100d71004694000');
  for (const entry of catalog) {
    assert.match(entry.sha256, /^[a-f0-9]{64}$/);
    const hash = crypto.createHash('sha256');
    hash.update(await fs.readFile(entry.zip));
    assert.equal(hash.digest('hex'), entry.sha256, entry.id);
  }
});

test('the bedROP save unpacks to the Minecraft world path under the save root', async () => {
  const catalog = await bundledCatalog();
  const bedrop = catalog.find(entry => entry.id === 'bedrop');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bedrop-extract-'));
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'bedrop-stage-'));
  try {
    await extractZip(bedrop.zip, directory);
    const files = await stageFiles(directory, stage);
    assert.ok(files.some(file => file.name ===
      'games/com.mojang/minecraftWorlds/j6v99CeJUKE=/level.dat'), 'world level.dat missing');
    assert.ok(files.every(file => file.name.startsWith('games/com.mojang/minecraftWorlds/')));
  } finally {
    await fs.rm(directory, {recursive: true, force: true});
    await fs.rm(stage, {recursive: true, force: true});
  }
});

test('bundled save zips unpack to writable save files under the project', async () => {
  const [entry] = await bundledCatalog();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bundled-extract-'));
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'bundled-stage-'));
  try {
    await extractZip(entry.zip, directory);
    const files = await stageFiles(directory, stage);
    assert.ok(files.length > 0);
    assert.ok(files.every(file => !file.name.startsWith('/') && !file.name.includes('..')));
  } finally {
    await fs.rm(directory, {recursive: true, force: true});
    await fs.rm(stage, {recursive: true, force: true});
  }
});
