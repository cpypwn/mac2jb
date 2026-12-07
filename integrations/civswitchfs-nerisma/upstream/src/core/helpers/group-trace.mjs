import coreRuntime from "../runtime.mjs";
import {formatOpenFootprint} from "../log-format.mjs";
import {isVerboseLogging, verboseLog} from "../logger.mjs";

const {
    openReservationGroup,
    readAllocationCounters
} = coreRuntime;

/**
 * Open a reservation group and measure the whole cycle around it, when the trace is on.
 *
 * The bracket inside `openReservationGroup` starts after `ConvertToDomain`, so it reports the
 * 59 cmd-1200 objects alone. This one also covers the session open, the domain conversion, the
 * root copy and the wrap, which is the only part of the cycle that could carve pages, and the
 * part a group-cycle preheat would have to act on.
 *
 * Synchronous on purpose: every caller starts its workers right after this call, and an
 * awaited log would put a microtask between the group and the wave even with the trace off.
 * The line is therefore queued and its failure swallowed, because a lost diagnostic line must
 * not fail a wave. The line goes through `verboseLog`, so the trace costs nothing in a normal
 * run and nothing when verbose logging is off.
 *
 * @param {object} input Config carrying `TRACE_GROUP_CYCLE`, the label to print, the shared
 * packet buffer, the root session and an optional reservation count.
 * @returns {object} The group object `openReservationGroup` returns, unchanged.
 */
export function openReservationGroupCycle({config, label, pktBuf, rootSession, count = 59}) {
    const traced = config?.TRACE_GROUP_CYCLE === true && isVerboseLogging();

    if (!traced) {
        return openReservationGroup(rootSession, pktBuf, count);
    }

    const before = readAllocationCounters(rootSession, pktBuf);
    const group = openReservationGroup(rootSession, pktBuf, count);
    const after = before ? readAllocationCounters(rootSession, pktBuf) : null;

    if (after) {
        verboseLog("OPEN: label=" + label + formatOpenFootprint(before, after)).catch(() => {});
    }

    return group;
}
