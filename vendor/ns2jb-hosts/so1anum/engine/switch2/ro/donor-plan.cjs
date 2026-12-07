// Compile clean temporary CodeFS preparation into one synchronous VM. The
// program enumerates the donor root before changing it, creates exactly two
// files, verifies their readback hashes, commits, and converts the filesystem
// session to a domain.
const {packet, pointerPacket} = require('../../shared/ipc.cjs');
const domain = require('../../shared/domain.cjs');
const functions = require('../../shared/sdk-functions.json');

const check = (ok, message) => {if (!ok) throw Error(message);};
const align = (value, boundary) => Math.ceil(value / boundary) * boundary;
const DIRECTORY_ENTRIES = 16;
const ENTRY_BYTES = 0x310;
const CASE_MASK = 0xdfdfdfdf;

function pathPacket(command, input, address) {
  return pointerPacket(command, input, [{address, size: 0x301}]);
}

const u32 = value => {const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes;};
const u64 = value => {const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(BigInt(value)); return bytes;};

class Planner {
  constructor({base, limit, sdk, handle}) {
    Object.assign(this, {base, limit, sdk, handle});
    this.cursor = base;
    this.uploads = [];
    this.operations = [];
  }
  reserve(bytes, alignment = 8, label = 'data') {
    const address = align(this.cursor, alignment);
    check(address + bytes <= this.limit,
      'Donor graph packet arena is full');
    this.cursor = address + bytes;
    return {address, bytes, label};
  }
  upload(bytes, alignment = 8, label = 'data') {
    const region = this.reserve(bytes.length, alignment, label);
    this.uploads.push({...region, data: Buffer.from(bytes)});
    return region.address;
  }
  output(bytes, alignment = 8, label = 'output') {
    const region = this.reserve(bytes, alignment, label);
    this.uploads.push({...region, data: Buffer.alloc(bytes)});
    return region.address;
  }
  path(name, label) {
    const bytes = Buffer.alloc(0x301);
    bytes.write(name);
    return this.upload(bytes, 8, label);
  }
  send(bytes, handle, label) {
    const page = Buffer.alloc(4096); bytes.copy(page);
    const address = this.upload(page, 4096, label + ':packet');
    const operation = {label, packet: address, call: {
      function: this.sdk + functions.send.offset,
      args: [address, 4096, handle, 0], name: label + ':transport'}};
    this.operations.push(operation);
    return operation;
  }
  pathSend(command, input, pathAddress, handle, label) {
    return this.send(pathPacket(command, input, pathAddress), handle, label);
  }
  image() {
    const image = Buffer.alloc(align(this.cursor - this.base, 8));
    for (const upload of this.uploads) upload.data.copy(image, upload.address - this.base);
    return image;
  }
}

function foldedWords(name) {
  const bytes = Buffer.alloc(12); bytes.write(name);
  return [0, 4, 8].map(offset => (bytes.readUInt32LE(offset) & CASE_MASK) >>> 0);
}

function buildDonorPlan(options) {
  const {sdk, code, hashOffset, stateBase, packetBase, packetLimit,
    donorHandle, files} = options;

  const planner = new Planner({base: packetBase, limit: packetLimit,
    sdk, handle: donorHandle});
  const call = (name, args = [0, 0, 0, 0]) =>
    ({function: sdk + code[name].offset, args, name});
  const sdkCall = (offset, args, name) => ({function: sdk + offset, args, name});
  const copy = (destination, source, bytes, name) =>
    sdkCall(0x586fb0, [destination, source, bytes, 0], name);
  const storeStatus = value => call('store32', [stateBase, value, 0, 0]);

  const STATE = {status: 0, root: 4, count: 8,
    pointer0: 16, pointer1: 24, pointer2: 32,
    folded0: 40, folded1: 44, folded2: 48};
  const state = Buffer.alloc(56);
  const directory = planner.output(DIRECTORY_ENTRIES * ENTRY_BYTES, 16, 'directory-entries');
  const extraEntry = planner.output(ENTRY_BYTES, 16, 'directory-extra-entry');
  state.writeBigUInt64LE(BigInt(directory), STATE.pointer0);
  state.writeBigUInt64LE(BigInt(directory + 4), STATE.pointer1);
  state.writeBigUInt64LE(BigInt(directory + 8), STATE.pointer2);
  const countLimit = planner.upload(u64(DIRECTORY_ENTRIES + 1), 8, 'directory-count-limit');
  const directoryHandle = planner.output(4, 4, 'directory-handle');
  const rootPath = planner.path('/', 'root-path');
  const openDirectory = planner.pathSend(9, u32(3), rootPath, donorHandle,
    'open-root-directory');
  const readDirectory = planner.send(packet(0, Buffer.alloc(0), {receive: [{
    address: directory, size: DIRECTORY_ENTRIES * ENTRY_BYTES, mode: 0}]}),
  {u32: directoryHandle}, 'read-root-directory');
  const readExtra = planner.send(packet(0, Buffer.alloc(0), {receive: [{
    address: extraEntry, size: ENTRY_BYTES, mode: 0}]}),
  {u32: directoryHandle}, 'read-root-directory-extra');

  const filePlans = files.map(file => {
    const pathAddress = planner.path('/' + file.name, file.name + ':path');
    const source = planner.upload(file.bytes, 8, file.name + ':source');
    const readback = planner.output(file.bytes.length, 8, file.name + ':readback');
    const expectedDigest = Buffer.from(file.digest);
    const digestOutput = planner.output(32, 8, file.name + ':digest');
    const handle = planner.output(4, 4, file.name + ':handle');
    const createInput = Buffer.alloc(16);
    createInput.writeBigUInt64LE(BigInt(file.bytes.length), 8);
    const openInput = u32(3);
    const writeInput = Buffer.alloc(24);
    writeInput.writeUInt32LE(1);
    writeInput.writeBigUInt64LE(BigInt(file.bytes.length), 16);
    const readInput = Buffer.concat([u64(0), u64(0), u64(file.bytes.length)]);
    return {...file, expectedDigest, pathAddress, source, readback, digestOutput, handle,
      create: planner.pathSend(0, createInput, pathAddress, donorHandle,
        file.name + ':create'),
      open: planner.pathSend(8, openInput, pathAddress, donorHandle,
        file.name + ':open'),
      write: planner.send(packet(1, writeInput,
        {send: [{address: source, size: file.bytes.length, mode: 1}]}),
      {u32: handle}, file.name + ':write'),
      read: planner.send(packet(0, readInput,
        {receive: [{address: readback, size: file.bytes.length, mode: 1}]}),
      {u32: handle}, file.name + ':read'),
      remove: planner.pathSend(1, Buffer.alloc(0), pathAddress, donorHandle,
        file.name + ':cleanup-remove')};
  });
  const commit = planner.send(packet(10), donorHandle, 'donor-commit');
  const cleanupCommit = planner.send(packet(10), donorHandle, 'donor-cleanup-commit');
  const convert = planner.send(domain.control(0), donorHandle, 'donor-convert-domain');

  const resultZero = address => call('memoryZero32', [address + 0x18, 0, 0, 0]);
  const sendSteps = (operation, failure) => [
    {name: operation.label + ':transport', test: operation.call,
      pass: 'zero', failure},
    {name: operation.label + ':result', test: resultZero(operation.packet),
      pass: 'nonzero', normalized: true, failure},
  ];
  const blocks = {};
  const sequence = (prefix, steps, next) => {
    const labels = steps.map((_, index) => prefix + '-' + index);
    steps.forEach((step, index) => {
      const pass = labels[index + 1] || next;
      blocks[labels[index]] = {prefix: step.prefix || [], test: step.test,
        normalized: step.normalized === true,
        zero: step.pass === 'zero' ? pass : step.failure,
        nonzero: step.pass === 'nonzero' ? pass : step.failure};
    });
    return labels[0];
  };

  const enumFailure = 'failure-enumeration';
  const enumSteps = [
    ...sendSteps(openDirectory, enumFailure),
    {name: 'capture-directory-handle', pass: 'nonzero', normalized: true,
      failure: enumFailure,
      prefix: [copy(directoryHandle, openDirectory.packet + 12, 4,
        'capture-directory-handle')],
      test: call('memoryNonzero32', [directoryHandle, 0, 0, 0])},
    ...sendSteps(readDirectory, enumFailure),
    {name: 'bounded-directory-count', pass: 'nonzero', normalized: true,
      failure: enumFailure,
      prefix: [copy(stateBase + STATE.count, readDirectory.packet + 0x20, 8,
        'capture-directory-count')],
      test: call('memoryLessThan64', [stateBase + STATE.count, countLimit, 0, 0])},
    ...sendSteps(readExtra, enumFailure),
    {name: 'close-directory', pass: 'zero', failure: enumFailure,
      test: sdkCall(functions.close.offset, [{u32: directoryHandle}, 0, 0, 0],
        'close-directory')},
    {name: 'directory-complete', pass: 'nonzero', normalized: true,
      failure: 'needs-host-inspection',
      test: call('memoryZero64', [readExtra.packet + 0x20, 0, 0, 0])},
  ];
  const enumEntry = sequence('enumerate', enumSteps, 'directory-empty');
  blocks['directory-empty'] = {
    test: call('memoryZero64', [stateBase + STATE.count, 0, 0, 0]), normalized: true,
    zero: 'scan-name-0-0', nonzero: 'files-entry'};

  const normalize = [];
  for (let index = 0; index < 3; index++) {
    const loadIndex = normalize.length;
    normalize.push(call('load32', [{state64: STATE.pointer0 + index * 8}, 0, 0, 0]));
    const foldIndex = normalize.length;
    normalize.push(call('and32', [{result: loadIndex, bits: 32}, CASE_MASK, 0, 0]));
    normalize.push(call('store32', [stateBase + STATE.folded0 + index * 4,
      {result: foldIndex, bits: 32}, 0, 0]));
  }
  const names = ['main', 'main.npdm', 'rtld', 'sdk',
    ...Array.from({length: 10}, (_, index) => 'subsdk' + index)];
  const folded = names.map(name => ({name, words: foldedWords(name)}));
  for (let candidate = 0; candidate < folded.length; candidate++) {
    for (let word = 0; word < 3; word++) {
      const label = `scan-name-${candidate}-${word}`;
      const nextWord = word < 2 ? `scan-name-${candidate}-${word + 1}` : 'needs-host-inspection';
      const nextCandidate = candidate + 1 < folded.length ?
        `scan-name-${candidate + 1}-0` : 'scan-advance';
      blocks[label] = {
        ...(candidate === 0 && word === 0 ? {prefix: normalize} : {}),
        test: call('equal64', [{state32: STATE.folded0 + word * 4},
          folded[candidate].words[word], 0, 0]), normalized: true,
        zero: nextCandidate, nonzero: nextWord};
    }
  }
  blocks['scan-advance'] = {prefix: [
    call('addMemory64', [stateBase + STATE.pointer0, ENTRY_BYTES, 0, 0]),
    call('addMemory64', [stateBase + STATE.pointer1, ENTRY_BYTES, 0, 0]),
    call('addMemory64', [stateBase + STATE.pointer2, ENTRY_BYTES, 0, 0]),
    call('decrementMemory64', [stateBase + STATE.count, 0, 0, 0]),
  ], test: call('memoryNonzero64', [stateBase + STATE.count, 0, 0, 0]),
  normalized: true, zero: 'files-entry', nonzero: 'scan-name-0-0'};

  const fileFailure = 'failure-files';
  const fileSteps = [];
  for (const file of filePlans) {
    fileSteps.push(...sendSteps(file.create, fileFailure));
    fileSteps.push(...sendSteps(file.open, fileFailure));
    fileSteps.push({name: file.name + ':capture-handle', pass: 'nonzero', normalized: true,
      failure: fileFailure,
      prefix: [copy(file.handle, file.open.packet + 12, 4, file.name + ':capture-handle')],
      test: call('memoryNonzero32', [file.handle, 0, 0, 0])});
    fileSteps.push(...sendSteps(file.write, fileFailure));
    fileSteps.push(...sendSteps(file.read, fileFailure));
    fileSteps.push({name: file.name + ':read-count', pass: 'nonzero', normalized: true,
      failure: fileFailure,
      test: call('memoryEqualValue64', [file.read.packet + 0x20,
        file.bytes.length, 0, 0])});
    for (let word = 0; word < 4; word++) {
      fileSteps.push({name: file.name + ':digest-' + word,
        pass: 'nonzero', normalized: true, failure: fileFailure,
        ...(word === 0 ? {prefix: [sdkCall(hashOffset,
          [file.digestOutput, 32, file.readback, file.bytes.length], file.name + ':sha256')]} : {}),
        test: call('memoryEqualValue64', [file.digestOutput + word * 8,
          file.expectedDigest.readBigUInt64LE(word * 8), 0, 0])});
    }
    fileSteps.push({name: file.name + ':close', pass: 'zero', failure: fileFailure,
      test: sdkCall(functions.close.offset, [{u32: file.handle}, 0, 0, 0],
        file.name + ':close')});
  }
  fileSteps.push(...sendSteps(commit, fileFailure));
  const filesEntry = sequence('files', fileSteps, 'convert-transport');
  check(filesEntry === 'files-0', 'Donor graph file entry changed');
  blocks['directory-empty'].nonzero = filesEntry;
  blocks['scan-advance'].zero = filesEntry;

  blocks['convert-transport'] = {test: convert.call,
    zero: 'convert-result', nonzero: 'failure-convert'};
  blocks['convert-result'] = {test: resultZero(convert.packet, 'donor-convert-domain'),
    normalized: true, zero: 'failure-convert', nonzero: 'convert-root'};
  blocks['convert-root'] = {prefix: [copy(stateBase + STATE.root,
    convert.packet + 0x20, 4, 'capture-domain-root')],
  test: call('memoryNonzero32', [stateBase + STATE.root, 0, 0, 0]), normalized: true,
  zero: 'failure-convert', nonzero: 'success'};

  const cleanupCalls = [
    ...filePlans.map(file => sdkCall(functions.close.offset,
      [{u32: file.handle}, 0, 0, 0], file.name + ':cleanup-close')),
    ...filePlans.map(file => file.remove.call), cleanupCommit.call,
  ];
  blocks.success = {calls: [storeStatus(1), call('identity64', [1, 0, 0, 0])]};
  blocks['needs-host-inspection'] = {calls: [storeStatus(2),
    call('identity64', [2, 0, 0, 0])]};
  blocks['failure-enumeration'] = {calls: [
    sdkCall(functions.close.offset, [{u32: directoryHandle}, 0, 0, 0],
      'cleanup-directory-handle'), storeStatus(3), call('identity64', [0, 0, 0, 0])]};
  blocks['failure-files'] = {calls: [...cleanupCalls, storeStatus(4),
    call('identity64', [0, 0, 0, 0])]};
  blocks['failure-convert'] = {calls: [storeStatus(5),
    call('identity64', [0, 0, 0, 0])]};

  const program = {state, entry: enumEntry,
    prefix: [storeStatus(0), sdkCall(functions.memset.offset,
      [directory, 0, DIRECTORY_ENTRIES * ENTRY_BYTES + ENTRY_BYTES, 0],
      'clear-directory-buffers')],
    exhausted: [storeStatus(6), call('identity64', [0, 0, 0, 0])], blocks};
  return {program, image: planner.image(), packetBase: planner.base,
    packetBytes: align(planner.cursor - planner.base, 8),
    operations: planner.operations.length, state: STATE,
    files: filePlans.map(file => ({name: file.name, size: file.bytes.length,
      source: file.source, readback: file.readback, digest: file.digestOutput,
      handle: file.handle})),
    directory: {buffer: directory, entries: DIRECTORY_ENTRIES,
      handle: directoryHandle, extra: extraEntry},
    convertPacket: convert.packet};
}

module.exports = {buildDonorPlan};
