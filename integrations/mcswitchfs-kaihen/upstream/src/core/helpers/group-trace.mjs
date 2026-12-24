import coreRuntime from "../runtime.mjs";

const {openReservationGroup} = coreRuntime;

/**
 * Open a reservation group; kept as the shared wrapper around the core binding.
 *
 * When the caller does not pass `count` explicitly, the group size comes from
 * `config.RESERVATION_GROUP_COUNT` (falling back to 59), so the lever-1 knob sizes every
 * group — pre-pin, pin, copy and address — uniformly instead of leaving some hardcoded.
 */
export function openReservationGroupCycle({config, pktBuf, rootSession,
    count = config?.RESERVATION_GROUP_COUNT || 59}) {
    return openReservationGroup(rootSession, pktBuf, count);
}