'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const launch = require('./launch.cjs');
const provenance = require('./provenance.json');

test('provenance verifies the vendored engine byte for byte', async () => {
  await launch.verifyProvenance();
});

test('provenance pins the Codeberg source and the engine entry exists', () => {
  assert.equal(provenance.source, 'https://codeberg.org/kingjulien/cv7sw2-migswitch');
  assert.match(provenance.commit, /^[0-9a-f]{40}$/);
  assert.ok(provenance.files['engine/run.cjs'], 'engine/run.cjs is pinned');
  assert.ok(provenance.files['civ_bridge.js'], 'civ_bridge.js is pinned');
  assert.ok(fs.existsSync(path.join(__dirname, 'upstream', 'engine', 'run.cjs')));
});

test('configuredBridge injects the PC address into civ_bridge.js', async () => {
  const code = await launch.configuredBridge('10.0.0.2');
  assert.ok(code.includes("PC_IP: '10.0.0.2'"));
  assert.ok(!code.includes("PC_IP: ''"), 'the empty default is replaced');
});

test('configuredBridge rejects when the template cannot be configured', async () => {
  const original = fs.promises.readFile;
  fs.promises.readFile = async () => 'no config here';
  try {
    await assert.rejects(() => launch.configuredBridge('10.0.0.2'), /Could not set the PC address/);
  } finally {
    fs.promises.readFile = original;
  }
});

test('progressFromLine reads the engine 1/4..4/4 stages', () => {
  assert.deepEqual(launch.progressFromLine('2/4 mapping memory'), {current: 2, total: 4});
  assert.deepEqual(launch.progressFromLine('4/4 verified.'), {current: 4, total: 4});
  assert.equal(launch.progressFromLine('Waiting for Civilization VII at 10.0.0.2:39380.'), null);
});

test('hostFromWaitingLine captures the auto-detected PC address', () => {
  assert.equal(launch.hostFromWaitingLine('Waiting for Civilization VII at 10.0.0.2:39380.'), '10.0.0.2');
  assert.equal(launch.hostFromWaitingLine('4/4 verified.'), null);
});

test('runFromLine captures the held session run folder', () => {
  assert.equal(launch.runFromLine('Run folder: /Users/x/engine/runs/switch2-ab12cd'),
    '/Users/x/engine/runs/switch2-ab12cd');
  assert.equal(launch.runFromLine('Waiting for Civilization VII at 10.0.0.2:39380.'), null);
  assert.equal(launch.runFromLine('4/4 verified.'), null);
});

test('main rejects unknown arguments', async () => {
  await assert.rejects(() => launch.main(['nonsense']), /usage: launch\.cjs/);
  await assert.rejects(() => launch.main(['open']), /usage: launch\.cjs/);
});
