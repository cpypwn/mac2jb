'use strict';

const BLOCK_SIZE = 0x4000;
const MAX_BLOCKS = 2;

function parse(raw) {
  if (raw === undefined || raw === null || raw === '') return 0;
  if (!/^[0-9]+$/.test(String(raw))) throw Error('NS2_NEIGHBOR_PRIME_BLOCKS must be an integer');
  const blocks = Number(raw);
  if (!Number.isSafeInteger(blocks) || blocks < 0 || blocks > MAX_BLOCKS)
    throw Error(`NS2_NEIGHBOR_PRIME_BLOCKS must be between 0 and ${MAX_BLOCKS}`);
  return blocks;
}

function plan(blocks) {
  if (!Number.isSafeInteger(blocks) || blocks < 0 || blocks > MAX_BLOCKS)
    throw Error(`neighbor prime block count must be between 0 and ${MAX_BLOCKS}`);
  return Array.from({length: blocks}, (_, index) => index * BLOCK_SIZE);
}

module.exports = {BLOCK_SIZE, MAX_BLOCKS, parse, plan};
