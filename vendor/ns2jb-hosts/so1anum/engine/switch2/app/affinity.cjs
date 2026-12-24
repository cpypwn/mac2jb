// Set only owned parked workers to a CPU allowed for this process.
const {live, check} = require("./session.cjs");
const reference = require("./thread-scheduling-reference.json").functions;
const compat = require("./compat-affinity-reference.json");
const copier = require('./thread-code.json').functions.memcpy;
const availableName = 'nn::os::GetThreadAvailableCoreMask()';
const idealCoreDontCare = 0xffffffff;
const names = [availableName,
  'nn::os::detail::ThreadManagerImplByHorizon::GetThreadAvailableCoreMask() const'];
const getThreadCoreMaskSvc = {module: 'nnSdk', offset: 0x158384, size: 32,
  bytes: 'e007bfa9c10100d4e30340f9610000b9e30740f9620000f9ff430091c0035fd6',
  sha256: 'edef9bd01da0ce33c69f48c4012afe76099a9a384d48ac91a2c4e89542299a12'};
const setThreadCoreMaskSvc = {module: 'nnSdk', offset: 0x1583a4, size: 8,
  bytes: 'e10100d4c0035fd6',
  sha256: '7f95f9bc19d4d77aa81c618046994a1f21e550df121cc5ab7913daa0f604ad2b'};
const threadHandleOffset = 0x1b0;

function verificationEntries() {
  return [...names.map(name => ({expected: reference[name],
    label: 'Thread affinity ' + name})),
  {expected: getThreadCoreMaskSvc, label: 'Thread affinity svcGetThreadCoreMask'},
  {expected: setThreadCoreMaskSvc, label: 'Thread affinity svcSetThreadCoreMask'},
  {expected: compat.import, label: 'SDK affinity import'}];
}

async function verify(s) {
  if (s.affinityCodeVerified) return;
  await s.verifyCodeMany(verificationEntries(), copier);
  const target = Number((await s.read(live.sdk + compat.gotOffset, 8)).readBigUInt64LE());
  check(Number.isSafeInteger(target) && target > 0 &&
    (await s.read(target, compat.target.size)).toString('hex') === compat.target.bytes,
    'The compatibility affinity wrapper differs');
  check((await s.read(target + compat.symbolOffsetFromTarget, compat.symbol.length + 1)).toString() === compat.symbol + '\0',
    'The compatibility wrapper resolves a different function');
  s.affinityCodeVerified = true;
}

async function available(s) {
  await verify(s);
  if (!s.affinityMasks) {
    const [process, sdk] = await s.rpc.batch([
      {fn: live.sdk + reference[availableName].offset, args: [0, 0, 0, 0]},
      {fn: live.sdk + compat.import.offset, args: [0, 0, 0, 0]},
    ]);
    const processMask = process.result, sdkMask = sdk.result;

    check([processMask, sdkMask].every(mask => Number.isSafeInteger(mask) && mask > 0 && mask < 2 ** 32) &&
      (BigInt(sdkMask) & BigInt(processMask)) === BigInt(sdkMask), 'Unexpected available CPU masks');
    s.affinityMasks = {processMask: String(processMask), sdkMask: String(sdkMask)};
    await s.record({operation: 'availableCoreMasks', ...s.affinityMasks});
  }
  return BigInt(s.affinityMasks.processMask);
}

async function kernelHandles(s, workers) {
  const output = s.base + 0x2c00;
  const copied = await s.rpc.batch(workers.map((worker, index) => ({
    fn: live.sdk + copier.offset,
    args: [output + index * 4, worker.thread + threadHandleOffset, 4, 0],
  })));

  copied.forEach((reply, index) => check(reply.result === Number(
    BigInt.asUintN(32, BigInt(output + index * 4))),
  'Thread handle copy failed'));
  const bytes = await s.readOwned(output, workers.length * 4);

  return workers.map((worker, index) => {
    const handle = bytes.readUInt32LE(index * 4);

    check(handle > 0, 'Worker has no kernel thread handle');

    return handle;
  });
}

async function setMasks(s, workers, masks, handles) {
  const results = await s.rpc.batch(handles.map((handle, index) => ({
    fn: live.sdk + setThreadCoreMaskSvc.offset,
    args: [handle, idealCoreDontCare, masks[index]],
  })));
  for (let i = 0; i < workers.length; i++)
    await s.record({operation: 'workerAffinitySet', label: workers[i].label,
      thread: workers[i].thread, handle: handles[i], requested: masks[i].toString(),
      result: results[i].result, bulk: workers.length > 1, directSvc: true});
  check(results.every(item => item.result === 0),
    'Kernel rejected a worker affinity mask: ' +
      results.map(item => item.result).join(', '));
}

async function pinAll(s, workers, masks) {
  await verify(s);
  await available(s);
  const handles = await kernelHandles(s, workers);
  const beforeOutput = s.base + 0x2800, afterOutput = s.base + 0x2900;
  const getCalls = output => handles.map((handle, index) =>
    ({fn: live.sdk + getThreadCoreMaskSvc.offset,
      args: [output + index * 16, output + index * 16 + 8, handle]}));
  const beforeResult = await s.rpc.batch(getCalls(beforeOutput));
  check(beforeResult.every(item => item.result === 0), 'Bulk worker affinity query failed');
  const beforeBytes = await s.readOwned(beforeOutput, workers.length * 16);
  await setMasks(s, workers, masks, handles);
  const afterResult = await s.rpc.batch(getCalls(afterOutput));
  check(afterResult.every(item => item.result === 0), 'Bulk worker affinity readback failed');
  const afterBytes = await s.readOwned(afterOutput, workers.length * 16);
  const mismatches = [];
  for (let i = 0; i < workers.length; i++) {
    const before = beforeBytes.readBigUInt64LE(i * 16 + 8);
    const after = afterBytes.readBigUInt64LE(i * 16 + 8);
    await s.record({operation: 'workerAffinity', label: workers[i].label, thread: workers[i].thread,
      before: before.toString(), requested: masks[i].toString(),
      after: after.toString(), bulk: true, directSvc: true});
    if (before <= 0n || after !== masks[i])
      mismatches.push(`${i}:${masks[i]}->${after}`);
  }
  check(!mismatches.length,
    'Worker affinity readback differs (' + mismatches.join(', ') + ')');
}

module.exports = {verify, verificationEntries, available, pinAll};
