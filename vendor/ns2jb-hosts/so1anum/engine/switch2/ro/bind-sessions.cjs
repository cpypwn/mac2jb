const fs = require('node:fs/promises');
const path = require('node:path');
const {connect} = require("../tools/fs-memory.cjs");
const {MIN_FS_ADDRESS, FS_ADDRESS_LIMIT} = require('../memory/address-range.cjs');
const check = (ok, message) => { if (!ok) throw Error(message); };

const ptr = (b, o = 0) => Number(b.readBigUInt64LE(o));
const contains = (range, address, bytes) => range &&
  Number.isSafeInteger(range.address) && Number.isSafeInteger(range.length) &&
  address >= range.address && address + bytes <= range.address + range.length;

async function main(memory = null, donor = null, artifacts = null) {
  memory ||= await connect();
  artifacts ||= memory.artifacts;
  const read = name => fs.readFile(path.join(__dirname, memory.info.session + name)).then(JSON.parse);
  const layout = artifacts?.layout || await read('-layout.json');
  const proof = artifacts?.loader || await read('-loader-root-copy.json');

  check(layout.report === memory.reportFile && proof.report === memory.reportFile, 'Stale session layout');
  check(layout.slots === layout.manager + 0xd48 &&
    layout.slots >= layout.dataRange.address &&
    layout.slots + 0x10000 <= layout.dataRange.address + layout.dataRange.length,
  'Session pool is outside the bounded SDK data range');
  check(Number.isInteger(donor?.handle) && Number.isInteger(donor?.root) &&
    donor.root > 0 && donor.root <= layout.count,
  'The prepared donor domain is missing');
  const donorEntryAddress = layout.table + (donor.root - 1) * 0x30;
  const [bytes, donorEntry] = await memory.readMany([
    {address: layout.slots, length: 0x10000},
    {address: donorEntryAddress, length: 0x30},
  ]), rows = [];

  for (let i = 0; i + 0x88 <= bytes.length; i += 0x88) {
    const b = bytes.subarray(i, i + 0x88), domain = ptr(b, 0x70);

    if (ptr(b) !== layout.holderVptr || ![proof.ownDomain, proof.targetDomain].includes(domain)) continue;
    const row = {address: layout.slots + i, domain, parent: ptr(b, 0x28), wait: b.readUInt32LE(0x30),
      tag: ptr(b, 0x38), state: b.readUInt32LE(0x40), receiveResult: b.readUInt32LE(0x44),
      receive: b.readUInt32LE(0x48), request: ptr(b, 0x60), capacity: ptr(b, 0x68),
      metadata: ptr(b, 0x78), raw: b.toString('hex')};

    check(row.wait === row.receive && row.capacity === 0x100 && row.tag === 1 && row.state === 1 &&
      layout.waiters.includes(row.parent), 'Server-session shape differs');
    rows.push(row);
  }

  check(rows.length === 2 && new Set(rows.map(r => r.domain)).size === 2, 'Server bindings are not unique');
  const binding = {session: memory.info.session, report: memory.reportFile, rows, waiters: layout.waiters};

  const bindingFile = path.join(__dirname,
    memory.info.session + '-bound-sessions.json');

  await fs.writeFile(bindingFile, JSON.stringify(binding, null, 2));

  const donorDomain = ptr(donorEntry, 0x18), donorObject = ptr(donorEntry, 0x20);

  check(donorDomain >= MIN_FS_ADDRESS && donorDomain < FS_ADDRESS_LIMIT &&
    contains(layout.heapRange, donorObject, 0x40),
  'The donor domain entry has no live owner or object');
  const donorHeader = await memory.read(donorObject, 0x40);
  const types = [{name: 'donor', handle: donor.handle, root: donor.root,
    entry: donorEntryAddress, domain: donorDomain, object: donorObject,
    metadata: ptr(donorEntry, 0x28), vptr: ptr(donorHeader),
    raw: donorEntry.toString('hex'), header: donorHeader.toString('hex')}];

  const typeProof = {session: memory.info.session, report: memory.reportFile,
    rows: types, codeAdapterValidation: 'fast-loader-gate'};
  const typesFile = path.join(__dirname,
    memory.info.session + '-filesystem-types.json');

  await fs.writeFile(typesFile, JSON.stringify(typeProof, null, 2));
  if (artifacts) Object.assign(artifacts, {binding, types: typeProof});
  const result = {session: memory.info.session, rows, types,
    files: {binding: bindingFile, types: typesFile}};

  console.log(JSON.stringify(result));

  return result;
}

module.exports = {main};
if (require.main === module)
  main().catch(e => { console.error(e.stack); process.exitCode = 1; });
