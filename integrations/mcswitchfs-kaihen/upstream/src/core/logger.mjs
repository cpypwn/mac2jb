let verboseLogging = false;

export function setVerboseLogging(enabled) {
    const previous = verboseLogging;
    verboseLogging = enabled === true;
    return previous;
}

export function isVerboseLogging() {
    return verboseLogging;
}

/**
 * Write one log line and wait for it to reach the screen.
 *
 * The loader's promise settles when the line is displayed (BedROP paints one line per display
 * frame, serialized through its queue). Returning it on every line keeps the producer locked in
 * step with the display: the screen always shows the latest line and no backlog accumulates to
 * scroll stale content after the run. A display failure never surfaces as a run failure.
 *
 * @param {string} message Line to write.
 * @returns {Promise<void>} Resolves when the line is displayed, or at once when the loader gave
 *     no promise to wait on.
 */
export function log(message) {
    const pending = globalThis.log(message);

    if (!pending || typeof pending.then !== "function") {
        return Promise.resolve();
    }

    return Promise.resolve(pending).catch(() => {});
}

/**
 * Write a line that must be on screen before the next phase starts.
 *
 * Like every log line this waits for the display; on top of that it waits one real frame when
 * the overlay exposes `log.requestFrame` (bounded by the frame-loop probe). Use it for the steps
 * a run crosses once: attempt header, pin and candidate readiness, the alias verdict, the stopping
 * reason, the safety status. A run without the overlay has no hook and relies on the write's own
 * promise.
 */
export async function logMilestone(message) {
    const pending = globalThis.log(message);

    /* The frame below may replace the write promise, so its rejection is swallowed here too. */
    if (pending && typeof pending.catch === "function") {
        pending.catch(() => {});
    }

    let frameRequest = null;

    try {
        if (typeof globalThis.log?.requestFrame === "function") {
            frameRequest = globalThis.log.requestFrame();
        }
    } catch {}

    const wait = frameRequest || pending;

    if (!wait || typeof wait.then !== "function") {
        return;
    }

    await Promise.resolve(wait).catch(() => {});
}

export async function verboseLog(message) {
    if (!verboseLogging || !message) {
        return;
    }

    await log(message);
}
