'use strict';

// kaiHEN release layouts.
//
// Releases up to 20261117.1 shipped a flat tree: ro/main, hen/main,
// game/main, bootstrap.bin, hbmenu.nro and programs/ounceshell.nro at the
// archive root. Releases from 20261127 ship an sdcard/ tree that mirrors the
// console's SD card instead: sdcard/kaihen/bin/{ro,hen,game}/main,
// sdcard/hbmenu.nro and sdcard/switch/ounceshell.nro. bootstrap.bin stayed
// at the archive root in both layouts.
//
// The bundled hosts read the flat paths: the Civ7 host and the ns2jb host
// both read ro/main, hen/main, game/main, bootstrap.bin and hbmenu.nro from
// the package root, and both list programs/ to stage its files on the card.
// So after extraction we present one flat tree to every host, whichever
// layout the release used.

const fs = require('node:fs');
const path = require('node:path');

// The files every host reads from the root of the package tree.
const ROOT_FILES = Object.freeze([
  'ro/main', 'hen/main', 'game/main', 'bootstrap.bin', 'hbmenu.nro',
]);

// Where the sdcard/ layout keeps the files the hosts read from the root.
// bootstrap.bin is not listed: every release keeps it at the archive root.
const SDCARD_FILES = Object.freeze({
  'ro/main': 'sdcard/kaihen/bin/ro/main',
  'hen/main': 'sdcard/kaihen/bin/hen/main',
  'game/main': 'sdcard/kaihen/bin/game/main',
  'hbmenu.nro': 'sdcard/hbmenu.nro',
});

// The sdcard/ layout moved OunceShell out of programs/. 20261127 kept it
// directly in switch/, and 20261127.1 onwards give it its own folder.
const SDCARD_PROGRAMS = Object.freeze({
  'programs/ounceshell.nro': Object.freeze([
    'sdcard/switch/ounceshell/ounceshell.nro',
    'sdcard/switch/ounceshell.nro',
  ]),
});

function isFile(file) {
  try { return fs.statSync(file, {throwIfNoEntry: false})?.isFile() === true; }
  catch { return false; }
}

function isDirectory(file) {
  try { return fs.statSync(file, {throwIfNoEntry: false})?.isDirectory() === true; }
  catch { return false; }
}

// Which layout this extracted release uses. A release with sdcard/ is the
// current one; the flat layout is the older one.
function detectLayout(root) {
  return isDirectory(path.join(root, 'sdcard')) ? 'sdcard' : 'flat';
}

// Copy a release file to the flat path the hosts read. Returns false when
// the source is absent, so a partially matching release is still rejected
// by the caller's own required-file checks.
function place(source, destination) {
  if (!isFile(source)) return false;
  fs.mkdirSync(path.dirname(destination), {recursive: true});
  fs.copyFileSync(source, destination);
  return true;
}

// Present the extracted release as the flat tree the bundled hosts expect.
// Returns the layout and the files that were created.
function normalizeRelease(root) {
  const layout = detectLayout(root);
  if (layout === 'flat') return {layout, created: []};
  const created = [];
  for (const [flat, sdcard] of Object.entries(SDCARD_FILES)) {
    if (place(path.join(root, sdcard), path.join(root, flat))) created.push(flat);
  }
  for (const [flat, candidates] of Object.entries(SDCARD_PROGRAMS)) {
    for (const sdcard of candidates) {
      if (place(path.join(root, sdcard), path.join(root, flat))) {
        created.push(flat);
        break;
      }
    }
  }
  // The release keeps the same files under sdcard/; the hosts read the flat
  // copies above, so both trees stay available on disk.
  return {layout, created};
}

// The flat paths a host needs, whether the release shipped them flat or
// under sdcard/. A host that reads them after normalizeRelease() always
// finds them.
function requiredFiles() {
  return [...ROOT_FILES, ...Object.keys(SDCARD_PROGRAMS)];
}

module.exports = {detectLayout, normalizeRelease, requiredFiles, isFile};
