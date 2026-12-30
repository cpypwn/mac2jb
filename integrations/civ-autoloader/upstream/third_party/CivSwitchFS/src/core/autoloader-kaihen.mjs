// kaiHEN installation module.
//
// This module owns the SD layout, the native bootstrap NRO, ldr:ro mapping,
// and the later HEN process handoff.  It consumes only the facade exported by
// autoloader-fs.mjs, so the FS elevation path stays frozen.

import {RO_TITLE} from "./autoloader-ro-data.mjs";

const BOOTSTRAP_PATHS = ["/kaihen/bin/bootstrap.bin", "/kaihen/bootstrap.bin"];
const HEN_PATH = "/kaihen/bin/hen/main";
const GAME_PATH = "/kaihen/bin/game/main";
const NRO_SIZE = 0x12000;
const NRO_TEXT_LIMIT = 0xff80;
const PAGE = 0x1000;
const PTHREAD_CODE = {
    create: {offset: 0x142180,
        bytes: "ff4302d1fd7b04a9f92b00f9f85f06a9f65707a9f44f08a9"},
    join: {offset: 0x142480,
        bytes: "e803202a1f0940f261020054fd7bbea9f44f01a9fd030091"},
    tryWait: {offset: 0x137110,
        bytes: "484f00f0e10300aa084141f900c10391accf1214"},
    tryWaitImplementation: {offset: 0x13e120,
        bytes: "ff0301d1fd7b01a9f51300f9f44f03a9fd43009128b041b9"}
};
const NRO_SEGMENTS = [
    {offset: 0, permissions: 5},
    {offset: 0x10000, permissions: 1},
    {offset: 0x11000, permissions: 3},
    {offset: 0x12000, permissions: 3}
];
const BOOTSTRAP_OPERATION_NAMES = {
    1: "begin", 2: "park", 3: "launch", 4: "mount", 5: "exchange",
    6: "restore", 7: "join", 8: "start", 9: "connect", 10: "complete",
    11: "package", 12: "game-config", 13: "handles0", 14: "handles1",
    15: "game-start", 16: "policy", 17: "write-pkg", 18: "plugin-scan",
    19: "plugin-pkg", 20: "plugin-lookup", 21: "plugin-handoff",
    22: "plugin-ready"
};

function writeU32(bytes, offset, value) {
    bytes[offset] = value & 0xff;
    bytes[offset + 1] = (value >>> 8) & 0xff;
    bytes[offset + 2] = (value >>> 16) & 0xff;
    bytes[offset + 3] = (value >>> 24) & 0xff;
}

// Civ7's pthread_t is nn::os::ThreadType* | 7. The bootstrap passes the
// tagged value to pthread_trywait, but nn::os::TryWaitThread (0x137110)
// takes the untagged ThreadType* and reads its kernel handle at +0x1b0.
// Supply the same adapter kaiHEN uses: and x0,x0,#~7 ; ldr x16 ; br x16.
const TRYWAIT_ADAPTER = [0x927df000, 0x58000070, 0xd61f0200, 0xd503201f];
const TRYWAIT_ADAPTER_SIZE = 0x18;

function makeBootstrapNro(text, tryWait) {
    if (text.length > NRO_TEXT_LIMIT) {
        throw new Error("bootstrap exceeds the NRO text segment: " + text.length);
    }

    const adapterOffset = (text.length + 15) & ~15;

    if (adapterOffset + TRYWAIT_ADAPTER_SIZE > 0x10000) {
        throw new Error("bootstrap + trywait adapter exceeds the text segment");
    }

    const image = new Uint8Array(NRO_SIZE);
    image[0x10] = 0x4e; image[0x11] = 0x52; image[0x12] = 0x4f; image[0x13] = 0x30;
    writeU32(image, 0x18, NRO_SIZE);
    writeU32(image, 0x24, 0x10000);
    writeU32(image, 0x28, 0x10000);
    writeU32(image, 0x2c, 0x1000);
    writeU32(image, 0x30, 0x11000);
    writeU32(image, 0x34, 0x1000);
    writeU32(image, 0x38, 0x1000);
    image.set(text, 0x80);
    const at = 0x80 + adapterOffset;
    for (let i = 0; i < TRYWAIT_ADAPTER.length; i++) {
        writeU32(image, at + i * 4, TRYWAIT_ADAPTER[i]);
    }
    const target = BigInt(tryWait);
    for (let i = 0; i < 8; i++) {
        image[at + 16 + i] = Number((target >> BigInt(i * 8)) & 0xffn);
    }
    return {image, adapterOffset};
}

async function verifyPthreadCode(fs) {
    for (const name of Object.keys(PTHREAD_CODE)) {
        const entry = PTHREAD_CODE[name];
        fs.verifySdkCode(entry.offset, entry.bytes);
        await fs.stage("HEN: pthread stub " + name + " verified");
    }
}

async function verifyMappedSegments(fs, destination, unloaded = false) {
    for (const segment of NRO_SEGMENTS) {
        const info = await fs.memoryInfo(Number(destination) + segment.offset);

        if (unloaded) {
            if (info.rc === 0 && info.permission !== 0) {
                throw new Error("NRO segment remains accessible at +" +
                    segment.offset.toString(16));
            }
        } else if (info.rc !== 0 || info.permission !== segment.permissions) {
            throw new Error("mapped segment permissions differ at +" +
                segment.offset.toString(16) + " (" +
                (info.rc === 0 ? info.permission : "none") + " != " +
                segment.permissions + ")");
        }
    }
}

function formatBootstrapTrace(trace, totalMs) {
    const parts = [];

    for (let index = 0; index < trace.length; index++) {
        const nextMs = index + 1 < trace.length ? trace[index + 1].ms : totalMs;
        const name = BOOTSTRAP_OPERATION_NAMES[trace[index].operation] ||
            "op" + trace[index].operation;
        parts.push(name + "=" + (nextMs - trace[index].ms) + "ms");
    }

    return parts.join(" ");
}

async function ldrCommand(fs, handle, command, values, copies = []) {
    const words = 8 * (values.length + 1);
    const packet = fs.allocPage(0x2000);
    fs.write32(packet, 4n);
    fs.write32(packet + 4n,
               BigInt((0x80000000 | Math.ceil((32 + words) / 4)) >>> 0));
    fs.write32(packet + 8n, BigInt(1 | (copies.length << 1)));
    fs.write32(packet + 12n, 0n);
    fs.write32(packet + 16n, 0n);
    let at = 20;
    for (const copy of copies) {
        fs.write32(packet + BigInt(at), BigInt(copy));
        at += 4;
    }
    at = (at + 15) & ~15;
    fs.write32(packet + BigInt(at), 0x49434653n);
    fs.write32(packet + BigInt(at + 8), BigInt(command));
    // libnx's ldrRo* payload starts with a u64 PID placeholder:
    //   struct { u64 pid_placeholder; u64 args[...]; } in = {0, ...};
    // The kernel fills the header PID slot; the payload placeholder stays 0
    // and the server skips it. Writing args at at+16 made RO read
    // source=nro_size and fail checkHeapRange with 0x80216.
    fs.write64(packet + BigInt(at + 16), 0n);
    for (let i = 0; i < values.length; i++) {
        fs.write64(packet + BigInt(at + 24 + i * 8), BigInt(values[i]));
    }
    const transport = await fs.sendIpcSync(handle, packet, 10000);
    const reply = fs.cmifReply(packet);
    return {packet, transport, reply};
}

async function openLdrRo(fs) {
    if (globalThis.__AUTOLOADER_LDRRO_HANDLE) {
        return globalThis.__AUTOLOADER_LDRRO_HANDLE;
    }

    // Match start-hen.cjs: open ldr:ro in the application's SM context.
    // The fs-exported SM is the RO-launch context; using it here installs the
    // bootstrap in the wrong Loader context for later game mounts.
    const handle = fs.openAppService("ldr:ro");

    if (!handle) {
        throw new Error("app ldr:ro unavailable");
    }

    const init = await ldrCommand(fs, handle, 4, [], [0xffff8001]);

    if (init.transport || init.reply.result) {
        throw new Error("ldr:ro Initialize transport=0x" +
            init.transport.toString(16) + " result=0x" +
            Number(init.reply.result).toString(16));
    }

    globalThis.__AUTOLOADER_LDRRO_HANDLE = handle;
    await fs.stage("LDRRO: initialized handle=0x" + handle.toString(16));
    return handle;
}

export async function readHenFiles(fs) {
    if (globalThis.__AUTOLOADER_HEN_FILES) {
        return globalThis.__AUTOLOADER_HEN_FILES;
    }

    const sd = await fs.openSdCard(fs.input.domainSession);
    try {
        // prepareKaihen() fills this cache for the normal flow. Fill it here
        // too, so a manual henboot that runs before prepare does not read the
        // same three files from the SD card again.
        let bootstrap = null;
        let lastError = null;
        for (const path of BOOTSTRAP_PATHS) {
            try {
                bootstrap = fs.readFileAll(sd, path).bytes;
                break;
            } catch (error) {
                lastError = error;
            }
        }

        if (!bootstrap) {
            throw lastError || new Error("kaiHEN bootstrap not found on the SD card");
        }

        const files = {
            bootstrap,
            hen: {length: fs.fileSize(sd, HEN_PATH)},
            game: {length: fs.fileSize(sd, GAME_PATH)}
        };
        globalThis.__AUTOLOADER_HEN_FILES = files;
        return files;
    } finally {
        fs.closeHandle(sd);
    }
}

export async function mapBootstrap(fs, files) {
    const built = makeBootstrapNro(files.bootstrap, fs.sdkBase() + 0x137110n);
    const image = built.image;
    const sdkSource = await fs.sdkAllocate(NRO_SIZE + PAGE, PAGE);
    const heapSource = fs.allocPage(NRO_SIZE + PAGE);
    const sdkInfo = await fs.memoryInfo(sdkSource);
    const heapInfo = await fs.memoryInfo(heapSource);
    const suitable = info => info.rc === 0 && info.type === 5 &&
        info.permission === 3 && info.attributes === 0 &&
        info.ipc === 0 && info.device === 0;
    await fs.stage("HEN: sdk type=" + sdkInfo.type +
        " perm=" + sdkInfo.permission + " attr=" + sdkInfo.attributes +
        " ipc=" + sdkInfo.ipc + " dev=" + sdkInfo.device +
        " | heap type=" + heapInfo.type + " perm=" + heapInfo.permission +
        " attr=" + heapInfo.attributes + " ipc=" + heapInfo.ipc +
        " dev=" + heapInfo.device);
    const source = suitable(sdkInfo) ? sdkSource : heapSource;

    if (!suitable(sdkInfo) && !suitable(heapInfo)) {
        throw new Error("HEN: no heap source passed the type check");
    }

    for (let i = 0; i < PAGE; i += 8) {
        fs.write64(source + BigInt(NRO_SIZE + i), 0n);
    }
    // One write64 per 8 bytes instead of one write32 per 4: the loader's write
    // is a per-call hop and the image is 0x12000 bytes, so this is ~9k calls
    // instead of ~18k. Any 4-byte tail falls back to write32.
    //
    // Do not use get_backing_store() for a native memcpy here: on a real typed
    // array it reads the base pointer at +0x30 as an 8-byte word whose high half
    // is a neighbour field, landing 0x23b4_0000_0000 above the buffer. A memcpy
    // from that address kills the process.
    let at = 0;
    for (; at + 8 <= image.length; at += 8) {
        let word = 0n;
        for (let j = 7; j >= 0; j--) {
            word = (word << 8n) | BigInt(image[at + j]);
        }
        fs.write64(source + BigInt(at), word);
    }
    for (; at + 4 <= image.length; at += 4) {
        const word = (image[at] | (image[at + 1] << 8) |
            (image[at + 2] << 16) | (image[at + 3] << 24)) >>> 0;
        fs.write32(source + BigInt(at), BigInt(word));
    }
    const bss = source + BigInt(NRO_SIZE);
    await fs.stage("HEN: nro source=0x" + source.toString(16) +
        " bss=0x" + bss.toString(16) + " size=0x" + NRO_SIZE.toString(16));
    const handle = await openLdrRo(fs);
    const mapped = await ldrCommand(fs, handle, 0,
                                    [source, NRO_SIZE, bss, PAGE], []);

    if (mapped.transport || mapped.reply.result) {
        throw new Error("ldr:ro MapNro transport=0x" +
            mapped.transport.toString(16) + " result=0x" +
            Number(mapped.reply.result).toString(16));
    }

    const destination = Number(fs.read64(mapped.packet +
        BigInt(mapped.reply.data)));

    if (!(destination > 0 && destination < 0x800000000000)) {
        throw new Error("ldr:ro MapNro returned no destination");
    }

    await verifyMappedSegments(fs, destination);
    await fs.stage("HEN: bootstrap mapped destination=0x" +
        destination.toString(16) + " hen=" + files.hen.length +
        " game=" + files.game.length);
    return {handle, destination, image: NRO_SIZE,
        adapterOffset: built.adapterOffset};
}

async function unloadBootstrap(fs, mapped) {
    const unloaded = await ldrCommand(fs, mapped.handle, 1,
                                      [mapped.destination], []);

    if (unloaded.transport || unloaded.reply.result) {
        throw new Error("ldr:ro UnmapNro transport=0x" +
            unloaded.transport.toString(16) + " result=0x" +
            Number(unloaded.reply.result).toString(16));
    }

    await verifyMappedSegments(fs, mapped.destination, true);
    await fs.stage("HEN: bootstrap unmapped");
}

export async function runKaihen(fs) {
    await fs.stage("HEN: checking the SD kaiHEN layout");
    const files = await readHenFiles(fs);
    await fs.stage("HEN: bootstrap=" + files.bootstrap.length +
        " hen=" + files.hen.length + " game=" + files.game.length);
    const mapped = await mapBootstrap(fs, files);
    // The bootstrap entry is destination+0x80.  Execution needs the FS
    // process's pthread_create/trywait/join offsets; those are discovered in
    // the next stage rather than guessed.
    await fs.stage("HEN: mapped; execution needs the FS pthread offsets");
    return {mapped};
}

function writeString(fs, address, text) {
    for (let i = 0; i < text.length; i += 4) {
        const word = (text.charCodeAt(i) || 0) |
            ((text.charCodeAt(i + 1) || 0) << 8) |
            ((text.charCodeAt(i + 2) || 0) << 16) |
            ((text.charCodeAt(i + 3) || 0) << 24);
        fs.write32(address + BigInt(i), BigInt(word >>> 0));
    }
}

export async function buildBootstrapArgs(fs, mapped) {
    const notifier = fs.notifier;
    const notifierSession = fs.notifierSession();
    const gate = await fs.gate();
    const donor = fs.donor();
    const retained = fs.retained();
    const sm = fs.services.exportedSm;
    const shell = fs.services.shell;
    const monitor = fs.services.dmnt;

    if (!donor || !sm || !shell || !monitor || !notifier) {
        throw new Error("missing FS/PM/notifier state for the bootstrap");
    }

    // The bootstrap's fs_root_session is fsp-srv (IFileSystemProxy):
    // SdReader/SdWriter dispatch OpenSdCardFileSystem (18) and
    // NativePackage dispatches OpenFileSystemWithId (10) on it.  Switch 2
    // needs an initialized root clone (SetCurrentProcess + Control 2), not
    // the raw SM session and not the SD card's IFileSystem object.
    const fsRoot = await fs.openBootstrapRoot();
    const loaderRoot = await fs.services.loaderRoot();
    const fsProcess = fs.services.fsProc
        ? {handle: fs.services.fsProc}
        : await fs.services.exportHandle(0xffff8001);
    const serverCopy = await fs.services.serverCopy(gate.row.receive);

    if (!fsProcess || !fsProcess.handle || !serverCopy || !serverCopy.handle) {
        throw new Error("could not export the FS/server handles");
    }

    const args = fs.allocPage(0x1000);
    const w32 = (o, v) => fs.write32(args + BigInt(o), BigInt(v));
    const w64 = (o, v) => fs.write64(args + BigInt(o), BigInt(v));
    w32(0, retained.candidateHandle);
    w64(8, retained.dataOffset);
    w64(16, retained.dataEntryOffset + 0x20);
    w64(24, gate.row.address);
    w64(32, gate.row.vptr);
    w64(40, gate.targetDomain);
    w64(48, gate.row.metadata);
    w64(56, gate.row.request);
    for (let i = 0; i < 7; i++) {
        w64(64 + i * 8, gate.waiters[i] || 0);
    }
    // BootstrapInput.workers[7] are the FS API worker threads that the
    // native LoaderGate cancels while parking. They live in FS, and this
    // process only holds exported copies, so export each FS handle first.
    const workers = [];

    if (gate.fsWorkers && gate.fsWorkers.length === 7) {
        for (const worker of gate.fsWorkers) {
            const copy = await fs.services.exportHandle(worker.handle);

            if (!copy || !copy.handle) {
                throw new Error("could not export FS API worker 0x" +
                    worker.handle.toString(16));
            }

            workers.push(copy.handle);

            if (!Array.isArray(globalThis.__AUTOLOADER_WORKER_HANDLES)) {
                globalThis.__AUTOLOADER_WORKER_HANDLES = [];
            }

            globalThis.__AUTOLOADER_WORKER_HANDLES.push(copy.handle);
        }
    } else {
        throw new Error("FS API worker group not found (" +
            (gate.fsWorkers ? gate.fsWorkers.length : 0) + "); ring=" +
            (gate.ringSizes || []).join(","));
    }

    await fs.stage("HEN: workers=" + workers.length +
        " fs=" + gate.fsWorkers.map(w => w.size.toString(16)).join("/"));
    for (let i = 0; i < 7; i++) {
        w32(120 + i * 4, workers[i] || 0);
    }
    w32(148, gate.row.receive);
    w32(152, gate.row.wait);
    w32(156, notifier.handle);
    w32(160, serverCopy.handle);
    w32(164, notifier.eventRead);
    w32(168, notifier.eventWrite);
    w64(176, gate.table);
    w64(184, gate.targetDomain);
    w64(192, gate.targetId);
    w64(200, donor.entry);
    w64(208, donor.object);
    w64(216, donor.metadata);
    w64(224, donor.vptr);
    w64(232, 0x040000000000003an);
    w32(240, shell);
    w32(244, monitor);
    w64(248, 0x040000000000003an);
    w32(256, 0x14);
    w32(260, 3);
    w64(264, fs.sdkBase() + 0x142180n);
    // pthread_trywait: the adapter appended after the bootstrap text.
    w64(272, BigInt(mapped.destination) + BigInt(0x80 + mapped.adapterOffset));
    w64(280, fs.sdkBase() + 0x142480n);
    w32(288, sm);
    w32(292, mapped.handle);
    w32(296, fsRoot);
    writeString(fs, args + 300n, "@Sdcard:/kaihen/bin/hen/exefs.nsp\0");
    w32(396, fsProcess.handle);
    w32(400, notifierSession);
    w32(404, loaderRoot);
    await fs.stage("HEN: args built gate=0x" +
        gate.row.address.toString(16) + " workers=" + workers.length +
        " donor=0x" + donor.object.toString(16));
    return {args, fsRoot, loaderRoot, fsProcess, serverCopy};
}

function readBootstrapProgressSafe(fs, built) {
    const r32 = offset => {
        try {
            return Number(fs.read32(built.args + BigInt(offset))) >>> 0;
        } catch {
            return -1;
        }
    };
    const r64 = offset => {
        try {
            return String(fs.read64(built.args + BigInt(offset)));
        } catch {
            return "?";
        }
    };
    return {operation: r32(408), result: r32(412), pid: r64(416),
        gate: r32(424), channel: r32(428)};
}

export async function startBootstrap(fs, mapped, built) {
    await verifyPthreadCode(fs);
    const threadOut = fs.allocPage(0x20);
    fs.write64(threadOut, 0n);
    const create = Number(fs.call_rop(fs.sdkBase() + BigInt(PTHREAD_CODE.create.offset),
                                      threadOut, 0n, BigInt(mapped.destination + 0x80),
                                      built.args)) >>> 0;
    const thread = Number(fs.read64(threadOut));
    await fs.stage("HEN: pthread_create result=0x" + create.toString(16) +
        " thread=0x" + thread.toString(16));

    if (create || !Number.isSafeInteger(thread) || thread <= 0 ||
        thread >= 2 ** 39 || (thread & 7) !== 7) {
        throw new Error("pthread_create failed 0x" + create.toString(16) +
            " thread=0x" + thread.toString(16));
    }

    globalThis.__AUTOLOADER_BOOT_THREAD_LIVE__ = true;
    const waitable = thread - 7;
    const resultOut = fs.allocPage(0x20);
    fs.write64(resultOut, 0n);
    const traceEnabled = globalThis.__AUTOLOADER_BOOT_TRACE !== false &&
        globalThis.__KH_BOOT_TRACE !== false;
    const liveTrace = globalThis.__AUTOLOADER_DEBUG__ === true ||
        globalThis.__BOOT_TRACE_LIVE__ === true;
    const configuredTimeout = Number(globalThis.__AUTOLOADER_BOOT_TIMEOUT_MS);
    const waitMsTimeout = Number.isSafeInteger(configuredTimeout) && configuredTimeout > 0 ?
        configuredTimeout : 20000;
    const startedAt = Date.now();
    const deadline = startedAt + waitMsTimeout;
    const trace = [];
    let lastOperation = 0;

    for (;;) {
        const state = Number(fs.call_rop(fs.sdkBase() + BigInt(PTHREAD_CODE.tryWait.offset),
                                         BigInt(waitable), 0n, 0n)) >>> 0;

        if (state !== 0 && state !== 1) {
            throw new Error("unexpected SDK thread state: " + state);
        }

        if (traceEnabled) {
            let operation = 0;

            try {
                operation = Number(fs.read32(built.args + 408n));
            } catch{ /* trace sampling must not abort the boot */ }

            if (operation !== 0 && operation !== lastOperation) {
                lastOperation = operation;
                trace.push({ms: Date.now() - startedAt, operation});

                if (liveTrace) {
                    await fs.stage("HEN: bootstrap " +
                        (BOOTSTRAP_OPERATION_NAMES[operation] || "op" + operation));
                }
            }
        }

        if (state === 1) {
            break;
        }

        if (Date.now() >= deadline) {
            const elapsed = Date.now() - startedAt;
            const snap = readBootstrapProgressSafe(fs, built);
            const opNum = snap.operation > 0 ? snap.operation : lastOperation;
            const opName = BOOTSTRAP_OPERATION_NAMES[opNum] || "none";
            const traceText = trace.length
                ? formatBootstrapTrace(trace, elapsed)
                : "no steps recorded";

            // Always report this on timeout in normal mode too: otherwise a
            // hung native thread leaves zero evidence of where it stopped.
            try {
                await fs.stage("HEN: BOOT-TRACE timeout (" + elapsed + "ms): " +
                    traceText);
                await fs.stage("HEN: timeout op=" + opNum + "(" + opName +
                    ") result=0x" + (snap.result >>> 0).toString(16) +
                    " pid=" + snap.pid + " gate=0x" +
                    (snap.gate >>> 0).toString(16) + " channel=0x" +
                    (snap.channel >>> 0).toString(16));
            } catch { /* diagnostics must not hide the timeout */ }

            throw new Error("bootstrap thread did not exit in time (" +
                waitMsTimeout + "ms) at op=" + opNum + "(" + opName +
                ") result=0x" + (snap.result >>> 0).toString(16));
        }

        await fs.waitMs(10);
    }

    const join = Number(fs.call_rop(fs.sdkBase() + BigInt(PTHREAD_CODE.join.offset),
                                    BigInt(thread), resultOut, 0n)) >>> 0;
    const returned = Number(fs.read64(resultOut));
    const operation = Number(fs.read32(built.args + 408n));
    const result = Number(fs.read32(built.args + 412n));
    const pid = fs.read64(built.args + 416n);
    const gateRestore = Number(fs.read32(built.args + 424n));
    const channelRestore = Number(fs.read32(built.args + 428n));
    const elapsedMs = Date.now() - startedAt;

    if (traceEnabled && trace.length) {
        await fs.stage("HEN: BOOT-TRACE (" + elapsedMs + "ms): " +
            formatBootstrapTrace(trace, elapsedMs));
    }

    await fs.stage("HEN: join=0x" + join.toString(16) +
        " returned=" + returned + " op=" + operation +
        " result=0x" + result.toString(16) +
        " pid=" + pid.toString() + " gate=0x" +
        gateRestore.toString(16) + " channel=0x" +
        channelRestore.toString(16));

    if (join) {
        throw new Error("pthread_join failed 0x" + join.toString(16));
    }

    // Thread exited and was joined: it can no longer touch handles/state.
    globalThis.__AUTOLOADER_BOOT_THREAD_LIVE__ = false;

    await unloadBootstrap(fs, mapped);

    if (returned !== 0) {
        throw new Error("bootstrap returned error " + returned);
    }

    if (operation !== 10) {
        throw new Error("bootstrap startup operation " + operation +
            " did not reach Complete");
    }

    if (result !== 0) {
        throw new Error("bootstrap startup operation failed: 0x" +
            result.toString(16));
    }

    if (gateRestore !== 0 && gateRestore !== 0xea01) {
        throw new Error("bootstrap gate restore failed: 0x" +
            gateRestore.toString(16));
    }

    if (channelRestore !== 0) {
        throw new Error("bootstrap channel restore failed: 0x" +
            channelRestore.toString(16));
    }

    // BootstrapResult.process_id is 64-bit; report it as a string so
    // JSON.stringify in the henboot command cannot throw on a BigInt.
    return {operation, result, pid: pid.toString(),
        gateRestorePending: gateRestore === 0xea01};
}

export async function henBoot(fs) {
    if (globalThis.__AUTOLOADER_HEN_STARTED) {
        throw new Error("henboot already attempted on this boot");
    }

    globalThis.__AUTOLOADER_HEN_STARTED = true;
    const files = await readHenFiles(fs);
    const mapped = await mapBootstrap(fs, files);
    const built = await buildBootstrapArgs(fs, mapped);
    return await startBootstrap(fs, mapped, built);
}

// Prepare stage: SD layout, cached HEN files, and the RO donor.  The heavy
// lifting lives in the FS module because it needs FS memory; this entry point
// keeps the three stages explicit at the orchestrator level.
export async function prepareKaihen(fs) {
    return await fs.prepareKaihen();
}

// Boot stage: launch the RO title, start it, release the acquisition game,
// open ro:dmnt, then install ldr:ro/HEN.  The primitives come from the FS
// facade; this module owns the order and the kaiHEN parts.
const ACQUISITION_TITLE = RO_TITLE;

// Wait until PM reports the RO title on the new pid. The old code slept a
// flat 2.5 s after StartProcess; the process is usually registered within a
// few hundred milliseconds, so poll and keep that sleep as the cap.
async function waitForRoPid(fs, titleId, pid, timeoutMs) {
    const deadline = Date.now() + timeoutMs;

    for (;;) {
        const current = await fs.pmProcessId(titleId);

        if (current === pid) {
            return true;
        }

        if (Date.now() >= deadline) {
            return false;
        }

        await fs.waitMs(50);
    }
}

export async function bootKaihen(fs) {
    if (globalThis.__AUTOLOADER_LAUNCH_ATTEMPTED) {
        throw new Error("this boot already ran a kaiHEN launch attempt; power-cycle the console before running again");
    }

    await fs.stage("KAIHEN BOOT: querying the acquisition process");
    const original = await fs.pmProcessId(ACQUISITION_TITLE);
    await fs.stage("KAIHEN BOOT: acquisition pid=" + original);

    globalThis.__AUTOLOADER_LAUNCH_ATTEMPTED = true;
    const pid = await fs.launchRo(2);
    await fs.stage("KAIHEN BOOT: RO pid=" + pid);

    if (original && (original <= 1 || pid === original)) {
        throw new Error("RO replacement pid is not distinct from the original: original=" +
            original + " launched=" + pid);
    }

    const launchedProgram = await fs.pmProgramId(pid);
    const originalProgram = original ? await fs.pmProgramId(original) : 0n;

    if (launchedProgram !== ACQUISITION_TITLE ||
        (original && originalProgram !== ACQUISITION_TITLE)) {
        throw new Error("PM program id mismatch: launched=0x" +
            launchedProgram.toString(16) + " original=0x" +
            originalProgram.toString(16));
    }

    await fs.stage("KAIHEN BOOT: PM program id verified pid=" + pid +
        (original ? " original=" + original : ""));

    // Seedsow order: the stock RO must be gone before the replacement starts,
    // or the duplicate ldr:ro registration faults the console.
    if (original) {
        await fs.pmCommand("terminate", original);
    }

    await fs.pmCommand("start", pid);
    const started = await waitForRoPid(fs, ACQUISITION_TITLE, pid, 2500);
    await fs.stage("KAIHEN BOOT: RO on the title pid=" + started);

    // The reference chain starts the replacement and terminates the original
    // without a fixed settle; ro:dmnt appears as soon as the replacement is
    // registered. Retry the service open instead of sleeping 2.5 s.
    const deadline = Date.now() + 2500;
    for (;;) {
        try {
            await fs.openRoDmnt();
            break;
        } catch (error) {
            if (Date.now() >= deadline) {
                throw error;
            }

            await fs.waitMs(20);
        }
    }
    await fs.stage("KAIHEN BOOT: ro:dmnt is open");
    return await henBoot(fs);
}

export function createKaihen(fs) {
    return {
        apiVersion: 1,
        prepare: () => prepareKaihen(fs),
        install: () => henBoot(fs),
        boot: () => bootKaihen(fs),
        commands: () => ({
            hencheck: async () => {
                const sd = await fs.sdHandle();
                const parts = [];
                for (const path of ["/kaihen", "/kaihen/bin",
                    "/kaihen/bin/hen", "/kaihen/bin/game", "/kaihen/bin/ro"]) {
                    const list = fs.ipcListDirectory(sd, path, 3);
                    parts.push(path + "=" + list.entries.map(e =>
                        e.name + ":" + e.size).join("|"));
                }
                await fs.stage("HENCHECK: " + parts.join(" ; "));
                return "OK " + parts.join(" ; ");
            },
            ldrro: async () => {
                try {
                    const handle = await openLdrRo(fs);
                    return "OK handle=0x" + handle.toString(16);
                } catch (error) {
                    return "ERR " + (error && error.message ? error.message : error);
                }
            },
            henboot: async () => {
                try {
                    const result = await henBoot(fs);
                    return "OK " + JSON.stringify(result);
                } catch (error) {
                    return "ERR " + (error && error.message ? error.message : error);
                }
            }
        })
    };
}
