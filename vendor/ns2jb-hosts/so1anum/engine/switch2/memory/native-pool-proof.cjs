const ARENA_BYTES = 0x2000000;
const FS_HEAP_BYTES = 0x4800000;
const PROGRESSIVE_SPAN = 0x1a00000;
const POOL_ALIGNMENT = 0x200000;
const ALLOCATOR_NODE_OFFSET = 0x3a00000;

function candidatesFor(target) {
  const candidates = [];

  for (let start = Math.ceil((target + 0x4000 - ARENA_BYTES) /
      POOL_ALIGNMENT) * POOL_ALIGNMENT;
    start <= target; start += POOL_ALIGNMENT) candidates.push(start);

  return candidates;
}

function candidateUnion(targets) {
  return [...new Set(targets.flatMap(candidatesFor))]
    .sort((a, b) => a - b);
}

function sourceFor(plan, address, length = 8) {
  const offset = address - plan.addressBias;
  const directBlock = Math.floor(offset / 0x4000) * 0x4000;
  const direct = directBlock % plan.cycle === 0 &&
    offset + length <= directBlock + 0x4000;
  const start = direct ? address : plan.addressBias +
    Math.floor(offset / plan.cycle) * plan.cycle;

  return {address: start, length: address - start + length};
}

function candidateProof(plan, targets) {
  const candidates = candidateUnion(targets);
  const commonStart = candidates.at(-1);
  const commonEnd = candidates[0] + FS_HEAP_BYTES;
  const firstNode = candidates[0] + ALLOCATOR_NODE_OFFSET;
  const firstSource = sourceFor(plan, firstNode, 0x40);

  return {candidates, commonStart, commonEnd, firstNode, firstSource,
    progresses: firstSource.address >= commonStart &&
      firstSource.address + firstSource.length <= commonEnd};
}

module.exports = {ARENA_BYTES, FS_HEAP_BYTES, PROGRESSIVE_SPAN, POOL_ALIGNMENT,
  ALLOCATOR_NODE_OFFSET, candidatesFor, candidateUnion, sourceFor,
  candidateProof};
