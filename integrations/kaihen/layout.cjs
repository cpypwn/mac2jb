'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT_FILES = Object.freeze([
  'ro/main', 'hen/main', 'game/main', 'bootstrap.bin', 'hbmenu.nro',
]);

const SDCARD_FILES = Object.freeze({
  'ro/main': 'sdcard/kaihen/bin/ro/main',
  'hen/main': 'sdcard/kaihen/bin/hen/main',
  'game/main': 'sdcard/kaihen/bin/game/main',
  'hbmenu.nro': 'sdcard/hbmenu.nro',
});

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

function detectLayout(root) {
  return isDirectory(path.join(root, 'sdcard')) ? 'sdcard' : 'flat';
}

function place(source, destination) {
  if (!isFile(source)) return false;
  fs.mkdirSync(path.dirname(destination), {recursive: true});
  fs.copyFileSync(source, destination);
  return true;
}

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
  return {layout, created};
}

function requiredFiles() {
  return [...ROOT_FILES, ...Object.keys(SDCARD_PROGRAMS)];
}

module.exports = {detectLayout, normalizeRelease, requiredFiles, isFile};
