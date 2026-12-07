const PAGE_SIZE = 0x1000;
const TOTAL_PAGES = 0x600;
const PAGE_TO_SPAN_OFFSET = 0xa40;
const PAGE_CLASS_OFFSET = 0x3a40;

function allocatorHeader(heapBase) {
  const bytes = Buffer.alloc(24);
  bytes.writeBigUInt64LE(BigInt(TOTAL_PAGES), 0);
  bytes.writeBigUInt64LE(BigInt(heapBase + PAGE_TO_SPAN_OFFSET), 8);
  bytes.writeBigUInt64LE(BigInt(heapBase + PAGE_CLASS_OFFSET), 16);
  return bytes;
}

module.exports = {PAGE_SIZE, TOTAL_PAGES, PAGE_TO_SPAN_OFFSET,
  PAGE_CLASS_OFFSET, allocatorHeader};
