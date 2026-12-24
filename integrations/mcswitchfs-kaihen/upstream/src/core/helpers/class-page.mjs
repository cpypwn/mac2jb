/*
 * A held class-2 page: the only primitive that takes a page out of the free run below the
 * descriptor array without carving a chunk of it.
 *
 * 128 cmd-400 objects fill exactly one page (`0x20` each, 128 chunks per slab, ALLOC-12), and
 * the whole page comes back from one close of the owner object that holds them (ALLOC-11:
 * `0x11c0` in a single IPC, the `0x1c0` being the session's own domain object). Closing the 128
 * children one by one returns nothing, so the owner close is what makes the release atomic.
 *
 * `c3` does not see a class-2 carve, so every burst measures itself with `cmd 1009` and reports
 * what it charged: a burst that charges 0 carved nothing, because the class still had free
 * chunks somewhere, and the caller must know before it reads a miss as geometry.
 *
 * Purpose: a class-2 page held under the array leaves the two-page run the aim `0x670` needs
 * (llm/PISTE-AIM-SAFE-N2.md, PLACE-32).
 */

/** Objects one class-2 slab holds, i.e. the count that charges exactly one page. */
export const CLASS_PAGE_OBJECTS = 128;

/**
 * What that count must charge: one page, by construction.
 *
 * This is the arm's model check. `0x20` per object and 128 chunks per slab is the class table of
 * this build, and a system whose table differs charges something else. A burst that opens all its
 * objects and charges less than a page took chunks of a slab that was already there, so it did
 * not remove a page from the heap and cannot have shortened the run; refusing it turns a silent
 * geometry mismatch into a named failure on the first attempt.
 */
export const CLASS_PAGE_BYTES = CLASS_PAGE_OBJECTS * 0x20;

/** The class-2 object command; it takes no input and answers with one object id. */
const CLASS_PAGE_COMMAND = 400;

/*
 * Keep exactly `target` bursts held, opening or releasing the difference.
 *
 * Releases come first: the pages the caller asked to drop are back in the heap before any new
 * one is charged, so a shrinking step can never hold more than `max(held, target)`. `open` and
 * `release` are injected so the decision itself runs on the host, with no IPC and no console.
 *
 * A failed release keeps the burst in the list: the page is still charged, and dropping the
 * record would hide a page the rest of the run cannot account for.
 *
 * @param {object} input Held bursts, the wanted count, and the two IPC callbacks.
 * @returns {object} `{ok, error, held, opened, released}` with the resulting list.
 */
export function alignClassPageBursts({held = [], target = 0, open, release}) {
    const list = Array.isArray(held) ? held.slice() : [];
    const want = Math.max(0, Number(target) | 0);
    let opened = 0;
    let released = 0;

    while (list.length > want) {
        const burst = list[list.length - 1];
        const outcome = release(burst);

        if (outcome?.ok === false) {
            return {ok: false, error: "release:" + String(outcome.error || "failed"),
                held: list, opened, released};
        }

        list.pop();
        released++;
    }

    while (list.length < want) {
        const burst = open(list.length);

        if (burst?.ok !== true) {
            return {ok: false, error: "open:" + String(burst?.error || "failed"),
                held: list, opened, released};
        }

        list.push(burst);
        opened++;
    }

    return {ok: true, error: null, held: list, opened, released};
}

/**
 * Charge one class-2 page in a fresh domain session and keep it open.
 *
 * The session is opened here, not taken from the caller, because the release has to be atomic:
 * one owner close plus one session close, with no other object sharing either. `rootObj` is the
 * domain owner every one of the 128 objects is opened on, and the only id the release needs.
 *
 * @param {object} input Reading session for the counters, packet buffer, label and count.
 * @returns {object} `{ok, session, rootObj, rootCopy, objects, charged, failures}` or an error.
 */
export function openClassPageBurst({rootSession, pktBuf, label = "class-page",
    count = CLASS_PAGE_OBJECTS}) {
    const sessionHandle = openFspSession();

    if (!sessionHandle) {
        return {ok: false, error: "open-fsp-srv"};
    }

    prepPacket(pktBuf, 5, 8, [[16, 0x49434653], [24, 0], [32, 0]]);
    sendIPC(sessionHandle, pktBuf);
    const converted = cmifReply(pktBuf);
    const rootObj = converted.result === 0
        ? (Number(read32(pktBuf + BigInt(converted.data))) >>> 0) : 0;

    if (!rootObj) {
        closeHandle(sessionHandle);
        return {ok: false, error: "convert-to-domain:" + hex32(converted.result)};
    }

    /*
     * A plain copy of the root id keeps the owner reference alive outside the domain table,
     * which is the shape the reservation group already uses for its own release slot.
     */
    prepPacket(pktBuf, 5, 9, [[16, 0x49434653], [24, 1], [32, rootObj]]);
    sendIPC(sessionHandle, pktBuf);
    const copiedRoot = cmifReply(pktBuf);
    const rootCopy = copiedRoot.result === 0 && copiedRoot.moves.length
        ? copiedRoot.moves[0] : 0;

    if (!rootCopy) {
        closeHandle(sessionHandle);
        return {ok: false, error: "copy-root:" + hex32(copiedRoot.result)};
    }

    const before = readAllocationCounters(rootSession, pktBuf);

    if (before === null) {
        closeHandle(rootCopy);
        closeHandle(sessionHandle);
        return {ok: false, error: "counters-unavailable-before"};
    }

    const objects = [];
    const failures = [];

    for (let index = 0; index < count; index++) {
        prepPacket(pktBuf, 4, 12, [
            [16, 1], [18, 0x10], [20, rootObj],
            [32, 0x49434653], [40, CLASS_PAGE_COMMAND]
        ]);
        write16(pktBuf + 0x12n, 16n);

        const transport = Number(sendIPC(sessionHandle, pktBuf)) >>> 0;

        if (transport !== 0) {
            if (failures.length < 4) {
                failures.push("#" + index + ":transport=" + hex32(transport));
            }

            continue;
        }

        const result = Number(read32(pktBuf + 0x28n)) >>> 0;
        const objectCount = Number(read32(pktBuf + 0x10n)) >>> 0;
        const objectId = Number(read32(pktBuf + 0x30n)) >>> 0;

        if (result !== 0 || objectCount < 1 || objectId === 0) {
            if (failures.length < 4) {
                failures.push("#" + index + ":result=" + hex32(result) +
                    " objects=" + objectCount + " id=" + hex32(objectId));
            }

            continue;
        }

        objects.push(objectId);
    }

    const after = readAllocationCounters(rootSession, pktBuf);
    const charged = before && after ? Number(before[5]) - Number(after[5]) : null;

    /*
     * A short burst is closed on the spot: half a page is worse than none, because it holds
     * chunks of a page the next burst would then charge again, and the caller reads a charge it
     * cannot attribute.
     */
    if (objects.length !== count) {
        releaseBurstObjects(sessionHandle, rootObj, rootCopy, pktBuf);
        return {ok: false, error: "burst-short:" + objects.length + "/" + count +
            (failures.length ? " " + failures.join(",") : "")};
    }

    /*
     * A burst that opened everything but did not charge a page proves the class table is not the
     * one this arm was built for, so it is refused rather than reported as a page taken. The
     * counter is a minimum over the interval (ALLOC-61), so a charge above one page is churn
     * inside the 32 ms window and stays a warning the caller can read in `charged`.
     */
    if (!Number.isSafeInteger(charged) || charged < CLASS_PAGE_BYTES) {
        const measured = charged === null ? "unavailable"
            : (charged >= 0 ? "0x" + Number(charged).toString(16) : String(charged));

        releaseBurstObjects(sessionHandle, rootObj, rootCopy, pktBuf);
        return {ok: false, error: "burst-charge:" + measured + "-expected-0x" +
            CLASS_PAGE_BYTES.toString(16)};
    }

    return {ok: true, error: null, label: label, session: sessionHandle, rootObj: rootObj,
        rootCopy: rootCopy, objects: objects, charged: charged, failures: failures};
}

/*
 * The saturation charger: the same class-2 object used as a conditioning lever instead of a
 * geometry arm.
 *
 * The single-page burst above takes the lowest page of the run below the descriptor array, one
 * page per attempt. The charger consumes every free page the heap still offers, so the run below
 * the array becomes the only free block the wave's carves can come from and the per-attempt burst
 * sweep no longer competes with one-page fragments elsewhere (llm/PLAN-SATURATION.md; the
 * measured failure it attacks is PLACE-34: on a loose heap, eight charged pages never reached
 * the run because fragments absorbed every one).
 *
 * The charge stops on observable conditions only, because no counter reads the buddy's bins: the
 * leave level reached, the page cap, a short batch, or a free level that rises instead of
 * falling (the pool grew to serve the request, ALLOC-05 — irreversible for the session, so the
 * charge stops there and keeps what it already holds). A batch served from free class-2 chunks
 * charges nothing and takes no page: that is the expected absorption phase, not a failure, and
 * the loop keeps going — draining those chunks is part of what lets the per-page arm's own
 * charge check pass afterwards.
 */

/**
 * Charge held class-2 pages until the free level reaches a leave target.
 *
 * One session, one domain owner; 128 objects charge at most one page, so the charge runs in
 * 128-object batches with a counter read after each. The pages stay held for as long as the
 * caller keeps the returned burst, and one owner close returns them all at once.
 *
 * The session and owner packets mirror `openClassPageBurst` verbatim.
 *
 * @param {object} input Reading session for the counters, packet buffer, leave target and page cap.
 * @returns {object} `{ok, error, reason, pages, batches, objects, charges, zeroChargeBatches,
 *     chargedTotal, c3Start, c3End, sessions, label}` plus `session`, `rootObj` and `rootCopy`
 *     when a charge ran; the caller releases those with `releaseClassPageBurst`.
 */
export function openClassPageSaturation({rootSession, pktBuf, targetLeaveC3, maxPages,
    label = "saturation"}) {
    const leave = Number.isSafeInteger(targetLeaveC3) && targetLeaveC3 > 0 ? targetLeaveC3 : 0;
    const cap = Number.isSafeInteger(maxPages) && maxPages > 0 ? maxPages : 0;

    if (leave <= 0 || cap <= 0) {
        return {ok: false, error: "leave-or-cap-invalid", pages: 0, batches: 0};
    }

    const startCounters = readAllocationCounters(rootSession, pktBuf);

    if (!Array.isArray(startCounters) || !Number.isFinite(Number(startCounters[3]))) {
        return {ok: false, error: "counters-unavailable", pages: 0, batches: 0};
    }

    const c3Start = Number(startCounters[3]);
    const pagesWanted = Math.min(cap, Math.floor((c3Start - leave) / 0x1000));

    /*
     * A heap already at the target needs no page: the arm logs a no-op and the attempt runs the
     * plain sweep, which is the calibrated geometry of a fresh session. The c3 quantum is 0x4000,
     * so the page count derived from it carries up to three pages of imprecision; the sweep
     * absorbs that, and a miss it causes reads short, never crossed.
     */
    if (c3Start <= leave || pagesWanted <= 0) {
        return {ok: true, error: null, reason: "already-at-target", pages: 0, batches: 0,
            objects: 0, charges: [], zeroChargeBatches: 0, chargedTotal: 0,
            c3Start: c3Start, c3End: c3Start, sessions: 0, label: label};
    }

    const sessionHandle = openFspSession();

    if (!sessionHandle) {
        return {ok: false, error: "open-fsp-srv", pages: 0, batches: 0, c3Start: c3Start};
    }

    prepPacket(pktBuf, 5, 8, [[16, 0x49434653], [24, 0], [32, 0]]);
    sendIPC(sessionHandle, pktBuf);
    const converted = cmifReply(pktBuf);
    const rootObj = converted.result === 0
        ? (Number(read32(pktBuf + BigInt(converted.data))) >>> 0) : 0;

    if (!rootObj) {
        closeHandle(sessionHandle);
        return {ok: false, error: "convert-to-domain:" + hex32(converted.result), pages: 0,
            batches: 0, c3Start: c3Start};
    }

    prepPacket(pktBuf, 5, 9, [[16, 0x49434653], [24, 1], [32, rootObj]]);
    sendIPC(sessionHandle, pktBuf);
    const copiedRoot = cmifReply(pktBuf);
    const rootCopy = copiedRoot.result === 0 && copiedRoot.moves.length
        ? copiedRoot.moves[0] : 0;

    if (!rootCopy) {
        closeHandle(sessionHandle);
        return {ok: false, error: "copy-root:" + hex32(copiedRoot.result), pages: 0,
            batches: 0, c3Start: c3Start};
    }

    const objects = [];
    const charges = [];
    const failures = [];
    let previous = startCounters;
    let chargedTotal = 0;
    let carvedPages = 0;
    let zeroChargeBatches = 0;
    let c3Now = c3Start;
    let stopReason = "pages-charged";

    for (let batchIndex = 0; batchIndex < pagesWanted; batchIndex++) {
        let opened = 0;

        for (let index = 0; index < CLASS_PAGE_OBJECTS; index++) {
            prepPacket(pktBuf, 4, 12, [
                [16, 1], [18, 0x10], [20, rootObj],
                [32, 0x49434653], [40, CLASS_PAGE_COMMAND]
            ]);
            write16(pktBuf + 0x12n, 16n);

            const transport = Number(sendIPC(sessionHandle, pktBuf)) >>> 0;

            if (transport !== 0) {
                if (failures.length < 4) {
                    failures.push("#" + (batchIndex + 1) + "." + index +
                        ":transport=" + hex32(transport));
                }

                continue;
            }

            const result = Number(read32(pktBuf + 0x28n)) >>> 0;
            const objectCount = Number(read32(pktBuf + 0x10n)) >>> 0;
            const objectId = Number(read32(pktBuf + 0x30n)) >>> 0;

            if (result !== 0 || objectCount < 1 || objectId === 0) {
                if (failures.length < 4) {
                    failures.push("#" + (batchIndex + 1) + "." + index + ":result=" +
                        hex32(result) + " objects=" + objectCount + " id=" + hex32(objectId));
                }

                continue;
            }

            objects.push(objectId);
            opened++;
        }

        /*
         * A short batch leaves an unaccounted partial page on the owner, and the geometry the
         * sweep aims at cannot absorb a charge it cannot name. Refuse the whole charge and let
         * the caller skip the copy phase.
         */
        if (opened !== CLASS_PAGE_OBJECTS) {
            releaseBurstObjects(sessionHandle, rootObj, rootCopy, pktBuf);

            return {ok: false, error: "saturation-short-batch:" + opened + "/" +
                CLASS_PAGE_OBJECTS + (failures.length ? " " + failures.join(",") : ""),
            pages: 0, batches: batchIndex, c3Start: c3Start, c3End: c3Now};
        }

        const after = readAllocationCounters(rootSession, pktBuf);

        if (!Array.isArray(after) || !Number.isFinite(Number(after[3]))) {
            releaseBurstObjects(sessionHandle, rootObj, rootCopy, pktBuf);

            return {ok: false, error: "counters-unavailable-mid-charge", pages: 0,
                batches: batchIndex, c3Start: c3Start, c3End: c3Now};
        }

        const charge = Number(previous[5]) - Number(after[5]);
        const level = Number(after[3]);

        charges.push(charge);

        if (charge > 0) {
            chargedTotal += charge;
        }

        if (charge >= CLASS_PAGE_BYTES) {
            carvedPages++;
        } else {
            zeroChargeBatches++;
        }

        previous = after;

        /*
         * A free level that jumps up between two batches is the pool growing to serve the
         * request (ALLOC-05). Growth is irreversible for the session and the measured jumps are
         * extents (PLACE-37 read +0x1c000 between attempts), so the bar sits far above any single
         * deferred close landing mid-charge. The charge stops while the pages it holds are real.
         */
        if (level > c3Now + 0x8000) {
            c3Now = level;
            stopReason = "pool-growth-suspected";
            break;
        }

        c3Now = level;

        if (level <= leave) {
            stopReason = "target-reached";
            break;
        }
    }

    return {ok: true, error: null, reason: stopReason, label: label, session: sessionHandle,
        rootObj: rootObj, rootCopy: rootCopy, objects: objects, pages: carvedPages,
        batches: charges.length, charges: charges, zeroChargeBatches: zeroChargeBatches,
        chargedTotal: chargedTotal, c3Start: c3Start, c3End: c3Now, sessions: 1,
        failures: failures};
}

/**
 * Close a burst that will not be kept: the owner first, then the session and its copy.
 *
 * Closing the owner releases the objects it holds in one IPC; the session close is the fallback
 * that reclaims anything the domain table still lists. Used by the refusal paths so a failed
 * burst never leaves a page charged behind it.
 *
 * @param {number} sessionHandle Domain session opened for the burst.
 * @param {number} rootObj Owner object the burst's objects were opened on.
 * @param {number} rootCopy Plain copy of the root id, when one was taken.
 * @param {bigint} pktBuf Reusable IPC packet buffer.
 */
function releaseBurstObjects(sessionHandle, rootObj, rootCopy, pktBuf) {
    closeDomainObjectNow(sessionHandle, rootObj, pktBuf);

    if (rootCopy) {
        closeHandle(rootCopy);
    }

    if (sessionHandle) {
        closeHandle(sessionHandle);
    }
}

/**
 * Give the page back: one owner close releases the 128 objects, then the session goes.
 *
 * The session close is unconditional. If the owner close fails the domain table still holds the
 * objects, and closing the session is the documented way to reclaim them; report the transport
 * so the caller can log a release that did not answer instead of failing the run on it.
 *
 * @param {object} burst A burst returned by `openClassPageBurst`.
 * @param {bigint} pktBuf Reusable IPC packet buffer.
 * @returns {object} `{ok, error, transport}` where a non-zero transport is a warning.
 */
export function releaseClassPageBurst(burst, pktBuf) {
    if (!burst || burst.ok !== true) {
        return {ok: true, error: null, transport: 0};
    }

    const transport = closeDomainObjectNow(burst.session, burst.rootObj, pktBuf);

    if (burst.rootCopy) {
        closeHandle(burst.rootCopy);
    }

    if (burst.session) {
        closeHandle(burst.session);
    }

    burst.ok = false;

    return {ok: true, error: null, transport: transport};
}

/**
 * Give every held class-2 page back, last opened first.
 *
 * The burst has to outlive the copy waves it shapes: the address-header copies that run during
 * discovery see the same descriptor array and need the same geometry, so releasing at the end of
 * the alias phase would hand them a heap with one extra page in the run (ALIAS-46). The release
 * therefore belongs to the attempt, next to the thread thaw.
 *
 * @param {Array<object>} bursts Bursts returned by openClassPageBurst.
 * @param {bigint} pktBuf Reusable IPC packet buffer.
 * @returns {{released: number, transports: Array<number>}} Pages returned and the close codes.
 */
export function releaseClassPageBursts(bursts, pktBuf) {
    const transports = [];
    let releasedPages = 0;

    if (!Array.isArray(bursts)) {
        return {released: 0, transports};
    }

    for (let index = bursts.length - 1; index >= 0; index--) {
        const burst = bursts[index];
        const released = releaseClassPageBurst(burst, pktBuf);

        transports.push(released.transport);

        /*
         * A saturation entry carries the pages it charged; a single-page burst does not and
         * stays worth one page.
         */
        if (Number.isSafeInteger(burst?.pages) && burst.pages > 0) {
            releasedPages += burst.pages;
        } else {
            releasedPages++;
        }
    }

    bursts.length = 0;

    return {released: releasedPages, transports};
}
