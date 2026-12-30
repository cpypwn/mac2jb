/*
 * Layout of the per-wave evidence summary.
 *
 * Port of Solanum's stage2-wave-summary: worker result positions are derived
 * from the very plans the pool frames run, so the machine's native predicates
 * and the host parser cannot disagree about an offset.
 *
 * A plan's IPC send sits at plan index i (plan[0] is the dropped master wait),
 * with its start tick at i-1 and its end tick at i+1. The result bank stores
 * body call i-1 at (i-1)*8, so the three offsets are (i-2)*8, (i-1)*8, i*8.
 */

const REPLY_BYTES = 80;

function check(condition, message) {
    if (!condition) {
        throw new Error(message);
    }
}

const align8 = value => Math.ceil(value / 8) * 8;

export function layout(plans) {
    let resultBytes = 0;
    const workers = plans.map((plan, workerIndex) => {
        const resultOffset = resultBytes;
        const workerBytes = (plan.length - 1) * 8;

        resultBytes += workerBytes;
        return {workerIndex, resultOffset, resultBytes: workerBytes};
    });

    let cursor = align8(resultBytes);
    const ipc = [];

    for (const [workerIndex, plan] of plans.entries()) {
        for (const [index, step] of plan.entries()) {
            if (step?.kind !== "ipc") {
                continue;
            }

            check(index >= 2 && index + 1 < plan.length,
                  "Stage-2 IPC calls require adjacent start and end evidence");
            const worker = workers[workerIndex];

            ipc.push({workerIndex, index, step, role: step.name,
                transportOffset: worker.resultOffset + (index - 1) * 8,
                startOffset: worker.resultOffset + (index - 2) * 8,
                endOffset: worker.resultOffset + index * 8,
                replyOffset: cursor});
            cursor += REPLY_BYTES;
        }
    }

    const guardOffset = cursor;

    cursor += 32;
    const memoryOffset = cursor;

    cursor += 256;
    const memoryTransportOffset = cursor;

    cursor += 16;
    check(cursor <= 0x1000, "Stage-2 wave evidence exceeds its summary buffer");

    return {resultBytes, workers, ipc, replyBytes: REPLY_BYTES,
        byRole: Object.fromEntries(ipc.map(item => [item.role, item])),
        guardOffset, memoryOffset, memoryTransportOffset};
}
