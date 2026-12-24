/*
 * Host-side test for the copy-plan line tools/analyse-runs.mjs reads.
 *
 * The verbose alias line now says "Cache copy plan complete" because a completed plan does
 * not prove the alias. Archived logs still say "Cache alias installed", and both prefixes
 * must feed the same copy-wave cost.
 */

import assert from "node:assert/strict";
import {parseAliasInstallLine, parseReadback} from "./analyse-runs.mjs";

assert.deepEqual(parseAliasInstallLine("Cache copy plan complete · 7/7 steps · 5 total copy waves."),
                 {steps: 7, of: 7, waves: 5});

assert.deepEqual(parseAliasInstallLine("Cache alias installed · 0/0 steps · 0 total copy waves."),
                 {steps: 0, of: 0, waves: 0},
                 "archived logs keep their copy-wave cost");

assert.equal(parseAliasInstallLine("Cache copy plan rejected · 3/7 steps · 9 total copy waves · workers=safe."),
             null);

assert.equal(parseAliasInstallLine("Cache alias readback=aliased"), null);
assert.equal(parseAliasInstallLine("ATTEMPT STATE: attempt=1 waves=9"), null);

assert.equal(parseReadback("CACHE ALIAS CONFIRMED: READBACK MATCHED THE COPIED DATA.").verdict, "aliased");
assert.equal(parseReadback("Cache alias not confirmed: readback matched the original data.").verdict, "original");
assert.equal(parseReadback("CACHE ALIAS READBACK=ALIASED").verdict, "aliased",
             "the previous uppercase marker remains readable");
assert.equal(parseReadback("Cache alias readback=aliased").verdict, "aliased",
             "archived lowercase readback lines remain readable");
assert.equal(parseReadback("Cache alias readback=original").verdict, "original");
assert.equal(parseReadback("MEMORY ADDRESS VERIFIED"), null);

console.log("Analyse-runs parser tests passed.");
