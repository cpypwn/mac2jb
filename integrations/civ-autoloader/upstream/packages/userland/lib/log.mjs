// The one log pipeline.
//
// Three separate pieces of this payload used to redefine window.log in turn:
// the loader's own lazyLog, the UDP serial relay, and the persist bootstrap.
// Each wrapper read the previous one, called it, and could swallow, duplicate
// or reorder a line. A mistake in any of them was invisible because the next
// one hid it -- that is how a UI that had stopped repainting looked exactly
// like an install that had stopped working.
//
// There is now one wrapper, installed once, with named sinks:
//
//     emitter  ->  log()  ->  +-- sink: serial relay   (synchronous)
//                              +-- sink: the panel      (mounts itself late)
//                              +-- sink: native         (upstream's <pre>)
//
// A sink is called synchronously and in order. A sink that throws is disabled
// and reported, never allowed to break the caller: everything in this payload
// awaits log(), so an escaping exception would stop the install with no
// message anywhere.
//
// Yielding matters as much as the routing. Upstream returns one animation
// frame per line, and everything awaits log(), so that is the only thing
// handing control back to the browser between pieces of work. Promise.resolve()
// only enters the microtask queue, no frame ever runs, and the install stalls.

import {normalizeLine, parseLogLine} from "./log-levels.mjs";

let installed = false;
let nativeLog = null;
const sinks = [];
const observers = [];

// A bounded history of recent records, kept for late sinks.
//
// Two transports attach at different times: the serial relay once the UDP
// socket exists, the panel once the exploit has finished (it cannot create DOM
// objects before that). Both need the lines written before they attached --
// without a replay the transcript starts mid-install and the serial log starts
// mid-exploit, which is exactly how a failure before the socket looked like
// complete silence.
//
// This is a history, not a queue: replaying does not consume it, so a second
// late sink still sees the same early lines.
const history = [];
const HISTORY_MAX = 200;

/// Adds a sink, replaying the recent history into it first. Returns a remover.
///
/// `fromStart` replays everything still buffered; omit it to attach without a
/// replay. Sinks are called in the order added.
export function addSink(name, fn, fromStart) {
    const sink = {name, fn, broken: false};
    if (fromStart) {
        for (const record of history.slice()) {
            try {
                fn(record);
            } catch (error) {
                sink.broken = true;
                reportBroken(sink, error);
                break;
            }
        }
    }
    sinks.push(sink);
    return function remove() {
        const at = sinks.indexOf(sink);
        if (at >= 0) sinks.splice(at, 1);
    };
}

/// Kept for the callers that used the older name: attaches with a replay.
export function drainRecall(fn) {
    return addSink("replay", fn, true);
}

/// Adds a read-only observer and returns a remover.
///
/// An observer exists for decisions the pipeline itself cannot make -- the
/// loader mounts its panel when the exploit announces completion -- and is
/// deliberately not a sink: it cannot draw, cannot return a promise, and a
/// throw is swallowed. Observers cannot slow the log path down or break it.
export function addLogObserver(fn) {
    observers.push(fn);
    return function remove() {
        const at = observers.indexOf(fn);
        if (at >= 0) observers.splice(at, 1);
    };
}

function reportBroken(sink, error) {
    if (sink.broken) return;
    sink.broken = true;
    const detail = (error && error.message) || String(error);
    // Reported without going through log(): log() is what just failed, so
    // calling it here would recurse. The native logger is the last resort and
    // is the one thing guaranteed not to be the sink that broke.
    //
    // Progress-debug only: a stack trace belongs on the serial console, not on
    // a screen watched by a person during an install. Routing it to the panel
    // is how a panel bug turned into a wall of red text.
    try {
        if (nativeLog) nativeLog("\u000e:LOG SINK '" + sink.name + "' FAILED: " + detail);
    } catch (ignored) {}
}

/// One macrotask. Cheap, and still lets the browser paint between tasks.
///
/// This used to be requestAnimationFrame, for a good reason: the payload awaits
/// log() constantly, and that was the only thing handing control back to the
/// browser. But a frame on this console is 30 ms or more, and paying that per
/// line put the whole install on a vsync leash -- forty lines of a 64 KiB write
/// burst took over a second, which is exactly the "our log is laggy" complaint.
///
/// A zero-delay timer is a macrotask too: the browser runs its rendering steps
/// between tasks, so paint still happens, but the cost is milliseconds rather
/// than a whole frame.
// How many lines pass before the thread is handed back to the browser.
//
// A timer per line is correct but slow: setTimeout(0) is clamped to about 4 ms,
// so a burst of forty lines cost ~160 ms of pure waiting, and that waiting was
// the "our log is laggy" complaint. The work that actually needs to happen
// between lines is a paint, and paints are needed at human speed, not at log
// speed -- so yield every eighth line, and always from the functions that are
// about to block.
const YIELD_EVERY = 8;
let sinceYield = 0;

function nextFrame(force) {
    if (force) {
        // A milestone has to be on screen before the next blocking section.
        // The exploit's phases are synchronous ROP chains, so only a real
        // frame lets the compositor run; a microtask does not.
        sinceYield = 0;
        return new Promise(function (resolve) {
            const raf = globalThis.requestAnimationFrame;
            if (raf) raf(function () { setTimeout(resolve, 0); });
            else setTimeout(resolve, 0);
        });
    }
    if (++sinceYield < YIELD_EVERY) {
        // A microtask still lets promise continuations interleave; it just does
        // not wait for a timer.
        return Promise.resolve();
    }
    sinceYield = 0;
    return new Promise(function (resolve) {
        setTimeout(resolve, 0);
    });
}

function emit(message) {
    // Parse before normalizing: the level tag is part of the message, and a
    // sink that renders style needs it. Normalization then cleans the text so
    // a double-tagged line shows its content rather than a box glyph.
    const parsed = parseLogLine(message);
    const text = normalizeLine(message);
    if (!text && !parsed) return nextFrame();

    // What sinks receive. `level` and `percent` are the panel's business;
    // `text` is what any renderer prints; `raw` is kept for a sink that needs
    // the original encoding.
    //
    // An unmarked line is developer detail, not info: the payload emits the
    // per-wave timing tables that way, by the thousand, and they must reach the
    // socket without filling the screen. Classifying them as debug is what
    // makes the panel's rule ("hide debug") and the socket's rule ("send
    // everything") agree, without a second filter anywhere.
    const record = {
        level: parsed && parsed.kind === "line" ? parsed.level : "debug",
        kind: parsed ? parsed.kind : "line",
        text: text,
        percent: parsed && parsed.kind === "progress" ? parsed.percent : null,
        label: parsed && parsed.kind === "progress" ? parsed.label : null,
        raw: message
    };

    for (const observer of observers.slice()) {
        try {
            observer(message);
        } catch (ignored) {}
    }

    history.push(record);
    if (history.length > HISTORY_MAX) history.shift();

    for (const sink of sinks.slice()) {
        if (sink.broken) continue;
        try {
            sink.fn(record);
        } catch (error) {
            reportBroken(sink, error);
        }
    }
    // Stage, ok and err are the lines a person is waiting for. Info lines are
    // progress detail and keep the cheap batching.
    return nextFrame(record.level === "stage" || record.level === "ok" ||
        record.level === "err");
}

/// One real frame, for a caller that must have its line painted before the
/// next blocking section (the payload's logMilestone).
///
/// This is the same forced yield `emit` uses for stage/ok/err lines; it is
/// exposed on the logger so a producer does not need its own pacing loop.
emit.requestFrame = function () {
    return nextFrame(true);
};

/// Replaces whatever logger is present. Safe to call twice.
export function installLog(native) {
    if (installed) return globalThis.log;
    installed = true;
    nativeLog = globalThis.log || null;
    globalThis.log = emit;
    // --no-ui has no panel sink; keep upstream's <pre> logger alive so the
    // payload still has a surface. Normal builds leave this off: the panel is
    // the only surface and a second DOM writer would cost frames.
    if (native === true && nativeLog) {
        addSink("native", record => nativeLog.call(globalThis, record.raw));
    }
    return emit;
}

export function isInstalled() {
    return installed;
}

