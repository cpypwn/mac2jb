const {pointerPacket} = require("../../shared/ipc.cjs");
const {check} = require("./session.cjs");
const functions = require('../../shared/sdk-functions.json');

function pathPacket(command, input, address, size) {
  return pathPackets(command, input, [{address, size}]);
}

function pathPackets(command, input, descriptors) {
  return pointerPacket(command, input, descriptors);
}

function paths(s, domain) {
  async function raw(handle, command, bytes, input = Buffer.alloc(0)) {
    const buffer = Buffer.alloc(Math.ceil(bytes.length / 4) * 4);
    bytes.copy(buffer);
    await s.write(s.base + 0x4000, buffer);
    return domain.send(s, 'Path command ' + command, handle,
      pathPacket(command, input, s.base + 0x4000, bytes.length));
  }
  const normal = (handle, command, filename, input) => {
    return raw(handle, command, Buffer.from(filename + '\0'), input);
  };
  return {raw, normal};
}

async function pathBatch(s, domain, live, base, operations) {
  const requestBytes = operations.length * 0x1000;
  const pathBase = base + requestBytes;
  let pathBytes = 0;
  const prepared = operations.map((operation, index) => {
    const {label, handle, command, filename, input = Buffer.alloc(0)} = operation;
    const bytes = Buffer.from(filename + '\0');
    const address = pathBase + pathBytes;
    pathBytes = (pathBytes + bytes.length + 3) & ~3;
    return {index, label, handle, command, input, bytes, address,
      request: base + index * 0x1000};
  });
  const length = requestBytes + pathBytes;
  const upload = Buffer.alloc(length);
  for (const item of prepared) {
    pathPacket(item.command, item.input, item.address, item.bytes.length)
      .copy(upload, item.request - base);
    item.bytes.copy(upload, item.address - base);
  }
  await s.write(base, upload);
  const transports = await s.rpc.batch(prepared.map(item => ({
    fn: live.sdk + functions.send.offset, args: [item.request, 0x1000, item.handle, 0],
  })));
  check(transports.every(item => item.result === 0), 'Path-batch transport failed');
  const pages = await s.readOwned(base, requestBytes);
  const rows = prepared.map((item, index) => {
    const reply = domain.wire.response(pages.subarray(index * 0x1000, index * 0x1000 + 256));
    for (const handle of [...reply.moves, ...reply.copies]) s.handles.add(handle);
    return {label: item.label, command: item.command, handle: item.handle, reply};
  });
  await s.record({operation: 'Path setup batch', requests: rows.length,
    results: rows.map(row => ({label: row.label, command: row.command,
      handle: row.handle, result: row.reply.canonicalResult}))});
  return rows;
}

module.exports = {pathPacket, pathPackets, paths, pathBatch};
