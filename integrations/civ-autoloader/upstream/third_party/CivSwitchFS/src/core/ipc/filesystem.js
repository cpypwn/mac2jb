// Filesystem IPC helpers: the commands behind IFileSystem and the GetEntryType packets.

// ----- IPC commands (IFileSystem) -----

// Generic IPC command with no path and no inline data.
//
// Upstream deleted this as dead code, but the autoloader overlay still uses it
// to ask a cloned notifier object for its event handle (cmd 0). Restored here
// rather than inlined: it is the same shape as the other ipc helpers and the
// overlay already imports it by name.
function ipcSimpleCmd(handle, cmdId) {
    const buf = allocPage(0x2000);
    prepPacket(buf, 4, 8, [
        [16, 0x49434653],
        [24, cmdId]
    ]);
    sendIPC(handle, buf);
    return cmifReply(buf);
}

// FreeSpace (cmd 11) returns the bytes still free, or -1 on error.
function ipcFreeSpace(handle, path) {
    path = path || "/";
    const pathBuf = allocPage(0x1000);
    writeStr(pathBuf, path);
    const buf = allocPage(0x2000);
    prepPacket(buf, (4 | (1 << 16)) >>> 0, 8, []);
    writeXDesc(buf, 8, pathBuf, path.length + 1);
    write32(buf + 0x10n, 0x49434653n);
    write32(buf + 0x18n, 11n);
    sendIPC(handle, buf);
    const reply = cmifReply(buf);

    if (reply.result !== 0) {
        return { error: reply.result, bytes: -1 };
    }

    const lo = Number(read32(buf + BigInt(reply.data))) >>> 0;
    const hi = Number(read32(buf + BigInt(reply.data + 4))) >>> 0;
    return { error: 0, bytes: lo + hi * 0x100000000 };
}

// GetEntryType (cmd 7) returns the entry type (0=dir, 1=file), or -1 on error.
function ipcGetEntryType(handle, path) {
    const pathBuf = allocPage(0x1000);
    writeStr(pathBuf, path);
    const buf = allocPage(0x2000);
    prepPacket(buf, (4 | (1 << 16)) >>> 0, 8, []);
    writeXDesc(buf, 8, pathBuf, path.length + 1);
    write32(buf + 0x10n, 0x49434653n);
    write32(buf + 0x18n, 7n);
    sendIPC(handle, buf);
    const reply = cmifReply(buf);

    if (reply.result !== 0) {
        return { error: reply.result, type: -1 };
    }

    return { error: 0, type: Number(read32(buf + BigInt(reply.data))) >>> 0 };
}

/**
 * List a directory without opening any of its files, then close the temporary
 * IDirectory handle.
 *
 * @param {number} handle Filesystem handle.
 * @param {string} path Directory path.
 * @param {number} mode 1 for directories, 2 for files, or 3 for both.
 * @param {(result: number, error: Error | null) => void} [onDirectoryClose] Receives the close outcome.
 * @returns {object} Directory entries and IPC results.
 */
function ipcListDirectory(handle, path, mode, onDirectoryClose) {
    const IFS_CMD_OPEN_DIRECTORY = 9;
    const IDIRECTORY_CMD_READ = 0;
    mode = mode || 3;

    /*
     * OpenDirectory takes an X descriptor for the path plus an inline u32 mode.
     * The response moves a handle for the new IDirectory object.
     */
    const pathBuf = allocPage(0x1000);
    writeStr(pathBuf, path);
    const buf = allocPage(0x2000);
    prepPacket(buf, (4 | (1 << 16)) >>> 0, 0x0C, []);
    writeXDesc(buf, 8, pathBuf, 0x301);
    write32(buf + 0x10n, 0x49434653n);  // SFCI magic
    write32(buf + 0x18n, BigInt(IFS_CMD_OPEN_DIRECTORY));

    /*
     * SFCI layout: magic(+0), version(+4), cmd(+8), token(+C), data(+10).
     * The mode therefore lands at SFCI+0x10, which is buf+0x20 here.
     */
    write32(buf + 0x20n, BigInt(mode)); // mode (3 = dirs+files)
    sendIPC(handle, buf);
    const openReply = cmifReply(buf);

    if (openReply.result !== 0 || openReply.moves.length === 0) {
        return { error: openReply.result || 0xFFFF,
            openResult: openReply.result, openOk: false,
            readResult: null, entries: [] };
    }

    const dirHandle = openReply.moves[0];

    var result = null;
    try {

        /*
         * ReadDirectory is IDirectory cmd 0. It needs a B (receive) descriptor for
         * the entries it returns. Each entry is 0x310 bytes: name[0x301], pad[3],
         * type(u8), pad[3], size(u64).
         */
        var ENTRY_SIZE = 0x310;
        var MAX_ENTRIES = 64;
        var outSize = ENTRY_SIZE * MAX_ENTRIES;
        var outBuf = allocPage(outSize + 0x1000);

        for (var i = 0n; i < BigInt(outSize); i += 8n) {
            write64(outBuf + i, 0n);
        }

        /* One B descriptor, signalled by bits 27:24 of word0: type=4, 0 X, 0 A,
         * 1 B. The 12-byte descriptor follows the HIPC header at +0x08, and the raw
         * data with its SFCI block comes after it.
         */
        var readBuf = allocPage(0x2000);
        for (var j = 0n; j < 0x200n; j += 8n) {
            write64(readBuf + j, 0n);
        }

        // HIPC header.
        write32(readBuf, BigInt((4 | (1 << 24)) >>> 0));  // type=4, 1 B desc
        write32(readBuf + 4n, 8n);                         // raw_words = 8

        /*
         * The B descriptor sits at +0x08 and is 12 bytes, the same layout the
         * reference IPC encoder uses for a map-alias descriptor. IDirectory::Read
         * takes mode 0. The high address fields land in bits 2..4 and 28..31.
         */
        var addrLow = Number(outBuf & 0xFFFFFFFFn);
        var bDescriptorMode = 0;
        var bWord2 = (bDescriptorMode |
            (Number((outBuf >> 36n) & 0x7n) << 2) |
            (Number((BigInt(outSize) >> 32n) & 0xFn) << 24) |
            (Number((outBuf >> 32n) & 0xFn) << 28)) >>> 0;
        write32(readBuf + 0x08n, BigInt(outSize));
        write32(readBuf + 0x0Cn, BigInt(addrLow >>> 0));
        write32(readBuf + 0x10n, BigInt(bWord2));

        /*
         * Raw data: the SFCI block sits at the first 16-byte aligned offset after
         * the B descriptor. The descriptor ends at +0x14, so SFCI starts at +0x20.
         */
        write32(readBuf + 0x20n, 0x49434653n);  // SFCI magic

        /*
         * cmd 0 is Read here because the packet targets IDirectory. On IFileSystem
         * the same cmd 0 would be CreateFile, and that handle is never used here.
         */
        write32(readBuf + 0x28n, BigInt(IDIRECTORY_CMD_READ));

        var readTransport = Number(sendIPC(dirHandle, readBuf)) >>> 0;
        var readReply = null;
        var readProtocolError = null;

        if (readTransport === 0) {
            readReply = cmifReply(readBuf);
            var sfcoMagic = Number(read32(readBuf + BigInt(readReply.at))) >>> 0;

            if (sfcoMagic !== 0x4F434653) {
                readProtocolError = "response did not contain SFCO";
            }
        }

        var entries = [];
        var entriesRead = null;

        if (readTransport === 0 && !readProtocolError && readReply.result === 0) {
            // IDirectory::Read answers with a u64 entry count in reply.data.
            var entriesReadRaw = read64(readBuf + BigInt(readReply.data));
            entriesRead = entriesReadRaw.toString();
            var count = entriesReadRaw > BigInt(MAX_ENTRIES)
                ? MAX_ENTRIES : Number(entriesReadRaw);
            for (var e = 0; e < count; e++) {
                var base = outBuf + BigInt(e * ENTRY_SIZE);
                var name = "";
                for (var c = 0; c < 0x301; c++) {
                    var ch = Number(read8(base + BigInt(c)));

                    if (ch === 0) {
                        break;
                    }

                    name += String.fromCharCode(ch);
                }
                var entryType = Number(read8(base + 0x304n));
                var sizeLo = Number(read32(base + 0x308n)) >>> 0;
                var sizeHi = Number(read32(base + 0x30Cn)) >>> 0;
                entries.push({ name: name, type: entryType, size: sizeLo + sizeHi * 0x100000000 });
            }
        }

        var readError;

        if (readTransport !== 0) {
            readError = readTransport;
        } else if (readProtocolError) {
            readError = 0xFFFFFFFF;
        } else {
            readError = readReply.result;
        }

        result = { error: readError, openResult: openReply.result,
            openOk: true, readTransport: readTransport,
            readProtocolError: readProtocolError,
            readResult: readReply && !readProtocolError ? readReply.result : null,
            entriesRead, truncated: entriesRead !== null &&
                BigInt(entriesRead) >= BigInt(MAX_ENTRIES), entries: entries };
        return result;
    } finally {
        // Cleanup: close the IDirectory handle with a plain SVC close, which mutates no FS state.
        var closeResult = null;
        var closeError = null;
        try {
            closeResult = Number(closeHandle(dirHandle)) >>> 0;

            if (result) {
                result.directoryCloseResult = closeResult;
            }
        } catch (error) {
            closeError = error;

            if (result) {
                result.directoryCloseError = error.message;
            }
        }

        if (onDirectoryClose) {
            onDirectoryClose(closeResult, closeError);
        }

        /*
         * A failed handle close must not disappear behind a successful listing, so
         * the rethrow here is deliberate: the caller has to know about the leak.
         */
        if (closeError) {
            // oxlint-disable-next-line no-unsafe-finally
            throw closeError;
        }
    }
}

// ----- IFileSystem commands used by scratch tree and wave setup -----

// CreateDirectory (cmd 2).
function ipcCreateDirectory(handle, path) {
    var pathBuf = allocPage(0x1000);
    var pkt = allocPage(0x2000);
    writeStr(pathBuf, path);
    prepPacket(pkt, (4 | (1 << 16)) >>> 0, 8, []);
    writeXDesc(pkt, 8, pathBuf, path.length + 1);
    write32(pkt + 0x10n, 0x49434653n);
    write32(pkt + 0x18n, 2n);
    sendIPC(handle, pkt);
    return cmifReply(pkt).result;
}

// CreateFile (cmd 0). `size` is in bytes; the call creates the file and pre-allocates the space.
function ipcCreateFile(handle, path, size) {
    var pathBuf = allocPage(0x1000);
    var pkt = allocPage(0x2000);
    writeStr(pathBuf, path);
    prepPacket(pkt, (4 | (1 << 16)) >>> 0, 0x0C, []);
    writeXDesc(pkt, 8, pathBuf, path.length + 1);
    write32(pkt + 0x10n, 0x49434653n);
    write32(pkt + 0x18n, 0n);
    write32(pkt + 0x20n, 0n);
    write32(pkt + 0x24n, 0n);
    write64(pkt + 0x28n, BigInt(size || 0));
    sendIPC(handle, pkt);
    return cmifReply(pkt).result;
}

/*
 * OpenFile (cmd 8). mode is 1=read, 2=write, 3=read+write.
 *
 * Returns the moved IFile handle, or 0 on failure.
 */
function ipcOpenFile(handle, path, mode) {
    var pathBuf = allocPage(0x1000);
    var pkt = allocPage(0x2000);
    writeStr(pathBuf, path);
    prepPacket(pkt, (4 | (1 << 16)) >>> 0, 9, []);
    writeXDesc(pkt, 8, pathBuf, path.length + 1);
    write32(pkt + 0x10n, 0x49434653n);
    write32(pkt + 0x18n, 8n);
    write32(pkt + 0x20n, BigInt(mode));
    sendIPC(handle, pkt);
    var reply = cmifReply(pkt);
    return (reply.result === 0 && reply.moves.length) ? reply.moves[0] : 0;
}

// IFileSystem DeleteFile (cmd 1) with the transport/result pair (the kaihen
// donor wipe in steps/cleanup.mjs goes through this).
function ipcDeleteFileChecked(handle, path) {
    var pathBuf = allocPage(0x1000);
    var pkt = allocPage(0x2000);
    writeStr(pathBuf, path);
    prepPacket(pkt, (4 | (1 << 16)) >>> 0, 8, []);
    writeXDesc(pkt, 8, pathBuf, path.length + 1);
    write32(pkt + 0x10n, 0x49434653n);
    write32(pkt + 0x18n, 1n);
    var transport = Number(sendIPC(handle, pkt)) >>> 0;
    return {transport, result: transport === 0 ? cmifReply(pkt).result : null};
}

// DeleteDirectoryRecursively (cmd 4).
function ipcDeleteDirectoryRecursivelyChecked(handle, path, mark) {
    var pathBuf = allocPage(0x1000);
    var pkt = allocPage(0x2000);
    writeStr(pathBuf, path);
    prepPacket(pkt, (4 | (1 << 16)) >>> 0, 8, []);
    writeXDesc(pkt, 8, pathBuf, path.length + 1);
    write32(pkt + 0x10n, 0x49434653n);
    write32(pkt + 0x18n, 4n);

    if (typeof mark === "function") {
        mark("CLEANUP: delete send start handle=" + hex32(handle) + " path=" + path);
    }

    var transport = Number(sendIPC(handle, pkt)) >>> 0;

    if (typeof mark === "function") {
        mark("CLEANUP: delete send done transport=" + hex32(transport));
    }

    if (transport !== 0) {
        return {transport: transport, result: null};
    }

    if (typeof mark === "function") {
        mark("CLEANUP: delete reply start");
    }

    var result = cmifReply(pkt).result;

    if (typeof mark === "function") {
        mark("CLEANUP: delete reply done result=" + hex32(result));
    }

    return {transport: transport, result: result};
}

function ipcDeleteDirectoryRecursively(handle, path) {
    var checked = ipcDeleteDirectoryRecursivelyChecked(handle, path);
    return checked.transport === 0 ? checked.result : 0xFFFFFFFF;
}

// Commit (cmd 10) flushes the pending writes.
function ipcCommitChecked(handle) {
    var pkt = allocPage(0x2000);
    prepPacket(pkt, 4, 8, [[0x10, 0x49434653], [0x18, 10]]);
    var transport = Number(sendIPC(handle, pkt)) >>> 0;

    if (transport !== 0) {
        return {transport: transport, result: null};
    }

    return {transport: transport, result: cmifReply(pkt).result};
}

function ipcCommit(handle) {
    var checked = ipcCommitChecked(handle);
    return checked.transport === 0 ? checked.result : 0xFFFFFFFF;
}
