'use strict';

// kaiHEN release layouts.
//
// Releases up to 20261117.1 shipped a flat tree: ro/main, hen/main,
// game/main, bootstrap.bin, hbmenu.nro and programs/ounceshell.nro at the
// archive root. Releases from 20261128.1 ship an sdcard/ tree that mirrors
// the console's SD card instead: sdcard/kaihen/bin/{ro,hen,game}/main,
// sdcard/kaihen/bin/bootstrap.bin, sdcard/hbmenu.nro and
// sdcard/switch/ounceshell/ounceshell.nro.
//
// The bundled hosts read the flat paths: the Civ7 host and the ns2jb host
// both read ro/main, hen/main, game/main, bootstrap.bin and hbmenu.nro from
// the package root, and both list programs/ to stage its files on the card.
// So after extraction we present one flat tree to every host, whichever
// layout the release used, and record where each program file belongs on
// the card.
//
// The card layout matters too: releases up to 20261127 kept OunceShell at
// /switch/ounceshell.nro, and releases from 20261128 moved it to
// /switch/ounceshell/ounceshell.nro. The release itself says where its
// files go, so we take the targets from the tree instead of assuming.

const fs = require('node:fs');
const path = require('node:path');

// The files every host reads from the root of the package tree.
const ROOT_FILES = Object.freeze([
  'ro/main', 'hen/main', 'game/main', 'bootstrap.bin', 'hbmenu.nro',
]);

// Where the sdcard/ layout keeps the same files.
const SDCARD_FILES = Object.freeze({
  'ro/main': 'sdcard/kaihen/bin/ro/main',
  'hen/main': 'sdcard/kaihen/bin/hen/main',
  'game/main': 'sdcard/kaihen/bin/game/main',
  'bootstrap.bin': 'sdcard/kaihen/bin/bootstrap.bin',
  'hbmenu.nro': 'sdcard/hbmenu.nro',
});

// The sdcard/ layout moved OunceShell from programs/ounceshell.nro to
// switch/ounceshell/ounceshell.nro.
const SDCARD_PROGRAMS = Object.freeze({
  'programs/ounceshell.nro': 'sdcard/switch/ounceshell/ounceshell.nro',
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
  for (const [flat, sdcard] of Object.entries(SDCARD_PROGRAMS)) {
    if (place(path.join(root, sdcard), path.join(root, flat))) created.push(flat);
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

module.exports = {ROOT_FILES, SDCARD_FILES, SDCARD_PROGRAMS,
  detectLayout, normalizeRelease, requiredFiles, isFile, isDirectory};
