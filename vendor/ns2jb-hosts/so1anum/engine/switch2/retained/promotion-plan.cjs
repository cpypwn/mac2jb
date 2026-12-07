// Compile the deterministic bootstrap-to-retained descriptor promotion into
// one synchronous SmileBASIC VM.  FS executes only its ordinary storage IPC;
// every control-flow decision is made in the application process.
const {packet} = require('../../shared/ipc.cjs');
const functions = require('../../shared/sdk-functions.json');

const check = (ok, message) => { if (!ok) throw Error(message); };
const align = (value, boundary) => Math.ceil(value / boundary) * boundary;
const u64 = value => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};

function cacheEntry(offset, address) {
  const bytes = Buffer.alloc(0x30);
  bytes.writeBigUInt64LE(BigInt(offset), 0);
  bytes.writeBigUInt64LE(0x4000n, 8);
  bytes.fill(1, 0x10, 0x13);
  bytes.writeBigUInt64LE(BigInt(address), 0x20);
  bytes.writeBigUInt64LE(0x4000n, 0x28);
  return bytes;
}

class PacketPlan {
  constructor({base, limit, sdk, handle}) {
    Object.assign(this, {base, limit, sdk, handle});
    this.cursor = base;
    this.outputCursor = limit;
    this.uploads = [];
    this.outputs = [];
    this.operations = [];
    this.livePacket = this.upload(Buffer.alloc(0x1000), 0x1000,
      'shared-live-packet');
  }
  reserve(bytes, alignment = 8, label = 'data') {
    const address = align(this.cursor, alignment);
    check(address + bytes <= this.outputCursor,
      'Promotion packet arena is full');
    this.cursor = address + bytes;
    return {address, bytes, label};
  }
  upload(bytes, alignment = 8, label = 'data') {
    const region = this.reserve(bytes.length, alignment, label);
    this.uploads.push({...region, data: Buffer.from(bytes)});
    return region.address;
  }
  output(bytes, alignment = 8, label = 'output') {
    const address = Math.floor((this.outputCursor - bytes) / alignment) * alignment;
    check(address >= this.cursor, 'Promotion packet arena is full');
    this.outputCursor = address;
    const region = {address, bytes, label};
    this.outputs.push(region);
    return region.address;
  }
  send(bytes, label) {
    const template = this.upload(bytes, 16, label + ':template');
    const operation = {label, packet: this.livePacket, template,
      prepare: {function: this.sdk + require('../app/thread-code.json')
        .functions.memcpy.offset,
      args: [this.livePacket, template, bytes.length, 0],
      name: label + ':prepare'},
      call: {function: this.sdk + functions.send.offset,
        args: [this.livePacket, 4096, this.handle, 0], name: label}};
    this.operations.push(operation);
    return operation;
  }
  read(offset, length, label) {
    const destination = this.output(length, 8, label + ':output');
    const operation = this.send(packet(0, Buffer.concat([u64(offset), u64(length)]),
      {receive: [{address: destination, size: length, mode: 1}]}), label);
    return {destination, operation};
  }
  write(offset, bytes, label) {
    const source = this.upload(bytes, 8, label + ':value');
    const operation = this.send(packet(1,
      Buffer.concat([u64(offset), u64(bytes.length)]),
      {send: [{address: source, size: bytes.length, mode: 1}]}), label);
    return {source, operation};
  }
  image() {
    const image = Buffer.alloc(align(this.cursor - this.base, 8));
    for (const upload of this.uploads)
      upload.data.copy(image, upload.address - this.base);
    return image;
  }
}

function buildPromotionPlan(options) {
  const {sdk, code, stateBase, packetBase, packetLimit, candidateHandle,
    bootstrapOffset, array, owner, storageSize, before, cacheShape} = options;
  const planner = new PacketPlan({base: packetBase, limit: packetLimit,
    sdk, handle: candidateHandle});
  const dataOffset = 0x4000, dataEntryOffset = 0x90;
  const scratchOffset = before.length - 0x18, scratch = array + scratchOffset;
  const original = before.subarray(scratchOffset, scratchOffset + 16);
  const marker = Buffer.from('52455441494e454400ff1122aa559966', 'hex');
  const secondMarker = Buffer.from('52455441494e454401ee2233bb66aa77', 'hex');
  const dataHeader = cacheEntry(dataOffset, scratch);
  const canonicalControl = cacheEntry(0, array);
  const steps = [], evidence = {};
  const call = (name, args = [0, 0, 0, 0]) =>
    ({function: sdk + code[name].offset, args, name});
  const send = operation => {
    steps.push({name: operation.label + ':transport', test: operation.call,
      prefix: [operation.prepare], pass: 'zero'});
    steps.push({name: operation.label + ':result',
      test: call('memoryZero32', [operation.packet + 0x18, 0, 0, 0]),
      pass: 'nonzero', normalized: true});
  };
  const equal64 = (name, address, value) => steps.push({name,
    test: call('memoryEqualValue64', [address, value, 0, 0]),
    pass: 'nonzero', normalized: true});
  const equal32 = (name, address, value) => steps.push({name,
    test: {function: sdk + code.equal64.offset,
      args: [{u32: address}, value, 0, 0], name},
    pass: 'nonzero', normalized: true});
  const compare = (name, address, expected, offsets = null) => {
    offsets ||= Array.from({length: Math.ceil(expected.length / 8)}, (_, index) => index * 8)
      .filter(offset => offset + 8 <= expected.length);
    for (const offset of offsets)
      equal64(name + ':' + offset.toString(16), address + offset,
        expected.readBigUInt64LE(offset));
  };
  const read = (offset, length, label) => {
    const item = planner.read(offset, length, label);
    send(item.operation);
    return item.destination;
  };
  const write = (offset, bytes, label) => send(planner.write(offset, bytes, label).operation);

  if (cacheShape.clear) {
    write(bootstrapOffset + 0x30, Buffer.alloc(before.length - 0x30), 'clear-path-tail');
    evidence.cleared = read(bootstrapOffset + 0x30, before.length - 0x30,
      'capture-cleared-tail');
  }
  write(bootstrapOffset + scratchOffset, marker, 'write-scratch-marker');
  write(bootstrapOffset + dataEntryOffset, dataHeader, 'install-data-descriptor');
  evidence.dataHeader = read(bootstrapOffset + dataEntryOffset, dataHeader.length,
    'read-data-descriptor');
  compare('check-data-descriptor', evidence.dataHeader, dataHeader);

  evidence.marker = read(dataOffset, marker.length, 'read-data-marker');
  compare('check-data-marker', evidence.marker, marker);
  write(dataOffset, secondMarker, 'write-second-marker');
  evidence.secondMarker = read(bootstrapOffset + scratchOffset, secondMarker.length,
    'read-second-marker');
  compare('check-second-marker', evidence.secondMarker, secondMarker);
  write(dataOffset, original, 'restore-scratch-through-data');
  evidence.firstRestoration = read(bootstrapOffset + scratchOffset, original.length,
    'read-first-restoration');
  compare('check-first-restoration', evidence.firstRestoration, original);

  write(bootstrapOffset + dataEntryOffset + 0x20, u64(array),
    'point-data-at-control');
  evidence.controlBeforeCanonical = read(dataOffset, 0x30,
    'read-borrowed-control');
  compare('check-borrowed-control', evidence.controlBeforeCanonical,
    before.subarray(0, 16), [0, 8]);
  write(dataOffset, canonicalControl, 'install-canonical-control');
  evidence.control = read(0, before.length, 'read-canonical-control');
  equal64('check-control-offset', evidence.control, 0);
  equal64('check-control-length', evidence.control + 8, 0x4000);
  compare('check-canonical-data-descriptor', evidence.control + dataEntryOffset,
    cacheEntry(dataOffset, array));
  if (cacheShape.preserve)
    compare('check-preserved-auxiliary', evidence.control + 0x30,
      before.subarray(0x30, 0x90));

  write(dataEntryOffset + 0x20, u64(owner), 'select-owner');
  evidence.ownerPointer = read(dataEntryOffset + 0x20, 8, 'read-owner-pointer');
  equal64('check-owner-pointer', evidence.ownerPointer, owner);
  evidence.ownerBefore = read(dataOffset, 0x78, 'read-owner-before');
  equal64('check-owner-storage-size', evidence.ownerBefore + 0x20, storageSize);
  equal64('check-owner-block-size', evidence.ownerBefore + 0x28, 0x4000);
  equal64('check-owner-array', evidence.ownerBefore + 0x48, array);
  equal64('check-owner-array-length', evidence.ownerBefore + 0x50, before.length);
  equal32('check-owner-count', evidence.ownerBefore + 0x58, 10);
  equal64('check-owner-shift', evidence.ownerBefore + 0x60, 14);
  write(dataOffset + 0x58, Buffer.alloc(4), 'disable-owner-cache-loops');
  evidence.ownerAfter = read(dataOffset, 0x78, 'read-owner-after');
  equal64('check-owner-after-storage-size', evidence.ownerAfter + 0x20, storageSize);
  equal64('check-owner-after-block-size', evidence.ownerAfter + 0x28, 0x4000);
  equal64('check-owner-after-array', evidence.ownerAfter + 0x48, array);
  equal64('check-owner-after-array-length', evidence.ownerAfter + 0x50, before.length);
  equal32('check-owner-after-count', evidence.ownerAfter + 0x58, 0);
  equal64('check-owner-after-shift', evidence.ownerAfter + 0x60, 14);

  write(dataEntryOffset + 0x20, u64(scratch), 'select-scratch');
  evidence.scratchBefore = read(dataOffset, original.length, 'read-scratch-before');
  compare('check-scratch-before', evidence.scratchBefore, original);
  write(dataOffset, marker, 'write-canonical-marker');
  evidence.canonicalMarker = read(scratchOffset, marker.length,
    'read-canonical-marker');
  compare('check-canonical-marker', evidence.canonicalMarker, marker);
  write(dataOffset, original, 'restore-canonical-scratch');
  evidence.finalScratch = read(scratchOffset, original.length, 'read-final-scratch');
  compare('check-final-scratch', evidence.finalScratch, original);

  const blocks = {};
  steps.forEach((step, index) => {
    const next = index + 1 < steps.length ? 'step-' + (index + 1) : 'success';
    blocks['step-' + index] = {prefix: step.prefix || [], test: step.test,
      normalized: step.normalized === true,
      zero: step.pass === 'zero' ? next : 'failure',
      nonzero: step.pass === 'nonzero' ? next : 'failure'};
  });
  blocks.success = {calls: [call('store32', [stateBase, 1, 0, 0]),
    call('identity64', [1, 0, 0, 0])]};
  blocks.failure = {calls: [call('store32', [stateBase, 2, 0, 0]),
    call('identity64', [0, 0, 0, 0])]};
  const program = {state: Buffer.alloc(8), entry: 'step-0',
    prefix: [call('store32', [stateBase, 0, 0, 0])], blocks};
  return {program, image: planner.image(), packetBase,
    packetBytes: align(planner.cursor - packetBase, 8),
    operations: planner.operations.length, steps: steps.length,
    outputs: planner.outputs,
    evidence, dataOffset, dataEntryOffset, scratchOffset, scratch,
    original: Buffer.from(original), marker, secondMarker,
    dataHeader, canonicalControl};
}

module.exports = {buildPromotionPlan, cacheEntry, PacketPlan};
