/*
 * Raw thread helpers. They skip nn::os::CreateThread and go straight to the bare
 * SVC wrappers: the nn::os path hangs inside its own bookkeeping, while
 * svcCreateThread works. call_rop takes 6 arguments (x0-x5), which is exactly what
 * svcCreateThread expects.
 */

var RAW_THREAD_STACK_SIZE = 0x10000;

// ARM64 encodings: svc #0x0F is 0xD40001E1, ret is 0xD65F03C0.
var SVC_0F_ENCODING = 0xD40001E1n;
var RET_ENCODING = 0xD65F03C0n;

/*
 * svc #imm16 encodes as 0xD4000001 | (imm16 << 5), so svcSetThreadActivity (0x32)
 * is 0xD4000641. Its offset is not recorded in offsets.js, because the wrapper
 * table moves between builds.
 */
const SVC_32_ENCODING = 0xD4000641n;
const SVC_WRAPPER_SCAN_BEFORE = 0x400n;
const SVC_WRAPPER_SCAN_AFTER = 0x400n;

/* svcSetThreadActivity activity values. */
const THREAD_ACTIVITY_RUNNABLE = 0;
const THREAD_ACTIVITY_PAUSED = 1;

/*
 * ResultBusy is what the kernel returns for a thread it will not pause: the caller,
 * and the one background worker that has refused on every window measured so far.
 * It is a normal answer, not a failure.
 */
const THREAD_ACTIVITY_BUSY = 0xFA01;
const THREAD_WALK_LIMIT = 64;

/*
 * Scan SDK memory around the known SVC_GetThreadCoreMask wrapper for the
 * svc #0x0F (SetThreadCoreMask) trampoline. A match only counts when a ret sits
 * on the very next instruction, which is what a standalone SVC wrapper looks
 * like. That condition rejects an svc #0x0F found mid-function or read as data.
 *
 * Returns the address of the svc instruction, or 0n when the scan fails.
 */
function findSvcSetCoreMask() {
    if (SVC_SetThreadCoreMask !== 0n) {
        return SVC_SetThreadCoreMask;
    }

    var base = SVC_GetThreadCoreMask;

    for (var off = 0; off < 0x40; off += 4) {
        var addr = base + BigInt(off);
        var instr = read32(addr);

        if (instr === SVC_0F_ENCODING) {
            var next = read32(addr + 4n);

            if (next === RET_ENCODING) {
                SVC_SetThreadCoreMask = addr;
                return addr;
            }
        }
    }

    return 0n;
}

/*
 * Pin a raw thread to one core by narrowing its affinity mask. Call it after
 * createRawWorker and before startRawWorker.
 */
function pinWorkerToCore(handle, core) {
    if (SVC_SetThreadCoreMask === 0n) {
        return 0xFFFFFFFF;
    }

    var mask = 1n << BigInt(core);
    var rc = call_rop(SVC_SetThreadCoreMask,
                      BigInt(handle), BigInt(core), mask);

    return Number(rc) >>> 0;
}

/*
 * Find a standalone SVC wrapper near `anchor`: the encoding of `svc #imm`
 * immediately followed by `ret`. The pair is the whole body of an SDK wrapper,
 * so a match inside a function body, where the next instruction is anything but
 * a return, does not count.
 *
 * @param {bigint} encoding The `svc #imm` instruction word being searched for.
 * @param {bigint} anchor Known wrapper to scan around.
 * @returns {bigint} Address of the svc instruction, or 0n.
 */
function findSvcRetWrapper(encoding, anchor) {
    const start = anchor - SVC_WRAPPER_SCAN_BEFORE;
    const end = anchor + SVC_WRAPPER_SCAN_AFTER;

    for (let addr = start; addr < end; addr += 4n) {
        if (read32(addr) === encoding && read32(addr + 4n) === RET_ENCODING) {
            return addr;
        }
    }

    return 0n;
}

/** svcSetThreadActivity, located once per run, or 0n when the scan fails. */
function svcSetThreadActivityAddress() {
    if (SVC_SetThreadActivity === 0n && SVC_GetThreadPriority !== 0n) {
        SVC_SetThreadActivity = findSvcRetWrapper(SVC_32_ENCODING, SVC_GetThreadPriority);
    }

    return SVC_SetThreadActivity;
}

/*
 * Read the priority and core mask of one thread handle through `buf` (0x20
 * bytes). Returns { priority, core } or null when either read fails or the
 * values do not describe a usable thread.
 */
function readThreadScheduling(handle, buf) {
    write64(buf, 0n);

    if (call_rop(SVC_GetThreadPriority, buf, BigInt(handle)) !== 0n) {
        return null;
    }

    const priority = Number(read32(buf)) >>> 0;

    write64(buf + 8n, 0n);
    write64(buf + 16n, 0n);

    if (call_rop(SVC_GetThreadCoreMask, buf + 8n, buf + 16n, BigInt(handle)) !== 0n) {
        return null;
    }

    const idealCore = Number(read32(buf + 8n)) >>> 0;
    const mask = read64(buf + 16n);

    if (!(priority > 0 && priority < 64 && mask > 0n)) {
        return null;
    }

    let core = idealCore;

    if (core === 0xFFFFFFFF || core > 7) {
        for (let bit = 0; bit < 8; bit++) {
            if (mask & (1n << BigInt(bit))) {
                core = bit;
                break;
            }
        }
    }

    return {priority, core, mask};
}

/*
 * Walk the nn::os thread manager list and collect every thread the payload can
 * address, with the priority and core mask a raw worker can borrow.
 *
 * The list is the game's own nn::os threads. Our raw workers are created through
 * svcCreateThread and never enter it, so a freeze built from this walk cannot
 * touch the wave that is running.
 *
 * @returns {{threads: Array<object>, nodes: number}|null} Threads found and the
 *     number of nodes visited, or null when the manager is unreadable.
 */
function walkGameThreads() {
    const manager = read64(THREAD_MANAGER_PTR);

    if (!manager || manager === 0n) {
        return null;
    }

    const sentinel = manager + 0xF8n;
    const seen = new Set();
    const threads = [];
    const buf = allocPage(0x20);
    let node = read64(manager + 0xF8n);
    let visited = 0;

    for (; visited < THREAD_WALK_LIMIT && node !== sentinel && node !== 0n; visited++) {
        const key = String(node);

        if (seen.has(key)) {
            break;
        }

        seen.add(key);

        const handle = Number(read32(node + 0x1B0n)) >>> 0;
        const next = read64(node);

        if (handle > 0 && handle < 0xFFFF8000) {
            const scheduling = readThreadScheduling(handle, buf);

            if (scheduling) {
                threads.push({handle, priority: scheduling.priority, core: scheduling.core,
                    mask: scheduling.mask});
            }
        }

        node = next;
    }

    return {threads, nodes: visited};
}

/*
 * Walk the nn::os thread manager linked list and pick up a valid priority and
 * core mask from a live game thread.
 *
 * Returns { priority, core, handle, nodes }, or null when the walk fails.
 */
function borrowThreadScheduling() {
    const walk = walkGameThreads();

    if (!walk) {
        return null;
    }

    let best = null;
    let unionMask = 0n;

    for (const thread of walk.threads) {
        unionMask |= BigInt(thread.mask || 0n);

        if (!best || thread.priority < best.priority) {
            best = thread;
        }
    }

    if (!best) {
        return null;
    }

    const availableMask = unionMask > 0n ? unionMask : best.mask;

    return {priority: best.priority, core: best.core, handle: best.handle,
        nodes: walk.nodes, mask: best.mask, availableMask: availableMask,
        cores: maskCoreList(availableMask)};
}

/* Enumerate the core ids present in a Horizon affinity mask. */
function maskCoreList(mask) {
    const cores = [];

    for (let bit = 0; bit < 32; bit++) {
        if (mask & (1n << BigInt(bit))) {
            cores.push(bit);
        }
    }

    return cores;
}

/*
 * A refused pause is not always a failure: the kernel answers ResultBusy for the
 * calling thread, and the one refractory background worker answers the same, so a
 * busy answer is reported as such instead of as an error.
 *
 * @param {number} rc Result code from svcSetThreadActivity.
 * @returns {boolean} True when the thread simply could not be paused.
 */
function isUnpausableActivityResult(rc) {
    return rc === THREAD_ACTIVITY_BUSY;
}

/*
 * Pause every game thread, except the handles the caller already saw answer ResultBusy.
 *
 * The caller is left runnable by the kernel, which refuses to pause the thread that
 * asks with ResultBusy. That is the whole exclusion mechanism: no thread id is read,
 * so a build whose svcGetThreadId wrapper cannot be found still freezes correctly.
 * The same busy answer marks the refractory background worker; a caller that passes
 * the handles that refused in an earlier freeze of the run skips them instead of
 * asking again, since they answer the same on every window measured so far.
 *
 * The freeze stops the game's own FS traffic, which is what moves the page heap while
 * the pin, the copy waves and the promotion run: measured on an idle menu, nineteen
 * counter reads over ten seconds stayed on the same value.
 *
 * @param {Set<number>} [skipHandles] Handles known to refuse ResultBusy; not called again.
 * @returns {object} Paused, refused and skipped threads, or why the freeze did not run.
 */
function freezeGameThreads(skipHandles) {
    const activity = svcSetThreadActivityAddress();

    if (activity === 0n) {
        return {ok: false, error: "svc-set-thread-activity-unavailable"};
    }

    const walk = walkGameThreads();

    if (!walk) {
        return {ok: false, error: "thread-list-unreadable"};
    }

    const paused = [];
    const refused = [];
    const skipped = [];

    for (const thread of walk.threads) {
        if (skipHandles && skipHandles.has(thread.handle)) {
            skipped.push(thread);
            continue;
        }

        const rc = Number(call_rop(activity, BigInt(thread.handle),
                                   BigInt(THREAD_ACTIVITY_PAUSED))) >>> 0;

        if (rc === 0) {
            paused.push(thread);
        } else {
            refused.push({handle: thread.handle, priority: thread.priority, rc});
        }
    }

    return {ok: true, paused, refused, skipped, nodes: walk.nodes};
}

/*
 * Put every thread a freeze paused back to Runnable.
 *
 * Symmetry is mandatory: a thread left paused holds whatever lock it had, so the
 * caller must reach this on every exit path, including the error ones.
 *
 * @param {Array<object>} paused Threads returned by freezeGameThreads.
 * @returns {object} How many resumed and which refused.
 */
function resumeGameThreads(paused) {
    const activity = svcSetThreadActivityAddress();
    const resumed = [];
    const failed = [];

    if (activity === 0n || !Array.isArray(paused) || !paused.length) {
        return {ok: activity !== 0n, resumed, failed};
    }

    for (const thread of paused) {
        const rc = Number(call_rop(activity, BigInt(thread.handle),
                                   BigInt(THREAD_ACTIVITY_RUNNABLE))) >>> 0;

        if (rc === 0) {
            resumed.push(thread.handle);
        } else {
            failed.push({handle: thread.handle, rc});
        }
    }

    return {ok: failed.length === 0, resumed, failed};
}

// ----- Raw-thread frame building -----

/*
 * Build a ROP frame a raw thread can run. The chain ends with SVC_ExitThread.
 *
 * `calls` is an array of { fn, args: [x0, x1, x2, x3] } with literal arguments: the
 * shipped workers pass plain constants, so the frame carries no load step. The result is
 * { frame, size, count }, where count is the native step count that frameArgSlot() in
 * orchestration.js indexes.
 */
function buildRawFrame(calls) {
    var count = calls.length;

    if (count < 1 || FRAME_RESULT + count * 8 > 0x1000) {
        throw new Error("worker frame has an unsupported step count: " + count);
    }

    var tables = 0x1000;
    var stack = _frameAlignPage(tables + count * 0x100) + 0x10000;
    var size = _frameAlignPage(stack + count * FRAME_STEP + 0x4000);
    var frame = allocPage(size);

    if (!frame) {
        throw new Error("buildRawFrame: allocPage(" + size + ") failed");
    }

    call_rop(GADGET_MEMSET, frame, 0n, BigInt(size));

    var put = function(off, v) {
        write64(frame + BigInt(off), BigInt(v));
    };

    put(0x10, frame + BigInt(tables));
    put(0x30, _frameGetArg(calls[0], 0));
    put(0x58, GADGET_LOAD_TABLE);
    put(0x68, frame + BigInt(stack));

    for (var i = 0; i < count; i++) {
        var table = tables + i * 0x100;
        var sp = stack + i * FRAME_STEP;

        put(table, frame + BigInt(table) + 0x10n);
        put(table + 0x80, calls[i].fn);
        put(FRAME_RESULT + i * 8, FRAME_SENTINEL);

        put(sp + 8, GADGET_CALL4);
        put(sp + 0x10, _frameGetArg(calls[i], 1));
        put(sp + 0x20, _frameGetArg(calls[i], 2));
        put(sp + 0x28, _frameGetArg(calls[i], 3));
        put(sp + 0xd8, GADGET_SAVE_RESULT);
        put(sp + 0x118, frame + BigInt(FRAME_RESULT + i * 8));

        if (i + 1 < count) {
            put(sp + 0x108, frame + BigInt(tables + (i + 1) * 0x100));
            put(sp + 0xe8, _frameGetArg(calls[i + 1], 0));
            put(sp + 0x128, GADGET_LOAD_TABLE);
        } else {
            put(sp + 0x128, SVC_ExitThread);
        }
    }

    return {
        frame: frame,
        size: size,
        count: count
    };
}

// ----- Thread lifecycle -----

/*
 * Create a raw kernel thread that runs a ROP frame, without starting it.
 * Callers that relaunch workers can pass reusable buffers shaped
 * { stack, handleBuf }.
 */
function createRawWorker(frameAddr, scheduling, reusable) {

    /*
     * Callers that launch workers over and over can hand stable buffers in here.
     * Reusing them saves the 64 KiB malloc-backed stack every worker would
     * otherwise allocate on every wave.
     */
    reusable = reusable || {};
    var stack = reusable.stack ? BigInt(reusable.stack) : allocPage(RAW_THREAD_STACK_SIZE);
    call_rop(GADGET_MEMSET, stack, 0n, BigInt(RAW_THREAD_STACK_SIZE));
    var stackTop = stack + BigInt(RAW_THREAD_STACK_SIZE);

    var handleBuf = reusable.handleBuf ? BigInt(reusable.handleBuf) : allocPage(0x10);
    write64(handleBuf, 0n);

    /*
     * svcCreateThread(&out_handle, entry, arg, stack_top, priority, core).
     * call_rop takes 6 arguments and maps them straight onto x0-x5.
     */
    var rc = call_rop(SVC_CreateThread,
                      handleBuf,                          // x0: &out_handle
                      GADGET_LONGJMP,                     // x1: entry point (longjmp into ROP chain)
                      frameAddr,                          // x2: argument (frame address)
                      stackTop,                           // x3: stack top
                      BigInt(scheduling.priority),        // x4: priority
                      BigInt(scheduling.core)             // x5: processor core
    );

    if (rc !== 0n) {
        return { handle: 0, rc: Number(rc) >>> 0, stack: stack, stackTop: stackTop, handleBuf: handleBuf };
    }

    var handle = Number(read32(handleBuf)) >>> 0;

    return { handle: handle, rc: 0, stack: stack, stackTop: stackTop, handleBuf: handleBuf, started: false };
}

function startRawWorker(worker) {
    if (!worker || worker.rc !== 0 || !worker.handle || worker.started) {
        return 0xFFFFFFFF;
    }

    var startRc = call_rop(SVC_StartThread, BigInt(worker.handle));

    if (startRc !== 0n) {
        worker.rc = Number(startRc) >>> 0;
        return worker.rc;
    }

    worker.started = true;
    return 0;
}

/*
 * Create and start in one call.
 *
 * Upstream removed this as a convenience wrapper; the autoloader overlay uses
 * it in four places (SD probe, RO donor staging, kaiHEN launch). Restored
 * verbatim from before the merge.
 */
function launchRawWorker(frameAddr, scheduling, reusable) {
    var worker = createRawWorker(frameAddr, scheduling, reusable);

    if (worker.rc !== 0) {
        return worker;
    }

    if (startRawWorker(worker) !== 0) {
        call_rop(F_CloseHandle, BigInt(worker.handle));
        worker.handle = 0;
    }

    return worker;
}

/*
 * Block on svcWaitSynchronization until the raw thread exits.
 *
 * Returns true when the thread exited, false on timeout.
 */
function waitRawThread(handle, timeoutNs, reusableWaitBuf) {
    timeoutNs = timeoutNs || 1000000000n; // 1 second default
    var waitBuf = reusableWaitBuf ? BigInt(reusableWaitBuf) : allocPage(0x20);
    write64(waitBuf, 0n);           // out_index
    write32(waitBuf + 8n, BigInt(handle)); // handles array (1 handle)

    var rc = call_rop(SVC_WaitSync,
                      waitBuf,                    // x0: &out_index
                      waitBuf + 8n,               // x1: handles array
                      1n,                         // x2: handle count
                      timeoutNs                   // x3: timeout in nanoseconds
    );

    return Number(rc) >>> 0;
}

// Close a raw thread handle once the thread has exited.
function closeRawThread(handle) {
    call_rop(F_CloseHandle, BigInt(handle));
}
