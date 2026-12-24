/* Host-side checks for the retained FS-memory reader; no console or native memory is used. */

import assert from "node:assert/strict";

const ARRAY_LENGTH = 0x5A0;
const CHUNK_BYTES = 0x4000;
const DATA_OFFSET = 0x4000;
const DATA_ENTRY_OFFSET = 0x90;
const ARRAY = 0x200000000;
const OWNER = 0x200001000;
const ROOT = 0x200010000;
const STORAGE_HANDLE = 0x41;
const STORAGE_SIZE = 0x200000;
const buffers = new Map();
const regions = new Map();
let nextBuffer = 0x100000n;
let storageWrites = 0;

function putU64(bytes, offset, value) {
    let word = BigInt(value);

    for (let index = 0; index < 8; index++) {
        bytes[offset + index] = Number(word & 0xFFn);
        word >>= 8n;
    }
}

function getU64(bytes, offset) {
    let value = 0n;

    for (let index = 7; index >= 0; index--) {
        value = (value << 8n) | BigInt(bytes[offset + index]);
    }

    return value;
}

function makeDescriptor(offset, pointer) {
    const bytes = new Array(0x30).fill(0);
    putU64(bytes, 0, offset);
    putU64(bytes, 8, CHUNK_BYTES);
    bytes[0x10] = 1;
    bytes[0x11] = 1;
    bytes[0x12] = 1;
    putU64(bytes, 0x20, pointer);
    putU64(bytes, 0x28, CHUNK_BYTES);
    return bytes;
}

function writeRegion(address, bytes) {
    regions.set(address, bytes.slice());
}

function readRegion(address, length) {
    const requested = Number(address);

    for (const [base, bytes] of regions) {
        if (requested >= base && requested + length <= base + bytes.length) {
            return bytes.slice(requested - base, requested - base + length);
        }
    }

    throw new Error("host fixture received an unmapped read");
}

function readBuffer(address, length) {
    const start = BigInt(address);

    for (const [base, bytes] of buffers) {
        if (start >= base && start + BigInt(length) <= base + BigInt(bytes.length)) {
            return {bytes, offset: Number(start - base)};
        }
    }

    throw new Error("host fixture received an unknown IPC buffer");
}

const array = new Array(ARRAY_LENGTH).fill(0);
const owner = new Array(0x78).fill(0);
const target = Array.from({length: CHUNK_BYTES + 8}, (_, index) => index % 0x100);
putU64(array, 0, 0);
putU64(array, 8, CHUNK_BYTES);
array.splice(DATA_ENTRY_OFFSET, 0, ...makeDescriptor(DATA_OFFSET, ARRAY));
array.length = ARRAY_LENGTH;
putU64(owner, 0x20, STORAGE_SIZE);
putU64(owner, 0x28, CHUNK_BYTES);
putU64(owner, 0x48, ARRAY);
putU64(owner, 0x50, ARRAY_LENGTH);
putU64(owner, 0x60, 14);
writeRegion(ARRAY, array);
writeRegion(OWNER, owner);
writeRegion(ROOT, target);

const AnalysisBytes = {
    readU32LE(bytes, offset) {
        return (bytes[offset] | (bytes[offset + 1] << 8) |
            (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
    },
    readU64LE: getU64,
    writeU64LE: putU64,
    equal(left, right) {
        return left.length === right.length && left.every((byte, index) => byte === right[index]);
    },
    toHex(bytes, start, end) {
        return bytes.slice(start, end).map(byte => byte.toString(16).padStart(2, "0")).join("");
    }
};

globalThis.fsMemory = {
    candidateHandle: STORAGE_HANDLE,
    storageSize: STORAGE_SIZE,
    endpoint: {
        array: ARRAY,
        owner: OWNER,
        arrayLength: ARRAY_LENGTH,
        dataOffset: DATA_OFFSET,
        dataEntryOffset: DATA_ENTRY_OFFSET,
        scratchOffset: ARRAY_LENGTH - 0x18
    },
    domainLayout: {rootVptr: ROOT, object: ROOT, domain: OWNER, manager: ARRAY}
};

globalThis.__CIVSWITCH_CORE_API__ = {
    AnalysisBytes,
    GADGET_MEMSET: 1n,
    allocPage(size) {
        const base = nextBuffer;
        nextBuffer += BigInt(size + 0x1000);
        buffers.set(base, new Array(size).fill(0));
        return base;
    },
    call_rop(_gadget, address, fill, length) {
        const buffer = readBuffer(address, Number(length));
        buffer.bytes.fill(Number(fill & 0xFFn), buffer.offset, buffer.offset + Number(length));
    },
    hex32(value) {
        return "0x" + (Number(value) >>> 0).toString(16).padStart(8, "0");
    },
    ipcStorageRead(handle, offset, length, output) {
        assert.equal(handle, STORAGE_HANDLE);
        const source = Number(offset) === DATA_OFFSET
            ? readRegion(getU64(array, DATA_ENTRY_OFFSET + 0x20), length)
            : readRegion(ARRAY + Number(offset), length);
        const buffer = readBuffer(output, length);
        buffer.bytes.splice(buffer.offset, length, ...source);
        return {error: 0, transport: 0};
    },
    ipcStorageWrite(handle, offset, input, length) {
        assert.equal(handle, STORAGE_HANDLE);
        assert.equal(Number(offset), DATA_ENTRY_OFFSET + 0x20,
                     "the reader may only write the data descriptor pointer");
        assert.equal(length, 8);
        const source = readBuffer(input, length);
        array.splice(Number(offset), length,
                     ...source.bytes.slice(source.offset, source.offset + length));
        writeRegion(ARRAY, array);
        storageWrites++;
        return {error: 0, transport: 0};
    },
    read8(address) {
        const buffer = readBuffer(address, 1);
        return BigInt(buffer.bytes[buffer.offset]);
    },
    read64(address) {
        const buffer = readBuffer(address, 8);
        return getU64(buffer.bytes, buffer.offset);
    },
    write8(address, value) {
        const buffer = readBuffer(address, 1);
        buffer.bytes[buffer.offset] = Number(value & 0xFFn);
    }
};

const {openFsMemory, readFsMemory, releaseFsMemory} =
    await import("../src/core/helpers/fs-memory.mjs");

await assert.rejects(() => readFsMemory(ROOT, 8), /call openFsMemory/);

globalThis.fsMemory.endpoint.dataOffset = 0x5000;
await assert.rejects(() => openFsMemory(), /two-bucket layout/);
globalThis.fsMemory.endpoint.dataOffset = DATA_OFFSET;

owner[0x58] = 1;
writeRegion(OWNER, owner);
await assert.rejects(() => openFsMemory(), /zero-count layout/);
assert.equal(getU64(array, DATA_ENTRY_OFFSET + 0x20), BigInt(ARRAY),
             "a failed arm parks the descriptor on the owned array");
owner[0x58] = 0;
writeRegion(OWNER, owner);

const fsMemory = await openFsMemory();
assert.equal(fsMemory.pointer, ARRAY);
assert.equal(fsMemory.armed, true);
assert.equal(fsMemory.domainLayout.object, ROOT);
await assert.rejects(() => readFsMemory(ROOT, 0), /invalid FS-memory read range/);
await assert.rejects(() => readFsMemory(ROOT, 0x600001), /invalid FS-memory read range/);

const bytes = await readFsMemory(ROOT, target.length);
assert.deepEqual(bytes, target);
assert.equal(fsMemory.pointer, ROOT + CHUNK_BYTES);
assert.equal(await releaseFsMemory(), ARRAY);
assert.equal(fsMemory.pointer, ARRAY);
assert.equal(storageWrites > 0, true);
assert.equal(getU64(array, DATA_ENTRY_OFFSET + 0x20), BigInt(ARRAY));

console.log("retained FS-memory reader: all checks passed");
