const transfer = require('../../shared/rpc.cjs');

async function write(session, address, bytes) {
  await transfer.writeOwned(session.memoryCapability, address, bytes);
}
async function read(session, address, length) {
  return transfer.readOwned(session.memoryCapability, address, length);
}
module.exports = {write, read};
