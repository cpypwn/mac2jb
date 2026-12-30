// The payload's two log channels.
//
// Upstream emitted bare strings. The autoloader's pipeline carries a level with
// every line and classifies an unmarked line as developer detail -- so a bare
// string here would reach the socket and never the screen. The mapping is
// therefore explicit and lives at the producer:
//
//   log()         info   -- a line the person watching should read
//   emitInfo()    info   -- same, without the String() at every call site
//   logMilestone() info  -- a line the run must paint before the next blocking
//                           phase; see below for why it is implemented as log()
//   emitOk()      ok     -- a result the user was waiting for
//   emitError()   err    -- a line that ends the run
//   verboseLog()  debug  -- timing tables and per-wave diagnostics
//
// There is no table anywhere else: a producer that calls one of these has
// already decided the line's level.
import {logLine} from "../../../../packages/userland/lib/log-levels.mjs";

let verboseLogging = false;

export function setVerboseLogging(enabled) {
    const previous = verboseLogging;
    verboseLogging = enabled === true;
    return previous;
}

export function isVerboseLogging() {
    return verboseLogging;
}

export function log(message) {
    return globalThis.log(logLine("info", String(message)));
}

/// Info without the String() dance at every call site. Used by the overlay's
/// detail lines, which are numerous and none of them a step in progress.
export function emitInfo(message) {
    if (!message) {
        return Promise.resolve();
    }

    return globalThis.log(logLine("info", String(message)));
}

/// Upstream's `logMilestone`: a line that must be on screen before the next
/// blocking phase.
///
/// Upstream had to add its own frame pacing here because its `log()` returned
/// a display-frame promise on every line. Our pipeline owns the pacing instead:
/// `packages/userland/lib/log.mjs` forces a real frame for the lines marked
/// stage/ok/err and yields every eighth line otherwise. The milestone logic
/// therefore lands as a plain info line, and upstream's 250 ms pacing block is
/// deliberately not copied into the payload.
export async function logMilestone(message) {
    if (!message) {
        return;
    }

    const pending = globalThis.log(logLine("info", String(message)));

    // One real frame before the next blocking phase. Our pipeline exposes it
    // as requestFrame (packages/userland/lib/log.mjs); a payload without that
    // pipeline has no hook and the milestone is its ordinary write.
    let frameRequest = null;

    try {
        if (typeof globalThis.log?.requestFrame === "function") {
            frameRequest = globalThis.log.requestFrame();
        }
    } catch {}

    const wait = frameRequest || pending;

    if (wait && typeof wait.then === "function") {
        await Promise.resolve(wait).catch(() => {});
    }
}

export async function verboseLog(message) {
    if (!verboseLogging || !message) {
        return;
    }

    // Left untagged on purpose: the shared pipeline classifies an unmarked
    // line as debug, which is exactly what a verbose line is. Tagging here
    // would also rewrite the text the host-side tests match on.
    await globalThis.log(String(message));
}

/// Developer detail that must be emitted even when the verbose switch is off.
///
/// The deferred wave dump is flushed after the run has restored the switch, so
/// routing it through verboseLog() would silently drop it. It is debug-level
/// either way: the panel never shows it, the development channel always gets it.
export function debugLog(message) {
    if (!message) {
        return Promise.resolve();
    }

    // Untagged for the same reason as verboseLog().
    return globalThis.log(String(message));
}

/// A result the user was waiting for. Green on the panel and in the socket log.
export async function emitOk(message) {
    if (!message) {
        return;
    }

    await globalThis.log(logLine("ok", String(message)));
}

/// A line that ends the run. The call site knows it is fatal; declaring err
/// here means the socket log says so too, instead of calling every stop a
/// "stage".
export async function emitError(message) {
    if (!message) {
        return;
    }

    await globalThis.log(logLine("err", String(message)));
}
