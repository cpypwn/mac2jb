/*
 * Host tests for the held class-2 page.
 *
 * The page itself needs a console: 128 cmd-400 objects, a domain owner, a close that returns
 * 0x11c0 (ALLOC-11). What runs here is the part that decides how many pages are held and which
 * ones are released, because that decision is what the N=2 plan varies between attempts and a
 * wrong step in it would either hold a page for the whole run or hide a page the cleanup cannot
 * account for.
 *
 * Two properties matter, and both are cheap to check:
 *
 *   - releases come before opens, so a shrinking step never holds more pages than the larger
 *     of the two counts;
 *   - a failed release keeps its burst in the list, because the page is still charged.
 */

import assert from "node:assert/strict";
import {
    alignClassPageBursts,
    CLASS_PAGE_BYTES,
    CLASS_PAGE_OBJECTS
} from "../src/core/helpers/class-page.mjs";

/* ----- The page the primitive charges ----- */

{
    assert.equal(CLASS_PAGE_OBJECTS, 128, "a class-2 slab holds 128 chunks");

    /*
     * The whole point of the count: 0x20 per object, 128 objects, one page. A count that does
     * not land on 0x1000 charges chunks of a page somewhere else and moves the aim by part of a
     * page instead of a whole one.
     */
    assert.equal(CLASS_PAGE_OBJECTS * 0x20, 0x1000, "and the 128 objects fill exactly one page");

    /*
     * The charge the arm refuses under. A burst that opens every object and charges less than this
     * took chunks of a slab that was already there, so it removed no page from the heap: the
     * refusal is how a system with another class table fails loudly instead of reading misses.
     */
    assert.equal(CLASS_PAGE_BYTES, 0x1000, "one page is the charge the arm insists on");
}

/* ----- Holding: grow, shrink, and what a failure leaves behind ----- */

function makeCallbacks(options = {}) {
    const calls = [];

    return {
        calls,
        open: index => {
            calls.push("open:" + index);

            return options.openFailsAt === index
                ? {ok: false, error: "burst-short:64/128"}
                : {ok: true, error: null, index: index};
        },
        release: burst => {
            calls.push("release:" + burst.index);

            return options.releaseFails === true
                ? {ok: false, error: "session-close"}
                : {ok: true, error: null, transport: 0};
        }
    };
}

{
    const empty = makeCallbacks();
    const off = alignClassPageBursts({held: [], target: 0, open: empty.open, release: empty.release});

    assert.equal(off.ok, true, "asking for no pages is not a failure");
    assert.deepEqual(empty.calls, [], "and calls nothing");
    assert.equal(off.held.length, 0, "with nothing held");

    const grow = makeCallbacks();
    const two = alignClassPageBursts({held: [], target: 2, open: grow.open, release: grow.release});

    assert.equal(two.ok, true, "growing to two pages succeeds");
    assert.deepEqual(grow.calls, ["open:0", "open:1"], "each page is opened once");
    assert.deepEqual(two.held.map(burst => burst.index), [0, 1], "and the list keeps both");
    assert.equal(two.opened, 2, "the count reports the opens");
    assert.equal(two.released, 0, "and no release");
}

{
    const held = [{ok: true, index: 0}, {ok: true, index: 1}, {ok: true, index: 2}];
    const shrink = makeCallbacks();
    const one = alignClassPageBursts({held: held, target: 1, open: shrink.open,
        release: shrink.release});

    assert.equal(one.ok, true, "shrinking to one page succeeds");
    assert.deepEqual(shrink.calls, ["release:2", "release:1"],
                     "and releases the newest pages first");
    assert.deepEqual(one.held.map(burst => burst.index), [0], "the oldest page is kept");
    assert.equal(one.released, 2, "the count reports the releases");
}

{
    const held = [{ok: true, index: 0}, {ok: true, index: 1}, {ok: true, index: 2}];
    const drop = makeCallbacks();

    assert.equal(alignClassPageBursts({held: held, target: 0, open: drop.open,
        release: drop.release}).ok, true, "dropping every page succeeds");
    assert.deepEqual(drop.calls, ["release:2", "release:1", "release:0"],
                     "all three are closed, newest first");
    assert.equal(held.length, 3, "the caller's list is left alone");
}

/* ----- Failure paths: no silent page, no orphan burst ----- */

{
    const failing = makeCallbacks({openFailsAt: 1});
    const result = alignClassPageBursts({held: [], target: 3, open: failing.open,
        release: failing.release});

    assert.equal(result.ok, false, "a burst that cannot open fails the alignment");
    assert.equal(result.error, "open:burst-short:64/128", "and names the reason");
    assert.equal(result.held.length, 1, "the page that did open stays accounted for");
    assert.equal(result.opened, 1, "with its open counted");

    const stuck = makeCallbacks({releaseFails: true});
    const kept = alignClassPageBursts({held: [{ok: true, index: 0}], target: 0,
        open: stuck.open, release: stuck.release});

    assert.equal(kept.ok, false, "a release that fails fails the alignment");
    assert.equal(kept.error, "release:session-close", "and names the reason");
    assert.equal(kept.held.length, 1, "because the page is still charged");
    assert.equal(kept.released, 0, "so the release is not counted");
}

{
    const garbage = makeCallbacks();
    const result = alignClassPageBursts({held: null, target: -3, open: garbage.open,
        release: garbage.release});

    assert.equal(result.ok, true, "a missing list and a negative target are not failures");
    assert.equal(result.held.length, 0, "and they hold nothing");
}

console.log("test-class-page: ok");
