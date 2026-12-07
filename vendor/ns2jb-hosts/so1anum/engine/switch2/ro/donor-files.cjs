// Prepare, recover, and remove the temporary RO launch files.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {packet, response} = require('../../shared/ipc.cjs');
const {hash, ownedPayload, pathRequest} = require('./file-common.cjs');
const check = (ok, message) => { if (!ok) throw Error(message); };

function donorMount(context) {
  const captured = context.artifacts?.mounts || require('../app/mounts.json');
  return captured.temporaryMount ||
    (captured.mounts.some(item => item.name === 'tmp') ? 'tmp' : 'save');
}

async function dispatch(context, request, state, domain) {
  const {s, live, save} = context;
  const command = request.command.slice('root-native-'.length);
  if (command === 'donor-cleanup') {
    const donor = state.donor;
    const owned = donor.files.filter(item => item.created && !item.removed);
    donor.pendingRemoval = owned.map(item => item.name);
    await save();
    if (owned.length) {
      const handle = await require('../app/mounted-save.cjs')
        .cloneMountedFilesystem(s, donor.mount || donorMount(context),
          context.artifacts?.mounts);
      try {
        const packetBase = s.base + 0x10000;
        const pathBase = packetBase + 5 * 0x1000;
        const packets = [], paths = [];
        for (const [index, item] of owned.entries()) {
          const filename = Buffer.alloc(0x301); filename.write('/' + item.name);
          const address = pathBase + index * 0x400;
          paths.push({address, bytes: filename});
          packets.push(pathRequest(1, Buffer.alloc(0), address));
        }
        packets.push(packet(10));
        for (const [index] of owned.entries())
          packets.push(pathRequest(7, Buffer.alloc(0), pathBase + index * 0x400));
        const image = Buffer.alloc(pathBase - packetBase + owned.length * 0x400);
        packets.forEach((bytes, index) => bytes.copy(image, index * 0x1000));
        paths.forEach(item => item.bytes.copy(image, item.address - packetBase));
        await s.write(packetBase, image);
        const functions = require('../../shared/sdk-functions.json');
        const transports = await s.rpc.batch(packets.map((_, index) => ({
          fn: live.sdk + functions.send.offset,
          args: [packetBase + index * 0x1000, 0x1000, handle, 0],
        })));
        check(transports.every(item => item.result === 0),
          'Donor cleanup transport failed');
        const replies = await s.readOwnedMany(packets.map((_, index) => ({
          address: packetBase + index * 0x1000, bytes: 256,
        })));
        const parsed = replies.map(response);
        check(parsed.slice(0, owned.length + 1).every(reply => !reply.result),
          'Donor removal or commit failed');
        check(parsed.slice(owned.length + 1).every(reply =>
          reply.canonicalResult === 0x202), 'Owned donor file still exists');
        owned.forEach(item => {item.removed = true;});
      } finally {await s.close(handle);}
    }
    delete donor.pendingRemoval;
    await save();
    donor.cleanedUp = true; await save();
    return {cleanedUp: true, files: donor.files.filter(item => item.removed).map(item => item.name)};
  }
  if (command === 'donor-prepare') {
    const custom = request.target || null;
    const manifest = custom ? null : require('./payload/manifest.json');
    const programId = custom?.programId || '0400000000000037';
    const mainFile = custom?.mainFile || path.join(__dirname, 'payload/main');
    const policyFile = custom?.policyFile || path.join(__dirname,
      live.session + '-code-0400000000000037/main.npdm');
    const main = await fs.readFile(mainFile);
    const policy = custom ? await fs.readFile(policyFile) :
      context.artifacts?.roPolicy?.bytes ||
      await fs.readFile(policyFile);
    const mainHash = hash(main), policyHash = hash(policy);
    if (custom) check(custom.programId === programId &&
      (!custom.mainSha256 || custom.mainSha256 === mainHash) &&
      (!custom.policySha256 || custom.policySha256 === policyHash),
    'The diagnostic donor inputs changed before preparation');
    else check(manifest.platform === live.platform && manifest.programId === programId &&
      main.length === manifest.payloadBytes && mainHash === manifest.payloadSha256 &&
      policyHash === manifest.policySha256,
    'The payload or this console\'s RO policy is unsupported');
    const identity = [programId, mainHash, policyHash].join(':');
    if (state.donor &&
        (state.donor.identity !== identity || state.donor.cleanedUp)) {
      check(state.donor.cleanedUp,
        'A different donor image is still live');
      if (s.handles.has(state.donor.handle)) await s.close(state.donor.handle);
      delete state.donor;
      await save();
    }
    if (state.donor?.ready && !state.donor.cleanedUp) return state.donor;
    const directory = path.join(__dirname, '../app');
    if (!state.donor) {
      const mount = custom?.mount || donorMount(context);
      const handle = await require(path.join(directory, 'mounted-save.cjs'))
        .cloneMountedFilesystem(s, mount, context.artifacts?.mounts);
      state.donor = {handle, mount, programId, identity,
        files: [], checkedAbsent: [], created: new Date().toISOString()};
      await save();
    }
    const donor = state.donor;
    const pathCall = async (name, id, input = Buffer.alloc(0)) => {
      const filename = Buffer.alloc(0x301); filename.write('/' + name);
      await s.write(s.base + 0x2000, filename);
      return domain.send(s, 'RO donor /' + name + ' command ' + id, donor.handle,
        pathRequest(id, input, s.base + 0x2000));
    };
    const names = ['main', 'main.npdm', 'rtld', 'sdk',
      ...Array.from({length: 10}, (_, i) => 'subsdk' + i)];
    if (!donor.preflightComplete && !donor.files.length) {
      if (!custom && !donor.graph) {
        const graph = await require('./donor-worker.cjs').execute(context, state, [
          {name: 'main.npdm', bytes: policy,
            digest: crypto.createHash('sha256').update(policy).digest()},
          {name: 'main', bytes: main,
            digest: crypto.createHash('sha256').update(main).digest()},
        ]);
        if (graph.clean) {
          donor.checkedAbsent = [...names];
          donor.files = [
            {name: 'main.npdm', file: policyFile, size: policy.length,
              sha256: hash(policy), created: true, verified: true},
            {name: 'main', file: mainFile, size: main.length,
              sha256: hash(main), created: true, verified: true},
          ];
          donor.preflightComplete = true;
          donor.root = graph.root;
          donor.ready = true;
          await save();
          return donor;
        }
        check(graph.needsHostInspection,
          'Donor graph did not return a usable clean or inspection result');
      }
    }
    if (!donor.preflightComplete) {
      const reserved = new Set(names);
      const entries = await require('../app/filesystem.cjs').listDirectory(s, donor.handle, '/');
      const present = new Map();
      for (const entry of entries) {
        const name = entry.name.toLowerCase();
        if (!reserved.has(name)) continue;
        check(entry.name === name && !present.has(name),
          'The donor root contains a conflicting CodeFS name: /' + entry.name);
        present.set(name, entry);
      }
      for (const name of names.slice(2))
        check(!present.has(name), 'The donor root already contains /' + name);
      for (const name of names) {
        const entry = present.get(name);
        if (entry && ['main', 'main.npdm'].includes(name)) {
          check(entry.type === 1, 'Existing donor /' + name + ' is not a file');
          const file = name === 'main' ? mainFile : policyFile;
          const expected = await fs.readFile(file), expectedHash = hash(expected);
          const mode = Buffer.alloc(4); mode.writeUInt32LE(1);
          const child = domain.oneHandle(await pathCall(name, 8, mode));
          let removeOwned = false, currentHash;
          try {
            const size = await s.ipc('Existing donor file size', child, 4);
            check(!size.result, 'Existing donor size query failed');
            const length = Number(size.data.readBigUInt64LE());
            check(Number.isSafeInteger(length) && length > 0,
              'Existing donor has an invalid size');
            const digest = crypto.createHash('sha256'), small = [];
            for (let offset = 0; offset < length; offset += 0x10000) {
              const bytes = Math.min(0x10000, length - offset);
              const args = Buffer.alloc(24);
              args.writeBigUInt64LE(BigInt(offset), 8);
              args.writeBigUInt64LE(BigInt(bytes), 16);
              const read = await s.ipc('Existing donor verification', child, 0,
                args, {receive: [{address: s.base + 0x4000,
                  size: bytes, mode: 1}]});
              check(!read.result && read.data.readBigUInt64LE() === BigInt(bytes),
                'Existing donor read was incomplete');
              const part = await s.readOwned(s.base + 0x4000, bytes);
              digest.update(part);
              if (length <= 0x10000) small.push(part);
            }
            currentHash = digest.digest('hex');
            const current = small.length ? Buffer.concat(small) : null;
            const matchesExpected = length === expected.length &&
              currentHash === expectedHash;
            if (name === 'main' && current && ownedPayload(current)) {
              donor.recoveredPayload = {sha256: currentHash, size: current.length};
              removeOwned = true;
            } else if (name === 'main' && custom?.ownedMainSha256
                ?.includes(currentHash)) {
              donor.recoveredPayload = {sha256: currentHash, size: length};
              removeOwned = true;
            } else if (name === 'main.npdm' && donor.recoveredPayload &&
                matchesExpected) {
              removeOwned = true;
            } else if (matchesExpected) {
              if (!donor.files.some(f => f.name === name)) donor.files.push({name, file, size: expected.length,
                sha256: expectedHash, verified: true, reused: true});
            } else throw Error('Existing /' + name + ' differs; restart the application to clear its temporary volume');
          } finally { await s.close(child); }
          if (removeOwned) {
            const removed = await pathCall(name, 1);
            check(!removed.result, 'Recognized stale donor /' + name + ' could not be removed');
            check(!(await s.ipc('Commit stale donor cleanup', donor.handle, 10)).result,
              'Stale donor cleanup commit failed');
            check((await pathCall(name, 7)).canonicalResult === 0x202,
              'Recognized stale donor /' + name + ' still exists');
            (donor.recoveredFiles ||= []).push({name, sha256: currentHash, removed: true});
            if (!donor.checkedAbsent.includes(name)) donor.checkedAbsent.push(name);
            await save();
          }
        } else {
          check(!entry, 'The donor root already contains /' + name);
          if (!donor.checkedAbsent.includes(name)) donor.checkedAbsent.push(name);
        }
      }
      donor.preflightComplete = true;
      await save();
    }
    for (const name of ['main.npdm', 'main']) {
      const file = name === 'main' ? mainFile : policyFile;
      const bytes = await fs.readFile(file), digest = hash(bytes);
      check(bytes.length > 0, 'Unexpected empty donor file');
      const previous = donor.files.find(f => f.name === name);
      if (previous?.verified) { check(previous.sha256 === digest, 'Prepared donor content changed'); continue; }
      const input = Buffer.alloc(16); input.writeBigUInt64LE(BigInt(bytes.length), 8);
      const created = await pathCall(name, 0, input);
      check(!created.result, 'Donor file creation failed: ' + created.canonicalResult);
      const entry = {name, file, size: bytes.length, sha256: digest, created: true};
      donor.files.push(entry); await save();
      const mode = Buffer.alloc(4); mode.writeUInt32LE(3);
      const opened = await pathCall(name, 8, mode);
      const child = domain.oneHandle(opened);
      try {
        for (let offset = 0; offset < bytes.length; offset += 0x10000) {
          const part = bytes.subarray(offset, offset + 0x10000), args = Buffer.alloc(24);
          args.writeUInt32LE(1); args.writeBigUInt64LE(BigInt(offset), 8);
          args.writeBigUInt64LE(BigInt(part.length), 16);
          await s.write(s.base + 0x4000, part);
          const written = await s.ipc('RO donor write', child, 1, args,
            {send: [{address: s.base + 0x4000, size: part.length, mode: 1}]});
          check(!written.result, 'Donor write failed');
        }
        const chunks = [];
        for (let offset = 0; offset < bytes.length; offset += 0x10000) {
          const size = Math.min(0x10000, bytes.length - offset), args = Buffer.alloc(24);
          args.writeBigUInt64LE(BigInt(offset), 8); args.writeBigUInt64LE(BigInt(size), 16);
          const read = await s.ipc('RO donor readback', child, 0, args,
            {receive: [{address: s.base + 0x4000, size, mode: 1}]});
          check(!read.result && read.data.readBigUInt64LE() === BigInt(size), 'Donor readback failed');
          chunks.push(await s.readOwned(s.base + 0x4000, size));
        }
        check(hash(Buffer.concat(chunks)) === digest, 'Donor file hash differs');
        entry.verified = true;
        await save();
      } finally { await s.close(child); }
    }
    check(!(await s.ipc('RO donor commit', donor.handle, 10)).result, 'Donor commit failed');
    const converted = await domain.send(s, 'RO donor ConvertToDomain', donor.handle, domain.wire.control(0));
    check(!converted.result && converted.data.readUInt32LE() > 0, 'Donor domain conversion failed');
    donor.root = converted.data.readUInt32LE();
    check(donor.root <= 0x4000, 'Donor object ID exceeds the native domain capacity');
    donor.ready = true; await save();
    return donor;
  }
  throw Error('Unknown native donor-file operation');
}

module.exports = {dispatch};
