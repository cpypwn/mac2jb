#!/usr/bin/env node
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const base = __dirname;
const provenance = require('./provenance.json');

async function verifyFiles(root = path.join(base, 'upstream')) {
  for (const [name, expected] of Object.entries(provenance.files)) {
    const file = path.join(root, name);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error(`Invalid bundled file: ${name}`);
    const actual = crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
    if (actual !== expected) throw Error(`Bundled file checksum mismatch: ${name}`);
  }
}

async function deploy(sdRoot, root = path.join(base, 'upstream')) {
  if (!sdRoot) throw Error('Choose an SD card folder');
  const resolved = path.resolve(sdRoot);
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat || !stat.isDirectory()) throw Error('Choose an existing SD card folder');
  await verifyFiles(root);
  const destination = path.join(resolved, provenance.sdPath);
  await fs.mkdir(path.dirname(destination), {recursive: true});
  await fs.copyFile(path.join(root, provenance.nro), destination);
  return destination;
}

async function run(argv = process.argv.slice(2)) {
  const [command, target] = argv;
  if (command === '--check') {
    await verifyFiles();
    process.stdout.write('Bundled ShareBridge verified\n');
    return;
  }
  if (command === '--deploy') {
    const destination = await deploy(target);
    process.stdout.write(`ShareBridge app copied to ${destination}\n`);
    return;
  }
  throw Error('Usage: launch.cjs --check | --deploy SD_ROOT');
}

if (require.main === module) {
  run().catch(error => {
    process.stderr.write(`ShareBridge failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {verifyFiles, deploy, run};
