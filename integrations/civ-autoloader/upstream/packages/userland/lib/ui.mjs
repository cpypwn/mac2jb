// The log surface.
//
// Layout notes, because two earlier versions of this file got them wrong:
//
//   * Rows are pre-allocated at mount and then only their text changes. The
//     per-line createElement version cost a layout on every line; the single
//     text-node version could not colour anything. A fixed pool does neither.
//
//   * Row height is explicit, so the number of rows is arithmetic rather than
//     a measurement. An earlier version measured getBoundingClientRect, got
//     nothing usable, silently fell back to a guess that was too large, and the
//     text then overflowed the box. Fixed height removes the question.
//
//   * Nothing here reads layout. Only textContent and className are written,
//     so a line costs the same whether the panel holds 3 rows or 34.
//
// Colour comes from the level in the protocol (see log-levels.mjs), which is
// also where the copy lives. This module decides how things look, never what
// they say.

import {parseLogLine, describe, isFatal, normalizeLine} from "./log-levels.mjs";
import {addSink} from "./log.mjs";

const UI_KEY = "__CIV_AUTOLOADER_UI__";

// The version the build injected. Guarded: the test harness flattens this
// module without the define, and a bare reference would throw there.
const VERSION = typeof __CIV_VERSION__ === "string" ? __CIV_VERSION__ : "";

// The console ships two faces of one family: -r_std regular, -db_std bold.
// Only 400 and 700 exist; an intermediate weight makes WebKit reach for a face
// with no glyphs and the line renders as empty boxes.
const UI_FONT = '"nintendo_udsg-r_std", "nintendo_udsg-db_std", sans-serif';
const REGULAR = "400";
const BOLD = "700";

const COLORS = {
    bg: "#09090b",
    card: "rgba(24,24,27,.85)",
    panel: "rgba(0,0,0,.72)",
    line: "rgba(255,255,255,.1)",
    txt: "#f4f4f5",
    muted: "#a1a1aa",
    dim: "#52525b",
    info: "#d4d4d8",
    debug: "#52525b",
    stage: "#fbbf24",
    ok: "#34d399",
    err: "#fb7185"
};

// Panel geometry. Every figure here is a constant so the row count is exact.
const PANEL_W = 1700;
const PANEL_H = 980;
const HEADER_H = 52;
const PROGRESS_H = 92;
const GAP = 16;
const BORDER = 1;
const PAD_Y = 12;
const PAD_X = 20;
const TRANSCRIPT_H = PANEL_H - HEADER_H - GAP - PROGRESS_H - GAP;
const TRANSCRIPT_W = PANEL_W;
const ROW_H = 22;
// Columns of text in the transcript.
//
// Derived from the geometry rather than guessed. The earlier figure (148) was
// nearly a quarter narrower than the panel, so lines wrapped long before the
// right edge -- visible in a screenshot as text stopping well short of the
// border while the rest of the row stayed empty.
//
// 15px in the console's own face averages about 8.5px per character for the
// ASCII these logs are made of, and the number is floored: a line that fits is
// better than a line that clips.
const STAMP_W = 100; // fits HH:MM:SS.mmm at 15px
const TEXT_WIDTH = PANEL_W - PAD_X * 2 - BORDER * 2 - STAMP_W;
const COLS = Math.max(60, Math.floor(TEXT_WIDTH / 8.5));

// How many rows fit. Exact by construction: the box, the padding and the row
// height are all fixed, so there is no slack to guess at and the text cannot
// grow past the border.
const MAX_ROWS = Math.max(8, Math.floor(
    (TRANSCRIPT_H - PAD_Y * 2 - BORDER * 2) / ROW_H));

// What the panel shows.
//
// The level decides everything, and the producer decides the level:
//
//   debug   never on screen; it goes to the development channel only
//           (the socket the stage-two payload arrived on, or the serial
//           relay in stage one)
//   info    on screen, plain
//   stage   on screen, highlighted -- a step in progress
//   ok      on screen, green -- a result
//   err     on screen, red -- a failure
//
// The copy table replaces the *text* of a line when it has a nicer wording for
// it (an internal "STEP openFS done" reads as "Reading the save template..."),
// and it can move the progress bar. It does not decide whether a line appears:
// that would make it a second filter, and a new line would silently never show
// until someone remembered to add an entry. A producer that emits a level has
// already decided the line matters.
//
// Unmarked lines -- no level at all -- are developer detail and never reach the
// panel. The FS payload emits per-wave timing tables that way, by the thousand.
function shouldShow(level) {
    // Debug is the development channel. The R1 debug run opts into showing it
    // on the panel as well; normal runs keep the screen to info and above.
    return level !== "debug" || globalThis.__AUTOLOADER_DEBUG__ === true;
}

const STAGE_ONE_DONE = "Restart Civ7 then Load Game";

// The console's clock is UTC. udp_loader.js asks the game's time service for
// the offset, which has to happen there because it needs a ROP call. The sign
// of that reply is not documented, so it is validated here: a real zone is a
// whole number of quarter hours within +/-14h. Anything else is ignored and the
// clock stays on UTC, which is at least internally consistent.
let clockOffsetMinutes = null;

function resolveClockOffset() {
    // The stage-one panel can mount before probe_game_time() has run, and the
    // stage-two panel mounts before the exploit primitives exist. Re-read the
    // global until a valid offset is published, then keep it.
    const raw = Number(globalThis.__AUTOLOADER_TZ_OFFSET);
    if (Number.isFinite(raw) && raw !== 0) {
        const quarters = raw / 15;
        if (Math.abs(raw) <= 14 * 60 &&
            Math.abs(quarters - Math.round(quarters)) < 0.01) {
            clockOffsetMinutes = Math.round(raw);
            return clockOffsetMinutes;
        }
    }
    if (clockOffsetMinutes === null) clockOffsetMinutes = 0;
    return clockOffsetMinutes;
}

function stamp() {
    const now = new Date(Date.now() + resolveClockOffset() * 60000);
    const pad = value => (value < 10 ? "0" : "") + value;
    return pad(now.getUTCHours()) + ":" + pad(now.getUTCMinutes()) +
           ":" + pad(now.getUTCSeconds()) + "." +
           String(now.getUTCMilliseconds()).padStart(3, "0");
}

function el(document, tag, style, text) {
    const node = document.createElement(tag);
    if (style) Object.assign(node.style, style);
    if (text != null) node.textContent = text;
    return node;
}

export function installAutoloaderUI() {
    const document = globalThis.document;
    if (!document || !document.body) return null;
    const existing = globalThis[UI_KEY];
    if (existing) return existing;

    // Take the surface over completely.
    //
    // The FS payload installs its own console (`globalThis.civConsole`, plus
    // [aria-label] panels) when it runs without a panel of ours in the same
    // session. Leaving it there put two UIs on screen: its per-wave timing
    // tables in the background and our transcript on top. The autoloader is the
    // only surface this product shows, so everything else goes.
    try {
        const foreign = globalThis.civConsole;
        if (foreign) {
            if (typeof foreign.clear === "function") foreign.clear();
            if (foreign.element && foreign.element.remove) foreign.element.remove();
            if (foreign.root && foreign.root.remove) foreign.root.remove();
            globalThis.civConsole = null;
        }
    } catch (ignored) {}

    // Whatever the previous stage left behind.
    for (const selector of ['[aria-label="CivSwitchFS logs"]',
                             '[aria-label="CivSwitchFS status"]',
                             '[aria-label="Civ-Autoloader"]',
                             '.civ-console', '.civConsole', '#civ-console'])
        document.querySelectorAll(selector).forEach(node => node.remove());
    const nativePre = document.querySelector("pre");
    if (nativePre) nativePre.style.display = "none";

    // The panel is a fixed 1700x980 design. Scale it to fit the viewport
    // instead of assuming a 1920x1080 dock: handheld is 1280x720, and a
    // dock/handheld switch can change innerWidth/innerHeight while the panel
    // is mounted.
    const OUTER_PAD = 24;

    const root = el(document, "div", {
        position: "fixed", top: "0", left: "0", right: "0", bottom: "0",
        zIndex: "2147483647", background: COLORS.bg, color: COLORS.txt,
        boxSizing: "border-box", overflow: "hidden",
        font: "15px/1.5 " + UI_FONT
    });
    root.setAttribute("aria-label", "Civ-Autoloader");

    // The fixed-size design lives inside this wrapper; layout() scales it.
    const panel = el(document, "div", {
        position: "absolute", top: "0", left: "0",
        width: PANEL_W + "px", height: PANEL_H + "px",
        transformOrigin: "top left"
    });

    // Title bar, with the phase on the right.
    const bar = el(document, "div", {
        position: "absolute", top: "0", left: "0",
        width: PANEL_W + "px", height: HEADER_H + "px", boxSizing: "border-box",
        background: COLORS.card, border: BORDER + "px solid " + COLORS.line,
        borderRadius: "14px", font: "19px/1.2 " + UI_FONT
    });
    bar.append(
        el(document, "span", {
            position: "absolute", top: "0", left: "20px", height: HEADER_H + "px",
            lineHeight: HEADER_H + "px", fontWeight: BOLD, letterSpacing: ".2px"
        }, "Civ-Autoloader"),
        el(document, "span", {
            position: "absolute", top: "0", left: "190px", height: HEADER_H + "px",
            lineHeight: HEADER_H + "px", color: COLORS.dim
        }, VERSION ? "v" + VERSION : ""));
    const phase = el(document, "span", {
        position: "absolute", top: "0", right: "20px", height: HEADER_H + "px",
        lineHeight: HEADER_H + "px", maxWidth: (PANEL_W - 320) + "px",
        overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis",
        textAlign: "right", color: COLORS.muted
    }, "starting");
    bar.appendChild(phase);

    // Transcript: a fixed pool of single-line rows, pre-coloured by class.
    const transcript = el(document, "div", {
        position: "absolute", top: (HEADER_H + GAP) + "px",
        left: "0", width: TRANSCRIPT_W + "px",
        height: TRANSCRIPT_H + "px", boxSizing: "border-box",
        padding: PAD_Y + "px " + PAD_X + "px",
        overflow: "hidden", background: COLORS.panel,
        border: BORDER + "px solid " + COLORS.line, borderRadius: "14px",
        font: "15px/" + ROW_H + "px " + UI_FONT
    });

    const rows = [];
    for (let i = 0; i < MAX_ROWS; i++) {
        // Every cell is absolutely positioned.
        //
        // Two earlier versions failed here, both because of inline layout on
        // this console's WebKit:
        //
        //   * display:flex laid the row out an order of magnitude slower, and
        //     relayouting 34 flex rows per log line made the panel lag;
        //   * display:inline-block for the timestamp put the text on a baseline
        //     that a height:22px box with overflow:hidden then clipped -- the
        //     screen showed timestamps and no text at all.
        //
        // Absolute positioning has no baseline and no line box, and it is what
        // the rest of this panel already uses successfully, so nothing about
        // the layout depends on inline formatting.
        const row = el(document, "div", {
            position: "relative", height: ROW_H + "px"
        });
        const when = el(document, "span", {
            position: "absolute", top: "0", left: "0",
            width: STAMP_W + "px", height: ROW_H + "px", lineHeight: ROW_H + "px",
            overflow: "hidden", color: COLORS.dim
        }, "");
        const what = el(document, "span", {
            position: "absolute", top: "0", left: STAMP_W + "px", right: "0",
            height: ROW_H + "px", lineHeight: ROW_H + "px",
            overflow: "hidden", whiteSpace: "pre", color: COLORS.info
        }, "");
        row.append(when, what);
        transcript.appendChild(row);
        rows.push({when, what, level: ""});
    }

    // Progress card.
    const prog = el(document, "div", {
        position: "absolute", top: (PANEL_H - PROGRESS_H) + "px",
        left: "0", width: PANEL_W + "px", height: PROGRESS_H + "px",
        boxSizing: "border-box", background: COLORS.card,
        border: BORDER + "px solid " + COLORS.line, borderRadius: "14px",
        padding: "14px 22px"
    });
    const label = el(document, "span", {
        position: "absolute", top: "14px", left: "22px", fontWeight: BOLD,
        font: "19px/1.2 " + UI_FONT
    }, "Starting...");
    const pct = el(document, "span", {
        position: "absolute", top: "14px", right: "22px", color: COLORS.muted,
        font: "17px/1 " + UI_FONT
    }, "0%");
    const track = el(document, "div", {
        position: "absolute", top: "46px", left: "22px", right: "22px",
        height: "14px", borderRadius: "7px", background: "#27272a",
        overflow: "hidden"
    });
    const fill = el(document, "div", {
        position: "absolute", top: "0", left: "0", height: "14px",
        width: "0%", borderRadius: "7px",
        background: "linear-gradient(90deg, #e11d48, #fbbf24)"
    });
    track.appendChild(fill);
    prog.append(label, pct, track);

    panel.append(bar, transcript, prog);
    root.appendChild(panel);
    document.body.appendChild(root);

    function layout() {
        const viewW = Number(globalThis.innerWidth) || 1920;
        const viewH = Number(globalThis.innerHeight) || 1080;
        // Handheld has no outer margin: the panel is the whole screen.
        const handheld = viewW <= 1280 || viewH <= 720;
        const pad = handheld ? 0 : OUTER_PAD;
        const scale = Math.min(1,
            Math.max(0.1, (viewW - pad * 2) / PANEL_W),
            Math.max(0.1, (viewH - pad * 2) / PANEL_H));
        panel.style.transform = "scale(" + scale + ")";
        panel.style.left = Math.max(0,
            Math.round((viewW - PANEL_W * scale) / 2)) + "px";
        panel.style.top = Math.max(0,
            Math.round((viewH - PANEL_H * scale) / 2)) + "px";
    }
    layout();
    if (typeof globalThis.addEventListener === "function") {
        globalThis.addEventListener("resize", layout);
        globalThis.addEventListener("orientationchange", layout);
    }
    if (globalThis.visualViewport &&
        typeof globalThis.visualViewport.addEventListener === "function") {
        globalThis.visualViewport.addEventListener("resize", layout);
    }

    const state = {
        root, transcript, phase, label, pct, fill, rows,
        percent: 0, finished: false, lines: [], painted: 0,
        // Diagnostics, reported out of band by the serial relay. `rows` counts
        // lines received and `painted` the characters last written to the DOM,
        // so a repaint stall can be told apart from a caller stall even when
        // the screenshot cannot show the difference.
        received: 0, level: "info", lastShown: ""
    };

    // Redraw is batched by frame.
    //
    // The transcript is a fixed pool, so drawing one entry costs a walk over
    // every row. Doing that synchronously per log line is what made the panel
    // lag: the install writes a burst of lines (each 64 KiB chunk, each fs
    // call), and 34 rows were rewritten for every one of them. Mark the panel
    // dirty and paint once per frame instead -- the buffer is the state, the
    // DOM is just its view.
    let dirty = false;

    function redraw() {
        dirty = false;

        // The deferred header and bar writes.
        if (pendingPhase !== null) {
            if (state.phase.textContent !== pendingPhase)
                state.phase.textContent = pendingPhase;
            pendingPhase = null;
        }
        if (pendingLabel !== null) {
            if (state.label.textContent !== pendingLabel)
                state.label.textContent = pendingLabel;
            pendingLabel = null;
        }
        if (pendingProgress !== null) {
            state.percent = pendingProgress;
            state.fill.style.width = state.percent + "%";
            state.pct.textContent = Math.round(state.percent) + "%";
            pendingProgress = null;
        }

        let painted = 0;
        for (let i = 0; i < rows.length; i++) {
            const entry = state.lines[i];
            const row = rows[i];
            if (!entry) {
                if (row.what.textContent) {
                    row.what.textContent = "";
                    row.when.textContent = "";
                    row.level = "";
                }
                continue;
            }
            if (row.when.textContent !== entry.when)
                row.when.textContent = entry.when;
            if (row.what.textContent !== entry.text)
                row.what.textContent = entry.text;
            if (row.level !== entry.level) {
                row.what.style.color = COLORS[entry.level] || COLORS.info;
                row.what.style.fontWeight =
                    entry.level === "info" || entry.level === "debug" ? REGULAR : BOLD;
                row.level = entry.level;
            }
            painted += entry.when.length + entry.text.length;
        }
        state.painted = painted;
    }

    function invalidate() {
        dirty = true;
        // One repaint per frame. requestAnimationFrame coalesces a burst into a
        // single paint, which is exactly what a burst wants.
        const raf = globalThis.requestAnimationFrame;
        if (raf) raf(function () { if (dirty) redraw(); });
        else setTimeout(function () { if (dirty) redraw(); }, 16);
    }

    // Immediate paint, for the end of a stage: the caller is about to block the
    // thread and the last lines must be on screen before that happens.
    state.flush = function () {
        redraw();
    };

    // The 8.5px estimate in COLS is deliberately conservative, and on the
    // console's actual face it leaves a visible empty strip on the right of
    // long lines. Measure the exact font once at mount, with a safe fallback
    // for the test harness and any WebKit build without a canvas context.
    // This is a one-time measurement, not a layout read on the log path.
    function measureColumns() {
        try {
            const canvas = document.createElement("canvas");
            const context = canvas.getContext && canvas.getContext("2d");
            if (!context) return COLS;
            context.font = "15px " + UI_FONT;
            const sample =
                "The quick brown fox jumps over the lazy dog 0123456789";
            const average = context.measureText(sample).width / sample.length;
            if (Number.isFinite(average) && average >= 5 && average <= 12) {
                return Math.max(60, Math.floor((TEXT_WIDTH - 8) / average));
            }
        } catch (ignored) {}
        return COLS;
    }
    const columns = measureColumns();

    // Matches upstream: a long line wraps onto following rows rather than
    // scrolling sideways, and old rows fall off the top.
    function push(text, level) {
        const when = stamp();
        let rest = text;
        while (rest.length > columns) {
            state.lines.push({when, text: rest.slice(0, columns), level});
            rest = rest.slice(columns);
        }
        state.lines.push({when, text: rest, level});
        while (state.lines.length > MAX_ROWS) state.lines.shift();
        invalidate();
    }

    // The header and the bar are batched with the transcript. Writing them
    // synchronously per line put three more DOM writes on the log path, and the
    // log path runs during the exploit's timing-sensitive sections.
    let pendingPhase = null;
    let pendingProgress = null;
    let pendingLabel = null;

    state.setPhase = function (text) {
        // A finished run has a phase ("finished" / "failed"). A line that
        // arrives afterwards -- the FS stage closes after the autoloader
        // handoff returns -- must not overwrite the result.
        if (state.finished) return;
        if (text) { pendingPhase = text; invalidate(); }
    };

    state.progress = function (percent, text) {
        if (state.finished) return;
        if (typeof percent === "number" && Number.isFinite(percent)) {
            // One stage, one bar: never move backwards. The copy table can
            // report a lower figure for a later line (a retry, a re-check) and
            // a bar that jumps back reads as a failure.
            //
            // Compare against the pending value, not state.percent: a burst of
            // updates can arrive before the next frame, and state.percent is
            // only written when the frame paints. 60 then 50 in one burst used
            // to leave 50 pending because state.percent was still 0.
            const floor = pendingProgress === null ? state.percent : pendingProgress;
            pendingProgress = Math.max(floor, Math.max(0, Math.min(100, percent)));
        }
        if (text) pendingLabel = text;
        invalidate();
    };

    /// Reset a panel reused by the manual TCP listener for another payload.
    state.reset = function () {
        state.finished = false;
        state.percent = 0;
        state.received = 0;
        state.painted = 0;
        state.lastShown = "";
        state.lines = [];
        pendingPhase = null;
        pendingProgress = null;
        pendingLabel = null;
        state.phase.textContent = "starting";
        state.phase.style.color = COLORS.muted;
        state.label.textContent = "Starting...";
        state.pct.textContent = "0%";
        state.pct.style.color = COLORS.muted;
        state.fill.style.width = "0%";
        state.fill.style.background =
            "linear-gradient(90deg, #e11d48, #fbbf24)";
        for (const row of rows) {
            row.when.textContent = "";
            row.what.textContent = "";
            row.level = "";
        }
        redraw();
    };

    state.finish = function (ok, text) {
        if (state.finished) return;
        state.finished = true;
        // A finished run is the final state. Anything still queued is applied
        // first -- the closing line's own label is usually in there -- and then
        // the bar is finalised. The caller may block immediately after this.
        if (pendingPhase !== null) { state.phase.textContent = pendingPhase; pendingPhase = null; }
        if (pendingLabel !== null) { state.label.textContent = pendingLabel; pendingLabel = null; }
        if (pendingProgress !== null) { state.percent = pendingProgress; pendingProgress = null; }
        if (ok) state.percent = 100;
        state.fill.style.width = state.percent + "%";
        state.pct.textContent = Math.round(state.percent) + "%";
        state.fill.style.background = ok
            ? "linear-gradient(90deg, #10b981, #2dd4bf)"
            : "linear-gradient(90deg, #e11d48, #fb7185)";
        // The label keeps whatever the last copy line put there: the closing
        // line is "Restart Civ7 then Load Game", and replacing it with a generic
        // "installed" sentence hides the instruction the user needs.
        if (!ok) state.label.textContent = "Failed";
        state.pct.style.color = ok ? COLORS.ok : COLORS.err;
        // The header is the phase, and a finished install is a phase. Leaving
        // it on the last milestone read as though the run were still going.
        state.phase.textContent = ok ? "finished" : "failed";
        state.phase.style.color = ok ? COLORS.ok : COLORS.err;
        // The caller may block right after this (the loader drops into a
        // synchronous recv loop), so the final state has to be on screen now,
        // not on the next frame.
        state.flush();
    };

    /// One line, as either a record from the pipeline or a raw tagged message.
    ///
    /// Two callers exist: the pipeline hands over a parsed record, while the
    /// stage-two payload (vendored code) calls handle(message) with the raw
    /// string through its log policy. Accepting both keeps one handler instead
    /// of a second copy that then drifts.
    state.handle = function (message) {
        if (!message) return false;
        let record;
        if (typeof message === "string") {
            const parsed = parseLogLine(message);
            // An untagged line is developer detail, and there is a lot of it:
            // the FS payload emits per-wave diagnostics ("264B spans(us=...",
            // "Wave 03 [...] REJECTED") that have no level marker precisely
            // because they are meant for a debug build. Treating them as info
            // is what put a screenful of timing tables in front of a user who
            // only needed to see "Mapping memory...".
            //
            // The stage-two payload's own policy (stageOnlyLog) drops these for
            // the same reason; this matches it.
            if (!parsed) return false;
            record = parsed;
        } else {
            record = message;
        }
        if (record.kind === "progress") {
            state.progress(record.percent, record.label);
            return true;
        }
        // Debug normally never reaches the screen. The serial and TCP sinks
        // carry it; the R1 debug run opts into showing it here too.
        if (!shouldShow(record.level)) return true;
        // Do not run the copy table over debug detail: a diagnostic line that
        // happens to contain "Cleanup failed" must not end the panel.
        const described = record.level === "debug" ? null
            : describe(record.text);

        state.received++;
        const level = described ? described.level : record.level;
        const shown = described ? described.text : record.text;
        // Two different messages can map to the same sentence ("Waiting for the
        // save file system..." and "Installing..." both mean the save is being
        // written). Printing it twice looks like a retry.
        const repeated = state.lastShown === shown && level !== "err";
        if (!repeated) {
            push(shown, level);
            state.lastShown = shown;
        }

        if (described && described.percent !== null)
            state.progress(described.percent, shown);
        if (level === "stage") state.setPhase(shown);
        // Red does not mean stopped: a rejected chunk or a failed attempt is
        // followed by a retry. Only the explicit stop lines end the bar.
        if (level === "err" && isFatal(record.text)) state.finish(false);
        // The closing pair: "Install finished" is the end of the work and stays
        // amber, "Restart Civ7 then Load Game" is the outcome and turns the bar
        // green. Only the second one finishes the panel -- finishing on the
        // first made both lines green and left nothing to read as the result.
        else if (record.text === STAGE_ONE_DONE) state.finish(true);
        else if (described && described.percent === 100) state.finish(true);
        // A milestone is written now rather than on the next animation frame:
        // the pipeline follows it with a real frame, and the work that comes
        // next is a synchronous ROP chain that will not yield again.
        if (level !== "info" && level !== "debug") state.flush();
        return true;
    };

    state.setPhase("starting");
    globalThis[UI_KEY] = state;
    globalThis.__CIV_UI_STATS__ = state;
    // Attach to the pipeline here, not only in mountAutoloaderUI: the stage-two
    // payload (vendored) calls installAutoloaderUI directly and then feeds the
    // panel through its own log policy. Attaching twice is prevented by the
    // detach guard below.
    //
    // The replay matters: the panel mounts several seconds after the payload
    // starts (the heap cannot be disturbed before the exploit finishes), so
    // every line written before that point -- the greeting banner, "Running
    // userland exploit..." -- is sitting in the pipeline's buffer. Without the
    // replay the transcript would begin mid-install with no explanation of what
    // ran or why.
    if (typeof addSink === "function" && !state.detach) {
        const attach = function (record) { state.handle(record); };
        // Replay: the panel mounts seconds after the payload starts, so the
        // banner and "Running userland exploit..." were already logged. Without
        // the replay the transcript begins mid-install.
        state.detach = addSink("ui", attach, true);
    }
    return state;
}

/// Mounts the panel and attaches it to the log pipeline. Called once the
/// exploit is finished: the panel creates DOM objects, and doing that before
/// call_rop() changes the heap the chain is built from.
export function mountAutoloaderUI() {
    const state = installAutoloaderUI();
    if (!state) return null;
    // installAutoloaderUI attaches the sink now, so a second call is a no-op.
    return state;
}
