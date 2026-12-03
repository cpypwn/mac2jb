#!/usr/bin/env node
'use strict';
process.umask(0o077);
const fs = require('node:fs/promises');
const sync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const check = (value, message) => {if (!value) throw Error(message);};
async function privatePath(file, directory = false) {
  const absolute = path.resolve(file), info = await fs.lstat(absolute);
  check(!info.isSymbolicLink() && (directory ? info.isDirectory() : info.isFile()) &&
    info.uid === process.getuid() && (info.mode & 0o077) === 0 &&
    await fs.realpath(absolute) === absolute, 'Expected a private owned session path: ' + absolute);
  return absolute;
}
async function json(file) {await privatePath(file); return JSON.parse(await fs.readFile(file,'utf8'));}
async function patchedHostSource(root, directory) {
  const runs = path.dirname(directory), host = path.dirname(runs);
  const vendor = await fs.realpath(path.join(root, 'vendor'));
  const hostName = path.basename(host);
  if (path.basename(runs) !== 'runs' || path.dirname(host) !== vendor ||
      hostName !== 'ns2jb' && !/^ns2-savekit-host-[A-Za-z0-9]{6}$/.test(hostName)) return null;
  if (hostName === 'ns2jb' && !sync.existsSync(path.join(root, 'selected-host.json'))) return null;
  const {selectedProfile, sourceDigest} = require('./host-profiles.cjs');
  const profile = selectedProfile(root);
  if (hostName === 'ns2jb' && sourceDigest(host, profile) === profile.sourceSha256) return null;
  await privatePath(host, true);
  await privatePath(runs, true);
  check(profile.supportsSaveKit,
    'The patched host requires a selected SaveKit-capable source.');
  const savekit = require('./prepare-seedsow-host.cjs');
  const expected = savekit.expectedPatchedSource(root, profile.id);
  const original = expected.sourceDirectory;
  const overlays = new Set([
    'engine/shared/ipc.cjs', 'engine/switch2/ro/ncm.cjs',
    'engine/switch2/app/filesystem.cjs',
    'engine/switch2/app/mounted-save.cjs'
  ]);
  const hash = file => crypto.createHash('sha256').update(sync.readFileSync(file)).digest('hex');
  function compare(relative = '') {
    const entries = folder => sync.readdirSync(path.join(folder, relative), {withFileTypes: true})
      .filter(entry => relative || entry.name !== 'runs').sort((a, b) => a.name.localeCompare(b.name));
    const expected = entries(original), actual = entries(host);
    check(expected.length === actual.length, 'The patched host source contains unexpected files.');
    for (let index = 0; index < expected.length; index++) {
      const entry = expected[index], found = actual[index];
      const name = path.join(relative, entry.name), file = path.join(host, name);
      const info = sync.lstatSync(file);
      check(entry.name === found.name && entry.isDirectory() === found.isDirectory() &&
        entry.isFile() === found.isFile() && !info.isSymbolicLink() &&
        info.uid === process.getuid() && (info.mode & 0o022) === 0 &&
        sync.realpathSync(file) === file, 'The patched host source contains an untrusted path: ' + name);
      if (entry.isDirectory()) compare(name);
      else {
        check(entry.isFile() && found.isFile(), 'The patched host source contains an unexpected entry: ' + name);
        const reference = overlays.has(name) ? savekit.overlayPath(root, profile.id, name) :
          path.join(original, name);
        check(hash(file) === hash(reference), 'The patched host source changed: ' + name);
      }
    }
  }
  compare();
  const digest = sourceDigest(host, profile);
  check(digest === expected.sourceSha256, 'The patched host source changed.');
  return {directory: host, digest, profileId: profile.id};
}
async function validateRun(root, candidate, verifySession) {
  const directory = await privatePath(candidate,true);
  const civ = /\/civswitch-fs-[a-f0-9]{16}\/port\/engine\/runs\/switch2-[A-Za-z0-9_-]+$/.test(directory);
  const artemis = /\/artemis-fs-[a-f0-9]{16}\/port\/engine\/runs\/switch2-[A-Za-z0-9_-]+$/.test(directory);
  const runs = await fs.realpath(path.join(root,'vendor/ns2jb/runs')).catch(error=>{
    if(error.code==='ENOENT')return null;throw error;
  });
  const patched = await patchedHostSource(root, directory);
  if(path.dirname(directory)!==runs && !patched)
    await require('./rpc-attachment.cjs').validateManifest(root,directory);
  const proof = await verifySession(directory);
  const connection = await json(path.join(directory,'connection.json'));
  if (patched) {
    const result = await json(path.join(directory, 'result.json'));
    check(result.sourceSha256 === patched.digest, 'The held run does not match its patched host source.');
  }
  if (civ) await require('./prepare-civswitch-savekit.cjs').verifyPreparedRun(null, directory);
  if (artemis) await require('./prepare-artemis-fs.cjs').verifyPreparedRun(null, directory);
  const target = artemis ? 'artemis-seedsow' : civ ? 'civ7' : 'switch2';
  check(proof.root === directory && proof.session === path.basename(directory) &&
    Number.isSafeInteger(connection.port) && connection.port >= 1 && connection.port <= 65535 &&
    connection.addresses?.session === proof.session && connection.addresses?.target === target &&
    connection.addresses?.platform === 2, 'The held native connection belongs to another session.');
  for (const name of ['scratch','main','sdk',...(civ || artemis ? [] : ['backing','controller'])])
    check(Number.isSafeInteger(connection.addresses[name]) && connection.addresses[name] >= 4096 &&
      connection.addresses[name] < 2 ** 39, 'Invalid held native address: ' + name);
  if (civ || artemis) check(connection.addresses.backing === 0 && connection.addresses.controller === 0,
    'The filesystem bridge has unexpected reserved addresses.');
  return {directory,proof,connection,...(patched ? {trustedSource: {
    profileId: patched.profileId, directory: patched.directory, sourceSha256: patched.digest
  }} : {})};
}
module.exports={validateRun,patchedHostSource};
