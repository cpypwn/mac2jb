// ─── Constants ───────────────────────────────────────────────────────────────

const PAGE = 4096;
const SENTINEL = 0xfedcba9876543210n;

const ROW_BYTES_PROGRAM = 0x50;
const RESULT_OFFSET_PROGRAM = 0x20;
const PROGRAM_FIELD = Object.freeze({
    handler: 0x00, opcode: 0x08, zero: 0x10, nonzero: 0x18,
    result: RESULT_OFFSET_PROGRAM, counter: 0x28, terminal: 0x30,
    flags: 0x38, resultAddress: 0x40,
});
const OP = Object.freeze({jump: 2, branch: 3, halt: 4});

const ROW_BYTES_RESIDENT = 0x58;
const MODE_NEXT = 1;
const MODE_BRANCH = 2;
const MODE_RETURN = 3;
const DONE_VALUE = 0x52564d44;
const ERROR_VALUE = 0x52564d45;
const ROW = Object.freeze({
    fn: 0, args: 8, result: 40, mode: 48,
    next: 56, zero: 64, nonzero: 72, terminal: 80,
});
const CORE = Object.freeze({
    current: 0, row: 8, result: 96, terminal: 104, bytes: 112,
});

const LINEAR_STEP = 0x140;

const ARENA_CONTROL_STEP = 0x100;
const ARENA_TABLE_STEP = 0x100;
/*
 * Civ VII's call4 loads the callee from self + 0x70, where the table self pointer
 * is the entry base + 0x10; the SB4 fork's call4 loads from self + 0x68. The entry
 * keeps the 0x100 stride so the slot fits, matching the raw-thread frames.
 */
const ARENA_TABLE_FUNCTION = 0x80;

// ─── Utilities ───────────────────────────────────────────────────────────────

const check = (ok, msg) => {
    if (!ok) {
        throw new Error(msg);
    }
};
const alignPage = v => Math.ceil(v / PAGE) * PAGE;
const align8 = v => Math.ceil(v / 8) * 8;
const alignTo = (v, b = PAGE) => Math.ceil(v / b) * b;
const MAX_U64 = 0xffffffffffffffffn;
const U64_LIMIT = 18446744073709551616;
const word = v => {
    const value = typeof v === "bigint" ? v : BigInt(v);
    return value >= 0n && value <= MAX_U64 ? value : BigInt.asUintN(64, value);
};
const allocBytes = n => new Uint8Array(n);
const isBytes = v => v instanceof Uint8Array;
const copyBytes = v => {
    const copy = new Uint8Array(v.length);
    copy.set(v);
    return copy;
};
/*
 * Word access goes through one DataView per buffer. Assembling a worker frame writes
 * about two thousand words, and the per-byte BigInt shift loop this replaces was the
 * largest single cost of the pool build on the console.
 */
const bufferViews = new WeakMap();

function bufferView(buf) {
    let view = bufferViews.get(buf);

    if (!view) {
        view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        bufferViews.set(buf, view);
    }

    return view;
}

const writeU64 = (buf, off, v) => {
    const view = bufferView(buf);

    if (typeof v === "number") {
        if (!Number.isInteger(v) || v < 0 || v >= U64_LIMIT) {
            view.setBigUint64(off, word(v), true);
            return;
        }

        const low = v % 4294967296;
        view.setUint32(off, low, true);
        view.setUint32(off + 4, (v - low) / 4294967296, true);
        return;
    }

    view.setBigUint64(off, word(v), true);
};
/* One word fits the frame when it converts to a u64 without wrapping, as putFrame always required. */
function wordFits(value) {
    if (typeof value === "bigint") {
        return value >= 0n && value <= MAX_U64;
    }

    if (typeof value === "number") {
        return Number.isInteger(value) && value >= 0 && value < U64_LIMIT;
    }

    const converted = BigInt(value);
    return converted >= 0n && converted <= MAX_U64;
}
const put = (buf, off, v) => writeU64(buf, off, v);
const keys = v => Object.keys(v).sort().join();

function immediateArgument(value) {
    const big = typeof value === "bigint" ? value : BigInt(value);
    return big >= 0n && big <= MAX_U64 ? big : BigInt.asUintN(64, big);
}

// ─── Section 1 : Linear call expansion (from frames.cjs) ────────────────────

function resultIndex(ref, logicalResultIndices, label) {
    check(Number.isInteger(ref) && ref >= 0 && ref < logicalResultIndices.length,
          label + " must reference an earlier call result");
    return logicalResultIndices[ref];
}

/*
 * Dynamic arguments are classified by their key set. Single-key shapes dominate, so
 * they skip the sort and join the two-key shapes would otherwise pay for.
 */
function argumentKind(argument) {
    const keys = Object.keys(argument);

    if (keys.length === 1) {
        return keys[0];
    }

    if (keys.length === 2) {
        return keys[0] < keys[1] ? keys[0] + "," + keys[1] : keys[1] + "," + keys[0];
    }

    return keys.sort().join();
}

function resultBytes(bits, label) {
    check(bits === 32 || bits === 64, label + " must select 32 or 64 bits");
    return bits / 8;
}

function stateAddress(stateBase, stateBytes, offset, bytes, label) {
    check(Number.isSafeInteger(stateBase) && Number.isInteger(offset) &&
        offset >= 0 && offset + bytes <= stateBytes,
          label + " is outside the declared VM state");
    return stateBase + offset;
}

function expandLinearCalls(calls, sdk, stateBase, stateBytes, memcpyOffset) {
    check(Array.isArray(calls) && calls.length > 0,
          "VM arena segments must contain at least one call");
    check(Number.isSafeInteger(memcpyOffset),
          "expandLinearCalls requires a memcpy offset");
    const MEMCPY = memcpyOffset;
    const expanded = [], logicalResultIndices = [], patches = [], addressPatches = [],
        functionPatches = [];

    for (const [callIndex, call] of calls.entries()) {
        check(call && Array.isArray(call.args) && call.args.length === 4,
              "VM call " + callIndex + " must provide four arguments");
        let fn = call.function;

        if (typeof fn === "object") {
            const mode = !fn || Array.isArray(fn) ? "" : Object.keys(fn).sort().join();
            let source;

            if (mode === "state64") {
                source = stateAddress(stateBase, stateBytes, fn.state64, 8,
                                      "Dynamic function source");
            } else if (mode === "u64") {
                source = fn.u64;
            } else {
                throw new Error("Dynamic functions require state64 or u64");
            }

            functionPatches.push({load: expanded.length, source});
            expanded.push({function: sdk + MEMCPY, args: [0, source, 8, 0]});
            fn = sdk + MEMCPY;
        }

        const loads = [], addresses = [];
        call.args.forEach((argument, index) => {
            if (typeof argument !== "object") {
                return;
            }

            const k = argumentKind(argument);
            let source, bytes;

            if (k === "stateAddress") {
                stateAddress(stateBase, stateBytes, argument.stateAddress, 0,
                             "VM state address");
                return;
            } else if (k === "resultAddress") {
                addresses.push({argument: index,
                    nativeResult: resultIndex(argument.resultAddress,
                                              logicalResultIndices, "VM result address")});
                return;
            } else if (k === "state32" || k === "state64") {
                bytes = k === "state32" ? 4 : 8;
                const off = argument[k];
                source = {address: stateAddress(stateBase, stateBytes, off, bytes,
                                                "VM state load")};
            } else if (k === "u32" || k === "u64") {
                bytes = k === "u32" ? 4 : 8;
                source = {address: argument[k]};
            } else if (k === "bits,result") {
                bytes = resultBytes(argument.bits, "VM result load");
                source = {nativeResult: resultIndex(argument.result,
                                                    logicalResultIndices, "VM result load")};
            } else {
                throw new Error("Unknown dynamic argument");
            }

            loads.push({load: expanded.length, argument: index, source, bytes});
            expanded.push({function: sdk + MEMCPY, args: [0, 0, bytes, 0]});
        });
        const target = expanded.length;

        if (functionPatches.length && functionPatches.at(-1).target === undefined) {
            functionPatches.at(-1).target = target;
        }

        patches.push(...loads.map(load => ({...load, target})));
        addressPatches.push(...addresses.map(address => ({...address, target})));
        logicalResultIndices.push(target);
        expanded.push({...call, function: fn, args: call.args.map(value => {
            if (typeof value !== "object") {
                return immediateArgument(value);
            }

            if (value && Object.keys(value).length === 1 && Object.hasOwn(value, "stateAddress")) {
                return immediateArgument(stateBase + value.stateAddress);
            }

            return 0n;
        })});
    }
    return {calls, expanded, logicalResultIndices, patches, addressPatches,
        functionPatches};
}

/*
 * The stackless helper set only depends on the SDK code table, so it is built once per
 * table instead of once per reusable row on every layout pass.
 */
const stacklessHelperSets = new WeakMap();

function stacklessWorkerFunctions(sdk, code, memcpyOffset) {
    check(code?.memcpy?.offset === memcpyOffset,
          "Reusable workers require the matching memcpy");
    let bySdk = stacklessHelperSets.get(code);

    if (!bySdk) {
        bySdk = new Map();
        stacklessHelperSets.set(code, bySdk);
    }

    let helpers = bySdk.get(sdk);

    if (!helpers) {
        helpers = new Set(["memcpy", "longjmp", "normalizeStatus", "equal64",
            "decrement64", "subtract8", "scaleBool8", "identity64", "identityArgument2",
            "load64", "load32", "store64", "store32",
            "memoryEqualValue64", "memoryEqual64", "memoryNonzero64", "memoryZero64",
            "memoryNonzero32", "memoryZero32",
            "incrementMemory64", "addMemory64", "decrementMemory64", "send"]
            .map(name => code[name]).filter(Boolean)
            .map(helper => sdk + helper.offset));
        bySdk.set(sdk, helpers);
    }

    return helpers;
}

function isStacklessCallSequence(calls, sdk, code, memcpyOffset) {
    const stackless = stacklessWorkerFunctions(sdk, code, memcpyOffset);
    return calls.every(call =>
        Number.isSafeInteger(call?.function) && stackless.has(call.function));
}

// ─── Section 2 : VM Program compiler (from vm-program.cjs) ──────────────────

function validateCalls(calls) {
    check(Array.isArray(calls), "VM block calls are missing");
    return calls.map((call, index) => {
        check(call && call.function !== undefined &&
            Array.isArray(call.args) && call.args.length === 4,
              "VM call " + index + " must provide four arguments");
        return {...call, args: [...call.args]};
    });
}

function analyzeProgram(program) {
    check(program && typeof program === "object" && !Array.isArray(program),
          "VM program must be a graph object");
    check(program.state === undefined || isBytes(program.state),
          "VM state must be a byte buffer");
    const state = program.state === undefined ? allocBytes(0) :
        copyBytes(program.state);
    const definitions = program.blocks;
    check(definitions && typeof definitions === "object" && !Array.isArray(definitions),
          "VM program must contain named blocks");
    const labels = Object.keys(definitions);
    const blocks = new Map();
    let terminalCount = 0;

    for (const label of labels) {
        const definition = definitions[label];
        check(definition && typeof definition === "object" && !Array.isArray(definition),
              "VM block is not an object: " + label);
        const terminal = Array.isArray(definition.calls);

        if (terminal) {
            terminalCount++;
        }

        blocks.set(label, {label, definition, terminal});
    }

    check(blocks.has(program.entry),
          "VM entry block is missing: " + program.entry);
    for (const block of blocks.values()) {
        const {definition} = block;

        if (block.terminal) {
            check(definition.calls.length > 0,
                  "VM terminal block has no call: " + block.label);
            check(definition.test === undefined && definition.zero === undefined &&
                definition.nonzero === undefined && definition.prefix === undefined,
                  "VM terminal block also contains branch fields: " + block.label);
        } else {
            check(definition.test !== undefined,
                  "VM branch has no test: " + block.label);
            check(blocks.has(definition.zero) && blocks.has(definition.nonzero),
                  "VM branch target is missing: " + block.label);
        }

    }
    check(terminalCount > 0, "VM graph has no terminal path");

    const reachable = new Set(), pending = [program.entry];
    while (pending.length) {
        const label = pending.pop();

        if (reachable.has(label)) {
            continue;
        }

        reachable.add(label);
        const block = blocks.get(label);

        if (!block.terminal) {
            pending.push(block.definition.zero, block.definition.nonzero);
        }
    }

    const outgoing = new Map(), incoming = new Map(labels.map(l => [l, []]));
    for (const block of blocks.values()) {
        const next = block.terminal ? [] :
            [block.definition.zero, block.definition.nonzero];
        outgoing.set(block.label, next);
        for (const l of next) {
            incoming.get(l).push(block.label);
        }
    }

    const visited = new Set(), order = [];
    for (const label of labels) {
        if (visited.has(label)) {
            continue;
        }

        visited.add(label);
        const stack = [{label, index: 0}];
        while (stack.length) {
            const frame = stack.at(-1), next = outgoing.get(frame.label);

            if (frame.index === next.length) {
                order.push(frame.label); stack.pop();
            } else {
                const target = next[frame.index++];

                if (!visited.has(target)) {
                    visited.add(target); stack.push({label: target, index: 0});
                }
            }
        }
    }

    const assigned = new Set();
    for (let index = order.length - 1; index >= 0; index--) {
        const label = order[index];

        if (assigned.has(label)) {
            continue;
        }

        const component = [], pendingSCC = [label];
        assigned.add(label);
        while (pendingSCC.length) {
            const current = pendingSCC.pop();
            component.push(current);
            for (const parent of incoming.get(current)) {
                if (!assigned.has(parent)) {
                    assigned.add(parent); pendingSCC.push(parent);
                }
            }
        }
        const cyclic = component.length > 1 || outgoing.get(label).includes(label);
        for (const member of component) {
            const block = blocks.get(member);
            block.cyclic = cyclic;
            block.reusable = cyclic;
        }
    }

    return {state, labels, blocks};
}

function buildVMProgram({sdk, tableBase, stateBase, program}) {
    check(Number.isSafeInteger(sdk) && sdk % 4096 === 0 &&
        Number.isSafeInteger(tableBase) && tableBase > 0 && tableBase % 8 === 0 &&
        Number.isSafeInteger(stateBase) && stateBase > 0 && stateBase % 8 === 0,
          "VM program bases violate the generated-frame alignment");
    const analysis = analyzeProgram(program), userStateBytes = analysis.state.length;
    const stateBytes = userStateBytes;

    const rows = [], labels = new Map(), terminalNames = [];
    const emit = row => {
        rows.push(row); return rows.length - 1;
    };
    const mark = label => {
        labels.set(label, rows.length);
    };

    mark("$start");
    check(Array.isArray(program.prefix) && program.prefix.length > 0,
          "VM entry prefix must contain at least one call");
    emit({op: "jump", calls: validateCalls(program.prefix),
        scope: "$start", next: {$label: "$entry"}, reusable: false});

    for (const label of analysis.labels) {
        const block = analysis.blocks.get(label), definition = block.definition;
        mark("$block:" + label);

        if (block.terminal) {
            const terminal = terminalNames.length;
            terminalNames.push(label);
            emit({op: "halt", calls: validateCalls(definition.calls),
                scope: label, terminal, reusable: block.reusable});
        } else {
            const prefix = definition.prefix || [];
            const directResult = definition.test && typeof definition.test === "object" &&
                !Array.isArray(definition.test) &&
                Object.keys(definition.test).join() === "result";
            const calls = validateCalls(directResult ? prefix : [...prefix, definition.test]);
            const resultCall = directResult ? definition.test.result : calls.length - 1;
            const normalized = definition.normalized === true;
            check(Number.isInteger(resultCall) && resultCall >= 0 && resultCall < calls.length,
                  "VM branch result is not produced by its block: " + label);
            emit({op: "branch", calls, resultCall, scope: label,
                normalized, reusable: block.reusable,
                zero: {$label: "$block:" + definition.zero},
                nonzero: {$label: "$block:" + definition.nonzero}});
        }
    }

    labels.set("$entry", labels.get("$block:" + program.entry));

    function resolveTarget(target) {
        const row = labels.get(target.$label);
        check(Number.isInteger(row), "VM target was not lowered: " + target.$label);
        return row;
    }

    const encoded = rows.map(row => {
        if (row.op === "jump") {
            return {...row, opcode: OP.jump, nextRow: resolveTarget(row.next)};
        }

        if (row.op === "branch") {
            return {...row, opcode: OP.branch,
                zeroRow: resolveTarget(row.zero), nonzeroRow: resolveTarget(row.nonzero)};
        }

        if (row.op === "halt") {
            return {...row, opcode: OP.halt};
        }

        throw new Error("Unknown VM operation");
    });

    const MAX_IMAGE = 0x4000000;
    check(encoded.length * ROW_BYTES_PROGRAM <= MAX_IMAGE,
          "VM descriptor image exceeds the 64 MiB bound");

    const state = allocBytes(stateBytes);
    state.set(analysis.state);
    const image = allocBytes(encoded.length * ROW_BYTES_PROGRAM);

    check(stateBase + stateBytes <= tableBase || tableBase + image.length <= stateBase,
          "VM state and descriptor image overlap");
    const rowAddress = row => tableBase + row * ROW_BYTES_PROGRAM;

    for (const [index, row] of encoded.entries()) {
        const at = index * ROW_BYTES_PROGRAM;
        put(image, at + PROGRAM_FIELD.opcode, row.opcode);
        put(image, at + PROGRAM_FIELD.result, SENTINEL);
        put(image, at + PROGRAM_FIELD.resultAddress, tableBase + at + PROGRAM_FIELD.result);

        if (row.op === "jump") {
            put(image, at + PROGRAM_FIELD.zero, rowAddress(row.nextRow));
        } else if (row.op === "branch") {
            put(image, at + PROGRAM_FIELD.zero, rowAddress(row.zeroRow));
            put(image, at + PROGRAM_FIELD.nonzero, rowAddress(row.nonzeroRow));
            put(image, at + PROGRAM_FIELD.flags, row.normalized ? 1 : 0);
        } else {
            put(image, at + PROGRAM_FIELD.terminal, row.terminal);
        }
    }

    const terminalRows = Object.fromEntries(encoded.map((row, index) => ({row, index}))
        .filter(({row}) => row.op === "halt").map(({row, index}) => [row.terminal, index]));
    check(Object.keys(terminalRows).length === terminalNames.length,
          "Every VM terminal must have exactly one halt block");
    const proof = {kind: "vm-program", architecture: "basic-block", sdk,
        rows: encoded.length, rowBytes: ROW_BYTES_PROGRAM, bytes: image.length,
        tableBase, stateBase, stateBytes, userStateBytes,
        entryRow: labels.get("$start"), entry: program.entry,
        terminals: terminalNames, terminalRows,
        instructions: encoded.reduce((s, r) => s + (r.calls?.length || 0), 0),
        dynamicCalls: encoded.reduce((s, r) => s +
            (r.calls?.filter(c => typeof c.function === "object").length || 0), 0),
        reusableBlocks: encoded.filter(r => r.reusable).length,
        labels: Object.fromEntries(labels)};

    return {image, state, rows: encoded, proof};
}

// ─── Section 3 : VM Arena layout & build (from vm-arena.cjs) ────────────────

function arenaContinuation(value, code) {
    const tail = value || {kind: "exit"};
    check(tail && typeof tail === "object" && !Array.isArray(tail),
          "VM arena continuation must be an object");

    if (tail.kind === "exit") {
        return {...tail, tables: 0, stackBytes: 0, nativeCalls: 0};
    }

    if (tail.kind === "pivot") {
        check(Number.isSafeInteger(tail.context) && tail.context > 0 && tail.context % 8 === 0,
              "VM arena pivot context is invalid");
        return {...tail, tables: 0, stackBytes: 0x30, nativeCalls: 0};
    }

    if (tail.kind === "pivot-memory") {
        check(Number.isSafeInteger(tail.contextAddress) &&
            tail.contextAddress > 0 && tail.contextAddress % 8 === 0 &&
            code?.discardResult64 && code?.longjmp,
              "VM arena memory pivot is invalid");
        return {...tail, tables: 0, stackBytes: 0x30, nativeCalls: 0};
    }

    if (tail.kind === "branch-byte") {
        /*
         * Only the raw tail calls callX19 and normalizeStatus; the normalized
         * tail selects the context byte through memcpy and call4. This build
         * has no callX19 pattern, so gating those two on the raw tail keeps
         * every normalized worker pool branch valid.
         */
        const rawReady = !tail.normalized && code?.callX19 && code?.normalizeStatus;

        check(typeof tail.normalized === "boolean" &&
            Number.isSafeInteger(tail.zeroContext) && tail.zeroContext > 0 &&
            tail.zeroContext % 8 === 0 &&
            Number.isSafeInteger(tail.nonzeroContext) && tail.nonzeroContext > 0 &&
            tail.nonzeroContext % 8 === 0 &&
            Number.isInteger(tail.selectorByte) && tail.selectorByte >= 0 &&
            tail.selectorByte <= 7 && code?.discardResult64 &&
            (tail.normalized || rawReady) && code?.memcpy && code?.longjmp,
              "VM arena byte branch is invalid");
        return {...tail, tables: 1,
            stackBytes: tail.normalized ? 0x190 : 0x1e0, nativeCalls: 1};
    }

    throw new Error("Unknown VM arena continuation");
}

function prepareArenaDefinitions(definitions, sdk, code, options) {
    const stateBase = options.stateBase ?? null, stateBytes = options.stateBytes ?? 0;
    const discardCompilerResults = options.discardCompilerResults === true;
    const memcpyOffset = code.memcpy.offset;
    return definitions.map(definition => {
        const expanded = expandLinearCalls(definition.calls, sdk,
                                           stateBase, stateBytes, memcpyOffset);

        if (discardCompilerResults) {
            check(code?.discardResult64,
                  "Discarded VM arena results need a verified epilogue");
            const loads = new Set([
                ...expanded.patches.map(p => p.load),
                ...expanded.functionPatches.map(p => p.load),
            ]);
            for (const index of loads) {
                expanded.expanded[index].discardResult = true;
            }
        }

        const stackOffsets = [];
        let stackBytes = 0;
        for (let index = 0; index < expanded.expanded.length; index++) {
            stackOffsets.push(stackBytes);
            stackBytes += LINEAR_STEP;
        }
        const tail = arenaContinuation(definition.continuation, code);
        return {...definition, ...expanded, continuation: tail,
            stackOffsets, stackBytes: stackBytes + tail.stackBytes};
    });
}

function arenaContextOffset(base, cursor, directBytes) {
    cursor = alignTo(cursor, ARENA_CONTROL_STEP);

    if (!directBytes || directBytes > 0x10000) {
        return cursor;
    }

    const within = (base + cursor) & 0xffff;
    return within + directBytes <= 0x10000 ? cursor : cursor + 0x10000 - within;
}

function layoutVMArena(base, sdk, definitions, code, options = {}) {
    check(Number.isSafeInteger(base) && base % PAGE === 0 &&
        Number.isSafeInteger(sdk) && sdk % PAGE === 0 &&
        Array.isArray(definitions) && definitions.length > 0,
          "VM arena bases or definitions violate layout");
    const names = definitions.map(d => d?.name);
    const directNames = options.directNames || names;
    check(names.every(n => typeof n === "string") && new Set(names).size === names.length,
          "VM arena segment names must be unique");
    check(definitions.every(d => ["one-shot", "stackless", "island"].includes(d.kind)),
          "VM arena segment has an unknown lifetime kind");
    check(Array.isArray(directNames) && new Set(directNames).size === directNames.length &&
        directNames.every(n => names.includes(n)),
          "VM arena direct contexts must name unique segments");
    const prepared = prepareArenaDefinitions(definitions, sdk, code, options);
    const contextOrder = [...directNames, ...names.filter(n => !directNames.includes(n))];
    const stackReserveBytes = options.stackReserveBytes ?? 0x10000;
    const runtimeBytes = options.runtimeBytes ?? PAGE;
    check(stackReserveBytes >= PAGE && stackReserveBytes % PAGE === 0 &&
        runtimeBytes >= 0 && runtimeBytes % PAGE === 0,
          "VM arena reserve sizes violate the page layout");

    let cursor = stackReserveBytes;
    const stackful = prepared.filter(s => s.kind === "island");
    const islandOffset = cursor;
    const islandBytes = stackful.length ?
        alignPage(Math.max(...stackful.map(s => s.stackBytes))) : 0;
    cursor += islandBytes;
    const oneShotOffset = cursor;
    for (const seg of prepared.filter(s => s.kind === "one-shot")) {
        seg.stackOffset = cursor; cursor += seg.stackBytes;
    }
    const oneShotBytes = cursor - oneShotOffset;
    const stacklessOffset = cursor;
    for (const seg of prepared.filter(s => s.kind === "stackless")) {
        seg.stackOffset = cursor; cursor += seg.stackBytes;
    }
    const stacklessBytes = cursor - stacklessOffset;
    for (const seg of stackful) {
        seg.stackOffset = islandOffset;
    }
    cursor = alignPage(cursor);

    const controlsOffset = arenaContextOffset(base, cursor, directNames.length * ARENA_CONTROL_STEP);
    const contexts = new Map(contextOrder.map((n, i) =>
        [n, base + controlsOffset + i * ARENA_CONTROL_STEP]));
    cursor = controlsOffset + contextOrder.length * ARENA_CONTROL_STEP;
    const resultsOffset = alignTo(cursor, 8);
    cursor = resultsOffset;
    for (const seg of prepared) {
        seg.resultsOffset = cursor; cursor += seg.expanded.length * 8;
    }
    const resultsBytes = cursor - resultsOffset;
    const tablesOffset = alignTo(cursor, 0x100);
    cursor = tablesOffset;
    for (const seg of prepared) {
        seg.tablesOffset = cursor;
        cursor += (seg.expanded.length + seg.continuation.tables) * ARENA_TABLE_STEP;
    }
    const tablesBytes = cursor - tablesOffset;
    const runtimeOffset = alignPage(cursor);
    cursor = runtimeOffset + runtimeBytes;
    const templatesOffset = alignTo(cursor, 0x100);
    cursor = templatesOffset;
    for (const seg of stackful) {
        seg.templateOffset = cursor; cursor += seg.stackBytes;
    }
    const templateBytes = cursor - templatesOffset;
    const frameBytes = alignPage(cursor);

    const segments = Object.fromEntries(prepared.map(seg => [seg.name, {
        kind: seg.kind, context: contexts.get(seg.name),
        contextOffset: contexts.get(seg.name) - base,
        stackOffset: seg.stackOffset, stackBytes: seg.stackBytes,
        resultsOffset: seg.resultsOffset, tablesOffset: seg.tablesOffset,
        expandedCalls: seg.expanded.length,
        ...(seg.templateOffset === undefined ? {} : {templateOffset: seg.templateOffset}),
    }]));
    return {kind: "vm-combined-arena-layout", base, bytes: frameBytes,
        stackReserveOffset: 0, stackReserveBytes, islandOffset, islandBytes,
        oneShotOffset, oneShotBytes, stacklessOffset, stacklessBytes,
        controlsOffset, controlsBytes: contextOrder.length * ARENA_CONTROL_STEP,
        directControlsBytes: directNames.length * ARENA_CONTROL_STEP,
        contextOrder, directNames: [...directNames], contexts,
        resultsOffset, resultsBytes, tablesOffset, tablesBytes,
        runtimeOffset, runtimeBytes, templatesOffset, templateBytes, segments};
}

function mergeRanges(ranges, frameBytes) {
    const sorted = ranges.map(({offset, bytes}) => {
        check(Number.isInteger(offset) && Number.isInteger(bytes) &&
            offset >= 0 && bytes > 0 && offset + bytes <= frameBytes,
              "VM arena mutation is outside its frame");
        return {offset, bytes};
    }).sort((a, b) => a.offset - b.offset || a.bytes - b.bytes);
    const merged = [];
    for (const range of sorted) {
        const prior = merged.at(-1);

        if (!prior || range.offset > prior.offset + prior.bytes) {
            merged.push({...range});
        } else {
            prior.bytes = Math.max(prior.offset + prior.bytes, range.offset + range.bytes) - prior.offset;
        }
    }
    return merged;
}

function buildVMArena(base, sdk, definitions, code, layout, options = {}) {
    check(layout?.kind === "vm-combined-arena-layout" && layout.base === base,
          "VM arena build does not match its computed layout");
    const prepared = prepareArenaDefinitions(definitions, sdk, code, options);
    const frame = allocBytes(layout.bytes), proofs = {}, mutations = [
        {offset: layout.stackReserveOffset, bytes: layout.stackReserveBytes},
        ...(layout.islandBytes ? [{offset: layout.islandOffset, bytes: layout.islandBytes}] : []),
        ...(layout.oneShotBytes ? [{offset: layout.oneShotOffset, bytes: layout.oneShotBytes}] : []),
        ...(options.runtimeMutations || []), ...(options.extraMutations || []),
    ];
    const putFrame = (offset, value, target = frame, origin = 0) => {
        check(Number.isInteger(offset) && offset >= origin && offset + 8 <= origin + target.length &&
            wordFits(value), "VM arena word is outside its region");
        writeU64(target, offset - origin, value);
    };

    for (const segment of prepared) {
        const placed = layout.segments[segment.name];
        check(placed && placed.expandedCalls === segment.expanded.length &&
            placed.stackBytes === segment.stackBytes, "VM arena changed after layout");
        const contextAt = placed.contextOffset;
        const stackAt = placed.stackOffset;
        const template = segment.kind === "island" ? allocBytes(placed.stackBytes) : null;
        const stackTarget = template || frame;
        const stackOrigin = template ? stackAt : 0;
        const stackPut = (off, val) => putFrame(off, val, stackTarget, stackOrigin);
        const dynamicWrites = [];
        const callStack = index => stackAt + segment.stackOffsets[index];
        const argumentSlot = (target, argument) => argument === 0 ?
            (target === 0 ? contextAt + 0x30 : callStack(target - 1) + 0xe8) :
            callStack(target) + [0, 0x10, 0x20, 0x28][argument];

        for (const patch of segment.functionPatches) {
            const offset = placed.tablesOffset + patch.target * ARENA_TABLE_STEP + ARENA_TABLE_FUNCTION;
            segment.expanded[patch.load].args[0] = base + offset;
            dynamicWrites.push({kind: "function", load: patch.load, target: patch.target,
                offset, bytes: 8});
        }
        for (const patch of segment.addressPatches) {
            segment.expanded[patch.target].args[patch.argument] =
                base + placed.resultsOffset + patch.nativeResult * 8;
        }
        for (const patch of segment.patches) {
            const offset = argumentSlot(patch.target, patch.argument);
            const source = patch.source.address ??
                base + placed.resultsOffset + patch.source.nativeResult * 8;
            segment.expanded[patch.load].args[0] = base + offset;
            segment.expanded[patch.load].args[1] = source;
            dynamicWrites.push({kind: "argument", load: patch.load, target: patch.target,
                argument: patch.argument, offset, bytes: patch.bytes});
        }

        putFrame(contextAt + 0x10, base + placed.tablesOffset);
        putFrame(contextAt + 0x30, segment.expanded[0].args[0]);
        putFrame(contextAt + 0x58, sdk + code.loadTable.offset);
        putFrame(contextAt + 0x68, base + stackAt);
        segment.expanded.forEach((call, index) => {
            const resultAddress = call.discardResult ? null :
                call.saveResultTo ?? base + placed.resultsOffset + index * 8;
            check(!(call.discardResult && call.saveResultTo !== undefined) &&
                (resultAddress === null || Number.isSafeInteger(resultAddress) &&
                    resultAddress > 0 && resultAddress % 8 === 0),
                  "VM arena result destination is inconsistent");
            const table = placed.tablesOffset + index * ARENA_TABLE_STEP;
            const sp = callStack(index);
            putFrame(table, base + table + 0x10);
            putFrame(table + ARENA_TABLE_FUNCTION, call.function);
            putFrame(placed.resultsOffset + index * 8, SENTINEL);
            stackPut(sp + 8, sdk + code.call4.offset);
            [0x10, 0x20, 0x28].forEach((off, arg) =>
                stackPut(sp + off, call.args[arg + 1]));

            stackPut(sp + 0xd8,
                     sdk + (call.discardResult ? code.discardResult64 : code.saveResult64).offset);

            if (resultAddress !== null) {
                stackPut(sp + 0x118, resultAddress);
            }

            if (index + 1 < segment.expanded.length) {
                stackPut(sp + 0x108, base + placed.tablesOffset + (index + 1) * ARENA_TABLE_STEP);
                stackPut(sp + 0xe8, segment.expanded[index + 1].args[0]);
                stackPut(sp + 0x128, sdk + code.loadTable.offset);
            } else if (segment.continuation.kind === "exit") {
                stackPut(sp + 0x128, sdk + code.exit.offset);
            }
        });

        const tail = segment.continuation;
        const finalSp = callStack(segment.expanded.length - 1);

        if (tail.kind === "pivot" || tail.kind === "pivot-memory") {
            let address = tail.contextAddress;

            if (tail.kind === "pivot") {
                putFrame(contextAt + 0xb0, tail.context);
                address = base + contextAt + 0xb0;
            }

            stackPut(finalSp + 0x108, address);

            if (tail.kind === "pivot-memory") {
                stackPut(finalSp + 0xd8, sdk + code.discardResult64.offset);
            }

            stackPut(finalSp + 0x128, sdk + code.loadTable.offset);
            stackPut(finalSp + LINEAR_STEP + 8, sdk + code.longjmp.offset);
        } else if (tail.kind === "branch-byte") {
            const table = placed.tablesOffset + segment.expanded.length * ARENA_TABLE_STEP;
            const alternate = contextAt + 0xb0;
            const raw = !tail.normalized;
            const selectorArgument = finalSp + (raw ? 0x1d0 : 0x180);
            const selected = finalSp + (raw ? 0x298 : 0x248);
            putFrame(alternate, tail.nonzeroContext);
            stackPut(selected, tail.zeroContext);
            putFrame(table, base + table + 0x10);
            putFrame(table + ARENA_TABLE_FUNCTION, sdk + code.memcpy.offset);
            stackPut(finalSp + 0xe8, base + selected + tail.selectorByte);

            if (raw) {
                stackPut(finalSp + 0x128, sdk + code.callX19.offset);
                stackPut(finalSp + 0x130, sdk + code.normalizeStatus.offset);
                stackPut(finalSp + 0x168, sdk + code.saveResult64.offset);
                stackPut(finalSp + 0x170, base + table);
                stackPut(finalSp + 0x188, base + selectorArgument);
                stackPut(finalSp + 0x198, sdk + code.loadTable.offset);
                stackPut(finalSp + 0x1b8, sdk + code.call4.offset);
                stackPut(finalSp + 0x1c0, base + alternate + tail.selectorByte);
            } else {
                stackPut(finalSp + 0x108, base + table);
                stackPut(finalSp + 0x128, sdk + code.saveResult64.offset);
                stackPut(finalSp + 0x130, base + selectorArgument);
                stackPut(finalSp + 0x148, sdk + code.loadTable.offset);
                stackPut(finalSp + 0x168, sdk + code.call4.offset);
                stackPut(finalSp + 0x170, base + alternate + tail.selectorByte);
            }

            const callSp = finalSp + (raw ? 0x1e0 : 0x190);
            stackPut(callSp + 0xa8, sdk + code.discardResult64.offset);
            stackPut(callSp + 0xb8, tail.zeroContext);
            stackPut(callSp + 0xd8, base + callSp + 0xb8);
            stackPut(callSp + 0xf8, sdk + code.loadTable.offset);
            stackPut(callSp + 0x118, sdk + code.longjmp.offset);
        }

        if (template) {
            frame.set(template, placed.templateOffset);
            proofs[segment.name] = {templateOffset: placed.templateOffset,
                templateBytes: template.length};
        }

        const resultOffsets = segment.expanded.map((_, i) => placed.resultsOffset + i * 8);
        const resultAddresses = segment.expanded.map((call, i) =>
            call.discardResult ? null : call.saveResultTo ?? base + resultOffsets[i]);
        for (const addr of resultAddresses) {
            if (addr !== null && addr >= base && addr + 8 <= base + frame.length) {
                mutations.push({offset: addr - base, bytes: 8});
            }
        }
        for (const write of dynamicWrites) {
            if (write.offset >= 0 && write.offset + write.bytes <= frame.length) {
                mutations.push({offset: write.offset, bytes: write.bytes});
            }
        }
        Object.assign(proofs[segment.name] ||= {}, {
            name: segment.name, kind: segment.kind, entryContext: base + contextAt,
            entryContextOffset: contextAt, logicalCalls: segment.calls.length,
            nativeCalls: segment.expanded.length + tail.nativeCalls,
            resultOffsets, resultAddresses, logicalResultIndices: segment.logicalResultIndices,
            resultOffset: resultOffsets.at(-1), tablesOffset: placed.tablesOffset,
            stackOffset: stackAt, stackBytes: placed.stackBytes,
            stackOffsets: [...segment.stackOffsets], dynamicFunctions: segment.functionPatches.length,
            dynamicWrites, continuation: tail,
            controlFlow: segment.kind === "island" ? "shared-call-island-template" :
                segment.kind === "stackless" ? "reusable-stackless" : "one-shot",
        });
    }

    for (const w of options.initialWords || []) {
        putFrame(w.offset, w.value);
    }
    const allowedMutations = mergeRanges(mutations, frame.length);
    return {frame, proof: {kind: "vm-combined-arena", base, bytes: frame.length,
        layout: {...layout, contexts: Object.fromEntries(layout.contexts)},
        segments: proofs, allowedMutations}};
}

// ─── Section 4 : VM Frame builder (from vm-frame.cjs) ───────────────────────

const RUNTIME_LAYOUT = Object.freeze({branchStorage: 0});

function differingAddressByte(left, right) {
    let difference = null;
    for (let index = 0; index < 8; index++) {
        const shift = BigInt(index * 8), mask = 0xffn;

        if ((BigInt(left) >> shift & mask) === (BigInt(right) >> shift & mask)) {
            continue;
        }

        if (difference !== null) {
            return null;
        }

        difference = index;
    }
    return difference;
}

function absoluteStateCalls(calls, stateBase) {
    return calls.map(call => {
        const fn = call.function && typeof call.function === "object" &&
            !Array.isArray(call.function) && Object.keys(call.function).sort().join() === "state64" ?
            {u64: stateBase + call.function.state64} : call.function;
        return {...call, function: fn, args: call.args.map(arg => {
            if (!arg || typeof arg !== "object" || Array.isArray(arg)) {
                return arg;
            }

            const kind = Object.keys(arg).sort().join();

            if (kind === "state32") {
                return {u32: stateBase + arg.state32};
            }

            if (kind === "state64") {
                return {u64: stateBase + arg.state64};
            }

            if (kind === "stateAddress") {
                return stateBase + arg.stateAddress;
            }

            return arg;
        })};
    });
}

function oneShotOrder(rows) {
    const indices = rows.map((row, i) => ({row, index: i}))
        .filter(({row}) => row.calls && !row.reusable).map(({index}) => index);
    const set = new Set(indices), edges = new Map(indices.map(i => [i, new Set()]));
    const indegree = new Map(indices.map(i => [i, 0]));
    for (const source of indices) {
        const row = rows[source];
        const targets = row.op === "jump" ? [row.nextRow] :
            row.op === "branch" ? [row.zeroRow, row.nonzeroRow] : [];
        for (const target of new Set(targets)) {
            if (!set.has(target) || edges.get(source).has(target)) {
                continue;
            }

            edges.get(source).add(target);
            indegree.set(target, indegree.get(target) + 1);
        }
    }
    const ready = indices.filter(i => indegree.get(i) === 0)
            .sort((a, b) => a - b), ordered = [];
    while (ready.length) {
        const source = ready.shift();
        ordered.push(source);
        for (const target of edges.get(source)) {
            indegree.set(target, indegree.get(target) - 1);

            if (indegree.get(target) === 0) {
                ready.push(target);
                ready.sort((a, b) => a - b);
            }
        }
    }
    check(ordered.length === indices.length, "One-shot VM blocks contain a dependency cycle");
    return ordered;
}

function buildVMFrame(base, sdk, compiled, code, options = {}) {
    check(Number.isSafeInteger(base) && base % PAGE === 0 &&
        Number.isSafeInteger(sdk) && sdk % PAGE === 0 &&
        compiled?.proof?.kind === "vm-program" &&
        compiled.proof.architecture === "basic-block" &&
        isBytes(compiled.image) && isBytes(compiled.state),
          "VM frame does not match the basic-block compiler output");
    const memcpyOffset = code.memcpy.offset;
    const synchronousReturn = options.returnContext === undefined ? null : {
        context: options.returnContext, value: options.returnValue ?? 1};
    check(!synchronousReturn ||
        Number.isSafeInteger(synchronousReturn.context) &&
        synchronousReturn.context > 0 && synchronousReturn.context % 8 === 0 &&
        Number.isInteger(synchronousReturn.value) && synchronousReturn.value > 0 &&
        synchronousReturn.value <= 0xffffffff,
          "VM synchronous return violates the longjmp ABI");

    const rowName = i => "body-" + i;
    const restoreName = i => "restore-" + i;
    const reusableBranchIndices = compiled.rows.map((r, i) => ({row: r, index: i}))
        .filter(({row}) => row.reusable && row.op === "branch").map(({index}) => index);
    const orderedOneShot = oneShotOrder(compiled.rows);

    function makePlan(addresses) {
        const directContexts = addresses.directContexts;
        const runtime = addresses.runtime;
        const branchStorage = new Map(reusableBranchIndices.map((index, order) => {
            const selected = runtime.branchStorage + order * 24;
            return [index, {selected, alternate: selected + 8, zeroSource: selected + 16}];
        }));
        const directBranches = new Map();
        const call = (offset, args = [0, 0, 0, 0], name) =>
            ({function: sdk + offset, args, name});
        const copy = (dst, src, bytes, name) =>
            call(code.memcpy.offset, [dst, src, bytes, 0], name);
        const pivot = (ctx, name) =>
            call(code.longjmp.offset, [ctx, 1, 0, 0], name);

        function bodyCalls(row, index) {
            const rowBase = compiled.proof.tableBase + index * ROW_BYTES_PROGRAM;
            const rowResult = rowBase + PROGRAM_FIELD.result;
            const calls = row.calls.map(item => ({...item, args: [...item.args]}));
            const resultCall = row.resultCall ?? calls.length - 1;
            check(Number.isInteger(resultCall) && resultCall >= 0 && resultCall < calls.length,
                  "VM row result does not name one of its calls: " + index);

            if (resultCall === calls.length - 1 && calls[resultCall].saveResultTo === undefined) {
                calls[resultCall].saveResultTo = rowResult;
            } else {
                calls.push({function: sdk + code.identity64.offset,
                    args: [calls[resultCall].saveResultTo === undefined ?
                        {result: resultCall, bits: 64} : {u64: calls[resultCall].saveResultTo}, 0, 0, 0],
                    name: "vmBlockSelectPriorResult", saveResultTo: rowResult});
            }

            const zero = directContexts.get(row.op === "jump" ? row.nextRow : row.zeroRow);
            const nonzero = directContexts.get(row.nonzeroRow);
            const storage = branchStorage.get(index);

            if (row.reusable && row.op === "branch" && zero && nonzero) {
                const byte = differingAddressByte(zero, nonzero);

                if (byte !== null && row.normalized) {
                    calls.push(copy(storage.selected, storage.zeroSource, 8, "vmBlockBranchReset"),
                               copy(storage.selected + byte, storage.alternate + byte,
                                    {u32: rowResult}, "vmBlockBranchSelect"));
                    directBranches.set(index, {mode: "reusable-byte", selectorByte: byte,
                        zero, nonzero, ...storage});
                } else {
                    let condition = {u32: rowResult};

                    if (!row.normalized) {
                        calls.push(call(code.normalizeStatus.offset,
                                        [condition, 0, 0, 0], "vmBlockBranchNormalize"));
                        condition = {result: calls.length - 1, bits: 32};
                    }

                    calls.push(call(code.scaleBool8.offset,
                                    [0, condition, 0, 0], "vmBlockBranchSelectBytes"),
                               copy(storage.selected, storage.zeroSource, 8, "vmBlockBranchReset"));
                    const scaled = calls.length - 2;
                    calls.push(copy(storage.selected, storage.alternate,
                                    {result: scaled, bits: 32}, "vmBlockBranchSelect"));
                    directBranches.set(index, {mode: "reusable-pointer", zero, nonzero, ...storage});
                }
            } else if (!row.reusable && row.op === "jump" && zero) {
                directBranches.set(index, {mode: "direct", zero});
            } else if (!row.reusable && row.op === "branch" && zero && nonzero) {
                if (zero === nonzero) {
                    directBranches.set(index, {mode: "fixed", zero, nonzero});
                } else {
                    const byte = differingAddressByte(zero, nonzero);

                    if (byte !== null) {
                        directBranches.set(index, {mode: "byte", selectorByte: byte, zero, nonzero});
                    } else {
                        let condition = {u32: rowResult};

                        if (!row.normalized) {
                            calls.push(call(code.normalizeStatus.offset,
                                            [condition, 0, 0, 0], "vmBlockDirectNormalize"));
                            condition = {result: calls.length - 1, bits: 32};
                        }

                        const entry = directContexts.get(index);
                        const selected = entry + 0xb0, alternate = entry + 0xb8;
                        calls.push(call(code.scaleBool8.offset,
                                        [0, condition, 0, 0], "vmBlockDirectSelectBytes"));
                        const scaled = calls.length - 1;
                        calls.push(copy(selected, alternate,
                                        {result: scaled, bits: 32}, "vmBlockDirectSelect"),
                                   pivot({u64: selected}, "vmBlockDirectBranch"));
                        directBranches.set(index, {mode: "pointer", selected, alternate, zero, nonzero});
                    }
                }
            } else if (!row.reusable && row.op === "halt") {
                directBranches.set(index, {mode: "exit"});

                if (synchronousReturn) {
                    calls.push(call(code.longjmp.offset,
                                    [synchronousReturn.context, synchronousReturn.value, 0, 0],
                                    "vmSynchronousReturn"));
                }
            } else {
                throw new Error("VM block could not be linked directly");
            }

            return calls;
        }

        function bodyDefinition(index) {
            const row = compiled.rows[index];
            const calls = absoluteStateCalls(bodyCalls(row, index), compiled.proof.stateBase);
            const stackless = row.reusable &&
                isStacklessCallSequence(calls, sdk, code, memcpyOffset);
            const branch = directBranches.get(index);
            let tail = {kind: "exit"};

            if (branch?.mode === "direct" || branch?.mode === "fixed") {
                tail = {kind: "pivot", context: branch.zero};
            } else if (branch?.mode === "byte") {
                tail = {kind: "branch-byte", normalized: row.normalized,
                    selectorByte: branch.selectorByte,
                    zeroContext: branch.zero, nonzeroContext: branch.nonzero};
            } else if (branch?.mode === "reusable-byte" || branch?.mode === "reusable-pointer") {
                tail = {kind: "pivot-memory", contextAddress: branch.selected};
            }

            return {name: rowName(index), row: index, calls, continuation: tail,
                kind: !row.reusable ? "one-shot" : stackless ? "stackless" : "island", stackless};
        }

        const bodyDefinitions = [
            ...orderedOneShot.map(bodyDefinition),
            ...compiled.rows.map((r, i) => ({row: r, index: i}))
                .filter(({row}) => row.reusable).map(({index}) => bodyDefinition(index)),
        ];
        const islandBodies = bodyDefinitions.filter(d => d.kind === "island");
        const islandSet = new Set(islandBodies.map(d => d.row));
        const restoreDefinitions = [];
        for (const body of islandBodies) {
            const placement = addresses.layout?.segments[body.name];
            restoreDefinitions.push({name: restoreName(body.row), row: body.row,
                kind: "stackless", calls: [copy(addresses.island,
                                                placement ? base + placement.templateOffset : addresses.template,
                                                placement?.stackBytes || addresses.templateBytes, "vmRestoreIsland")],
                continuation: {kind: "pivot", context:
                    addresses.contexts.get(body.name) || addresses.bodyContext}});
        }
        const definitions = [...bodyDefinitions, ...restoreDefinitions];
        const publicName = index =>
            islandSet.has(index) ? restoreName(index) : rowName(index);
        const directNames = compiled.rows.map((_, i) => publicName(i));
        return {definitions, directBranches, publicName, directNames, branchStorage, islandSet};
    }

    const branchBytes = reusableBranchIndices.length * 24;
    const runtimeShape = runtimeBase => ({
        branchStorage: runtimeBase + RUNTIME_LAYOUT.branchStorage});
    const provisionalContexts = new Map(compiled.rows.map((_, i) =>
        [i, 0x7000000000 + i * 0x100]));
    const provisionalNamed = new Map(compiled.rows.map((_, i) =>
        [rowName(i), 0x7001000000 + i * 0x100]));
    const provisional = makePlan({directContexts: provisionalContexts,
        contexts: provisionalNamed, runtime: runtimeShape(0x7100000000),
        island: 0x7003000000, template: 0x7004000000, templateBytes: PAGE,
        bodyContext: 0x7005000000});
    const runtimeBytes = alignPage(branchBytes || 1);
    let layout = layoutVMArena(base, sdk, provisional.definitions, code, {
        stateBase: compiled.proof.stateBase, stateBytes: compiled.state.length,
        directNames: provisional.directNames, runtimeBytes, discardCompilerResults: true});

    let finalPlan;
    for (let pass = 0; pass < 3; pass++) {
        const directContexts = new Map(compiled.rows.map((_, i) =>
            [i, layout.contexts.get(provisional.directNames[i])]));
        const named = layout.contexts;
        finalPlan = makePlan({directContexts, contexts: named,
            runtime: runtimeShape(base + layout.runtimeOffset), island: base + layout.islandOffset,
            layout, template: base + layout.templatesOffset, templateBytes: layout.islandBytes,
            bodyContext: named.get(rowName(0))});
        const next = layoutVMArena(base, sdk, finalPlan.definitions, code, {
            stateBase: compiled.proof.stateBase, stateBytes: compiled.state.length,
            directNames: finalPlan.directNames, runtimeBytes, discardCompilerResults: true});
        const stable = next.bytes === layout.bytes && next.runtimeOffset === layout.runtimeOffset &&
            next.islandBytes === layout.islandBytes && next.contextOrder.every(name =>
            next.contexts.get(name) === layout.contexts.get(name));
        layout = next;

        if (stable) {
            break;
        }

        check(pass < 2, "VM combined-arena layout did not converge");
    }

    /*
     * The size probe only needs the converged layout: the image never grows past the
     * compiled one and the arena is zeroed up to its page-aligned size, so the frame
     * length is the layout's own byte count. Skipping the arena render keeps the first
     * attempt from building every worker frame twice.
     */
    if (options.measureOnly === true) {
        return {frameBytes: layout.bytes, imageBytes: compiled.image.length};
    }

    const runtimeBase = base + layout.runtimeOffset;
    const initialWords = [], runtimeMutations = [];
    for (const [index, storage] of finalPlan.branchStorage) {
        const branch = finalPlan.directBranches.get(index);
        initialWords.push({offset: storage.selected - base, value: branch.zero},
                          {offset: storage.alternate - base, value: branch.nonzero},
                          {offset: storage.zeroSource - base, value: branch.zero});
        runtimeMutations.push({offset: storage.selected - base, bytes: 8});
    }
    const extraMutations = [...finalPlan.directBranches.values()]
        .filter(b => b.mode === "pointer")
        .map(b => ({offset: b.selected - base, bytes: 8}));
    const built = buildVMArena(base, sdk, finalPlan.definitions, code, layout, {
        stateBase: compiled.proof.stateBase, stateBytes: compiled.state.length,
        discardCompilerResults: true, runtimeMutations, extraMutations, initialWords});
    const frame = built.frame;
    const entryContext = layout.contexts.get(finalPlan.publicName(compiled.proof.entryRow));
    check(Number.isSafeInteger(entryContext), "VM entry row has no generated context");

    const image = copyBytes(compiled.image), blocks = {};
    for (const [index, row] of compiled.rows.entries()) {
        const publicContext = layout.contexts.get(finalPlan.publicName(index));
        const u64w = (buf, off, val) => writeU64(buf, off, val);
        u64w(image, index * ROW_BYTES_PROGRAM + PROGRAM_FIELD.handler, publicContext);
        const body = built.proof.segments[rowName(index)];
        const restore = finalPlan.islandSet.has(index) ?
            built.proof.segments[restoreName(index)] : null;
        blocks[index] = {row: index, scope: row.scope, op: row.op,
            reusable: row.reusable, base: publicContext,
            bodyBase: layout.contexts.get(rowName(index)), logicalCalls: row.calls.length,
            bodyNativeCalls: body.nativeCalls,
            entryNativeCalls: restore?.nativeCalls || 0,
            nativeCalls: body.nativeCalls + (restore?.nativeCalls || 0),
            frameCalls: body.logicalCalls,
            lowering: finalPlan.directBranches.get(index)?.mode,
            arenaSegment: rowName(index),
            ...(row.reusable ? {reuseMode: finalPlan.islandSet.has(index) ? "island" : "stackless",
                reusableFrame: body} : {}),
            ...(restore ? {restoreSegment: restoreName(index), restoreFrame: restore} : {}),
        };
    }
    const proof = {kind: "vm-frame", architecture: "basic-block", base,
        bytes: frame.length, runtimeBase, runtimeBytes,
        runtime: {branchStorage: RUNTIME_LAYOUT.branchStorage},
        entryContext, arena: built.proof, blocks,
        reusableBlocks: compiled.rows.filter(r => r.reusable).length,
        stacklessReusableBlocks: Object.values(blocks)
            .filter(b => b.reuseMode === "stackless").length,
        islandReusableBlocks: Object.values(blocks)
            .filter(b => b.reuseMode === "island").length,
        directBlocks: Object.keys(blocks).length,
        directReusableBranches: Object.values(blocks)
            .filter(b => ["reusable-byte", "reusable-pointer"].includes(b.lowering)).length,
        tableBase: compiled.proof.tableBase, tableBytes: image.length,
        stateBase: compiled.proof.stateBase, stateBytes: compiled.state.length,
        rows: compiled.proof.rows, instructions: compiled.proof.instructions,
        terminals: compiled.proof.terminals, terminalRows: compiled.proof.terminalRows,
        userStateBytes: compiled.proof.userStateBytes,
        startResultAddress: compiled.proof.tableBase +
            compiled.proof.entryRow * ROW_BYTES_PROGRAM + PROGRAM_FIELD.result,
        synchronousReturn};
    return {frame, image, state: copyBytes(compiled.state), proof};
}

// ─── Section 5 : Resident VM core & row lowerer (from resident-vm.cjs) ──────

function coreProgram({sdk, code, stateBase, returnContext}) {
    const call = (offset, args = [0, 0, 0, 0], name) =>
        ({function: sdk + offset, args, name});
    const copy = (dst, src, bytes, name) =>
        call(code.memcpy.offset, [dst, src, bytes, 0], name);
    const row = offset => CORE.row + offset;
    const blocks = {
        step: {prefix: [
            copy(stateBase + CORE.row, {state64: CORE.current}, ROW_BYTES_RESIDENT,
                 "residentLoadRow"),
            {function: {state64: row(ROW.fn)}, args: [0, 1, 2, 3].map(i =>
                ({state64: row(ROW.args + i * 8)})), name: "residentCall"},
            copy(stateBase + CORE.result, {resultAddress: 1}, 8,
                 "residentSaveResult"),
            copy({state64: row(ROW.result)}, {resultAddress: 1}, 8,
                 "residentPublishResult"),
        ], test: call(code.equal64.offset,
                      [{state64: row(ROW.mode)}, MODE_NEXT, 0, 0], "residentIsNext"),
        normalized: true, zero: "dispatch", nonzero: "advance"},
        dispatch: {test: call(code.equal64.offset,
                              [{state64: row(ROW.mode)}, MODE_BRANCH, 0, 0], "residentIsBranch"),
        normalized: true, zero: "return-check", nonzero: "branch"},
        "return-check": {test: call(code.equal64.offset,
                                    [{state64: row(ROW.mode)}, MODE_RETURN, 0, 0], "residentIsReturn"),
        normalized: true, zero: "error", nonzero: "return"},
        advance: {prefix: [copy(stateBase + CORE.current,
                                {stateAddress: row(ROW.next)}, 8, "residentAdvance")],
        test: call(code.memoryNonzero64.offset,
                   [stateBase + CORE.current, 0, 0, 0], "residentNextValid"),
        normalized: true, zero: "error", nonzero: "step"},
        branch: {test: call(code.normalizeStatus.offset,
                            [{state32: CORE.result}, 0, 0, 0], "residentNormalizeBranch"),
        normalized: true, zero: "take-zero", nonzero: "take-nonzero"},
        "take-zero": {prefix: [copy(stateBase + CORE.current,
                                    {stateAddress: row(ROW.zero)}, 8, "residentTakeZero")],
        test: call(code.memoryNonzero64.offset,
                   [stateBase + CORE.current, 0, 0, 0], "residentZeroValid"),
        normalized: true, zero: "error", nonzero: "step"},
        "take-nonzero": {prefix: [copy(stateBase + CORE.current,
                                       {stateAddress: row(ROW.nonzero)}, 8, "residentTakeNonzero")],
        test: call(code.memoryNonzero64.offset,
                   [stateBase + CORE.current, 0, 0, 0], "residentNonzeroValid"),
        normalized: true, zero: "error", nonzero: "step"},
        return: {prefix: [copy(stateBase + CORE.terminal,
                               {stateAddress: row(ROW.terminal)}, 8, "residentSaveTerminal")],
        test: call(code.longjmp.offset,
                   [returnContext, DONE_VALUE, 0, 0], "residentReturn"),
        zero: "step", nonzero: "error"},
        error: {calls: [call(code.longjmp.offset,
                             [returnContext, ERROR_VALUE, 0, 0], "residentError")]},
    };
    return {state: allocBytes(CORE.bytes), entry: "step",
        prefix: [call(code.identity64.offset, [1, 0, 0, 0], "residentUnusedStart")],
        blocks};
}

function buildResidentCore(options) {
    const {base, limit, sdk, code, stateBase, tableBase, returnContext} = options;
    const program = coreProgram({sdk, code, stateBase, returnContext});
    const compiled = buildVMProgram({sdk, stateBase, tableBase, program});
    const built = buildVMFrame(base, sdk, compiled, code);
    check(built.frame.length <= limit, "Resident VM core exceeds its reserved frame");
    const stepRow = compiled.proof.labels["$block:step"];
    const entryContext = built.proof.blocks[stepRow]?.base;
    check(Number.isSafeInteger(entryContext) && entryContext >= base &&
        entryContext < base + built.frame.length,
          "Resident VM step context is missing");
    return {program, compiled, frame: built.frame, state: built.state,
        table: built.image, proof: built.proof, entryContext};
}

function lowerResidentProgram({compiled, sdk, code, base, limit, stateBase}) {
    const rows = compiled.rows.map(row => {
        const calls = row.calls.map(c => ({...c, args: [...c.args]}));
        let resultCall = row.resultCall ?? calls.length - 1;

        if (row.opcode === OP.branch && resultCall !== calls.length - 1) {
            calls.push({function: sdk + code.identity64.offset,
                args: [{result: resultCall, bits: 64}, 0, 0, 0],
                name: "residentSelectBranchResult"});
            resultCall = calls.length - 1;
        }

        return {...row, calls, resultCall};
    });

    const preloadCount = call => {
        let count = typeof call.function === "object" ? 1 : 0;
        for (const arg of call.args) {
            if (typeof arg === "number" || typeof arg === "bigint") {
                continue;
            }

            if (keys(arg) === "stateAddress" || keys(arg) === "resultAddress") {
                continue;
            }

            count++;
        }
        return count;
    };
    const rowCounts = rows.map(r =>
        r.calls.reduce((s, c) => s + preloadCount(c) + 1, 0));
    const starts = [];
    let totalRows = 0;
    for (const count of rowCounts) {
        starts.push(totalRows); totalRows += count;
    }
    const resultBase = align8(base + totalRows * ROW_BYTES_RESIDENT);
    const resultCounts = rows.map(r => r.calls.length);
    const resultStarts = [];
    let totalResults = 1;
    for (const count of resultCounts) {
        resultStarts.push(totalResults); totalResults += count;
    }
    const bytes = align8(resultBase - base + totalResults * 8);
    check(base + bytes <= limit, "Resident VM program exceeds its assigned image");
    const image = allocBytes(bytes);
    for (let i = 0; i < totalResults; i++) {
        put(image, resultBase - base + i * 8, SENTINEL);
    }
    const discard = resultBase;
    const addressOf = index => base + index * ROW_BYTES_RESIDENT;
    const entry = row => addressOf(starts[row]);
    const resultAddress = (row, call) => resultBase + (resultStarts[row] + call) * 8;
    const emitted = [];

    function sourceAddr(source, results) {
        const kind = keys(source);

        if (kind === "u32" || kind === "u64") {
            return {address: source[kind], bytes: kind === "u32" ? 4 : 8};
        }

        if (kind === "state32" || kind === "state64") {
            const bytes = kind === "state32" ? 4 : 8;
            const offset = source[kind];
            check(Number.isInteger(offset) && offset >= 0 &&
                offset + bytes <= compiled.proof.stateBytes,
                  "Resident VM state source is outside the declared state");
            return {address: stateBase + offset, bytes};
        }

        if (kind === "bits,result") {
            return {address: results[source.result], bytes: source.bits / 8};
        }

        throw new Error("Resident VM source is not loadable");
    }

    function encode(record) {
        const index = emitted.length, at = index * ROW_BYTES_RESIDENT;
        check(index < totalRows, "Resident VM row accounting changed");
        put(image, at + ROW.fn, record.function);
        record.args.forEach((arg, a) => put(image, at + ROW.args + a * 8, arg));
        put(image, at + ROW.result, record.result ?? discard);
        put(image, at + ROW.mode, record.mode ?? MODE_NEXT);
        put(image, at + ROW.next, record.next ?? addressOf(index + 1));
        put(image, at + ROW.zero, record.zero ?? 0);
        put(image, at + ROW.nonzero, record.nonzero ?? 0);
        put(image, at + ROW.terminal, record.terminal ?? 0);
        emitted.push(record);
        return index;
    }

    rows.forEach((row, rowIndex) => {
        const results = [];
        row.calls.forEach((call, callIndex) => {
            const pending = [];
            const operationIndex = emitted.length + preloadCount(call);
            const operationAddress = addressOf(operationIndex);
            let fn = call.function;

            if (typeof fn === "object") {
                const kind = keys(fn);
                let source = fn.u64;

                if (kind === "state64") {
                    check(Number.isInteger(fn.state64) && fn.state64 >= 0 &&
                        fn.state64 + 8 <= compiled.proof.stateBytes,
                          "Resident VM state function is outside the declared state");
                    source = stateBase + fn.state64;
                }

                pending.push({destination: operationAddress + ROW.fn, source, bytes: 8});
                fn = 0;
            }

            const args = call.args.map((arg, argIndex) => {
                if (typeof arg === "number" || typeof arg === "bigint") {
                    return arg;
                }

                const kind = keys(arg);

                if (kind === "stateAddress") {
                    return stateBase + arg.stateAddress;
                }

                if (kind === "resultAddress") {
                    return results[arg.resultAddress];
                }

                const source = sourceAddr(arg, results);
                pending.push({destination: operationAddress + ROW.args + argIndex * 8,
                    source: source.address, bytes: source.bytes});
                return 0;
            });
            for (const preload of pending) {
                encode({function: sdk + code.memcpy.offset,
                    args: [preload.destination, preload.source, preload.bytes, 0],
                    result: discard});
            }
            const ownResult = call.discardResult ? discard :
                call.saveResultTo ?? resultAddress(rowIndex, callIndex);
            results.push(ownResult);
            const final = callIndex === row.calls.length - 1;
            const record = {function: fn, args, result: ownResult};

            if (final) {
                if (row.opcode === OP.jump) {
                    record.mode = MODE_NEXT; record.next = entry(row.nextRow);
                } else if (row.opcode === OP.branch) {
                    record.mode = MODE_BRANCH;
                    record.zero = entry(row.zeroRow);
                    record.nonzero = entry(row.nonzeroRow);
                } else if (row.opcode === OP.halt) {
                    record.mode = MODE_RETURN;
                    record.terminal = row.terminal;
                    record.next = 0;
                } else {
                    throw new Error("Unknown resident VM control operation");
                }
            }

            encode(record);
        });
    });
    check(emitted.length === totalRows, "Resident VM emitted row count differs");
    return {image, base, bytes: image.length, state: copyBytes(compiled.state),
        stateBase, entry: entry(compiled.proof.entryRow), rows: totalRows,
        sourceRows: rows.length, results: totalResults - 1, discard,
        terminals: compiled.proof.terminals};
}

function invocationState(current) {
    const state = allocBytes(CORE.bytes);
    put(state, CORE.current, current);
    put(state, CORE.terminal, SENTINEL);
    return state;
}

// ─── Exports ─────────────────────────────────────────────────────────────────

export {
    buildVMProgram,
    buildVMFrame,
    buildVMArena,
    layoutVMArena,
    buildResidentCore,
    lowerResidentProgram,
    coreProgram,
    invocationState,
    expandLinearCalls,
    isStacklessCallSequence,
    ROW_BYTES_PROGRAM, ROW_BYTES_RESIDENT,
    PROGRAM_FIELD, ROW, CORE, OP,
    MODE_NEXT, MODE_BRANCH, MODE_RETURN,
    DONE_VALUE, ERROR_VALUE, SENTINEL,
    LINEAR_STEP,
};
