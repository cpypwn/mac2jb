// Open a PFS0 application package through the retained FS root. Loader sees
// its entries as root-relative CodeFS files; no files are extracted to /tmp.
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const {pathRequest} = require('./file-common.cjs');
const filesystem = require('../app/filesystem.cjs');

const check = (condition, message) => { if (!condition) throw Error(message); };
const packagePath = kind => `@Sdcard:/kaihen/bin/${kind}/exefs.nsp`;
const filePath = kind => `/kaihen/bin/${kind}/exefs.nsp`;

function packageInput() {
  const input = Buffer.alloc(16);
  input.writeUInt32LE(7, 4); // FsFileSystemType_ApplicationPackage
  // Atmosphère's ncm::InvalidProgramId is a zero-initialized ProgramId.
  // Captured FS rejects all-ones here before it reaches the package path.
  input.writeBigUInt64LE(0n, 8);
  return input;
}

async function pathCall(context, domain, handle, command, name, input = Buffer.alloc(0)) {
  const {s} = context;
  const path = Buffer.alloc(0x301);
  path.write(name);
  await s.write(s.base + 0x2000, path);
  return domain.send(s, `Package ${command} ${name}`, handle,
    pathRequest(command, input, s.base + 0x2000));
}

async function openPackage(context, domain, root, kind) {
  const reply = await pathCall(context, domain, root, 10, packagePath(kind), packageInput());
  if (reply.result) return {result: reply.canonicalResult};
  const handle = domain.oneHandle(reply);
  const entries = [];
  try {
    for (const name of ['main', 'main.npdm']) {
      const opened = await filesystem.openFile(context.s, handle, `/${name}`);
      check(!opened.result, `Package /${name} did not open: ${opened.result}`);
      try {
        const size = Number(await filesystem.fileSize(context.s, opened.handle));
        check(size > 0 && size <= 0x40000, `Unexpected package /${name} size`);
        const bytes = await filesystem.readFile(context.s, opened.handle, 0, size);
        check(bytes.length === size, `Short package /${name} read`);
        entries.push({name, size, sha256: crypto.createHash('sha256').update(bytes).digest('hex')});
      } finally {
        await context.s.close(opened.handle);
      }
    }
    const converted = await domain.send(context.s, 'Package ConvertToDomain', handle,
      domain.wire.control(0));
    check(!converted.result, `Package domain conversion failed: ${converted.canonicalResult}`);
    return {result: 0, handle, root: converted.data.readUInt32LE(), entries};
  } catch (error) {
    await context.s.close(handle);
    throw error;
  }
}

async function stagePackage(context, domain, root, kind, source) {
  const {s} = context;
  const bytes = await fs.readFile(source);
  check(bytes.subarray(0, 4).toString() === 'PFS0', 'Source is not PFS0');
  const opened = await s.ipc('Open SD filesystem', root, 18);
  check(!opened.result, `SD filesystem open failed: ${opened.canonicalResult}`);
  const sd = domain.oneHandle(opened);
  try {
    for (const directory of ['/kaihen', '/kaihen/bin', `/kaihen/bin/${kind}`]) {
      const exists = await filesystem.pathMethod(s, sd, 7, directory);
      if (exists.result) {
        const created = await pathCall(context, domain, sd, 2, directory);
        check(!created.result, `Create directory ${directory} failed: ${created.canonicalResult}`);
      }
    }
    const target = filePath(kind);
    const exists = await filesystem.pathMethod(s, sd, 7, target);
    if (!exists.result) {
      const removed = await pathCall(context, domain, sd, 1, target);
      check(!removed.result, `Remove ${target} failed: ${removed.canonicalResult}`);
    }
    const createInput = Buffer.alloc(16);
    createInput.writeBigUInt64LE(BigInt(bytes.length), 8);
    const created = await pathCall(context, domain, sd, 0, target, createInput);
    check(!created.result, `Create ${target} failed: ${created.canonicalResult}`);
    const mode = Buffer.alloc(4);
    mode.writeUInt32LE(3);
    const file = domain.oneHandle(await pathCall(context, domain, sd, 8, target, mode));
    try {
      for (let offset = 0; offset < bytes.length; offset += 0x10000) {
        const part = bytes.subarray(offset, offset + 0x10000);
        const input = Buffer.alloc(24);
        input.writeUInt32LE(1);
        input.writeBigUInt64LE(BigInt(offset), 8);
        input.writeBigUInt64LE(BigInt(part.length), 16);
        await s.write(s.base + 0x4000, part);
        const wrote = await s.ipc('Write application package', file, 1, input,
          {send: [{address: s.base + 0x4000, size: part.length, mode: 1}]});
        check(!wrote.result, `Package write failed: ${wrote.canonicalResult}`);
      }
    } finally {
      await s.close(file);
    }
    const committed = await s.ipc('Commit SD package', sd, 10);
    check(!committed.result, `Package commit failed: ${committed.canonicalResult}`);
    return {path: packagePath(kind), size: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex')};
  } finally {
    await s.close(sd);
  }
}

async function stageFile(context, domain, root, target, source) {
  const {s} = context;
  check(target.startsWith('/') && !target.includes('..'), 'Target must be an SD-root path');
  const bytes = await fs.readFile(source);
  const opened = await s.ipc('Open SD filesystem', root, 18);
  check(!opened.result, `SD filesystem open failed: ${opened.canonicalResult}`);
  const sd = domain.oneHandle(opened);
  try {
    const segments = target.split('/').slice(1, -1);
    let directory = '';
    for (const segment of segments) {
      directory += '/' + segment;
      const present = await filesystem.pathMethod(s, sd, 7, directory);
      if (present.result) {
        const created = await pathCall(context, domain, sd, 2, directory);
        check(!created.result, `Create ${directory} failed: ${created.canonicalResult}`);
      }
    }
    const exists = await filesystem.pathMethod(s, sd, 7, target);
    if (!exists.result) {
      const removed = await pathCall(context, domain, sd, 1, target);
      check(!removed.result, `Delete ${target} failed: ${removed.canonicalResult}`);
    }
    const createInput = Buffer.alloc(16);
    createInput.writeBigUInt64LE(BigInt(bytes.length), 8);
    const created = await pathCall(context, domain, sd, 0, target, createInput);
    check(!created.result, `Create ${target} failed: ${created.canonicalResult}`);
    const mode = Buffer.alloc(4);
    mode.writeUInt32LE(3);
    const file = domain.oneHandle(await pathCall(context, domain, sd, 8, target, mode));
    try {
      for (let offset = 0; offset < bytes.length; offset += 0x10000) {
        const part = bytes.subarray(offset, offset + 0x10000);
        const input = Buffer.alloc(24);
        input.writeUInt32LE(1);
        input.writeBigUInt64LE(BigInt(offset), 8);
        input.writeBigUInt64LE(BigInt(part.length), 16);
        await s.write(s.base + 0x4000, part);
        const wrote = await s.ipc(`Write ${target}`, file, 1, input,
          {send: [{address: s.base + 0x4000, size: part.length, mode: 1}]});
        check(!wrote.result, `Write ${target} failed: ${wrote.canonicalResult}`);
      }
    } finally {
      await s.close(file);
    }
    const committed = await s.ipc(`Commit ${target}`, sd, 10);
    check(!committed.result, `Commit ${target} failed: ${committed.canonicalResult}`);
    return {path: `@Sdcard:${target}`, size: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex')};
  } finally {
    await s.close(sd);
  }
}

async function deleteFile(context, domain, root, target) {
  const {s} = context;
  check(target.startsWith('/') && !target.includes('..'), 'Target must be an SD-root path');
  const opened = await s.ipc('Open SD filesystem', root, 18);
  check(!opened.result, `SD filesystem open failed: ${opened.canonicalResult}`);
  const sd = domain.oneHandle(opened);
  try {
    const exists = await filesystem.pathMethod(s, sd, 7, target);
    if (exists.result) return {path: `@Sdcard:${target}`, removed: false};
    const removed = await pathCall(context, domain, sd, 1, target);
    check(!removed.result, `Delete ${target} failed: ${removed.canonicalResult}`);
    const committed = await s.ipc(`Commit ${target}`, sd, 10);
    check(!committed.result, `Commit ${target} failed: ${committed.canonicalResult}`);
    return {path: `@Sdcard:${target}`, removed: true};
  } finally {
    await s.close(sd);
  }
}

// The console opens, hashes and closes each file in one invocation.
async function matchingFiles(context, domain, root, files) {
  const {s} = context;
  const sd = domain.oneHandle(await s.ipc('Open SD filesystem', root, 18));
  const matches = files.map(() => false);
  try {
    const hashFile = await require('../app/file-hash.cjs').createFileHasher(s, sd);
    for (const [index, {target, source}] of files.entries()) {
      const bytes = await fs.readFile(source);
      await s.record({operation: 'fileHashStart', target, size: bytes.length});
      const expected = crypto.createHash('sha256').update(bytes).digest('hex');
      const actual = await hashFile({target, size: bytes.length});
      matches[index] = actual === expected;
      await s.record({operation: 'fileHashComplete', target, sha256: actual,
        matches: matches[index]});
    }
    return matches;
  } finally {
    await s.close(sd);
  }
}

async function dispatch(context, request, state, domain) {
  if (request.command === 'root-native-package-release') {
    const donor = state.donor;
    check(donor?.mount === 'package' && donor.kind === 'ro',
      'RO package donor is missing');
    if (context.s.handles.has(donor.handle))
      await context.s.close(donor.handle);
    const removed = await deleteFile(context, domain, donor.sourceRoot,
      filePath(donor.kind));
    donor.cleanedUp = true;
    donor.removed = removed;
    state.packages = (state.packages || [])
      .filter(item => item.handle !== donor.handle);
    await context.save();
    return {cleanedUp: true, package: donor.kind,
      files: donor.files.map(item => item.name), removed};
  }
  const kind = request.kind;
  const root = Number(request.root);
  check(context.s.handles.has(root), 'FS root session is unavailable');
  if (request.command === 'root-native-files-match') {
    return matchingFiles(context, domain, root, request.files);
  }
  if (request.command === 'root-native-file-stage') {
    return stageFile(context, domain, root, request.target, request.source);
  }
  if (request.command === 'root-native-file-delete') {
    return deleteFile(context, domain, root, request.target);
  }
  check(['ro', 'hen', 'game'].includes(kind), 'Unknown application package');
  if (request.command === 'root-native-package-stage') {
    return stagePackage(context, domain, root, kind, request.source);
  }
  if (request.command === 'root-native-package-open') {
    const result = await openPackage(context, domain, root, kind);
    if (!result.result) {
      require('./activity.cjs').count(state, 'package-open');
      if (request.selectDonor) {
        const previous = state.donor;
        state.donor = {handle: result.handle, root: result.root,
          sourceRoot: root, mount: 'package', kind, ready: true,
          files: result.entries};
        if (previous?.handle && context.s.handles.has(previous.handle))
          await context.s.close(previous.handle);
      }
    }
    await context.save();
    return result;
  }
  throw Error('Unknown package operation');
}

module.exports = {dispatch, packagePath};
