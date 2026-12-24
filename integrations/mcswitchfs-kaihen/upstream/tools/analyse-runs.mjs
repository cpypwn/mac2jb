/*
 * Read the bench logs in logs/ and attribute every alias readback.
 *
 * One log is written per launch and they pile up, so "does this build still alias?"
 * is answered with grep by hand each time. This tool does it in one pass and prints
 * the facts that decide the next experiment:
 *
 *   - whether a miss touched the descriptor array at all (a miss that leaves all nine
 *     primed slots intact is not an offset error);
 *   - whether misses cluster on the first attempt of a session, which separates a cold
 *     heap from a geometry problem;
 *   - which aims could reach the array at all, because an aim off the descriptor ladder
 *     only measures a distance that moved, never the aim itself;
 *   - whether a `total` miss covered the canary object, which says the copy aimed at a
 *     path node instead of the array;
 *   - what a successful alias actually costs in copy waves.
 *
 * Usage: node tools/analyse-runs.mjs [--detail] [--json] [log ...]
 *
 * --detail prints one row per attempt instead of the failures only. --json prints the
 * parsed records and nothing else. Without arguments every logs/*.log file is read.
 */

import fs from "node:fs";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {ROOT} from "./bundle.mjs";
import {createFspIdentityConfig} from "../src/core/config.mjs";

const LOG_DIR = path.join(ROOT, "logs");
const SESSION_GAP_MS = 180 * 1000;
/* The distance the corpus reproduces to the byte, read from the payload so the two cannot drift apart. */
const CALIBRATED_MARKER = createFspIdentityConfig().MARKER_OFFSET;
const MARKER_DESCRIPTOR_STRIDE = 0x90;
const MARKER_BAND_SLOTS = 10;
const LINE = /^\[(\d{2}):(\d{2}):(\d{2})\.(\d{3})\]\s?(.*)$/;
const FILE_STAMP = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})Z\.log$/;
const ALIAS_INSTALL_LINE = /^(?:Cache copy plan complete|Cache alias installed) · (\d+)\/(\d+) steps · (\d+) total copy waves/;
const ALIAS_CONFIRMED_LINE = /^CACHE ALIAS CONFIRMED: READBACK MATCHED THE COPIED DATA\.$/i;
const ALIAS_ORIGINAL_LINE = /^Cache alias not confirmed: readback matched the original data\.$/i;

// ----- Parsing -----

/** `20261202-071929-212Z.log` into the UTC epoch milliseconds of its first line. */
function fileStamp(file) {
    const match = FILE_STAMP.exec(path.basename(file));

    if (!match) {
        return null;
    }

    const [, year, month, day, hour, minute, second, millis] = match.map(Number);

    return Date.UTC(year, month - 1, day, hour, minute, second, millis);
}

function clockOffset(hour, minute, second, millis) {
    return ((hour * 60 + minute) * 60 + second) * 1000 + millis;
}

/** Split `key=value · key=value` or `key=value; key=value` into a plain object. */
function parsePairs(text, separator) {
    const pairs = {};
    for (const part of String(text).split(separator)) {
        const trimmed = part.trim();
        const index = trimmed.indexOf("=");

        if (index > 0) {
            const key = trimmed.slice(0, index).trim();
            const value = trimmed.slice(index + 1).trim().replace(/[.,;]+$/, "");

            pairs[key] = value;
        }
    }
    return pairs;
}

function parseNumber(text) {
    if (text === undefined || text === null) {
        return null;
    }

    const cleaned = String(text).replace(/[µu]s|\/.*$/g, "").replace(/^\+/, "").trim();
    const negative = cleaned.startsWith("-");
    const digits = negative ? cleaned.slice(1) : cleaned;
    const value = digits.startsWith("0x")
        ? Number.parseInt(digits.slice(2), 16)
        : Number.parseInt(digits, 10);

    if (!Number.isFinite(value)) {
        return null;
    }

    return negative ? -value : value;
}

/** `slots=9/9 intact (1:prime,3:moved)` into counts and the notable list. */
function parseSlots(text) {
    const match = /slots=(\d+)\/(\d+) intact(?: \(([^)]*)\))?/.exec(String(text));

    if (!match) {
        return null;
    }

    return {
        intact: Number(match[1]),
        total: Number(match[2]),
        notable: match[3] ? match[3].split(",").map(entry => entry.trim()).filter(Boolean) : []
    };
}

/**
 * Which descriptor a marker can reach, given the calibrated distance.
 *
 * A landing needs the header to start exactly at a descriptor head, so `marker - d` has
 * to be a whole number of 0x90 strides, from 0 for descriptor 0 to 0x510 for descriptor 9.
 * Any other aim can only hit when the distance itself moved, which is a different
 * measurement: scoring it as an attempt at the same target is what made the earlier
 * sweeps unreadable, since a downward aim can never report a moved slot.
 */
function ladderOf(marker, distance = CALIBRATED_MARKER) {
    if (!Number.isFinite(marker) || !Number.isFinite(distance)) {
        return {onLadder: null, slot: null};
    }

    const delta = marker - distance;

    if (delta < 0 || delta > MARKER_DESCRIPTOR_STRIDE * (MARKER_BAND_SLOTS - 1) ||
        delta % MARKER_DESCRIPTOR_STRIDE !== 0) {
        return {onLadder: false, slot: null};
    }

    return {onLadder: true, slot: delta / MARKER_DESCRIPTOR_STRIDE};
}

function parseSettings(text) {
    const pairs = parsePairs(text, "·");
    const warmup = (pairs.warmup || "").split(",").map(parseNumber).filter(Number.isFinite);

    return {
        mode: pairs.mode || null,
        stopsAfter: pairs["stops after"] || null,
        offset: parseNumber(pairs.offset),
        alias: parseNumber(pairs.alias),
        warmup: warmup,
        pin: pairs.pin || null,
        groom: parseNumber(pairs.groom)
    };
}

function parsePin(text) {
    const pairs = parsePairs(text, "·");
    const cost = /cost=(-?\d+)B/.exec(pairs.cost || "");
    const expected = /expected (\d+)/.exec(pairs.cost || "");
    const canaryWindow = /canary=(\S+)/.exec(text);
    const bottleneckWindow = /bottleneck=(\S+)/.exec(text);

    return {
        waves: parseNumber(pairs.waves),
        warmup: parseNumber(pairs.warmup),
        qualified: pairs.qualified || null,
        cost: cost ? Number(cost[1]) : null,
        expected: expected ? Number(expected[1]) : null,
        canaryWindow: canaryWindow ? canaryWindow[1] : null,
        bottleneckWindow: bottleneckWindow ? bottleneckWindow[1] : null,
        state: parseNumber(pairs.state)
    };
}

function parseHeapLine(text) {
    const pairs = parsePairs(text, ";");

    return {
        counter5: parseNumber(pairs.counter5),
        delta: parseNumber(pairs["delta-vs-attempt-start"]),
        state: parseNumber(pairs.state),
        c4: parseNumber(pairs.c4),
        c9: parseNumber(pairs.c9)
    };
}

function parseCounterVector(text) {
    const fields = String(text).split(",").map(field => Number.parseInt(field.trim(), 16));

    return fields.length >= 6 && fields.every(Number.isFinite) ? fields : null;
}

export function parseReadback(message) {
    const head = /^Cache alias readback=(\w+)(.*)$/i.exec(message);
    let verdict;
    let details = "";

    if (head) {
        verdict = head[1].toLowerCase();
        details = head[2];
    } else if (ALIAS_CONFIRMED_LINE.test(message)) {
        verdict = "aliased";
    } else if (ALIAS_ORIGINAL_LINE.test(message)) {
        verdict = "original";
    } else {
        return null;
    }

    const bytes = /bytes=([0-9a-f]+)/i.exec(details);

    return {
        verdict: verdict,
        hex: bytes ? bytes[1] : null,
        slots: parseSlots(details)
    };
}

function parseStep(message) {
    const head = /^Memory alias step (\d+)\/(\d+) accepted after (\d+) waves(.*)$/.exec(message);

    if (!head) {
        return null;
    }

    const pairs = parsePairs(head[4], "·");

    return {
        index: Number(head[1]),
        of: Number(head[2]),
        waves: Number(head[3]),
        margin: parseNumber(pairs.margin),
        cache: parseNumber(pairs.cache),
        trigger: pairs.trigger || null,
        state: parseNumber(pairs.state)
    };
}

function parseOpenTrace(message) {
    const head = /^OPEN: label=(\S+)(.*)$/.exec(message);

    if (!head) {
        return null;
    }

    const pairs = parsePairs(head[2], "·");

    return {
        label: head[1],
        c3: parseNumber(pairs.c3),
        c5: parseNumber(pairs.c5),
        /* The field was spelled `slab=` before 2026-12-02; accept both so the older logs
         * keep their page-step column. */
        pages: pairs.pages || pairs.slab || "-"
    };
}

/**
 * Parse the copy-plan summary the alias phase prints. The verbose line was renamed from
 * "Cache alias installed" to "Cache copy plan complete" because the plan alone does not prove
 * the alias. Archived logs keep the old prefix, and both must feed the copy-wave cost.
 */
export function parseAliasInstallLine(message) {
    const match = ALIAS_INSTALL_LINE.exec(String(message));

    if (!match) {
        return null;
    }

    return {
        steps: Number(match[1]),
        of: Number(match[2]),
        waves: Number(match[3])
    };
}

function createAttempt(number) {
    return {
        number: number,
        floors: null,
        pin: null,
        baseline: null,
        candidate: null,
        beforeAlias: null,
        steps: [],
        opens: [],
        installed: null,
        readback: null,
        benchWaves: null,
        attemptState: null,
        marker: null,
        ladder: {onLadder: null, slot: null},
        canary: null,
        miss: null
    };
}

/** A marker with no pin, no readback and no step is an empty shell, not an attempt. */
function hasEvidence(attempt) {
    return Boolean(attempt.pin || attempt.readback || attempt.steps.length || attempt.attemptState);
}

function readRun(file) {
    const run = {
        file: path.basename(file),
        path: file,
        startAt: fileStamp(file),
        endAt: null,
        settings: null,
        summary: null,
        attempts: [createAttempt(1)]
    };
    let attempt = run.attempts[0];
    let firstClock = null;
    let lastClock = null;

    for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
        const line = LINE.exec(raw);

        if (!line) {
            continue;
        }

        const offset = clockOffset(Number(line[1]), Number(line[2]), Number(line[3]), Number(line[4]));
        const message = line[5];

        firstClock = firstClock === null ? offset : firstClock;
        lastClock = offset;

        if (message.startsWith("Settings: ")) {
            run.settings = parseSettings(message.slice("Settings: ".length));
            continue;
        }

        const marker = /^=+ ATTEMPT (\d+) =+$/.exec(message);

        if (marker) {
            attempt = createAttempt(Number(marker[1]));
            run.attempts.push(attempt);
            continue;
        }

        applyLine(run, attempt, message);
    }

    if (run.startAt !== null && firstClock !== null && lastClock !== null) {
        run.endAt = run.startAt + (lastClock - firstClock);
    }

    run.attempts = run.attempts.filter(hasEvidence);
    /*
     * The per-attempt marker needs the ATTEMPT STATE line, which only exists since 2026-12-02.
     * Older logs still name the calibrated aim in their Settings line, so a run whose attempts
     * carry no marker of their own can be classified from there. A run with a schedule must
     * not fall back: its Settings value is the base, not the aim that attempt used.
     */
    const scheduled = run.attempts.some(record => Number.isFinite(record.marker));
    const fallbackMarker = !scheduled && Number.isFinite(run.settings?.offset)
        ? run.settings.offset : null;

    run.attempts.forEach(record => {
        if (!Number.isFinite(record.marker)) {
            record.marker = fallbackMarker;
        }

        record.ladder = ladderOf(record.marker);
        record.miss = attribute(record);
    });

    return run;
}

function applyLine(run, attempt, message) {
    const floors = /^Cache floors: window=(\S+) · field=(\S+)$/.exec(message);

    if (floors) {
        attempt.floors = {window: parseNumber(floors[1]), field: parseNumber(floors[2])};

        return;
    }

    if (message.startsWith("Pin: ")) {
        attempt.pin = parsePin(message.slice("Pin: ".length));

        return;
    }

    if (message.startsWith("Heap baseline counters: ")) {
        attempt.baseline = parseCounterVector(message.slice("Heap baseline counters: ".length));

        return;
    }

    if (message.startsWith("Candidate storage: ")) {
        const pairs = parsePairs(message.slice("Candidate storage: ".length), "·");
        attempt.candidate = {
            reason: pairs.reason || pairs.verified || null,
            allocation: parseNumber(pairs.allocation)
        };

        return;
    }

    if (message.startsWith("Heap before memory alias: ")) {
        attempt.beforeAlias = parseHeapLine(message.slice("Heap before memory alias: ".length));

        return;
    }

    const open = parseOpenTrace(message);

    if (open) {
        attempt.opens.push(open);

        return;
    }

    const step = parseStep(message);

    if (step) {
        attempt.steps.push(step);

        return;
    }

    const installed = parseAliasInstallLine(message);

    if (installed) {
        attempt.installed = installed;

        return;
    }

    const readback = parseReadback(message);

    if (readback) {
        attempt.readback = readback;

        return;
    }

    if (message.startsWith("BENCH WAVES: ")) {
        const pairs = parsePairs(message.slice("BENCH WAVES: ".length).replace(/;/g, "·"), "·");
        attempt.benchWaves = {
            alias: parseNumber(pairs.alias),
            copy: parseNumber(pairs.copy),
            total: parseNumber(pairs.total),
            verdict: pairs["alias-readback"] || null,
            slot: parseNumber(pairs.slot)
        };

        return;
    }

    if (message.startsWith("ATTEMPT STATE: ")) {
        const pairs = parsePairs(message.slice("ATTEMPT STATE: ".length), " ");
        const canary = /canary=(\d+)\/(\d+)/.exec(message);
        attempt.attemptState = {
            start: parseNumber(pairs.start),
            beforeAlias: parseNumber(pairs["before-alias"]),
            end: parseNumber(pairs.end),
            verdict: pairs.alias || null,
            miss: pairs.miss || null,
            warmup: parseNumber(pairs.warmup),
            trigger: parseNumber(pairs.trigger),
            pinCost: parseNumber(pairs.pinCost),
            group: parseNumber(pairs.group),
            steps: parseNumber(pairs.steps),
            waves: parseNumber(pairs.waves)
        };
        attempt.marker = parseNumber(pairs.marker);
        attempt.ladder = ladderOf(attempt.marker);
        attempt.canary = canary
            ? {flips: Number(canary[1]), steps: Number(canary[2])}
            : null;

        return;
    }

    if (message.startsWith("DIRECT ALIAS SUMMARY: ")) {
        run.summary = parsePairs(message.slice("DIRECT ALIAS SUMMARY: ".length), " ");
    }
}

// ----- Attribution -----

function verdictOf(attempt) {
    const verdict = attempt.attemptState?.verdict ||
        attempt.benchWaves?.verdict ||
        attempt.readback?.verdict ||
        null;

    /* The payload prints `alias=none` when no readback ran; that is an absence, not a verdict. */
    return verdict === "none" ? null : verdict;
}

/**
 * Name what an attempt did. `aliased` is a hit. A miss is attributed by what the nine
 * primed descriptors show: all intact means the copy never reached the array, which no
 * offset change can fix; a moved slot means the header landed inside the band, which is
 * an offset or phase error. This split is the point of the report.
 */
function attribute(attempt) {
    const verdict = verdictOf(attempt);

    /* The payload now classifies the miss itself, so a fresh log answers here directly. */
    if (attempt.attemptState?.miss && attempt.attemptState.miss !== "-") {
        return attempt.attemptState.miss;
    }

    if (!verdict) {
        /* Waves ran but no step was ever accepted: the copy phase failed, not the readback. */
        const copied = attempt.attemptState?.steps === 0 && (attempt.attemptState?.waves || 0) > 0;

        return copied ? "copy" : "none";
    }

    if (verdict === "aliased") {
        return "hit";
    }

    if (verdict === "displaced") {
        return "band";
    }

    if (verdict === "original") {
        return attempt.readback?.slots?.notable.length ? "band" : "total";
    }

    return "state";
}

/**
 * Two failures share the word `total` and call for opposite responses. The copy's filler
 * spans the whole path, so a canary flip says the span covered the canary object: the copy
 * was aimed at a 0x5A0 path node, just not at the array's. A clean canary says the span
 * reached neither. `unrecorded` keeps older logs from being counted as either.
 */
function totalKind(attempt) {
    if (attempt.miss !== "total") {
        return null;
    }

    if (!attempt.canary || !Number.isFinite(attempt.canary.flips)) {
        return "unrecorded";
    }

    if (attempt.canary.flips > 0) {
        return "covered-canary";
    }

    return "elsewhere";
}

function copyWavesOf(attempt) {
    if (Number.isFinite(attempt.attemptState?.waves)) {
        return attempt.attemptState.waves;
    }

    if (Number.isFinite(attempt.installed?.waves)) {
        return attempt.installed.waves;
    }

    return attempt.steps.length
        ? attempt.steps.reduce((total, step) => total + step.waves, 0)
        : null;
}

// ----- Rendering -----

function hexOf(value) {
    return Number.isFinite(value) ? "0x" + value.toString(16) : "-";
}

function percent(hits, total) {
    return total ? (hits * 100 / total).toFixed(1) + "%" : "-";
}

function padRight(text, width) {
    return String(text).padEnd(width, " ");
}

function padLeft(text, width) {
    return String(text).padStart(width, " ");
}

function renderTable(headers, rows) {
    const widths = headers.map((header, column) =>
        Math.max(header.length, ...rows.map(row => String(row[column] ?? "").length)));
    const line = row => row
        .map((cell, column) => (column === 0 ? padRight(cell ?? "", widths[column]) : padLeft(cell ?? "", widths[column])))
        .join("  ")
        .trimEnd();

    return [line(headers), widths.map(width => "─".repeat(width)).join("  ")]
        .concat(rows.map(line))
        .join("\n");
}

function countBy(records, keyOf) {
    const counts = new Map();

    for (const record of records) {
        const key = String(keyOf(record) ?? "-");

        if (!counts.has(key)) {
            counts.set(key, {total: 0, hits: 0});
        }

        const entry = counts.get(key);
        entry.total++;

        if (record.attempt.miss === "hit") {
            entry.hits++;
        }
    }

    return Array.from(counts.entries())
        .sort((left, right) => left[0].localeCompare(right[0], undefined, {numeric: true}));
}

function meanOf(values) {
    const usable = values.filter(Number.isFinite);

    return usable.length
        ? (usable.reduce((total, value) => total + value, 0) / usable.length).toFixed(1)
        : "-";
}

function describeFailure(record) {
    const attempt = record.attempt;
    const slots = attempt.readback?.slots;
    const parts = [
        "pin=" + (attempt.pin?.qualified === "yes" ? "yes" : "no"),
        "warmup=" + (attempt.pin?.warmup ?? attempt.attemptState?.warmup ?? "-"),
        "marker=" + hexOf(attempt.marker),
        "copy=" + (copyWavesOf(attempt) ?? "-"),
        "state=" + hexOf(attempt.beforeAlias?.state ?? attempt.pin?.state),
        "cache=" + hexOf(attempt.steps[attempt.steps.length - 1]?.cache),
        "flip=" + (attempt.canary ? attempt.canary.flips + "/" + attempt.canary.steps : "-")
    ];

    if (slots) {
        parts.push("slots=" + slots.intact + "/" + slots.total +
            (slots.notable.length ? " (" + slots.notable.join(",") + ")" : ""));
    }

    if (attempt.readback?.hex) {
        parts.push("bytes=" + attempt.readback.hex.slice(0, 8));
    }

    return padRight(record.run.file.replace(/\.log$/, ""), 24) +
        padRight("#" + attempt.number, 4) +
        padRight(attempt.miss, 6) +
        parts.join("  ");
}

/** Consecutive runs closer than SESSION_GAP_MS are assumed to share an fsp-srv. */
function groupSessions(runs) {
    const ordered = runs
        .filter(run => Number.isFinite(run.startAt))
        .sort((left, right) => left.startAt - right.startAt);
    const sessions = [];
    let current = null;

    for (const run of ordered) {
        const endAt = run.endAt ?? run.startAt;

        if (!current || run.startAt - current.endAt >= SESSION_GAP_MS) {
            current = {runs: [], endAt: endAt, previousEnd: current?.endAt ?? null};
            sessions.push(current);
        }

        current.runs.push(run);
        current.endAt = Math.max(current.endAt, endAt);
    }

    return sessions;
}

function recordsOf(runs) {
    return runs.flatMap(run => run.attempts.map(attempt => ({run: run, attempt: attempt})));
}

function renderOverview(records) {
    const scored = records.filter(record => verdictOf(record.attempt));
    const verdicts = new Map();
    const misses = new Map();

    for (const record of records) {
        const verdict = verdictOf(record.attempt) || "no readback";
        verdicts.set(verdict, (verdicts.get(verdict) || 0) + 1);
        misses.set(record.attempt.miss, (misses.get(record.attempt.miss) || 0) + 1);
    }

    const verdictLines = Array.from(verdicts.entries())
        .sort((left, right) => right[1] - left[1])
        .map(([verdict, count]) => "  " + padRight(verdict, 13) + padLeft(count, 4) + "  " +
            padLeft(verdict === "no readback" ? "-" : percent(count, scored.length), 6));
    const legend = {
        hit: "the copy rewrote descriptor 0",
        total: "no primed descriptor moved: the copy missed the array",
        band: "a descriptor moved: the copy landed inside the band",
        state: "readback unusable (unexpected or unavailable)",
        copy: "waves ran and the copy phase never accepted a step",
        none: "no readback recorded on this attempt"
    };
    const missLines = ["hit", "total", "band", "state", "copy", "none"].map(key =>
        "  " + padRight(key, 8) + padLeft(misses.get(key) || 0, 4) + "  " + legend[key]);

    return ["Verdicts (rate over the " + scored.length + " attempts with a readback)"]
        .concat(verdictLines, ["", "Miss attribution"], missLines).join("\n");
}

function renderBreakdown(records) {
    const scored = records.filter(record => verdictOf(record.attempt));
    const byIndex = countBy(scored, record => record.attempt.number === 1 ? "first attempt" : "later attempts");
    const byWarmup = countBy(scored, record => "warmup=" + (record.attempt.pin?.warmup ?? "-"));
    const rows = byIndex.concat(byWarmup).map(([label, entry]) => [label, entry.hits + "/" + entry.total, percent(entry.hits, entry.total)]);
    const waves = {
        hit: scored.filter(record => record.attempt.miss === "hit").map(record => copyWavesOf(record.attempt)),
        miss: scored.filter(record => record.attempt.miss !== "hit").map(record => copyWavesOf(record.attempt))
    };

    return [
        "Alias rate (every aim with a readback, off-ladder included: see Aims below)",
        renderTable(["group", "hits", "rate"], rows),
        "",
        "copy waves per attempt: hit " + meanOf(waves.hit) + " · miss " + meanOf(waves.miss)
    ].join("\n");
}

function renderMissDetail(records) {
    const totals = records.filter(record => record.attempt.miss === "total");
    const covered = totals.filter(record => totalKind(record.attempt) === "covered-canary").length;
    const elsewhere = totals.filter(record => totalKind(record.attempt) === "elsewhere").length;
    const unrecorded = totals.length - covered - elsewhere;
    const rows = [
        ["covered the canary", covered, "the span reached a 0x5A0 path node, not the array"],
        ["reached neither", elsewhere, "the span ended outside both objects"],
        ["unrecorded", unrecorded, "the log carries no canary count for this attempt"]
    ];

    return [
        "Why a total miss happened (" + totals.length + ")",
        renderTable(["detail", "count", "reading"], rows)
    ].join("\n");
}

/* The four miss classes that a readback produced: every rate below shares this denominator. */
const READBACK_MISSES = ["hit", "total", "band", "state"];

function hasReadback(record) {
    return READBACK_MISSES.includes(record.attempt.miss);
}

function renderAims(records) {
    const known = records.filter(record => hasReadback(record) && record.attempt.ladder.onLadder !== null);
    const onLadder = known.filter(record => record.attempt.ladder.onLadder);
    const offLadder = known.filter(record => !record.attempt.ladder.onLadder);
    const firstOnLadder = onLadder.filter(record => record.attempt.number === 1);
    const laterOnLadder = onLadder.filter(record => record.attempt.number !== 1);
    const row = (label, list) => {
        const hits = list.filter(record => record.attempt.miss === "hit").length;

        return [label, hits + "/" + list.length, percent(hits, list.length)];
    };

    return [
        "Aims against the calibrated distance " + hexOf(CALIBRATED_MARKER),
        renderTable(["aim", "hits", "rate"], [
            row("on-ladder", onLadder),
            row("  first attempt", firstOnLadder),
            row("  later attempts", laterOnLadder),
            row("off-ladder", offLadder)
        ]),
        "an on-ladder aim predicts a descriptor: marker - distance is 0x90 x slot, slot in 0..9.",
        "an off-ladder aim can only hit when the distance itself moved, so it measures that, not the aim.",
        "attempts with no readback (copy phase failed, or no attempt) are outside these denominators."
    ].join("\n");
}

function renderPinWindows(records) {
    const pins = records
        .map(record => record.attempt.pin)
        .filter(pin => pin && (pin.canaryWindow || pin.bottleneckWindow));
    const tally = key => {
        const measured = pins.filter(pin => pin[key] === "contained" || pin[key] === "not-contained");
        const contained = measured.filter(pin => pin[key] === "contained").length;

        return [contained + "/" + measured.length, percent(contained, measured.length), measured.length];
    };
    const canary = tally("canaryWindow");
    const bottleneck = tally("bottleneckWindow");

    return [
        "Pin window containment (which span the pin round trip fits strictly inside)",
        renderTable(["reference", "contained", "rate", "measured"], [
            ["canary", ...canary],
            ["bottleneck", ...bottleneck]
        ]),
        "the gate uses the canary today. The bottleneck figure is a measurement until a control run says the two agree,",
        "which is what a shorter canary path would need before it can change the class it allocates from."
    ].join("\n");
}

function renderTriggerArms(records) {
    const arms = records.filter(record => Number.isFinite(record.attempt.attemptState?.trigger));

    if (!arms.length) {
        return "Trigger delay: no attempt in these logs carries the field (added 2026-12-02)";
    }

    const values = Array.from(new Set(arms.map(record => record.attempt.attemptState.trigger)))
        .sort((left, right) => left - right);
    /*
     * Every arm stays in the table, including the ones that never got a readback: an arm that
     * only produced gate rejections is a result about the instrument, and dropping it here
     * would hide that behind a missing row.
     */
    const rows = values.map(delay => {
        const list = arms.filter(record => record.attempt.attemptState.trigger === delay);
        const aims = list.filter(record => hasReadback(record) && record.attempt.ladder.onLadder === true);
        const hits = aims.filter(record => record.attempt.miss === "hit").length;
        const copied = list.filter(record => record.attempt.miss === "copy").length;

        return [delay + "µs", hits + "/" + aims.length, percent(hits, aims.length),
            list.length, copied];
    });

    return [
        "Trigger delay arms (rate on on-ladder aims, so the aim cannot explain a gap)",
        renderTable(["delay", "hits", "rate", "attempts", "copy"], rows),
        "`copy` counts attempts the wave gates rejected before one step was accepted, so they",
        "carry no placement information at all."
    ].join("\n");
}

function renderOpens(records) {
    const byLabel = new Map();

    for (const record of records) {
        for (const open of record.attempt.opens) {
            if (!byLabel.has(open.label)) {
                byLabel.set(open.label, new Map());
            }

            const counts = byLabel.get(open.label);
            counts.set(open.pages, (counts.get(open.pages) || 0) + 1);
        }
    }

    if (!byLabel.size) {
        return "Open footprints: none in these logs (the OPEN lines were added 2026-12-02)";
    }

    const rows = Array.from(byLabel.entries()).map(([label, counts]) => [
        label,
        Array.from(counts.entries()).map(([pages, count]) => pages + "x" + count).join("  ")
    ]);

    return [
        "Open footprints (pages = whole pages of counter 3; three of them are one 0x600 slab)",
        renderTable(["label", "pages"], rows)
    ].join("\n");
}

function renderSessions(runs) {
    const sessions = groupSessions(runs);
    const repeated = sessions
        .map((session, index) => ({session: session, index: index}))
        .filter(entry => entry.session.runs.length > 1);
    const rows = repeated.map(entry => {
        const records = recordsOf(entry.session.runs);
        /* Rate on on-ladder aims only: a sweep-led session must not read as a bad boot. */
        const aims = records.filter(record => hasReadback(record) && record.attempt.ladder.onLadder === true);
        const hits = aims.filter(record => record.attempt.miss === "hit").length;
        const first = entry.session.runs[0];
        const last = entry.session.runs[entry.session.runs.length - 1];
        const gap = entry.session.previousEnd === null
            ? "-"
            : Math.round((first.startAt - entry.session.previousEnd) / 1000) + "s";

        return [
            "session " + (entry.index + 1),
            entry.session.runs.length,
            records.length,
            aims.length,
            hits + "/" + aims.length,
            first.file.slice(0, 15),
            last.file.slice(0, 15),
            gap
        ];
    });

    return [
        "Sessions: " + sessions.length + " inferred, " + repeated.length + " with more than one run",
        "(a gap under 180 s is assumed to share an fsp-srv; the log carries no boot id)",
        "(hits are counted on on-ladder aims only)",
        rows.length
            ? renderTable(["", "runs", "attempts", "aims", "hits", "first", "last", "gap"], rows)
            : "  none"
    ].join("\n");
}

// ----- Entry point -----

function main() {
    const argv = process.argv.slice(2);
    const options = {
        detail: argv.includes("--detail"),
        json: argv.includes("--json"),
        all: argv.includes("--all"),
        files: argv.filter(arg => !arg.startsWith("--"))
    };
    const files = options.files.length
        ? options.files
        : fs.readdirSync(LOG_DIR).filter(name => name.endsWith(".log")).sort()
            .map(name => path.join(LOG_DIR, name));

    if (!files.length) {
        console.error("No log file found.");

        return 1;
    }

    const allRuns = files.map(readRun);
    const directRuns = allRuns.filter(run => run.settings?.mode === "direct alias");
    const runs = options.all || !directRuns.length ? allRuns : directRuns;
    const ignored = allRuns.length - runs.length;
    const empty = runs.filter(run => !run.attempts.length).length;
    const records = recordsOf(runs);
    const readbacks = records.filter(record => verdictOf(record.attempt)).length;

    if (options.json) {
        console.log(JSON.stringify(records.map(record => ({
            file: record.run.file,
            attempt: record.attempt.number,
            verdict: verdictOf(record.attempt),
            miss: record.attempt.miss,
            copyWaves: copyWavesOf(record.attempt),
            warmup: record.attempt.pin?.warmup ?? record.attempt.attemptState?.warmup ?? null,
            trigger: record.attempt.attemptState?.trigger ?? null,
            marker: record.attempt.marker,
            ladder: record.attempt.ladder.onLadder,
            canary: record.attempt.canary,
            state: record.attempt.beforeAlias?.state ?? null,
            slots: record.attempt.readback?.slots ?? null
        })), null, 2));

        return 0;
    }

    const failures = records.filter(record => record.attempt.miss !== "hit");
    const shown = options.detail ? records : failures;

    console.log("Runs: " + runs.length + " of " + files.length + " logs · attempts: " + records.length +
        " · readbacks: " + readbacks);

    if (ignored || empty) {
        console.log("Scope: " + ignored + " logs with another mode ignored (--all to include), " +
            empty + " logs without an attempt");
    }

    console.log("");
    console.log(renderOverview(records));
    console.log("");
    console.log(renderBreakdown(records));
    console.log("");
    console.log(renderAims(records));
    console.log("");
    console.log(renderMissDetail(records));
    console.log("");
    console.log(renderTriggerArms(records));
    console.log("");
    console.log(renderPinWindows(records));
    console.log("");
    console.log(options.detail
        ? "Attempts"
        : "Attempts without a hit (" + failures.length + ")");
    console.log(shown.map(describeFailure).join("\n") || "  none");
    console.log("");
    console.log(renderOpens(records));
    console.log("");
    console.log(renderSessions(runs));

    return 0;
}

/* Importing this file from a host test must not read logs or print a report. */
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    process.exitCode = main();
}
