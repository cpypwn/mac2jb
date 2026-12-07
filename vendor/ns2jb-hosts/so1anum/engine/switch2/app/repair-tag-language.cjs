// Repair SmileBASIC's saved "last language with successful tag retrieval" byte.
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const {Session, live, check} = require('./session.cjs');
const mounted = require('./mounted-save.cjs');
const filesystem = require('./filesystem.cjs');
const {CONFIG_BYTES, LANGUAGE_OFFSET, repairConfig} = require('../tag-language.cjs');
const {writeFileAtomic} = require('../../shared/atomic-write.cjs');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const pointer = bytes => Number(bytes.readBigUInt64LE());

async function applicationState(s, configSha256) {
  const predicate = Buffer.from('084576397f02086be0079f1a', 'hex');
  const setter = Buffer.from('08443639092853b928010032082813b9', 'hex');
  const layouts = [
    {version: '4.4.9', predicate: 0x175d78, setter: 0x1a0818,
      languagePointer: 0x9cab28, configPointer: 0x9ca738},
    {version: '4.4.6-demo', predicate: 0x178740, setter: 0x1a0bb0,
      languagePointer: 0x9cab18, configPointer: 0x9ca720},
  ];
  const matches = [];
  for (const layout of layouts) {
    if ((await s.read(live.main + layout.predicate, predicate.length))
      .equals(predicate) &&
      (await s.read(live.main + layout.setter, setter.length)).equals(setter))
      matches.push(layout);
  }
  check(matches.length === 1,
    'SmileBASIC tag-language code does not match one supported layout');
  const layout = matches[0];

  const languagePointer = pointer(await s.read(
    live.main + layout.languagePointer, 8));
  const configPointer = pointer(await s.read(
    live.main + layout.configPointer, 8));
  check(languagePointer > 0 && languagePointer < 2 ** 39 &&
    configPointer > 0 && configPointer < 2 ** 39, 'SmileBASIC state pointers are invalid');
  const language = (await s.read(languagePointer, 4)).readUInt32LE();
  check(language <= 0xff, 'SmileBASIC current language is out of range');
  const config = await s.read(configPointer, CONFIG_BYTES);
  check(hash(config) === configSha256,
    'In-memory config.dat differs from the mounted save');
  return {language, configPointer, config, version: layout.version};
}

async function readConfig(s, saveHandle) {
  const opened = await filesystem.openFile(s, saveHandle, '/config.dat');
  check(!opened.result && opened.handle, 'Save config.dat did not open');
  try {
    check(await filesystem.fileSize(s, opened.handle) === BigInt(CONFIG_BYTES),
      'Save config.dat size changed');
    return await filesystem.readFile(s, opened.handle, 0, CONFIG_BYTES);
  } finally {await s.close(opened.handle);}
}

async function backupConfig(bytes) {
  const directory = path.resolve('tag-language-backup');
  const file = path.join(directory, 'config.dat');
  const manifestFile = path.join(directory, 'manifest.json');
  const sha256 = hash(bytes);

  await fs.mkdir(directory, {mode: 0o700});
  const output = await fs.open(file, 'wx', 0o600);
  try {
    await output.writeFile(bytes);
    await output.sync();
  } finally {await output.close();}

  const stored = await fs.readFile(file);
  check(stored.equals(bytes) && hash(stored) === sha256,
    'Host config.dat backup did not verify');
  const manifest = {kind: 'ns2jb-smilebasic-config-backup', version: 1,
    session: live.session, created: new Date().toISOString(),
    file: 'config.dat', bytes: bytes.length, sha256};

  await writeFileAtomic(manifestFile,
    JSON.stringify(manifest, null, 2) + '\n');
  check(JSON.parse(await fs.readFile(manifestFile, 'utf8')).sha256 === sha256,
    'Host config.dat backup manifest did not verify');
  return {directory, file, manifest: manifestFile, bytes: bytes.length,
    sha256, verified: true};
}

async function main(mounts = null) {
  const resultFile = path.join(__dirname, 'tag-language-repair.json');
  const result = {session: live.session, started: new Date().toISOString(),
    verified: false, offset: LANGUAGE_OFFSET};
  const s = new Session('repair-tag-language-' + Date.now());
  try {
    await s.initialize();
    const saveHandle = await mounted.cloneMountedSave(s, mounts);
    const before = await readConfig(s, saveHandle);
    const beforeSha256 = hash(before);
    const app = await applicationState(s, beforeSha256);

    result.beforeSha256 = beforeSha256;
    result.backup = await backupConfig(before);
    const repair = repairConfig(before, app.language);
    check(repair.changed,
      'Tag-language save state already matches the current system language');
    Object.assign(result, {language: app.language, version: app.version,
      before: repair.before, after: repair.after,
      afterSha256: hash(repair.bytes)});

    // Keep the live object consistent so a later ordinary config save cannot restore the stale byte.
    await s.write(app.configPointer + LANGUAGE_OFFSET, Buffer.from([app.language]));
    check((await s.read(app.configPointer + LANGUAGE_OFFSET, 1))[0] === app.language,
      'In-memory config byte did not update');
    result.memoryUpdated = true;

    const opened = await filesystem.openFile(s, saveHandle, '/config.dat', 3);
    check(!opened.result && opened.handle, 'Save config.dat did not open read/write');
    try {
      await filesystem.writeFile(s, opened.handle, LANGUAGE_OFFSET, Buffer.from([app.language]));
      await filesystem.flushFile(s, opened.handle);
    } finally {await s.close(opened.handle);}
    await filesystem.commit(s, saveHandle);

    const after = await readConfig(s, saveHandle);
    check(after.equals(repair.bytes) && hash(after) === result.afterSha256,
      'Committed config.dat differs from the one-byte repair');
    result.consoleReadbackVerified = true;
    result.verified = true;
  } catch (error) {
    result.error = error.stack;
    throw error;
  } finally {
    result.completed = new Date().toISOString();
    await fs.writeFile(resultFile, JSON.stringify(result, null, 2) + '\n', {mode: 0o600});
    await s.cleanup();
  }
  console.log(JSON.stringify({file: resultFile, verified: true, offset: LANGUAGE_OFFSET,
    before: result.before, after: result.after, sha256: result.afterSha256}));
  return {file: resultFile, ...result};
}

module.exports = {main};
if (require.main === module) main().catch(error => {console.error(error.stack); process.exitCode = 1;});
