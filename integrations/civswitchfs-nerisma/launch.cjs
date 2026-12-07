'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const net = require('node:net');
const {ARCHIVES, pinnedArchive, extractArchive} = require('../kaihen/launch.cjs');
const {consoleAddress} = require('../civswitch/install-persistent.cjs');
const provenance = require('./provenance.json');

const PREFIX = 'MAC2JB_CIV_NERISMA ';
const PORT = 9026;
const MAX_PAYLOAD_BYTES = 500000;
const CHUNK_BYTES = 240 * 1024;
const SUCCESS = /^You just Civ Sevened your machine in /;
const SKIPPED_STAGES = ['dx', 'probes'];
const REQUIRED = new Set(['bootstrap', 'ro', 'hen', 'game', 'attach']);
const LIBRARIES = {
  'lib-ounce': 'libounce.so.1',
  'lib-stdcpp': 'libstdc++.so.6',
  'lib-ouncevk': 'libouncevk.so.1',
  'lib-ouncevk-gl': 'libouncevk-gl.so.1',
  'lib-vulkan': 'libvulkan.so.1',
  'lib-egl': 'libEGL.so.1',
  'lib-glesv2': 'libGLESv2.so.2',
  'lib-gl': 'libGL.so.1',
};
const RELEASE_FILES = [
  ['bootstrap', '/kaihen/bin/bootstrap.bin', ['bootstrap.bin', 'kaihen/bin/bootstrap.bin']],
  ['ro', '/kaihen/bin/ro/main', ['sdcard/kaihen/bin/ro/main', 'kaihen/bin/ro/main', 'ro/main']],
  ['hen', '/kaihen/bin/hen/main', ['sdcard/kaihen/bin/hen/main', 'kaihen/bin/hen/main', 'hen/main']],
  ['game', '/kaihen/bin/game/main', ['sdcard/kaihen/bin/game/main', 'kaihen/bin/game/main', 'game/main']],
  ['attach', '/kaihen/bin/attach/subsdk', ['sdcard/kaihen/bin/attach/subsdk', 'kaihen/bin/attach/subsdk', 'attach/subsdk']],
  ['system', '/kaihen/system.json', ['sdcard/kaihen/system.json', 'kaihen/system.json']],
  ...Object.entries(LIBRARIES).map(([name, file]) =>
    [name, `/kaihen/lib/${file}`, [`sdcard/kaihen/lib/${file}`, `kaihen/lib/${file}`]]),
  ['hbmenu', '/hbmenu.nro', ['sdcard/hbmenu.nro', 'hbmenu.nro']],
  ['programs', '/switch/ounceshell/ounceshell.nro',
    ['sdcard/switch/ounceshell/ounceshell.nro', 'switch/ounceshell/ounceshell.nro', 'programs/ounceshell.nro']],
];
const SINK_RELEASE = 'if (globalThis.__KH_SINK && globalThis.__KH_SINK.base && ' +
  'typeof free === "function") free(globalThis.__KH_SINK.base); globalThis.__KH_SINK = null;';
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

let activeSocket = null;
let cancelled = false;
let activePhase = 'preflight';

function emit(type, phase, message, fields = {}) {
  if (type === 'progress') activePhase = phase;
  process.stdout.write(PREFIX + JSON.stringify({type, phase, message, ...fields}) + '\n');
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function assertActive() {
  if (cancelled) throw Error('Operation cancelled');
}

function defaultSupportRoot() {
  return path.join(os.homedir(), 'Library', 'Application Support', 'mac2jb', 'KaiHEN');
}

async function checkedPayload(file, expected) {
  const data = await fs.readFile(file);
  if (sha256(data) !== expected || data.length >= MAX_PAYLOAD_BYTES)
    throw Error('Bundled CivSwitchFS payload failed verification: ' + path.basename(file));
  return data.toString('utf8');
}

async function payloads(runtimeRoot) {
  const dist = path.join(runtimeRoot, 'integrations', 'civswitchfs-nerisma', 'dist');
  return {
    escalation: await checkedPayload(path.join(dist, 'civswitchfs.js'), provenance.payloadSha256),
    kaihen: await checkedPayload(path.join(dist, 'kaihen.js'), provenance.kaihenPayloadSha256),
  };
}

function send(host, code, options = {}) {
  if (Buffer.byteLength(code) >= MAX_PAYLOAD_BYTES) throw Error('Remote JS loader payload exceeds 500 KB');
  assertActive();
  const onLine = options.onLine || (() => {});
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({host, port: PORT});
    activeSocket = socket;
    let pending = '';
    let response = '';
    let settled = false;
    function receive(line) {
      onLine(line);
      response = (response + line + '\n').slice(-1048576);
    }
    function finish(error) {
      if (settled) return;
      settled = true;
      if (activeSocket === socket) activeSocket = null;
      socket.destroy();
      if (error) reject(error);
      else resolve(response);
    }
    socket.setTimeout(options.timeoutMs || 300000, () => finish(Error('CivSwitch Remote JS loader timed out')));
    socket.once('error', finish);
    socket.on('connect', () => socket.end(code));
    socket.on('data', chunk => {
      pending += chunk.toString('utf8');
      if (pending.length > 65536 && !pending.includes('\n')) {
        finish(Error('Remote JS loader sent an oversized response line'));
        return;
      }
      while (pending.includes('\n')) {
        const at = pending.indexOf('\n');
        const line = pending.slice(0, at).replace(/\r$/, '');
        pending = pending.slice(at + 1);
        try { receive(line); }
        catch (error) { finish(error); return; }
      }
    });
    socket.on('end', () => {
      if (pending) receive(pending.replace(/\r$/, ''));
      finish();
    });
    socket.on('close', () => finish(cancelled ? Error('Operation cancelled') : null));
  });
}

function logLines(phase) {
  return line => { if (line.trim()) emit('log', phase, line.slice(0, 2048)); };
}

async function escalate(host, runtimeRoot, transport = send) {
  const {escalation} = await payloads(runtimeRoot);
  emit('progress', 'escalating', 'Running CivSwitchFS');
  const log = logLines('escalating');
  let succeeded = false;
  let verdict = null;
  let loaderError = null;
  await transport(host, escalation, {timeoutMs: 600000, onLine: line => {
    log(line);
    if (SUCCESS.test(line)) succeeded = true;
    else if (/^STATE IS /.test(line)) verdict = line;
    else if (line.startsWith('Error in payload: ')) loaderError = line;
  }});
  if (!succeeded) throw Error(loaderError || verdict || 'CivSwitchFS ended without file system access');
  emit('escalated', 'escalated', 'File system access is ready');
}

async function releaseFiles(ship) {
  const files = [];
  for (const [name, target, candidates] of RELEASE_FILES) {
    let source = null;
    for (const relative of candidates) {
      const candidate = path.join(ship, relative);
      const info = await fs.lstat(candidate).catch(() => null);
      if (info?.isFile()) { source = candidate; break; }
    }
    if (!source) {
      if (REQUIRED.has(name)) throw Error(`The kaiHEN release is missing ${name}`);
      continue;
    }
    const bytes = await fs.readFile(source);
    files.push({name, path: target, source, size: bytes.length, sha256: sha256(bytes)});
  }
  return files;
}

function manifestSource(files) {
  return 'globalThis.__KH_MANIFEST = ' + JSON.stringify(Object.fromEntries(files.map(file =>
    [file.name, {path: file.path, size: file.size, ...(REQUIRED.has(file.name) ? {} : {optional: true})}]))) + ';';
}

function sinkPayload(files) {
  let offset = 0;
  const total = files.reduce((sum, file) => sum + file.size, 0);
  const manifest = {files: files.map(file => {
    const item = {name: file.name, path: file.path, size: file.size, sha256: file.sha256, offset};
    offset += file.size;
    return item;
  }), total};
  return `(async()=>{
  globalThis.__KH_SINK_MANIFEST = ${JSON.stringify(manifest)};
  if (globalThis.__KH_SINK && globalThis.__KH_SINK.base) {
    await log("KH-SINK exists " + globalThis.__KH_SINK.wrote + "/" + ${total});
    return;
  }
  var base = malloc(${total} + 4096);
  if (!base) { await log("KH-SINK malloc failed for " + ${total}); return; }
  globalThis.__KH_SINK = {base: base, wrote: 0, total: ${total}, complete: false};
  await log("KH-SINK ready 0/" + ${total});
})()`;
}

function chunkPayload(base64) {
  return `(async()=>{
  var S = globalThis.__KH_SINK;
  if (!S || !S.base) { await log("KH-SINK missing; send the manifest first"); return; }
  var T = ${JSON.stringify(base64)};
  var lookup = ${JSON.stringify(BASE64)};
  var map = {};
  for (var i = 0; i < 64; i++) map[lookup.charAt(i)] = i;
  var at = S.base + BigInt(S.wrote), acc = 0, bits = 0, n = 0;
  for (var i = 0; i < T.length; i++) {
    var v = map[T.charAt(i)];
    if (v === undefined) continue;
    acc = (acc << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; write8(at + BigInt(n++), BigInt((acc >> bits) & 0xff)); }
  }
  S.wrote += n;
  if (S.wrote >= S.total) S.complete = true;
  await log("KH-SINK " + S.wrote + "/" + S.total);
})()`;
}

async function beginSink(host, files, transport) {
  await transport(host, SINK_RELEASE, {timeoutMs: 60000});
  const reply = await transport(host, sinkPayload(files), {timeoutMs: 60000});
  if (/KH-SINK malloc failed/.test(reply)) return false;
  if (!/KH-SINK (ready|exists)/.test(reply)) throw Error('The kaiHEN staging buffer did not initialize');
  return true;
}

async function sendChunks(host, file, transport, progress) {
  const bytes = await fs.readFile(file.source);
  for (let at = 0; at < bytes.length; at += CHUNK_BYTES) {
    assertActive();
    const part = bytes.subarray(at, at + CHUNK_BYTES);
    const reply = await transport(host, chunkPayload(part.toString('base64')), {timeoutMs: 120000});
    if (/Error in payload|TypeError/.test(reply))
      throw Error(`Copying ${file.name} failed on the console: ` +
        (reply.match(/Error in payload.*/)?.[0] ?? reply.slice(-200).trim()));
    if (!/KH-SINK \d+/.test(reply)) throw Error(`Copying ${file.name} was not acknowledged by the console`);
    progress(part.length);
  }
}

async function stageFiles(host, files, manifest, kaihen, transport) {
  const total = files.reduce((sum, file) => sum + file.size, 0);
  let sent = 0;
  const progress = bytes => {
    sent += bytes;
    emit('progress', 'staging', 'Copying kaiHEN files to the SD card', {current: sent, total});
  };
  emit('progress', 'staging', 'Copying kaiHEN files to the SD card', {current: 0, total});
  if (await beginSink(host, files, transport)) {
    for (const file of files) await sendChunks(host, file, transport, progress);
    return;
  }
  emit('log', 'staging', 'The game heap cannot hold every file at once. Copying one file at a time.');
  for (const file of files) {
    if (!await beginSink(host, [file], transport))
      throw Error(`The game heap cannot hold ${file.name}. Copy sdcard/ from the kaiHEN release to the SD card instead.`);
    await sendChunks(host, file, transport, progress);
    await transport(host, `(globalThis.__KH_MODE='status');${manifest}`, {timeoutMs: 60000});
    const reply = await transport(host, kaihen, {timeoutMs: 300000, onLine: logLines('staging')});
    if (/FAILED|PAYLOAD ERROR/.test(reply)) throw Error(`Writing ${file.name} to the SD card failed`);
  }
  await transport(host, SINK_RELEASE, {timeoutMs: 60000});
}

async function installKaiHEN(host, runtimeRoot, options = {}) {
  const transport = options.transport || send;
  const {kaihen} = await payloads(runtimeRoot);
  const supportRoot = options.supportRoot || defaultSupportRoot();
  let ship = options.ship;
  let temporary = null;
  try {
    if (!ship) {
      emit('progress', 'download', 'Preparing kaiHEN 20261201.1');
      const archive = await pinnedArchive(path.join(supportRoot, 'archives'), ARCHIVES.kaihen,
        {emit: event => emit('log', 'download', event.message)});
      assertActive();
      await fs.mkdir(path.join(supportRoot, 'runs'), {recursive: true, mode: 0o700});
      temporary = await fs.mkdtemp(path.join(supportRoot, 'runs', 'nerisma-'));
      await extractArchive(archive, temporary, null);
      ship = temporary;
    }
    const files = await releaseFiles(ship);
    const manifest = manifestSource(files);
    emit('progress', 'checking', 'Checking kaiHEN files on the SD card');
    await transport(host, `(globalThis.__KH_MODE='status');${manifest}`, {timeoutMs: 60000});
    const status = await transport(host, kaihen, {timeoutMs: 300000, onLine: logLines('checking')});
    if (/KH: NO SESSION/.test(status)) throw Error('CivSwitchFS has not run on this boot. Run CivSwitchFS first.');
    const missing = files.filter(file => !status.includes(`KH: SD file ${file.name} ok`));
    if (missing.length) {
      emit('log', 'staging', 'Copying ' + missing.map(file => file.name).join(', '));
      await stageFiles(host, missing, manifest, kaihen, transport);
    }
    assertActive();
    emit('progress', 'running', 'Starting kaiHEN');
    await transport(host, `(globalThis.__KH_MODE='run');${manifest}`, {timeoutMs: 60000});
    await transport(host, `globalThis.__KH_SKIP=${JSON.stringify(SKIPPED_STAGES)};`, {timeoutMs: 60000});
    const log = logLines('running');
    let running = false;
    let failure = null;
    await transport(host, kaihen, {timeoutMs: 900000, onLine: line => {
      log(line);
      if (/HEN IS RUNNING/.test(line)) running = true;
      else if (/^KH: FAILED at stage /.test(line)) failure = line.slice(4);
    }});
    if (!running) throw Error(failure || 'kaiHEN did not start');
    emit('complete', 'installed', 'kaiHEN is running');
  } finally {
    if (temporary) await fs.rm(temporary, {recursive: true, force: true});
  }
}

async function main(args = process.argv.slice(2)) {
  if (args.length === 3 && args[0] === 'escalate') {
    emit('progress', 'preflight', 'Checking the bundled CivSwitchFS payload');
    return escalate(consoleAddress(args[1]), args[2]);
  }
  if (args.length === 3 && args[0] === 'kaihen') {
    emit('progress', 'preflight', 'Checking the bundled kaiHEN payload');
    return installKaiHEN(consoleAddress(args[1]), args[2]);
  }
  throw Error('usage: launch.cjs escalate|kaihen SWITCH_IPV4 RUNTIME_ROOT');
}

if (require.main === module) {
  const stop = () => { cancelled = true; activeSocket?.destroy(Error('Operation cancelled')); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  main().catch(error => {
    emit('failed', activePhase, error.message);
    process.exitCode = 1;
  });
}

module.exports = {PREFIX, RELEASE_FILES, payloads, send, escalate, releaseFiles, manifestSource,
  sinkPayload, chunkPayload, installKaiHEN, main};
