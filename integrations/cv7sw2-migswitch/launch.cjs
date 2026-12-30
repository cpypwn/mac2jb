'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');
const readline = require('node:readline');
const {consoleAddress, sendCode} = require('../civswitch/install-persistent.cjs');
const provenance = require('./provenance.json');

const PREFIX = 'MAC2JB_CIV_MIGSWITCH ';
const UPSTREAM = path.join(__dirname, 'upstream');
const ENGINE = path.join(UPSTREAM, 'engine', 'run.cjs');
const BRIDGE = path.join(UPSTREAM, 'civ_bridge.js');
const LOADER_PORT = 9026;
const BRIDGE_TIMEOUT_MS = 3600000;

let engine = null;
let bridgeSocketClosed = () => {};
let stopping = false;

function emit(type, message, fields = {}) {
  process.stdout.write(PREFIX + JSON.stringify({type, message, ...fields}) + '\n');
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function verifyProvenance() {
  for (const [relative, expected] of Object.entries(provenance.files)) {
    const file = path.join(UPSTREAM, relative);
    let data;
    try { data = await fs.readFile(file); }
    catch { throw Error('Bundled cv7sw2-migswitch file is missing: ' + relative); }
    if (sha256(data) !== expected)
      throw Error('Bundled cv7sw2-migswitch file failed verification: ' + relative);
  }
}

async function configuredBridge(pcIP) {
  const source = await fs.readFile(BRIDGE, 'utf8');
  const replaced = source.replace(/PC_IP:\s*'[^']*'/, `PC_IP: '${pcIP}'`);
  if (!replaced.includes(`PC_IP: '${pcIP}'`))
    throw Error('Could not set the PC address in the CivSwitch bridge');
  return replaced;
}

function progressFromLine(line) {
  const match = /^([1-4])\/4\b/.exec(line);
  return match ? {current: Number(match[1]), total: 4} : null;
}

function hostFromWaitingLine(line) {
  const match = /^Waiting for .* at (\d{1,3}(?:\.\d{1,3}){3}):\d+\.?$/.exec(line);
  return match ? match[1] : null;
}

function runFromLine(line) {
  const match = /^Run folder: (\/.+)$/.exec(line);
  return match ? match[1] : null;
}

async function open(consoleIP, runtimeRoot) {
  await verifyProvenance();

  const node = runtimeRoot
    ? path.join(runtimeRoot, 'node')
    : process.execPath;

  emit('progress', 'Opening the CivSwitch FS session for MIG Switch', {current: 0, total: 4});

  engine = spawn(node, [ENGINE, '--target', 'civ7', '--rpc'], {
    cwd: path.dirname(ENGINE),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {...process.env},
  });

  let sentBridge = false;
  let ready = false;
  let lastError = null;
  let runDirectory = null;

  const forward = stream => {
    const lines = readline.createInterface({input: stream});
    lines.on('line', line => {
      if (!line.trim()) return;
      emit('log', line.slice(0, 2048));
      const progress = progressFromLine(line);
      if (progress) emit('progress', line.slice(0, 200), progress);
      if (!runDirectory) {
        const folder = runFromLine(line);
        if (folder) {
          runDirectory = folder;
          emit('run', 'Held FS session run folder ready', {runDirectory});
        }
      }
      const pcIP = sentBridge ? null : hostFromWaitingLine(line);
      if (pcIP) {
        sentBridge = true;
        sendBridge(consoleIP, pcIP).catch(error => {
          emit('log', 'CivSwitch bridge connection ended: ' + error.message);
        });
      }
      if (!ready && /^4\/4 verified\./.test(line)) {
        ready = true;
        emit('ready', 'Privileged FS session and RPC channel are live. Keep this running while you use the file system.');
      }
      if (/error|failed|fatal/i.test(line)) lastError = line.slice(0, 500);
    });
  };
  forward(engine.stdout);
  forward(engine.stderr);

  return new Promise((resolve, reject) => {
    engine.once('error', error => reject(Error('Could not start the cv7sw2-migswitch engine: ' + error.message)));
    engine.once('close', code => {
      bridgeSocketClosed();
      if (stopping) { emit('complete', 'FS session closed and the console was restored'); resolve(); return; }
      if (code === 0 && ready) { emit('complete', 'FS session finished cleanly'); resolve(); return; }
      reject(Error(lastError || 'The cv7sw2-migswitch engine stopped before the session was ready'));
    });
  });
}

async function sendBridge(consoleIP, pcIP) {
  const host = consoleAddress(consoleIP);
  const code = await configuredBridge(pcIP);
  emit('log', 'Sending civ_bridge.js to the CivSwitch loader on ' + host + ':' + LOADER_PORT);
  await new Promise((resolve, reject) => {
    bridgeSocketClosed = resolve;
    sendCode(host, code, BRIDGE_TIMEOUT_MS, line => { if (line.trim()) emit('log', 'bridge: ' + line.slice(0, 2048)); })
      .then(resolve, reject);
  });
}

function stop() {
  if (stopping) return;
  stopping = true;
  if (engine) engine.kill('SIGINT');
}

async function main(args = process.argv.slice(2)) {
  if (args[0] === '--check') {
    await verifyProvenance();
    await configuredBridge('127.0.0.1');
    return;
  }
  if (args[0] === 'open' && args.length >= 2) {
    emit('progress', 'Checking the bundled cv7sw2-migswitch engine', {current: 0, total: 4});
    return open(consoleAddress(args[1]), args[2]);
  }
  throw Error('usage: launch.cjs --check | open SWITCH_IPV4 [RUNTIME_ROOT]');
}

if (require.main === module) {
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  main().catch(error => {
    emit('failed', error.message);
    process.exitCode = 1;
  });
}

module.exports = {PREFIX, verifyProvenance, configuredBridge, progressFromLine, hostFromWaitingLine, runFromLine, open, main};
