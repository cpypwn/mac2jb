/*
 * Persistent field-copy worker pool on the resident VM engine.
 *
 * Port of Solanum's stage2-worker-pool. Each of the five roles is a VM frame
 * program with two alternating generations: a worker waits on startGates[g],
 * runs its plan body (plan[0] is the master wait the pool replaces), signals
 * completionGates[i] with that signal's result stored into
 * completionResultBanks[g] + i * 8, then waits on startGates[g ^ 1]. The stop
 * flag turns that wake into the "stopped" terminal.
 *
 * Plans use the machine call shape {function, args} (a legacy {fn, args} is
 * accepted) with Number or BigInt immediates. The only dynamic shape left is
 * {u32: slot}, the state slot the host writes the per-wave release or trigger
 * handle into.
 */

import coreRuntime from "../runtime.mjs";
import {
    installVMWorker,
    allocateProgramState,
    startVMWorker,
    joinVMWorker
} from "./resident-runtime.mjs";

const {
    F_SignalToAddress,
    F_Sleep,
    F_WaitForAddress,
    FRAME_SENTINEL,
    allocPage,
    call_rop,
    findIntrinsics,
    read64,
    write32,
    write64
} = coreRuntime;

const INFINITE_TIMEOUT_NS = 0xffffffffffffffffn;
const GATE_OPEN_COUNT = 0x7fffffff;
const POOL_RESULT_PAGE_BYTES = 0x1000;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const POOL_WAVE_TIMEOUT_MS = 1000;
const POOL_STOP_TIMEOUT_MS = 400;
const WAIT_TIMEOUT_RESULT = 0xEA01;

/* Start gates wait without a timeout: the host decides when the next wave runs. */
function poolWait(address) {
    return {function: Number(F_WaitForAddress), args: [address, 0, 1, INFINITE_TIMEOUT_NS]};
}

function poolSignal(address) {
    return {function: Number(F_SignalToAddress), args: [address, 1, 0, GATE_OPEN_COUNT]};
}

function poolEqual(left, right) {
    return {function: Number(findIntrinsics(["equal64"]).equal64),
        args: [left, right, 0, 0]};
}

function poolArgument(argument) {
    if (argument === null || argument === undefined) {
        return 0;
    }

    if (typeof argument === "bigint" || typeof argument === "number") {
        const value = BigInt(argument);

        if (value >= 0n && value <= MAX_SAFE_BIGINT) {
            return Number(value);
        }

        return value;
    }

    if (typeof argument === "object" && argument.u32 !== undefined) {
        return {u32: Number(argument.u32)};
    }

    throw new Error("pool argument is not supported");
}

/*
 * Build one worker program: the two-generation loop around the plan body.
 */
export function buildPoolProgram(options) {
    const {plan, startGates, completionGate, stopFlag,
        resultBases, completionResultBases} = options;
    const body = plan.slice(1);

    if (!body.length) {
        throw new Error("worker pool plan has no body calls");
    }

    const isWaitCall = call =>
        Number(call.function ?? call.fn) === Number(F_WaitForAddress);
    const savedBody = generation => body.map((call, index) => ({
        function: Number(call.function ?? call.fn),
        args: call.args.map(poolArgument),
        saveResultTo: resultBases[generation] + index * 8
    }));

    const finish = (generation, nextGeneration, nextRun, prefix) => ({
        prefix: [...prefix,
            {...poolSignal(completionGate),
                saveResultTo: completionResultBases[generation]},
            poolWait(startGates[nextGeneration])],
        test: poolEqual({u64: Number(stopFlag)}, 1),
        normalized: true,
        zero: nextRun,
        nonzero: "stopped"
    });

    /*
     * Split the body at every gate wait: a timeout returns the kernel code 0xEA01, the
     * branch skips the rest of this generation's plan and returns the worker to its park
     * for the next generation. The host sees every worker complete and rejects the wave on
     * the missing spans/sends, so a missing guard or dose costs a retry instead of a
     * wedged pool. A gate that is already open answers 0xFA01, so only the timeout code
     * aborts.
     */
    const abortableChain = (generation, nextGeneration, nextRun, suffix, saved) => {
        const blocks = {};
        const segments = [];
        let prefix = [];

        for (let index = 0; index < saved.length; index++) {
            prefix.push(saved[index]);

            if (isWaitCall(body[index])) {
                segments.push(prefix);
                prefix = [];
            }
        }

        const finishName = "finish" + suffix;
        const abortedName = "aborted" + suffix;
        const names = segments.map((__, index) =>
            index === 0 ? "run" + suffix : "run" + suffix + "Wait" + index);

        for (let index = 0; index < segments.length; index++) {
            const wait = segments[index][segments[index].length - 1];

            blocks[names[index]] = {
                prefix: segments[index],
                test: poolEqual({u64: wait.saveResultTo}, WAIT_TIMEOUT_RESULT),
                normalized: true,
                zero: index + 1 < names.length ? names[index + 1] : finishName,
                nonzero: abortedName
            };
        }

        blocks[abortedName] = finish(generation, nextGeneration, nextRun, []);
        blocks[finishName] = finish(generation, nextGeneration, nextRun, prefix);
        return blocks;
    };

    const run = (generation, nextGeneration, nextRun, suffix) => {
        const saved = savedBody(generation);
        const blocks = {};

        if (saved.some((_, index) => isWaitCall(body[index]))) {
            Object.assign(blocks, abortableChain(generation, nextGeneration,
                                                 nextRun, suffix, saved));
        } else {
            blocks["run" + suffix] = finish(generation, nextGeneration, nextRun, saved);
        }

        return blocks;
    };

    const runA = run(0, 1, "runB", "A");
    const runB = run(1, 0, "runA", "B");

    const blocks = {
        checkA: {
            prefix: [],
            test: poolEqual({u64: Number(stopFlag)}, 1),
            normalized: true,
            zero: "runA",
            nonzero: "stopped"
        },
        ...runA,
        ...runB,
        stopped: {calls: [poolEqual(1, 1)]}
    };

    return {
        state: new Uint8Array(8),
        entry: "checkA",
        prefix: [poolWait(startGates[0])],
        blocks
    };
}

/* Install the five VM worker frames; nothing runs until the pool is launched. */
export function createFieldWorkerPool(options) {
    const {plans, gates, scheduling} = options;
    const resultOffsets = [];
    let resultBytes = 0;

    for (const plan of plans) {
        const bytes = (plan.length - 1) * 8;

        resultOffsets.push(resultBytes);
        resultBytes += bytes;
    }

    if (resultBytes > POOL_RESULT_PAGE_BYTES) {
        throw new Error("worker pool results exceed one page");
    }

    const resultBanks = [allocPage(POOL_RESULT_PAGE_BYTES),
        allocPage(POOL_RESULT_PAGE_BYTES)];
    const completionResultBanks = [allocPage(POOL_RESULT_PAGE_BYTES),
        allocPage(POOL_RESULT_PAGE_BYTES)];
    const startGates = [gates.masterGate, gates.alternateMasterGate];
    const completionGates = gates.poolCompletionGates;
    const stopFlag = gates.poolStopFlag;
    const compoundFlag = gates.compoundRunFlag;

    const installMs = {program: 0, state: 0, code: 0, sizes: 0, alloc: 0, compile: 0,
        frame: 0, write: 0};

    const workers = plans.map((plan, index) => {
        const programStartedAt = Date.now();
        const program = buildPoolProgram({
            plan,
            startGates: startGates.map(Number),
            completionGate: Number(completionGates[index]),
            stopFlag: Number(stopFlag),
            resultBases: resultBanks.map(bank =>
                Number(bank) + resultOffsets[index]),
            completionResultBases: completionResultBanks.map(bank =>
                Number(bank) + index * 8)
        });
        installMs.program += Date.now() - programStartedAt;

        const stateStartedAt = Date.now();
        const stateBase = allocateProgramState();
        installMs.state += Date.now() - stateStartedAt;

        const worker = installVMWorker({program, stateBase});

        for (const [name, elapsed] of Object.entries(worker.installMs)) {
            installMs[name] += elapsed;
        }

        return {role: index, worker};
    });

    return {
        plans,
        workers,
        installMs,
        resultOffsets,
        resultBytes,
        resultBanks,
        completionResultBanks,
        startGates,
        completionGates,
        stopFlag,
        compoundFlag,
        scheduling,
        generation: 0,
        launched: false
    };
}

/* Start all five worker threads: each parks on startGates[0]. */
export function launchFieldWorkerPool(pool) {
    if (pool.launched) {
        return {ok: true};
    }

    /*
     * The gate block is shared with the one-path placement wave, which leaves
     * masterGate open (1). A worker parking on an open gate returns from its
     * wait immediately and runs its plan unasked, so both start gates are
     * closed before the first thread exists.
     */
    write32(pool.startGates[0], 0n);
    write32(pool.startGates[1], 0n);

    for (const entry of pool.workers) {
        const started = startVMWorker(entry.worker, {scheduling: {
            priority: pool.scheduling.priority + entry.role,
            core: pool.scheduling.core
        }});

        if (!started.ok) {
            pool.launched = pool.workers.some(item => Boolean(item.worker.handle));
            return {ok: false, error: started.error, role: entry.role};
        }
    }

    pool.launched = true;
    pool.generation = 0;
    return {ok: true};
}

/*
 * Prepare the current generation: fill its result and completion banks with
 * SENTINEL and close both start gates. The gate just consumed still reads open
 * from the previous wave, and a stale open gate would release the next wait as
 * soon as the worker parks on it, running the following generation unasked.
 */
export function resetFieldWorkerPool(pool) {
    const bank = pool.resultBanks[pool.generation];

    for (let offset = 0; offset < pool.resultBytes; offset += 8) {
        write64(bank + BigInt(offset), FRAME_SENTINEL);
    }

    const completion = pool.completionResultBanks[pool.generation];

    for (let index = 0; index < pool.workers.length; index++) {
        write64(completion + BigInt(index * 8), FRAME_SENTINEL);
    }

    write32(pool.startGates[0], 0n);
    write32(pool.startGates[1], 0n);

    for (const gate of pool.completionGates || []) {
        write32(gate, 0n);
    }
}

/* Clear the current generation's start gate and release the parked workers. */
export function startFieldWorkerPool(pool) {
    const gate = pool.startGates[pool.generation];

    write32(gate, 0n);
    call_rop(F_SignalToAddress, gate, 1n, 0n, BigInt(GATE_OPEN_COUNT));
}

/* Poll until every worker of the current generation stored its completion signal. */
export function waitFieldWorkerPool(pool, timeoutMs = POOL_WAVE_TIMEOUT_MS) {
    const bank = pool.completionResultBanks[pool.generation];
    const started = Date.now();

    for (;;) {
        let finished = 0;

        for (let index = 0; index < pool.workers.length; index++) {
            if (read64(bank + BigInt(index * 8)) !== FRAME_SENTINEL) {
                finished++;
            }
        }

        if (finished === pool.workers.length) {
            return {ok: true};
        }

        if (Date.now() - started > timeoutMs) {
            return {ok: false, finished, error: "worker pool wave did not complete"};
        }

        call_rop(F_Sleep, 200000n);
    }
}

export function advanceFieldWorkerPool(pool) {
    pool.generation ^= 1;
}

/* Read one plan call's result from the named generation's bank. */
export function readFieldWorkerResult(pool, generation, role, planIndex) {
    if (!Number.isInteger(planIndex) || planIndex < 1) {
        throw new Error("pool result index is outside its plan: " + planIndex);
    }

    const address = pool.resultBanks[generation] +
        BigInt(pool.resultOffsets[role] + (planIndex - 1) * 8);

    return read64(address);
}

/*
 * Stop the parked pool: raise the stop flag, release the gate the workers wait
 * on, and join every thread expecting the "stopped" terminal.
 */
export function stopFieldWorkerPool(pool) {
    if (!pool.launched) {
        return {ok: true, terminals: []};
    }

    write64(pool.stopFlag, 1n);

    /*
     * Signal both start gates: a worker whose generation drifted from the
     * pool's parked on the other gate, and stop() must reach it anyway.
     */
    for (const gate of pool.startGates) {
        write32(gate, 0n);
        call_rop(F_SignalToAddress, gate, 1n, 0n, BigInt(GATE_OPEN_COUNT));
    }

    const terminals = [];
    let ok = true;
    const deadline = Date.now() + POOL_STOP_TIMEOUT_MS;

    for (const entry of pool.workers) {
        if (!entry.worker.handle) {
            continue;
        }

        const remainingMs = deadline - Date.now();

        if (remainingMs <= 0) {
            ok = false;
            terminals.push("timeout");
            continue;
        }

        const joined = joinVMWorker(entry.worker,
                                    {timeoutNs: BigInt(Math.ceil(remainingMs)) * 1000000n});

        terminals.push(joined.terminal);

        if (!joined.ok || joined.terminal !== "stopped") {
            ok = false;
        }
    }

    pool.launched = pool.workers.some(entry => Boolean(entry.worker.handle));
    return {ok, terminals};
}
