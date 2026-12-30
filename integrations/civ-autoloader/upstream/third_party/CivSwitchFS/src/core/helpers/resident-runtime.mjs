/*
 * Resident VM runtime on the console.
 *
 * Solanum installs the interpreter core once in its owned allocation, then runs a
 * program by calling longjmp(entryContext) on its RPC thread. The core's return
 * block longjmps back into the RAW context with DONE_VALUE or ERROR_VALUE.
 *
 * The payload has no RPC thread, so the core runs on a raw kernel thread whose
 * entry is GADGET_LONGJMP(entryContext). Its return context is a one-step raw
 * frame that ends in SVC_ExitThread, so the worker leaves the kernel when the
 * program reaches a terminal. The host waits for that thread and reads the core
 * state (terminal, result) plus the program state straight from memory.
 *
 * The builders work in Number addresses; every console address fits in 53 bits,
 * so the BigInt primitives are converted at this boundary only.
 */

import coreRuntime from "../runtime.mjs";
import {isVerboseLogging, verboseLog} from "../logger.mjs";
import {
    buildVMProgram,
    buildVMFrame,
    buildResidentCore,
    lowerResidentProgram,
    invocationState,
    CORE,
    DONE_VALUE,
    ERROR_VALUE,
    SENTINEL,
    PROGRAM_FIELD,
    ROW_BYTES_PROGRAM
} from "./resident-vm.mjs";

const {
    GADGET_CALL4,
    GADGET_LOAD_TABLE,
    GADGET_LONGJMP,
    GADGET_MEMCPY,
    GADGET_SAVE_RESULT,
    RAW_THREAD_STACK_SIZE,
    SVC_ExitThread,
    allocPage,
    buildRawFrame,
    closeRawThread,
    createRawWorker,
    findIntrinsics,
    intrinsicResolutionReport,
    read64,
    readMemoryBytes,
    sdkAnchorNumber,
    startRawWorker,
    waitRawThread,
    writeMemoryBytes
} = coreRuntime;

const PAGE_SIZE = 4096;
const CORE_FRAME_LIMIT = 0x40000;
const CORE_STATE_BYTES = 0x1000;
const CORE_TABLE_BYTES = 0x4000;
const PROGRAM_STATE_BYTES = 0x4000;
const MEASURE_TABLE_BASE = 0x2000000;
const MEASURE_TABLE_LIMIT = 0x4000000;
const MEASURE_FRAME_BASE = 0x50000000;
const VM_WORKER_HEADROOM = 0x10000;
const DEFAULT_RUN_TIMEOUT_NS = 1000000000n;

const alignPage = value => Math.ceil(value / PAGE_SIZE) * PAGE_SIZE;

/*
 * Every intrinsic the builders can reference on this build. callX19 and
 * memoryLessThan64 are missing from the Civ VII SDK text: the first only feeds
 * raw byte branches, which the resident VM never emits, and the second is unused.
 */
const INTRINSIC_NAMES = Object.freeze([
    "equal64", "and32", "normalizeStatus", "scaleBool8",
    "memoryEqual64", "memoryEqualValue64",
    "memoryNonzero64", "memoryZero64", "memoryNonzero32", "memoryZero32",
    "store64", "store32", "load64", "load32",
    "addMemory64", "incrementMemory64", "decrementMemory64", "decrement64",
    "discardResult64", "identityArgument2", "subtract8"
]);

let cachedCode = null;

/*
 * Resolve the sdk-relative code table the builders expect. An unaligned anchor
 * would fail their page check, so in that case they receive sdk 0 and absolute
 * code addresses instead; sdk + offset still lands on the same instruction.
 */
function residentCode() {
    if (cachedCode) {
        return cachedCode;
    }

    const anchor = sdkAnchorNumber();
    const sdk = anchor % PAGE_SIZE === 0 ? anchor : 0;
    const table = {};
    const add = (name, address) => {
        table[name] = {offset: Number(BigInt(address) - BigInt(sdk))};
    };

    add("memcpy", GADGET_MEMCPY);
    add("longjmp", GADGET_LONGJMP);
    add("loadTable", GADGET_LOAD_TABLE);
    add("saveResult64", GADGET_SAVE_RESULT);
    add("call4", GADGET_CALL4);
    add("exit", SVC_ExitThread);

    const resolutionStartedAt = Date.now();
    const intrinsics = findIntrinsics(INTRINSIC_NAMES);
    const resolutionMs = Date.now() - resolutionStartedAt;

    for (const name of INTRINSIC_NAMES) {
        add(name, intrinsics[name]);
    }

    add("identity64", intrinsics.identity64);
    cachedCode = {sdk, table};
    reportIntrinsicResolution(resolutionMs);
    return cachedCode;
}

/*
 * Name the intrinsic resolution in the verbose log. The offset table answers each name
 * with a couple of word checks; a name whose pattern moved pays the text scan instead,
 * and that scan is what the line has to expose so it is never mistaken for the build
 * work that follows it.
 */
function reportIntrinsicResolution(elapsedMs) {
    if (!isVerboseLogging()) {
        return;
    }

    const report = intrinsicResolutionReport();

    if (!report) {
        return;
    }

    const scanned = report.scanned.map(entry =>
        entry.name + "@0x" + entry.offset.toString(16));
    const scanPart = scanned.length
        ? scanned.join(",") + " in " + report.scanMs + " ms"
        : "none";

    verboseLog("SDK INTRINSICS: " + report.requested + " resolved in " + elapsedMs +
        " ms · table=" + report.fromTable + " cached=" + report.cached +
        " · scan=" + scanPart).catch(() => {});
}

/*
 * Build and install the resident interpreter core.
 *
 * Mirrors Solanum's ensureResidentCore: frame, state and row table are built once
 * and written to memory. The return context is a raw frame whose single step is
 * SVC_ExitThread, and the reusable raw-thread buffers live with the core so
 * repeated runs do not allocate a fresh 64 KiB stack each time.
 */
function installResidentCore(scheduling) {
    const code = residentCode();
    const frameBase = Number(allocPage(CORE_FRAME_LIMIT));
    const stateBase = Number(allocPage(CORE_STATE_BYTES));
    const tableBase = Number(allocPage(CORE_TABLE_BYTES));
    const exitFrame = buildRawFrame([{fn: SVC_ExitThread, args: [0n, 0n, 0n, 0n]}]);
    const returnContext = Number(exitFrame.frame);
    const built = buildResidentCore({
        base: frameBase,
        limit: CORE_FRAME_LIMIT,
        sdk: code.sdk,
        code: code.table,
        stateBase,
        tableBase,
        returnContext
    });

    writeMemoryBytes(BigInt(frameBase), built.frame);
    writeMemoryBytes(BigInt(stateBase), built.state);
    writeMemoryBytes(BigInt(tableBase), built.table);

    return {
        code,
        scheduling,
        geometry: {frameBase, stateBase, tableBase, returnContext},
        entryContext: built.entryContext,
        exitFrame: exitFrame.frame,
        frameBytes: built.frame.length,
        stateBytes: built.state.length,
        tableBytes: built.table.length,
        reusable: {
            stack: allocPage(RAW_THREAD_STACK_SIZE),
            handleBuf: allocPage(0x10),
            waitBuf: allocPage(0x20)
        }
    };
}

/* Reserve the program state page: program blocks may address it directly. */
function allocateProgramState() {
    return Number(allocPage(PROGRAM_STATE_BYTES));
}

/*
 * Structural signature of a VM program, keyed for the compiled-size caches.
 *
 * A frame's length and a lowered table's bytes follow the program's structure: the blocks,
 * their branch or terminal shape, the calls with the kinds of their arguments, and the state
 * size. The addresses inside those arguments change on every attempt, so they collapse to
 * their kind; function addresses stay, because the frame builder selects the stackless
 * classification from them. A wave whose composition changes the plan's shape misses the cache.
 */
function argumentShape(value) {
    if (value === null || value === undefined) {
        return null;
    }

    const type = typeof value;

    if (type === "string") {
        return value;
    }

    if (type === "object") {
        if (Array.isArray(value)) {
            return value.map(argumentShape);
        }

        const shape = {};

        for (const key of Object.keys(value).sort()) {
            /* `bits` selects the load width (4 or 8 bytes), so its value is structural. */
            shape[key] = key === "bits" ? Number(value[key]) : argumentShape(value[key]);
        }

        return shape;
    }

    return type;
}

function callShape(call) {
    const fn = call?.function ?? call?.fn;
    let functionShape = null;

    if (typeof fn === "object" && fn !== null) {
        functionShape = argumentShape(fn);
    } else if (fn !== undefined && fn !== null) {
        functionShape = Number(fn);
    }

    return {
        fn: functionShape,
        args: Array.isArray(call?.args) ? call.args.map(argumentShape) : null,
        saved: call?.saveResultTo !== undefined && call?.saveResultTo !== null,
        discarded: call?.discardResult === true
    };
}

function testShape(test) {
    if (test === null || test === undefined) {
        return null;
    }

    /* A direct-result test names a prefix call by index: that index is structural. */
    if (typeof test === "object" && !Array.isArray(test) &&
        Object.keys(test).join() === "result") {
        return {result: Number(test.result)};
    }

    return callShape(test);
}

function blockShape(block) {
    return {
        normalized: block?.normalized === true,
        zero: block?.zero ?? null,
        nonzero: block?.nonzero ?? null,
        test: testShape(block?.test),
        calls: Array.isArray(block?.calls) ? block.calls.map(callShape) : null,
        prefix: Array.isArray(block?.prefix) ? block.prefix.map(callShape) : null
    };
}

function programShape(program) {
    const blocks = program?.blocks && typeof program.blocks === "object" ? program.blocks : {};

    return JSON.stringify({
        entry: program?.entry ?? null,
        state: program?.state?.length ?? 0,
        prefix: Array.isArray(program?.prefix) ? program.prefix.map(callShape) : null,
        blocks: Object.keys(blocks).sort().map(name => [name, blockShape(blocks[name])])
    });
}

const residentTableSizeCache = new Map();
const workerSizeCache = new Map();

/*
 * Lower once on placeholder bases to measure the table, then reuse the size per shape.
 *
 * The real program is still compiled and lowered at its allocated bases on every attempt;
 * only the throwaway measuring pass is paid once per shape.
 */
function residentTableBytes(code, program, stateBase) {
    const shape = programShape(program);
    const cached = residentTableSizeCache.get(shape);

    if (cached !== undefined) {
        return cached;
    }

    const measured = buildVMProgram({sdk: code.sdk, stateBase,
        tableBase: MEASURE_TABLE_BASE, program});
    const sized = lowerResidentProgram({compiled: measured, sdk: code.sdk,
        code: code.table, base: MEASURE_TABLE_BASE, limit: MEASURE_TABLE_LIMIT, stateBase});
    const bytes = alignPage(sized.bytes);

    residentTableSizeCache.set(shape, bytes);
    return bytes;
}

/* Measure a worker frame once per shape; the 64 KiB headroom covers the base's low bits. */
function workerFrameSizes(code, program, stateBase) {
    const shape = programShape(program);
    const cached = workerSizeCache.get(shape);

    if (cached) {
        return cached;
    }

    const placeholder = buildVMProgram({sdk: code.sdk, stateBase,
        tableBase: MEASURE_TABLE_BASE, program});
    const measured = buildVMFrame(MEASURE_FRAME_BASE, code.sdk, placeholder, code.table,
                                  {measureOnly: true});
    const sizes = {
        frameBytes: alignPage(measured.frameBytes + VM_WORKER_HEADROOM),
        tableBytes: alignPage(measured.imageBytes)
    };

    workerSizeCache.set(shape, sizes);
    return sizes;
}

/*
 * Compile and install one program in the resident row format.
 *
 * The caller owns the program state page because its blocks can address that
 * state by absolute address. The table region is allocated here: the table's
 * size is measured once per program shape on placeholder bases, then the
 * program is compiled and lowered against the real pages.
 */
function prepareResidentVM(core, options) {
    const {program, stateBase} = options;
    const code = core.code;

    if (!Number.isSafeInteger(stateBase) || stateBase <= 0 || stateBase % 8 !== 0) {
        throw new Error("resident VM program needs an aligned state base");
    }

    const tableBytes = residentTableBytes(code, program, stateBase);
    const tableBase = Number(allocPage(tableBytes));
    const compiled = buildVMProgram({sdk: code.sdk, stateBase, tableBase, program});
    const lowered = lowerResidentProgram({compiled, sdk: code.sdk, code: code.table,
        base: tableBase, limit: tableBase + tableBytes, stateBase});

    writeMemoryBytes(BigInt(tableBase), lowered.image);

    if (lowered.state.length) {
        writeMemoryBytes(BigInt(stateBase), lowered.state);
    }

    return {
        stateBase,
        tableBase,
        tableBytes,
        entry: lowered.entry,
        rows: lowered.rows,
        sourceRows: lowered.sourceRows,
        terminals: lowered.terminals,
        stateBytes: lowered.state.length,
        userStateBytes: compiled.proof.userStateBytes,
        initialState: lowered.state
    };
}

/*
 * Run a prepared program to a terminal on a raw worker thread.
 *
 * Stages the invocation state (current = entry, terminal = SENTINEL), starts the
 * raw thread at the core's step context, waits for it to leave through the return
 * frame, then reads the core state and the program state back. A terminal still
 * equal to SENTINEL means the core took its error path (longjmp with
 * ERROR_VALUE) instead of storing a terminal and returning DONE_VALUE.
 */
function runResidentVM(core, prepared, options = {}) {
    const scheduling = options.scheduling ?? core.scheduling;

    if (!scheduling) {
        return {ok: false, error: "resident VM run needs thread scheduling"};
    }

    if (options.state && options.state.length) {
        writeMemoryBytes(BigInt(prepared.stateBase), options.state);
    }

    writeMemoryBytes(BigInt(core.geometry.stateBase), invocationState(prepared.entry));

    const worker = createRawWorker(BigInt(core.entryContext), scheduling,
                                   options.reusable ?? core.reusable);

    if (worker.rc !== 0) {
        return {ok: false, error: "raw worker create failed: 0x" + worker.rc.toString(16)};
    }

    const started = startRawWorker(worker);

    if (started !== 0) {
        closeRawThread(worker.handle);
        return {ok: false, error: "raw worker start failed: 0x" + started.toString(16)};
    }

    const wait = waitRawThread(worker.handle,
                               options.timeoutNs ?? DEFAULT_RUN_TIMEOUT_NS,
                               options.reusable?.waitBuf ?? core.reusable.waitBuf);

    if (wait !== 0) {
        return {ok: false, timedOut: true, handle: worker.handle,
            error: "resident VM worker did not exit: 0x" + wait.toString(16)};
    }

    closeRawThread(worker.handle);

    const terminalValue = read64(BigInt(core.geometry.stateBase + CORE.terminal));
    const result = read64(BigInt(core.geometry.stateBase + CORE.result));
    const terminalId = Number(terminalValue);
    const returned = terminalValue === SENTINEL ? ERROR_VALUE : DONE_VALUE;
    let terminal = null;

    if (returned === DONE_VALUE && terminalId >= 0 &&
        terminalId < prepared.terminals.length) {
        terminal = prepared.terminals[terminalId];
    }

    const state = prepared.stateBytes ?
        readMemoryBytes(BigInt(prepared.stateBase), prepared.stateBytes) : null;

    return {ok: terminal !== null, returned, terminal, result, state};
}

/*
 * Build and install one basic-block VM frame worker.
 *
 * A VM worker is a self-contained frame: it runs its program directly, writes
 * each row result into its own descriptor row at tableBase, and leaves through
 * SVC_ExitThread. The layout keeps its control contexts inside one 64 KiB window
 * relative to the base, so the frame size depends on the base's low 16 bits; the
 * allocation therefore keeps one extra 64 KiB of headroom over the placeholder
 * measurement.
 *
 * The caller owns the state page, as for the resident programs. `installMs` carries the wall
 * time of each stage, so the pool sums them into one verbose line instead of leaving the
 * frame builder as an opaque block between two log entries.
 */
function installVMWorker(options) {
    const {program, stateBase} = options;
    const startedAt = Date.now();
    const code = residentCode();
    const codeDoneAt = Date.now();

    if (!Number.isSafeInteger(stateBase) || stateBase <= 0 || stateBase % 8 !== 0) {
        throw new Error("VM worker needs an aligned state base");
    }

    const sizes = workerFrameSizes(code, program, stateBase);
    const sizesDoneAt = Date.now();
    const frameBytes = sizes.frameBytes;
    const tableBytes = sizes.tableBytes;
    const frameBase = Number(allocPage(frameBytes));
    const tableBase = Number(allocPage(tableBytes));
    const allocDoneAt = Date.now();
    const compiled = buildVMProgram({sdk: code.sdk, stateBase, tableBase, program});
    const compileDoneAt = Date.now();
    const built = buildVMFrame(frameBase, code.sdk, compiled, code.table);
    const frameDoneAt = Date.now();

    if (built.frame.length > frameBytes) {
        throw new Error("VM worker frame exceeded its allocated pages");
    }

    writeMemoryBytes(BigInt(frameBase), built.frame);
    writeMemoryBytes(BigInt(tableBase), built.image);

    if (built.state.length) {
        writeMemoryBytes(BigInt(stateBase), built.state);
    }

    const writeDoneAt = Date.now();
    const reusable = {
        stack: allocPage(RAW_THREAD_STACK_SIZE),
        handleBuf: allocPage(0x10),
        waitBuf: allocPage(0x20)
    };
    const reusableDoneAt = Date.now();

    return {
        base: frameBase,
        frameBytes,
        tableBase,
        tableBytes,
        stateBase,
        stateBytes: built.state.length,
        imageBytes: built.image.length,
        entryContext: built.proof.entryContext,
        terminals: built.proof.terminals,
        terminalRows: built.proof.terminalRows,
        reusable: reusable,
        installMs: {
            code: codeDoneAt - startedAt,
            sizes: sizesDoneAt - codeDoneAt,
            alloc: (allocDoneAt - sizesDoneAt) + (reusableDoneAt - writeDoneAt),
            compile: compileDoneAt - allocDoneAt,
            frame: frameDoneAt - compileDoneAt,
            write: writeDoneAt - frameDoneAt
        }
    };
}

/* Start a VM worker frame on a raw kernel thread. */
function startVMWorker(worker, options = {}) {
    const scheduling = options.scheduling ?? worker.scheduling;

    if (!scheduling) {
        return {ok: false, error: "VM worker start needs thread scheduling"};
    }

    const raw = createRawWorker(BigInt(worker.entryContext), scheduling,
                                options.reusable ?? worker.reusable);

    if (raw.rc !== 0) {
        return {ok: false, error: "raw worker create failed: 0x" + raw.rc.toString(16)};
    }

    const started = startRawWorker(raw);

    if (started !== 0) {
        closeRawThread(raw.handle);
        return {ok: false, error: "raw worker start failed: 0x" + started.toString(16)};
    }

    worker.handle = raw.handle;
    return {ok: true, handle: raw.handle};
}

/*
 * Read a VM worker's terminal from its row image: the terminal row whose result
 * slot left SENTINEL names the terminal, and that slot holds the result.
 */
function inspectVMWorker(worker) {
    let terminal = null;
    let result = null;

    for (const [terminalId, row] of Object.entries(worker.terminalRows)) {
        const value = read64(BigInt(worker.tableBase +
            row * ROW_BYTES_PROGRAM + PROGRAM_FIELD.result));

        if (value !== SENTINEL) {
            terminal = worker.terminals[Number(terminalId)] ?? null;
            result = value;
            break;
        }
    }

    const state = worker.stateBytes ?
        readMemoryBytes(BigInt(worker.stateBase), worker.stateBytes) : null;

    return {terminal, result, state};
}

/* Wait for a VM worker thread to leave through SVC_ExitThread and read it back. */
function joinVMWorker(worker, options = {}) {
    if (!worker.handle) {
        return {ok: false, error: "VM worker is not running"};
    }

    const wait = waitRawThread(worker.handle,
                               options.timeoutNs ?? DEFAULT_RUN_TIMEOUT_NS,
                               options.reusable?.waitBuf ?? worker.reusable?.waitBuf);

    if (wait !== 0) {
        return {ok: false, timedOut: true, handle: worker.handle,
            error: "VM worker did not exit: 0x" + wait.toString(16)};
    }

    closeRawThread(worker.handle);
    worker.handle = 0;

    const inspected = inspectVMWorker(worker);

    return {ok: inspected.terminal !== null, ...inspected};
}

/* Run a VM worker frame to its terminal: start, join, read result and state. */
function runVMWorker(worker, options = {}) {
    const started = startVMWorker(worker, options);

    if (!started.ok) {
        return started;
    }

    return joinVMWorker(worker, options);
}

export {
    installResidentCore,
    allocateProgramState,
    prepareResidentVM,
    runResidentVM,
    installVMWorker,
    startVMWorker,
    inspectVMWorker,
    joinVMWorker,
    runVMWorker,
    residentCode
};
