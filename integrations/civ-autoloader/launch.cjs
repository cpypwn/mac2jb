'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {consoleAddress} = require('../civswitch/install-persistent.cjs');
const persist = require('../civswitchfs-kaihen/launch.cjs');
const provenance = require('./provenance.json');

const backups = path.join(os.homedir(), 'Library', 'Application Support', 'mac2jb', 'Civ-Autoloader', 'backups');

function paths(runtimeRoot) {
  const root = path.resolve(runtimeRoot);
  return {
    bootstrap: path.join(root, 'integrations', 'civ-autoloader', 'dist', 'persist-bootstrap.js'),
    template: path.join(root, 'vendor', 'CivSwitch', 'installer-creator', 'save_template.bin'),
    backup: path.join(root, 'integrations', 'civswitch', 'backup-single.js')
  };
}

function verifyAssets(runtimeRoot) {
  const files = paths(runtimeRoot);
  for (const [file, expected] of [[files.bootstrap, provenance.persistBootstrapSha256],
    [files.template, provenance.saveTemplateSha256]]) {
    const actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (actual !== expected) throw Error('Bundled Civ-Autoloader file failed verification: ' + path.basename(file));
  }
  return files;
}

function install(host, runtimeRoot, transport = persist.send, options = {}) {
  return persist.install(host, runtimeRoot, transport, {
    backupRoot: path.join(backups, host),
    ...options,
    files: verifyAssets(runtimeRoot)
  });
}

async function main(args = process.argv.slice(2)) {
  if (args[0] !== 'install' || args.length !== 3) throw Error('usage: launch.cjs install SWITCH_IPV4 RUNTIME_ROOT');
  const host = consoleAddress(args[1]);
  persist.emit('progress', 'preflight', 'Checking bundled Civ-Autoloader files');
  return install(host, args[2]);
}

if (require.main === module) persist.run(main);

module.exports = {paths, verifyAssets, install, main};
