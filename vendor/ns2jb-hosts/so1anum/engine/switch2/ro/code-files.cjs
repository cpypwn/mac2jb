// Open and capture files from retained CodeFS handles.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {hash, pathRequest} = require('./file-common.cjs');
const {attachCaptureBytes} = require('../memory/capture-bytes.cjs');
const {count} = require('./activity.cjs');
const check = (ok, message) => { if (!ok) throw Error(message); };

async function dispatch(context, request, state, domain) {
  const {s, live, save} = context;
  const command = request.command.slice('root-native-'.length);
  if (command === 'code-close') {
    const handle = Number(request.handle);
    const code = state.codeFileSystems?.find(item => item.handle === handle);
    await s.close(handle);
    code.closedAt = new Date().toISOString();
    count(state, command);
    state.codeFileSystems = state.codeFileSystems.filter(item => item !== code);
    await save();
    return {handle, title: code.title, closed: true, at: code.closedAt};
  }
  if (command === 'code-open') {
    const handle = Number(request.handle), title = BigInt(request.title);
    const dumpDirectory = process.env.NS2_FIRMWARE_DUMP_DIR;
    check(!request.dumpOutput || dumpDirectory && path.isAbsolute(dumpDirectory),
      'Firmware capture requires a dedicated output directory');
    const existing = !request.fresh && state.codeFileSystems?.find(item => item.title === title.toString() && s.handles.has(item.handle));
    if (existing) return existing;
    const attributes = Number(request.attributes ?? 1), storage = Number(request.storage ?? 3);
    const input = Buffer.alloc(16); input[0] = attributes; input[1] = storage; input.writeBigUInt64LE(title, 8);
    const infoSize = Number(request.infoSize ?? 0x1a4);
    const output = s.base + 0x4000, guard = Buffer.alloc(32, 0x5c);
    await s.write(output - 32, Buffer.concat([guard, Buffer.alloc(infoSize), guard]));
    const reply = await s.ipc('RO pivot: OpenCodeFileSystem', handle, 0, input,
      {receive: [{address: output, size: infoSize}]});
    const entry = {at: new Date().toISOString(), operation: command, sourceRoot: handle,
      title: title.toString(), storage, attributes, infoSize, result: reply.result, canonicalResult: reply.canonicalResult};
    count(state, command); await save();
    if (reply.result) return entry;
    entry.handle = domain.oneHandle(reply);
    (state.codeFileSystems ||= []).push(entry); await save();
    check((await s.readOwned(output - 32, 32)).equals(guard) &&
      (await s.readOwned(output + infoSize, 32)).equals(guard), 'Code-info output exceeded its buffer');
    const info = await s.readOwned(output, infoSize);
    const directory = request.dumpOutput ?
      path.join(dumpDirectory, title.toString(16).padStart(16, '0')) :
      path.join(__dirname, live.session + '-code-' + title.toString(16).padStart(16, '0'));
    await fs.mkdir(directory, {recursive: true, mode: 0o700});
    entry.directory = directory;
    entry.codeInfo = {file: path.join(directory, 'code-info.bin'), sha256: hash(info),
      isSigned: info[infoSize - 4], targetHash: info.subarray(infoSize - 0x24, infoSize - 4).toString('hex')};
    attachCaptureBytes(entry.codeInfo, info);
    await fs.writeFile(entry.codeInfo.file, info, {mode: 0o600});
    await save();
    return entry;
  }
  if (command === 'file-capture') {
    const handle = Number(request.handle), name = request.name;
    const code = state.codeFileSystems?.find(item => item.handle === handle);
    const filename = Buffer.alloc(0x301); filename.write('/' + name);
    await s.write(s.base + 0x2000, filename);
    const input = Buffer.alloc(4); input.writeUInt32LE(1);
    const opened = await domain.send(s, 'RO pivot: open /' + name, handle,
      pathRequest(8, input, s.base + 0x2000));
    check(!opened.result, 'Code file did not open: ' + opened.canonicalResult);
    const child = domain.oneHandle(opened);
    let safeToClose = false;
    try {
      const sizeReply = await s.ipc('RO pivot: code file size', child, 4);
      safeToClose = true;
      check(!sizeReply.result, 'Code file size failed');
      const size = Number(sizeReply.data.readBigUInt64LE());
      check(Number.isSafeInteger(size) && size > 0 && size <= 256 * 1024 * 1024, 'Unexpected code-file size');
      const length = request.limit === undefined ? size : Math.min(size, Number(request.limit));
      const output = s.base + 0x4000;
      const capacity = Math.min(0x10000, s.bytes - 0x4000);
      const file = path.join(code.directory, name + (length === size ? '' : '.sample'));
      const temporary = file + '.partial';
      const out = await fs.open(temporary, 'wx', 0o600);
      const digest = crypto.createHash('sha256');
      const keepPolicy = name === 'main.npdm' &&
        BigInt(code.title) === 0x0400000000000037n && length <= 0x100000;
      const inMemory = keepPolicy ? [] : null;
      let header = Buffer.alloc(0), captured = 0;
      try {
        for (let offset = 0; offset < length;) {
          const n = Math.min(capacity, length - offset), data = Buffer.alloc(24);
          data.writeBigUInt64LE(BigInt(offset), 8); data.writeBigUInt64LE(BigInt(n), 16);
          safeToClose = false;
          const reply = await s.ipc('RO pivot: read code file', child, 0, data,
            {receive: [{address: output, size: n, mode: 1}]});
          if (reply.result) safeToClose = true;
          check(!reply.result && reply.data.readBigUInt64LE() === BigInt(n), 'Code file read was short or failed');
          const bytes = await s.readOwned(output, n);
          safeToClose = true;
          const written = await out.write(bytes, 0, bytes.length, offset);
          check(written.bytesWritten === bytes.length, 'Local code-file write was short');
          digest.update(bytes);
          if (inMemory) inMemory.push(bytes);
          if (header.length < 0x100) header = Buffer.concat([header, bytes]).subarray(0, 0x100);
          offset += n; captured = offset;
        }
        await out.sync();
      } finally {await out.close();}
      check(captured === length, 'Code-file capture stopped early');
      await fs.link(temporary, file); // Never replace a pre-existing capture.
      await fs.unlink(temporary);
      const entry = {at: new Date().toISOString(), name, file, size,
        captured: length, sha256: digest.digest('hex'),
        header: header.toString('hex')};
      if (inMemory) {
        const bytes = Buffer.concat(inMemory, length);

        check(hash(bytes) === entry.sha256,
          'In-memory policy capture differs from its artifact');
        context.artifacts ||= {};
        context.artifacts.roPolicy = {bytes, file, sha256: entry.sha256};
      }
      (code.files ||= []).push(entry); await save();
      return entry;
    } finally { if (safeToClose) await s.close(child); }
  }
  throw Error('Unknown native CodeFS operation');
}

module.exports = {dispatch};
