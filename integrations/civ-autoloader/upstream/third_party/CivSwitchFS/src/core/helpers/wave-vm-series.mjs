/*
 * Resident VM preparation for the copy series.
 *
 * One invocation prepares a single copy wave without returning to the host between
 * the heap churn and the group build:
 *
 *   dirty write -> reset packets/gates -> stage payload
 *       -> clone factory root -> ConvertToDomain -> counters -> 59 cmd-1200 -> wrap
 *
 * The persistent factory session stays host-side; only its root handle is cloned and
 * converted here. The host still runs the worker pool and analyzes the wave, so the
 * evidence gates and the readback keep their existing meaning.
 */

import coreRuntime from "../runtime.mjs";
import {
    allocateProgramState,
    installResidentCore,
    prepareResidentVM,
    residentCode,
    runResidentVM
} from "./resident-runtime.mjs";
import {COPY_PIECE_COUNT, buildCopyPayloadPieces} from "./wave.mjs";

const {
    allocPage,
    closeHandle,
    machineSdkFunctions,
    prepPacket,
    readMemoryBytes,
    write16,
    write32,
    write64,
    writeMemoryBytes,
    writeStr,
    writeXDesc
} = coreRuntime;

const PAGE_BYTES = 0x1000;
const TEMPLATE_BYTES = 0x200;
const VECTOR_BYTES = 0x80;
const COUNTER_DATA = 0x20;
const COUNTER_FREE = COUNTER_DATA + 5 * 8;
const RESERVATION_BYTES = 59 * 208;

export const VM_SERIES_STATE = Object.freeze({
    memberHandle: 0x00,
    factorySession: 0x08,
    factoryRoot: 0x10,
    rootSession: 0x18,
    savedHandle: 0x20,
    rootObj: 0x28,
    outer: 0x30,
    createRemaining: 0x38,
    cloneTransport: 0x40,
    cloneResult: 0x48,
    convertTransport: 0x50,
    convertResult: 0x58,
    beforeFree: 0x60,
    heldFree: 0x68,
    wrapTransport: 0x70,
    wrapResult: 0x78,
    openTransport: 0x80,
    writerHandle: 0x88,
    writeTransport: 0x90,
    writeResult: 0x98,
    closeResult: 0xA0,
    triggerSource: 0xA8,
    fragmentSources: Object.freeze([0xB0, 0xB8, 0xC0, 0xC8]),
    allocationCheck: 0xD0,
    phase: 0xD8
});

const VM_SERIES_STATE_BYTES = 0xE0;

/*
 * Build the payload pieces for every copy step once. Every step shares the fixed
 * PAYLOAD_BYTES geometry, so all pieces are full 0x800 slots and the reset packet
 * descriptors already match them.
 */
export function buildVmCopySeriesPayloads({steps, config}) {
    if (!Array.isArray(steps) || steps.length === 0) {
        return {ok: false, error: "copy series has no steps"};
    }

    const slotSize = Number(config.SLOT_SIZE);

    if (!Number.isSafeInteger(slotSize) || slotSize <= 0) {
        return {ok: false, error: "copy series slot size is invalid"};
    }

    const piecesByStep = [];

    for (const [index, step] of steps.entries()) {
        const built = buildCopyPayloadPieces(step.bytes, config);

        if (!built.configured) {
            return {ok: false, error: "step " + (index + 1) + ": " + built.error};
        }

        if (built.pieces.length !== COPY_PIECE_COUNT ||
            !built.pieces.every(piece => piece.length === slotSize)) {
            return {ok: false, error: "step " + (index + 1) + " has a short payload piece"};
        }

        piecesByStep.push(built.pieces);
    }

    return {ok: true, piecesByStep, pieceCount: COPY_PIECE_COUNT,
        pieceBytes: COPY_PIECE_COUNT * slotSize};
}

/*
 * Compile the series-preparation graph.
 *
 * The state offsets are exported in VM_SERIES_STATE so the host writes the per-run
 * handles and payload pointers without recompiling the program.
 */
export function buildVmCopySeriesProgram(context) {
    const {
        sdk, code, functions, stateBase,
        dirty, resets, gatesBlock, triggerBuf, fragmentSources, slotSize,
        controlTemplate, controlWork, cloneTemplate, cloneWork,
        createTemplate, createWork, counterTemplate, counterWork,
        beforeVector, afterVector, releasePacket,
        reservedCount = 59
    } = context;
    const S = VM_SERIES_STATE;
    const at = offset => stateBase + offset;
    const call = (offset, args = [0, 0, 0, 0], saveResultTo) => ({
        function: sdk + offset, args,
        ...(saveResultTo === undefined ? {} : {saveResultTo})
    });
    const rop = (name, args, saveResultTo) => call(code[name].offset, args, saveResultTo);
    const sdkFn = (name, args, saveResultTo) => call(functions[name].offset, args, saveResultTo);
    const copy = (destination, source, bytes) => rop("memcpy", [destination, source, bytes, 0]);
    const send = (packet, handle, saveResultTo) =>
        call(functions.send.offset, [handle, packet, 4096, 0], saveResultTo);
    const load32 = (address, saveResultTo) => rop("load32", [address, 0, 0, 0], saveResultTo);
    const load64 = (address, saveResultTo) => rop("load64", [address, 0, 0, 0], saveResultTo);
    const store32 = (address, value) => rop("store32", [address, value, 0, 0]);
    const store64 = (address, value) => rop("store64", [address, value, 0, 0]);
    const identity = value => call(code.identity64.offset, [value, 0, 0, 0]);
    const zero64 = address => rop("memoryZero64", [address, 0, 0, 0]);
    const equal32 = (address, value) => rop("equal64", [{u32: address}, value, 0, 0]);
    const nonzero32 = address => rop("memoryNonzero32", [address, 0, 0, 0]);
    const branch = (test, zero, nonzero, prefix = []) =>
        ({prefix, test, normalized: true, zero, nonzero});
    const jump = (prefix, target) => branch(identity(1), target, target, prefix);
    const combinedBranch = (tests, zero, nonzero) => {
        const calls = [...tests];
        let result = 0;

        for (let index = 1; index < tests.length; index++) {
            calls.push(rop("and32", [{result, bits: 32}, {result: index, bits: 32}, 0, 0]));
            result = calls.length - 1;
        }

        return branch({result}, zero, nonzero, calls);
    };
    const terminal = value => ({calls: [identity(value)]});
    const readCounters = (vector, freeOffset) => [
        copy(counterWork, counterTemplate, TEMPLATE_BYTES),
        send(counterWork, {state32: S.rootSession}),
        copy(counterWork, counterTemplate, TEMPLATE_BYTES),
        send(counterWork, {state32: S.rootSession}),
        copy(vector, counterWork + COUNTER_DATA, VECTOR_BYTES),
        load64(counterWork + COUNTER_FREE, at(freeOffset))
    ];
    const blocks = {};

    blocks.start = branch(nonzero32(at(S.phase)), "scratch-start", "group-start");
    blocks["scratch-start"] = jump([
        copy(dirty.openWork, dirty.openTemplate, TEMPLATE_BYTES),
        send(dirty.openWork, {state32: S.savedHandle}, at(S.openTransport)),
        load32(dirty.openWork + 12, at(S.writerHandle)),
        copy(dirty.writeWork, dirty.writeTemplate, TEMPLATE_BYTES),
        send(dirty.writeWork, {state32: S.writerHandle}, at(S.writeTransport)),
        load32(dirty.writeWork + 24, at(S.writeResult)),
        sdkFn("close", [{state32: S.writerHandle}, 0, 0, 0], at(S.closeResult))
    ], "dirty-check");

    blocks["dirty-check"] = combinedBranch([
        zero64(at(S.openTransport)),
        nonzero32(at(S.writerHandle)),
        zero64(at(S.writeTransport)),
        equal32(at(S.writeResult), 0),
        zero64(at(S.closeResult))
    ], "dirty-failed", "scratch-prepare");

    blocks["scratch-prepare"] = jump([
        sdkFn("memset", [gatesBlock, 0, 0x10000, 0]),
        ...resets.map(entry => copy(entry.packet, entry.backup, PAGE_BYTES)),
        copy(triggerBuf, {state64: S.triggerSource}, slotSize),
        ...fragmentSources.map((entry, index) =>
            copy(entry.buffer, {state64: S.fragmentSources[index]}, slotSize))
    ], "scratch-ready");

    blocks["group-start"] = jump([
        copy(cloneWork, cloneTemplate, TEMPLATE_BYTES),
        store32(cloneWork + 32, {state32: S.factoryRoot}),
        send(cloneWork, {state32: S.factorySession}, at(S.cloneTransport)),
        load32(cloneWork + 12, at(S.memberHandle)),
        load32(cloneWork + 24, at(S.cloneResult))
    ], "clone-check");

    blocks["clone-check"] = combinedBranch([
        zero64(at(S.cloneTransport)),
        equal32(at(S.cloneResult), 0),
        nonzero32(at(S.memberHandle))
    ], "clone-failed", "convert");

    blocks.convert = jump([
        copy(controlWork, controlTemplate, TEMPLATE_BYTES),
        send(controlWork, {state32: S.memberHandle}, at(S.convertTransport)),
        load32(controlWork + 24, at(S.convertResult)),
        load32(controlWork + 32, at(S.rootObj)),
        store32(createTemplate + 20, {state32: S.rootObj})
    ], "convert-check");

    blocks["convert-check"] = combinedBranch([
        zero64(at(S.convertTransport)),
        equal32(at(S.convertResult), 0),
        nonzero32(at(S.rootObj))
    ], "convert-failed", "read-before");

    blocks["read-before"] = jump([
        ...readCounters(beforeVector, S.beforeFree),
        store64(at(S.createRemaining), BigInt(reservedCount))
    ], "create-loop");

    blocks["create-loop"] = {
        prefix: [
            copy(createWork, createTemplate, TEMPLATE_BYTES),
            send(createWork, {state32: S.memberHandle}),
            rop("decrementMemory64", [at(S.createRemaining), 0, 0, 0])
        ],
        test: rop("memoryNonzero64", [at(S.createRemaining), 0, 0, 0]),
        normalized: true,
        zero: "read-after",
        nonzero: "create-loop"
    };

    blocks["read-after"] = jump([
        ...readCounters(afterVector, S.heldFree),
        copy(controlWork, controlTemplate, TEMPLATE_BYTES),
        send(controlWork, {state32: S.memberHandle}, at(S.wrapTransport)),
        load32(controlWork + 24, at(S.wrapResult)),
        load32(controlWork + 32, at(S.outer)),
        store32(releasePacket + 20, {state32: S.outer})
    ], "wrap-check");

    blocks["wrap-check"] = combinedBranch([
        zero64(at(S.wrapTransport)),
        equal32(at(S.wrapResult), 0),
        nonzero32(at(S.outer))
    ], "wrap-failed", "check-delta");

    blocks["check-delta"] = jump([
        copy(at(S.allocationCheck), at(S.heldFree), 8),
        rop("addMemory64", [at(S.allocationCheck), BigInt(reservedCount * 208), 0, 0])
    ], "delta-check");

    blocks["delta-check"] = combinedBranch([
        rop("memoryEqual64", [at(S.beforeFree), at(S.allocationCheck), 0, 0])
    ], "delta-failed", "prepared");

    blocks["scratch-ready"] = terminal(1);
    blocks["dirty-failed"] = terminal(0);
    blocks["clone-failed"] = terminal(0);
    blocks["convert-failed"] = terminal(0);
    blocks["wrap-failed"] = terminal(0);
    blocks["delta-failed"] = terminal(0);
    blocks.prepared = terminal(1);

    return {
        program: {
            state: new Uint8Array(VM_SERIES_STATE_BYTES),
            entry: "start",
            prefix: [identity(0)],
            blocks
        },
        stateBytes: VM_SERIES_STATE_BYTES
    };
}

function pageAddress() {
    return allocPage(PAGE_BYTES);
}

function isValidSeriesOutput(output) {
    const {member, rootObj, outer, transports, values, allocationDelta} = output;

    return Boolean(member) &&
        Boolean(rootObj) &&
        Boolean(outer) &&
        values.cloneResult === 0 &&
        values.convertResult === 0 &&
        values.wrapResult === 0 &&
        values.writeResult === 0 &&
        transports.clone === 0n &&
        transports.convert === 0n &&
        transports.wrap === 0n &&
        transports.open === 0n &&
        transports.write === 0n &&
        transports.close === 0n &&
        allocationDelta === RESERVATION_BYTES;
}

function readVector(page) {
    const bytes = readMemoryBytes(BigInt(page), VECTOR_BYTES);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const vector = [];

    for (let index = 0; index < 16; index++) {
        vector.push(Number(view.getBigUint64(index * 8, true)));
    }

    return vector;
}

function encodeTemplate(context) {
    const {
        dirtyFilePath, dirtyWriteBuf, dirtyFileSize,
        controlTemplate, cloneTemplate, createTemplate, counterTemplate,
        openTemplate, writeTemplate
    } = context;

    prepPacket(controlTemplate, 5, 8, [[16, 0x49434653], [24, 0], [32, 0]]);
    prepPacket(cloneTemplate, 5, 9, [[16, 0x49434653], [24, 1], [32, 0]]);
    prepPacket(createTemplate, 4, 12, [
        [16, 1], [18, 0x10], [20, 0],
        [32, 0x49434653], [40, 1200]
    ]);
    write16(createTemplate + 0x12n, 16n);
    prepPacket(counterTemplate, 4, 8, [
        [16, 0x49434653], [24, 1009]
    ]);

    prepPacket(openTemplate, (4 | (1 << 16)) >>> 0, 9, []);
    writeXDesc(openTemplate, 8, context.dirtyPath, dirtyFilePath.length + 1);
    write32(openTemplate + 0x10n, 0x49434653n);
    write32(openTemplate + 0x18n, 8n);
    write32(openTemplate + 0x20n, 3n);

    prepPacket(writeTemplate, (4 | (1 << 20)) >>> 0, 0x0E, []);
    write32(writeTemplate + 8n, BigInt(dirtyFileSize));
    write32(writeTemplate + 12n, BigInt(Number(dirtyWriteBuf & 0xFFFFFFFFn)));
    write32(writeTemplate + 16n, BigInt(((1 |
        (Number((dirtyWriteBuf >> 36n) & 7n) << 2) |
        (Number((dirtyWriteBuf >> 32n) & 15n) << 28)) >>> 0)));
    write32(writeTemplate + 0x20n, 0x49434653n);
    write32(writeTemplate + 0x28n, 1n);
    write32(writeTemplate + 0x30n, 0n);
    write64(writeTemplate + 0x38n, 0n);
    write64(writeTemplate + 0x40n, BigInt(dirtyFileSize));
}

/*
 * Create the resident series machine for one attempt. The program is built before
 * the pin and candidate phases, so no compilation or scan happens in a copy window.
 */
export function createVmCopySeriesExecutor(options) {
    const {
        config, gates, waveExtra, scheduling, REQ,
        triggerBuf, fragmentBufs, dirtyFilePath, dirtyWriteBuf, dirtyFileSize
    } = options;

    if (!Array.isArray(waveExtra?.packets)) {
        throw new Error("VM copy series needs the wave extra packets");
    }

    if (!Array.isArray(REQ) || REQ.length < 13) {
        throw new Error("VM copy series needs the thirteen role slots");
    }

    const fragmentSources = [{buffer: Number(fragmentBufs[0])}];

    const {sdk: sdkBase, table: intrinsicTable} = residentCode();
    const sdkBig = BigInt(sdkBase);
    const functions = Object.fromEntries(Object.entries(machineSdkFunctions())
        .map(([name, address]) => [name, {offset: Number(BigInt(address) - sdkBig)}]));
    const core = installResidentCore(scheduling);
    const stateBase = allocateProgramState();
    const controlTemplate = pageAddress();
    const controlWork = pageAddress();
    const cloneTemplate = pageAddress();
    const cloneWork = pageAddress();
    const createTemplate = pageAddress();
    const createWork = pageAddress();
    const counterTemplate = pageAddress();
    const counterWork = pageAddress();
    const beforeVector = pageAddress();
    const afterVector = pageAddress();
    const openTemplate = pageAddress();
    const openWork = pageAddress();
    const writeTemplate = pageAddress();
    const writeWork = pageAddress();
    const dirtyPath = pageAddress();

    writeStr(dirtyPath, dirtyFilePath);

    const templateContext = {
        dirtyFilePath,
        dirtyWriteBuf,
        dirtyFileSize,
        dirtyPath,
        controlTemplate,
        cloneTemplate,
        createTemplate,
        counterTemplate,
        openTemplate,
        writeTemplate
    };
    encodeTemplate(templateContext);

    const resetEntries = [
        ...config.workerRoles.map(role => ({
            packet: Number(REQ[role]),
            backup: Number(options.waveData.pktBackups[role])
        })),
        ...waveExtra.packets.map(entry => ({
            packet: Number(entry.pkt),
            backup: Number(entry.backup)
        }))
    ];

    if (resetEntries.some(entry => !entry.packet || !entry.backup)) {
        throw new Error("VM copy series needs every packet backup");
    }

    const slotSize = Number(config.SLOT_SIZE);
    const built = buildVmCopySeriesProgram({
        sdk: sdkBase,
        code: intrinsicTable,
        functions,
        stateBase,
        dirty: {
            openTemplate: Number(openTemplate),
            openWork: Number(openWork),
            writeTemplate: Number(writeTemplate),
            writeWork: Number(writeWork)
        },
        resets: resetEntries,
        gatesBlock: Number(gates.block),
        triggerBuf: Number(triggerBuf),
        fragmentSources,
        slotSize,
        controlTemplate: Number(controlTemplate),
        controlWork: Number(controlWork),
        cloneTemplate: Number(cloneTemplate),
        cloneWork: Number(cloneWork),
        createTemplate: Number(createTemplate),
        createWork: Number(createWork),
        counterTemplate: Number(counterTemplate),
        counterWork: Number(counterWork),
        beforeVector: Number(beforeVector),
        afterVector: Number(afterVector),
        releasePacket: Number(REQ[9]),
        reservedCount: 59
    });
    const prepared = prepareResidentVM(core, {program: built.program, stateBase});
    const state = {
        core,
        prepared,
        scheduling,
        config,
        stateBase,
        fragmentSources,
        stages: null
    };

    return {
        prepareSteps(steps) {
            if (state.stages) {
                return {ok: true, cached: true};
            }

            const payloads = buildVmCopySeriesPayloads({steps, config});

            if (!payloads.ok) {
                return payloads;
            }

            const pieceCount = payloads.pieceCount;
            const totalBytes = payloads.piecesByStep.length * payloads.pieceBytes;
            const stageBase = Number(allocPage(totalBytes + PAGE_BYTES));
            const stageBytes = new Uint8Array(totalBytes);

            for (const [stepIndex, pieces] of payloads.piecesByStep.entries()) {
                for (const [pieceIndex, piece] of pieces.entries()) {
                    const offset = (stepIndex * pieceCount + pieceIndex) * slotSize;

                    stageBytes.set(piece, offset);
                }
            }

            writeMemoryBytes(BigInt(stageBase), stageBytes);

            state.stages = payloads.piecesByStep.map((_, stepIndex) => {
                const base = stageBase + stepIndex * pieceCount * slotSize;

                return {
                    trigger: base,
                    fragments: fragmentSources.map((__, index) =>
                        base + (index + 1) * slotSize)
                };
            });

            return {ok: true};
        },
        prepareScratch(input = {}) {
            if (!state.stages) {
                return {ok: false, failure: "payload-setup-failed",
                    error: "VM copy series has no staged payloads"};
            }

            const {stepIndex, savedHandle} = input;
            const stage = state.stages[stepIndex];

            if (!stage) {
                return {ok: false, failure: "reservation-failed",
                    error: "VM copy series step is out of range: " + String(stepIndex)};
            }

            const S = VM_SERIES_STATE;
            const base = BigInt(state.stateBase);

            write32(base + BigInt(S.savedHandle), BigInt(savedHandle));
            write64(base + BigInt(S.triggerSource), BigInt(stage.trigger));

            for (const [index, source] of stage.fragments.entries()) {
                write64(base + BigInt(S.fragmentSources[index]), BigInt(source));
            }

            write32(base + BigInt(S.phase), 0n);
            const outcome = runResidentVM(core, prepared, {scheduling});

            if (!outcome.ok) {
                return {
                    ok: false,
                    failure: "vm-copy-series-failed",
                    error: outcome.error || "resident VM returned " + String(outcome.returned)
                };
            }

            if (outcome.terminal === "dirty-failed") {
                return {ok: false, failure: "dirty-write-failed",
                    error: "series scratch terminal=dirty-failed"};
            }

            if (outcome.terminal !== "scratch-ready") {
                return {
                    ok: false,
                    failure: "reservation-failed",
                    error: "series scratch terminal=" + String(outcome.terminal || "unknown")
                };
            }

            return {ok: true};
        },
        prepareGroup(input = {}) {
            const {factory, rootSession} = input;

            if (!factory?.session || !factory?.root) {
                return {ok: false, failure: "reservation-failed",
                    error: "VM copy series factory is unavailable"};
            }

            const S = VM_SERIES_STATE;
            const base = BigInt(state.stateBase);

            write32(base + BigInt(S.factorySession), BigInt(factory.session));
            write32(base + BigInt(S.factoryRoot), BigInt(factory.root));
            write32(base + BigInt(S.rootSession), BigInt(rootSession));
            write32(base + BigInt(S.phase), 1n);
            const outcome = runResidentVM(core, prepared, {scheduling});

            if (!outcome.ok) {
                return {
                    ok: false,
                    failure: "vm-copy-series-failed",
                    error: outcome.error || "resident VM returned " + String(outcome.returned)
                };
            }

            const bytes = outcome.state;
            const stateView = bytes && bytes.length >= VM_SERIES_STATE_BYTES
                ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;

            if (outcome.terminal !== "prepared") {
                if (stateView) {
                    const member = stateView.getUint32(S.memberHandle, true);

                    if (member) {
                        closeHandle(member);
                    }
                }

                let detail = "";

                if (outcome.terminal === "delta-failed" && stateView) {
                    const beforeFree = stateView.getBigUint64(S.beforeFree, true);
                    const heldFree = stateView.getBigUint64(S.heldFree, true);
                    const delta = beforeFree - heldFree;

                    detail = " · before=0x" + beforeFree.toString(16) +
                        " · held=0x" + heldFree.toString(16) +
                        " · delta=0x" + (delta < 0n ? "-" : "") +
                        (delta < 0n ? -delta : delta).toString(16);
                }

                return {
                    ok: false,
                    failure: "reservation-failed",
                    error: "series group terminal=" + String(outcome.terminal || "unknown") + detail
                };
            }

            if (!bytes || bytes.length < VM_SERIES_STATE_BYTES) {
                return {ok: false, failure: "reservation-failed",
                    error: "series state is too short"};
            }

            const view = stateView;
            const read32 = offset => view.getUint32(offset, true);
            const read64 = offset => view.getBigUint64(offset, true);
            const member = read32(S.memberHandle);
            const rootObj = read32(S.rootObj);
            const outer = read32(S.outer);
            const before = readVector(beforeVector);
            const held = readVector(afterVector);
            const allocationDelta = before[5] - held[5];
            const transports = {
                clone: read64(S.cloneTransport),
                convert: read64(S.convertTransport),
                wrap: read64(S.wrapTransport),
                open: read64(S.openTransport),
                write: read64(S.writeTransport),
                close: read64(S.closeResult)
            };
            const values = {
                cloneResult: read32(S.cloneResult),
                convertResult: read32(S.convertResult),
                wrapResult: read32(S.wrapResult),
                writeResult: read32(S.writeResult)
            };

            if (!isValidSeriesOutput({
                member, rootObj, outer, transports, values, allocationDelta
            })) {
                if (member) {
                    closeHandle(member);
                }

                return {
                    ok: false,
                    failure: "reservation-failed",
                    error: "series outputs invalid · member=0x" + member.toString(16) +
                        " root=0x" + rootObj.toString(16) +
                        " outer=0x" + outer.toString(16) +
                        " delta=0x" + Number(allocationDelta).toString(16)
                };
            }

            return {
                ok: true,
                session: member,
                root: rootObj,
                rootCopy: 0,
                outer,
                reserved: 59,
                failures: [],
                before,
                held,
                allocationDelta,
                attempts: 1
            };
        }
    };
}
