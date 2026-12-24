/*
 * Host-side test for the cache floor constants. The gates that consume these values only run
 * on the console, so this test pins the shipped floor: both the receive-window gate and the
 * field-copy gate use the calibrated 0x600, and no per-attempt schedule remains.
 */

import assert from "node:assert/strict";

import {createFspIdentityConfig} from "../src/core/config.mjs";

const config = createFspIdentityConfig();

assert.equal(config.WINDOW_MINIMUM_CACHE_HELD, 0x600, "the receive-window floor is 0x600");
assert.equal(config.FIELD_MINIMUM_CACHE_HELD, 0x600, "the field-copy floor is 0x600");
assert.equal("CACHE_FLOOR_SCHEDULE" in config, false, "the schedule knob is gone");
assert.equal("CACHE_FLOOR_CLAMP_LAST" in config, false, "the clamp knob is gone");

console.log("Cache floor tests passed.");
