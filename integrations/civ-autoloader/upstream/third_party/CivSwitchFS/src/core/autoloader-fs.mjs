// Autoloader relay: runs inside CivSwitchFS's elevated window, after the
// fsp-srv identity is promoted and before CFS returns.  The first step is a
// real SD-card check; the kaiHEN native stage will be ported here next.
import coreRuntime, {waitMs} from "./runtime.mjs";
import {emitError, emitInfo} from "./logger.mjs";
import {armRetainedEndpoint, retireEndpoint} from "./autoloader-endpoint.mjs";
import {
    GATE_SETTLE_POLL_MS,
    GATE_SETTLE_TIMEOUT_MS,
    isSettledSession,
    waitForSettledSession
} from "./autoloader-settle.mjs";
import {
    buildRoDonorPackage,
    validateRoPolicy,
    ensureRoDonorCache,
    fnv1a32Hex,
    DONOR_PACKAGE_FSPATH
} from "./autoloader-donor.mjs";
import {
    CIV7_SDK_FROM_ROOT_VPTR,
    CIV7_SM_SERVICE_OFFSET,
    OPEN_SD_CARD_FILESYSTEM,
    RO_TITLE
} from "./autoloader-ro-data.mjs";

const DEV_MODE = () => globalThis.__AUTOLOADER_DEV__ === true;
// Canonical SD bootstrap path: /kaihen/bin/bootstrap.bin. The legacy
// /kaihen/bootstrap.bin fallback is kept for older packages for now and will
// be removed in a future version.
const BOOTSTRAP_PATHS = ["/kaihen/bin/bootstrap.bin", "/kaihen/bootstrap.bin"];
const RO_MAIN_PATHS = ["/kaihen/bin/ro/main", "/kaihen/ro/main"];
const PROD_PREFIXES = [
    "BUILD:", "KAIHEN PREP:", "DONOR:",
    "EVENT: qualified", "HANDOFF:", "RETIRE:",
    "LOOP: exchange", "LOOP: swapped", "LOOP: reply",
    "SMGET:", "ROCMD:", "FSREAD:", "FSPATCH:", "FSRESTORE:",
    "HEN:", "ERROR:"
];
const stage = message => {
    const text = String(message);
    const bare = text.startsWith("AUTOLOADER: ")
        ? text.slice("AUTOLOADER: ".length) : text;

    // Normal runs keep only the milestones and errors. The R1 debug run shows
    // the address-level detail too; it is the point of the mode.
    if (!DEV_MODE() && globalThis.__AUTOLOADER_DEBUG__ !== true &&
        !PROD_PREFIXES.some(prefix => bare.startsWith(prefix))) {
        return Promise.resolve();
    }

    // Info, not stage. Most of this module's lines are address-level detail
    // ("LOOP: mount 1 after=0x..."), and stage paints them yellow as though
    // each were a step the user is waiting for. The four milestones are
    // promoted by the copy table, which is where their wording and their bar
    // positions already live.
    const line = text.startsWith("AUTOLOADER:") ? text : "AUTOLOADER: " + text;
    // An ERROR: line is the location of a failure; declare it as one. The
    // caller that catches it still decides whether the run stops.
    return bare.startsWith("ERROR:") ? emitError(line) : emitInfo(line);
};
const _BUILD_UTC = "utc_time_holder";

const {
    allocPage,
    borrowThreadScheduling,
    buildRawFrame,
    call_rop,
    GADGET_MEMCPY,
    closeRawThread,
    launchRawWorker,
    waitRawThread,
    cloneObject,
    closeHandle,
    IPC_SEND_DISPATCHER,
    ipcCommit,
    ipcCreateDirectory,
    ipcCreateFile,
    ipcFreeSpace,
    ipcGetEntryType,
    ipcListDirectory,
    ipcOpenFile,
    ipcSimpleCmd,
    openMount,
    cmifReply,
    prepPacket,
    read8,
    read32,
    read64,
    read_bytes,
    readDomainObjects,
    sendDomainCmd,
    sendDomainCmdB,
    sendIPC,
    write32,
    write64,
    write8,
    writeDirtyData,
    writeStr,
    writeXDesc
} = coreRuntime;

function readU64(bytes, offset) {
    let value = 0;
    for (let i = 7; i >= 0; i--) {
        value = value * 256 + Number(bytes[offset + i] || 0);
    }
    return value;
}

// Title/program IDs are 64-bit values above Number.MAX_SAFE_INTEGER. Reading
// them as a Number rounds 0x0400000000000037 to 0x0400000000000040.
function readU64Big(bytes, offset) {
    let value = 0n;
    for (let i = 7; i >= 0; i--) {
        value = (value << 8n) | BigInt(Number(bytes[offset + i] || 0));
    }
    return value;
}

function readU32(bytes, offset) {
    return (Number(bytes[offset] || 0) |
        (Number(bytes[offset + 1] || 0) << 8) |
        (Number(bytes[offset + 2] || 0) << 16) |
        (Number(bytes[offset + 3] || 0) << 24)) >>> 0;
}

async function probeNotifier(input) {
    const layout = input.domainLayout || {};

    if (!layout.table) {
        throw new Error("notifier check requires the domain table");
    }

    try {
        const notifierRoot = input.domainSession.rootObj;
        const packet = allocPage(0x2000);
        const reply = sendDomainCmd(input.domainSession.handle,
                                    notifierRoot, 510, packet, null, 0);
        await stage("NOTIFIER: open ok=" + reply.ok +
            " transport=0x" + Number(reply.transport || 0).toString(16) +
            " result=0x" + Number(reply.result || 0).toString(16) +
            " objects=" + reply.objCount);

        if (!reply.ok || reply.transport !== 0 || reply.result !== 0 ||
            reply.objCount !== 1) {
            throw new Error("notifier open failed transport=0x" +
                Number(reply.transport || 0).toString(16) + " result=0x" +
                Number(reply.result || 0).toString(16) + " objects=" +
                reply.objCount);
        }

        const ids = readDomainObjects(packet, reply.objCount, 0);

        if (!ids.length || !ids[0]) {
            throw new Error("notifier open returned no domain object id");
        }

        const id = ids[0];

        if (id > 0x4000) {
            throw new Error("notifier domain object id out of range: " + id);
        }

        const entryAddress = Number(layout.table) + (id - 1) * 0x30;
        const entry = await input.readFsMemory(entryAddress, 0x30,
                                               "autoloader notifier domain entry");
        const domain = readU64(entry, 0x18);
        const object = readU64(entry, 0x20);
        const metadata = readU64(entry, 0x28);
        const header = await input.readFsMemory(object, 0x18,
                                                "autoloader notifier object");
        const vptr = readU64(header, 0);
        const backend = readU64(header, 8);
        const expectedVptr = Number(layout.rootVptr || 0) - 0x16c0;

        if (vptr !== expectedVptr) {
            throw new Error("notifier object type differs (vptr=0x" +
                vptr.toString(16) + " expected=0x" + expectedVptr.toString(16) + ")");
        }

        if (backend < 0x100000000 || backend >= 0x8000000000) {
            throw new Error("notifier backend pointer invalid: 0x" +
                backend.toString(16));
        }

        const back = await input.readFsMemory(backend, 0x48,
                                              "autoloader notifier backend");

        if (readU64(back, 0x10) !== backend + 0x10 ||
            readU64(back, 0x18) !== backend + 0x10) {
            throw new Error("notifier event-list identity differs");
        }

        const handle = readU32(back, 0x24);
        const write = readU32(back, 0x28);

        if (handle < 0x8000 || write <= 0x8000 || write === handle) {
            throw new Error("notifier event handles implausible handle=0x" +
                handle.toString(16) + " write=0x" + write.toString(16));
        }

        await stage("NOTIFIER: id=" + id +
            " entry=0x" + entryAddress.toString(16) +
            " domain=0x" + domain.toString(16) +
            " object=0x" + object.toString(16) +
            " metadata=0x" + metadata.toString(16) +
            " vptr=0x" + vptr.toString(16) +
            " backend=0x" + backend.toString(16) +
            " handle=0x" + handle.toString(16));
        return {id, entryAddress, domain, object, metadata, vptr, backend,
            handle, write};
    } catch (error) {
        await stage("NOTIFIER: failed: " +
            (error && error.message ? error.message : error));
        throw error;
    }
}




function simpleCmd(handle, command) {
    const packet = allocPage(0x2000);
    prepPacket(packet, 4, 8, [[16, 0x49434653], [24, command]]);
    sendIPC(handle, packet);
    return {packet, reply: cmifReply(packet)};
}

function ipcDeleteFile(fs, path) {
    const pathBuf = allocPage(0x1000);
    writeStr(pathBuf, path);
    const packet = allocPage(0x2000);
    prepPacket(packet, (4 | (1 << 16)) >>> 0, 8, []);
    writeXDesc(packet, 8, pathBuf, path.length + 1);
    write32(packet + 0x10n, 0x49434653n);
    write32(packet + 0x18n, 1n);
    sendIPC(fs, packet);
    return cmifReply(packet).result;
}

function ipcFileWrite(file, offset, part) {
    const data = allocPage(part.length + 0x1000);
    // One write64 per 8 bytes instead of one write8 per byte: the loader's
    // write8 is a per-call hop, and the kaiHEN files are hundreds of KB, so a
    // staged HEN costs ~29k calls this way instead of ~230k. The tail uses
    // write8 so any length is exact.
    let at = 0;
    for (; at + 8 <= part.length; at += 8) {
        let word = 0n;
        for (let j = 7; j >= 0; j--) {
            word = (word << 8n) | BigInt(part[at + j]);
        }
        write64(data + BigInt(at), word);
    }
    for (; at < part.length; at++) {
        write8(data + BigInt(at), BigInt(part[at]));
    }
    const packet = allocPage(0x2000);
    prepPacket(packet, (4 | (1 << 20)) >>> 0, 0x0E, []);
    write32(packet + 8n, BigInt(part.length));
    write32(packet + 12n, BigInt(Number(data & 0xFFFFFFFFn)));
    write32(packet + 16n, BigInt(((1 |
        (Number((data >> 36n) & 7n) << 2) |
        (Number((data >> 32n) & 15n) << 28)) >>> 0)));
    write32(packet + 0x20n, 0x49434653n);
    write32(packet + 0x28n, 1n);
    write32(packet + 0x30n, 1n);
    write64(packet + 0x38n, BigInt(offset));
    write64(packet + 0x40n, BigInt(part.length));
    sendIPC(file, packet);
    return cmifReply(packet).result;
}

function ipcFileRead(file, offset, size) {
    const data = allocPage(size + 0x1000);
    const packet = allocPage(0x2000);
    prepPacket(packet, (4 | (1 << 24)) >>> 0, 0x0E, []);
    write32(packet + 8n, BigInt(size));
    write32(packet + 12n, BigInt(Number(data & 0xFFFFFFFFn)));
    write32(packet + 16n, BigInt(((1 |
        (Number((data >> 36n) & 7n) << 2) |
        (Number((data >> 32n) & 15n) << 28)) >>> 0)));
    write32(packet + 0x20n, 0x49434653n);
    write32(packet + 0x28n, 0n);
    write32(packet + 0x30n, 0n);
    write64(packet + 0x38n, BigInt(offset));
    write64(packet + 0x40n, BigInt(size));
    sendIPC(file, packet);
    const reply = cmifReply(packet);

    if (reply.result) {
        throw new Error("IFile read @" + offset + " result=0x" +
        Number(reply.result).toString(16));
    }

    const count = Number(read64(packet + BigInt(reply.data)));

    if (!Number.isSafeInteger(count) || count < 0 || count > size) {
        throw new Error("IFile read count invalid");
    }

    const bytes = new Array(count);
    // One read64 per 8 bytes, decomposed with shifts: read8 is a per-call hop
    // and the kaiHEN files are hundreds of KB, so a staged HEN costs ~29k calls
    // instead of ~230k. The tail uses read8 so any length is exact.
    let at = 0;
    for (; at + 8 <= count; at += 8) {
        let word = read64(data + BigInt(at));
        for (let j = 0; j < 8; j++) {
            bytes[at + j] = Number(word & 0xFFn);
            word >>= 8n;
        }
    }
    for (; at < count; at++) {
        bytes[at] = Number(read8(data + BigInt(at)));
    }
    return bytes;
}

function fileSize(fs, path) {
    const file = ipcOpenFile(fs, path, 1);

    if (!file) {
        throw new Error("OpenFile " + path + " failed");
    }

    try {
        const cmd = simpleCmd(file, 4);

        if (cmd.reply.result) {
            throw new Error("GetSize " + path + " result=0x" +
                Number(cmd.reply.result).toString(16));
        }

        const size = Number(read64(cmd.packet + BigInt(cmd.reply.data)));

        if (!Number.isSafeInteger(size) || size < 0) {
            throw new Error("GetSize " + path + " invalid size");
        }

        return size;
    } finally {
        closeHandle(file);
    }
}

function readFileAll(fs, path) {
    const file = ipcOpenFile(fs, path, 1);

    if (!file) {
        throw new Error("OpenFile " + path + " failed");
    }

    try {
        const cmd = simpleCmd(file, 4);

        if (cmd.reply.result) {
            throw new Error("GetSize " + path + " result=0x" +
            Number(cmd.reply.result).toString(16));
        }

        const size = Number(read64(cmd.packet + BigInt(cmd.reply.data)));
        const bytes = [];
        for (let off = 0; off < size; off += 0x10000) {
            const part = ipcFileRead(file, off, Math.min(0x10000, size - off));
            for (const b of part) {
                bytes.push(b);
            }
        }
        return {size, bytes};
    } finally {
        closeHandle(file);
    }
}

const SD_NSO_MAGIC = [0x4e, 0x53, 0x4f, 0x30];

// Open a candidate once: return its size and up to `length` leading bytes.
function readSdHeadInfo(fs, path, length) {
    const file = ipcOpenFile(fs, path, 1);

    if (!file) {
        return null;
    }

    try {
        const cmd = simpleCmd(file, 4);

        if (cmd.reply.result) {
            return null;
        }

        const size = Number(read64(cmd.packet + BigInt(cmd.reply.data)));

        if (!Number.isSafeInteger(size) || size < 4) {
            return null;
        }

        return {size, bytes: readFileBytes(file, 0, Math.min(size, length))};
    } catch {
        return null;
    } finally {
        closeHandle(file);
    }
}

function matchesSdMagic(head, magic) {
    if (!Array.isArray(head) || head.length < magic.length) {
        return false;
    }

    for (let i = 0; i < magic.length; i++) {
        if (head[i] !== magic[i]) {
            return false;
        }
    }

    return true;
}

// Read the full image once (also serves as the header check) for small images.
function readSdFullCandidate(fs, candidates, magic, minBytes) {
    for (const path of candidates) {
        try {
            const full = readFileAll(fs, path);

            const headOk = magic
                ? matchesSdMagic(full.bytes, magic)
                : full.bytes.some(byte => byte !== 0);

            if (full.size >= minBytes && full.bytes.length === full.size &&
                headOk) {
                return {path, size: full.size, bytes: full.bytes};
            }
        } catch { /* try the next candidate path */ }
    }

    return null;
}

function readSdHeaderCandidate(fs, candidates, magic, minBytes) {
    for (const path of candidates) {
        const info = readSdHeadInfo(fs, path, 4);

        if (info && info.size >= minBytes &&
            matchesSdMagic(info.bytes, magic)) {
            return {path, size: info.size, bytes: info.bytes};
        }
    }

    return null;
}

function sameBytes(left, right) {
    if (!left || !right || left.length !== right.length) {
        return false;
    }

    for (let i = 0; i < left.length; i++) {
        if (left[i] !== right[i]) {
            return false;
        }
    }
    return true;
}

function pmShellPacket(handle, cmd, inputBytes) {
    const packet = allocPage(0x2000);
    const words = inputBytes.length ? 12 + Math.ceil(inputBytes.length / 4) : 8;
    prepPacket(packet, 4, words, [[16, 0x49434653], [24, cmd]]);
    for (let i = 0; i < inputBytes.length; i++) {
        write8(packet + 0x20n + BigInt(i), BigInt(inputBytes[i]));
    }
    const transport = Number(sendIPC(handle, packet)) >>> 0;
    const reply = cmifReply(packet);
    const data = [];
    for (let i = 0; i < 0x20; i++) {
        data.push(Number(read8(packet + BigInt(reply.data + i))));
    }
    return {transport, result: reply.result, moves: reply.moves,
        copies: reply.copies, data: bytesToHex(data)};
}

async function readRingInfo(limit = 8) {
    const sdk = sdkBase();
    const manager = Number(read64(sdk + 0xb22280n));
    const sentinel = manager + 0xf8;
    let node = Number(read64(BigInt(sentinel)));
    const nodes = [];
    for (let i = 0; node && node !== sentinel && i < limit; i++) {
        const state = Number(read8(BigInt(node + 0x40)));
        const size = Number(read64(BigInt(node + 0x58)));
        const argument = Number(read64(BigInt(node + 0x60)));
        const entry = Number(read64(BigInt(node + 0x68)));
        const handle = Number(read32(BigInt(node + 0x1b0))) >>> 0;
        const id = Number(read64(BigInt(node + 0x1b8))) >>> 0;
        nodes.push({node, state, size, argument, entry, handle, id});
        node = Number(read64(BigInt(node)));
    }
    return {manager, sentinel, nodes};
}

async function readSlotChunk(input, index) {
    const layout = input.domainLayout || {};
    const manager = Number(layout.manager || 0);
    const rootVptr = Number(layout.rootVptr || 0);

    if (!manager || !rootVptr) {
        throw new Error("missing domain layout");
    }

    const holderVptr = rootVptr - 0x7d78;
    const slots = manager + 0xd48 + index * 0x1000;
    const bytes = await input.readFsMemory(slots, 0x1000,
                                           "slot chunk " + index);
    const rows = [];
    for (let i = 0; i + 0x88 <= bytes.length; i += 0x88) {
        if (readU64(bytes, i) !== holderVptr) {
            continue;
        }

        rows.push({address: slots + i, domain: readU64(bytes, i + 0x70),
            parent: readU64(bytes, i + 0x28), wait: readU32(bytes, i + 0x30),
            tag: readU64(bytes, i + 0x38), state: readU32(bytes, i + 0x40),
            receiveResult: readU32(bytes, i + 0x44), receive: readU32(bytes, i + 0x48),
            request: readU64(bytes, i + 0x60), capacity: readU64(bytes, i + 0x68),
            metadata: readU64(bytes, i + 0x78)});
    }
    return {slots, rows};
}

function u32Array(value) {
    value = Number(value) >>> 0;
    return [value & 0xff, (value >>> 8) & 0xff,
        (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

function u64Array(value) {
    let v = BigInt(value);
    const bytes = [];
    for (let i = 0; i < 8; i++) {
        bytes.push(Number(v & 0xffn)); v >>= 8n;
    }
    return bytes;
}

// svcCancelSynchronization; the FS SDK keeps it 8 bytes after svcWaitSynchronization.
function cancelThread(handle) {
    return Number(call_rop(sdkBase() + 0x168c0cn, BigInt(handle))) >>> 0;
}

function cu8(address) {
    return Number(read8(BigInt(address))) & 0xff;
}

function cu32(address) {
    return Number(read32(BigInt(address))) >>> 0;
}

function cu64(address) {
    return Number(read64(BigInt(address)));
}

function cw32(address, value) {
    write32(BigInt(address), BigInt(value >>> 0));
}

function cw64(address, value) {
    write64(BigInt(address), BigInt(value));
}

function readCoreBytes(address, length) {
    return read_bytes(BigInt(address), length);
}



function nativeScheduling() {
    if (!globalThis.__NATIVE_SCHED) {
        const scheduling = borrowThreadScheduling();

        if (!scheduling) {
            throw new Error("no native thread scheduling");
        }

        globalThis.__NATIVE_SCHED = scheduling;
    }

    return globalThis.__NATIVE_SCHED;
}

function runNativeCall(fn, args) {
    const scheduling = nativeScheduling();
    const frame = buildRawFrame([{fn, args}]);
    const worker = launchRawWorker(frame.frame, scheduling);

    if (worker.rc !== 0) {
        throw new Error("native worker failed 0x" +
        worker.rc.toString(16));
    }

    let exited = 0xea01;
    for (let i = 0; i < 200; i++) {
        exited = waitRawThread(worker.handle, 50000000n);

        if (exited === 0) {
            break;
        }
    }
    closeRawThread(worker.handle);

    if (exited !== 0) {
        throw new Error("native worker did not exit 0x" +
        Number(exited).toString(16));
    }
}

function nativeCopy(address, length) {
    const dst = Number(allocPage(length + 0x1000));
    runNativeCall(GADGET_MEMCPY, [BigInt(dst), BigInt(address),
        BigInt(length), 0n]);
    return readCoreBytes(dst, length);
}



const EVENT_SCAN_BASE = 0x168b00;
const EVENT_SCAN_BYTES = 0x120;
const EVENT_SIGNAL_PATTERN = "210200d4c0035fd6";
const EVENT_CLEAR_PATTERN = "410200d4c0035fd6";
let eventStubOffsets = null;
let eventWaitBuf = 0;

function locateEventStubs() {
    if (eventStubOffsets) {
        return eventStubOffsets;
    }

    const base = Number(sdkBase()) + EVENT_SCAN_BASE;
    const hex = bytesToHex(readCoreBytes(base, EVENT_SCAN_BYTES));
    const signalAt = hex.indexOf(EVENT_SIGNAL_PATTERN);
    const clearAt = hex.indexOf(EVENT_CLEAR_PATTERN);

    if (signalAt < 0 || signalAt !== hex.lastIndexOf(EVENT_SIGNAL_PATTERN) ||
        clearAt < 0 || clearAt !== hex.lastIndexOf(EVENT_CLEAR_PATTERN) ||
        signalAt % 8 !== 0 || clearAt % 8 !== 0) {
        throw new Error("native event wrappers are not unique");
    }

    eventStubOffsets = {
        signal: EVENT_SCAN_BASE + signalAt / 2,
        clear: EVENT_SCAN_BASE + clearAt / 2
    };
    return eventStubOffsets;
}

function signalEvent(handle) {
    const stubs = locateEventStubs();
    return Number(call_rop(sdkBase() + BigInt(stubs.signal), BigInt(handle))) >>> 0;
}

function clearEvent(handle) {
    const stubs = locateEventStubs();
    return Number(call_rop(sdkBase() + BigInt(stubs.clear), BigInt(handle))) >>> 0;
}

function waitEventZero(handle) {
    if (!eventWaitBuf) {
        eventWaitBuf = allocPage(32);
    }

    return Number(waitRawThread(handle, 1n, eventWaitBuf)) >>> 0;
}

async function qualifyEventStubs(event) {
    const original = locateEventStubs();

    function qualifies() {
        return clearEvent(event.read) === 0 &&
            waitEventZero(event.read) === 0xea01 &&
            signalEvent(event.write) === 0 &&
            waitEventZero(event.read) === 0 &&
            clearEvent(event.read) === 0 &&
            waitEventZero(event.read) === 0xea01;
    }

    if (!qualifies()) {
        eventStubOffsets = {signal: original.clear, clear: original.signal};

        if (!qualifies()) {
            eventStubOffsets = original;
            throw new Error("neither event stub assignment qualifies as signal/clear");
        }
    }

    await stage("EVENT: qualified signal=0x" + eventStubOffsets.signal.toString(16) +
        " clear=0x" + eventStubOffsets.clear.toString(16));
    return eventStubOffsets;
}

async function readGateInfo(input) {
    const layout = input.domainLayout || {};
    const manager = Number(layout.manager || 0);
    const table = Number(layout.table || 0);
    const rootVptr = Number(layout.rootVptr || 0);

    if (!manager || !table || !rootVptr) {
        throw new Error("missing domain layout");
    }

    const holderVptr = rootVptr - 0x7d78;
    const target = await findLoaderRoot(input);
    const targetDomain = readU64(target.entryBytes, 0x18);
    const slots = manager + 0xd48;
    const bytes = await input.readFsMemory(slots, 0x1000, "gate chunk 0");
    let row = null;
    for (let i = 0; i + 0x88 <= bytes.length; i += 0x88) {
        if (readU64(bytes, i) !== holderVptr) {
            continue;
        }

        if (readU64(bytes, i + 0x70) !== targetDomain) {
            continue;
        }

        row = {address: slots + i, vptr: readU64(bytes, i),
            domain: targetDomain,
            parent: readU64(bytes, i + 0x28), wait: readU32(bytes, i + 0x30),
            tag: readU64(bytes, i + 0x38), state: readU32(bytes, i + 0x40),
            receiveResult: readU32(bytes, i + 0x44), receive: readU32(bytes, i + 0x48),
            request: readU64(bytes, i + 0x60), capacity: readU64(bytes, i + 0x68),
            metadata: readU64(bytes, i + 0x78)};
        break;
    }

    if (!row) {
        throw new Error("loader row not found in chunk 0");
    }

    const waiters = [];
    for (let i = 0; i < 7; i++) {
        waiters.push(manager + 0x410 + i * 0x110);
    }
    const ring = await readRingInfo(64);
    const groups = new Map();
    for (const node of ring.nodes) {
        if (node.state !== 3) {
            continue;
        }

        const key = node.entry + ":" + node.size;

        if (!groups.has(key)) {
            groups.set(key, []);
        }

        groups.get(key).push(node);
    }
    let pool = null;
    for (const group of groups.values()) {
        if (group.length >= 2 && group.every(n => n.size === 0xc8000) &&
            group.some(n => n.argument === 0)) {
            pool = group;
        }
    }

    if (!pool) {
        for (const group of groups.values()) {
            if (group.length >= 2 && group.every(n => n.size === 0xc8000)) {
                pool = group;
            }
        }
    }

    if (!pool) {
        throw new Error("ipc worker pool not found");
    }

    pool.sort((a, b) => a.argument - b.argument);
    // kaiHEN's LoaderGate cancels the seven FS API worker threads to rebuild
    // the kernel wait array. Those threads belong to the FS process, so they
    // must be read from FS memory (layout.captureStart + 0x500000 + 0x830),
    // not from this process's own thread ring. Their kernel handles are FS
    // handles and have to be exported before the bootstrap can cancel them.
    const captureStart = Number(layout.captureStart || 0);
    const captureEnd = Number(layout.captureEnd || 0);
    const sdkFs = captureStart + 0x500000;
    let fsWorkers = null;

    if (sdkFs > 0x500000) {
        // The verified SDK page fixes the 10 MiB SDK heap bounds. Every ring
        // node read stays inside the capture window, the SDK page, or this heap.
        const fsHeapStart = sdkFs - 0x9ee000;
        const fsHeapEnd = sdkFs + 0x12000;
        const pageStart = Math.floor((sdkFs + 0x830) / 0x1000) * 0x1000;
        const pageEnd = pageStart + 0x1000;

        if (fsHeapStart < 0x100000000 || fsHeapEnd > 0x8000000000 ||
            captureStart < fsHeapStart || captureEnd > fsHeapEnd ||
            pageStart < fsHeapStart || pageEnd > fsHeapEnd) {
            throw new Error("FS SDK heap geometry does not contain the verified SDK page and capture window");
        }

        const isMappedRingNode = address => {
            if (!Number.isSafeInteger(address) || address % 8 !== 0) {
                return false;
            }

            const end = address + 0x1c0;
            return (address >= captureStart && end <= captureEnd) ||
                (address >= pageStart && end <= pageEnd) ||
                (address >= fsHeapStart && end <= fsHeapEnd);
        };
        const ringHeader = await input.readFsMemory(sdkFs + 0x830, 0x20,
                                                    "fs sdk ring header");
        const ringChild = readU64(ringHeader, 0);
        const ringSelf = readU64(ringHeader, 8);
        const ringCores = readU32(ringHeader, 0x18);

        if (ringSelf !== sdkFs + 0x668 ||
            ringChild < 0x100000000 || ringChild >= 0x8000000000 ||
            ringCores <= 0 || ringCores > 128) {
            throw new Error("FS SDK page does not contain the expected thread-ring header");
        }

        const sentinel = sdkFs + 0x830;

        if (!isMappedRingNode(sentinel)) {
            throw new Error("FS thread-ring sentinel is outside the verified read regions");
        }

        const head = await input.readFsMemory(sentinel, 8, "fs thread ring head");
        let at = readU64(head, 0);
        const nodes = [];
        const seen = new Set();
        let visited = 0;

        while (at !== sentinel) {
            if (visited >= 128 || !isMappedRingNode(at) || seen.has(at)) {
                throw new Error("FS thread ring did not terminate inside the verified regions");
            }

            seen.add(at);
            visited++;
            const b = await input.readFsMemory(at, 0x1c0, "fs thread node " + visited);
            const next = readU64(b, 0);

            nodes.push({address: at, state: b[0x40], size: readU64(b, 0x58),
                argument: readU64(b, 0x60), entry: readU64(b, 0x68),
                handle: readU32(b, 0x1b0), id: readU64Big(b, 0x1b8)});

            if (next === 0) {
                throw new Error("FS thread ring has a node with no successor");
            }

            if (next !== sentinel && !isMappedRingNode(next)) {
                throw new Error("FS thread-ring successor is outside the verified read regions");
            }

            at = next;
        }
        const byEntry = new Map();
        for (const node of nodes) {
            if (node.state !== 3 || node.size !== 0xc000 || node.argument !== 0) {
                continue;
            }

            const key = String(node.entry);

            if (!byEntry.has(key)) {
                byEntry.set(key, []);
            }

            byEntry.get(key).push(node);
        }
        const foundGroups = [];
        for (const group of byEntry.values()) {
            if (group.length === 7) {
                foundGroups.push(group);
            }
        }

        if (foundGroups.length > 1) {
            throw new Error("FS API worker group is not unique (" + foundGroups.length + " groups)");
        }

        if (foundGroups.length === 1) {
            fsWorkers = foundGroups[0];
        }
    }

    return {row, manager, table, rootVptr, targetDomain, waiters, pool,
        fsWorkers, ringSizes: ring.nodes.map(n => n.state + ":" +
            n.size.toString(16) + ":" + n.argument + ":" + n.entry.toString(16)),
        targetEntry: target.entry, targetObject: readU64(target.entryBytes, 0x20),
        targetId: Math.floor((target.entry - table) / 0x30) + 1};
}

async function findGateOwner(input, gate) {
    const ring = await readRingInfo(64);
    const targets = new Set([gate.row.parent, gate.row.address,
        gate.manager, gate.manager + 0x410]);
    for (let i = 0; i < 7; i++) {
        targets.add(gate.waiters[i]);
    }
    const hits = [];
    for (const node of ring.nodes) {
        if (node.state !== 3 && node.state !== 4) {
            continue;
        }

        for (let off = 0x40; off < 0x1c0; off += 8) {
            const value = cu64(node.node + off);

            if (value && targets.has(value)) {
                hits.push({node, offset: off, value});
            }
        }
    }
    return hits;
}

async function gatePark(input) {
    const gate = await readGateInfo(input);
    const row = gate.row;
    const settled = await waitForGateSettled(input, gate, "gate park settle");

    if (!isSettledSession(settled, gate.waiters)) {
        throw new Error("row is not idle on a known waiter (state=" +
            settled.state + ")");
    }

    row.state = settled.state;
    row.parent = settled.parent;
    row.wait = settled.wait;
    row.receive = settled.receive;
    row.receiveResult = settled.receiveResult;

    if (row.wait !== row.receive || row.tag !== 1 || row.capacity !== 0x100) {
        throw new Error("row shape differs");
    }

    const owners = await findGateOwner(input, gate);
    const owner = owners.length ? owners[0].node : gate.pool[0];
    await stage("PARK: row=0x" + row.address.toString(16) +
        " parent=0x" + row.parent.toString(16) +
        " owners=" + owners.map(o => "0x" + o.node.handle.toString(16) +
            "@0x" + o.offset.toString(16)).join(","));
    const originalWait = row.wait;
    await stage("PARK: writing park=0x" + owner.handle.toString(16));
    await input.writeFsMemoryUnverified(row.address + 0x30,
                                        u32Array(owner.handle), "gate park");
    await stage("PARK: written; cancelling owner");
    cancelThread(owner.handle);
    await stage("PARK: cancelled; polling");
    let armed = false;
    for (let i = 0; i < 100; i++) {
        const b = await input.readFsMemory(row.address, 0x88, "gate park poll");

        if (readU32(b, 0x40) === 1 &&
            gate.waiters.includes(readU64(b, 0x28))) {
            armed = true; break;
        }

        await waitMs(10);
    }

    if (!armed) {
        try {
            await input.writeFsMemoryUnverified(row.address + 0x30,
                                                u32Array(originalWait), "gate park rollback");
            cancelThread(owner.handle);
            await waitMs(10);
        } catch{ /* best effort */ }
        throw new Error("gate did not re-arm");
    }

    globalThis.__GATE = {gate, originalWait, ownerHandle: owner.handle};
    return gate;
}

async function gateUnpark(input) {
    const state = globalThis.__GATE;

    if (!state) {
        return {parked: false};
    }

    const {gate, originalWait} = state;
    await input.writeFsMemoryUnverified(gate.row.address + 0x30,
                                        u32Array(originalWait), "gate unpark");

    if (state.ownerHandle) {
        cancelThread(state.ownerHandle);
    }

    delete globalThis.__GATE;
    return {parked: false, wait: originalWait};
}

async function gateStep(input, maxIterations = 80) {
    const state = globalThis.__GATE;

    if (!state) {
        throw new Error("gate is not parked");
    }

    const gate = state.gate, row = gate.row;
    const original = cu32(row.request);
    state.originalHeader = original;
    cw32(row.request, 0xffffffff);
    for (let i = 0; i < maxIterations; i++) {
        const b = await input.readFsMemory(row.address, 0x88, "gate row");
        const st = readU32(b, 0x40), parent = readU64(b, 0x28);
        const header = cu32(row.request);

        if (header !== 0xffffffff && st === 1 &&
            gate.waiters.includes(parent)) {
            return {hex: bytesToHex(readCoreBytes(row.request, 0x100)),
                state: st, parent};
        }

        const selected = cu64(parent + 0x10);

        if (!selected) {
            cw64(parent + 0x10, row.address);
            cancelThread(gate.pool[0].handle);
        }

        await waitMs(10);
    }
    throw new Error("gate step timeout");
}

function parseDomainRequest(hex) {
    const bytes = [];
    for (let i = 0; i + 1 < hex.length; i += 2) {
        bytes.push(parseInt(hex.substring(i, i + 2), 16));
    }
    const first = readU32(bytes, 0);
    const second = readU32(bytes, 4);
    let at = 8;

    if (second >>> 31) {
        const special = readU32(bytes, at);
        at += 4 + (special & 1 ? 8 : 0);
        at += 4 * (((special >>> 1) & 15) + ((special >>> 5) & 15));
    }

    at += ((first >>> 16) & 15) * 8;
    at += (((first >>> 20) & 15) + ((first >>> 24) & 15) +
        ((first >>> 28) & 15)) * 12;
    at = (at + 15) & ~15;

    if (at + 16 > bytes.length) {
        return {kind: "short"};
    }

    const type = first & 0xffff;

    if (type === 5 || type === 7) {
        return {kind: "control", command: readU32(bytes, at + 8)};
    }

    if (type !== 4 && type !== 6) {
        return {kind: "type" + type};
    }

    const object = readU32(bytes, at + 4);

    if (bytes[at] === 2) {
        return {kind: "close", object, command: -1};
    }

    if (bytes[at] !== 1 ||
        bytesToHex(bytes.slice(at + 16, at + 20)) !== "53464349") {
        return {kind: "malformed", object, command: -1};
    }

    const length = readU32(bytes, at + 2) & 0xffff;
    const end = Math.min(bytes.length, at + 16 + length);
    const input = bytes.slice(at + 32, end);
    return {kind: "request", object,
        command: readU32(bytes, at + 24), input,
        inputHex: bytesToHex(input)};
}

async function readGateRow(input, row, label) {
    const b = await input.readFsMemory(row.address, 0x88, label);
    return {parent: readU64(b, 0x28), wait: readU32(b, 0x30),
        tag: readU64(b, 0x38),
        state: readU32(b, 0x40), receiveResult: readU32(b, 0x44),
        receive: readU32(b, 0x48)};
}

async function waitForGateSettled(input, gate, label, timeoutMs) {
    return await waitForSettledSession(() => readGateRow(input, gate.row, label), gate.waiters, timeoutMs);
}

// After the CodeFS swap the Loader reads the launched process through the
// swapped CodeFS in a burst. Restoring the gate with a request still queued
// leaves the shared Loader session permanently Busy, so drain to quiet first.
const DRAIN_QUIET_MS = 200;
const DRAIN_POLL_MS = 5;
const DRAIN_TOTAL_MS = 10000;
const DRAIN_MAX_STEPS = 200;

// Drain queued Loader requests through the same one-request-at-a-time gate
// used for the launch. Returns the count and any bounded drain error so the
// caller can still restore the gate and report both.
async function drainLoaderRequests(gate) {
    if (!gate || !gate.parked) {
        return {drained: 0, error: null};
    }

    let drained = 0;
    let quietSince = null;
    const deadline = Date.now() + DRAIN_TOTAL_MS;

    while (Date.now() < deadline && drained < DRAIN_MAX_STEPS) {
        let queued = false;
        try {
            queued = await gate.pending();
        } catch (error) {
            return {drained,
                error: error && error.message ? error.message : String(error)};
        }

        if (queued) {
            quietSince = null;
            try {
                await gate.step();
            } catch (error) {
                return {drained,
                    error: error && error.message ? error.message : String(error)};
            }
            drained++;
            continue;
        }

        if (quietSince === null) {
            quietSince = Date.now();
        }

        if (Date.now() - quietSince >= DRAIN_QUIET_MS) {
            break;
        }

        await waitMs(DRAIN_POLL_MS);
    }

    if (drained > 0) {
        await stage("HANDOFF: drained " + drained +
            " queued request(s); quiet=" + DRAIN_QUIET_MS + "ms");
    }

    if (drained >= DRAIN_MAX_STEPS || Date.now() >= deadline) {
        await stage("HANDOFF: drain hit cap after " + drained +
            " queued request(s)");
    }

    return {drained, error: null};
}

// Scan the domain table for the rows of one domain.
//
// The table's capacity is 0x4000 entries, so the full sweep is 0x4000 * 0x30
// (768 KB) of FS reads. The launch loops call this once per wake step and only
// ever need one row, so pass `match` to stop at the first hit: the common case
// then reads a page or two instead of the whole table. Without a predicate the
// behaviour is unchanged.
async function domainEntries(input, domain, match) {
    const rows = await domainListEntries(input, domain);

    if (typeof match === "function") {
        return rows.filter(match);
    }

    return rows;
}

// Walk a domain's live entry list through the sentinel at domain+0x20.
// Every entry is 0x30 bytes; validation rejects a corrupt or cyclic list.
async function domainListEntries(input, domain) {
    const table = Number(input.domainLayout.table);

    if (!table) {
        throw new Error("missing domain table");
    }

    const sentinel = domain + 0x20;
    const head = await input.readFsMemory(sentinel, 8, "domain list head");
    let at = readU64(head, 0);
    const rows = [];
    const seen = new Set();

    while (at && at !== sentinel) {
        if (rows.length >= 128 || at < table ||
            at >= table + 0x4000 * 0x30 ||
            (at - table) % 0x30 !== 0 || seen.has(at)) {
            throw new Error("domain list left the verified entry table");
        }

        seen.add(at);
        const bytes = await input.readFsMemory(at, 0x30, "domain entry");

        if (readU64(bytes, 0x18) !== domain) {
            throw new Error("domain entry owner changed");
        }

        const object = readU64(bytes, 0x20);

        if (object) {
            rows.push({entry: at, object, metadata: readU64(bytes, 0x28)});
        }

        at = readU64(bytes, 0);
    }

    return rows;
}

// Launch-path read of a domain's entries: fast linked-list walk, with the
// full table scan kept as a fallback if the list invariants do not hold.
async function launchDomainEntries(input, domain, match) {
    let rows;

    try {
        rows = await domainListEntries(input, domain);
    } catch (error) {
        // Never fall back to sweeping the domain table by raw entry count:
        // the table capacity is not its mapped allocation, so reading deeper
        // can fault the FS server. The linked list is the bounded source.
        throw new Error("domain list read failed: " +
            (error && error.message ? error.message : error));
    }

    if (typeof match === "function") {
        const hit = rows.find(match);
        return hit ? [hit] : [];
    }

    return rows;
}

function domainEntriesCore(domain) {
    const sentinel = domain + 0x20;
    let at = cu64(sentinel);
    const rows = [];
    for (let i = 0; at && at !== sentinel && i < 128; i++) {
        if (cu64(at + 0x18) !== domain) {
            throw new Error("domain list owner changed");
        }

        rows.push({entry: at, object: cu64(at + 0x20), metadata: cu64(at + 0x28)});
        at = cu64(at);
    }
    return rows;
}

function domainEntriesNative(domain) {
    const sentinel = domain + 0x20;
    const head = nativeCopy(sentinel, 8);
    let at = readU64(head, 0);
    const rows = [];
    for (let i = 0; at && at !== sentinel && i < 128; i++) {
        const b = nativeCopy(at, 0x30);

        if (readU64(b, 0x18) !== domain) {
            throw new Error("domain list owner changed");
        }

        rows.push({entry: at, object: readU64(b, 0x20), metadata: readU64(b, 0x28)});
        at = readU64(b, 0);
    }
    return rows;
}

function convertToDomain(handle) {
    const packet = allocPage(0x2000);
    prepPacket(packet, 5, 8, []);
    write32(packet + 0x10n, 0x49434653n);
    write32(packet + 0x18n, 0n);
    const transport = Number(sendIPC(handle, packet)) >>> 0;

    if (transport) {
        throw new Error("ConvertToDomain transport=0x" +
        transport.toString(16));
    }

    const reply = cmifReply(packet);

    if (reply.result) {
        throw new Error("ConvertToDomain result=0x" +
        Number(reply.result).toString(16));
    }

    return Number(read32(packet + BigInt(reply.data)));
}

function roReturnCode(value) {
    const code = [0xd503245f,
        (0x52800000 | ((value & 0xffff) << 5)) >>> 0,
        (0x72a00000 | ((value >>> 16) << 5)) >>> 0,
        0xd65f03c0];
    const bytes = [];
    for (const word of code) {
        bytes.push(word & 0xff, (word >>> 8) & 0xff,
                   (word >>> 16) & 0xff, (word >>> 24) & 0xff);
    }
    const words = [];
    for (let i = 0; i < 16; i += 8) {
        let value64 = 0n;
        for (let j = 7; j >= 0; j--) {
            value64 = (value64 << 8n) | BigInt(bytes[i + j]);
        }
        words.push(value64);
    }
    return words;
}

async function memoryInfo(address) {
    try {
        const info = allocPage(0x40);
        const page = allocPage(0x10);
        for (let i = 0n; i < 0x40n; i += 8n) {
            write64(info + i, 0n);
        }
        const rc = Number(call_rop(sdkBase() + 0x168b0cn,
                                   info, page, BigInt(address))) >>> 0;
        return {rc, address: read64(info, 0),
            size: read64(info, 8), type: Number(read32(info + 0x10n)),
            attributes: Number(read32(info + 0x14n)),
            permission: Number(read32(info + 0x18n)),
            ipc: Number(read32(info + 0x1cn)),
            device: Number(read32(info + 0x20n))};
    } catch (error) {
        return {rc: 0xffffffff, error: error.message};
    }
}

async function sendIpcSync(handle, packet, timeoutMs = 5000) {
    const scheduling = nativeScheduling();

    if (!scheduling) {
        throw new Error("no thread scheduling");
    }

    const frame = buildRawFrame([{fn: BigInt(sdkBase()) + 0x168c54n,
        args: [packet, 0x1000n, BigInt(handle)]}]);
    const worker = launchRawWorker(frame.frame, scheduling);

    if (worker.rc !== 0) {
        throw new Error("IPC worker create failed 0x" +
        worker.rc.toString(16));
    }

    const deadline = Date.now() + timeoutMs;
    let exit = 0xea01;
    while (Date.now() < deadline) {
        const remainingMs = Math.max(1, deadline - Date.now());
        const sliceNs = BigInt(Math.min(50, remainingMs)) * 1000000n;
        exit = Number(waitRawThread(worker.handle, sliceNs)) >>> 0;

        if (exit === 0) {
            break;
        }
    }
    const transport = Number(read64(frame.frame + 0x800n)) >>> 0;
    closeRawThread(worker.handle);

    if (exit !== 0) {
        throw new Error("IPC timeout handle=0x" + Number(handle).toString(16) +
            " transport=0x" + transport.toString(16));
    }

    return transport;
}

async function runRoCommandSync(input, cmd, values, timeoutMs = 5000) {
    const worker = startRoCommand(input, cmd, values);
    const deadline = Date.now() + timeoutMs;
    let exit = 0xea01;
    while (Date.now() < deadline) {
        const remainingMs = Math.max(1, deadline - Date.now());
        const sliceNs = BigInt(Math.min(50, remainingMs)) * 1000000n;
        exit = Number(waitRawThread(worker, sliceNs)) >>> 0;

        if (exit === 0) {
            break;
        }
    }
    const state = globalThis.__RO_WORKER;

    if (exit !== 0 || !state) {
        if (state) {
            closeRawThread(state.worker.handle);
            delete globalThis.__RO_WORKER;
        }

        throw new Error("RO command 0x" + cmd.toString(16) +
            " timed out exit=0x" + exit.toString(16));
    }

    const result = Number(read32(state.packet + 0x28n)) >>> 0;
    const out = [];
    for (let i = 0; i < 13; i++) {
        out.push(read64(state.packet + 0x30n + BigInt(i * 8)));
    }
    closeRawThread(state.worker.handle);
    delete globalThis.__RO_WORKER;
    return {result, values: out};
}

function startRoCommand(input, cmd, values) {
    const service = globalThis.__AUTOLOADER_RO_SERVICE;
    const proc = globalThis.__AUTOLOADER_FS_PROC;

    if (!service) {
        throw new Error("no ro service; run smget ro:dmnt");
    }

    if (!proc) {
        throw new Error("no fs process handle; run exportfs");
    }

    if (globalThis.__RO_WORKER) {
        throw new Error("ro worker already active");
    }

    const raw = 8 + values.length * 2;
    const packet = allocPage(0x2000);
    prepPacket(packet, 4, 0x80000000 | raw, []);
    write32(packet + 8n, 3n);
    write64(packet + 12n, 0n);
    write32(packet + 20n, BigInt(proc));
    write32(packet + 0x20n, 0x49434653n);
    write32(packet + 0x28n, BigInt(cmd));
    for (let i = 0; i < 8; i++) {
        write64(packet + 0x30n + BigInt(i * 8), 0n);
    }
    for (let i = 0; i < values.length; i++) {
        write64(packet + 0x30n + BigInt(i * 8), BigInt(values[i]));
    }
    const scheduling = borrowThreadScheduling();

    if (!scheduling) {
        throw new Error("no thread scheduling");
    }

    const frame = buildRawFrame([{fn: BigInt(sdkBase()) + 0x168c54n,
        args: [packet, 0x1000n, BigInt(service)]}]);
    const worker = launchRawWorker(frame.frame, scheduling);

    if (worker.rc !== 0) {
        throw new Error("worker create failed 0x" +
        worker.rc.toString(16));
    }

    globalThis.__RO_WORKER = {packet, worker, cmd, frame, values};
    return worker.handle;
}

async function captureDonor(input, donorHandle = null, kind = "exefs") {
    if (globalThis.__AUTOLOADER_DONOR) {
        return globalThis.__AUTOLOADER_DONOR;
    }

    // Convert our own plain filesystem clone to a domain and keep that domain
    // handle open so the donor entry stays alive; Loader reads /main and
    // /main.npdm from this domain's root. Never fall back to bare SD root.
    const donorSession = donorHandle || openRoDonorPackage(input);

    if (!donorSession) {
        throw new Error("could not open filesystem for donor capture");
    }

    let donor;

    try {
        const root = convertToDomain(donorSession);

        if (!root || root > 0x4000) {
            throw new Error("donor domain id out of range: 0x" +
                root.toString(16));
        }

        const entry = Number(input.domainLayout.table) + (root - 1) * 0x30;
        const bytes = await input.readFsMemory(entry, 0x30, "donor capture");
        const object = readU64(bytes, 0x20);
        const vptr = readU64(await input.readFsMemory(object, 8, "donor vptr"), 0);
        donor = {root, entry, domain: readU64(bytes, 0x18),
            object, metadata: readU64(bytes, 0x28), vptr,
            entryTail: bytes.slice(0x18), handle: donorSession, kind};
    } catch (error) {
        closeHandle(donorSession);
        throw error;
    }

    if (globalThis.__AUTOLOADER_SD === donorSession) {
        globalThis.__AUTOLOADER_SD = 0;
    }

    globalThis.__AUTOLOADER_DONOR = donor;
    await stage("DONOR: captured root=" + donor.root + " entry=0x" +
        donor.entry.toString(16) + " object=0x" + donor.object.toString(16) +
        " metadata=0x" + donor.metadata.toString(16));
    return donor;
}

async function commitSaveWriteThrough(input) {
    // Even with the donor package cached on SD, the chain's memory writes
    // leave write-through entries in the save cache. One bare save commit
    // flushes them before HEN starts and is the precondition for a safe
    // retirement if a later stage fails.
    const saveMount = openMount("save");

    if (!saveMount || !saveMount.handle) {
        throw new Error("could not clone the mounted save for the pre-retire commit");
    }

    try {
        const committed = Number(ipcCommit(saveMount.handle)) >>> 0;

        if (committed !== 0) {
            throw new Error("pre-retire save commit failed: 0x" +
                committed.toString(16));
        }
    } finally {
        closeHandle(saveMount.handle);
    }

    input.saveCommitted = true;
    await stage("DONOR: save write-through committed");
}



function findSvcStub(imm) {
    // The SDK stub table is ordered by SVC number.  Signal/clear sit near
    // 0x168bac/0x168bb4, so wait-synchronization (0x18) is a little earlier.
    const start = 0x168000;
    const base = Number(sdkBase()) + start;
    const bytes = readCoreBytes(base, 0x2000);
    const word = (0xd4000001 + (imm << 5)) >>> 0;
    const pattern = [word & 0xff, (word >>> 8) & 0xff,
        (word >>> 16) & 0xff, (word >>> 24) & 0xff,
        0xc0, 0x03, 0x5f, 0xd6];
    for (let i = 0; i + 8 <= bytes.length; i++) {
        let match = true;
        for (let j = 0; j < 8; j++) {
            if (bytes[i + j] !== pattern[j]) {
                match = false; break;
            }
        }

        if (match) {
            return start + i;
        }
    }
    throw new Error("svc stub not found: 0x" + imm.toString(16));
}

function _createEventPair() {
    const stub = findSvcStub(0x45);
    const out = allocPage(0x20);
    write64(out, 0n);
    write64(out + 8n, 0n);
    const rc = Number(call_rop(sdkBase() + BigInt(stub), out, out + 8n)) >>> 0;

    if (rc) {
        throw new Error("CreateEvent result=0x" + rc.toString(16));
    }

    return {stub, write: Number(read32(out)) >>> 0,
        read: Number(read32(out + 8n)) >>> 0};
}

async function gateParkEvent(input, event, gateOverride = null) {
    const gate = gateOverride || await readGateInfo(input);
    const row = gate.row;
    const before = await waitForGateSettled(input, gate, "event park settle");

    if (!isSettledSession(before, gate.waiters)) {
        throw new Error("row is not idle on a known waiter (state=" +
            before.state + " parent=0x" + before.parent.toString(16) + ")");
    }

    row.state = before.state;
    row.parent = before.parent;
    row.wait = before.wait;
    row.receive = before.receive;
    row.receiveResult = before.receiveResult;

    if (row.wait !== row.receive || row.tag !== 1 || row.capacity !== 0x100) {
        throw new Error("row shape differs");
    }

    if (!event || !event.handle || !event.write) {
        throw new Error("event handles unavailable");
    }

    const originalWait = row.wait;
    await stage("EVENT: row=0x" + row.address.toString(16) +
        " park=0x" + event.handle.toString(16) +
        " write=0x" + event.write.toString(16));
    const parkBefore = await input.readFsMemory(row.address, 0x88,
                                                "event park snapshot");

    if (readU32(parkBefore, 0x30) !== row.wait) {
        throw new Error("park wait word changed before parking");
    }

    await input.compareWriteFsMemory(row.address + 0x30,
                                     u32Array(row.wait), u32Array(event.handle), "event park");
    cancelThread(gate.pool[0].handle);
    const parkDeadline = Date.now() + 2000;
    let armed = false;
    while (Date.now() < parkDeadline) {
        const current = await waitForGateSettled(input, gate, "event park poll", 2000);

        if (isSettledSession(current, gate.waiters) &&
            current.wait === event.handle) {
            armed = true;
            break;
        }

        await waitMs(10);
    }

    if (!armed) {
        try {
            await input.compareWriteFsMemory(row.address + 0x30,
                                             u32Array(event.handle), u32Array(originalWait),
                                             "event park rollback");
            cancelThread(gate.pool[0].handle);
        } catch{ /* best effort */ }
        throw new Error("event park did not re-arm");
    }

    globalThis.__GATE = {gate, originalWait, eventPark: true};
    return gate;
}




// Export the seven fsp-srv API worker threads and verify their identities.
// Cancelling all seven is what rebuilds the kernel wait array at the gate
// boundary; cancelling only one leaves the FS server waiting on a stale
// snapshot and can wedge every later synchronous FS storage request.
async function exportGateWorkers(input, notifier, gate) {
    if (!gate || !Array.isArray(gate.fsWorkers) || gate.fsWorkers.length !== 7) {
        throw new Error("FS API worker group is missing for the gate");
    }

    const workers = [];
    for (const node of gate.fsWorkers) {
        const current = await input.readFsMemory(node.address, 0x1c0,
                                                 "gate api worker " + node.id);
        const valid = current[0x40] === 3 &&
            readU64(current, 0x58) === 0xc000 &&
            readU64(current, 0x60) === 0 &&
            readU64(current, 0x68) === node.entry &&
            readU32(current, 0x1b0) === node.handle &&
            readU64Big(current, 0x1b8) === node.id;

        if (!valid) {
            throw new Error("FS API worker changed before gate export: " + node.id);
        }

        const copy = await exportSmHandle(input, notifier, node.handle);

        if (!copy || !copy.handle) {
            throw new Error("could not export FS API worker " + node.id);
        }

        const out = allocPage(0x20);
        write64(out, 0n);
        const rc = Number(call_rop(sdkBase() + 0x168c74n, out,
                                   BigInt(copy.handle))) >>> 0;
        const threadId = read64(out);

        if (rc !== 0 || threadId !== node.id) {
            try {
                closeHandle(copy.handle);
            } catch { /* best effort */ }
            throw new Error("FS API worker identity differs: rc=0x" +
                rc.toString(16) + " got=0x" + threadId.toString(16) +
                " expected=0x" + node.id.toString(16));
        }

        const handle = Number(copy.handle);
        workers.push({address: node.address, sourceHandle: node.handle,
            id: node.id, entry: node.entry, handle});

        if (!Array.isArray(globalThis.__AUTOLOADER_WORKER_HANDLES)) {
            globalThis.__AUTOLOADER_WORKER_HANDLES = [];
        }

        globalThis.__AUTOLOADER_WORKER_HANDLES.push(handle);
    }
    return workers;
}

// Full LoaderGate port: park the bound Loader session on the notifier event,
// inject one-shot waiter selections, cancel the seven FS API workers to force
// the kernel wait array to rebuild, wait for every transition to settle, and
// restore the original wait word only after the queued burst is drained.
class LoaderGate {
    constructor(input, info, event, readiness, apiWorkers) {
        this.input = input;
        this.info = info;
        this.row = info.row;
        this.event = event;
        this.readiness = readiness;
        this.apiWorkers = apiWorkers;
        this.waiters = info.waiters;
        this.targetDomain = info.targetDomain;
        this.targetId = info.targetId;
        this.targetObject = info.targetObject;
        this.park = event.sourceHandle;
        this.parked = false;
        this.outstanding = null;
    }

    async inspect(parked = true) {
        const b = await this.input.readFsMemory(this.row.address, 0x88,
                                                "gate inspect");
        const valid = readU64(b, 0) === this.row.vptr &&
            readU64(b, 0x70) === this.row.domain &&
            readU64(b, 0x78) === this.row.metadata &&
            readU32(b, 0x48) === this.row.receive &&
            readU64(b, 0x60) === this.row.request &&
            readU64(b, 0x68) === 0x100;
        const wait = readU32(b, 0x30);
        const expectedWait = parked ? this.park : this.row.wait;

        if (!valid) {
            throw new Error("bound loader session changed");
        }

        if (wait !== expectedWait) {
            throw new Error("loader wait word changed: wait=0x" +
                wait.toString(16) + " expected=0x" +
                expectedWait.toString(16));
        }

        return {parent: readU64(b, 0x28), state: readU32(b, 0x40),
            receiveResult: readU32(b, 0x44), wait};
    }

    async selections() {
        const bytes = await this.input.readFsMemory(this.waiters[0] + 0x10,
                                                    6 * 0x110 + 8,
                                                    "gate selections");
        return this.waiters.map((_, index) => readU64(bytes, index * 0x110));
    }

    async pending() {
        const result = waitEventZero(this.readiness.handle);

        if (result !== 0 && result !== 0xea01) {
            throw new Error("server readiness check failed: 0x" +
                result.toString(16));
        }

        return result === 0;
    }

    cancelWorkers() {
        for (const worker of this.apiWorkers) {
            const rc = cancelThread(worker.handle);

            if (rc !== 0) {
                throw new Error("FS API worker cancel failed: 0x" +
                    rc.toString(16));
            }
        }
    }

    async parkSession() {
        const before = await waitForSettledSession(() => this.inspect(false), this.waiters);

        if (!isSettledSession(before, this.waiters)) {
            throw new Error("gate session is not idle on a known waiter (state=" +
                before.state + " parent=0x" + before.parent.toString(16) + ")");
        }

        this.row.parent = before.parent;
        this.row.wait = before.wait;
        this.row.state = before.state;
        this.row.receiveResult = before.receiveResult;

        if (this.row.wait !== this.row.receive || this.row.tag !== 1 ||
            this.row.capacity !== 0x100) {
            throw new Error("loader row shape differs");
        }

        await this.input.compareWriteFsMemory(this.row.address + 0x30,
                                              u32Array(this.row.wait),
                                              u32Array(this.park),
                                              "gate park wait");
        this.parked = true;
        this.cancelWorkers();
        const after = await waitForSettledSession(() => this.inspect(true), this.waiters);

        if (!isSettledSession(after, this.waiters)) {
            throw new Error("parked gate did not settle (state=" + after.state +
                " parent=0x" + after.parent.toString(16) + ")");
        }

        await this.step({empty: true});
        return after;
    }

    async step({empty = false} = {}) {
        if (!this.parked || this.outstanding) {
            throw new Error("gate is not parked or an earlier step is unresolved");
        }

        const before = await waitForSettledSession(() => this.inspect(true), this.waiters);
        let ready = isSettledSession(before, this.waiters);
        let pending = null;

        if (ready) {
            pending = await this.pending();
            ready = pending === !empty;
        }

        if (!ready) {
            throw new Error((empty ?
                "an empty idle session is required to rebuild the wait array" :
                "a queued request on an idle parked session is required") +
                " (state=" + before.state + " parent=0x" +
                before.parent.toString(16) + " receiveResult=" +
                before.receiveResult + " pending=" + pending + ")");
        }

        const original = await this.input.readFsMemory(this.row.request, 4,
                                                       "gate request header");
        const step = {empty, original, attempts: [], started: Date.now()};
        const masked = [0xff, 0xff, 0xff, 0xff];
        this.outstanding = step;
        await this.input.compareWriteFsMemory(this.row.request, original, masked,
                                              "gate request header mask");
        const deadline = Date.now() + GATE_SETTLE_TIMEOUT_MS;
        let tries = 0;
        let last = {state: "?", parent: "?", receiveResult: "?",
            header: 0, tries: 0};

        while (tries < 1000 && Date.now() < deadline) {
            tries++;
            const selected = await this.selections();
            const session = await this.inspect(true);
            let epoch = null;

            if (this.waiters.includes(session.parent)) {
                const raw = await this.input.readFsMemory(session.parent + 0x18, 8,
                                                          "gate waiter epoch");
                epoch = readU64Big(raw, 0).toString();
            }

            const headerBytes = await this.input.readFsMemory(this.row.request, 4,
                                                              "gate request header poll");
            const header = readU32(headerBytes, 0);
            const injected = step.attempts.filter(a => a.injected).at(-1);
            last = {state: session.state, parent: session.parent,
                receiveResult: session.receiveResult, header, tries};

            if (empty && injected && !selected.includes(this.row.address) &&
                header === 0xffffffff && session.state === 1 &&
                session.receiveResult === 3 &&
                this.waiters.includes(session.parent) &&
                (session.parent !== injected.parent || epoch !== injected.epoch)) {
                step.rebuilt = {parent: session.parent, epoch,
                    receiveResult: session.receiveResult};
                await this.input.compareWriteFsMemory(this.row.request, masked,
                                                      original,
                                                      "gate header restore");
                delete this.outstanding;
                return step;
            }

            if (header !== 0xffffffff && session.state === 1 &&
                this.waiters.includes(session.parent)) {
                step.request = await this.input.readFsMemory(this.row.request,
                                                             0x100,
                                                             "gate request content");
                step.finished = Date.now();
                delete this.outstanding;

                if (empty) {
                    throw new Error("unexpected request arrived during idle rebuild");
                }

                return step;
            }

            if (header !== 0xffffffff || selected.includes(this.row.address) ||
                session.state !== 1 || !this.waiters.includes(session.parent)) {
                this.cancelWorkers();
                await waitMs(GATE_SETTLE_POLL_MS);
                continue;
            }

            const nowPending = await this.pending();

            if (nowPending !== !empty) {
                throw new Error("server readiness changed during gate step");
            }

            const result = await this.injectHolder(session.parent, epoch);
            step.attempts.push(result);
            await waitMs(GATE_SETTLE_POLL_MS);
        }

        throw new Error("one-shot loader request did not settle (state=" +
            last.state + " parent=" +
            (typeof last.parent === "number" ?
                "0x" + last.parent.toString(16) : last.parent) +
            " receiveResult=" + last.receiveResult + " header=0x" +
            Number(last.header).toString(16) + " tries=" + last.tries + ")");
    }

    async injectHolder(parent, _epoch) {
        const waiter = await this.input.readFsMemory(parent + 0x10, 0x18,
                                                     "gate waiter selection");
        const selected = readU64(waiter, 0);

        if (selected) {
            return {injected: false, selected};
        }

        const session = await this.input.readFsMemory(this.row.address, 0x88,
                                                      "gate parked session");
        const valid = readU64(session, 0) === this.row.vptr &&
            readU32(session, 0x30) === this.park &&
            readU64(session, 0x38) === this.row.tag &&
            readU32(session, 0x48) === this.row.receive &&
            readU64(session, 0x60) === this.row.request &&
            readU64(session, 0x68) === 0x100 &&
            readU64(session, 0x70) === this.row.domain &&
            readU64(session, 0x78) === this.row.metadata;

        if (!valid) {
            throw new Error("parked loader session identity changed");
        }

        if (readU64(session, 0x28) !== parent ||
            readU32(session, 0x40) !== 1) {
            return {injected: false, retry: true,
                parent: readU64(session, 0x28),
                state: readU32(session, 0x40)};
        }

        const headerBytes = await this.input.readFsMemory(this.row.request, 4,
                                                          "gate request header");
        const header = readU32(headerBytes, 0);

        if (header !== 0xffffffff) {
            return {injected: false, acknowledged: true, header};
        }

        const entry = {injected: false, parent,
            epoch: readU64Big(waiter, 8).toString(), started: Date.now()};
        await this.input.writeFsMemoryUnverified(parent + 0x10,
                                                 u64Array(this.row.address),
                                                 "gate selector inject");
        this.cancelWorkers();
        entry.injected = true;
        entry.finished = Date.now();
        return entry;
    }

    async restore() {
        if (!this.parked) {
            return;
        }

        const session = await waitForSettledSession(() => this.inspect(true), this.waiters);

        if (!isSettledSession(session, this.waiters)) {
            throw new Error("cannot restore an unsettled gate session (state=" +
                session.state + " parent=0x" + session.parent.toString(16) +
                " receiveResult=" + session.receiveResult + ")");
        }

        if (this.outstanding) {
            const selectionDeadline = Date.now() + GATE_SETTLE_TIMEOUT_MS;
            let selected = await this.selections();

            while (selected.includes(this.row.address) &&
                Date.now() < selectionDeadline) {
                await waitMs(GATE_SETTLE_POLL_MS);
                selected = await this.selections();
            }

            if (selected.includes(this.row.address)) {
                throw new Error("a gate selection remains pending at 0x" +
                    this.row.address.toString(16));
            }

            const settled = await waitForSettledSession(() => this.inspect(true), this.waiters);

            if (!isSettledSession(settled, this.waiters)) {
                throw new Error("the last gate injection has not settled (state=" +
                    settled.state + ")");
            }

            const headerBytes = await this.input.readFsMemory(this.row.request, 4,
                                                              "gate restore header");
            const header = readU32(headerBytes, 0);

            if (header === 0xffffffff) {
                await this.input.compareWriteFsMemory(this.row.request,
                                                      [0xff, 0xff, 0xff, 0xff],
                                                      this.outstanding.original,
                                                      "gate header restore");
            }
        }

        await this.input.compareWriteFsMemory(this.row.address + 0x30,
                                              u32Array(this.park),
                                              u32Array(this.row.wait),
                                              "gate wait restore");
        this.parked = false;
        const epochBytes = await this.input.readFsMemory(session.parent + 0x18, 8,
                                                         "gate restore epoch");
        const epoch = readU64Big(epochBytes, 0);
        const signaled = signalEvent(this.event.write);

        if (signaled) {
            throw new Error("gate restore signal failed 0x" +
                signaled.toString(16));
        }

        let retired = false;
        for (let i = 0; i < 30; i++) {
            const current = await this.inspect(false);
            let changed = false;
            try {
                const raw = await this.input.readFsMemory(session.parent + 0x18, 8,
                                                          "gate restore epoch poll");
                changed = readU64Big(raw, 0) !== epoch;
            } catch { /* parent may have retired */ }

            if (changed || current.state === 2 || current.state === 3 ||
                current.parent !== session.parent) {
                retired = true;
                break;
            }

            await waitMs(10);
        }

        if (!retired) {
            throw new Error("gate event wake did not retire the old wait snapshot");
        }

        const cleared = clearEvent(this.event.read);

        if (cleared) {
            throw new Error("gate restore clear failed 0x" +
                cleared.toString(16));
        }

        const afterBytes = await this.input.readFsMemory(this.row.address, 0x88,
                                                         "gate handoff verify");
        const after = {parent: readU64(afterBytes, 0x28),
            wait: readU32(afterBytes, 0x30),
            state: readU32(afterBytes, 0x40),
            receive: readU32(afterBytes, 0x48)};

        if (after.wait !== after.receive || after.state !== 1 ||
            !this.waiters.includes(after.parent)) {
            throw new Error("gate handoff differs: wait=0x" +
                after.wait.toString(16) + " receive=0x" +
                after.receive.toString(16) + " state=" + after.state +
                " parent=0x" + after.parent.toString(16));
        }

        await stage("HANDOFF: wait=0x" + after.wait.toString(16) +
            " receive=0x" + after.receive.toString(16) +
            " state=" + after.state + " parent=0x" +
            after.parent.toString(16) + " epochRetired=true");
        this.restoration = {event: true, snapshotRetired: true};
        return after;
    }
}

// Manual, one-request-at-a-time gate loop.  This mirrors the proven
// launchEvent path in the original CivSwitchFS engine: release exactly one
// queued filesystem message, sleep natively, re-park, scan, repeat.  It is
// exposed as the `launchloop` bridge command so the host can watch every
// wake and see the exact step where the console stops responding.
async function launchLoop(input, wantedMount = 2) {
    const shell = globalThis.__AUTOLOADER_PM_SHELL;

    if (!shell) {
        throw new Error("no pm:shell handle");
    }

    const notifier = globalThis.__AUTOLOADER_CTX.notifier;

    if (!notifier || !notifier.eventWrite || !notifier.eventRead) {
        throw new Error("no qualified event copies");
    }

    const event = {sourceHandle: notifier.handle, handle: notifier.handle,
        read: notifier.eventRead, write: notifier.eventWrite};
    const donor = await captureDonor(input);
    const preGate = await readGateInfo(input);
    const readiness = await exportSmHandle(input, notifier, preGate.row.receive);

    if (!readiness || !readiness.handle) {
        throw new Error("could not export the loader readiness handle");
    }

    const apiWorkers = await exportGateWorkers(input, notifier, preGate);
    const gate = new LoaderGate(input, preGate, event, readiness, apiWorkers);
    const row = gate.row;
    const originalWait = row.wait;
    const proof = {target: Number(RO_TITLE), wantedMount, parked: false,
        requests: 0, mounts: 0, swapped: false, restored: false, drained: 0};
    globalThis.__AUTOLOADER_LAUNCH_PROOF = proof;
    let failure = null;
    let swapped = false;
    let mounts = 0;
    let savedMountRow = null;
    let worker = null;
    let packet = 0;

    try {
        await gate.parkSession();
        proof.parked = true;
        globalThis.__GATE = {gate: preGate, originalWait, eventPark: true,
            loaderGate: gate};

        packet = allocPage(0x2000);
        prepPacket(packet, 4, 14, [[16, 0x49434653], [24, 0]]);
        write32(packet + 0x20n, 0x10n);
        write64(packet + 0x28n, RO_TITLE);
        write8(packet + 0x30n, 3n);
        const scheduling = nativeScheduling();

        if (!scheduling) {
            throw new Error("no thread scheduling available");
        }

        const frame = buildRawFrame([{fn: IPC_SEND_DISPATCHER,
            args: [BigInt(shell), packet, 0x1000n, 0n]}]);
        worker = launchRawWorker(frame.frame, scheduling);

        if (worker.rc !== 0) {
            throw new Error("worker create failed 0x" +
                worker.rc.toString(16));
        }

        globalThis.__LAUNCH = {gate, event, row, originalWait, donor, worker,
            packet};
        await stage("LOOP: parked row=0x" + row.address.toString(16) +
            " donor=0x" + donor.object.toString(16) +
            " worker=0x" + worker.handle.toString(16));

        const launchDeadline = Date.now() + 240000;
        let workerExited = false;

        for (let stepIndex = 0; stepIndex < 160 && !swapped; stepIndex++) {
            if (waitRawThread(worker.handle, 1n) === 0) {
                workerExited = true;
                break;
            }

            while (!(await gate.pending())) {
                if (waitRawThread(worker.handle, 1n) === 0) {
                    workerExited = true;
                    break;
                }

                if (Date.now() >= launchDeadline) {
                    throw new Error("PM launch did not reach the parked FS session");
                }

                await waitMs(5);
            }

            if (workerExited) {
                break;
            }

            const before = await launchDomainEntries(input, gate.targetDomain);
            const step = await gate.step();
            proof.requests++;
            const req = parseDomainRequest(bytesToHex(step.request));
            const after = await launchDomainEntries(input, gate.targetDomain);
            const added = after.filter(a => !before.some(b =>
                b.entry === a.entry && b.object === a.object));
            const mountRequest = req.kind === "request" &&
                req.object === gate.targetId && req.command === 0;
            const targetMount = mountRequest &&
                req.input && req.input[0] === 1 && req.input[1] === 3 &&
                readU64Big(req.input, 8) === RO_TITLE;

            if (mountRequest && !targetMount) {
                throw new Error("queued CodeFS mount is not the selected native target");
            }

            if (req.kind === "request" || req.kind === "close") {
                await stage("LOOP: req " + req.kind + " id=0x" +
                    Number(req.object).toString(16) + " cmd=" +
                    req.command + " target=" + targetMount +
                    (req.inputHex ? " in=" + req.inputHex.slice(0, 32) : ""));
            } else {
                await stage("LOOP: req " + req.kind);
            }

            if (!targetMount) {
                continue;
            }

            mounts++;
            proof.mounts = mounts;

            if (DEV_MODE() || globalThis.__AUTOLOADER_DEBUG__ === true) {
                await stage("LOOP: mount " + mounts + " before=" +
                    before.map(r => "0x" + r.object.toString(16) +
                        "@0x" + r.entry.toString(16) + "/m0x" +
                        r.metadata.toString(16)).join(","));
                await stage("LOOP: mount " + mounts + " after=" +
                    after.map(r => "0x" + r.object.toString(16) +
                        "@0x" + r.entry.toString(16) + "/m0x" +
                        r.metadata.toString(16)).join(",") + " added=" +
                    added.length + " " + added.map(r =>
                    "0x" + r.object.toString(16) + "@0x" +
                        r.entry.toString(16)).join(",") +
                    " donor=0x" + donor.object.toString(16) +
                    " target=0x" + gate.targetObject.toString(16) +
                    (savedMountRow ? " saved=0x" +
                        savedMountRow.object.toString(16) + "@0x" +
                        savedMountRow.entry.toString(16) : ""));
            }

            if (added.length) {
                savedMountRow = added[0];
            }

            if (mounts !== wantedMount) {
                continue;
            }

            const compatible = r => r.metadata === donor.metadata &&
                r.object !== donor.object && r.object !== gate.targetObject;
            const selected = added.find(compatible) ||
                after.find(compatible) ||
                (savedMountRow && after.find(r =>
                    r.entry === savedMountRow.entry && compatible(r))) ||
                added[0];

            if (!selected) {
                await stage("LOOP: mount " + mounts +
                    " has no filesystem row");
                continue;
            }

            if (!compatible(selected)) {
                throw new Error("target mount row is not compatible with the donor");
            }

            const donorNow = await input.readFsMemory(donor.entry, 0x30,
                                                      "donor refresh");

            if (!sameBytes(donorNow.slice(0x18), donor.entryTail)) {
                throw new Error("donor domain entry changed before the exchange");
            }

            await stage("LOOP: donor live object=0x" +
                donor.object.toString(16) + " metadata=0x" +
                donor.metadata.toString(16));

            await stage("LOOP: exchange code=0x" +
                selected.object.toString(16) + " entry=0x" +
                selected.entry.toString(16) + " mount=" + mounts);
            const codeHead = await input.readFsMemory(selected.object, 8, "code vptr");
            const donorHead = await input.readFsMemory(donor.object, 8, "donor vptr");

            if (readU64(codeHead, 0) !== donor.vptr ||
                readU64(donorHead, 0) !== donor.vptr) {
                throw new Error("filesystem adapter type differs");
            }

            await input.compareWriteFsMemory(selected.entry + 0x20,
                                             u64Array(selected.object),
                                             u64Array(donor.object), "swap code");
            try {
                await input.compareWriteFsMemory(donor.entry + 0x20,
                                                 u64Array(donor.object),
                                                 u64Array(selected.object), "swap donor");
            } catch (error) {
                const donorStill = await input.readFsMemory(donor.entry + 0x20, 8,
                                                            "donor rollback check");

                if (readU64(donorStill, 0) !== donor.object) {
                    throw new Error("donor write failed without restoration");
                }

                await input.compareWriteFsMemory(selected.entry + 0x20,
                                                 u64Array(donor.object),
                                                 u64Array(selected.object),
                                                 "swap code rollback");
                throw error;
            }

            const codeRefs = await input.readFsMemory(selected.entry + 0x18, 16,
                                                      "swap code refs");
            const donorRefs = await input.readFsMemory(donor.entry + 0x18, 16,
                                                       "swap donor refs");
            const codeEntryOwner = readU64(codeRefs, 0);
            const codeEntryObject = readU64(codeRefs, 8);
            const donorEntryOwner = readU64(donorRefs, 0);
            const donorEntryObject = readU64(donorRefs, 8);

            if (codeEntryOwner !== gate.targetDomain ||
                codeEntryObject !== donor.object ||
                donorEntryOwner !== donor.domain ||
                donorEntryObject !== selected.object) {
                throw new Error("owning-reference exchange did not verify");
            }

            swapped = true;
            proof.swapped = true;
            proof.code = {entry: selected.entry, object: selected.object};
            await stage("LOOP: swapped after " + stepIndex + " wakes code=0x" +
                selected.object.toString(16) + " donor=0x" +
                donor.object.toString(16));
        }
    } catch (error) {
        failure = error;
    } finally {
        proof.outstanding = Boolean(gate.outstanding);
        try {
            const drain = await drainLoaderRequests(gate);
            proof.drained = drain.drained;

            if (drain.error) {
                proof.drainError = drain.error;
            }
        } catch (error) {
            proof.drainError = error && error.message ? error.message : String(error);
        }
        try {
            await gate.restore();
            proof.restored = true;
        } catch (error) {
            const message = error && error.message ? error.message : String(error);
            proof.restoreError = message;

            if (failure) {
                try {
                    failure.restoreError = message;
                    failure.message = String(failure.message || failure) +
                        " [gate restore also failed: " + message + "]";
                } catch{ /* keep the original */ }
            } else {
                failure = error;
            }
        } finally {
            delete globalThis.__GATE;
            delete globalThis.__LAUNCH;
        }
    }

    if (failure) {
        if (typeof failure !== "object") {
            failure = new Error(String(failure));
        }

        if (readiness && readiness.handle) {
            try {
                closeHandle(readiness.handle);
            } catch{ /* best effort */ }
        }

        try {
            failure.message = (failure.message ? failure.message : String(failure)) +
                " (launch: parked=" + proof.parked + " mounts=" + proof.mounts +
                " swapped=" + proof.swapped + " restored=" + proof.restored +
                " requests=" + proof.requests + " drained=" + proof.drained +
                (proof.drainError ? " drainError=" + proof.drainError : "") +
                (proof.restoreError ? " restoreError=" + proof.restoreError : "") + ")";
        } catch{ /* keep the original */ }
        globalThis.__AUTOLOADER_LAUNCH_PROOF = proof;
        throw failure;
    }

    if (!swapped || !worker) {
        throw new Error("event launch did not reach the CodeFS mount");
    }

    let exited = 0xea01;
    for (let i = 0; i < 400; i++) {
        exited = waitRawThread(worker.handle, 100000000n);

        if (exited === 0) {
            break;
        }

        await waitMs(25);
    }
    closeRawThread(worker.handle);

    if (readiness && readiness.handle) {
        try {
            closeHandle(readiness.handle);
        } catch{ /* best effort */ }
    }

    if (exited !== 0) {
        throw new Error("PM launch worker did not finish in time (exit=0x" +
            Number(exited).toString(16) + ")");
    }

    const magic = bytesToHex([cu8(packet + 0x10n), cu8(packet + 0x11n),
        cu8(packet + 0x12n), cu8(packet + 0x13n)]);
    const result = cu32(packet + 0x18n);
    const pid = cu64(packet + 0x20n);
    await stage("LOOP: reply magic=" + magic + " result=0x" +
        result.toString(16) + " pid=" + pid + " exited=0x" +
        Number(exited).toString(16));

    if (result !== 0) {
        throw new Error("PM LaunchTitle failed result=0x" + result.toString(16));
    }

    if (!(pid > 1 && pid < 0x1000000)) {
        throw new Error("implausible launched pid " + pid);
    }

    globalThis.__AUTOLOADER_RESULT = {result, pid, magic, complete: true};
    return "OK result=0x" + result.toString(16) + " pid=" + pid +
        " magic=" + magic;
}

async function launchStart(input) {
    const shell = globalThis.__AUTOLOADER_PM_SHELL;

    if (!shell) {
        throw new Error("no pm:shell handle");
    }

    const notifier = globalThis.__AUTOLOADER_CTX.notifier;

    if (!notifier.eventWrite || !notifier.eventRead) {
        throw new Error("no qualified event copies");
    }

    const event = {handle: notifier.handle, read: notifier.eventRead,
        write: notifier.eventWrite};
    const gate = await gateParkEvent(input, event);
    const row = gate.row;
    const originalWait = globalThis.__GATE.originalWait;
    const packet = allocPage(0x2000);
    prepPacket(packet, 4, 14, [[16, 0x49434653], [24, 0]]);
    write32(packet + 0x20n, 0x10n);
    write64(packet + 0x28n, RO_TITLE);
    write8(packet + 0x30n, 3n);
    const donor = await captureDonor(input);
    const scheduling = nativeScheduling();

    if (!scheduling) {
        throw new Error("no thread scheduling available");
    }

    const frame = buildRawFrame([{fn: IPC_SEND_DISPATCHER,
        args: [BigInt(shell), packet, 0x1000n, 0n]}]);
    const worker = launchRawWorker(frame.frame, scheduling);

    if (worker.rc !== 0) {
        throw new Error("worker create failed 0x" +
        worker.rc.toString(16));
    }

    globalThis.__LAUNCH = {gate, event, row, originalWait, donor, worker, packet};
    clearEvent(event.write);
    const sig = signalEvent(event.write);
    await stage("START: parked row=0x" + row.address.toString(16) +
        " donor=0x" + donor.object.toString(16) +
        " worker=0x" + worker.handle.toString(16) +
        " signal=0x" + sig.toString(16));
    return "OK started worker=0x" + worker.handle.toString(16) +
        " signal=0x" + sig.toString(16);
}

async function launchFinish(input) {
    const L = globalThis.__LAUNCH;

    if (!L) {
        throw new Error("no launch in progress");
    }

    clearEvent(L.event.write);
    const launchMagic = cu32(L.packet + 0x10n);
    const launchResult = cu32(L.packet + 0x18n);
    const launchPid = cu64(L.packet + 0x20n);
    await stage("FINISH: cleared magic=0x" + launchMagic.toString(16) +
        " pmResult=0x" + launchResult.toString(16) +
        " pmPid=" + launchPid);

    if (launchMagic === 0x4F434653 && launchResult) {
        try {
            await input.writeFsMemoryUnverified(L.row.address + 0x30,
                                                u32Array(L.originalWait), "gate restore");
            signalEvent(L.event.write);
            clearEvent(L.event.write);
        } catch{ /* best effort */ }
        delete globalThis.__LAUNCH;
        delete globalThis.__GATE;
        globalThis.__AUTOLOADER_RESULT = {error: "PM launch failed",
            result: launchResult};
        throw new Error("PM launch failed 0x" + launchResult.toString(16));
    }

    const rows = await launchDomainEntries(input, L.gate.targetDomain,
                                           r => r.object !== L.gate.targetObject &&
            r.metadata === L.donor.metadata);
    await stage("FINISH: rows=" + rows.length + " " + rows.map(r =>
        "0x" + r.object.toString(16)).join(","));
    const added = rows.find(r => r.object !== L.gate.targetObject &&
        r.metadata === L.donor.metadata);

    if (!added) {
        await stage("FINISH: CodeFS entry not found; gate kept for retry");
        throw new Error("CodeFS entry not found; send launchfinish again");
    }

    const codeHead = await input.readFsMemory(added.object, 8, "code vptr");
    const donorHead = await input.readFsMemory(L.donor.object, 8, "donor vptr");

    if (readU64(codeHead, 0) !== readU64(donorHead, 0)) {
        throw new Error("filesystem adapter type differs");
    }

    await input.writeFsMemoryUnverified(added.entry + 0x20,
                                        u64Array(L.donor.object), "swap code");
    await input.writeFsMemoryUnverified(L.donor.entry + 0x20,
                                        u64Array(added.object), "swap donor");
    await input.writeFsMemoryUnverified(L.row.address + 0x30,
                                        u32Array(L.originalWait), "gate restore");
    signalEvent(L.event.write);
    clearEvent(L.event.write);
    delete globalThis.__LAUNCH;
    delete globalThis.__GATE;
    await stage("FINISH: swapped code=0x" + added.object.toString(16) +
        " donor=0x" + L.donor.object.toString(16));
    let exited = 0xea01;
    for (let i = 0; i < 400; i++) {
        exited = waitRawThread(L.worker.handle, 100000000n);

        if (exited === 0) {
            break;
        }

        await waitMs(25);
    }
    closeRawThread(L.worker.handle);
    const magic = bytesToHex([cu8(L.packet + 0x10n), cu8(L.packet + 0x11n),
        cu8(L.packet + 0x12n), cu8(L.packet + 0x13n)]);
    const result = cu32(L.packet + 0x18n);
    const pid = cu64(L.packet + 0x20n);
    await stage("FINISH: reply magic=" + magic + " result=0x" +
        result.toString(16) + " pid=" + pid);
    globalThis.__AUTOLOADER_RESULT = {result, pid, magic, complete: true};
    return "OK result=0x" + result.toString(16) + " pid=" + pid +
        " magic=" + magic;
}

function writeRoDonorFileNew(sd, path, bytes) {
    const created = ipcCreateFile(sd, path, bytes.length);

    if (created !== 0) {
        throw new Error("CreateFile " + path + " failed: 0x" +
        created.toString(16));
    }

    const file = ipcOpenFile(sd, path, 3);

    if (!file) {
        throw new Error("OpenFile(write) " + path + " failed");
    }

    try {
        for (let off = 0; off < bytes.length; off += 0x10000) {
            const part = bytes.slice(off, off + 0x10000);
            const result = ipcFileWrite(file, off, part);

            if (result !== 0) {
                throw new Error("Write " + path + " @" + off +
                " failed: 0x" + result.toString(16));
            }
        }
    } finally {
        closeHandle(file);
    }
}

// Open an ExeFS PFS0 package via fsp-srv command 10 (OpenFileSystemWithId) and
// return a plain IFileSystem handle. Layout matches libnx serviceDispatchIn on
// a domain session (mirrors kaihen common/package.hpp NativePackage::open):
// one 8-byte X descriptor at +0x08, CmifDomainInHeader at +0x10, SFCI at +0x20,
// and the 16-byte inline {u8 attr, u32 fsType, u64 id} at +0x30.
export function openRoDonorPackage(input, fspath = DONOR_PACKAGE_FSPATH) {
    const packet = allocPage(0x2000);
    const pathBuf = allocPage(0x400);
    writeStr(pathBuf, fspath);
    prepPacket(packet, (4 | (1 << 16)) >>> 0, 16, []);
    writeXDesc(packet, 8, pathBuf, 0x301);
    write32(packet + 0x10n, 1n | (32n << 16n));
    write32(packet + 0x14n, BigInt(input.domainSession.rootObj));
    write32(packet + 0x20n, 0x49434653n);
    write32(packet + 0x28n, 10n);
    write8(packet + 0x30n, 0n);
    write32(packet + 0x34n, 7n);
    write64(packet + 0x38n, 0n);

    const transport = Number(sendIPC(input.domainSession.handle, packet)) >>> 0;
    const rspMagic = Number(read32(packet + 0x20n)) >>> 0;

    if (transport !== 0 || rspMagic !== 0x4f434653) {
        throw new Error("RO donor package OpenFileSystemWithId transport failed: transport=0x" +
            transport.toString(16) + " magic=0x" + rspMagic.toString(16));
    }

    const result = Number(read32(packet + 0x28n)) >>> 0;
    const objCount = Number(read32(packet + 0x10n)) >>> 0;

    if (result !== 0 || objCount !== 1) {
        throw new Error("RO donor package OpenFileSystemWithId failed: result=0x" +
            result.toString(16) + " objects=" + objCount);
    }

    const objects = readDomainObjects(packet, objCount, 0);

    if (!objects.length || !objects[0]) {
        throw new Error("RO donor package open returned no object id");
    }

    const handle = cloneObject(input.domainSession.handle, objects[0]);

    if (!handle) {
        throw new Error("RO donor package cloneObject failed");
    }

    return handle;
}

// Switch 2 native WithContext (HIPC type 6) IPC for fsp-ldr CodeFS and CodeFS
// files. Layout and bare svc #0x22 transport mirror the Switch 2 kaiHEN port
// (wire-context.mjs / wire.mjs / codefs.mjs), which was decoded from Nintendo's
// own recorded traffic and verified on hardware. Plain type-4 sends to fsp-ldr
// fail with 0x25a0b (SessionClosed); S2 svc #0x22 takes (buffer, size, handle).

const BARE_SVC_SEND_OFFSET = 0x168c54;
const BARE_SVC_SEND_BYTES = "410400d4c0035fd6";
const CTX_DEFAULT_TOKEN = 0x00200001;

function u64BytesArray(value) {
    const out = [];
    let v = BigInt(value);
    for (let i = 0; i < 8; i++) {
        out.push(Number(v & 0xffn));
        v >>= 8n;
    }
    return out;
}

function writeInlineWords(packet, offset, bytes) {
    for (let i = 0; i < bytes.length; i += 4) {
        const word = (bytes[i] || 0) | ((bytes[i + 1] || 0) << 8) |
            ((bytes[i + 2] || 0) << 16) | ((bytes[i + 3] || 0) << 24);
        write32(packet + BigInt(offset + i), BigInt(word >>> 0));
    }
}

function buildRoContextPacket(packet, spec) {
    const xList = spec.x || [];
    const bList = spec.b || [];
    const input = spec.input || [];
    const w0 = (6 | (xList.length << 16) | (bList.length << 24)) >>> 0;
    const w1 = spec.rawWords || (16 + Math.ceil(input.length / 4));
    prepPacket(packet, w0, w1, []);

    let at = 8;
    for (const d of xList) {
        writeXDesc(packet, at, d.addr, d.size);
        at += 8;
    }
    for (const d of bList) {
        const address = BigInt(d.addr);
        const flags = BigInt(d.attr || 0) |
            (((address >> 32n) & 0xfn) << 28n) |
            (((address >> 36n) & 7n) << 2n);
        write32(packet + BigInt(at), BigInt(d.size));
        write32(packet + BigInt(at + 4), address & 0xffffffffn);
        write32(packet + BigInt(at + 8), flags & 0xffffffffn);
        at += 12;
    }

    const ctxAt = (at + 15) & ~15;
    write32(packet + BigInt(ctxAt), BigInt(spec.token || CTX_DEFAULT_TOKEN));
    write32(packet + BigInt(ctxAt + 4), BigInt(spec.object));
    const sfci = ctxAt + 0x10;
    write32(packet + BigInt(sfci), 0x49434653n);
    write32(packet + BigInt(sfci + 4), 1n);
    write32(packet + BigInt(sfci + 8), BigInt(spec.cmd));

    if (input.length) {
        writeInlineWords(packet, sfci + 0x10, input);
    }
}

function hexWords(words) {
    return words.map(w => "0x" + (Number(w) >>> 0).toString(16)).join(",");
}

function sendRoContext(domainHandle, packet, spec) {
    buildRoContextPacket(packet, spec);
    verifySdkCode(BARE_SVC_SEND_OFFSET, BARE_SVC_SEND_BYTES);
    const transport = Number(call_rop(sdkBase() + BigInt(BARE_SVC_SEND_OFFSET),
                                      packet, 0x1000n, BigInt(domainHandle))) >>> 0;
    const words = [];
    for (let i = 0; i < 16; i++) {
        words.push(Number(read32(packet + BigInt(i * 4))) >>> 0);
    }

    if (transport !== 0) {
        return {transport, result: -1, added: 0, size: 0, words};
    }

    for (let i = 0; i < 15; i++) {
        if (words[i] !== 0x4F434653) {
            continue;
        }

        // CmifOutHeader is {magic, version, result, token}: result at i+2 and
        // response data / domain object ids start at i+4 (16-byte header).
        const added = (i + 4 < 16) ? words[i + 4] : 0;
        const hasU64Size = i + 5 < 16;
        return {
            transport: 0,
            result: words[i + 2] >>> 0,
            added: (added > 0 && added <= 0x4000) ? added : 0,
            size: hasU64Size ? Number(read64(packet + BigInt((i + 4) * 4))) : 0,
            words
        };
    }

    return {transport: 0, result: -1, added: 0, size: 0, words};
}

function requireRoContext(reply, label, wantObject) {
    const badObject = wantObject && (reply.added < 1 || reply.added > 0x4000);

    if (reply.transport !== 0 || reply.result !== 0 || badObject) {
        throw new Error(label + " failed: transport=0x" +
            reply.transport.toString(16) + " result=0x" +
            Number(reply.result).toString(16) + " added=0x" +
            reply.added.toString(16) + " words=[" + hexWords(reply.words) + "]");
    }
}

// Close a domain object (CloseVirtualHandle: domain header type = 2 with no
// SFCI body, matching libnx cmifMakeCloseRequest). Best effort: a failed close
// must never mask the read result or the primary error in finally.
export function closeRoDomainObject(domainHandle, objectId, packet) {
    if (!objectId) {
        return;
    }

    try {
        prepPacket(packet, 4, 8, []);
        write32(packet + 0x10n, 2n);
        write32(packet + 0x14n, BigInt(objectId));
        sendIPC(domainHandle, packet);
    } catch { /* best-effort cleanup */ }
}

// Read the running firmware's genuine RO NPDM (/main.npdm of RO_TITLE) live
// from RO CodeFS via domain-routed WithContext requests on the FS domain
// session. Follow-ups route by domain object id (never the server handle value
// in reply payloads, which is invalid in our process). No preset policy hex.
export async function readLiveRoPolicy(input) {
    const domainHandle = Number(input.domainSession && input.domainSession.handle) || 0;

    if (!domainHandle) {
        throw new Error("no domain session handle for live RO policy");
    }

    const target = await findLoaderRoot(input);
    const table = Number(input.domainLayout.table);
    const ownId = Number(input.domainSession.rootObj);
    const ownEntry = table + (ownId - 1) * 0x30;

    if (!ownId || !Number.isSafeInteger(ownEntry)) {
        throw new Error("invalid own domain root entry for live RO policy");
    }

    const packet = allocPage(0x2000);
    const infoBuf = allocPage(0x2000);
    const pathBuf = allocPage(0x1000);
    const dataBuf = allocPage(0x8000);
    writeStr(pathBuf, "/main.npdm");

    // Context header word 1 must be an object id in THIS session's domain.
    // Point our own root slot at Loader root's {object, domain} pair only for
    // the single code-open send, then restore immediately (mirrors the
    // hardware-verified Run-69 WithContext code-open).
    const ownEntryBytes = await input.readFsMemory(ownEntry, 0x30,
                                                   "policy borrow own");
    const ownPair = ownEntryBytes.slice(0x20, 0x30);
    const targetEntryBytes = await input.readFsMemory(Number(target.entry), 0x30,
                                                      "policy borrow target");
    const targetPair = targetEntryBytes.slice(0x20, 0x30);

    let codeObject = 0;
    let fileObject = 0;

    try {
        let codeOpen;
        await input.compareWriteFsMemory(ownEntry + 0x20, ownPair, targetPair,
                                         "policy loader borrow");
        try {
            codeOpen = sendRoContext(domainHandle, packet, {
                object: ownId,
                cmd: 0,
                rawWords: 16,
                b: [{addr: infoBuf, size: 0x1a4, attr: 0}],
                input: [1, 3, 0, 0, 0, 0, 0, 0].concat(u64BytesArray(RO_TITLE))
            });
        } finally {
            await input.compareWriteFsMemory(ownEntry + 0x20, targetPair, ownPair,
                                             "policy borrow restore");
        }
        codeObject = codeOpen.added;
        requireRoContext(codeOpen, "WithContext OpenCodeFileSystem", true);

        await stage("DONOR: live codefs added=0x" + codeObject.toString(16) +
            " ownRoot=" + ownId);

        const fileOpen = sendRoContext(domainHandle, packet, {
            object: codeObject,
            cmd: 8,
            x: [{addr: pathBuf, size: 0x301}],
            input: [1, 0, 0, 0]
        });
        fileObject = fileOpen.added;
        requireRoContext(fileOpen, "WithContext OpenFile /main.npdm", true);

        const sizeReply = sendRoContext(domainHandle, packet, {
            object: fileObject,
            cmd: 4,
            input: []
        });
        requireRoContext(sizeReply, "WithContext GetSize /main.npdm", false);
        const size = sizeReply.size;

        if (!Number.isSafeInteger(size) || size < 0x200 || size > 0x8000) {
            throw new Error("live RO policy size out of range: " + size +
                " words=[" + hexWords(sizeReply.words) + "]");
        }

        const readReply = sendRoContext(domainHandle, packet, {
            object: fileObject,
            cmd: 0,
            token: 0x00280001,
            input: u64BytesArray(0n).concat(u64BytesArray(0n),
                                            u64BytesArray(size)),
            b: [{addr: dataBuf, size, attr: 1}]
        });
        requireRoContext(readReply, "WithContext Read /main.npdm", false);

        const policyRaw = read_bytes(dataBuf, size);
        await stage("DONOR: live policy read ok size=" + size +
            " fnv=" + fnv1a32Hex(policyRaw));
        return validateRoPolicy(policyRaw);
    } finally {
        // Release only the two domain object ids we added; never touch ownId
        // (domainSession root) and never close handle values from the reply.
        closeRoDomainObject(domainHandle, fileObject, packet);
        closeRoDomainObject(domainHandle, codeObject, packet);
    }
}

async function stageRoDonorPackage(input, sd, mainBytes = null) {
    let main = mainBytes;

    if (!main) {
        const mainInfo = readSdFullCandidate(sd, RO_MAIN_PATHS,
                                             SD_NSO_MAGIC, 0x1001);
        main = mainInfo && mainInfo.bytes;
    }

    if (!main) {
        throw new Error("SD card is missing kaihen/bin/ro/main");
    }

    const policy = await readLiveRoPolicy(input);
    const packageBytes = buildRoDonorPackage(main, policy);
    const io = {
        exists: path => ipcGetEntryType(sd, path).error === 0,
        readAll: path => readFileAll(sd, path).bytes,
        ensureDir: path => ensureDir(sd, path),
        removeFile: path => {
            const result = ipcDeleteFile(sd, path);

            if (result !== 0) {
                throw new Error("DeleteFile " + path + " failed: 0x" +
                    Number(result).toString(16));
            }
        },
        writeNewFile: (path, bytes) => writeRoDonorFileNew(sd, path, bytes),
        commit: () => {
            const result = Number(ipcCommit(sd)) >>> 0;

            if (result !== 0) {
                throw new Error("RO donor package commit failed: 0x" +
                    result.toString(16));
            }
        }
    };
    const result = ensureRoDonorCache(io, packageBytes);

    await stage("DONOR: package cache=" + result.cache +
        " size=" + packageBytes.length +
        " policy=live/" + policy.length);

    const packageHandle = openRoDonorPackage(input, DONOR_PACKAGE_FSPATH);

    if (globalThis.__AUTOLOADER_DONOR) {
        closeHandle(packageHandle);
        return "OK policy=live/" + policy.length + " package=" +
            packageBytes.length + " cache=" + result.cache + " donor=cached";
    }

    await captureDonor(input, packageHandle, "exefs");
    return "OK policy=live/" + policy.length + " package=" +
        packageBytes.length + " cache=" + result.cache + " medium=exefs";
}

function readFileBytes(handle, offset, size) {
    const packet = allocPage(0x2000);
    const out = allocPage(size + 0x1000);
    prepPacket(packet, (4 | (1 << 24)) >>> 0, 0x0E, []);
    write32(packet + 8n, BigInt(size));
    write32(packet + 12n, BigInt(Number(out & 0xFFFFFFFFn)));
    write32(packet + 16n, BigInt(((1 |
        (Number((out >> 36n) & 7n) << 2) |
        (Number((out >> 32n) & 15n) << 28)) >>> 0)));
    write32(packet + 0x20n, 0x49434653n);
    write32(packet + 0x28n, 0n);
    write64(packet + 0x30n, 0n);
    write64(packet + 0x38n, BigInt(offset));
    write64(packet + 0x40n, BigInt(size));
    const transport = Number(sendIPC(handle, packet)) >>> 0;

    if (transport) {
        throw new Error("IFile read transport=0x" +
        transport.toString(16));
    }

    const reply = cmifReply(packet);

    if (reply.result) {
        throw new Error("IFile read result=0x" +
        Number(reply.result).toString(16));
    }

    const count = Number(read64(packet + BigInt(reply.data)));

    if (count > size) {
        throw new Error("IFile read count too large");
    }

    const bytes = [];
    for (let i = 0; i < count; i++) {
        bytes.push(Number(read8(out + BigInt(i))));
    }
    return bytes;
}

const LOADER_ROOT_DOMAIN_VTABLE_A = 0x28e0;
const LOADER_ROOT_DOMAIN_VTABLE_B = 0x2938;
const LOADER_ROOT_VTABLE = 0x1ea0;
const LOADER_ROOT_METADATA = 0x5880;
const LOADER_ROOT_TABLE_PAGE = 0x4000;
const LOADER_ROOT_ENTRY = 0x30;
const LOADER_ROOT_SCAN_CHUNK = 0x4000;
const LOADER_ROOT_WINDOW_MIN = 0x100000000;
const LOADER_ROOT_WINDOW_MAX = 0x8000000000;

function loaderRootCaptureRange(layout, address, length) {
    return Number.isSafeInteger(address) && Number.isSafeInteger(length) &&
        length >= 0 && address >= layout.captureStart &&
        address + length <= layout.captureEnd;
}

function loaderRootPointer(address) {
    return Number.isSafeInteger(address) && address >= LOADER_ROOT_WINDOW_MIN &&
        address < LOADER_ROOT_WINDOW_MAX && address % 8 === 0;
}

export function loaderRootTableCandidates(bytes, table, metadataWanted) {
    const candidates = [];
    const limit = Math.min(bytes.length, LOADER_ROOT_TABLE_PAGE);

    for (let offset = 0; offset + LOADER_ROOT_ENTRY <= limit; offset += LOADER_ROOT_ENTRY) {
        const owner = readU64(bytes, offset + 0x18);
        const object = readU64(bytes, offset + 0x20);
        const metadata = readU64(bytes, offset + 0x28);

        if (owner && object && metadata === metadataWanted) {
            candidates.push({id: offset / LOADER_ROOT_ENTRY + 1,
                entry: table + offset, owner, object, rowOffset: offset, metadata});
        }
    }
    return candidates;
}

export function sameLoaderRootCandidates(left, right) {
    if (left.length !== right.length) {
        return false;
    }

    for (let i = 0; i < left.length; i++) {
        if (left[i].id !== right[i].id || left[i].entry !== right[i].entry ||
            left[i].owner !== right[i].owner || left[i].object !== right[i].object) {
            return false;
        }
    }
    return true;
}

export async function validateLoaderRootCandidate(input, layout, candidate) {
    if (!loaderRootPointer(candidate.owner) ||
        !loaderRootCaptureRange(layout, candidate.owner, 0x20)) {
        return false;
    }

    const ownerBytes = await input.readFsMemory(candidate.owner, 0x20,
                                                "loader-root owner");

    if (readU64(ownerBytes, 0) !== layout.rootVptr + LOADER_ROOT_DOMAIN_VTABLE_A ||
        readU64(ownerBytes, 8) !== layout.rootVptr + LOADER_ROOT_DOMAIN_VTABLE_B ||
        readU64(ownerBytes, 0x18) !== layout.manager) {
        return false;
    }

    if (!loaderRootPointer(candidate.object)) {
        return false;
    }

    const inWindow = candidate.object >= layout.captureStart &&
        candidate.object < layout.captureEnd;

    if (inWindow) {
        if (!loaderRootCaptureRange(layout, candidate.object, 0x20)) {
            return false;
        }

        const objectBytes = await input.readFsMemory(candidate.object, 0x20,
                                                     "loader-root object");

        if (readU64(objectBytes, 0) !== layout.rootVptr + LOADER_ROOT_VTABLE) {
            return false;
        }
    }

    return true;
}

export async function findLoaderRoot(input) {
    if (input._loaderRootCache) {
        return input._loaderRootCache;
    }

    const layout = input.domainLayout || {};
    const table = Number(layout.table || 0);
    const manager = Number(layout.manager || 0);
    const rootVptr = Number(layout.rootVptr || 0);
    const captureStart = Number(layout.captureStart || 0);
    const captureEnd = Number(layout.captureEnd || 0);

    if (!Number.isSafeInteger(table) || table % 8 !== 0 ||
        !Number.isSafeInteger(manager) || !Number.isSafeInteger(rootVptr) ||
        !Number.isSafeInteger(captureStart) || !Number.isSafeInteger(captureEnd) ||
        captureStart < LOADER_ROOT_WINDOW_MIN || captureEnd > LOADER_ROOT_WINDOW_MAX ||
        captureEnd - captureStart !== 0x4d8000 ||
        manager < captureStart || manager + 0x20 > captureEnd ||
        table < captureStart || table + LOADER_ROOT_TABLE_PAGE > captureEnd) {
        throw new Error("missing or invalid domain layout for the Loader root");
    }

    const verifiedLayout = {table, manager, rootVptr, captureStart, captureEnd};
    const metadataWanted = rootVptr + LOADER_ROOT_METADATA;

    if (metadataWanted >= LOADER_ROOT_WINDOW_MAX) {
        throw new Error("Loader root metadata pointer is out of range");
    }

    // Only the first table page is safe to read. The table capacity counts
    // entries, not the mapped allocation; reading deeper can fault the FS
    // server. Live-owner checks replace the old full-table/object scan.
    const firstPage = await input.readFsMemory(table, LOADER_ROOT_TABLE_PAGE,
                                               "loader-root table page");
    const firstCandidates = loaderRootTableCandidates(firstPage, table, metadataWanted);
    const firstAccepted = [];
    for (const candidate of firstCandidates) {
        if (await validateLoaderRootCandidate(input, verifiedLayout, candidate)) {
            firstAccepted.push(candidate);
        }
    }

    let result = {candidates: firstCandidates, accepted: firstAccepted, page: firstPage};
    let conclusive = true;

    if (firstAccepted.length !== 1) {
        conclusive = false;
    } else {
        const confirmedPage = await input.readFsMemory(table, LOADER_ROOT_TABLE_PAGE,
                                                       "loader-root table recheck");
        const confirmedCandidates = loaderRootTableCandidates(confirmedPage, table,
                                                              metadataWanted);

        if (!sameLoaderRootCandidates(firstCandidates, confirmedCandidates)) {
            conclusive = false;
        } else {
            result = {candidates: confirmedCandidates, accepted: firstAccepted,
                page: confirmedPage};
        }
    }

    if (!conclusive) {
        // Fallback: scan only the verified capture window for live domain and
        // root-family objects. Every read stays mapped by construction.
        const domainObjects = new Set();
        const rootObjects = new Set();
        for (let at = captureStart; at < captureEnd; at += LOADER_ROOT_SCAN_CHUNK) {
            const length = Math.min(LOADER_ROOT_SCAN_CHUNK, captureEnd - at);
            const bytes = await input.readFsMemory(at, length,
                                                   "loader-root capture scan");
            for (let offset = 0; offset + 0x20 <= length; offset += 8) {
                const first = readU64(bytes, offset);

                if (first === rootVptr + LOADER_ROOT_DOMAIN_VTABLE_A &&
                    readU64(bytes, offset + 8) === rootVptr + LOADER_ROOT_DOMAIN_VTABLE_B &&
                    readU64(bytes, offset + 0x18) === manager) {
                    domainObjects.add(at + offset);
                } else if (first === rootVptr + LOADER_ROOT_VTABLE) {
                    rootObjects.add(at + offset);
                }
            }
        }

        const page = await input.readFsMemory(table, LOADER_ROOT_TABLE_PAGE,
                                              "loader-root table fallback");
        const candidates = loaderRootTableCandidates(page, table, metadataWanted);
        const accepted = [];
        for (const candidate of candidates) {
            if (!loaderRootPointer(candidate.owner) ||
                !loaderRootPointer(candidate.object) ||
                !domainObjects.has(candidate.owner)) {
                continue;
            }

            const inWindow = candidate.object >= captureStart &&
                candidate.object < captureEnd;

            if (inWindow && !rootObjects.has(candidate.object)) {
                continue;
            }

            accepted.push(candidate);
        }
        result = {candidates, accepted, page};
    }

    if (!result.candidates.length) {
        throw new Error("no filesystem-root entries in the Loader domain table");
    }

    if (result.accepted.length !== 1) {
        throw new Error("Loader root is not unique: " + result.accepted.length +
            " accepted of " + result.candidates.length + " candidate(s)");
    }

    const target = result.accepted[0];
    const entryBytes = result.page.slice(target.rowOffset,
                                         target.rowOffset + LOADER_ROOT_ENTRY);
    const found = {id: target.id, entry: target.entry, object: target.object,
        owner: target.owner, metadata: target.metadata, entryBytes};
    input._loaderRootCache = found;
    await stage("LOADER: target entry=0x" + found.entry.toString(16) +
        " object=0x" + found.object.toString(16) +
        " owner=0x" + found.owner.toString(16));
    return found;
}

async function cloneLoaderRoot(input) {
    const target = await findLoaderRoot(input);
    const table = Number(input.domainLayout.table);
    const ownId = Number(input.domainSession.rootObj);
    const ownEntry = table + (ownId - 1) * 0x30;
    const ownBytes = await input.readFsMemory(ownEntry, 0x30,
                                              "loader-root borrow own");
    const ownPair = ownBytes.slice(0x20, 0x30);
    const targetPair = target.entryBytes.slice(0x20, 0x30);

    if (!ownPair.some(Boolean) || !targetPair.some(Boolean)) {
        throw new Error("invalid domain object pair");
    }

    let handle = 0;
    await input.compareWriteFsMemory(ownEntry + 0x20, ownPair, targetPair,
                                     "loader-root borrow");
    try {
        handle = cloneObject(input.domainSession.handle, ownId);

        if (!handle) {
            throw new Error("CloneCurrentObject returned no handle");
        }

        await stage("LOADER: cloned handle=0x" + handle.toString(16));
        try {
            const after = await input.readFsMemory(target.object, 0x40,
                                                   "loader-root target refs");
            await stage("LOADER: target refs=0x" + readU64(after, 0x38).toString(16));
        } catch (error) {
            await stage("LOADER: refs read failed: " +
                (error && error.message ? error.message : error));
        }
        return handle;
    } finally {
        try {
            await input.compareWriteFsMemory(ownEntry + 0x20, targetPair, ownPair,
                                             "loader-root restore");
            await stage("LOADER: own entry restored");
        } catch (error) {
            await stage("LOADER: RESTORE FAILED: " +
                (error && error.message ? error.message : error));
        }
    }
}

function sdkBase() {
    const global = BigInt(globalThis.sdk_base || 0);

    if (global) {
        return global;
    }

    return BigInt(IPC_SEND_DISPATCHER) - 0x14ba90n;
}

function verifySdkCode(offset, expectedHex) {
    const bytes = readCoreBytes(Number(sdkBase()) + offset, expectedHex.length / 2);
    const actual = bytesToHex(bytes).toLowerCase();

    if (actual !== expectedHex.toLowerCase()) {
        throw new Error("SDK code differs at sdk+0x" + offset.toString(16) +
            ": " + actual);
    }

    return true;
}

// Cleanly close Civilization VII through the game's own SDK entry once HEN is
// verified running. nn::oe::ExitApplication sends ISelfController::Exit on the
// game's existing appletOE session and sleeps until AM terminates the process.
// The game's GetSelfController cache must be initialized first.
async function requestCleanApplicationExit() {
    const sdk = sdkBase();

    if (sdk <= 0n || sdk >= (1n << 40n)) {
        throw new Error("implausible sdk_base 0x" + sdk.toString(16));
    }

    verifySdkCode(0x3c5e80, "fd7bbea9f30b00f9fd030091c03f00f0");
    const selfController = BigInt(read64(sdk + 0xb39da8n));

    if (selfController < sdk || selfController >= sdk + 0x2000000n) {
        throw new Error("SDK GetSelfController cache is not initialized: 0x" +
            selfController.toString(16));
    }

    await stage("HEN: SDK clean exit ready, self=0x" +
        selfController.toString(16));
    await stage("HEN: calling nn::oe::ExitApplication (clean close)");
    const result = call_rop(sdk + 0x3c5e80n);
    throw new Error("nn::oe::ExitApplication returned unexpectedly: " +
        String(result));
}

function getTls() {
    const value = call_rop(sdkBase() + 0x13F320n);
    return BigInt(value === undefined ? 0 : value);
}

// NS2 rejects descriptor-bearing frames sent from a heap/user buffer with
// 0xF601 (SessionClosed).  The frame must live in the thread's TLS IPC
// buffer, sent with svc #0x21.  Copy in, send, copy the reply out, restore.
function tlsSendPacket(handle, packet, end) {
    const tls = getTls();

    if (!tls || tls < 0x10000n || tls > 0x8000000000n) {
        throw new Error("invalid TLS pointer 0x" + tls.toString(16));
    }

    const saved = [];
    for (let i = 0; i < 0x100; i++) {
        saved.push(Number(read8(tls + BigInt(i))));
    }
    try {
        for (let i = 0; i < 0x100; i++) {
            write8(tls + BigInt(i), i < end ? read8(packet + BigInt(i)) : 0n);
        }
        const transport = Number(call_rop(sdkBase() + 0x13F330n,
                                          BigInt(handle), tls, 0x100n)) >>> 0;
        for (let i = 0; i < 0x100; i++) {
            write8(packet + BigInt(i), read8(tls + BigInt(i)));
        }
        return transport;
    } finally {
        for (let i = 0; i < 0x100; i++) {
            write8(tls + BigInt(i), BigInt(saved[i]));
        }
    }
}

function tlsDiagnostic() {
    const tls = getTls();

    if (!tls || tls < 0x10000n || tls > 0x8000000000n ||
        (tls & 0xFFFn) !== 0n) {
        throw new Error("implausible TLS pointer 0x" + tls.toString(16));
    }

    const bytes = [];
    for (let i = 0; i < 0x40; i++) {
        bytes.push(Number(read8(tls + BigInt(i))));
    }
    return {tls, bytes: bytesToHex(bytes)};
}

async function readSdkBytes(input, offset, size) {
    return input.readFsMemory(Number(sdkBase()) + offset, size,
                              "sdk " + offset.toString(16));
}

async function scanSdk(input, offset, length, patternHex) {
    const pattern = [];
    for (let i = 0; i < patternHex.length; i += 2) {
        pattern.push(parseInt(patternHex.slice(i, i + 2), 16));
    }
    const hits = [];
    const chunk = 0x10000;
    for (let base = 0; base < length && hits.length < 16; base += chunk) {
        const size = Math.min(chunk, length - base);
        let bytes;
        try {
            bytes = await readSdkBytes(input, offset + base, size);
        } catch{
            break;
        }
        for (let i = 0; i + pattern.length <= bytes.length && hits.length < 16; i++) {
            let match = true;
            for (let j = 0; j < pattern.length; j++) {
                if (Number(bytes[i + j] || 0) !== pattern[j]) {
                    match = false; break;
                }
            }

            if (!match) {
                continue;
            }

            const context = [];
            for (let j = 0; j < 16 && i + j < bytes.length; j++) {
                context.push(Number(bytes[i + j] || 0));
            }
            hits.push({offset: offset + base + i,
                address: Number(sdkBase()) + offset + base + i,
                hex: bytesToHex(context)});
        }
    }
    return hits;
}

function codeFsProbeTls(loaderHandle, word1, version) {
    const packet = allocPage(0x2000);
    const infoSize = 0x1a4;
    const output = allocPage(infoSize + 0x1000);
    prepPacket(packet, (4 | (1 << 24)) >>> 0, word1, []);
    write32(packet + 8n, BigInt(infoSize));
    write32(packet + 12n, BigInt(Number(output & 0xFFFFFFFFn)));
    write32(packet + 16n, BigInt(((1 |
        (Number((output >> 36n) & 7n) << 2) |
        (Number((output >> 32n) & 15n) << 28)) >>> 0)));
    write32(packet + 0x20n, 0x49434653n);
    write32(packet + 0x24n, BigInt(version));
    write32(packet + 0x28n, 0n);             // OpenCodeFileSystem
    write8(packet + 0x30n, 1n);
    write8(packet + 0x31n, 3n);
    write64(packet + 0x38n, RO_TITLE);
    const transport = tlsSendPacket(loaderHandle, packet, 0x40);
    const reply = cmifReply(packet);
    const magic = Number(read32(packet + BigInt(reply.at))) >>> 0;
    const bytes = [];
    for (let i = 0; i < 0x60; i++) {
        bytes.push(Number(read8(packet + BigInt(i))));
    }
    return {tls: getTls(), transport, magic, result: reply.result,
        moves: reply.moves, copies: reply.copies, bytes: bytesToHex(bytes)};
}

function openCodeFileSystemWithLoader(loaderHandle) {
    const packet = allocPage(0x2000);
    const infoSize = 0x1a4;
    const output = allocPage(infoSize + 0x1000);
    // HIPC type 4 with one B (receive) descriptor, matching ipcStorageRead.
    prepPacket(packet, (4 | (1 << 24)) >>> 0, 0x0C, []);
    write32(packet + 8n, BigInt(infoSize));
    write32(packet + 12n, BigInt(Number(output & 0xFFFFFFFFn)));
    write32(packet + 16n, BigInt(((1 |
        (Number((output >> 36n) & 7n) << 2) |
        (Number((output >> 32n) & 15n) << 28)) >>> 0)));
    write32(packet + 0x20n, 0x49434653n);
    write32(packet + 0x24n, 1n);             // CMIF version
    write32(packet + 0x28n, 0n);
    write8(packet + 0x30n, 1n);      // attributes: meta
    write8(packet + 0x31n, 3n);      // storage: content
    write64(packet + 0x38n, RO_TITLE);
    const transport = tlsSendPacket(loaderHandle, packet, 0x40);
    const reply = cmifReply(packet);
    globalThis.__AUTOLOADER_LAST_CODEFS = {transport, reply};

    if (transport) {
        throw new Error("loader OpenCodeFileSystem transport=0x" +
        transport.toString(16));
    }

    const magic = Number(read32(packet + BigInt(reply.at))) >>> 0;

    if (magic !== 0x4F434653) {
        throw new Error("loader OpenCodeFileSystem no SFCO (magic=0x" +
            magic.toString(16) + ")");
    }

    if (reply.result) {
        throw new Error("loader OpenCodeFileSystem result=0x" +
        Number(reply.result).toString(16));
    }

    if (!reply.moves.length) {
        throw new Error("loader OpenCodeFileSystem returned no handle");
    }

    return reply.moves[0];
}

async function openCodeFsInDomain(input, target) {
    const table = Number(input.domainLayout.table);
    const objectId = Math.floor((target.entry - table) / 0x30) + 1;
    const packet = allocPage(0x2000);
    const out = allocPage(0x2000);
    const reply = sendDomainCmdB(input.domainSession.handle, objectId, 0,
                                 packet, out, 0x1a4, function (buf, base) {
                                     write8(buf + BigInt(base), 1n);
                                     write8(buf + BigInt(base + 1), 3n);
                                     write64(buf + BigInt(base + 8), RO_TITLE);
                                 }, 16);
    await stage("LOADER: direct id=" + objectId + " ok=" + reply.ok +
        " transport=0x" + Number(reply.transport).toString(16) +
        " result=0x" + Number(reply.result).toString(16) +
        " objects=" + reply.objCount);

    if (!reply.ok || reply.result || !reply.objCount) {
        throw new Error("direct OpenCodeFileSystem transport=0x" +
            Number(reply.transport).toString(16) + " result=0x" +
            Number(reply.result).toString(16) + " objects=" + reply.objCount);
    }

    const objects = readDomainObjects(packet, reply.objCount, 0);

    if (!objects.length || !objects[0]) {
        throw new Error("direct OpenCodeFileSystem returned no object");
    }

    const handle = cloneObject(input.domainSession.handle, objects[0]);

    if (!handle) {
        throw new Error("direct CodeFS clone failed");
    }

    await stage("LOADER: direct fs handle=0x" + handle.toString(16));
    return handle;
}

function openCodeFsOnLoaderDomain(loaderHandle) {
    const packet = allocPage(0x2000);
    const out = allocPage(0x2000);
    const reply = sendDomainCmdB(loaderHandle, 1, 0, packet, out, 0x1a4,
                                 function (buf, base) {
                                     write8(buf + BigInt(base), 1n);
                                     write8(buf + BigInt(base + 1), 3n);
                                     write64(buf + BigInt(base + 8), RO_TITLE);
                                 }, 16);

    if (!reply.ok || reply.result || !reply.objCount) {
        throw new Error("loader-domain OpenCodeFileSystem transport=0x" +
            Number(reply.transport).toString(16) + " result=0x" +
            Number(reply.result).toString(16) + " objects=" + reply.objCount);
    }

    const objects = readDomainObjects(packet, reply.objCount, 0);

    if (!objects.length || !objects[0]) {
        throw new Error("loader-domain OpenCodeFileSystem returned no object");
    }

    return objects[0];
}

function probeLoaderSession(handle) {
    const packet = allocPage(0x2000);
    prepPacket(packet, 4, 0x0C, []);
    write32(packet + 0x10n, 0x49434653n);
    write32(packet + 0x18n, 1n);   // fsp-ldr IsArchivedProgram
    write64(packet + 0x20n, 0n);
    const transport = Number(sendIPC(handle, packet)) >>> 0;
    const reply = cmifReply(packet);
    const magic = Number(read32(packet + BigInt(reply.at))) >>> 0;
    const bytes = [];
    for (let i = 0; i < 0x60; i++) {
        bytes.push(Number(read8(packet + BigInt(i))));
    }
    return {transport, magic, result: reply.result,
        moves: reply.moves, copies: reply.copies,
        bytes: bytesToHex(bytes)};
}

function codeInfo(_input) {
    const loader = globalThis.__AUTOLOADER_LOADER;
    let fs = globalThis.__AUTOLOADER_CODEFS;
    const owned = !fs;

    if (!fs) {
        if (!loader) {
            throw new Error("no loader handle; run loader first");
        }

        fs = openCodeFileSystemWithLoader(loader);
    }

    try {
        const file = ipcOpenFile(fs, "/main.npdm", 1);

        if (!file) {
            throw new Error("open /main.npdm failed");
        }

        try {
            const cmd = simpleCmd(file, 4);

            if (cmd.reply.result) {
                throw new Error("main.npdm size result=0x" +
                Number(cmd.reply.result).toString(16));
            }

            const size = Number(read64(cmd.packet + BigInt(cmd.reply.data)));
            const bytes = readFileBytes(file, 0, Math.min(size, 32));
            return {title: RO_TITLE.toString(16), size,
                head: bytesToHex(bytes)};
        } finally {
            closeHandle(file);
        }
    } finally {
        if (owned) {
            closeHandle(fs);
        }
    }
}

function u32Bytes(value) {
    return [value & 0xff, (value >>> 8) & 0xff,
        (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

async function exportSmHandle(input, notifier, targetHandle) {
    if (!notifier || !targetHandle) {
        await stage("EXPORT: notifier or SM handle missing");
        return null;
    }

    const field = notifier.backend + 0x24;
    const before = u32Bytes(notifier.handle);
    const after = u32Bytes(targetHandle);
    let handle = 0;
    let swapped = false;
    let exported = null;
    let failure = null;
    let restoreFailure = null;
    try {
        handle = cloneObject(input.domainSession.handle, notifier.id);

        if (!handle) {
            throw new Error("could not clone notifier object");
        }

        await input.compareWriteFsMemory(field, before, after,
                                         "autoloader SM handle swap");
        swapped = true;
        const reply = ipcSimpleCmd(handle, 0);

        if (!reply || reply.result !== 0) {
            throw new Error("GetEventHandle failed result=0x" +
                Number(reply && reply.result || 0).toString(16));
        }

        await stage("EXPORT: GetEventHandle result=0x" +
            Number(reply.result || 0).toString(16) +
            " copies=" + (reply.copies || []).length +
            " moves=" + (reply.moves || []).length);
        const copy = (reply.copies && reply.copies.length === 1 &&
            (!reply.moves || reply.moves.length === 0)) ? reply.copies[0] : 0;

        if (!copy) {
            throw new Error("GetEventHandle did not copy exactly one handle");
        }

        exported = {handle: Number(copy), notifierHandle: handle,
            field, original: notifier.handle};
        await stage("EXPORT: FS SM handle=0x" + targetHandle.toString(16) +
            " exported=0x" + Number(copy).toString(16));
    } catch (error) {
        failure = error;
    } finally {
        if (swapped) {
            try {
                await input.compareWriteFsMemory(field, after, before,
                                                 "autoloader SM handle restore");
                await stage("EXPORT: notifier handle field restored");
            } catch (error) {
                restoreFailure = error;
                await stage("EXPORT: RESTORE FAILED: " +
                    (error && error.message ? error.message : error));
            }
        }

        if (handle) {
            closeHandle(handle);
        }
    }

    if (failure) {
        throw failure;
    }

    if (restoreFailure) {
        throw restoreFailure;
    }

    return exported;
}

async function probeFsSm(input) {
    const layout = input.domainLayout || {};
    const rootVptr = Number(layout.rootVptr || 0);
    const captureStart = Number(layout.captureStart || 0);
    const sdkFromCapture = captureStart ? captureStart + 0x500000 : 0;
    const sdkFromRoot = rootVptr ? rootVptr + CIV7_SDK_FROM_ROOT_VPTR : 0;
    await stage("FS SM: capture=0x" + captureStart.toString(16) +
        " sdkCapture=0x" + sdkFromCapture.toString(16) +
        " sdkRoot=0x" + sdkFromRoot.toString(16));

    if (!sdkFromCapture || !Number.isSafeInteger(sdkFromCapture) ||
        sdkFromCapture % 0x1000 !== 0) {
        throw new Error("no valid capture-derived SDK base");
    }

    const sdk = sdkFromCapture;

    if (sdkFromRoot && sdkFromRoot !== sdkFromCapture) {
        await stage("FS SM: root-derived base differs by 0x" +
            Math.abs(sdkFromRoot - sdkFromCapture).toString(16) +
            "; using capture-derived base");
    }

    const address = sdk + CIV7_SM_SERVICE_OFFSET;
    // Keep the first run read-only at the layout level. The previous attempt
    // read a candidate that was not proven mapped and wedged the console.
    // Enable this after the capture/root bases are confirmed on hardware.
    const ENABLE_FS_SM_READ = true;

    if (!ENABLE_FS_SM_READ) {
        await stage("FS SM: layout only; read deferred");
        return {sdk, address};
    }

    try {
        const bytes = await input.readFsMemory(address - 4, 16,
                                               "autoloader FS SM candidate");
        const handle = (Number(bytes[4]) | (Number(bytes[5]) << 8) |
            (Number(bytes[6]) << 16) | (Number(bytes[7]) << 24)) >>> 0;
        const guard = Number(bytes[8]) | (Number(bytes[9]) << 8) |
            (Number(bytes[10]) << 16) | (Number(bytes[11]) << 24);
        const flags = Number(bytes[12]) | (Number(bytes[13]) << 8);
        const selfBytes = await input.readFsMemory(address - 8, 8,
                                                   "autoloader FS SM self pointer");
        const self = readU64(selfBytes, 0);
        await stage("FS SM: sdk=0x" + sdk.toString(16) +
            " addr=0x" + address.toString(16) +
            " handle=0x" + handle.toString(16) +
            " guard=0x" + (guard >>> 0).toString(16) +
            " flags=0x" + flags.toString(16) + " self=0x" + self.toString(16));

        if (guard !== 0 || flags !== 0x101 ||
            handle < 0x8000 || handle >= 0x2000000 || self !== address) {
            throw new Error("FS SM session candidate is not initialized");
        }

        return {sdk, address, handle, guard, flags};
    } catch (error) {
        await stage("FS SM: read failed: " +
            (error && error.message ? error.message : error));
        throw error;
    }
}

async function openSdCard(domainSession) {
    const packet = allocPage(0x2000);
    const reply = sendDomainCmd(domainSession.handle, domainSession.rootObj,
                                OPEN_SD_CARD_FILESYSTEM, packet, null, 0);

    if (!reply.ok || reply.transport !== 0 || reply.result !== 0 ||
        reply.objCount !== 1) {
        throw new Error("OpenSdCardFileSystem failed: transport=" +
            Number(reply.transport || 0).toString(16) + " result=" +
            Number(reply.result || 0).toString(16) +
            " objects=" + reply.objCount);
    }

    const objects = readDomainObjects(packet, reply.objCount, 0);

    if (objects.length !== 1 || !objects[0]) {
        throw new Error("OpenSdCardFileSystem returned no filesystem object");
    }

    const handle = cloneObject(domainSession.handle, objects[0]);

    if (!handle) {
        throw new Error("Could not clone the SD filesystem object");
    }

    return handle;
}

function ensureDir(sd, path) {
    if (ipcGetEntryType(sd, path).error === 0) {
        return;
    }

    const result = ipcCreateDirectory(sd, path);

    if (result !== 0) {
        throw new Error("CreateDirectory " + path +
        " failed: 0x" + Number(result).toString(16));
    }
}

function writeMarker(sd, path, text) {
    const bytes = text.length;

    if (ipcGetEntryType(sd, path).error !== 0) {
        const created = ipcCreateFile(sd, path, bytes);

        if (created !== 0) {
            throw new Error("CreateFile " + path +
            " failed: 0x" + Number(created).toString(16));
        }
    }

    const data = allocPage(0x1000), packet = allocPage(0x2000);
    writeStr(data, text);

    if (!writeDirtyData(sd, path, bytes, data, packet)) {
        throw new Error("WriteFile " + path + " failed");
    }

    const commit = ipcCommit(sd);

    if (commit !== 0) {
        throw new Error("Commit SD failed: 0x" +
        Number(commit).toString(16));
    }
}

function hexByte(value) {
    return (value < 16 ? "0" : "") + value.toString(16);
}

function bytesToHex(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
        out += hexByte(Number(bytes[i]));
    }
    return out;
}

function parseHex(text) {
    if (!/^[0-9a-fA-F]*$/.test(text) || text.length % 2) {
        return null;
    }

    const out = [];
    for (let i = 0; i < text.length; i += 2) {
        out.push(parseInt(text.slice(i, i + 2), 16));
    }
    return out;
}

async function bridgeCommand(line, input, fsSm, notifier, extraCommands = {}) {
    const space = line.indexOf(" ");
    const verb = (space < 0 ? line : line.slice(0, space)).trim();
    const rest = space < 0 ? "" : line.slice(space + 1).trim();

    if (verb === "ping") {
        return "pong";
    }

    if (verb === "dev") {
        globalThis.__AUTOLOADER_DEV__ = rest.trim() === "on";
        return "OK dev=" + (globalThis.__AUTOLOADER_DEV__ ? "on" : "off");
    }

    if (!DEV_MODE()) {
        return "ERR dev mode off; send dev on";
    }

    if (typeof extraCommands[verb] === "function") {
        return await extraCommands[verb](input, rest);
    }

    if (verb === "read") {
        const parts = rest.split(/\s+/);
        const address = parseInt(parts[0], 16);
        const length = parseInt(parts[1] || "16", 16);

        if (!Number.isSafeInteger(address) || !Number.isInteger(length) ||
            length <= 0 || length > 0x400) {
            return "ERR bad read arguments";
        }

        return bytesToHex(readCoreBytes(address, length));
    }

    if (verb === "write") {
        const parts = rest.split(/\s+/);
        const address = parseInt(parts[0], 16);
        const bytes = parseHex(parts[1] || "");

        if (!Number.isSafeInteger(address) || !bytes || !bytes.length ||
            bytes.length > 0x400) {
            return "ERR bad write arguments";
        }

        await input.writeFsMemoryUnverified(address, bytes,
                                            "bridge write 0x" + address.toString(16));
        return "OK";
    }

    if (verb === "export") {
        const handle = parseInt(rest, 16);

        if (!Number.isSafeInteger(handle) || !notifier) {
            return "ERR bad export arguments or no notifier";
        }

        const result = await exportSmHandle(input, notifier, handle);

        if (!result || !result.handle) {
            return "ERR export failed";
        }

        globalThis.__AUTOLOADER_EXPORTED_SM = result.handle;
        return "OK exported=0x" + Number(result.handle).toString(16);
    }

    if (verb === "eval") {
        try {
            // oxlint-disable-next-line no-eval -- the debug shell evaluates its argument
            const value = await eval(rest);
            return "OK " + String(value);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "pmshell" || verb === "pmdmnt") {
        try {
            const parts = rest.trim().split(/\s+/).filter(Boolean);
            const cmd = parseInt(parts[0], 10);
            const inputBytes = parts[1] ? parseHex(parts[1]) : [];

            if (!Number.isInteger(cmd) || cmd < 0 || !inputBytes) {
                return "ERR bad command arguments";
            }

            const handle = verb === "pmshell"
                ? globalThis.__AUTOLOADER_PM_SHELL
                : globalThis.__AUTOLOADER_PM_DMNT;

            if (!handle) {
                return "ERR no " + verb + " handle";
            }

            const reply = pmShellPacket(handle, cmd, inputBytes);
            await stage(verb.toUpperCase() + ": cmd=" + cmd +
                " transport=0x" + reply.transport.toString(16) +
                " result=0x" + Number(reply.result).toString(16) +
                " data=" + reply.data);
            return "OK t=0x" + reply.transport.toString(16) +
                " r=0x" + Number(reply.result).toString(16) +
                " d=" + reply.data;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "smget") {
        try {
            const name = rest.trim();

            if (!/^[a-z0-9:-]{1,8}$/.test(name)) {
                return "ERR bad service name";
            }

            if (globalThis.__SM_WORKER) {
                return "ERR sm worker already active";
            }

            const sm = globalThis.__AUTOLOADER_EXPORTED_SM;

            if (!sm) {
                return "ERR no exported SM";
            }

            const packet = allocPage(0x1000);
            for (let i = 0n; i < 0x100n; i += 8n) {
                write64(packet + i, 0n);
            }
            write32(packet, 0x11n);
            write32(packet + 4n, 2n);
            for (let i = 0; i < name.length; i++) {
                write8(packet + 8n + BigInt(i), BigInt(name.charCodeAt(i)));
            }
            const scheduling = borrowThreadScheduling();

            if (!scheduling) {
                return "ERR no thread scheduling";
            }

            const frame = buildRawFrame([{fn: IPC_SEND_DISPATCHER,
                args: [BigInt(sm), packet, 0x1000n, 0n]}]);
            const worker = launchRawWorker(frame.frame, scheduling);

            if (worker.rc !== 0) {
                return "ERR worker create failed 0x" +
                worker.rc.toString(16);
            }

            globalThis.__SM_WORKER = {packet, worker, name};
            await stage("SMGET: " + name + " worker=0x" +
                worker.handle.toString(16));
            return "OK worker=0x" + worker.handle.toString(16);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "smstate") {
        try {
            const state = globalThis.__SM_WORKER;

            if (!state) {
                return "ERR no sm worker";
            }

            const exit = waitRawThread(state.worker.handle, 1n);

            if (exit !== 0) {
                return "PENDING exit=0x" +
                Number(exit).toString(16);
            }

            const _first = cu32(state.packet);
            const second = cu32(state.packet + 4n);
            let at = 8;
            const copies = [], moves = [];

            if (second >>> 31) {
                const special = cu32(state.packet + BigInt(at)); at += 4;

                if (special & 1) {
                    at += 8;
                }

                const nc = (special >>> 1) & 15;
                const nm = (special >>> 5) & 15;
                for (let i = 0; i < nc; i++) {
                    copies.push(cu32(state.packet + BigInt(at))); at += 4;
                }
                for (let i = 0; i < nm; i++) {
                    moves.push(cu32(state.packet + BigInt(at))); at += 4;
                }
            }

            const result = cu32(state.packet + BigInt(at));
            const handle = moves[0] || copies[0] || 0;

            if (handle) {
                globalThis.__AUTOLOADER_RO_SERVICE = handle;
            }

            await stage("SMGET: " + state.name + " result=0x" +
                result.toString(16) + " handle=0x" + handle.toString(16));
            closeRawThread(state.worker.handle);
            delete globalThis.__SM_WORKER;
            return "DONE result=0x" + result.toString(16) +
                " handle=0x" + handle.toString(16);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "notifieraddr") {
        try {
            const notifier = globalThis.__AUTOLOADER_CTX &&
                globalThis.__AUTOLOADER_CTX.notifier;

            if (!notifier) {
                return "ERR no notifier";
            }

            const head = await input.readFsMemory(notifier.object, 8,
                                                  "notifier vptr");
            const vptr = readU64(head, 0);
            const targetBytes = await input.readFsMemory(Number(vptr) + 0x20, 8,
                                                         "notifier target");
            const target = readU64(targetBytes, 0);
            globalThis.__AUTOLOADER_NOTIFIER_TARGET = target;
            await stage("NOTIFIERADDR: object=0x" +
                notifier.object.toString(16) + " vptr=0x" +
                vptr.toString(16) + " target=0x" + target.toString(16));
            return "OK vptr=0x" + vptr.toString(16) +
                " target=0x" + target.toString(16);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "fsinfo") {
        const pid = globalThis.__AUTOLOADER_FS_PID || 0;
        const target = globalThis.__AUTOLOADER_NOTIFIER_TARGET || 0n;
        return "OK pid=" + pid + " target=0x" + target.toString(16);
    }

    if (verb === "fsread") {
        try {
            const pid = globalThis.__AUTOLOADER_FS_PID;
            const target = globalThis.__AUTOLOADER_NOTIFIER_TARGET;

            if (!pid) {
                return "ERR no fs pid; run rocmd 524f0010 then rostate";
            }

            if (!target) {
                return "ERR no target; run notifieraddr";
            }

            const length = parseInt(rest.trim() || "10", 16);

            if (!Number.isInteger(length) || length <= 0 || length > 0x100) {
                return "ERR bad length";
            }

            const handle = startRoCommand(input, 0x524f0011,
                                          [pid, target, length, 0]);
            await stage("FSREAD: pid=" + pid + " target=0x" +
                target.toString(16) + " len=0x" + length.toString(16) +
                " worker=0x" + handle.toString(16));
            return "OK worker=0x" + handle.toString(16);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "fspatch" || verb === "fsrestore") {
        try {
            const pid = globalThis.__AUTOLOADER_FS_PID;
            const target = globalThis.__AUTOLOADER_NOTIFIER_TARGET;

            if (!pid) {
                return "ERR no fs pid; run rocmd 524f0010 then rostate";
            }

            if (!target) {
                return "ERR no target; run notifieraddr";
            }

            const nonce = parseInt(rest.trim() || "1fe", 16);

            if (!Number.isInteger(nonce) || nonce < 0 || nonce > 0xffffffff) {
                return "ERR bad nonce";
            }

            let original = [0xd10083ffd503237fn, 0x910043fda9017bfdn];
            const captured = globalThis.__AUTOLOADER_FS_CODE;

            if (captured && captured.length >= 16) {
                original = [];
                for (let i = 0; i < 16; i += 8) {
                    let word = 0n;
                    for (let j = 7; j >= 0; j--) {
                        word = (word << 8n) | BigInt(captured[i + j]);
                    }
                    original.push(word);
                }
            }

            const code = roReturnCode(nonce);
            const expected = verb === "fspatch" ? original : code;
            const replacement = verb === "fspatch" ? code : original;
            const handle = startRoCommand(input, 0x524f0014,
                                          [pid, target, 16, 0, ...expected, ...replacement]);
            await stage((verb === "fspatch" ? "FSPATCH" : "FSRESTORE") +
                ": pid=" + pid + " target=0x" + target.toString(16) +
                " nonce=0x" + nonce.toString(16) + " worker=0x" +
                handle.toString(16));
            return "OK worker=0x" + handle.toString(16);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "rocmd") {
        try {
            const parts = rest.trim().split(/\s+/).filter(Boolean);
            const cmd = parseInt(parts[0], 16);

            if (!Number.isInteger(cmd)) {
                return "ERR bad command";
            }

            const service = globalThis.__AUTOLOADER_RO_SERVICE;
            const proc = globalThis.__AUTOLOADER_FS_PROC;

            if (!service) {
                return "ERR no ro service; run smget ro:dmnt";
            }

            if (!proc) {
                return "ERR no fs process handle";
            }

            if (globalThis.__RO_WORKER) {
                return "ERR ro worker already active";
            }

            const count = Math.min(parts.length - 1, 12);
            const values = [];
            for (let i = 0; i < count; i++) {
                try {
                    values.push(BigInt("0x" + parts[i + 1]));
                } catch{
                    return "ERR bad value " + parts[i + 1];
                }
            }
            const raw = 8 + count * 2;
            const packet = allocPage(0x2000);
            prepPacket(packet, 4, 0x80000000 | raw, []);
            write32(packet + 8n, 3n);
            write64(packet + 12n, 0n);
            write32(packet + 20n, BigInt(proc));
            write32(packet + 0x20n, 0x49434653n);
            write32(packet + 0x28n, BigInt(cmd));
            for (let i = 0; i < 8; i++) {
                write64(packet + 0x30n + BigInt(i * 8), 0n);
            }
            for (let i = 0; i < count; i++) {
                write64(packet + 0x30n + BigInt(i * 8),
                        BigInt(values[i]));
            }
            const scheduling = borrowThreadScheduling();

            if (!scheduling) {
                return "ERR no thread scheduling";
            }

            // The reference Client uses the SDK send wrapper with
            // (buffer, size, handle), not the heap-buffer dispatcher.
            const frame = buildRawFrame([{fn: BigInt(sdkBase()) + 0x168c54n,
                args: [packet, 0x1000n, BigInt(service)]}]);
            const worker = launchRawWorker(frame.frame, scheduling);

            if (worker.rc !== 0) {
                return "ERR worker create failed 0x" +
                worker.rc.toString(16);
            }

            globalThis.__RO_WORKER = {packet, worker, cmd, frame, values};
            await stage("ROCMD: cmd=0x" + cmd.toString(16) +
                " worker=0x" + worker.handle.toString(16));
            return "OK worker=0x" + worker.handle.toString(16);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "rostate") {
        try {
            const state = globalThis.__RO_WORKER;

            if (!state) {
                return "ERR no ro worker";
            }

            const exit = waitRawThread(state.worker.handle, 1n);

            if (exit !== 0) {
                return "PENDING exit=0x" +
                Number(exit).toString(16);
            }

            const transport = Number(read64(state.frame.frame + 0x800n));
            const magic = cu32(state.packet + 0x20n);
            const result = cu32(state.packet + 0x28n);
            const values = [];
            for (let i = 0; i < 10; i++) {
                values.push(read64(state.packet + 0x30n + BigInt(i * 8)));
            }
            let data = "";

            if (state.cmd === 0x524f0011) {
                const length = Math.min(Number(state.values[2]) || 0, 0x100);
                const bytes = [];
                for (let i = 0; i < length; i++) {
                    bytes.push(Number(cu8(state.packet + 0x68n + BigInt(i))));
                }
                data = " data=" + bytesToHex(bytes);

                if (length >= 16) {
                    globalThis.__AUTOLOADER_FS_CODE = bytes.slice(0, 16);
                }
            }

            if (state.cmd === 0x524f0010 && values.length &&
                Number(values[0]) > 0 && Number(values[0]) < 0x10000) {
                globalThis.__AUTOLOADER_FS_PID = Number(values[0]);
                data += " fsPid=" + globalThis.__AUTOLOADER_FS_PID;
            }

            await stage("ROCMD: cmd=0x" + state.cmd.toString(16) +
                " transport=0x" + transport.toString(16) +
                " magic=0x" + magic.toString(16) +
                " result=0x" + result.toString(16) +
                " values=" + values.map(v => v.toString(16)).join(",") +
                data);
            closeRawThread(state.worker.handle);
            delete globalThis.__RO_WORKER;
            return "DONE transport=0x" + transport.toString(16) +
                " magic=0x" + magic.toString(16) +
                " result=0x" + result.toString(16) + data;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "pmstart" || verb === "pmterm") {
        try {
            const pid = parseInt(rest, 10);

            if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff) {
                return "ERR bad pid";
            }

            const handle = verb === "pmstart"
                ? globalThis.__AUTOLOADER_PM_DMNT
                : globalThis.__AUTOLOADER_PM_SHELL;

            if (!handle) {
                return "ERR no " + verb + " handle";
            }

            if (globalThis.__PM_WORKER) {
                return "ERR pm worker already active";
            }

            const packet = allocPage(0x2000);
            prepPacket(packet, 4, 14, [[16, 0x49434653], [24, 1]]);
            write64(packet + 0x20n, BigInt(pid));
            const scheduling = borrowThreadScheduling();

            if (!scheduling) {
                return "ERR no thread scheduling";
            }

            const frame = buildRawFrame([{fn: IPC_SEND_DISPATCHER,
                args: [BigInt(handle), packet, 0x1000n, 0n]}]);
            const worker = launchRawWorker(frame.frame, scheduling);

            if (worker.rc !== 0) {
                return "ERR worker create failed 0x" +
                worker.rc.toString(16);
            }

            globalThis.__PM_WORKER = {packet, worker, pid, verb};
            await stage("PMWORK: " + verb + " pid=" + pid +
                " worker=0x" + worker.handle.toString(16));
            return "OK worker=0x" + worker.handle.toString(16) +
                " pid=" + pid;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "pmstate") {
        try {
            const state = globalThis.__PM_WORKER;

            if (!state) {
                return "ERR no pm worker";
            }

            const exit = waitRawThread(state.worker.handle, 1n);

            if (exit !== 0) {
                return "PENDING exit=0x" + Number(exit).toString(16) +
                    " pid=" + state.pid;
            }

            const reply = cmifReply(state.packet);
            const result = Number(reply.result) >>> 0;
            await stage("PMWORK: " + state.verb + " pid=" + state.pid +
                " result=0x" + result.toString(16) +
                " magic=0x" + Number(read32(state.packet +
                    BigInt(reply.at))).toString(16));
            closeRawThread(state.worker.handle);
            delete globalThis.__PM_WORKER;
            return "DONE result=0x" + result.toString(16) +
                " pid=" + state.pid;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "pmcancel") {
        const state = globalThis.__PM_WORKER;

        if (!state) {
            return "OK no pm worker";
        }

        cancelThread(state.worker.handle);
        closeRawThread(state.worker.handle);
        delete globalThis.__PM_WORKER;
        await stage("PMWORK: cancelled");
        return "OK cancelled";
    }

    if (verb === "ringinfo") {
        try {
            const info = await readRingInfo();
            await stage("RING: manager=0x" + info.manager.toString(16) +
                " sentinel=0x" + info.sentinel.toString(16) +
                " nodes=" + info.nodes.length);
            for (const node of info.nodes) {
                await stage("RING: node=0x" + node.node.toString(16) +
                    " state=" + node.state +
                    " size=0x" + node.size.toString(16) +
                    " arg=0x" + node.argument.toString(16) +
                    " entry=0x" + node.entry.toString(16) +
                    " handle=0x" + node.handle.toString(16) +
                    " id=0x" + node.id.toString(16));
            }
            return "OK manager=0x" + info.manager.toString(16) +
                " nodes=" + info.nodes.length;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "slotinfo") {
        try {
            const index = parseInt(rest.trim() || "0", 10);

            if (!Number.isInteger(index) || index < 0 || index > 15) {
                return "ERR bad slot chunk";
            }

            const info = await readSlotChunk(input, index);
            await stage("SLOT: chunk=" + index + " base=0x" +
                info.slots.toString(16) + " rows=" + info.rows.length);
            for (const row of info.rows) {
                await stage("SLOT: row 0x" + row.address.toString(16) +
                    " domain=0x" + row.domain.toString(16) +
                    " parent=0x" + row.parent.toString(16) +
                    " wait=0x" + row.wait.toString(16) +
                    " recv=0x" + row.receive.toString(16) +
                    " state=" + row.state +
                    " request=0x" + row.request.toString(16) +
                    " cap=0x" + row.capacity.toString(16));
            }
            return "OK chunk=" + index + " rows=" + info.rows.length;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "codecore") {
        try {
            const parts = rest.trim().split(/\s+/).filter(Boolean);
            const offset = parseInt(parts[0], 16);
            const length = parseInt(parts[1] || "40", 16);

            if (!Number.isInteger(offset) || !Number.isInteger(length) ||
                length <= 0 || length > 0x100) {
                return "ERR bad codecore arguments";
            }

            const bytes = [];
            for (let i = 0; i < length; i++) {
                bytes.push(Number(read8(BigInt(Number(sdkBase()) + offset + i))));
            }
            return "OK " + bytesToHex(bytes);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "corepeek") {
        try {
            const parts = rest.trim().split(/\s+/).filter(Boolean);
            const address = parseInt(parts[0], 16);
            const length = parseInt(parts[1] || "40", 16);

            if (!Number.isSafeInteger(address) || !Number.isInteger(length) ||
                length <= 0 || length > 0x100) {
                return "ERR bad corepeek arguments";
            }

            return "OK " + bytesToHex(readCoreBytes(address, length));
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "newevent") {
        try {
            const notifier = globalThis.__AUTOLOADER_CTX.notifier;

            if (!notifier || !notifier.eventWrite) {
                return "ERR no exported event write";
            }

            const sig = signalEvent(notifier.eventWrite);
            const clr = clearEvent(notifier.eventWrite);
            await stage("EVENTTEST: write=0x" +
                notifier.eventWrite.toString(16) +
                " sig=0x" + sig.toString(16) +
                " clear=0x" + clr.toString(16));
            return "OK sig=0x" + sig.toString(16) +
                " clear=0x" + clr.toString(16) +
                " write=0x" + notifier.eventWrite.toString(16);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "domainlistcore") {
        try {
            const info = await readGateInfo(input);
            const rows = domainEntriesCore(info.targetDomain);
            return "OK rows=" + rows.length + " " + rows.map(r =>
                "0x" + r.object.toString(16) + "/m0x" +
                r.metadata.toString(16)).join(",");
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "domainlistnative") {
        try {
            const info = await readGateInfo(input);
            const rows = domainEntriesNative(info.targetDomain);
            return "OK rows=" + rows.length + " " + rows.map(r =>
                "0x" + r.object.toString(16) + "/m0x" +
                r.metadata.toString(16)).join(",");
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "domainscan") {
        try {
            const info = await readGateInfo(input);
            const rows = await domainEntries(input, info.targetDomain);
            await stage("DOMAIN: target=0x" + info.targetDomain.toString(16) +
                " rows=" + rows.length + " " + rows.map(r =>
                "0x" + r.object.toString(16) + "/m0x" +
                    r.metadata.toString(16)).join(","));
            return "OK rows=" + rows.length;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "reqpeek") {
        try {
            const info = await readGateInfo(input);
            const bytes = await input.readFsMemory(info.row.request, 0x100,
                                                   "gate request peek");
            return "OK " + bytesToHex(bytes);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "mountdump") {
        try {
            const info = await readGateInfo(input);
            const rows = await domainEntries(input, info.targetDomain);
            const donor = await captureDonor(input);
            const text = rows.map(r => {
                const id = Math.floor((r.entry - Number(input.domainLayout.table)) / 0x30) + 1;
                return "#" + id + " obj=0x" + r.object.toString(16) +
                    " entry=0x" + r.entry.toString(16) +
                    " meta=0x" + r.metadata.toString(16);
            }).join(" | ");
            await stage("MOUNTDUMP: target=0x" +
                info.targetDomain.toString(16) + " targetObj=0x" +
                info.targetObject.toString(16) + " donor=0x" +
                donor.object.toString(16) + " donorMeta=0x" +
                donor.metadata.toString(16) + " rows=" + rows.length +
                " " + text);
            return "OK rows=" + rows.length + " " + text;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "launch" || verb === "launchstart") {
        try {
            return await launchStart(input);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "launchloop" || verb === "eventlaunch") {
        try {
            const parts = rest.trim().split(/\s+/).filter(Boolean);
            const wanted = parts.length ? parseInt(parts[0], 10) : 2;

            if (!Number.isInteger(wanted) || wanted < 0 || wanted > 3) {
                return "ERR mount must be 0..3";
            }

            return await launchLoop(input, wanted);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "launchstate") {
        try {
            const L = globalThis.__LAUNCH;

            if (!L) {
                return "ERR no launch";
            }

            const info = await readGateInfo(input);
            const magic = cu32(L.packet + 0x10n);
            const result = cu32(L.packet + 0x18n);
            const pid = cu64(L.packet + 0x20n);
            await stage("STATE: magic=0x" + magic.toString(16) +
                " result=0x" + result.toString(16) +
                " pid=" + pid +
                " rowState=" + info.row.state +
                " wait=0x" + info.row.wait.toString(16));
            return "OK magic=0x" + magic.toString(16) +
                " result=0x" + result.toString(16) +
                " pid=" + pid + " state=" + info.row.state;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "launchrows") {
        try {
            const L = globalThis.__LAUNCH;

            if (!L) {
                return "ERR no launch";
            }

            const rows = await domainEntries(input, L.gate.targetDomain);
            await stage("ROWS: n=" + rows.length + " " + rows.map(r =>
                "0x" + r.object.toString(16) + "/0x" +
                r.metadata.toString(16)).join(","));
            return "OK rows=" + rows.length;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "abort") {
        const L = globalThis.__LAUNCH;

        if (!L) {
            return "OK no launch";
        }

        try {
            clearEvent(L.event.write);
        } catch{}
        try {
            await input.writeFsMemoryUnverified(L.row.address + 0x30,
                                                u32Array(L.originalWait), "gate abort restore");
        } catch{}
        try {
            signalEvent(L.event.write); clearEvent(L.event.write);
        } catch{}
        try {
            closeRawThread(L.worker.handle);
        } catch{}
        delete globalThis.__LAUNCH;
        delete globalThis.__GATE;
        await stage("ABORT: gate restored");
        return "OK aborted";
    }

    if (verb === "launchfinish") {
        try {
            return await launchFinish(input);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "gatepark") {
        try {
            const gate = await gatePark(input);
            await stage("GATE: parked row=0x" + gate.row.address.toString(16) +
                " wait=0x" + gate.row.wait.toString(16) +
                " park=0x" + gate.pool[0].handle.toString(16) +
                " pool=" + gate.pool.map(t => "0x" + t.handle.toString(16)).join(","));
            return "OK row=0x" + gate.row.address.toString(16) +
                " park=0x" + gate.pool[0].handle.toString(16) +
                " pool=" + gate.pool.length;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "gateunpark") {
        try {
            const result = await gateUnpark(input);
            return "OK parked=" + result.parked;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "gatestep") {
        try {
            const result = await gateStep(input);
            return "OK len=" + result.hex.length + " hex=" + result.hex;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "gateinfo") {
        try {
            const info = await readGateInfo(input);
            await stage("GATE: row=0x" + info.row.address.toString(16) +
                " domain=0x" + info.targetDomain.toString(16) +
                " parent=0x" + info.row.parent.toString(16) +
                " wait=0x" + info.row.wait.toString(16) +
                " state=" + info.row.state +
                " request=0x" + info.row.request.toString(16) +
                " pool=" + info.pool.map(t => "0x" + t.handle.toString(16)).join(","));
            return "OK row=0x" + info.row.address.toString(16) +
                " pool=" + info.pool.length;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "waiterowner") {
        try {
            const info = await readGateInfo(input);
            const owners = await findGateOwner(input, info);
            await stage("OWNER: row=0x" + info.row.address.toString(16) +
                " parent=0x" + info.row.parent.toString(16) +
                " hits=" + owners.length);
            for (const hit of owners) {
                await stage("OWNER: handle=0x" + hit.node.handle.toString(16) +
                    " node=0x" + hit.node.node.toString(16) +
                    " off=0x" + hit.offset.toString(16) +
                    " value=0x" + hit.value.toString(16));
            }
            return "OK hits=" + owners.length + " " + owners.map(o =>
                "0x" + o.node.handle.toString(16)).join(",");
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "saveinfo") {
        let save = input.savedHandle;
        let openedMount = 0;
        try {
            if (!save) {
                const mount = openMount("save");

                if (!mount || !mount.handle) {
                    return "ERR no save mount";
                }

                save = mount.handle;
                openedMount = save;
            }

            const list = ipcListDirectory(save, "/", 3);
            const names = list.entries.slice(0, 20).map(e =>
                e.name + ":" + e.type + ":" + e.size);
            await stage("SAVE: error=" + list.error + " entries=" +
                list.entries.length + " free=" + ipcFreeSpace(save, "/").bytes);
            return "OK entries=" + list.entries.length + " " + names.join(" ");
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        } finally {
            if (openedMount) {
                closeHandle(openedMount);
            }
        }
    }

    if (verb === "donorclean") {
        let save = input.savedHandle;
        let openedMount = 0;
        try {
            if (!save) {
                const mount = openMount("save");

                if (!mount || !mount.handle) {
                    return "ERR no save mount";
                }

                save = mount.handle;
                openedMount = save;
            }

            for (const path of ["/main.npdm", "/main"]) {
                if (ipcGetEntryType(save, path).error === 0) {
                    const removed = ipcDeleteFile(save, path);
                    await stage("DONOR: delete " + path + " result=0x" +
                        Number(removed).toString(16));
                }
            }
            const commit = ipcCommit(save);
            return "OK commit=0x" + Number(commit).toString(16);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        } finally {
            if (openedMount) {
                closeHandle(openedMount);
            }
        }
    }

    if (verb === "donor") {
        let sd = 0;
        try {
            sd = await openSdCard(input.domainSession);
            return await stageRoDonorPackage(input, sd);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        } finally {
            if (sd) {
                closeHandle(sd);
            }
        }
    }

    if (verb === "loader") {
        try {
            const handle = await cloneLoaderRoot(input);
            globalThis.__AUTOLOADER_LOADER = handle;
            return "OK loader=0x" + Number(handle).toString(16);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "code") {
        try {
            const args = rest.trim().split(/\s+/).filter(Boolean).map(s => parseInt(s, 16));
            const offset = Number.isInteger(args[0]) ? args[0] : 0;
            const size = Number.isInteger(args[1]) && args[1] > 0 && args[1] <= 0x400 ? args[1] : 0x40;
            const bytes = await readSdkBytes(input, offset, size);
            const out = [];
            for (let i = 0; i < bytes.length; i++) {
                out.push(Number(bytes[i] || 0));
            }
            return "OK sdk=0x" + sdkBase().toString(16) + " off=0x" + offset.toString(16) +
                " hex=" + bytesToHex(out);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "scan") {
        try {
            const args = rest.trim().split(/\s+/).filter(Boolean);
            const offset = args[0] ? parseInt(args[0], 16) : 0;
            const length = args[1] ? parseInt(args[1], 16) : 0x600000;
            const pattern = args[2] || "40d03bd5c0035fd6";
            const hits = await scanSdk(input, offset, length, pattern);
            return "OK sdk=0x" + sdkBase().toString(16) + " hits=" + hits.length +
                " " + hits.map(h => "0x" + h.offset.toString(16) + ":" + h.hex).join(" ");
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "tlsptr") {
        try {
            const arg = rest.trim();
            const offset = arg ? parseInt(arg, 16) : 0x13F320;
            await stage("TLS: getTls call off=0x" + offset.toString(16));
            const value = BigInt(call_rop(BigInt(sdkBase()) + BigInt(offset)));
            await stage("TLS: getTls returned 0x" + value.toString(16));
            return "OK offset=0x" + offset.toString(16) +
                " value=0x" + value.toString(16);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "tls") {
        try {
            const diag = tlsDiagnostic();
            return "OK tls=0x" + diag.tls.toString(16) + " head=" + diag.bytes;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "tlscode") {
        try {
            const args = rest.trim().split(/\s+/).filter(Boolean).map(Number);
            const word1 = Number.isInteger(args[0]) ? args[0] : 12;
            const version = Number.isInteger(args[1]) ? args[1] : 1;

            if (!globalThis.__AUTOLOADER_LOADER) {
                globalThis.__AUTOLOADER_LOADER = await cloneLoaderRoot(input);
            }

            const probe = codeFsProbeTls(globalThis.__AUTOLOADER_LOADER,
                                         word1, version);
            return "OK tls=0x" + probe.tls.toString(16) +
                " w1=" + word1 + " v=" + version +
                " transport=0x" + probe.transport.toString(16) +
                " magic=0x" + probe.magic.toString(16) +
                " result=0x" + Number(probe.result).toString(16) +
                " moves=" + probe.moves.length +
                " copies=" + probe.copies.length +
                " bytes=" + probe.bytes;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "ldrprobe") {
        try {
            if (!globalThis.__AUTOLOADER_LOADER) {
                globalThis.__AUTOLOADER_LOADER = await cloneLoaderRoot(input);
            }

            const handle = globalThis.__AUTOLOADER_LOADER;
            const probe = probeLoaderSession(handle);
            return "OK handle=0x" + Number(handle).toString(16) +
                " transport=0x" + probe.transport.toString(16) +
                " magic=0x" + probe.magic.toString(16) +
                " result=0x" + Number(probe.result).toString(16) +
                " moves=" + probe.moves.length +
                " copies=" + probe.copies.length +
                " bytes=" + probe.bytes;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "ldrdirect") {
        try {
            const target = await findLoaderRoot(input);
            const fs = await openCodeFsInDomain(input, target);
            globalThis.__AUTOLOADER_CODEFS = fs;
            return "OK direct fs=0x" + Number(fs).toString(16);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "ldrdomain") {
        try {
            if (!globalThis.__AUTOLOADER_LOADER) {
                globalThis.__AUTOLOADER_LOADER = await cloneLoaderRoot(input);
            }

            const id = openCodeFsOnLoaderDomain(globalThis.__AUTOLOADER_LOADER);
            return "OK object=" + id;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "codeinfo") {
        try {
            const info = codeInfo(input);
            return "OK title=" + info.title + " npdmSize=" + info.size +
                " head=" + info.head;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "sdls") {
        try {
            const sd = globalThis.__AUTOLOADER_SD ||
                await openSdCard(input.domainSession);
            const path = rest.trim() || "/";
            const list = ipcListDirectory(sd, path, 3);
            const text = list.entries.map(e =>
                e.name + (e.type === 2 ? "/" : "") + ":" + e.size).join(",");
            await stage("SDLS: " + path + " error=" + list.error +
                " entries=" + list.entries.length + " " + text);
            return "OK error=" + list.error + " entries=" +
                list.entries.length + " " + text;
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }



    if (verb === "exportfs") {
        try {
            if (globalThis.__AUTOLOADER_FS_PROC) {
                return "OK fsProc=0x" +
                    globalThis.__AUTOLOADER_FS_PROC.toString(16);
            }

            const result = await exportSmHandle(input, notifier, 0xffff8001);

            if (!result || !result.handle) {
                return "ERR export failed";
            }

            globalThis.__AUTOLOADER_FS_PROC = result.handle;
            await stage("EXPORTFS: fs KProcess handle=0x" +
                result.handle.toString(16));
            return "OK fsProc=0x" + result.handle.toString(16);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "roinfo") {
        try {
            const sm = globalThis.__AUTOLOADER_EXPORTED_SM;
            const proc = globalThis.__AUTOLOADER_FS_PROC;

            if (!sm) {
                return "ERR no exported SM";
            }

            if (!proc) {
                return "ERR no fs process handle; run exportfs";
            }

            let svc = 0, name = "";
            for (const candidate of ["ro:1", "ro:dmnt", "ro:2", "ro:dmn2"]) {
                svc = openSmService(sm, candidate);

                if (svc) {
                    name = candidate; break;
                }
            }

            if (!svc) {
                return "ERR ro service open failed";
            }

            const p = allocPage(0x2000);
            prepPacket(p, 4, 0x8000000C, []);
            write32(p + 8n, 2n);
            write32(p + 12n, BigInt(proc));
            write32(p + 0x10n, 0x49434653n);
            write32(p + 0x18n, 0x524f0010n);
            write64(p + 0x20n, 0n);
            write64(p + 0x28n, 0n);
            write64(p + 0x30n, 0n);
            write64(p + 0x38n, 0n);
            const t = Number(sendIPC(svc, p)) >>> 0;
            const magic = cu32(p + 0x20n);
            const result = cu32(p + 0x28n);
            const pid = cu64(p + 0x30n);
            const program = cu64(p + 0x38n);
            await stage("ROINFO: svc=" + name + " t=0x" + t.toString(16) +
                " magic=0x" + magic.toString(16) +
                " result=0x" + result.toString(16) +
                " pid=" + pid + " program=0x" + program.toString(16));
            closeHandle(svc);
            return "OK svc=" + name + " magic=0x" + magic.toString(16) +
                " result=0x" + result.toString(16) +
                " pid=" + pid + " program=0x" + program.toString(16);
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "closehandle") {
        const handle = parseInt(rest, 16);

        if (!Number.isInteger(handle) || handle <= 0) {
            return "ERR bad handle";
        }

        const result = closeHandle(handle);
        return "OK result=0x" + Number(result).toString(16);
    }

    if (verb === "waitzero") {
        const handle = parseInt(rest, 16);

        if (!Number.isInteger(handle) || handle <= 0) {
            return "ERR bad handle";
        }

        const result = waitRawThread(handle, 1n);
        return "OK result=0x" + Number(result).toString(16);
    }

    if (verb === "eventsignal") {
        const handle = parseInt(rest, 16);

        if (!Number.isInteger(handle) || handle <= 0) {
            return "ERR bad handle";
        }

        const result = signalEvent(handle);
        return "OK result=0x" + Number(result).toString(16);
    }

    if (verb === "eventclear") {
        const handle = parseInt(rest, 16);

        if (!Number.isInteger(handle) || handle <= 0) {
            return "ERR bad handle";
        }

        const result = clearEvent(handle);
        return "OK result=0x" + Number(result).toString(16);
    }



    if (verb === "sysinfo") {
        try {
            const types = [[6, "memTotal"], [7, "memUsed"],
                [16, "sysTotal"], [17, "sysUsed"],
                [24, "freeThreads"], [36, "asSize"]];
            const out = allocPage(8);
            const values = [];
            for (const [type, name] of types) {
                write64(out, 0n);
                call_rop(sdkBase() + 0x168ca4n, out, BigInt(type),
                         0xffff8001n, 0n);
                values.push(name + "=" + read64(out).toString());
            }
            await stage("SYSINFO: " + values.join(" "));
            return "OK " + values.join(" ");
        } catch (error) {
            return "ERR " + (error && error.message ? error.message : error);
        }
    }

    if (verb === "quit") {
        return null;
    }

    if (verb === "info") {
        return "fsSm=0x" + (fsSm ? fsSm.handle.toString(16) : "?") +
            " notifier=" + (notifier ? notifier.id : "?");
    }

    return "ERR unknown command";
}

function openSmService(handle, name) {
    try {
        const packet = allocPage(0x2000);
        prepPacket(packet, 0x11, 2, []);
        for (let i = 0; i < name.length && i < 8; i++) {
            write8(packet + 8n + BigInt(i), BigInt(name.charCodeAt(i)));
        }
        const transport = Number(sendIPC(handle, packet)) >>> 0;

        if (transport) {
            throw new Error("transport=0x" + transport.toString(16));
        }

        const special = Number(read32(packet + 8n)) >>> 0;
        const copies = (special >>> 1) & 15;
        const moves = (special >>> 5) & 15;
        const at = 12;
        const handles = [];
        for (let i = 0; i < copies + moves; i++) {
            handles.push(Number(read32(packet + BigInt(at + i * 4))) >>> 0);
        }
        const result = Number(read32(packet + BigInt(at + (copies + moves) * 4))) >>> 0;

        if (result || !moves) {
            throw new Error("result=0x" + result.toString(16) +
            " copies=" + copies + " moves=" + moves);
        }

        return handles[copies] || 0;
    } catch (error) {
        stage("SM: " + name + " failed: " +
            (error && error.message ? error.message : error));
        return 0;
    }
}

async function runBridge(input, fsSm, notifier, extraCommands = {}) {
    globalThis.__AUTOLOADER_CTX = {input, fsSm, notifier, core: coreRuntime};
    const peerText = globalThis.__AUTOLOADER_PEER_IP;

    if (!peerText) {
        await stage("BRIDGE: no peer IP; bridge disabled");
        return;
    }

    const octets = peerText.split(".").map(Number);

    if (octets.length !== 4 || octets.some(x => !Number.isInteger(x))) {
        return;
    }

    const peer = BigInt(octets[0]) | (BigInt(octets[1]) << 8n) |
        (BigInt(octets[2]) << 16n) | (BigInt(octets[3]) << 24n);
    const port = 9028;
    const htons = value => ((value & 0xff) << 8) | (value >> 8);

    const fd = socket(AF_INET, SOCK_DGRAM, 0);

    if (fd === -1n) {
        await stage("BRIDGE: socket failed");
        return;
    }

    const addr = malloc(16);
    for (let i = 0; i < 16; i++) {
        write8(addr + BigInt(i), 0n);
    }
    write8(addr, 16n); write8(addr + 1n, 2n);
    write16(addr + 2n, BigInt(htons(port)));
    write32(addr + 4n, 0n);

    if (bind(fd, addr, 16) === -1n) {
        await stage("BRIDGE: bind :9028 failed");
        close(fd);
        return;
    }

    for (let i = 0; i < 16; i++) {
        write8(addr + BigInt(i), 0n);
    }
    write8(addr, 16n); write8(addr + 1n, 2n);
    write16(addr + 2n, BigInt(htons(port)));
    write32(addr + 4n, peer);

    if (connect(fd, addr, 16) !== 0n) {
        await stage("BRIDGE: connect failed");
        close(fd);
        return;
    }

    const tx = malloc(512);
    const txText = text => {
        if (text.length > 500) {
            text = text.slice(0, 500);
        }

        for (let i = 0; i < text.length; i++) {
            write8(tx + BigInt(i), BigInt(text.charCodeAt(i)));
        }
        send(fd, tx, text.length, 0);
    };
    txText("R");
    await stage("BRIDGE: ready on :9028");

    const buf = malloc(2048);
    for (;;) {
        const n = Number(recv(fd, buf, 2048, 0));

        if (n <= 0) {
            continue;
        }

        let text = "";
        for (let i = 0; i < n; i++) {
            text += String.fromCharCode(Number(read8(buf + BigInt(i))));
        }
        const p = text.indexOf(":");

        if (text[0] !== "C" || p < 2) {
            continue;
        }

        const seq = text.slice(1, p);
        const command = text.slice(p + 1);
        let result;
        try {
            result = await bridgeCommand(command, input, fsSm, notifier, extraCommands);
        } catch (error) {
            result = "ERR " + (error && error.message ? error.message : error);
        }

        if (result === null) {
            txText("B" + seq + ":BYE");
            await stage("BRIDGE: quit");
            break;
        }

        txText("B" + seq + ":" + result);
    }
    close(fd);
    await stage("BRIDGE: closed");
}

// ----- Follow-up input from the promotion snapshot -----

/**
 * Build the autoloader's FS input from `globalThis.fsKaihen`, the snapshot
 * published by promotion after PID writes and the User storage proof. The
 * retained endpoint is re-armed from the candidate handle and validated
 * before any follow-up read or write.
 */
export async function openFsKaihenInput() {
    const snapshot = globalThis.fsKaihen;

    if (!snapshot || !snapshot.domainSession ||
        !Number.isInteger(snapshot.domainSession.handle) ||
        snapshot.domainSession.handle <= 0 ||
        !Number.isInteger(snapshot.domainSession.rootObj) ||
        snapshot.domainSession.rootObj <= 0 ||
        !Number.isSafeInteger(snapshot.candidateHandle) ||
        snapshot.candidateHandle <= 0 || !snapshot.endpoint ||
        !snapshot.domainLayout) {
        throw new Error("promotion did not leave a retained kaiHEN session");
    }

    // Drop per-run caches left by an earlier payload evaluation in this
    // process; handles from a failed run were closed by the caller.
    globalThis.__AUTOLOADER_SD = 0;
    globalThis.__AUTOLOADER_DONOR = null;
    globalThis.__AUTOLOADER_HEN_FILES = null;
    globalThis.__AUTOLOADER_CTX = null;
    globalThis.__AUTOLOADER_LAUNCH_PROOF = null;
    globalThis.__AUTOLOADER_RESULT = null;
    globalThis.__AUTOLOADER_WORKER_HANDLES = null;
    globalThis.__GATE = null;
    globalThis.__LAUNCH = null;

    const endpoint = await armRetainedEndpoint(snapshot);
    return {
        snapshot,
        domainSession: snapshot.domainSession,
        candidateHandle: snapshot.candidateHandle,
        domainLayout: snapshot.domainLayout,
        identityObjects: Array.isArray(snapshot.identityObjects) ?
            snapshot.identityObjects : [],
        endpoint,
        readFsMemory: (address, length, stageName) =>
            endpoint.read(address, length, stageName),
        writeFsMemoryUnverified: (address, bytes, stageName) =>
            endpoint.writeUnverified(address, bytes, stageName),
        compareWriteFsMemory: (address, before, after, stageName) =>
            endpoint.compareWrite(address, before, after, stageName),
        // The promoted path keeps no plain save handle; save access goes
        // through openMount("save") in the donor/retire paths.
        savedHandle: 0,
        saveCommitted: false
    };
}

export async function closeAutoloaderHandles() {
    const handles = new Set();
    const add = handle => {
        const value = Number(handle);

        if (Number.isInteger(value) && value > 0) {
            handles.add(value);
        }
    };

    add(globalThis.__AUTOLOADER_RO_SERVICE);
    add(globalThis.__AUTOLOADER_LDRRO_HANDLE);
    add(globalThis.__AUTOLOADER_DONOR && globalThis.__AUTOLOADER_DONOR.handle);
    add(globalThis.__AUTOLOADER_SD);
    add(globalThis.__AUTOLOADER_EXPORTED_SM);
    add(globalThis.__AUTOLOADER_FS_PROC);
    add(globalThis.__AUTOLOADER_PM_SHELL);
    add(globalThis.__AUTOLOADER_PM_DMNT);
    add(globalThis.__AUTOLOADER_LDR);
    add(globalThis.__AUTOLOADER_CTX && globalThis.__AUTOLOADER_CTX.notifier &&
        globalThis.__AUTOLOADER_CTX.notifier.eventRead);
    add(globalThis.__AUTOLOADER_CTX && globalThis.__AUTOLOADER_CTX.notifier &&
        globalThis.__AUTOLOADER_CTX.notifier.eventWrite);

    if (Array.isArray(globalThis.__AUTOLOADER_WORKER_HANDLES)) {
        for (const handle of globalThis.__AUTOLOADER_WORKER_HANDLES) {
            add(handle);
        }
    }

    for (const handle of handles) {
        try {
            closeHandle(handle);
        } catch { /* best effort on failure cleanup */ }
    }

    globalThis.__AUTOLOADER_RO_SERVICE = 0;
    globalThis.__AUTOLOADER_LDRRO_HANDLE = 0;
    globalThis.__AUTOLOADER_DONOR = null;
    globalThis.__AUTOLOADER_SD = 0;
    globalThis.__AUTOLOADER_EXPORTED_SM = 0;
    globalThis.__AUTOLOADER_FS_PROC = 0;
    globalThis.__AUTOLOADER_PM_SHELL = 0;
    globalThis.__AUTOLOADER_PM_DMNT = 0;
    globalThis.__AUTOLOADER_LDR = 0;
    globalThis.__AUTOLOADER_WORKER_HANDLES = null;
}

export async function retireFsKaihenEndpoint(input) {
    if (!input || !input.endpoint) {
        return {safe: false, parked: false, reason: "no endpoint"};
    }

    return await retireEndpoint({
        endpoint: input.endpoint,
        candidateHandle: input.candidateHandle,
        saveCommitted: input.saveCommitted === true,
        log: async message => {
            const text = String(message);

            if (text.startsWith("STATE IS UNSAFE")) {
                globalThis.__CIV_UNSAFE_STATE__ = true;
                await emitError("AUTOLOADER: " + text);
            } else {
                await stage(text);
            }
        }
    });
}

export async function setupFs(input) {
    try {
        await stage("AUTOLOADER: checking the SD card through promoted FS");
        const fsSm = await probeFsSm(input);
        const notifier = await probeNotifier(input);

        if (!fsSm) {
            throw new Error("FS SM session candidate unavailable");
        }

        if (!notifier) {
            throw new Error("FS event notifier unavailable");
        }

        if (fsSm && notifier) {
            verifySdkCode(0x168c0c, "210300d4c0035fd6");
            const exported = await exportSmHandle(input, notifier, fsSm.handle);

            if (exported && exported.handle) {
                globalThis.__AUTOLOADER_EXPORTED_SM = exported.handle;
                const fsProc = await exportSmHandle(input, notifier, 0xffff8001);

                if (fsProc && fsProc.handle) {
                    globalThis.__AUTOLOADER_FS_PROC = fsProc.handle;
                }

                const shell = openSmService(exported.handle, "pm:shell");
                const dmnt = openSmService(exported.handle, "pm:dmnt");
                const ldr = openSmService(exported.handle, "fsp-ldr");
                globalThis.__AUTOLOADER_PM_SHELL = shell;
                globalThis.__AUTOLOADER_PM_DMNT = dmnt;
                globalThis.__AUTOLOADER_LDR = ldr;
                await stage("AUTO SM: shell=0x" + shell.toString(16) +
                " dmnt=0x" + dmnt.toString(16) +
                " ldr=0x" + ldr.toString(16));
            }

            if (notifier.handle) {
                const ev = await exportSmHandle(input, notifier, notifier.handle);

                if (ev && ev.handle) {
                    notifier.eventRead = ev.handle;
                    await stage("NOTIFIER: event read copy=0x" +
                    ev.handle.toString(16));
                }
            }

            if (notifier.write) {
                const ev = await exportSmHandle(input, notifier, notifier.write);

                if (ev && ev.handle) {
                    notifier.eventWrite = ev.handle;
                    await stage("NOTIFIER: event write copy=0x" +
                    ev.handle.toString(16));
                }
            }

            if (!notifier.eventRead || !notifier.eventWrite) {
                throw new Error("notifier event copies are unavailable");
            }

            await qualifyEventStubs({read: notifier.eventRead,
                write: notifier.eventWrite});
        }

        return {fsSm, notifier};
    } catch (error) {
        await stage("ERROR: " + (error && error.message ? error.message : error));
        throw error;
    }
}

export async function prepareKaihen(input) {
    try {
        // Commit save write-through up front (before SD checks): a missing SD
        // or wrong file layout then still retires cleanly instead of forcing
        // a hard reboot on a pure user media error.
        await commitSaveWriteThrough(input);
        const sd = await openSdCard(input.domainSession);
        try {
            const bootstrapInfo = readSdFullCandidate(sd, BOOTSTRAP_PATHS,
                                                      null, 4);
            const roInfo = readSdFullCandidate(sd, RO_MAIN_PATHS,
                                               SD_NSO_MAGIC, 0x1001);
            const henInfo = readSdHeaderCandidate(sd,
                                                  ["/kaihen/bin/hen/main"], SD_NSO_MAGIC, 4);
            const gameInfo = readSdHeaderCandidate(sd,
                                                   ["/kaihen/bin/game/main"], SD_NSO_MAGIC, 4);
            const missing = [];

            if (!bootstrapInfo) {
                missing.push("kaihen/bin/bootstrap.bin or kaihen/bootstrap.bin");
            }

            if (!roInfo) {
                missing.push("kaihen/bin/ro/main");
            }

            if (!henInfo) {
                missing.push("kaihen/bin/hen/main");
            }

            if (!gameInfo) {
                missing.push("kaihen/bin/game/main");
            }

            if (missing.length) {
                throw new Error("SD card is missing or has invalid " +
                    missing.join(", ") +
                    "; copy packages/sdcard/contents to the card root and insert it again");
            }

            await stage("KAIHEN PREP: required SD files are present");

            globalThis.__AUTOLOADER_HEN_FILES = {
                bootstrap: bootstrapInfo.bytes,
                hen: {length: henInfo.size},
                game: {length: gameInfo.size}
            };
            await stage("KAIHEN PREP: cached bootstrap=" +
            globalThis.__AUTOLOADER_HEN_FILES.bootstrap.length +
            " hen=" + globalThis.__AUTOLOADER_HEN_FILES.hen.length +
            " game=" + globalThis.__AUTOLOADER_HEN_FILES.game.length +
            " roFnv=" + fnv1a32Hex(roInfo.bytes));

            await stage("KAIHEN PREP: SD check complete; preparing the RO donor");
            await stageRoDonorPackage(input, sd, roInfo.bytes);
            await stage("DONOR: captured; kaiHEN preparation ready");
        } finally {
            closeHandle(sd);
        }
        return {sdChecked: true, saveCommitted: true};
    } catch (error) {
        await stage("ERROR: " + (error && error.message ? error.message : error));
        throw error;
    }
}

export async function runFs(input) {
    const ctx = await setupFs(input);
    // The kaiHEN boot stage runs before the bridge, but launchLoop and the
    // gate helpers read this context.  Set it here and let runBridge refresh
    // the same values when the bridge starts.
    globalThis.__AUTOLOADER_CTX = {input, fsSm: ctx.fsSm,
        notifier: ctx.notifier, core: coreRuntime};
    return createFsSession(input, ctx);
}

export async function runFsBridge(input, ctx, extraCommands = {}) {
    await runBridge(input, ctx.fsSm, ctx.notifier, extraCommands);
}

// The kaiHEN module receives a narrow facade instead of the whole FS module.
export function createFsSession(input, ctx) {
    const cache = {};
    return {
        apiVersion: 1,
        input, ctx, stage, cache,
        sdHandle: async () => {
            if (globalThis.__AUTOLOADER_SD) {
                return globalThis.__AUTOLOADER_SD;
            }

            if (!cache.sd) {
                cache.sd = await openSdCard(input.domainSession);
            }

            return cache.sd;
        },
        // HEN retains an owned notifier session (fsp-srv cmd 510 moved
        // handle), not the notifier's domain object id.  Keeping the clone
        // open keeps the FS-local parking event alive after the bootstrap
        // exits; HEN receives a copy of this handle.
        notifierSession: () => {
            if (!cache.notifierSession) {
                const id = ctx.notifier && ctx.notifier.id;

                if (!id) {
                    throw new Error("no FS notifier object id");
                }

                cache.notifierSession =
                    cloneObject(input.domainSession.handle, id);

                if (!cache.notifierSession) {
                    throw new Error("could not clone the FS notifier session");
                }
            }

            return cache.notifierSession;
        },
        // The kaiHEN bootstrap dispatches ordinary CMIF commands on a raw
        // Handle, so it needs a plain fsp-srv session.  A session opened from
        // SM has no SD-card permission on Switch 2: OpenSdCardFileSystem
        // returns FS 2304 even after SetCurrentProcess.  Cloning the root
        // object of the promotion domain keeps that domain's permission and
        // gives exactly the plain session the bootstrap (and HEN) expects.
        // The reference start-hen.cjs opens ldr:ro through the application's
        // own SM session, not through fs's exported SM. The app-side loader
        // handle is the context that later receives the game's mount.
        openAppService: name => {
            const out = allocPage(0x10);
            write64(out, 0n);
            const nameBuf = allocPage(0x10);
            writeStr(nameBuf, name);
            const init = Number(call_rop(sdkBase() + 0x14c960n)) >>> 0;
            const rc = Number(call_rop(sdkBase() + 0x14cab0n, out, nameBuf)) >>> 0;
            call_rop(sdkBase() + 0x14c990n);
            const handle = Number(read32(out)) >>> 0;

            if (init || rc || !handle) {
                stage("LDRRO: app SM " + name + " init=0x" + init.toString(16) +
                    " rc=0x" + rc.toString(16) + " handle=0x" + handle.toString(16));
                return 0;
            }

            stage("LDRRO: app SM " + name + " handle=0x" + handle.toString(16));
            return handle;
        },
        openBootstrapRoot: async () => {
            if (cache.bootstrapRoot) {
                return cache.bootstrapRoot;
            }

            const session = input.domainSession;

            if (!session) {
                throw new Error("no fsp-srv domain session for the bootstrap root");
            }

            const root = cloneObject(session.handle, session.rootObj);

            if (!root) {
                throw new Error("could not clone the fsp-srv root for the bootstrap");
            }

            await stage("HEN: root session clone handle=0x" + root.toString(16));
            cache.bootstrapRoot = root;
            return root;
        },
        memoryInfo,
        sdkAllocate: async (bytes, alignment = 0x1000) => {
            const out = allocPage(0x20);
            write64(out, 0n);
            const rc = Number(call_rop(sdkBase() + 0x512f40n, out,
                                       BigInt(alignment), BigInt(bytes))) >>> 0;

            if (rc) {
                throw new Error("sdk allocate failed 0x" +
                rc.toString(16));
            }

            const address = read64(out);

            if (!address) {
                throw new Error("sdk allocate returned null");
            }

            return address;
        },
        get notifier() {
            return ctx.notifier;
        },
        gate: () => readGateInfo(input),
        donor: () => globalThis.__AUTOLOADER_DONOR,
        retained: () => ({candidateHandle: Number(input.candidateHandle),
            dataOffset: Number(input.endpoint?.dataOffset ?? 0x4000),
            dataEntryOffset: Number(input.endpoint?.dataEntryOffset ?? 0x90)}),
        verifySdkCode,
        requestCleanExit: requestCleanApplicationExit,
        services: {
            get exportedSm() {
                return globalThis.__AUTOLOADER_EXPORTED_SM;
            },
            get shell() {
                return globalThis.__AUTOLOADER_PM_SHELL;
            },
            get dmnt() {
                return globalThis.__AUTOLOADER_PM_DMNT;
            },
            get ldr() {
                return globalThis.__AUTOLOADER_LDR;
            },
            get fsProc() {
                return globalThis.__AUTOLOADER_FS_PROC;
            },
            open: name => openSmService(globalThis.__AUTOLOADER_EXPORTED_SM, name),
            exportHandle: target => exportSmHandle(input, ctx.notifier, target),
            loaderRoot: async () => {
                if (!cache.loaderRoot) {
                    cache.loaderRoot = await cloneLoaderRoot(input);
                }

                return cache.loaderRoot;
            },
            serverCopy: async receive => {
                if (cache.serverReceive !== receive) {
                    cache.serverCopy = await exportSmHandle(input,
                                                            ctx.notifier, receive);
                    cache.serverReceive = receive;
                }

                return cache.serverCopy;
            }
        },
        prepareKaihen: () => prepareKaihen(input),
        // Compact SD context for failure reports (normal mode included):
        // extra/stale plugins are a prime suspect when native bootstrap hangs
        // in plugin-scan or package steps.
        failureContext: async () => {
            let sd = 0;
            const listBrief = (handle, path) => {
                const r = ipcListDirectory(handle, path, 3);

                if (r.error !== 0) {
                    return "absent/0x" + (Number(r.error) >>> 0).toString(16);
                }

                if (!r.entries.length) {
                    return "[]";
                }

                const names = r.entries.slice(0, 6)
                    .map(e => e.name + ":" + e.size).join(",");
                return "[" + names +
                    (r.entries.length > 6 ? ",+" + (r.entries.length - 6) : "") +
                    "]";
            };

            try {
                sd = await openSdCard(input.domainSession);
                return "plugins=" + listBrief(sd, "/kaihen/plugins") +
                    " cache=" + listBrief(sd, "/kaihen/cache");
            } catch (error) {
                return "SD list failed: " +
                    String(error && error.message ? error.message : error);
            } finally {
                if (sd) {
                    try {
                        closeHandle(sd);
                    } catch { /* best effort */ }
                }
            }
        },
        disposeHandles: () => {
            const closeCached = value => {
                const handle = value && typeof value === "object" ?
                    Number(value.handle) : Number(value);

                if (Number.isInteger(handle) && handle > 0) {
                    try {
                        closeHandle(handle);
                    } catch{ /* best effort on failure cleanup */ }
                }
            };

            for (const key of ["sd", "notifierSession", "bootstrapRoot",
                "loaderRoot", "serverCopy"]) {
                if (cache[key] !== undefined) {
                    closeCached(cache[key]);
                    delete cache[key];
                }
            }
        },
        // Narrow primitives for the kaiHEN boot module.  The sequence itself
        // lives in autoloader-kaihen.mjs; this module only exposes what it
        // owns (PM sessions, the gate launch and the exported SM).
        pmProcessId: async title => {
            const dmnt = globalThis.__AUTOLOADER_PM_DMNT;

            if (!dmnt) {
                throw new Error("no pm:dmnt session");
            }

            const bytes = [];
            let v = BigInt(title);
            for (let i = 0; i < 8; i++) {
                bytes.push(Number(v & 0xffn)); v >>= 8n;
            }
            const reply = pmShellPacket(dmnt, 2, bytes);

            if (reply.transport || reply.result) {
                throw new Error("pmdmnt GetProcessId transport=0x" +
                    reply.transport.toString(16) + " result=0x" +
                    Number(reply.result).toString(16));
            }

            const data = parseHex(reply.data);
            return readU64(data, 0);
        },
        pmProgramId: async pid => {
            const dmnt = globalThis.__AUTOLOADER_PM_DMNT;

            if (!dmnt) {
                throw new Error("no pm:dmnt session");
            }

            const reply = pmShellPacket(dmnt, 7, u64Array(pid));

            if (reply.transport || reply.result) {
                throw new Error("pmdmnt GetProgramId transport=0x" +
                    reply.transport.toString(16) + " result=0x" +
                    Number(reply.result).toString(16));
            }

            return readU64Big(parseHex(reply.data), 0);
        },
        pmCommand: (verb, pid) => {
            const handle = verb === "start"
                ? globalThis.__AUTOLOADER_PM_DMNT
                : globalThis.__AUTOLOADER_PM_SHELL;

            if (!handle) {
                throw new Error("no pm:" + verb + " session");
            }

            const bytes = [];
            let v = BigInt(pid);
            for (let i = 0; i < 8; i++) {
                bytes.push(Number(v & 0xffn)); v >>= 8n;
            }
            const reply = pmShellPacket(handle, 1, bytes);

            if (reply.transport || reply.result) {
                throw new Error("pm " + verb + " transport=0x" +
                    reply.transport.toString(16) + " result=0x" +
                    Number(reply.result).toString(16));
            }

            return true;
        },
        launchRo: async mount => {
            const loop = await launchLoop(input, mount === undefined ? 2 : mount);
            const pid = Number(globalThis.__AUTOLOADER_RESULT &&
                globalThis.__AUTOLOADER_RESULT.pid) || 0;

            if (!pid) {
                throw new Error("launchloop returned no pid: " + loop);
            }

            return pid;
        },
        openRoDmnt: () => {
            const ro = openSmService(globalThis.__AUTOLOADER_EXPORTED_SM, "ro:dmnt");

            if (!ro) {
                throw new Error("ro:dmnt unavailable after the RO launch");
            }

            globalThis.__AUTOLOADER_RO_SERVICE = ro;
            return ro;
        },
        waitMs,
        keepAlive: extraCommands => runFsBridge(input, ctx, extraCommands),
        allocPage, prepPacket, sendIPC, cmifReply,
        read32, read64, write32, write64, closeHandle,
        openSdCard, ipcListDirectory, ipcGetEntryType, ipcFreeSpace,
        readFileAll, readFileBytes, fileSize, ensureDir, writeMarker,
        exportSmHandle, openSmService, startRoCommand, runRoCommandSync,
        sendIpcSync,
        readGateInfo, probeLoaderSession, findLoaderRoot, cloneLoaderRoot,
        bytesToHex, parseHex, sdkBase, call_rop,
        borrowThreadScheduling, buildRawFrame, launchRawWorker,
        waitRawThread, closeRawThread, IPC_SEND_DISPATCHER
    };
}
