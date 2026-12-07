// The log-level protocol, and the copy the panel shows.
//
// Every producer in this repository writes one line through the same two
// helpers, so the encoding lives in exactly one place. The level is a single C0
// control character, never visible text, because the upstream panels must keep
// rendering these lines unchanged:
//
//   \u000e  debug     \u000f  info      \u0010  stage
//   \u0011  ok        \u0012  err       \u001f  progress
//
// Each line is "<control>:<text>"; the progress line is
// "<control>:<percent>:<label>".
//
// Two things happen here rather than in the panel:
//
//   * normalization, so a line that was double-tagged (a helper adding a
//     marker to text that already carried one) shows its text and not a box;
//   * the copy table, so the words on screen are decided in one place instead
//     of being whatever each internal message happened to say.

export const LEVEL_CHARS = {
    debug: "\u000e",
    info: "\u000f",
    stage: "\u0010",
    ok: "\u0011",
    err: "\u0012"
};

export const PROGRESS_CHAR = "\u001f";

export const LEVELS = Object.keys(LEVEL_CHARS);

const CHAR_LEVELS = {};
for (const level of LEVELS) CHAR_LEVELS[LEVEL_CHARS[level]] = level;

export function logLine(level, text) {
    const char = LEVEL_CHARS[level];
    if (!char) throw new Error("unknown log level: " + level);
    return char + ":" + text;
}

// --- normalization ---------------------------------------------------------

const TAG = /^[\u000e-\u0012\u001f]:/;

/// Strips every leading level tag. A producer that used a helper and then
/// prefixed the result again used to leave "\u000f:\u000f:writeNew begin",
/// which the panel rendered with a box glyph in front.
export function normalizeLine(message) {
    if (typeof message !== "string") return "";
    let text = message.replace(/[\r\n]+/g, " ").trim();
    while (TAG.test(text)) text = text.slice(2);
    return text;
}

/// Splits a tagged message. Returns null for anything untagged, which the panel
/// treats as developer detail and drops.
export function parseLogLine(message) {
    if (typeof message !== "string" || message.length < 2) return null;
    const level = CHAR_LEVELS[message[0]];
    if (level && message[1] === ":")
        return {kind: "line", level, text: message.slice(2)};
    if (message[0] === PROGRESS_CHAR && message[1] === ":") {
        const rest = message.slice(2);
        const colon = rest.indexOf(":");
        if (colon < 0) return null;
        const percent = Number(rest.slice(0, colon));
        if (!Number.isFinite(percent)) return null;
        return {kind: "progress", percent, label: rest.slice(colon + 1) || null};
    }
    return null;
}

// --- copy ------------------------------------------------------------------
//
// The words on screen. Keys are matched as substrings of the normalized line,
// longest first, so the table reads like documentation and the more specific
// entry wins. `kind` decides the colour; `percent` moves the bar; `null`
// percent leaves it where it is.
//
// Each stage runs its own 0-100 bar. The two stages are separate processes --
// Civ7 restarts between them and the panel is built again -- so a bar that ran
// 0-100 across both would show 26% at the end of a perfectly good install.

const STAGE_ONE = [
    // Installing the autoloader save.
    //
    // The opening lines are the payload's own banner, in the order it writes
    // them. "Running userland exploit..." is the long silent stretch at the
    // start -- it is what tells a watching person the console has not ignored
    // them.
    // Prefix, not the whole banner: the version and the build stamp change and
    // the line must keep matching. null keeps the text as the payload wrote it.
    ["Civ-Autoloader v", "info", 2, null],
    ["Running userland exploit", "stage", 4, "Running userland exploit..."],
    ["CivSwitch by Gezine", "info", 6, "CivSwitch by Gezine"],
    ["UDP transmitting, port 9027", "info", 8, "Sending the payload..."],
    ["UDP header", "info", 10, null],
    ["UDP no return path", "info", 10, null],
    ["UDP repairing", "info", 10, null],
    ["Downloading Autoloader Installer...", "stage", 14,
        "Downloading Autoloader Installer..."],
    ["PERSIST: core ready", "info", 18, null],
    ["PERSIST: missing", "err", null, null],
    ["persistence installer ready", "info", 22, "Installer ready."],
    ["file size", "info", 24, null],
    // Amber, not green: the download is a step in progress, and the install has
    // not written anything yet. Green is reserved for the two closing lines.
    ["Installer downloaded.", "stage", 26, "Installer downloaded."],
    ["Installing Autoloader save...", "stage", 30,
        "Installing Autoloader save..."],
    ["Waiting for the save file system...", "info", 32, null],
    ["Preparing save...", "stage", 33, "Preparing save..."],
    ["Installing...", "stage", 34, null],
    ["STEP openFS", "info", 34, null],
    ["STEP source ready", "info", 46, "Reading the save template..."],
    ["STEP replace done", "info", 58, "Building the save image..."],
    ["STEP parents", "info", 60, null],
    ["STEP old removed", "info", 62, "Writing the save image..."],
    ["writeNew begin", "info", 64, null],
    ["writeNew done", "info", 88, null],
    ["STEP write done", "info", 90, "Committing the save..."],
    ["STEP commit done", "ok", 96, "Save written."],
    // The closing pair, coloured the way they read: "Install finished" is the
    // end of the work (amber, the last step), "Restart Civ7 then Load Game" is
    // the outcome (green) and finishes the bar.
    ["Install finished", "stage", 98, "Install finished"],
    ["Restart Civ7 then Load Game", "ok", 100, "Restart Civ7 then Load Game"]
];

const STAGE_TWO = [
    // Load Game -> FS payload -> kaiHEN. Same bar, restarted: Civ7 is a new
    // process here and this panel is built again from nothing.
    //
    // Everything else the FS payload emits -- the per-wave timing tables
    // ("Wave 03 [...] REJECTED", "264B spans(us=...)"), the cleanup detail,
    // the attempt bookkeeping -- is developer data. It stays on the serial and
    // TCP logs; a person watching an install does not read timing tables. Those
    // lines carry no level marker at all, and an unmarked line is never shown.
    ["--- Load Game", "stage", 2, "Autoloading..."],
    // The console is listening for the workstation to send the payload. This is
    // the one stage-two line a person has to act on, so it is a stage line and
    // not a detail: the bar starts moving and the header names what is being
    // waited for.
    // Keep the address on screen: the manual-payload operator has to type it
    // into tcp-payload.py. Replacing the line with "Waiting for the payload..."
    // hid the one detail that makes the mode usable.
    ["Awaiting payload at", "stage", 5, null],
    ["Executing payload", "stage", 8, "Running the file-system payload..."],
    ["Preparing file-system access", "stage", 10,
        "Preparing file-system access..."],
    ["File-system access and save data are ready", "info", 18,
        "File-system access ready."],
    ["Preparing workers", "stage", 20, "Preparing workers..."],
    ["Workers are ready", "info", 24, "Workers ready."],
    ["Checking the canary window", "stage", 30, "Finding the race window..."],
    ["Race window missed; retrying", "info", 30, null],
    ["CANARY FLIPPED", "info", 32, "Race window found."],
    ["Preparing candidate storage", "stage", 34, "Preparing candidate storage..."],
    ["CANDIDATE STORAGE IS READY", "info", 38, "Candidate storage ready."],
    ["Installing the memory alias", "stage", 42, "Mapping memory..."],
    ["MEMORY ALIAS INSTALLED", "info", 52, "Memory mapped."],
    ["Preparing memory search", "stage", 58, "Searching memory..."],
    ["Memory search is ready", "info", 62, null],
    ["Verifying the memory address", "stage", 68, "Verifying the address..."],
    ["MEMORY ADDRESS VERIFIED", "info", 74, "Memory address verified."],
    ["Checking access to user storage", "stage", 82, "Checking user storage..."],
    ["USER STORAGE ACCESS VERIFIED", "info", 88, "User storage access verified."],
    ["You just Civ Sevened your machine, congrats", "ok", 92,
        "File-system payload complete."],
    // The four kaiHEN milestones, matched against the text the overlay
    // actually emits. The wording on screen is ours; the match strings are the
    // original log lines.
    ["AUTOLOADER: KAIHEN PREP: required SD files are present", "stage", 94,
        "Preparing kaiHEN..."],
    ["AUTOLOADER: LOOP: mount 1 before", "stage", 96, "Loading kaiHEN..."],
    ["HEN: boot sequence complete", "ok", 98, "kaiHEN booted."],
    ["AUTOLOADER: kaiHEN installation complete", "ok", 100,
        "Autoloader finished. You can close Civ7 now."]
];

// Lines that actually stop the run, whichever stage they belong to.
//
// This is not "every red line". A retry is expected to fail and say so:
// "Attempt failed", a rejected chunk, a bad connection, or "listener setup
// failed" are all followed by another try. Ending the panel on one of those
// froze it red while the run went on to succeed. A line is listed here only
// when no later line can turn the run around.
const FAILURES = [
    // Stage two's stop line after the attempt loop. It is emitted at info
    // level, so the table is what turns it red and ends the bar.
    "Stopped after",
    "AUTOLOADER: ERROR:",
    "AUTOLOADER: kaiHEN prepare failed",
    "AUTOLOADER: HEN: auto failed",
    // Stage one's terminal errors. Most are already tagged err; the list also
    // tells the panel which of them end the run.
    "UDP socket failed",
    "UDP bind failed",
    "Payload failed",
    "Error in payload",
    "Persist installer unavailable",
    "Persist install failed",
    "Classic install failed",
    "Install failed",
    // Stage two's terminal catch paths.
    "Unexpected error",
    "This game session already ran the autoloader",
    "PAYLOAD ERROR",
    "EXCEPTION:",
    // Stage two's terminal cleanup verdicts. They are emitted at info level,
    // so without these the panel stays "running" after the payload stopped.
    "STATE IS UNKNOWN",
    "STATE IS UNSAFE",
    "STATE IS SAFE TO RESTART",
    "Could not start an attempt"
];

const RULES = STAGE_ONE.concat(STAGE_TWO)
    .sort(function (a, b) { return b[0].length - a[0].length; });

/// True when the line stops the run, as opposed to a retryable error.
export function isFatal(text) {
    for (const marker of FAILURES)
        if (text.indexOf(marker) !== -1) return true;
    return false;
}

/// Looks a line up in the copy table.
/// Returns {text, level, percent} or null when the line is not in the table.
export function describe(text) {
    for (const marker of FAILURES) {
        if (text.indexOf(marker) !== -1)
            return {text: text, level: "err", percent: null};
    }
    for (const rule of RULES) {
        if (text.indexOf(rule[0]) === -1) continue;
        const percent = rule[2];
        // rule[3] null means "keep the label, only move the bar".
        return {
            text: rule[3] === null ? text : rule[3],
            level: rule[1],
            percent: typeof percent === "number" ? percent : null
        };
    }
    return null;
}
