#!/usr/bin/env node
// Acquire SmileBASIC RPC, then start RO and HEN from the supplied package.
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const readline = require('node:readline');

const runScript = path.join(__dirname, 'run.cjs');

function usage(exitCode) {
  console.log('Usage: node hen.cjs --dir PACKAGE_DIRECTORY [PC-LAN-IP]');
  console.log('Start with SmileBASIC open at its Direct-mode prompt.');
  process.exit(exitCode);
}

const args = process.argv.slice(2);
if (args.includes('--help')) usage(0);
const dirOption = args.indexOf('--dir');
if (dirOption < 0 || dirOption + 1 >= args.length) usage(1);
const ship = path.resolve(args[dirOption + 1]);
args.splice(dirOption, 2);
if (args.length > 1 || args.some(arg => arg.startsWith('-'))) usage(1);
const host = args[0];

function isFile(file) {
  return fs.statSync(file, {throwIfNoEntry: false})?.isFile() ?? false;
}

// The host reads these itself during acquisition: the RO payload and the
// native bootstrap. A release keeps RO with HEN and hbloader in
// sdcard/kaihen/bin; releases up to 20261123 have it at ro/main.
// bootstrap.bin is not an SD-card file.
const roImage = isFile(path.join(ship, 'sdcard/kaihen/bin/ro/main'))
  ? path.join(ship, 'sdcard/kaihen/bin/ro/main')
  : path.join(ship, 'ro/main');
for (const file of [roImage, path.join(ship, 'bootstrap.bin')]) {
  if (!isFile(file)) {
    throw Error(`Missing package file: ${file}`);
  }
}
if (!fs.statSync(runScript, {throwIfNoEntry: false})?.isFile()) {
  throw Error(`Missing ns2jb run.cjs: ${runScript}`);
}

// Every file under the release's sdcard/ goes to the SD card at the same
// path: the folder mirrors the card. A release without it is an older, flat
// one, whose SD-card files are at known paths.
function collectSdcardFiles(root) {
  const files = [];
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      if (entry.name.startsWith('.')) continue;
      const child = path.join(dir, entry.name);
      const target = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(child, target);
      else if (entry.isFile()) files.push({source: child, target});
    }
  };
  walk(root, '');
  return files;
}

function sdcardFiles(ship) {
  const sdcard = path.join(ship, 'sdcard');
  if (fs.statSync(sdcard, {throwIfNoEntry: false})?.isDirectory()) {
    return collectSdcardFiles(sdcard);
  }
  // A flat release: the files that went to the SD card, by their paths.
  const files = [
    {source: path.join(ship, 'hbmenu.nro'), target: '/hbmenu.nro'},
    {source: path.join(ship, 'hen/main'), target: '/kaihen/bin/hen/main'},
    {source: path.join(ship, 'game/main'), target: '/kaihen/bin/game/main'},
  ];
  for (const entry of fs.readdirSync(path.join(ship, 'programs'), {withFileTypes: true})) {
    if (entry.isFile() && !entry.name.startsWith('.')) {
      files.push({source: path.join(ship, 'programs', entry.name), target: `/switch/${entry.name}`});
    }
  }
  for (const file of files) {
    if (!fs.statSync(file.source, {throwIfNoEntry: false})?.isFile()) {
      throw Error(`Missing package file: ${file.source} (the release has no sdcard/ folder)`);
    }
  }
  return files;
}

// SD-card files that an older release put on the card and a newer one
// replaced. Each is deleted when the release has its replacement.
// OunceShell moved into switch/ounceshell/, the folder that holds its
// settings, so that the menu shows the folder as the program.
const replacedFiles = [
  {path: '/switch/ounceshell.nro', replacement: '/switch/ounceshell/ounceshell.nro'},
];

function filesToDelete(files) {
  const targets = new Set(files.map(file => file.target));
  return replacedFiles.filter(file => targets.has(file.replacement)).map(file => file.path);
}

let acquisition;

function observe(child) {
  const seen = [];
  let exitCode;
  const lines = readline.createInterface({input: child.stdout});
  child.once('exit', code => { exitCode = code; });
  lines.on('line', line => {
    seen.push(line);
  });
  return {
    seen,
    waitFor(fragment, timeoutMs) {
      if (seen.some(line => line.includes(fragment))) return Promise.resolve();
      if (exitCode !== undefined) {
        return Promise.reject(Error(`Process exited before ${fragment}: ${exitCode}`));
      }
      return new Promise((resolve, reject) => {
        let timer;
        const finish = error => {
          if (timer) clearTimeout(timer);
          lines.off('line', onLine);
          child.off('exit', onExit);
          child.off('error', onError);
          error ? reject(error) : resolve();
        };
        const onLine = line => {
          if (line.includes(fragment)) finish();
        };
        const onExit = code => finish(Error(`Process exited before ${fragment}: ${code}`));
        const onError = error => finish(error);
        lines.on('line', onLine);
        child.once('exit', onExit);
        child.once('error', onError);
        if (timeoutMs) timer = setTimeout(() => finish(Error(`Timed out waiting for ${fragment}`)), timeoutMs);
      });
    },
  };
}

function stopChildren() {
  acquisition?.kill();
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stopChildren);

async function main() {
  const env = {...process.env,
    NS2_BASIC_ARITY: process.env.NS2_BASIC_ARITY || '9',
    NS2_RO_IMAGE: roImage};
  acquisition = spawn(process.execPath, [runScript, '--rpc', ...(host ? [host] : [])],
    {stdio: ['inherit', 'pipe', 'inherit'], env});
  // Forward bytes as they arrive: run.cjs's address prompt has no newline.
  acquisition.stdout.pipe(process.stdout);
  const rpcOutput = observe(acquisition);
  await rpcOutput.waitFor('RO frontend verified');
  const folder = rpcOutput.seen.filter(line => line.startsWith('Run folder: ')).at(-1);
  if (!folder) throw Error('ns2jb did not print its run folder');
  const run = path.resolve(folder.slice('Run folder: '.length));
  const result = JSON.parse(fs.readFileSync(path.join(run, 'result.json')));
  if (!result.verified || result.rpc?.state !== 'listening') {
    throw Error('The held ns2jb RPC is not ready');
  }

  process.env.NS2_RUN_DIR = run;
  const files = sdcardFiles(ship);
  const {main: startHen} = require(path.join(run, 'switch2/ro/start-hen.cjs'));
  try {
    const started = await startHen(path.join(ship, 'bootstrap.bin'), files, filesToDelete(files));
    console.log(`HEN PID ${started.pid}; startup record: ${started.file}`);
  } catch (error) {
    console.error(`HEN startup failed; SmileBASIC RPC remains live in ${run}`);
    console.error(error.stack);
    process.exitCode = 1;
    return;
  }

  console.log('HEN launch completed! Please quit SmileBASIC and launch a Switch 2 game while holding the R button, on the second launch you will get hbmenu');
  console.log('Keep this process running until SmileBASIC closes.');
  if (acquisition.exitCode === null) {
    await new Promise(resolve => acquisition.once('exit', resolve));
  }
}

main().catch(error => {
  console.error(error.stack);
  stopChildren();
  process.exitCode = 1;
});
