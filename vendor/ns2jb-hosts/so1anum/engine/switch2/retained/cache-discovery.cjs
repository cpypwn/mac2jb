const {PAGE_SIZE, TOTAL_PAGES, PAGE_TO_SPAN_OFFSET, PAGE_CLASS_OFFSET,
  allocatorHeader} = require('../memory/standard-allocator-state.cjs');
const ALLOCATOR_LAYOUTS = Object.freeze([
  Object.freeze({name: 'variant-b', linkResidue: 0xee978,
    sdkFromLink: 0x2978, sdkToHeapBase: 0x713000,
    heapResidue: 0xd9000}),
  Object.freeze({name: 'variant-a', linkResidue: 0xd8978,
    sdkFromLink: 0x978, sdkToHeapBase: 0x711000,
    heapResidue: 0xc7000}),
]);
function check(ok, message) { if (!ok) throw Error(message); }

function classSpanStarts(indexBytes, heapBase, pageClass) {
  check(Buffer.isBuffer(indexBytes) && indexBytes.length >= PAGE_CLASS_OFFSET + TOTAL_PAGES &&
    Number.isSafeInteger(heapBase) && Number.isInteger(pageClass) &&
    pageClass > 0 && pageClass <= 57,
  'Allocator class-index inputs are invalid');
  check(indexBytes.subarray(0, 24).equals(allocatorHeader(heapBase)),
    'Allocator class index has the wrong central header');
  const classes = indexBytes.subarray(PAGE_CLASS_OFFSET, PAGE_CLASS_OFFSET + TOTAL_PAGES);
  const spans = new Map();
  for (let page = 0; page < classes.length; page++) {
    if (classes[page] !== pageClass) continue;
    const pointer = Number(indexBytes.readBigUInt64LE(PAGE_TO_SPAN_OFFSET + page * 8));
    check(Number.isSafeInteger(pointer) && pointer >= heapBase &&
      pointer + 0x70 <= heapBase + TOTAL_PAGES * PAGE_SIZE,
    'Allocator class page has an invalid span pointer');
    if (!spans.has(pointer)) spans.set(pointer, heapBase + page * PAGE_SIZE);
  }
  return [...spans.values()].sort((left, right) => left - right);
}

module.exports = {ALLOCATOR_LAYOUTS, classSpanStarts};
