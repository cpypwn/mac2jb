// FS can map native arenas below 4 GiB. Keep only the null 16 KiB page out of
// generic memory operations; object-specific validators impose tighter ranges.
const MIN_FS_ADDRESS = 0x4000;
const FS_ADDRESS_LIMIT = 2 ** 39;

module.exports = {MIN_FS_ADDRESS, FS_ADDRESS_LIMIT};
