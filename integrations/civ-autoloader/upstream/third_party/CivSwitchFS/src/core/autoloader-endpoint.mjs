// Retained-endpoint access for the autoloader after CivSwitchFS promotion.
//
// Core promotion leaves the candidate IStorage open and installs a two-bucket
// read/write endpoint inside its cache array. Follow-up stages re-arm that
// endpoint from the published `fsKaihen` snapshot and validate its canonical
// layout before touching FS memory; nothing here depends on promotion's local
// closure.

import coreRuntime from "./runtime.mjs";

const {
    allocPage,
    closeHandle,
    cmifReply,
    ipcCommit,
    ipcStorageInvalidate,
    ipcStorageRead,
    ipcStorageWrite,
    openMount,
    prepPacket,
    read32,
    read_bytes,
    sendIPC,
    write32,
    write64,
    write_bytes
} = coreRuntime;

const ARRAY_LENGTH = 0x5a0;
const DATA_OFFSET = 0x4000;
const DATA_ENTRY_OFFSET = 0x90;
const RETIRE_SPAN = 0x8000;
const MAX_STORAGE_IO = 0x4000;

function readU64(bytes, offset) {
    let value = 0n;
    for (let i = 7; i >= 0; i--) {
        value = (value << 8n) | BigInt(bytes[offset + i] || 0);
    }
    return value;
}

function readU32(bytes, offset) {
    return (Number(bytes[offset] || 0) |
        (Number(bytes[offset + 1] || 0) << 8) |
        (Number(bytes[offset + 2] || 0) << 16) |
        (Number(bytes[offset + 3] || 0) << 24)) >>> 0;
}

function u64Bytes(value) {
    const out = new Array(8);
    let remaining = BigInt(value);
    for (let i = 0; i < 8; i++) {
        out[i] = Number(remaining & 0xffn);
        remaining >>= 8n;
    }
    return out;
}

function bytesEqual(left, right) {
    if (!Array.isArray(left) || !Array.isArray(right) ||
        left.length !== right.length) {
        return false;
    }

    for (let i = 0; i < left.length; i++) {
        if (left[i] !== right[i]) {
            return false;
        }
    }
    return true;
}

function isValidAddress(address, length = 0) {
    return Number.isSafeInteger(address) && Number.isSafeInteger(length) &&
        address >= 0x100000000 && length >= 0 && address + length < 0x8000000000;
}

function readBuffer(address, length) {
    return read_bytes(address, length);
}

function writeBuffer(address, bytes) {
    write_bytes(address, bytes);
}

export async function armRetainedEndpoint(snapshot) {
    const saved = snapshot?.endpoint;
    const candidateHandle = Number(snapshot?.candidateHandle);
    const array = Number(saved?.array);
    const owner = Number(saved?.owner);

    if (!snapshot || !Number.isInteger(candidateHandle) || candidateHandle <= 0 ||
        !isValidAddress(array) || !isValidAddress(owner)) {
        throw new Error("retained endpoint snapshot is missing from fsKaihen");
    }

    if (saved.arrayLength !== ARRAY_LENGTH ||
        saved.dataOffset !== DATA_OFFSET ||
        saved.dataEntryOffset !== DATA_ENTRY_OFFSET) {
        throw new Error("retained endpoint snapshot layout differs from the canonical layout");
    }

    const endpoint = {
        array,
        owner,
        arrayLength: ARRAY_LENGTH,
        dataOffset: DATA_OFFSET,
        dataEntryOffset: DATA_ENTRY_OFFSET,
        candidateHandle,
        pointer: 0,
        armed: false,
        readBuf: allocPage(0x1000),
        writeBuf: allocPage(0x1000),
        packetBuf: allocPage(0x2000)
    };

    // Inline IStorage Read/Write packets reuse one preallocated packet buffer
    // instead of allocating a fresh page via calloc ROP on every command.
    // Byte layouts match src/core/ipc/storage.js ipcStorageRead/Write.
    async function storageRead(offset, length, stage) {
        if (!Number.isInteger(offset) || offset < 0 ||
            !Number.isInteger(length) || length <= 0 || length > MAX_STORAGE_IO) {
            throw new Error((stage || "endpoint") + " invalid storage read");
        }

        const pkt = endpoint.packetBuf;
        const outAddress = BigInt(endpoint.readBuf);
        prepPacket(pkt, (4 | (1 << 24)) >>> 0, 0x0C, []);
        write32(pkt + 8n, BigInt(length));
        write32(pkt + 12n, BigInt(Number(outAddress & 0xFFFFFFFFn)));
        write32(pkt + 16n, BigInt(((1 |
            (Number((outAddress >> 36n) & 7n) << 2) |
            (Number((outAddress >> 32n) & 15n) << 28)) >>> 0)));
        write32(pkt + 0x20n, 0x49434653n);
        write32(pkt + 0x28n, 0n);
        write64(pkt + 0x30n, BigInt(offset));
        write64(pkt + 0x38n, BigInt(length));

        const transport = Number(sendIPC(candidateHandle, pkt)) >>> 0;

        if (transport !== 0) {
            throw new Error((stage || "endpoint") + " read failed transport=0x" +
                transport.toString(16) + " result=0x" + transport.toString(16));
        }

        const reply = cmifReply(pkt);
        const magic = Number(read32(pkt + BigInt(reply.at))) >>> 0;
        const error = Number(reply.result) >>> 0;

        if (magic !== 0x4F434653 || error !== 0) {
            throw new Error((stage || "endpoint") + " read failed transport=0x" +
                transport.toString(16) + " result=0x" + error.toString(16));
        }

        return readBuffer(endpoint.readBuf, length);
    }

    async function storageWrite(offset, bytes, stage) {
        if (!Number.isInteger(offset) || offset < 0 ||
            !Array.isArray(bytes) || bytes.length <= 0 || bytes.length > MAX_STORAGE_IO) {
            throw new Error((stage || "endpoint") + " invalid storage write");
        }

        writeBuffer(endpoint.writeBuf, bytes);

        const pkt = endpoint.packetBuf;
        const inputAddress = BigInt(endpoint.writeBuf);
        const writeOffset = BigInt(offset);
        const writeSize = BigInt(bytes.length);
        prepPacket(pkt, (4 | (1 << 20)) >>> 0, 0x0C, []);
        write32(pkt + 8n, writeSize & 0xFFFFFFFFn);
        write32(pkt + 12n, inputAddress & 0xFFFFFFFFn);
        write32(pkt + 16n, 1n | ((inputAddress >> 36n) << 2n) |
            ((writeSize >> 32n) << 24n) |
            (((inputAddress >> 32n) & 0xFn) << 28n));
        write32(pkt + 0x20n, 0x49434653n);
        write32(pkt + 0x28n, 1n);
        write64(pkt + 0x30n, writeOffset);
        write64(pkt + 0x38n, writeSize);

        const transport = Number(sendIPC(candidateHandle, pkt)) >>> 0;

        if (transport !== 0) {
            throw new Error((stage || "endpoint") + " write failed transport=0x" +
                transport.toString(16) + " result=0x" + transport.toString(16));
        }

        const reply = cmifReply(pkt);
        const magic = Number(read32(pkt + BigInt(reply.at))) >>> 0;
        const error = Number(reply.result) >>> 0;

        if (magic !== 0x4F434653 || error !== 0) {
            throw new Error((stage || "endpoint") + " write failed transport=0x" +
                transport.toString(16) + " result=0x" + error.toString(16));
        }
    }

    async function setPointer(address, stage) {
        if (!isValidAddress(address)) {
            throw new Error("invalid retained pointer target 0x" +
                Number(address).toString(16));
        }

        if (address === endpoint.pointer) {
            return;
        }

        const target = u64Bytes(address);
        await storageWrite(endpoint.dataEntryOffset + 0x20, target,
                           (stage || "setPointer") + " write");

        if (globalThis.__AUTOLOADER_ENDPOINT_VERIFY__ === true) {
            const observed = await storageRead(endpoint.dataEntryOffset + 0x20,
                                               8, (stage || "setPointer") +
                                               " readback");

            if (!bytesEqual(observed, target)) {
                throw new Error("retained pointer readback differs");
            }
        }

        endpoint.pointer = address;
    }

    async function readMemory(address, length, stage) {
        if (!Number.isInteger(length) || length <= 0 || length > 0x600000 ||
            !isValidAddress(address, length)) {
            throw new Error((stage || "readFs") + " invalid read range");
        }

        const parts = [];
        for (let at = 0; at < length; at += 0x4000) {
            await setPointer(address + at, (stage || "readFs") + " pointer");
            parts.push(await storageRead(endpoint.dataOffset,
                                         Math.min(0x4000, length - at),
                                         (stage || "readFs") + " data"));
        }

        let out = [];
        for (const part of parts) {
            out = out.concat(part);
        }
        return out;
    }

    async function writeMemory(address, bytes, stage) {
        if (!Array.isArray(bytes) || bytes.length <= 0 || bytes.length > 0x600000 ||
            !isValidAddress(address, bytes.length)) {
            throw new Error((stage || "writeFs") + " invalid write range");
        }

        for (let at = 0; at < bytes.length; at += 0x4000) {
            const part = bytes.slice(at, at + 0x4000);
            await setPointer(address + at, (stage || "writeFs") + " pointer");
            await storageWrite(endpoint.dataOffset, part, stage || "writeFs");
            const observed = await storageRead(endpoint.dataOffset, part.length,
                                               (stage || "writeFs") + " readback");

            if (!bytesEqual(observed, part)) {
                throw new Error("FS write readback differs at 0x" +
                    Number(address + at).toString(16));
            }
        }
    }

    async function writeMemoryUnverified(address, bytes, stage) {
        if (!Array.isArray(bytes) || bytes.length <= 0 || bytes.length > 0x100 ||
            !isValidAddress(address, bytes.length)) {
            throw new Error((stage || "writeFs") + " invalid unverified write");
        }

        await setPointer(address, (stage || "writeFs") + " pointer");
        await storageWrite(endpoint.dataOffset, bytes, stage || "writeFs");
    }

    async function compareWriteMemory(address, expectedBefore, expectedAfter, stage) {
        if (!Array.isArray(expectedBefore) || !Array.isArray(expectedAfter) ||
            expectedBefore.length !== expectedAfter.length ||
            expectedBefore.length <= 0 || expectedBefore.length > 0x100) {
            throw new Error((stage || "compareWrite") + " needs equal bounded bytes");
        }

        const before = await readMemory(address, expectedBefore.length,
                                        (stage || "compareWrite") + " precondition");

        if (!bytesEqual(before, expectedBefore)) {
            throw new Error((stage || "compareWrite") +
                " precondition differs; no write issued");
        }

        await writeMemory(address, expectedAfter, stage || "compareWrite");
        return {address, length: expectedAfter.length, verified: true};
    }

    async function park() {
        await setPointer(endpoint.array, "parkEndpoint");

        if (endpoint.pointer !== endpoint.array) {
            throw new Error("endpoint pointer did not park");
        }

        return endpoint.pointer;
    }

    const head = await storageRead(0, 0x30, "endpoint head");

    if (readU64(head, 0) !== 0n || readU64(head, 8) !== BigInt(endpoint.dataOffset)) {
        throw new Error("control bucket is not the recognized owned array");
    }

    const entry = await storageRead(endpoint.dataEntryOffset, 0x30,
                                    "endpoint entry");

    if (readU64(entry, 0) !== BigInt(endpoint.dataOffset) ||
        readU64(entry, 8) !== BigInt(endpoint.dataOffset) ||
        entry[0x10] !== 1 || entry[0x11] !== 1 || entry[0x12] !== 1) {
        throw new Error("data descriptor differs from canonical");
    }

    const pointer = readU64(entry, 0x20);

    if (pointer < 0x100000000n || pointer >= 0x8000000000n) {
        throw new Error("data descriptor pointer is not canonical");
    }

    endpoint.pointer = Number(pointer);
    let movedPointer = false;

    try {
        await setPointer(endpoint.owner, "arm-owner");
        movedPointer = true;
        const ownerBytes = await storageRead(endpoint.dataOffset, 0x78,
                                             "endpoint owner");

        if (readU64(ownerBytes, 0x48) !== BigInt(endpoint.array) ||
            readU64(ownerBytes, 0x50) !== 0x5a0n ||
            readU32(ownerBytes, 0x58) !== 0 ||
            readU64(ownerBytes, 0x60) !== 14n) {
            throw new Error("retained owner layout changed");
        }

        await setPointer(endpoint.array, "arm-canonical");
        movedPointer = false;
    } catch (error) {
        if (movedPointer) {
            try {
                await setPointer(endpoint.array, "arm-rollback");
            } catch { /* best effort; report the original validation error */ }
        }

        throw error;
    }

    endpoint.armed = true;

    endpoint.read = readMemory;
    endpoint.writeUnverified = writeMemoryUnverified;
    endpoint.compareWrite = compareWriteMemory;
    endpoint.park = park;
    endpoint.storageRead = async (offset, length) => storageRead(offset, length,
                                                                 "retire");
    endpoint.storageWrite = async (offset, bytes) => storageWrite(offset, bytes,
                                                                  "retire");
    return endpoint;
}

/**
 * Conditional endpoint retire for a kaiHEN chain that failed before HEN
 * startup. Success leaves the candidate entry clean and committed. Never
 * throws: failures return `{safe: false}` and are reported through `log`.
 */
export async function retireEndpoint({endpoint, candidateHandle, saveCommitted,
    log = async () => {}}) {
    const candidate = Number(candidateHandle);

    if (!endpoint || !endpoint.armed) {
        await log("RETIRE: endpoint is not armed; nothing to park");
        return {safe: false, parked: false, reason: "endpoint not armed"};
    }

    let parked = false;
    try {
        await endpoint.park();
        parked = endpoint.pointer === endpoint.array;
    } catch (error) {
        await log("RETIRE: endpoint park failed: " +
            String(error?.message || error));
    }

    if (!parked) {
        await log("STATE IS UNSAFE - endpoint pointer not parked");
        return {safe: false, parked, reason: "endpoint pointer not parked"};
    }

    if (!Number.isInteger(candidate) || candidate <= 0) {
        return {safe: false, parked, reason: "no candidate handle"};
    }

    if (!saveCommitted) {
        await log("STATE IS UNSAFE - no confirmed save commit");
        return {safe: false, parked, reason: "no confirmed save commit"};
    }

    try {
        const probe = allocPage(0x1000);
        const baselineRead = ipcStorageRead(candidate, 0n, 16, probe);
        const baseline = baselineRead && baselineRead.error === 0 &&
            baselineRead.transport === 0 && baselineRead.protocolOk !== false
            ? readBuffer(probe, 16) : null;

        if (!baseline || readU64(baseline, 0) !== 0n ||
            readU64(baseline, 8) !== 0x4000n) {
            await log("STATE IS UNSAFE - candidate array head mismatch");
            return {safe: false, parked, reason: "candidate offset 0 is not the alias head"};
        }

        const invalidated = ipcStorageInvalidate(candidate, 0, RETIRE_SPAN);

        if (!(invalidated && invalidated.error === 0)) {
            await log("STATE IS UNSAFE - cache invalidate failed");
            return {safe: false, parked, reason: "cache invalidate failed"};
        }

        const afterRead = ipcStorageRead(candidate, 0n, 16, probe);
        const after = afterRead && afterRead.error === 0 &&
            afterRead.transport === 0 && afterRead.protocolOk !== false
            ? readBuffer(probe, 16) : null;

        if (!after || bytesEqual(after, baseline)) {
            await log("STATE IS UNSAFE - cache entry did not drop on invalidate");
            return {safe: false, parked, reason: "candidate view did not change after invalidate"};
        }

        const neutralizer = allocPage(0x1000);
        const fill = new Array(16).fill(0x42);
        writeBuffer(neutralizer, fill);
        const written = ipcStorageWrite(candidate, 0n, neutralizer, 16);

        if (!(written && written.transport === 0 && written.error === 0)) {
            await log("STATE IS UNSAFE - neutralising write failed");
            return {safe: false, parked, reason: "neutralising write failed"};
        }

        const saveMount = openMount("save");

        if (!(saveMount && saveMount.handle)) {
            await log("STATE IS UNSAFE - save mount clone failed");
            return {safe: false, parked, reason: "save mount clone failed"};
        }

        let commitResult = null;
        try {
            commitResult = ipcCommit(saveMount.handle);
        } finally {
            try {
                closeHandle(saveMount.handle);
            } catch { /* already gone */ }
        }

        if (commitResult !== 0) {
            await log("STATE IS UNSAFE - save commit failed");
            return {safe: false, parked, reason: "save commit failed"};
        }

        await log("RETIRE: drop confirmed, alias neutralised + save commit");
        return {safe: true, parked, reason: "drop confirmed"};
    } catch (error) {
        await log("STATE IS UNSAFE - retire error: " +
            String(error?.message || error).slice(0, 96));
        return {safe: false, parked, reason: "retire threw: " + String(error?.message || error)};
    }
}
