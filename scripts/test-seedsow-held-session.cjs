'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');

const noraTitle = '010012900d38a000';
const otherTitle = '0100b4b00f9f6000';
const account = 'a'.repeat(32);

function fixture(t, mode = '--seedsow-save', options = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mac2jb-seedsow-held-')));
  const scripts = path.join(root, 'scripts');
  const host = path.join(root, 'vendor/ns2-savekit-host-fixture');
  const run = path.join(host, 'runs/switch2-test');
  const exportPath = path.join(root, 'savekit-exports/nora-fixture');
  fs.mkdirSync(scripts, {recursive: true});
  fs.mkdirSync(run, {recursive: true, mode: 0o700});
  fs.mkdirSync(exportPath, {recursive: true, mode: 0o700});

  for (const name of ['gui-host.cjs', 'usb-controllers.cjs', 'gui-session.cjs', 'homebrew-reentry.cjs'])
    fs.copyFileSync(path.join(__dirname, name), path.join(scripts, name));
  fs.writeFileSync(path.join(scripts, 'host-profiles.cjs'), `
    const profile = {id: ${JSON.stringify(options.hostId || 'kurumuz')}, supportsHeldRPC: true,
      supportsSaveKit: true,
      startPort: 39380, startArgumentCount: 5};
    exports.selectedProfile = () => profile;
    exports.profileById = () => profile;
    exports.profiles = [profile];
    exports.incompatibleLegacyStartHint = () => false;
    exports.validStartCommand = () => true;
  `);
  fs.writeFileSync(path.join(scripts, 'prepare-seedsow-host.cjs'), `
    const path = require('node:path');
    exports.prepare = root => path.join(root, 'vendor/ns2-savekit-host-fixture');
    exports.supported = new Set(['kurumuz']);
  `);
  fs.writeFileSync(path.join(host, 'run.cjs'), `
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.resolve(__dirname, '../..');
    const run = path.join(__dirname, 'runs/switch2-test');
    const result = {
      verified: true,
      fs: {verified: true, restored: true,
        retainedEndpoint: {ready: true, session: 'switch2-test'},
        cleanup: {deferred: true, donor: {cleanedUp: true}}},
      rpc: {mode: 'held', state: 'listening'}
    };
    const save = () => fs.writeFileSync(path.join(run, 'result.json'), JSON.stringify(result), {mode: 0o600});
    fs.writeFileSync(path.join(root, 'runner-pid'), String(process.pid));
    fs.writeFileSync(path.join(run, 'connection.json'), JSON.stringify({port: 12345,
      addresses: {session: 'switch2-test', target: 'switch2'}}), {mode: 0o600});
    save();
    console.log('V=START(39380,127,0,0,1)');
    console.log('Run folder: ' + run);
    console.log(${JSON.stringify(require('./gui-session.cjs').heldMessage)});
    process.on('SIGTERM', () => {
      result.rpc.state = 'closed';
      result.fs.cleanup = {cleanedUp: true};
      result.completed = new Date().toISOString();
      save();
      process.exit(0);
    });
    setInterval(() => {}, 1000);
  `);
  fs.writeFileSync(path.join(host, 'rpc.cjs'), `
    const fs = require('node:fs');
    const path = require('node:path');
    exports.request = async () => {
      if (${Boolean(options.rpcStatusThrowsAfterTool)} &&
          fs.existsSync(path.join(__dirname, '../../tool-write-completed')))
        throw Error('Fixture status probe is unavailable after the SaveKit write');
      return {ready: true};
    };
  `);
  fs.writeFileSync(path.join(scripts, 'gui-savekit-tools.cjs'), `
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.resolve(__dirname, '..');
    exports.request = value => ({...value, archiveSelection: value.archive ?? {}});
    if (require.main === module) {
      let input = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => input += chunk);
      process.stdin.on('end', () => {
        const value = JSON.parse(input);
        fs.appendFileSync(path.join(root, 'tool-invocations'), JSON.stringify(value) + '\\n');
        const emit = (type, fields) => console.log('MAC2JB_SAVEKIT ' + JSON.stringify({type, ...fields}));
        if (value.action === 'titles') {
          if (${Boolean(options.titleUnsafeFailure)}) {
            emit('failed', {message: 'Title-name lookup did not confirm cleanup', unsafe: true});
            process.exit(1);
          }
          emit('titles', {titles: ${JSON.stringify([noraTitle, otherTitle])},
            writable: [${JSON.stringify(noraTitle)}], message: '2 titles found'});
          emit('complete', {action: 'titles', message: 'Title list ready'});
          return;
        }
        if (value.action === 'accounts') {
          emit('accounts', {users: [${JSON.stringify(account)}], message: '1 account found'});
          emit('complete', {action: 'accounts', message: 'Account list ready'});
          return;
        }
        if (value.action === 'write') {
          const attempts = fs.readFileSync(path.join(root, 'tool-invocations'), 'utf8')
            .trim().split('\\n').map(JSON.parse).filter(item => item.action === 'write').length;
          const backupPath = path.join(root, 'savekit-exports/write-backup-' + attempts);
          fs.mkdirSync(backupPath, {recursive: true});
          emit('backup', {backupPath, files: 1, bytes: 4, message: 'Original save backed up and verified'});
          if (${Boolean(options.preWriteFailure)} && attempts === 1) {
            emit('failed', {backupPath, safeToContinue: true,
              message: 'The selected local save folder is invalid; no writer started'});
            process.exit(1);
          }
          if (${Boolean(options.postWriteFailure)} && attempts === 1) {
            emit('failed', {backupPath, message: 'The save writer stopped after starting'});
            process.exit(1);
          }
          emit('complete', {action: 'write', backupPath, files: 1,
            message: 'Save write committed and verified'});
          fs.writeFileSync(path.join(root, 'tool-write-completed'), 'yes');
          return;
        }
        if (value.action !== 'backup' || !/^[a-f0-9]{16}$/.test(value.titleId)) process.exit(3);
        const backupPath = path.join(root, 'savekit-exports/nora-fixture');
        emit('backup', {backupPath, files: 1, bytes: 4, message: 'Game save backup verified'});
        emit('complete', {action: 'backup', backupPath, files: 1, bytes: 4, message: 'Game save backup complete'});
      });
    }
  `);
  fs.writeFileSync(path.join(scripts, 'gui-ouncecake.cjs'), `
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.resolve(__dirname, '..');
    const emit = (type, fields) => console.log('MAC2JB_HOMEBREW ' + JSON.stringify({type, message: 'fixture ' + type, ...fields}));
    let config;
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const value = JSON.parse(line);
      if (!config) {
        config = value;
        fs.writeFileSync(path.join(root, 'ouncecake-launched'), 'yes');
        emit('started');
        emit('catalog', {games: [{titleId: ${JSON.stringify(noraTitle)}, name: 'Fixture game', storages: [2]}]});
      } else if (value.action === 'select-game')
        emit('running', {host: config.consoleAddress, port: 2121, httpURL: 'http://' + config.consoleAddress + ':2121/'});
    });
    process.on('SIGTERM', () => { emit('stopped'); process.exit(0); });
    setInterval(() => {}, 1000);
  `);

  const child = spawn(process.execPath,
    [path.join(scripts, 'gui-host.cjs'), 'host', '127.0.0.1', '--post-run-options', mode],
    {detached: true, stdio: ['pipe', 'pipe', 'pipe']});
  let output = '', error = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => output += chunk);
  child.stderr.on('data', chunk => error += chunk);
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({code, signal, output, error}));
  });
  t.after(async () => {
    for (const file of [path.join(root, 'runner-pid')]) {
      try { process.kill(-Number(fs.readFileSync(file, 'utf8')), 'SIGKILL'); } catch {}
    }
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    await Promise.race([done, new Promise(resolve => setTimeout(resolve, 1000))]);
    fs.rmSync(root, {recursive: true, force: true});
  });
  const events = () => {
    const end = output.lastIndexOf('\n');
    return end < 0 ? [] : output.slice(0, end).split('\n').filter(Boolean).map(JSON.parse);
  };
  async function wait(type, count = 1) {
    const deadline = Date.now() + 5000;
    while (events().filter(event => event.type === type).length < count) {
      assert.equal(child.exitCode, null, output + error);
      assert.ok(Date.now() < deadline, 'Missing ' + type + '\n' + output + error);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return events().filter(event => event.type === type).at(-1);
  }
  const send = value => child.stdin.write(JSON.stringify(value) + '\n');
  async function ouncecake() {
    send({action: 'launch-ouncecake', consoleAddress: '192.0.2.9'});
    send({action: 'select-ouncecake-game', titleId: (await wait('homebrew-catalog')).games[0].titleId});
    return wait('homebrew-running');
  }
  return {root, child, done, events, wait, send, ouncecake};
}

test('SaveKit writes use fresh backups and can resume after Done in one held session',
  {timeout: 15000}, async t => {
  const session = fixture(t, '--savekit-tools');
  await session.wait('post-run-ready');
  session.send({action: 'post-run', keepRPC: true, dumpFirmware: false});
  await session.wait('rpc-held');
  session.send({action: 'start-savekit'});
  await session.wait('savekit-selected');
  for (let index = 1; index <= 2; index++) {
    session.send({action: 'savekit-tool', request: {
      action: 'write', titleId: noraTitle, uid: account, sourceFolder: '/tmp/fixture'
    }});
    const completed = await session.wait('savekit-tool-complete', index);
    assert.equal(completed.backupPath, path.join(session.root, 'savekit-exports/write-backup-' + index));
  }
  assert.equal(session.events().some(event => event.type === 'rpc-finishing'), false);
  session.send({action: 'finish-savekit'});
  await session.wait('savekit-done');
  session.send({action: 'start-savekit'});
  await session.wait('savekit-selected', 2);
  session.send({action: 'savekit-tool', request: {
    action: 'write', titleId: noraTitle, uid: account, sourceFolder: '/tmp/fixture'
  }});
  const repeated = await session.wait('savekit-tool-complete', 3);
  assert.equal(repeated.backupPath, path.join(session.root, 'savekit-exports/write-backup-3'));
  session.send({action: 'finish-savekit'});
  await session.wait('savekit-done', 2);
  await session.ouncecake();
  session.send({action: 'finish'});
  const result = await session.done;
  assert.equal(result.code, 0, result.output + result.error);
});

test('verified SaveKit write and Done return to homebrew without status probes',
  {timeout: 15000}, async t => {
    const session = fixture(t, '--savekit-tools', {rpcStatusThrowsAfterTool: true});
    await session.wait('post-run-ready');
    session.send({action: 'post-run', keepRPC: true, dumpFirmware: false});
    await session.wait('rpc-held');
    session.send({action: 'start-savekit'});
    await session.wait('savekit-selected');
    session.send({action: 'savekit-tool', request: {
      action: 'write', titleId: noraTitle, uid: account, sourceFolder: '/tmp/fixture'
    }});
    await session.wait('savekit-tool-complete');
    session.send({action: 'finish-savekit'});
    await session.wait('savekit-done');
    assert.equal(session.events().some(event =>
      ['savekit-tool-failed', 'action-rejected', 'rpc-finishing'].includes(event.type)), false);
    await session.ouncecake();
    session.send({action: 'finish'});
    const result = await session.done;
    assert.equal(result.code, 0, result.output + result.error);
  });

test('pre-writer SaveKit rejection keeps RPC and permits another write',
  {timeout: 15000}, async t => {
  const session = fixture(t, '--savekit-tools', {preWriteFailure: true});
  await session.wait('post-run-ready');
  session.send({action: 'post-run', keepRPC: true, dumpFirmware: false});
  await session.wait('rpc-held');
  session.send({action: 'start-savekit'});
  await session.wait('savekit-selected');
  const request = {action: 'write', titleId: noraTitle, uid: account, sourceFolder: '/tmp/fixture'};
  session.send({action: 'savekit-tool', request});
  const failed = await session.wait('savekit-tool-failed');
  assert.equal(failed.safeToContinue, true);
  assert.equal(session.events().some(event => event.type === 'rpc-finishing'), false);
  session.send({action: 'savekit-tool', request});
  await session.wait('savekit-tool-complete');
  session.send({action: 'finish-savekit'});
  await session.wait('savekit-done');
  session.send({action: 'finish'});
  const result = await session.done;
  assert.equal(result.code, 0, result.output + result.error);
});

test('a SaveKit writer failure after starting retains RPC but blocks another write', {timeout: 15000}, async t => {
  const session = fixture(t, '--savekit-tools', {postWriteFailure: true});
  await session.wait('post-run-ready');
  session.send({action: 'post-run', keepRPC: true, dumpFirmware: false});
  await session.wait('rpc-held');
  session.send({action: 'start-savekit'});
  await session.wait('savekit-selected');
  session.send({action: 'savekit-tool', request: {
    action: 'write', titleId: noraTitle, uid: account, sourceFolder: '/tmp/fixture'
  }});
  const failed = await session.wait('savekit-tool-failed');
  assert.equal(failed.safeToContinue, false);
  assert.equal(session.events().some(event => event.type === 'rpc-finishing'), false);
  session.send({action: 'savekit-tool', request: {
    action: 'write', titleId: noraTitle, uid: account, sourceFolder: '/tmp/fixture'
  }});
  await session.wait('action-rejected');
  session.send({action: 'finish'});
  await session.wait('rpc-finishing');
  const result = await session.done;
  assert.equal(result.code, 0, result.output + result.error);
});

test('unconfirmed title-name cleanup blocks another save action until explicit Finish', {timeout: 15000}, async t => {
  const session = fixture(t, '--seedsow-save', {titleUnsafeFailure: true});
  await session.wait('post-run-ready');
  session.send({action: 'post-run', keepRPC: true, dumpFirmware: false});
  await session.wait('rpc-held');
  session.send({action: 'start-savekit'});
  await session.wait('savekit-selected');
  session.send({action: 'savekit-tool', request: {action: 'titles'}});
  const failed = await session.wait('savekit-tool-failed');
  assert.match(failed.message, /did not confirm cleanup/);
  assert.equal(session.events().some(event => event.type === 'rpc-finishing'), false);
  session.send({action: 'savekit-tool', request: {action: 'titles'}});
  await session.wait('action-rejected');
  session.send({action: 'finish'});
  await session.wait('rpc-finishing');
  const result = await session.done;
  assert.equal(result.code, 0, result.output + result.error);
  const invocations = fs.readFileSync(path.join(session.root, 'tool-invocations'), 'utf8').trim().split('\n');
  assert.equal(invocations.length, 1);
  assert.equal(JSON.parse(invocations[0]).action, 'titles');
});

for (const hostId of ['kurumuz']) test(
  hostId + ' host-only held rpc accepts savekit',
  {timeout: 15000}, async t => {
  const session = fixture(t, '--savekit-tools', {hostId});
  await session.wait('post-run-ready');
  session.send({action: 'post-run', keepRPC: true, dumpFirmware: false});
  await session.wait('rpc-held');
  const request = {action: 'backup', titleId: noraTitle, uid: account, all: true};
  session.send({action: 'savekit-tool', request});
  await session.wait('savekit-tool-complete');
  session.send({action: 'finish-savekit'});
  await session.wait('savekit-done');
  await session.ouncecake();
  session.send({action: 'finish'});
  const result = await session.done;
  assert.equal(result.code, 0, result.output + result.error);
  assert.equal(session.events().some(event => event.type === 'verified'), true);
});

test('host-only held rpc can select SaveKit',
  {timeout: 15000}, async t => {
  const session = fixture(t, '--savekit-tools');
  await session.wait('post-run-ready');
  session.send({action: 'post-run', keepRPC: true, dumpFirmware: false});
  await session.wait('rpc-held');
  session.send({action: 'start-savekit'});
  await session.wait('savekit-selected');
  session.send({action: 'savekit-tool', request: {action: 'titles'}});
  await session.wait('savekit-tool-complete');
  session.send({action: 'finish-savekit'});
  await session.wait('savekit-done');
  await session.ouncecake();
  session.send({action: 'finish'});
  const result = await session.done;
  assert.equal(result.code, 0, result.output + result.error);
});

test('held jailbreak offers OunceCake before any Seedsow save operation', {timeout: 15000}, async t => {
  const session = fixture(t);
  await session.wait('post-run-ready');
  session.send({action: 'post-run', keepRPC: true, dumpFirmware: false});
  await session.wait('rpc-held');
  await session.ouncecake();
  assert.equal(fs.readFileSync(path.join(session.root, 'ouncecake-launched'), 'utf8'), 'yes');
  session.send({action: 'finish'});
  assert.equal((await session.done).code, 0);
});

test('held jailbreak can choose SaveKit',
  {timeout: 15000}, async t => {
    const session = fixture(t);
    await session.wait('post-run-ready');
    session.send({action: 'post-run', keepRPC: true, dumpFirmware: false});
    await session.wait('rpc-held');
    session.send({action: 'start-savekit'});
    await session.wait('savekit-selected');
    const request = {action: 'backup', titleId: noraTitle, uid: account, all: false};
    session.send({action: 'savekit-tool', request});
    await session.wait('savekit-tool-complete');
    session.send({action: 'finish-savekit'});
    await session.wait('savekit-done');
    assert.equal(session.events().some(event => event.type === 'rpc-finishing'), false);
    await session.ouncecake();
    assert.equal(fs.existsSync(path.join(session.root, 'ouncecake-launched')), true);
    session.send({action: 'finish'});
    const result = await session.done;
    assert.equal(result.code, 0, result.output + result.error);
  });
