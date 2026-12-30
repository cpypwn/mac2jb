/*
 * Pure formatting for the heap sampler.
 *
 * The fsp-srv allocation counters are a 16-field vector. On the tested build only five
 * fields carry information: c0 and c6 (session markers that move between game sessions),
 * c3 (the buffer-manager state the exploit calls `state`), c5 (free heap bytes) and c9
 * (the system pool). c4 is dead and the remaining fields read zero, so the sampler keeps
 * the full vector in the line but summarizes only these five.
 */

import {formatHeapCounter, heapCounterAt} from "../log-format.mjs";

export const HEAP_SAMPLE_FIELDS = [
    {index: 0, name: "c0"},
    {index: 3, name: "c3"},
    {index: 5, name: "c5"},
    {index: 6, name: "c6"},
    {index: 9, name: "c9"}
];

const HEAP_STATE_INDEX = 3;
const HEAP_PAGE_BYTES = 0x1000;

/**
 * One line per sample: the five interesting counters, their delta since the previous
 * sample, the c3 delta in pages and the full 16-field vector.
 *
 * @param {object} input Sample fields.
 * @param {number[]|null} input.counters Counter vector read this sample.
 * @param {number[]|null} [input.previous] Counter vector read last sample.
 * @param {number} input.sample 1-based sample number.
 * @param {number} input.elapsedMs Milliseconds since the first read.
 * @returns {string} The `HEAP #n` line, or an `unavailable` line when the read failed.
 */
export function formatHeapSample({counters, previous, sample, elapsedMs}) {
    if (!Array.isArray(counters)) {
        return "HEAP #" + sample + " · unavailable";
    }

    const fields = HEAP_SAMPLE_FIELDS
        .map(field => field.name + "=" + formatHeapCounter(heapCounterAt(counters, field.index)))
        .join(" ");
    const deltas = HEAP_SAMPLE_FIELDS
        .map(field => formatFieldDelta(field, counters, previous))
        .join(" ");

    return "HEAP #" + sample + " t=+" + formatMilliseconds(elapsedMs) + "ms · " + fields +
        " · " + deltas + " · vector=" + formatVector(counters);
}

/**
 * Closing summary: first, last, min, max and range of each interesting counter.
 *
 * @param {number[][]} samples Counter vectors collected during the run.
 * @returns {string} One line per counter, or `no samples` when nothing was read.
 */
export function formatHeapSummary(samples) {
    const rows = Array.isArray(samples) ? samples.filter(Array.isArray) : [];

    if (!rows.length) {
        return "HEAP SUMMARY · no samples";
    }

    const lines = ["HEAP SUMMARY · samples=" + rows.length];

    for (const field of HEAP_SAMPLE_FIELDS) {
        const values = rows
            .map(vector => heapCounterAt(vector, field.index))
            .filter(value => value !== null);

        if (!values.length) {
            continue;
        }

        const first = values[0];
        const last = values[values.length - 1];
        const minimum = Math.min(...values);
        const maximum = Math.max(...values);

        lines.push("  " + field.name + ": " + formatHeapCounter(first) + " -> " + formatHeapCounter(last) +
            " · min=" + formatHeapCounter(minimum) + " max=" + formatHeapCounter(maximum) +
            " range=" + formatDelta(maximum - minimum) + " · distinct=" + new Set(values).size);
    }

    return lines.join("\n");
}

function formatFieldDelta(field, counters, previous) {
    const current = heapCounterAt(counters, field.index);
    const before = heapCounterAt(previous, field.index);
    const delta = current !== null && before !== null ? current - before : null;
    let text = "d" + field.name.slice(1) + "=" + formatDelta(delta);

    if (field.index === HEAP_STATE_INDEX && delta !== null && delta % HEAP_PAGE_BYTES === 0) {
        text += " (" + (delta / HEAP_PAGE_BYTES) + "p)";
    }

    return text;
}

function formatDelta(delta) {
    if (delta === null || delta === undefined) {
        return "-";
    }

    if (delta === 0) {
        return "0";
    }

    return (delta > 0 ? "+0x" : "-0x") + Math.abs(delta).toString(16);
}

function formatMilliseconds(elapsedMs) {
    return Number.isFinite(elapsedMs) ? Math.max(0, Math.round(elapsedMs)) : 0;
}

function formatVector(counters) {
    return counters.map(value => Number(value).toString(16)).join(",");
}
