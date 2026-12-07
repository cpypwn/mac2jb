// HIPC transport helpers - packet construction, descriptors, and dispatch.

// -- Low-level IPC ------------------------------------------------

// Zero a buffer and write the HIPC header + extra words.
//   tag0 = HIPC word0 (type + descriptor counts)
//   tag1 = HIPC word1 (raw_words + flags)
//   words = [[offset, value], ...] - additional u32 writes
function prepPacket(buf, tag0, tag1, words) {
    for (let i = 0n; i < 0x200n; i += 8n) {
        write64(buf + i, 0n);
    }
    write32(buf, BigInt(tag0 >>> 0));
    write32(buf + 4n, BigInt(tag1 >>> 0));
    for (const [off, v] of words) {
        write32(buf + BigInt(off), BigInt(v >>> 0));
    }
}

// Write the header of a type-2 domain request. Such a request addresses one
// object of the session's domain table (word 0x14); the command word at 0x18
// is left zero so the caller can decide which command it sends.
function writeDomainRequestHeader(buf, objectId) {
    prepPacket(buf, 4, 8, []);
    write8(buf + 0x10n, 2n);
    write32(buf + 0x14n, BigInt(objectId));
    write32(buf + 0x1Cn, 0n);
}

// Write an X (pointer) buffer descriptor at the given offset.
// Switchbrew format:
//   word0 bits 31:16=size, 15:12=address[35:32], 8:6=address[38:36], 5:0=index
//   word1: addr[31:0]
// descriptorIndex is the ordinal in the request's X-descriptor list (0, 1, ...).
function writeXDesc(buf, descOffset, dataAddr, dataSize, descriptorIndex) {
    descriptorIndex = descriptorIndex || 0;
    const addrLow  = Number(dataAddr & 0xFFFFFFFFn);
    const addr3235 = Number((dataAddr >> 32n) & 0xFn);
    const addr3638 = Number((dataAddr >> 36n) & 0x7n);
    const word0 = (dataSize << 16) | (addr3638 << 6) | (addr3235 << 12) |
        (descriptorIndex & 0x3F);
    write32(buf + BigInt(descOffset), BigInt(word0 >>> 0));
    write32(buf + BigInt(descOffset + 4), BigInt(addrLow >>> 0));
}

// Send an IPC message via the dispatcher using a heap buffer.
// Forces the svc #0x22 path (heap buffer != tpidrro_el0).
//
// The send runs on a sacrificial raw thread with a bounded wait.
// svcSendSyncRequest has no timeout: when the file-system service stops
// replying -- a known failure mode of the reserved-gap race -- a direct send
// blocks the payload's only JS thread forever and the console appears frozen
// at whatever the last status line was.  Idea from yyoossk/CivSwitchFS
// (51b7453), reimplemented on this tree's raw-thread primitives: that fork
// patches a reusable frame through a frameArgSlot() helper which does not
// exist here, so this builds one throw-away frame per send instead.  A wave
// sends a few hundred requests, each frame is one page-rounded allocation,
// and the alternative -- locating the argument slots by offset -- is exactly
// the kind of guess this tree avoids.
//
// On timeout the service is declared wedged: the packet is poisoned so reply
// parsing reports an error, every later send fails fast, and the blocked
// worker is leaked (at most one per run because of the latch), so the payload
// can finish with visible output instead of freezing.
// When the raw-thread machinery is unavailable, fall back to a direct send.
var IPC_SEND_TIMEOUT_NS = 10000000000n; // 10 s; healthy replies take ms
var IPC_SEND_FAILED = 0xFA110000;
var ipcWedged = false;
var ipcSendScheduling = null;

function sendIPC(handle, buf) {
    if (ipcWedged) {
        return IPC_SEND_FAILED;
    }

    if (typeof buildRawFrame !== "function" ||
        typeof createRawWorker !== "function" ||
        typeof startRawWorker !== "function" ||
        typeof waitRawThread !== "function" ||
        typeof closeRawThread !== "function" ||
        typeof borrowThreadScheduling !== "function" ||
        typeof launchRawWorker !== "function" ||
        typeof FRAME_RESULT === "undefined") {
        return call_rop(IPC_SEND_DISPATCHER, BigInt(handle), buf, 0x1000n);
    }

    if (!ipcSendScheduling) {
        ipcSendScheduling = borrowThreadScheduling();

        if (!ipcSendScheduling) {
            return call_rop(IPC_SEND_DISPATCHER, BigInt(handle), buf, 0x1000n);
        }
    }

    var built;
    try {
        built = buildRawFrame([{ fn: IPC_SEND_DISPATCHER,
            args: [BigInt(handle), BigInt(buf), 0x1000n, 0n] }]);
    } catch (error) {
        return call_rop(IPC_SEND_DISPATCHER, BigInt(handle), buf, 0x1000n);
    }

    if (!built || !built.frame) {
        return call_rop(IPC_SEND_DISPATCHER, BigInt(handle), buf, 0x1000n);
    }

    var worker = createRawWorker(built.frame, ipcSendScheduling, null);

    if (!worker || worker.rc !== 0 || !worker.handle) {
        return call_rop(IPC_SEND_DISPATCHER, BigInt(handle), buf, 0x1000n);
    }

    if (startRawWorker(worker) !== 0) {
        try {
            closeRawThread(worker.handle);
        } catch (ignored) {}
        return call_rop(IPC_SEND_DISPATCHER, BigInt(handle), buf, 0x1000n);
    }

    var rc = waitRawThread(worker.handle, IPC_SEND_TIMEOUT_NS, null);

    if (rc === 0) {
        try {
            closeRawThread(worker.handle);
        } catch (ignored) {}
        var result = read64(built.frame + BigInt(FRAME_RESULT));
        return result === FRAME_SENTINEL ? IPC_SEND_FAILED
            : Number(result) >>> 0;
    }

    // Did not complete in time: the service is wedged. Poison the packet so
    // cmifReply() reports an error (an untouched request buffer could parse
    // as a success), latch the wedge so later sends fail fast, and leak the
    // blocked worker.
    ipcWedged = true;
    globalThis.__IPC_WEDGED = true;
    for (var i = 0n; i < 0x20n; i += 8n) {
        write64(buf + i, 0n);
    }
    write32(buf + 24n, 0xFFFFFFFFn);
    return IPC_SEND_FAILED;
}

// Close a kernel handle (svc #0x16 wrapper)
function closeHandle(handle) {
    return call_rop(F_CloseHandle, BigInt(handle));
}
