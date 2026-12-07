'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const autoloader = require('./launch.cjs');

const runtimeRoot = path.resolve(__dirname, '../..');

test('pinned Civ-Autoloader assets verify without downloads', () => {
  autoloader.verifyAssets(runtimeRoot);
});

test('failed verified backup blocks the autoloader save transfer', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mac2jb-civ-autoloader-'));
  let calls = 0;
  try {
    await assert.rejects(
      autoloader.install('10.0.0.91', runtimeRoot, async () => { calls++; return 'no backup'; }, {backupRoot: root}),
      /backup was not confirmed/
    );
    assert.equal(calls, 1);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('verified backup precedes the Civ-Autoloader bootstrap and template', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mac2jb-civ-autoloader-'));
  const calls = [];
  try {
    const backup = await autoloader.install('10.0.0.91', runtimeRoot, async (_host, code, _timeout, onLine) => {
      calls.push(code);
      if (code.includes('MAC2JB_CIV_BACKUP')) {
        onLine('MAC2JB_CIV_BACKUP BEGIN {"version":1,"directory":"save:/saves/Single","count":0,"chunkSize":512}');
        onLine('MAC2JB_CIV_BACKUP END {"count":0}');
        return 'Executed successfully\n';
      }
      if (code.includes('Installer ready.')) return 'Installer ready.\n';
      if (code.includes('stageChunk')) return code.match(/Template \d+\/\d+ received\./)?.[0] + '\n';
      if (code.includes('installFromTemplate')) return 'Installed. Restart the game, then open Load Game menu.\n';
      throw Error('Unexpected transfer');
    }, {backupRoot: root});
    assert.ok(fs.existsSync(path.join(backup, 'manifest.json')));
    assert.ok(calls[0].includes('MAC2JB_CIV_BACKUP'));
    assert.ok(calls[1].startsWith(fs.readFileSync(autoloader.paths(runtimeRoot).bootstrap, 'ascii')));
    assert.equal(calls.filter(code => code.startsWith('window.__cfsPersistInstaller.stageChunk(')).length, 4);
    assert.ok(calls.at(-1).includes('installFromTemplate'));
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
