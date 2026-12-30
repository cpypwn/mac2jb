// Wait for the parked FS server session to return to idle receive on one of
// the verified native waiters. Gate park/step/restore check strict session
// state; a transient observation must be polled briefly instead of failing.

import {waitMs} from "./runtime.mjs";

export const GATE_SETTLE_TIMEOUT_MS = 2000;
export const GATE_SETTLE_POLL_MS = 1;

export function isSettledSession(session, waiters) {
    return session?.state === 1 && waiters.includes(session.parent);
}

export async function waitForSettledSession(inspect, waiters,
                                            timeoutMs = GATE_SETTLE_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    let session = await inspect();

    while (!isSettledSession(session, waiters) && Date.now() < deadline) {
        await waitMs(GATE_SETTLE_POLL_MS);
        session = await inspect();
    }

    return session;
}
