import coreRuntime from "../runtime.mjs";

const {openReservationGroup, openReservationSession} = coreRuntime;

/** Open a reservation group; kept as the shared wrapper around the core binding. */
export function openReservationGroupCycle({pktBuf, rootSession, count = 59}) {
    return openReservationGroup(rootSession, pktBuf, count);
}

/** Open the persistent domain session a copy series reuses across steps. */
export function openReservationSessionCycle({pktBuf, rootSession}) {
    return openReservationSession(rootSession, pktBuf);
}
