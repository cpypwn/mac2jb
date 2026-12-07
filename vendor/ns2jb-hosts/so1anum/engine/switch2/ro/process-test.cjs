// A single owned page used to qualify RO's mapping authority on the real console.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const check = (ok, message) => { if (!ok) throw Error(message); };
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const snapshot = value => structuredClone(value);

async function dispatch({s, live, save}, request, state) {
  const source = s.base + 0x2200000, output = source + 0x1000;
  const command = request.command.slice('root-native-process-test-'.length);
  if (command === 'prepare') {
    const region = await s.rpc.query(source);
    check(!region.result && region.type === 5 && region.permissions === 3 && !region.attributes,
      'The source must be ordinary writable heap');
    const code = await fs.readFile(path.join(__dirname, '../process/test-function.bin'));
    check(code.length > 0 && code.length <= 0x1000, 'Unexpected test-function size');
    const page = Buffer.alloc(0x1000); code.copy(page);
    await s.write(source, page);
    check((await s.readOwned(source, page.length)).equals(page), 'Test code readback differs');
    state.processTest = {session: live.session, source, output, size: 0x1000,
      codeBytes: code.length, codeSha256: hash(code), pageSha256: hash(page), before: region};
    await save(); return snapshot(state.processTest);
  }
  const test = state.processTest;
  const destination = Number(request.destination);
  if (command === 'execute') {
    const region = await s.rpc.query(destination);
    check(!region.result && region.permissions === 5 && !region.attributes &&
      Number(BigInt(region.address) + BigInt(region.size)) >= destination + test.size,
      'RO did not provide a readable executable alias');
    check(hash(await s.read(destination, test.size)) === test.pageSha256, 'Executable alias bytes differ');
    const nonce = Number(request.nonce);
    await s.write(output, Buffer.alloc(64, 0xa5));
    test.destination = destination; test.nonce = nonce; test.pending = 'execute';
    await save();
    // The boot-time direct-call list predates this alias. The existing call4
    // bridge reaches it only after the live RX and complete-page hash checks.
    const code = await fs.readFile(path.join(__dirname, '../process/test-function.bin'));
    check(hash(code) === test.codeSha256, 'Test instructions changed after preparation');
    await s.rpc.verifyFunction(destination, code);
    test.result = await s.rpc.call4(destination, output, nonce, 0, 0);
    test.outputHex = (await s.readOwned(output, 48)).toString('hex');
    test.mapping = region; delete test.pending;
    await save(); return snapshot(test);
  }
  if (command === 'cleanup') {
    const sourceInfo = await s.rpc.query(source), aliasInfo = await s.rpc.query(destination);
    check(!sourceInfo.result && sourceInfo.type === 5 && sourceInfo.permissions === 3 && !sourceInfo.attributes,
      'The source page is still locked or changed');
    check(!aliasInfo.result && aliasInfo.type === 0 && aliasInfo.permissions === 0, 'The executable alias remains mapped');
    await s.write(source, Buffer.alloc(0x2000));
    test.cleanup = {source: sourceInfo, alias: aliasInfo}; test.finished = true;
    delete test.pending;
    await save(); return snapshot(test);
  }
  throw Error('Unknown owned process test operation');
}
module.exports = {dispatch};
