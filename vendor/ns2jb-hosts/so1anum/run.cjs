#!/usr/bin/env node
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const util = require('node:util');
const {listen} = require('./engine/lib/connection.cjs');
const {NativeClient} = require('./engine/lib/native.cjs');
const {qualify} = require('./engine/lib/qualify.cjs');
const {serve} = require('./engine/lib/bridge.cjs');

const port = 39380;
const save = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n', {mode: 0o600});
const DUMP_MARKER = '.ns2jb-firmware-dump.json';

async function prepareDumpDirectory(root = path.join(__dirname, 'dumps')) {
  const parent = path.dirname(root);
  await fs.mkdir(parent, {recursive: true, mode: 0o700});
  const previous = await fs.lstat(root).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (previous) {
    if (!previous.isDirectory() || previous.isSymbolicLink() ||
        previous.dev !== (await fs.stat(parent)).dev)
      throw Error('Refusing to clean a symlink, mount, or non-directory at ' + root);
    const marker = await fs.readFile(path.join(root, DUMP_MARKER), 'utf8').then(JSON.parse).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!marker || marker.kind !== 'ns2jb-system-code-dump' || marker.version !== 1) {
      if ((await fs.readdir(root)).length)
        throw Error('Refusing to clean an unrecognized nonempty dump directory: ' + root);
    }
    await fs.rm(root, {recursive: true});
  }
  await fs.mkdir(root, {mode: 0o700});
  await fs.writeFile(path.join(root, DUMP_MARKER), JSON.stringify({
    kind: 'ns2jb-system-code-dump', version: 1, started: new Date().toISOString()
  }, null, 2) + '\n', {flag: 'wx', mode: 0o600});
  return {root, cleaned: !!previous};
}

async function prepareFirmwareDump(session) {
  if (typeof session !== 'string' || !/^switch2-[A-Za-z0-9]+(?:-a[0-9]{3})?$/.test(session))
    throw Error('Invalid firmware-dump session name');
  const parent = path.join(__dirname, 'dumps');
  await fs.mkdir(parent, {recursive: true, mode: 0o700});
  const space = await fs.statfs(parent);
  if (BigInt(space.bavail) * BigInt(space.bsize) < 512n * 1024n * 1024n)
    throw Error('The optional system-code dump needs at least 512 MiB free on the computer before starting.');
  const prepared = await prepareDumpDirectory(path.join(parent, session));
  if (prepared.cleaned) console.log('Previous partial system-code dump removed from ' + prepared.root);
  console.log('System-code dump folder: ' + prepared.root);
  return prepared.root;
}

async function completedFirmwareDump(dumpDirectory) {
  const journal = JSON.parse(await fs.readFile(path.join(dumpDirectory, 'firmware-dump.json')));
  if (!journal.complete || !journal.inventory || !Array.isArray(journal.entries) ||
      journal.entries.length !== journal.inventory.total)
    throw Error('The system-code dump did not finish.');
  return journal;
}

function addresses(interfaces = os.networkInterfaces()) {
  return [...new Set(Object.values(interfaces).flat().filter(a =>
    a.family === 'IPv4' && !a.internal && a.netmask !== '255.255.255.255' &&
    !a.address.startsWith('169.254.')).map(a => a.address))];
}

async function chooseHost(args) {
  if (args.length > 1 || args.length === 1 && !net.isIPv4(args[0]))
    throw Error('Usage: node run.cjs [computer-IP]');
  if (args.length) return args[0];
  const choices = addresses();
  if (choices.length === 1) return choices[0];
  if (!choices.length) throw Error('Connect this computer to the console’s local network.');
  if (!process.stdin.isTTY)
    throw Error('Choose the address on the console’s network: node run.cjs IP\nAvailable: ' + choices.join(', '));
  choices.forEach((address, i) => console.log(`  ${i + 1}. ${address}`));
  const input = require('node:readline/promises').createInterface({input: process.stdin, output: process.stdout});
  try {
    const choice = await input.question('Which computer address can the Switch 2 reach? ');
    if (!/^[1-9][0-9]*$/.test(choice) || !choices[Number(choice) - 1]) throw Error('Choose one of the listed addresses.');
    return choices[Number(choice) - 1];
  } finally {input.close();}
}

function connectCommand(host, basicArgs = 5) {
  if (![5, 9].includes(basicArgs)) throw Error('Bootstrap argument count must be 5 or 9');
  return `V=START(${[port, ...host.split('.'),
    ...(basicArgs === 9 ? [0, 0, 0, 0] : [])].join(',')})`;
}

async function sourceDigest() {
  const names = ['run.cjs', 'rpc.cjs', 'dump-firmware.cjs', 'bootstrap.bas'];
  async function walk(folder) {
    for (const entry of await fs.readdir(path.join(__dirname, folder), {withFileTypes: true})) {
      const name = folder + '/' + entry.name;
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile()) names.push(name);
      else throw Error('Unexpected runtime file: ' + name);
    }
  }
  await walk('engine');
  const entries = [];
  for (const name of names.sort()) entries.push([name,
    crypto.createHash('sha256').update(await fs.readFile(path.join(__dirname, name))).digest('hex')]);
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

async function runEngine(directory, {dumpDirectory = null,
  repairTagLanguage = false, holdRpc = false} = {}) {
  if (dumpDirectory && repairTagLanguage)
    throw Error('Only one special operation may run at a time');
  const log = await fs.open(path.join(directory, 'run.log'), 'wx', 0o600);
  const originalDirectory = process.cwd();
  const originalLog = console.log, originalError = console.error;
  const environment = {
    NS2_FIRMWARE_DUMP_DIR: process.env.NS2_FIRMWARE_DUMP_DIR,
  };
  let logQueue = Promise.resolve();
  const append = (...values) => {
    const line = util.format(...values) + '\n';
    logQueue = logQueue.then(() => log.appendFile(line));
    return line;
  };
  try {
    const entry = repairTagLanguage ?
      'tag-repair-pipeline.cjs' : 'pipeline.cjs';
    const args = [
      ...(dumpDirectory ? ['--dump-firmware'] : []),
      ...(holdRpc ? ['--hold-rpc'] : []),
    ];
    if (dumpDirectory) process.env.NS2_FIRMWARE_DUMP_DIR = dumpDirectory;
    process.chdir(directory);
    console.log = (...values) => {
      const line = append(...values).trimEnd();
      if (/^[1-4]\/[1-4] |^Firmware: |^Save: |^Repair: /.test(line)) originalLog(line);
    };
    console.error = (...values) => {append(...values);};
    const implementation = require(path.join(directory, 'switch2', entry));
    if (typeof implementation.main !== 'function')
      throw Error(entry + ' has no in-process entry point');
    return await implementation.main(args);
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.chdir(originalDirectory);
    for (const [name, value] of Object.entries(environment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await logQueue;
    await log.close();
  }
}

function waitForStop(native) {
  return new Promise(resolve => {
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      native.connection.socket.off('close', disconnect);
      resolve(value);
    };
    const interrupt = () => finish('SIGINT');
    const terminate = () => finish('SIGTERM');
    const disconnect = () => finish('disconnected');
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', terminate);
    native.connection.socket.once('close', disconnect);
    if (native.connection.error || native.connection.socket.destroyed)
      finish('disconnected');
  });
}

async function main(args = process.argv.slice(2)) {
  const roFrontend = Boolean(process.env.NS2_RO_IMAGE);
  const rpcMode = args.includes('--rpc');
  args = args.filter(arg => arg !== '--rpc');
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage:\n' +
      '  node run.cjs [computer-IP]\n' +
      '  node run.cjs --rpc [computer-IP]\n' +
      '  node run.cjs --dump-firmware [computer-IP]\n' +
      '  node run.cjs --repair-tag-language [computer-IP]\n' +
      '  node run.cjs --bootstrap-only [computer-IP]\n' +
      'Switch 2 only. No npm install required. See README.md for the BASIC setup.');
    return;
  }
  let mode = 'exploit', hostArgs = args;
  if (args[0] === '--dump-firmware') {
    mode = 'firmware-dump'; hostArgs = args.slice(1);
  } else if (args[0] === '--repair-tag-language') {
    mode = 'repair-tags';
    hostArgs = args.slice(1);
  } else if (args[0] === '--bootstrap-only') {
    mode = 'bootstrap-only'; hostArgs = args.slice(1);
  }
  const dumpFirmware = mode === 'firmware-dump';
  if (roFrontend && dumpFirmware)
    throw Error('The RO frontend handoff does not run the firmware dump');
  if (rpcMode && !['exploit', 'firmware-dump'].includes(mode))
    throw Error('--rpc can be combined only with the exploit or firmware dump');
  const host = await chooseHost(hostArgs);
  const command = connectCommand(host);
  const workspace = path.join(__dirname, 'runs');
  await fs.mkdir(workspace, {recursive: true, mode: 0o700});
  const directory = await fs.mkdtemp(path.join(workspace, 'switch2-'));
  const session = path.basename(directory);
  const dumpDirectory = dumpFirmware ? await prepareFirmwareDump(session) : null;
  await fs.writeFile(path.join(directory, 'connect.txt'), command + '\n', {mode: 0o600});
  const result = {platform: 2, mode, session, sourceSha256: await sourceDigest(),
    started: new Date().toISOString(), verified: false};
  const stateFile = path.join(directory, 'session.json');
  const state = {session, pid: process.pid, mode, status: 'waiting', ready: false,
    started: result.started, updated: result.started, connectionError: null};
  const updateState = async values => {
    Object.assign(state, values, {updated: new Date().toISOString()});
    await save(stateFile, state);
  };
  await save(stateFile, state);
  let native, bridge, lifecycle, released = false, failure;
  try {
    const connected = await listen({host, port, onWaiting() {
      console.log(`Waiting for Switch 2 at ${host}:${port}.`);
      console.log('In a freshly opened SmileBASIC, load the saved bootstrap and enter:');
      console.log('  RUN\n  REMOVE NSR,&H60000000,&H3FFFFFFF');
      console.log('After the expected Out of memory message, enter:');
      console.log('  ' + command);
      console.log('For the original nine-argument bootstrap, use:');
      console.log('  ' + connectCommand(host, 9));
      console.log('Run folder: ' + directory);
    }});
    native = new NativeClient(connected.connection, connected.addresses);
    console.log('Connected. Checking the application...');
    result.bootstrap = await qualify(native);
    if (native.protocol === 1)
      result.bootstrap.legacyBatch = await native.enableLegacyBatch();
    bridge = await serve(native);
    bridge.keepAwake(result.bootstrap.activity);
    await save(path.join(directory, 'connection.json'), {port: bridge.port,
      addresses: {...connected.addresses, session, target: 'switch2'}});
    for (const name of ['shared', 'switch2'])
      await fs.cp(path.join(__dirname, 'engine', name),
        path.join(directory, name), {recursive: true});
    await updateState({status: 'running', ready: true});
    if (mode === 'bootstrap-only') {
      console.log('Bootstrap RPC ready. Stop with Ctrl-C.');
      const reason = await waitForStop(native);
      if (reason === 'disconnected')
        throw Error('Bootstrap RPC disconnected unexpectedly');
      result.verified = true;
      result.stoppedBy = reason;
    } else {
      lifecycle = await runEngine(directory, {dumpDirectory,
        repairTagLanguage: mode === 'repair-tags',
        holdRpc: rpcMode});
      if (mode === 'repair-tags') {
        result.pipeline = lifecycle.pipeline;
        result.repair = lifecycle.result;
        if (!result.pipeline.verified || !result.repair.verified ||
            !result.repair.backup?.verified)
          throw Error('SmileBASIC tag-language repair did not finish verification');
        result.verified = true;
      } else {
        result.fs = lifecycle.result;
        if (dumpFirmware) result.firmwareDump = await completedFirmwareDump(dumpDirectory);
        if (lifecycle?.held) {
          if (!result.fs.verified || !result.fs.restored || !result.fs.retainedEndpoint?.ready ||
              !result.fs.cleanup?.deferred)
            throw Error('RO verification or retained RPC setup did not finish.');
          result.verified = true;
          result.rpc = {state: 'listening', opened: new Date().toISOString()};
          await updateState({status: 'rpc-ready'});
          await save(path.join(directory, 'result.json'), result);
          console.log((roFrontend ? 'RO frontend verified. ' : 'RPC ready. ') +
            'SmileBASIC RPC and FS memory endpoint remain live.');
          console.log('Run folder: ' + directory);
          console.log('Stop with Ctrl-C; do not close SmileBASIC until cleanup finishes.');
          const reason = await waitForStop(native);
          result.rpc = {...result.rpc, state: 'closing', reason};
          await lifecycle.release(reason);
          released = true;
          result.fs = lifecycle.result;
          if (!result.fs.cleanup?.cleanedUp)
            throw Error('Held FS resources did not clean up.');
          result.rpc = {...result.rpc, state: 'closed', closed: new Date().toISOString()};
          if (reason === 'disconnected')
            throw Error('Held RPC disconnected before cleanup; restart the console.');
        } else if (!result.fs.verified || !result.fs.restored || !result.fs.cleanup?.cleanedUp) {
          throw Error('Exploit execution, restoration, or cleanup did not finish.');
        }
        result.verified = true;
      }
    }
  } catch (error) {
    result.error = error.message;
    failure = error;
    state.connectionError = native?.connection.error?.message || error.message;
  }
  finally {
    if (lifecycle?.held && !released) {
      try {await lifecycle.release('runner cleanup'); released = true;}
      catch (error) {(result.cleanupErrors ||= []).push({name: 'held FS endpoint', error: error.message}); failure ||= error;}
    }
    for (const [name, close] of [['bridge', () => bridge?.close()], ['connection', () => native?.stop()]]) {
      try {await close();}
      catch (error) {(result.cleanupErrors ||= []).push({name, error: error.message}); failure ||= error;}
    }
    result.completed = new Date().toISOString();
    await save(path.join(directory, 'result.json'), result);
    await updateState({status: 'stopped', ready: false,
      connectionError: state.connectionError});
  }
  if (failure) throw Error(failure.message + '\nDetails: ' + directory);
  if (mode === 'firmware-dump')
    console.log('Firmware dump verified. Original instructions restored and scratch cleaned up.');
  else if (mode === 'repair-tags') {
    console.log('SmileBASIC tag-language state repaired and verified.');
    console.log('Original config.dat backup: ' + result.repair.backup.file);
  }
  else if (mode === 'exploit') console.log(result.rpc ?
    'RPC closed and FS resources released.' :
    'Exploit verified and FS resources released.');
  if (dumpFirmware) console.log('System-program CodeFS dump: ' +
    path.join(dumpDirectory, 'firmware-dump.json'));
  if (mode === 'exploit' || mode === 'firmware-dump')
    console.log('Restart the console when finished.');
  return result;
}

module.exports = {main, prepareDumpDirectory};
if (require.main === module)
  main().catch(error => {console.error(error.message); process.exitCode = 1;});
