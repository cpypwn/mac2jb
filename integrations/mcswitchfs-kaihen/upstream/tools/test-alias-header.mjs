/*
 * Host-side test for the cache-alias header: the byte layout the copy inserts, the number
 * of nul-write waves it costs, and the path validation every byte has to survive.
 */

import assert from "node:assert/strict";
import {isPathSafeHeader, stepCount, zeroByteCount} from "../src/core/helpers/alias-header.mjs";
import {createFspIdentityConfig} from "../src/core/config.mjs";

const HEADER = createFspIdentityConfig().CACHE_ALIAS_PREFIX;

/* The layout: 8-byte little-endian offset, 8-byte range, data flag, NUL terminator. */
assert.equal(HEADER.length, 18);
assert.deepEqual(HEADER.slice(0, 8), [0x00, 0x00, 0x40, 0x01, 0x00, 0x00, 0x00, 0x00]);
assert.deepEqual(HEADER.slice(8, 16), [0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41, 0x41]);
assert.deepEqual(HEADER.slice(16), [0x01, 0x00]);

/* The step count is the zero count: one wave per zero byte, terminator included. */
assert.equal(zeroByteCount(HEADER), 7);
assert.equal(stepCount(HEADER), 7);
assert.equal(stepCount([0x41, 0x41, 0x00]), 1);

/* The production header has to survive path validation. */
assert.equal(isPathSafeHeader(HEADER), true);

/*
 * Regression from the 2026-12-01 21:05 run: 0xBE is a UTF-8 continuation byte on its own,
 * so the media path rejected four of the five steps and the copy landed nothing. A byte
 * above 0x7F, or a separator, makes the whole request fail.
 */
assert.equal(isPathSafeHeader([0x41, 0xBE]), false);
assert.equal(isPathSafeHeader([0x41, 0x80]), false);
assert.equal(isPathSafeHeader([0x2F, 0x41]), false);
assert.equal(isPathSafeHeader([0x5C, 0x41]), false);

/* A NUL is the mechanism, not a rejection. */
assert.equal(isPathSafeHeader([0x41, 0x00, 0x41]), true);

console.log("alias header arithmetic ok");
