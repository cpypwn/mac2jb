// Build immutable IPC packets and call descriptions for using the retained
// two-bucket FS-memory channel from a native SmileBASIC worker.  Each packet
// owns a full 4 KiB user-buffer because SendSyncRequestWithUserBuffer may
// replace the request with a reply.
const {packet} = require('../../shared/ipc.cjs');
const functions = require('../../shared/sdk-functions.json');

const check = (ok, message) => { if (!ok) throw Error(message); };
const align = (value, boundary) => Math.ceil(value / boundary) * boundary;
const u64 = value => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};

class RetainedWorkerPlan {
  constructor({base, limit, sdk, handle, dataOffset, pointerOffset,
    copyOffset = null}) {
    Object.assign(this, {base, limit, sdk, handle, dataOffset, pointerOffset, copyOffset});
    this.cursor = base;
    this.uploads = [];
    this.operations = [];
  }

  reserve(bytes, alignment = 8, label = 'data') {
    const address = align(this.cursor, alignment);
    check(address + bytes <= this.limit, 'Retained worker packet arena is full');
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

  sendTo(handle, bytes, label, {reusable = false} = {}) {
    const page = Buffer.alloc(4096); bytes.copy(page);
    let template = null;
    if (reusable) {
      template = this.upload(page, 4096, label + ':template');
    }
    const address = this.upload(page, 4096, label + ':packet');
    const operation = {label, packet: address, reusable, template,
      prepare: reusable ? [{function: this.sdk + this.copyOffset,
        args: [address, template, page.length, 0]}] : [],
      call: {function: this.sdk + functions.send.offset,
        args: [address, 4096, handle, 0]}};
    this.operations.push(operation);
    return operation;
  }

  send(bytes, label, options) { return this.sendTo(this.handle, bytes, label, options); }

  setPointer(address, label = 'set-pointer', options) {
    const source = this.upload(u64(address), 8, label + ':value');
    return this.setPointerFrom(source, label, options);
  }

  setPointerFrom(source, label = 'set-pointer', options) {
    return this.send(packet(1, Buffer.concat([u64(this.pointerOffset), u64(8)]),
      {send: [{address: source, size: 8, mode: 1}]}), label, options);
  }

  readData(length, destination, label = 'read-data', options) {
    return this.send(packet(0, Buffer.concat([u64(this.dataOffset), u64(length)]),
      {receive: [{address: destination, size: length, mode: 1}]}), label, options);
  }

  readControl(offset, length, destination, label = 'read-control', options) {
    return this.send(packet(0, Buffer.concat([u64(offset), u64(length)]),
      {receive: [{address: destination, size: length, mode: 1}]}), label, options);
  }

  writeData(bytes, label = 'write-data', options) {
    const source = this.upload(bytes, 8, label + ':value');
    return this.writeDataFrom(source, bytes.length, label, options);
  }

  writeDataFrom(source, length, label = 'write-data', options) {
    return this.send(packet(1, Buffer.concat([u64(this.dataOffset), u64(length)]),
      {send: [{address: source, size: length, mode: 1}]}), label, options);
  }

  read(address, length, label = 'read', options) {
    const destination = this.output(length, 8, label + ':output');
    return {destination, operations: [this.setPointer(address, label + ':select', options),
      this.readData(length, destination, label + ':fetch', options)]};
  }

  write(address, bytes, label = 'write', options) {
    return {operations: [this.setPointer(address, label + ':select', options),
      this.writeData(bytes, label + ':store', options)]};
  }

  writeFrom(address, source, length, label = 'write', options) {
    return {operations: [this.setPointer(address, label + ':select', options),
      this.writeDataFrom(source, length, label + ':store', options)]};
  }

  writeFromPointer(pointer, source, length, label = 'write', options) {
    return {operations: [this.setPointerFrom(pointer, label + ':select', options),
      this.writeDataFrom(source, length, label + ':store', options)]};
  }

  summary() {
    return {base: this.base, limit: this.limit, bytes: this.cursor - this.base,
      uploads: this.uploads.map(({address, bytes, label}) => ({address, bytes, label})),
      operations: this.operations.map(({label, packet, reusable, template}) =>
        ({label, packet, reusable, ...(template === null ? {} : {template})}))};
  }
}

module.exports = {RetainedWorkerPlan};
