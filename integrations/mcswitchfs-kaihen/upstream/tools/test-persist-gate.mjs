/*
 * Offline logic bench for the save-first gate. Builds the upgraded runner
 * from an inline fixture (buildUpgradedMain), extracts the gate block
 * verbatim, and runs it in a vm with mocked ROP primitives (fopen/fread/
 * fclose, malloc, read8, alloc_string, log, remote_js_loader). The mocked
 * fread copies real fixture bytes, so the gate's read loop, size check,
 * marker check and bytes_to_string round-trip all run on real data — only
 * the syscall layer is faked.
 *
 *   G1 valid core (exact size + marker) + marker file -> on-device mode:
 *      core evals, listener NOT started, info line logged
 *   G2 core missing                     -> listener mode
 *   G3 core too small                   -> listener mode
 *   G4 core too large                   -> listener mode (oversize detected)
 *   G5 exact size, chain marker missing -> listener mode
 *   G6 fread throws                     -> listener mode (gate catch)
 *   G7 marker file missing              -> core still evals (best effort)
 *   G8 marker file not JSON             -> core still evals (best effort)
 */

import assert from "node:assert/strict";
import vm from "node:vm";

import {buildUpgradedMain, SAVE_CORE, SAVE_PERSIST} from "./persist-build.mjs";
import {CHAIN_MARKER} from "./overlay.mjs";

const RUNNER_FIXTURE = [
    "async function remote_js_loader() {",
    "    // listener body - must stay untouched",
    "}",
    "",
    "async function bedropMain() {",
    "    try {",
    "        await log(\"starting\");",
    "        remote_js_loader();",
    "        await log(\"after\");",
    "    } catch (e) {",
    "        await log(\"EXCEPTION: \" + e.message);",
    "    }",
    "}"
].join("\r\n") + "\r\n";

const CORE_BYTES = 512;

const built = buildUpgradedMain(RUNNER_FIXTURE, {
    part1Bytes: CORE_BYTES,
    marker: CHAIN_MARKER
});

// ---- extract the gate verbatim from the spliced output --------------------------
const GATE_START = "// ==== save-first gate";
const GATE_END = "// ==== end save-first gate ====";
const startIdx = built.text.indexOf(GATE_START);
const endIdx = built.text.indexOf(GATE_END);

assert.ok(startIdx >= 0, "gate start marker missing");
assert.ok(endIdx > startIdx, "gate end marker missing");

const gate = built.text.slice(startIdx, endIdx + GATE_END.length);

// the expected size must come from the gate itself (stays in sync with the build)
const sizeMatch = gate.match(/SAVE_FIRST_EXPECTED_BYTES = (\d+)/);

assert.ok(sizeMatch, "SAVE_FIRST_EXPECTED_BYTES not found in gate");
assert.equal(Number(sizeMatch[1]), CORE_BYTES);

const EXPECTED = Number(sizeMatch[1]);

// ---- fixture content generators ---------------------------------------------------
function makeCoreFile(size, withMarker) {
    const head = "(async()=>{globalThis.__CORE_RAN__=(globalThis.__CORE_RAN__||0)+1})();" +
        (withMarker ? " // " + CHAIN_MARKER : "");

    if (head.length > size) {
        throw new Error("generator content exceeds target size");
    }

    return Buffer.from(head + " ".repeat(size - head.length), "ascii");
}

const MARKER_FILE = Buffer.from(JSON.stringify({
    format: "mcs-switchfs-kaihen-persist/1",
    payloadVersion: 6,
    part1: {file: "core.js", bytes: CORE_BYTES, sha256: "ab".repeat(32), marker: CHAIN_MARKER}
}), "ascii");

// ---- one mocked run -----------------------------------------------------------------
const MEM_BASE = 0x7f0000000000n;
const SDK = 0x7100000000n;
const OFF = {fopen: 0x56de90n, fread: 0x5970e0n, fclose: 0x595b00n};

async function runScenario(files, opts = {}) {
    const logLines = [];
    let listenerStarted = 0;

    const strings = new Map();
    let strNext = 0x1000n;
    const mem = new Uint8Array(0x100000);
    let openFile = null;
    let readPos = 0;

    function call_rop(addr, a1, a2, a3) {
        const off = addr - SDK;

        if (off === OFF.fopen) {
            const p = strings.get(a1);
            const mode = strings.get(a2);

            if (mode === "rb" && files[p]) {
                openFile = files[p];
                readPos = 0;

                return 0xF11En;
            }

            openFile = null;

            return 0n;
        }

        if (off === OFF.fread) {
            if (opts.failFread) {
                throw new Error("mock fread crash");
            }

            const chunk = Number(a3);
            const dest = Number(a1 - MEM_BASE);
            let n = 0;

            while (n < chunk && openFile && readPos < openFile.length) {
                mem[dest + n] = openFile[readPos];
                n++;
                readPos++;
            }

            return BigInt(n);
        }

        if (off === OFF.fclose) {
            openFile = null;

            return 0n;
        }

        throw new Error("unexpected call_rop target: 0x" + addr.toString(16));
    }

    const ctx = {
        sdk_base: SDK,
        log: async msg => {
            logLines.push(String(msg));
        },
        remote_js_loader: () => {
            listenerStarted++;
        },
        alloc_string: s => {
            const a = strNext;

            strNext += 0x100n;
            strings.set(a, String(s));

            return a;
        },
        free: () => {},
        malloc: () => MEM_BASE,
        read8: addr => BigInt(mem[Number(addr - MEM_BASE)]),
        call_rop,
        bytes_to_string: bytes => {
            let binary = "";

            for (let i = 0; i < bytes.length; i++) {
                binary += String.fromCharCode(bytes[i]);
            }

            return binary;
        }
    };

    const script = new vm.Script("(async function(){\n" + gate + "\n})()",
                                 {filename: "gate-under-test.js"});
    const context = vm.createContext(ctx);

    await script.runInContext(context);

    return {
        logLines,
        listenerStarted,
        coreRan: ctx.__CORE_RAN__ || 0
    };
}

// ---- scenarios ------------------------------------------------------------------------
{
    // G1: valid core + valid marker -> on-device mode
    const r = await runScenario({
        [SAVE_CORE]: makeCoreFile(EXPECTED, true),
        [SAVE_PERSIST]: MARKER_FILE
    });

    assert.equal(r.coreRan, 1, "G1: core did not run");
    assert.equal(r.listenerStarted, 0, "G1: listener started anyway");
    assert.ok(r.logLines.some(l => l.includes("validated")), "G1: validated log missing");
    assert.ok(r.logLines.some(l => l.includes("executed")), "G1: executed log missing");
    assert.ok(r.logLines.some(l => l.includes("persist: MCSwitchFS-kaiHEN v")),
              "G1: marker info line missing");
}

{
    // G2: core missing -> listener mode
    const r = await runScenario({
        [SAVE_CORE]: null,
        [SAVE_PERSIST]: MARKER_FILE
    });

    assert.equal(r.coreRan, 0);
    assert.equal(r.listenerStarted, 1);
    assert.ok(r.logLines.some(l => l.includes("(missing)") && l.includes("listener mode")),
              "G2: missing-mode log missing");
}

{
    // G3: core too small -> listener mode
    const r = await runScenario({
        [SAVE_CORE]: makeCoreFile(100, true),
        [SAVE_PERSIST]: MARKER_FILE
    });

    assert.equal(r.coreRan, 0);
    assert.equal(r.listenerStarted, 1);
    assert.ok(r.logLines.some(l => l.includes("(100 B)") && l.includes("listener mode")),
              "G3: small-file log missing");
}

{
    // G4: core too large -> oversize detected, listener mode
    const r = await runScenario({
        [SAVE_CORE]: makeCoreFile(EXPECTED + 50, true),
        [SAVE_PERSIST]: MARKER_FILE
    });

    assert.equal(r.coreRan, 0);
    assert.equal(r.listenerStarted, 1);
    assert.ok(r.logLines.some(l => l.includes("(" + (EXPECTED + 1) + " B)")),
              "G4: oversize log missing");
}

{
    // G5: exact size, chain marker missing -> listener mode
    const r = await runScenario({
        [SAVE_CORE]: makeCoreFile(EXPECTED, false),
        [SAVE_PERSIST]: MARKER_FILE
    });

    assert.equal(r.coreRan, 0);
    assert.equal(r.listenerStarted, 1);
    assert.ok(r.logLines.some(l => l.includes("marker missing")), "G5: marker log missing");
}

{
    // G6: fread throws -> gate catch -> listener mode
    const r = await runScenario({
        [SAVE_CORE]: makeCoreFile(EXPECTED, true),
        [SAVE_PERSIST]: MARKER_FILE
    }, {failFread: true});

    assert.equal(r.coreRan, 0);
    assert.equal(r.listenerStarted, 1);
    assert.ok(r.logLines.some(l => l.includes("gate error")), "G6: gate-error log missing");
}

{
    // G7: marker file missing -> informational only, core still runs
    const r = await runScenario({
        [SAVE_CORE]: makeCoreFile(EXPECTED, true),
        [SAVE_PERSIST]: null
    });

    assert.equal(r.coreRan, 1, "G7: missing marker blocked the core");
    assert.equal(r.listenerStarted, 0);
}

{
    // G8: marker file not JSON -> informational only, core still runs
    const r = await runScenario({
        [SAVE_CORE]: makeCoreFile(EXPECTED, true),
        [SAVE_PERSIST]: Buffer.from("{ not json", "ascii")
    });

    assert.equal(r.coreRan, 1, "G8: broken marker blocked the core");
    assert.equal(r.listenerStarted, 0);
}

console.log("persist gate scenarios ok (8/8)");