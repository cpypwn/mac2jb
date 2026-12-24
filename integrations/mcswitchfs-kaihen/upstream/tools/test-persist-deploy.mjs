/*
 * Offline mock bench for the persist deploy script (S1-S6). Renders the
 * deploy from inline fixtures with buildDeployScript, then runs it verbatim
 * in a vm against a fully mocked runner environment:
 *   * native memory model (bump allocator over a Uint8Array; read8/write8/
 *     read64/write16/write32 all consistent, live-allocation tracking)
 *   * in-memory save FS (Map path->bytes, dirs set, commit counter)
 *   * mock fopen/fwrite/fread/fclose/mkdir via call_rop offset dispatch
 *   * mock sockets fed by a scripted :9027 wire stream (world_installer
 *     format: [u64 fnlen][fn][u64 dlen][data], u64 0 terminator)
 *   * runner-provided delete_file / commitSaveData / log / bytes_to_string
 *
 *   T1  happy path (re-stage over seeded old files) -> exact final FS state,
 *       ONE commit, lock deleted, data-first/manifest-last order, every
 *       allocation freed, both fds closed
 *   T2  core.js size mismatch      -> receiver gate, FS untouched, no commit
 *   T3  unexpected path            -> allowlist gate, FS untouched, no commit
 *   T4  core.js marker missing     -> validate gate, FS untouched, no commit
 *   T5  persist.json fingerprint   -> validate gate, FS untouched, no commit
 *   T6  manifest not JSON          -> validate gate, FS untouched, no commit
 *   T7  manifest wrong tiers       -> structure gate, FS untouched, no commit
 *   T8  dry-run (PUBLISH=false)    -> validated, ZERO writes, no commit
 *   T9  candidate missing          -> validate gate, FS untouched, no commit
 *   T10 duplicate path             -> single-delivery gate, FS untouched
 *   T11 main.js cross-check string -> validate gate, FS untouched, no commit
 *   T12 first fd close throws      -> the other fd still closes (hardening)
 *   T13 accept needs retries       -> deploy still completes
 *   T14 bind fails                 -> DEPLOY ERROR, FS untouched, no crash
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import vm from "node:vm";

import {
    BASE,
    KAIHEN_SUBPACK_NAME,
    MAIN_MARKER,
    NET_SUBPACK_NAME,
    PACK_UUID,
    PERSIST_FORMAT,
    SAVE_CORE,
    SAVE_MAIN,
    SAVE_MANIFEST,
    SAVE_PERSIST,
    buildDeployScript,
    mkdirLevels
} from "./persist-build.mjs";
import {CHAIN_MARKER} from "./overlay.mjs";

const SAVE_LOCK = "user0:/minecraftpe/resource_init_lock";

const CORE_SIZE = 512;
const MAIN_SIZE = 256;

function sha256(bytes) {
    return crypto.createHash("sha256").update(bytes).digest("hex");
}

function padTo(text, size) {
    if (text.length > size) {
        throw new Error("fixture content exceeds target size");
    }

    return text + " ".repeat(size - text.length);
}

// ---- fixture files ------------------------------------------------------------------
const mainFix = Buffer.from(padTo("// " + MAIN_MARKER + " fixture\n" +
    "const SAVE_FIRST_EXPECTED_BYTES = " + CORE_SIZE + ";\n", MAIN_SIZE), "ascii");

const coreFix = Buffer.from(padTo("// " + CHAIN_MARKER + " fixture\n", CORE_SIZE), "ascii");

const manifestFix = Buffer.from(`{
    "format_version": 2,
    "header": {
        "description": "Payload runner pack",
        "name": "Payload runner",
        "uuid": "${PACK_UUID}",
        "version": [0, 0, 1]
    },
    "modules": [],
    "subpacks": [
        {
            "folder_name": "net",
            "name": "${NET_SUBPACK_NAME}",
            "memory_tier": 0
        },
        {
            "folder_name": "kaihen",
            "name": "${KAIHEN_SUBPACK_NAME}",
            "memory_tier": 1
        }
    ]
}`, "utf8");

const mainSha = sha256(mainFix);
const coreSha = sha256(coreFix);
const manifestSha = sha256(manifestFix);
const PART2_SHA = "01".repeat(32);

function persistFixtureText(overrides = {}) {
    const fields = {
        format: PERSIST_FORMAT,
        payloadVersion: 6,
        part1: {bytes: CORE_SIZE, sha256: coreSha},
        runner: {bytes: MAIN_SIZE, sha256: mainSha},
        manifest: {bytes: manifestFix.length, sha256: manifestSha},
        part2AtDeploy: {bytes: 1024, sha256: PART2_SHA},
        ...overrides
    };

    return JSON.stringify(fields);
}

const persistExpected = {
    payloadVersion: 6,
    part1Bytes: CORE_SIZE,
    part1Sha256: coreSha,
    runnerBytes: MAIN_SIZE,
    runnerSha256: mainSha,
    manifestBytes: manifestFix.length,
    manifestSha256: manifestSha,
    part2Bytes: 1024,
    part2Sha256: PART2_SHA
};

const deploySrc = buildDeployScript({
    mainSize: MAIN_SIZE,
    coreSize: CORE_SIZE,
    persistSize: Buffer.byteLength(persistFixtureText(), "utf8"),
    manifestSize: manifestFix.length,
    mainMarker: MAIN_MARKER,
    coreMarker: CHAIN_MARKER,
    mkdirs: mkdirLevels([BASE + "subpacks/kaihen/hbui/", BASE + "subpacks/net/"]),
    persistExpected
}).text;

// ---- wire builder (world_installer format) ------------------------------------------
function buildWire(files) {
    const parts = [];

    for (const f of files) {
        const saveB = Buffer.from(f.save, "utf8");
        const l1 = Buffer.alloc(8);

        l1.writeBigUInt64LE(BigInt(saveB.length));

        const l2 = Buffer.alloc(8);

        l2.writeBigUInt64LE(BigInt(f.data.length));
        parts.push(l1, saveB, l2, f.data);
    }

    const term = Buffer.alloc(8);

    term.writeBigUInt64LE(0n);
    parts.push(term);

    return Buffer.concat(parts);
}

function allFiles(opts = {}) {
    return [
        {save: SAVE_MAIN, data: opts.main || mainFix},
        {save: SAVE_CORE, data: opts.core || coreFix},
        {save: SAVE_PERSIST, data: opts.persist || Buffer.from(persistFixtureText(opts.persistOverrides), "utf8")},
        {save: SAVE_MANIFEST, data: opts.manifest || manifestFix}
    ];
}

function goodWire(opts = {}) {
    return buildWire(allFiles(opts));
}

function seedFS() {
    return new Map([
        [SAVE_LOCK, Buffer.from("lock")],
        [SAVE_MANIFEST, Buffer.from("{}")],
        [SAVE_MAIN, Buffer.from("// old runner\n")]
    ]);
}

function snapshot(m) {
    const out = new Map();

    for (const [k, v] of m) {
        out.set(k, Buffer.from(v));
    }

    return out;
}

function fsEquals(actual, expected) {
    if (actual.size !== expected.size) {
        return false;
    }

    for (const [k, v] of expected) {
        const a = actual.get(k);

        if (!a || Buffer.compare(Buffer.from(a), v) !== 0) {
            return false;
        }
    }

    return true;
}

// ---- one mocked run -------------------------------------------------------------------
const SDK = 0x7100000000n;
const OFF = {
    fopen: 0x56de90n,
    fwrite: 0x646770n,
    fread: 0x5970e0n,
    fclose: 0x595b00n,
    mkdir: 0x094be0n
};

async function run(opts = {}) {
    const seed = seedFS();
    const fsMap = snapshot(seed);
    const dirs = new Set();
    let commitCount = 0;
    const logLines = [];

    // native memory (bump allocator, live-allocation tracking)
    const NAT = 32 * 1024 * 1024;
    const mem = new Uint8Array(NAT);
    const live = new Set();
    let bump = 0x1000n;

    function mallocRaw(n) {
        const a = bump;

        bump += BigInt(Math.ceil(Number(n) / 16) * 16 + 16);

        if (bump > BigInt(NAT)) {
            throw new Error("mock: native mem exhausted");
        }

        live.add(a);

        return a;
    }

    function readNativeString(addr) {
        let s = "";

        for (;;) {
            const b = Number(mem[Number(addr)]);

            if (b === 0) {
                break;
            }

            s += String.fromCharCode(b);
            addr += 1n;
        }

        return s;
    }

    // file handles
    const openFiles = new Map();
    let fhCounter = 0;

    function call_rop(addr, ...args) {
        const off = addr - SDK;

        if (off === OFF.fopen) {
            const p = readNativeString(args[0]);
            const mode = readNativeString(args[1]);

            if (mode === "wb") {
                fsMap.set(p, new Uint8Array(0));

                const h = ++fhCounter;

                openFiles.set(h, {path: p, pos: 0});

                return BigInt(h);
            }

            if (mode === "rb") {
                if (!fsMap.has(p)) {
                    return 0n;
                }

                const h = ++fhCounter;

                openFiles.set(h, {path: p, pos: 0});

                return BigInt(h);
            }

            throw new Error("mock: unexpected fopen mode " + mode);
        }

        if (off === OFF.fwrite) {
            const fh = openFiles.get(Number(args[3]));

            if (!fh) {
                throw new Error("mock: fwrite on unknown handle");
            }

            const total = Number(args[1]) * Number(args[2]);
            let cur = fsMap.get(fh.path);

            if (!cur) {
                cur = new Uint8Array(0);
                fsMap.set(fh.path, cur);
            }

            const need = fh.pos + total;

            if (need > cur.length) {
                const grown = new Uint8Array(need);

                grown.set(cur);
                fsMap.set(fh.path, grown);
                cur = grown;
            }

            cur.set(mem.subarray(Number(args[0]), Number(args[0]) + total), fh.pos);
            fh.pos += total;

            return BigInt(total);
        }

        if (off === OFF.fread) {
            const fh = openFiles.get(Number(args[3]));

            if (!fh) {
                throw new Error("mock: fread on unknown handle");
            }

            const cur = fsMap.get(fh.path) || new Uint8Array(0);
            const want = Number(args[1]) * Number(args[2]);
            const n = Math.min(want, cur.length - fh.pos);

            if (n <= 0) {
                return 0n;
            }

            mem.set(cur.subarray(fh.pos, fh.pos + n), Number(args[0]));
            fh.pos += n;

            return BigInt(n);
        }

        if (off === OFF.fclose) {
            openFiles.delete(Number(args[0]));

            return 0n;
        }

        if (off === OFF.mkdir) {
            dirs.add(readNativeString(args[0]));

            return 0n;
        }

        throw new Error("mock: unexpected call_rop offset 0x" + off.toString(16));
    }

    // wire stream
    const wire = Buffer.from(opts.wire || goodWire(opts));
    let wirePos = 0;

    // sockets + fd tracking
    let fdCounter = 100;
    let acceptTriesLeft = opts.acceptFails || 0;
    const closeAttempts = [];
    let closeThrows = 0;

    const ctx = {
        sdk_base: SDK,
        AF_INET: 2,
        SOCK_STREAM: 1,
        SOL_SOCKET: 0xffff,
        SO_REUSEADDR: 4,

        // memory
        malloc: n => mallocRaw(n),
        free: a => {
            live.delete(a);
        },
        alloc_string: str => {
            const bytes = Buffer.from(String(str), "utf8");
            const a = mallocRaw(bytes.length + 1);

            mem.set(bytes, Number(a));
            mem[Number(a) + bytes.length] = 0;

            return a;
        },
        read8: a => BigInt(mem[Number(a)]),
        write8: (a, v) => {
            mem[Number(a)] = Number(v) & 0xff;
        },
        write16: (a, v) => {
            const o = Number(a);
            const x = BigInt.asUintN(16, BigInt(v));

            mem[o] = Number(x & 0xffn);
            mem[o + 1] = Number((x >> 8n) & 0xffn);
        },
        write32: (a, v) => {
            const o = Number(a);
            const x = BigInt.asUintN(32, BigInt(v));

            for (let i = 0; i < 4; i++) {
                mem[o + i] = Number((x >> BigInt(8 * i)) & 0xffn);
            }
        },
        read64: a => {
            const o = Number(a);
            let v = 0n;

            for (let i = 7; i >= 0; i--) {
                v = (v << 8n) | BigInt(mem[o + i]);
            }

            return v;
        },

        // ROP dispatch
        call_rop,

        // sockets
        socket: () => BigInt(++fdCounter),
        bind: () => opts.bindFails ? -1n : 0n,
        listen: () => 0n,
        accept: () => {
            if (acceptTriesLeft > 0) {
                acceptTriesLeft--;

                return -1n;
            }

            return BigInt(++fdCounter);
        },
        recv: (fd, buf, len) => {
            const n = Math.min(Number(len), wire.length - wirePos);

            if (n <= 0) {
                return 0n;
            }

            mem.set(wire.subarray(wirePos, wirePos + n), Number(buf));
            wirePos += n;

            return BigInt(n);
        },
        close: fd => {
            closeAttempts.push(Number(fd));

            if (closeThrows > 0) {
                closeThrows--;
                throw new Error("mock: close(" + Number(fd) + ") failed");
            }

            return 0n;
        },
        setsockopt: () => 0n,
        sleep: async () => {},

        // runner helpers the deploy script relies on
        bytes_to_string: bytes => {
            let binary = "";

            for (let i = 0; i < bytes.length; i++) {
                binary += String.fromCharCode(bytes[i]);
            }

            return binary;
        },
        log: async msg => {
            logLines.push(String(msg));
        },
        toHex: num => "0x" + BigInt(num).toString(16).padStart(16, "0"),
        delete_file: p => {
            fsMap.delete(p);

            return 0n;
        },
        commitSaveData: () => {
            commitCount++;

            return 0n;
        }
    };

    if (opts.throwOnFirstClose) {
        closeThrows = 1;
    }

    let src = deploySrc;

    if (opts.publish === false) {
        const pat = "const PUBLISH = true;";

        assert.equal(src.split(pat).length - 1, 1, "PUBLISH pattern not unique");
        src = src.replace(pat, "const PUBLISH = false;");
    }

    const script = new vm.Script(src, {filename: "persist-deploy-under-test.js"});
    const context = vm.createContext(ctx);

    await script.runInContext(context);

    return {fsMap, dirs, commitCount, logLines, seed, live, closeAttempts};
}

// ---- assertions ------------------------------------------------------------------------
function expectUntouched(r, label) {
    assert.ok(fsEquals(r.fsMap, r.seed), label + ": FS changed from seed");
    assert.equal(r.commitCount, 0, label + ": committed anyway");
    assert.ok(!r.logLines.some(l => l.includes("writing ")), label + ": writes started");
    assert.ok(r.logLines.some(l => l.includes("DEPLOY ERROR")), label + ": no DEPLOY ERROR");
}

{
    // T1: happy path (re-stage over the seeded old files)
    const r = await run({publish: true});
    const expected = new Map([
        [SAVE_MAIN, mainFix],
        [SAVE_CORE, coreFix],
        [SAVE_PERSIST, Buffer.from(persistFixtureText(), "utf8")],
        [SAVE_MANIFEST, manifestFix]
    ]);

    assert.ok(fsEquals(r.fsMap, expected), "T1: final FS state not exact");
    assert.ok(!r.fsMap.has(SAVE_LOCK), "T1: lock not deleted");
    assert.equal(r.commitCount, 1, "T1: commits != 1");
    assert.ok(r.dirs.has(BASE + "subpacks/kaihen/hbui/"), "T1: hbui dir missing");
    assert.ok(r.dirs.has(BASE + "subpacks/net/"), "T1: net dir missing");

    const iMain = r.logLines.findIndex(l => l.includes("writing " + SAVE_MAIN));
    const iCore = r.logLines.findIndex(l => l.includes("writing " + SAVE_CORE));
    const iPersist = r.logLines.findIndex(l => l.includes("writing " + SAVE_PERSIST));
    const iMan = r.logLines.findIndex(l => l.includes("writing " + SAVE_MANIFEST));

    assert.ok(iMain >= 0 && iCore > iMain && iPersist > iCore && iMan > iPersist,
              "T1: write order not data-first/manifest-last");
    assert.ok(r.logLines.some(l => l.includes("validate: candidate set OK")),
              "T1: validation log missing");
    assert.equal(r.logLines.filter(l => l.includes("written + read-back verified")).length, 4,
                 "T1: read-back verifications != 4");
    assert.ok(r.logLines.some(l => l.includes("=== committed")), "T1: commit log missing");
    assert.ok(!r.logLines.some(l => l.includes("DEPLOY ERROR")), "T1: unexpected error");
    assert.equal(r.live.size, 0, "T1: native allocations leaked: " + r.live.size);
    assert.equal(r.closeAttempts.length, 2, "T1: expected 2 fd closes");
}

{
    // T2: core.js size mismatch (receiver gate, before any storage)
    const r = await run({
        wire: goodWire({core: Buffer.concat([coreFix, Buffer.from([0x00])])}),
        publish: true
    });

    expectUntouched(r, "T2 size-mismatch");
    assert.ok(r.logLines.some(l => l.includes("size mismatch") && l.includes("core.js")),
              "T2: error does not name the size mismatch");
}

{
    // T3: unexpected path (allowlist gate)
    const r = await run({
        wire: buildWire([...allFiles(), {save: "user0:/evil.txt", data: Buffer.from("x")}]),
        publish: true
    });

    expectUntouched(r, "T3 unexpected-path");
    assert.ok(r.logLines.some(l => l.includes("unexpected path")),
              "T3: error does not name the unexpected path");
}

{
    // T4: core.js marker missing (same size, validate gate)
    const noMarker = Buffer.from(coreFix.toString("ascii").split(CHAIN_MARKER).join("x".repeat(CHAIN_MARKER.length)), "ascii");

    assert.equal(noMarker.length, coreFix.length);

    const r = await run({wire: goodWire({core: noMarker}), publish: true});

    expectUntouched(r, "T4 marker-missing");
    assert.ok(r.logLines.some(l => l.includes("marker missing")),
              "T4: error does not name the marker");
}

{
    // T5: persist.json fingerprint mismatch (same size, validate gate)
    const broken = persistFixtureText({
        part1: {bytes: CORE_SIZE, sha256: "ff".repeat(32)}
    });
    const r = await run({wire: goodWire({persist: Buffer.from(broken, "utf8")}), publish: true});

    expectUntouched(r, "T5 fingerprint");
    assert.ok(r.logLines.some(l => l.includes("part1 fingerprint mismatch")),
              "T5: error does not name the fingerprint");
}

{
    // T6: manifest not JSON (size-padded to pass the size gate)
    const broken = Buffer.from("{ not json at all".padEnd(manifestFix.length, " "), "utf8");
    const r = await run({wire: goodWire({manifest: broken}), publish: true});

    expectUntouched(r, "T6 broken-json");
    assert.ok(r.logLines.some(l => l.includes("not valid JSON")),
              "T6: error does not name the invalid JSON");
}

{
    // T7: manifest wrong tiers (same-length surgery keeps the size gate happy)
    const manText = manifestFix.toString("utf8");
    const swapped = manText
        .replace("\"memory_tier\": 0", "\"memory_tier\": X")
        .replace("\"memory_tier\": 1", "\"memory_tier\": 0")
        .replace("\"memory_tier\": X", "\"memory_tier\": 1");

    assert.equal(swapped.length, manText.length, "T7: surgery changed length");

    const r = await run({wire: goodWire({manifest: Buffer.from(swapped, "utf8")}), publish: true});

    expectUntouched(r, "T7 wrong-tiers");
    assert.ok(r.logLines.some(l => l.includes("wrong tier")),
              "T7: error does not name the wrong tier");
}

{
    // T8: dry-run (PUBLISH=false) -> validated, zero writes, no commit
    const r = await run({publish: false});

    assert.ok(fsEquals(r.fsMap, r.seed), "T8: dry-run touched the FS");
    assert.equal(r.commitCount, 0, "T8: dry-run committed");
    assert.ok(r.logLines.some(l => l.includes("DRY RUN")), "T8: DRY RUN log missing");
    assert.ok(r.logLines.some(l => l.includes("validate: candidate set OK")),
              "T8: candidate not validated");
    assert.ok(!r.logLines.some(l => l.includes("writing ")), "T8: writes started");
    assert.equal(r.live.size, 0, "T8: native allocations leaked");
}

{
    // T9: candidate missing (persist.json never streamed)
    const files = allFiles().filter(f => f.save !== SAVE_PERSIST);
    const r = await run({wire: buildWire(files), publish: true});

    expectUntouched(r, "T9 missing-candidate");
    assert.ok(r.logLines.some(l => l.includes("missing candidate")),
              "T9: error does not name the missing candidate");
}

{
    // T10: duplicate path (single-delivery gate)
    const r = await run({
        wire: buildWire([...allFiles(), {save: SAVE_MAIN, data: mainFix}]),
        publish: true
    });

    expectUntouched(r, "T10 duplicate");
    assert.ok(r.logLines.some(l => l.includes("duplicate file")),
              "T10: error does not name the duplicate");
}

{
    // T11: main.js cross-check string missing (validate gate)
    const noCross = Buffer.from(padTo("// " + MAIN_MARKER + " fixture\n// no cross-check\n", MAIN_SIZE), "ascii");
    const r = await run({wire: goodWire({main: noCross}), publish: true});

    expectUntouched(r, "T11 cross-check");
    assert.ok(r.logLines.some(l => l.includes("cross-check failed")),
              "T11: error does not name the cross-check");
}

{
    // T12: the first fd close throws -> the other fd still closes (hardening)
    const r = await run({publish: true, throwOnFirstClose: true});

    assert.equal(r.closeAttempts.length, 2, "T12: second close skipped after first threw");
    assert.equal(r.commitCount, 1, "T12: commit lost");
    assert.ok(!r.logLines.some(l => l.includes("DEPLOY ERROR")),
              "T12: close throw escalated to a deploy error");
}

{
    // T13: accept needs two retries -> the deploy still completes
    const r = await run({publish: true, acceptFails: 2});

    assert.ok(r.logLines.some(l => l.includes("accept retry")), "T13: retry not logged");
    assert.equal(r.commitCount, 1, "T13: deploy did not complete");
    assert.ok(!r.logLines.some(l => l.includes("DEPLOY ERROR")), "T13: unexpected error");
}

{
    // T14: bind fails -> DEPLOY ERROR, FS untouched, no crash in the finally
    const r = await run({publish: true, bindFails: true});

    expectUntouched(r, "T14 bind-fail");
    assert.ok(r.logLines.some(l => l.includes("Bind failed")),
              "T14: error does not name the bind failure");
    assert.equal(r.live.size, 0, "T14: native allocations leaked");
}

console.log("persist deploy scenarios ok (14/14)");