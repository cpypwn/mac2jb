#!/usr/bin/env node
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');

const base = __dirname;
const provenance = require('./provenance.json');

function validIPv4(value) {
  const parts = value.split('.');
  return parts.length === 4 && parts.every(part =>
    /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

async function verifyFiles() {
  for (const [name, expected] of Object.entries(provenance.files)) {
    const file = path.join(base, 'upstream', name);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error(`Invalid bundled source file: ${name}`);
    const actual = crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
    if (actual !== expected) throw Error(`Bundled source checksum mismatch: ${name}`);
  }
}

async function run() {
  const [, , command, address] = process.argv;
  if (command !== '--check' && command !== '--host')
    throw Error('Usage: launch.cjs --check | --host SWITCH_IPV4');
  if (command === '--host' && (!address || !validIPv4(address)))
    throw Error('Enter a valid Switch IPv4 address');
  await verifyFiles();
  if (command === '--check') {
    process.stdout.write('Bundled MCSwitchFS-kaiHEN installer verified\n');
    return;
  }

  const persistDir = path.join(base, 'upstream', 'dist', 'persist');
  let child;
  let output = '';
  child = spawn(process.execPath,
    [path.join(persistDir, 'persist-send.mjs'), address],
    {cwd: persistDir, stdio: ['ignore', 'pipe', 'pipe']});
  const forward = data => {
    const value = String(data);
    output = (output + value).slice(-65536);
    process.stdout.write(value);
  };
  child.stdout.on('data', forward);
  child.stderr.on('data', forward);
  const terminate = () => child.kill('SIGTERM');
  process.once('SIGTERM', terminate);
  process.once('SIGINT', terminate);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (code !== 0) throw Error(`MCSwitchFS installer exited with code ${code}`);
    if (!output.includes('=== committed'))
      throw Error('Installer did not confirm a committed persistence deploy');
  } finally {
    process.off('SIGTERM', terminate);
    process.off('SIGINT', terminate);
    if (child?.pid && !child.killed && child.exitCode === null) child.kill('SIGTERM');
  }
}

run().catch(error => {
  process.stderr.write(`MCSwitchFS install failed: ${error.message}\n`);
  process.exitCode = 1;
});
