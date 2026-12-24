/*
 * Run every host-side test in tools/ and fail if one does.
 *
 * These tests cover the code that is expensive to get wrong on the console: the
 * cleanup guards, the pre-promotion safety verdict, the alias arithmetic and the
 * log format the analyser parses. Nothing ran them, so two of them stayed red
 * for a week while the files around them changed. They are fast and need no
 * console, so they run inside `npm run check`.
 *
 * Usage: node tools/test-all.mjs [name ...]
 */

import {spawnSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {ROOT} from "./bundle.mjs";

const TEST_DIR = path.join(ROOT, "tools");
const TEST_FILE = /^test-.+\.mjs$/;

const requested = process.argv.slice(2);
const files = fs.readdirSync(TEST_DIR)
    .filter(name => TEST_FILE.test(name))
    .filter(name => !requested.length || requested.some(needle => name.includes(needle)))
    .sort();

if (!files.length) {
    console.error("No test file matched.");

    process.exitCode = 1;
} else {
    let failed = 0;

    for (const name of files) {
        /*
         * A test that hangs must fail loudly instead of blocking the check: this file used to
         * match its own pattern and fork itself until the command was killed by hand.
         */
        const run = spawnSync(process.execPath, [path.join(TEST_DIR, name)],
                              {encoding: "utf8", timeout: 60 * 1000});

        if (run.status === 0) {
            console.log("  ok    " + name);
            continue;
        }

        failed++;
        console.log("  FAIL  " + name);

        if (run.error && run.error.code === "ETIMEDOUT") {
            console.log("        timed out after 60 s");
            continue;
        }

        /* The first line of a stack is the assertion; the rest is noise unless someone debugs. */
        const output = (run.stderr || run.stdout || "no output").trim().split("\n");

        for (const line of output.slice(0, 6)) {
            console.log("        " + line);
        }
    }

    console.log(files.length + " test file(s), " + failed + " failed");
    process.exitCode = failed ? 1 : 0;
}
