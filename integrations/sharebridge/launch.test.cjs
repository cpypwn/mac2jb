'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const launch = require('./launch.cjs');
const provenance = require('./provenance.json');

test('bundled ShareBridge files match provenance', async () => {
  await launch.verifyFiles();
});

test('deploy copies the verified app to the SD card path', async () => {
  const sd = await fs.mkdtemp(path.join(os.tmpdir(), 'mac2jb-sharebridge-'));
  try {
    const destination = await launch.deploy(sd);
    assert.equal(destination, path.join(sd, provenance.sdPath));
    const copied = crypto.createHash('sha256').update(await fs.readFile(destination)).digest('hex');
    assert.equal(copied, provenance.files[provenance.nro]);
  } finally {
    await fs.rm(sd, {recursive: true, force: true});
  }
});

test('deploy rejects a missing SD card folder', async () => {
  await assert.rejects(launch.deploy(path.join(os.tmpdir(), 'mac2jb-sharebridge-missing-dir-xyz')),
    /existing SD card folder/);
});

test('deploy rejects an empty target', async () => {
  await assert.rejects(launch.deploy(''), /Choose an SD card folder/);
});
