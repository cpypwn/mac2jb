'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const nerisma = require('./launch.cjs');

const runtimeRoot = path.resolve(__dirname, '../..');

function release(sizes) {
  const ship = fs.mkdtempSync(path.join(os.tmpdir(), 'mac2jb-nerisma-'));
  for (const [relative, size] of Object.entries(sizes)) {
    fs.mkdirSync(path.join(ship, path.dirname(relative)), {recursive: true});
    fs.writeFileSync(path.join(ship, relative), Buffer.alloc(size, 7));
  }
  return ship;
}

const requiredRelease = {
  'bootstrap.bin': 10,
  'sdcard/kaihen/bin/ro/main': 20,
  'sdcard/kaihen/bin/hen/main': 300000,
  'sdcard/kaihen/bin/game/main': 40,
  'sdcard/kaihen/bin/attach/subsdk': 5,
  'sdcard/hbmenu.nro': 50,
};

const isSink = code => code.startsWith('(async()=>{\n  globalThis.__KH_SINK_MANIFEST');

function loader(kaihen, options = {}) {
  const calls = [];
  let mode = null;
  let sink = null;
  const transport = async (_host, code, settings = {}) => {
    calls.push(code);
    assert.ok(Buffer.byteLength(code) < 500000);
    let reply;
    if (code === kaihen && mode === 'status') {
      reply = options.noSession ? 'KH: NO SESSION: run the main CivSwitchFS payload first\n' :
        (options.present || []).map(name => `KH: SD file ${name} ok\n`).join('');
    } else if (code === kaihen && mode === 'run') {
      reply = options.runFailure ? `KH: FAILED at stage 'bootstrap': ${options.runFailure}\n` : 'KH: === HEN IS RUNNING ===\n';
    } else if (code.startsWith("(globalThis.__KH_MODE='status')")) { mode = 'status'; reply = ''; }
    else if (code.startsWith("(globalThis.__KH_MODE='run')")) { mode = 'run'; reply = ''; }
    else if (code.startsWith('globalThis.__KH_SKIP=')) reply = '';
    else if (code.startsWith('if (globalThis.__KH_SINK')) { sink = null; reply = ''; }
    else if (code.includes('globalThis.__KH_SINK_MANIFEST')) {
      const total = Number(code.match(/malloc\((\d+) \+ 4096\)/)[1]);
      if (options.heapLimit && total > options.heapLimit) reply = `KH-SINK malloc failed for ${total}\n`;
      else { sink = {wrote: 0, total}; reply = `KH-SINK ready 0/${total}\n`; }
    } else if (code.includes('var T = ')) {
      const base64 = JSON.parse(code.match(/var T = (".*?");/)[1]);
      sink.wrote += Buffer.from(base64, 'base64').length;
      reply = `KH-SINK ${sink.wrote}/${sink.total}\n`;
    } else throw Error('Unexpected loader payload');
    for (const line of reply.split('\n').filter(Boolean)) settings.onLine?.(line);
    return reply;
  };
  return {calls, transport};
}

test('bundled payloads match their pinned hashes', async () => {
  const bundled = await nerisma.payloads(runtimeRoot);
  assert.ok(bundled.escalation.includes('globalThis.fsKaihen'));
  assert.ok(bundled.kaihen.includes('HEN IS RUNNING'));
});

test('escalation succeeds only after the CivSwitchFS success line', async () => {
  const sent = [];
  await nerisma.escalate('10.0.0.91', runtimeRoot, async (_host, code, settings) => {
    sent.push(code);
    for (const line of ['Workers are ready.', 'You just Civ Sevened your machine in 41.2 s, congrats!'])
      settings.onLine(line);
    return '';
  });
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes('__CIVSWITCHFS_PAYLOAD__'));
  await assert.rejects(nerisma.escalate('10.0.0.91', runtimeRoot, async (_host, _code, settings) => {
    settings.onLine('STATE IS UNKNOWN - hard reboot now (hold Power for 15 seconds).');
    return '';
  }), /STATE IS UNKNOWN/);
});

test('release files resolve the kaiHEN 20261201.1 layout and mark extras optional', async () => {
  const ship = release(requiredRelease);
  try {
    const files = await nerisma.releaseFiles(ship);
    assert.deepEqual(files.map(file => file.name), ['bootstrap', 'ro', 'hen', 'game', 'attach', 'hbmenu']);
    const manifest = JSON.parse(nerisma.manifestSource(files).match(/= (.*);$/)[1]);
    assert.deepEqual(manifest.attach, {path: '/kaihen/bin/attach/subsdk', size: 5});
    assert.deepEqual(manifest.hbmenu, {path: '/hbmenu.nro', size: 50, optional: true});
    fs.rmSync(path.join(ship, 'sdcard/kaihen/bin/attach'), {recursive: true});
    await assert.rejects(nerisma.releaseFiles(ship), /missing attach/);
  } finally {
    fs.rmSync(ship, {recursive: true, force: true});
  }
});

test('kaiHEN install stages missing SD files before the run', async () => {
  const ship = release(requiredRelease);
  try {
    const {kaihen} = await nerisma.payloads(runtimeRoot);
    const fake = loader(kaihen, {present: ['bootstrap', 'ro', 'game', 'attach']});
    await nerisma.installKaiHEN('10.0.0.91', runtimeRoot, {ship, transport: fake.transport});
    const sink = fake.calls.find(isSink);
    assert.deepEqual(JSON.parse(sink.match(/__KH_SINK_MANIFEST = (.*);/)[1]).files.map(file => file.name), ['hen', 'hbmenu']);
    assert.equal(fake.calls.filter(code => code.includes('var T = ')).length, 3);
    const run = fake.calls.findIndex(code => code.startsWith("(globalThis.__KH_MODE='run')"));
    assert.equal(fake.calls[run + 1], 'globalThis.__KH_SKIP=["dx","probes"];');
    assert.equal(fake.calls[run + 2], kaihen);
  } finally {
    fs.rmSync(ship, {recursive: true, force: true});
  }
});

test('kaiHEN install copies one file at a time when the heap rejects the full set', async () => {
  const ship = release(requiredRelease);
  try {
    const {kaihen} = await nerisma.payloads(runtimeRoot);
    const fake = loader(kaihen, {heapLimit: 300000});
    await nerisma.installKaiHEN('10.0.0.91', runtimeRoot, {ship, transport: fake.transport});
    assert.equal(fake.calls.filter(isSink).length, 7);
    assert.equal(fake.calls.filter(code => code === kaihen).length, 8);
  } finally {
    fs.rmSync(ship, {recursive: true, force: true});
  }
});

test('kaiHEN install needs a CivSwitchFS session and reports the failed stage', async () => {
  const ship = release(requiredRelease);
  try {
    const {kaihen} = await nerisma.payloads(runtimeRoot);
    await assert.rejects(nerisma.installKaiHEN('10.0.0.91', runtimeRoot,
      {ship, transport: loader(kaihen, {noSession: true}).transport}), /Run CivSwitchFS first/);
    const present = nerisma.RELEASE_FILES.map(([name]) => name);
    await assert.rejects(nerisma.installKaiHEN('10.0.0.91', runtimeRoot,
      {ship, transport: loader(kaihen, {present, runFailure: 'session closed'}).transport}),
    /FAILED at stage 'bootstrap': session closed/);
  } finally {
    fs.rmSync(ship, {recursive: true, force: true});
  }
});

test('the loader sender streams lines and keeps the final unterminated line', async () => {
  const server = net.createServer({allowHalfOpen: true}, socket => {
    socket.resume();
    socket.on('end', () => socket.end('first\nsecond'));
  });
  await new Promise(resolve => server.listen(9026, '127.0.0.1', resolve));
  try {
    const lines = [];
    assert.equal(await nerisma.send('127.0.0.1', 'code', {timeoutMs: 5000, onLine: line => lines.push(line)}),
      'first\nsecond\n');
    assert.deepEqual(lines, ['first', 'second']);
  } finally {
    server.close();
  }
});
