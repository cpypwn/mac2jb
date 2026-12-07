#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  generate,
  covers,
  TEMPLATE_SEEDS,
  HEADER_TEMPLATE_BYTES,
} = require('../retained/universal-header-table.cjs');

const cycle = 0x28000;
const layouts = [
  {edition: 'full', storageSize: 144827272},
  {edition: 'demo', storageSize: 144960616},
];
const output = path.join(__dirname, '..', 'retained', 'generated');
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

fs.mkdirSync(output, {recursive: true});

let utf8 = null;
const generated = layouts.map(layout => {
  const table = generate(layout.storageSize, cycle);

  utf8 ||= table.utf8;
  if (table.bytes.length !== table.templates * HEADER_TEMPLATE_BYTES)
    throw Error(layout.edition + ' table has an invalid length');
  for (const target of TEMPLATE_SEEDS)
    if (!covers(table, target, layout.storageSize, cycle))
      throw Error(layout.edition + ' table does not cover seed ' + target);
  return {layout, table};
});
const [{table}, ...others] = generated;

for (const item of others)
  if (!item.table.bytes.equals(table.bytes))
    throw Error('Known storage layouts require different universal tables');
const tableFile = 'universal-header.bin';
const utf8File = 'universal-header-utf8.bin';

fs.writeFileSync(path.join(output, tableFile), table.bytes);
fs.writeFileSync(path.join(output, utf8File), utf8);
const manifest = {
  version: 1,
  generatedBy: path.relative(path.join(__dirname, '..', '..', '..'),
    __filename),
  utf8: {file: utf8File, bytes: utf8.length, sha256: sha256(utf8)},
  table: {
    file: tableFile,
    bytes: table.bytes.length,
    sha256: sha256(table.bytes),
    templates: table.templates,
    plannerMemoEntries: table.plannerMemoEntries,
    cycle,
    storageSizes: layouts.map(layout => layout.storageSize),
  },
};

fs.writeFileSync(path.join(output, 'universal-header-tables.json'),
  JSON.stringify(manifest, null, 2) + '\n');
console.log(`${layouts.map(layout => layout.edition).join('/')} table: ` +
  `${table.templates} templates, ${table.bytes.length} bytes, ` +
  `${manifest.table.sha256}`);
console.log(`utf8: ${utf8.length} bytes, ${manifest.utf8.sha256}`);
