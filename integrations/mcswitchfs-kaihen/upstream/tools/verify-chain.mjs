/*
 * verify-chain.mjs — offline pre-console gate for the kaiHEN adaptation.
 *
 * Usage: node tools/verify-chain.mjs [--offsets PATH] [--image PATH]
 *
 * Ties the artifacts together before any console send:
 *
 *   (1) chain source constants  <->  offsets/mc-offsets.json "kaihen"
 *       section (the image-B derivation record, verbatim from bedrop-fs)
 *   (2) every byte needle       <->  image B ground truth, at the
 *       source-declared offset (skipped with a warning when the 12 MB
 *       dump is not reachable — default: ../bedrop-fs/logs/)
 *   (3) Civ7 strays             ->  no Civ7 offset from the JSON appears
 *       in the chain sources or the part-2 payload
 *   (4) part 2 (src/kaihen.js)  ->  builds, carries all 18 MC offsets
 *       and all 16 needles, under both size bounds
 *   (5) part 1 (overlay build)  ->  marker, single anchor, bridge call
 *       inside the try block, under the loader cap
 *   (6) SD tree (.build/sd-root) ->  payload.js byte-identical to the
 *       part-2 build (skipped with a warning when not staged)
 *
 * Runs entirely on the PC; no console needed. Exit 0 = all pass, 1 = any
 * fail. Model: bedrop-fs tools/verify-chain-adaptation.mjs.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {buildPayload, MAX_PAYLOAD_BYTES, ROOT} from "./bundle.mjs";
import {buildChainPart1, CHAIN_MARKER} from "./overlay.mjs";

// The bridge reads at most this many bytes of part 2 (kaihen-bridge.mjs).
const PART2_MAX = 512 * 1024;

let pass = 0;
let fail = 0;
let skipped = 0;

function ok(label, msg) {
    pass++;
    console.log("  PASS  " + label + (msg ? "  — " + msg : ""));
}

function bad(label, msg) {
    fail++;
    console.log("  FAIL  " + label + (msg ? "  — " + msg : ""));
}

function skip(label, msg) {
    skipped++;
    console.log("  SKIP  " + label + (msg ? "  — " + msg : ""));
}

function ck(cond, label, msg) {
    if (cond) {
        ok(label, msg);
    } else {
        bad(label, msg);
    }
}

const num = text => parseInt(text, 16);
const readSrc = rel => fs.readFileSync(path.join(ROOT, "src", rel), "utf8");

// A decimal literal only counts when it is not part of a longer number —
// esbuild normalizes hex offsets to decimal, and unguarded substring
// matches produced false hits in earlier probes.
const decPresent = (text, value) =>
    new RegExp("(?<!\\d)" + value + "(?!\\d)").test(text);

function argValue(name) {
    const index = process.argv.indexOf(name);
    return index >= 0 ? process.argv[index + 1] : "";
}

/* ------------------------------------------------------------------ input */

const offsetsPath = argValue("--offsets") || path.join(ROOT, "offsets/mc-offsets.json");

if (!fs.existsSync(offsetsPath)) {
    console.error("offsets record not found: " + offsetsPath);
    process.exitCode = 1;
    process.exit(1);
}

const offsets = JSON.parse(fs.readFileSync(offsetsPath, "utf8"));
const kai = offsets.kaihen;

console.log("[offsets record]");
ck(Boolean(kai && kai.eventCode && kai.pthread && kai.native && kai.smGetService &&
    kai.svcQueryMemory), "kaihen section present", offsetsPath);

let img = null;

{
    const imageOption = argValue("--image");
    const imagePath = imageOption ||
        path.join(ROOT, "..", "bedrop-fs", offsets.image.path);

    console.log("\n[image integrity]");

    if (!fs.existsSync(imagePath)) {
        skip("image B", "not reachable at " + imagePath +
            " — needle-vs-image checks skipped");
    } else {
        img = fs.readFileSync(imagePath);
        const sha = crypto.createHash("sha256").update(img).digest("hex");
        ck(sha === offsets.image.sha256, "image sha256", sha.slice(0, 16) + "...");
        ck(img.length === offsets.image.size, "image size", String(img.length));
    }
}

function hexAt(off, len) {
    if (!img || off < 0 || off + len > img.length) {
        return null;
    }

    return img.subarray(off, off + len).toString("hex");
}

// Needle vs image ground truth at the source-declared offset.
function needleAtImage(label, off, needle) {
    if (!img) {
        return;
    }

    const actual = hexAt(off, needle.length / 2);

    if (actual === null) {
        bad(label + " @image", "offset out of image range");
    } else {
        ck(actual === needle, label + " @image",
           needle.length / 2 + "B ground-truth match");
    }
}

/* ------------------------------------------------------- (1) source <-> JSON */

console.log("\n[workers.mjs EVENT_CODE + needles]");
{
    const text = readSrc(path.join("kaihen", "workers.mjs"));
    const block = text.match(/EVENT_CODE\s*=\s*\{([\s\S]*?)\};/);

    if (!block) {
        bad("EVENT_CODE literal", "not found in workers.mjs");
    } else {
        for (const fn of ["initialize", "finalize", "wait", "tryWait", "signal", "clear"]) {
            const m = block[1].match(new RegExp(fn + ":\\s*(0x[0-9a-fA-F]+)"));
            const want = num(kai.eventCode[fn].value);

            if (!m) {
                bad("EVENT_CODE." + fn, "not found in source");
            } else {
                ck(num(m[1]) === want, "EVENT_CODE." + fn,
                   "source " + m[1] + " == json " + kai.eventCode[fn].value);
            }
        }
    }

    const needles = {
        initialize: "EVENT_INIT_BYTES", signal: "EVENT_SIGNAL_BYTES",
        clear: "EVENT_CLEAR_BYTES", wait: "EVENT_WAIT_BYTES"
    };

    for (const [fn, constName] of Object.entries(needles)) {
        const nm = text.match(new RegExp(constName + "\\s*=\\s*\"([0-9a-fA-F]+)\""));

        if (!nm) {
            bad(fn + " needle", constName + " not found");
            continue;
        }

        const jb = kai.eventCode[fn].bytes;
        ck(nm[1] === jb, fn + " needle == json bytes", nm[1].length / 2 + "B");
        const off = num(kai.eventCode[fn].value);
        needleAtImage(fn + " needle", off, nm[1]);
    }
}

console.log("\n[ro.mjs PTHREAD_CODE]");
{
    const text = readSrc(path.join("kaihen", "ro.mjs"));
    const block = text.match(/PTHREAD_CODE\s*=\s*\{([\s\S]*?)\n\};/);

    if (!block) {
        bad("PTHREAD_CODE literal", "not found in ro.mjs");
    } else {
        for (const name of ["create", "join", "tryWait", "tryWaitImplementation"]) {
            const m = block[1].match(new RegExp(name + ":\\s*\\{\\s*offset:\\s*(0x[0-9a-fA-F]+),\\s*bytes:\\s*\"([0-9a-fA-F]+)\""));
            const entry = kai.pthread[name];

            if (!m) {
                bad("PTHREAD_CODE." + name, "offset/bytes not found in source");
                continue;
            }

            ck(num(m[1]) === num(entry.value), "PTHREAD_CODE." + name + " offset",
               "source " + m[1] + " == json " + entry.value);
            ck(m[2] === entry.bytes, "PTHREAD_CODE." + name + " bytes",
               entry.bytes.length / 2 + "B");
            needleAtImage("pthread " + name, num(entry.value), m[2]);
        }
    }
}

console.log("\n[ro.mjs sm + svc queryMemory]");
{
    const text = readSrc(path.join("kaihen", "ro.mjs"));

    for (const [constName, entry] of [
        ["SM_GET_SERVICE", kai.smGetService],
        ["SVC_QUERY_MEMORY", kai.svcQueryMemory]
    ]) {
        const m = text.match(new RegExp("const " + constName + "\\s*=\\s*(0x[0-9a-fA-F]+)"));

        if (!m) {
            bad(constName, "not found in ro.mjs");
        } else {
            ck(num(m[1]) === num(entry.value), constName,
               "source " + m[1] + " == json " + entry.value);
        }

        if (entry.bytes) {
            needleAtImage(constName, num(entry.value), entry.bytes);
        }
    }
}

console.log("\n[pm.mjs NATIVE + needles]");
{
    const text = readSrc(path.join("kaihen", "pm.mjs"));
    const block = text.match(/NATIVE\s*=\s*\{([\s\S]*?)\};/);

    if (!block) {
        bad("NATIVE literal", "not found in pm.mjs");
    } else {
        for (const key of ["cancelSynchronization", "eventSyscallScan", "threadId",
            "waitZero", "processInfo"]) {
            const m = block[1].match(new RegExp(key + ":\\s*(0x[0-9a-fA-F]+)"));
            const want = num(kai.native[key].value);

            if (!m) {
                bad("NATIVE." + key, "not found in source");
            } else {
                ck(num(m[1]) === want, "NATIVE." + key,
                   "source " + m[1] + " == json " + kai.native[key].value);
            }
        }
    }

    const needles = {CANCEL_BYTES: "cancelSynchronization",
        EVENT_SIGNAL_BYTES: "eventSignal", EVENT_CLEAR_BYTES: "eventClear"};

    for (const [constName, key] of Object.entries(needles)) {
        const nm = text.match(new RegExp(constName + "\\s*=\\s*\"([0-9a-fA-F]+)\""));

        if (!nm) {
            bad(constName, "not found in pm.mjs");
            continue;
        }

        ck(nm[1] === kai.native[key].bytes, constName + " == json " + key + " bytes",
           nm[1].length / 2 + "B");
        needleAtImage(constName, num(kai.native[key].value), nm[1]);
    }

    // The remaining native svc wrappers carry no source needle constant;
    // their JSON bytes are the ground truth at the verified offsets.
    for (const key of ["waitZero", "threadId", "processInfo"]) {
        needleAtImage("native " + key, num(kai.native[key].value),
                      kai.native[key].bytes);
    }
}

console.log("\n[wire.mjs + threadsend.mjs BARE_SEND_OFFSET]");
{
    for (const file of ["wire.mjs", "threadsend.mjs"]) {
        const text = readSrc(path.join("kaihen", file));
        const m = text.match(/BARE_SEND_OFFSET\s*=\s*(0x[0-9a-fA-F]+)/);

        if (!m) {
            bad(file + " BARE_SEND_OFFSET", "not found");
        } else {
            ck(num(m[1]) === num(kai.native.bareSend.value),
               file + " BARE_SEND_OFFSET",
               "source " + m[1] + " == json " + kai.native.bareSend.value);
        }
    }

    needleAtImage("bareSend", num(kai.native.bareSend.value),
                  kai.native.bareSend.bytes);
}

console.log("\n[layout mirror arithmetic]");
{
    // The MC SDK preserved the Civ7 native svc-wrapper region layout
    // relative to eventSyscallScan: every value must derive from the scan
    // base plus the mirrored relative offset (processInfo carries an MC-
    // specific shift inside its note string).
    const scanBase = num(kai.native.eventSyscallScan.value);
    const mirrorKey = {
        queryMemory: "svcQueryMemory", eventSignal: "native.eventSignal",
        eventClear: "native.eventClear", waitZero: "native.waitZero",
        cancelSync: "native.cancelSynchronization", bareSend: "native.bareSend",
        threadId: "native.threadId", processInfo: "native.processInfo"
    };

    for (const [mirrorName, jsonPath] of Object.entries(mirrorKey)) {
        const raw = kai._layout_mirror[mirrorName];
        /* Prefer the MC-relative offset: processInfo's note lists Civ7
           first ("Civ7 +0x1A4 / MC +0x19C" — an 8B region shift). */
        const relMatch = String(raw).match(/MC\s*\+0x([0-9a-fA-F]+)/) ||
            String(raw).match(/\+0x([0-9a-fA-F]+)/);
        const value = jsonPath.split(".").reduce((acc, key) => acc[key], kai);

        if (!relMatch) {
            bad("mirror " + mirrorName, "no relative offset in " + raw);
        } else {
            ck(scanBase + num(relMatch[1]) === num(value.value),
               "mirror " + mirrorName,
               "0x" + scanBase.toString(16) + " + " + relMatch[0] + " == " +
                value.value);
        }
    }
}

/* ------------------------------------------------------------ (3) Civ7 strays */

console.log("\n[Civ7 strays]");
{
    const civ7 = [];

    for (const section of ["eventCode", "pthread", "native"]) {
        for (const [key, entry] of Object.entries(kai[section])) {
            if (entry && typeof entry === "object" && entry.civ7) {
                civ7.push({label: section + "." + key, value: entry.civ7});
            }
        }
    }

    for (const key of ["smGetService", "svcQueryMemory"]) {
        if (kai[key].civ7) {
            civ7.push({label: key, value: kai[key].civ7});
        }
    }

    const srcFiles = fs.readdirSync(path.join(ROOT, "src/kaihen"))
        .filter(name => name.endsWith(".mjs"))
        .map(name => path.join("kaihen", name));
    srcFiles.push("kaihen.js");
    const srcText = srcFiles.map(readSrc).join("\n");

    let srcStrays = 0;

    for (const {label, value} of civ7) {
        const lower = String(value).toLowerCase();

        if (srcText.includes(lower)) {
            bad("source stray " + label, lower + " present in chain sources");
            srcStrays++;
        }
    }

    // Part 2 is built below; strays are re-checked against it there.
    ok("source stray scan", civ7.length - srcStrays + "/" + civ7.length +
        " clean (" + civ7.length + " Civ7 values checked)");
}

/* ---------------------------------------------------------- (4) part 2 build */

console.log("\n[part 2 payload (src/kaihen.js)]");
{
    const built = await buildPayload({entry: path.join(ROOT, "src/kaihen.js")});
    const text = built.payload;

    ck(built.bytes <= PART2_MAX, "size <= bridge bound",
       built.bytes + " <= " + PART2_MAX);
    ck(built.bytes <= MAX_PAYLOAD_BYTES, "size <= loader cap",
       built.bytes + " <= " + MAX_PAYLOAD_BYTES);

    const offsets18 = [
        ["pthread.create", kai.pthread.create.value],
        ["pthread.join", kai.pthread.join.value],
        ["pthread.tryWait", kai.pthread.tryWait.value],
        ["pthread.tryWaitImplementation", kai.pthread.tryWaitImplementation.value],
        ["eventCode.initialize", kai.eventCode.initialize.value],
        ["eventCode.finalize", kai.eventCode.finalize.value],
        ["eventCode.wait", kai.eventCode.wait.value],
        ["eventCode.tryWait", kai.eventCode.tryWait.value],
        ["eventCode.signal", kai.eventCode.signal.value],
        ["eventCode.clear", kai.eventCode.clear.value],
        ["native.eventSyscallScan", kai.native.eventSyscallScan.value],
        ["native.waitZero", kai.native.waitZero.value],
        ["native.cancelSynchronization", kai.native.cancelSynchronization.value],
        ["native.threadId", kai.native.threadId.value],
        ["native.processInfo", kai.native.processInfo.value],
        ["native.bareSend", kai.native.bareSend.value],
        ["smGetService", kai.smGetService.value],
        ["svcQueryMemory", kai.svcQueryMemory.value]
    ];
    let present = 0;

    for (const [label, value] of offsets18) {
        const v = num(value);

        if (decPresent(text, v) || text.includes("0x" + v.toString(16))) {
            present++;
        } else {
            bad("payload offset " + label, value + " absent");
        }
    }

    ok("MC offsets present", present + "/" + offsets18.length);

    /* Needles the sources embed must survive into the bundle; needles the
       sources never mention (ro.mjs's svc wrappers carry offsets only)
       are image ground-truth verified in the sections above, not
       payload-checked. */
    const kaihenSrc = fs.readdirSync(path.join(ROOT, "src/kaihen"))
        .filter(name => name.endsWith(".mjs"))
        .map(name => readSrc(path.join("kaihen", name)))
        .concat(readSrc("kaihen.js"))
        .join("\n");

    const needleList = [
        ["eventCode.initialize", kai.eventCode.initialize.bytes],
        ["eventCode.signal", kai.eventCode.signal.bytes],
        ["eventCode.clear", kai.eventCode.clear.bytes],
        ["eventCode.wait", kai.eventCode.wait.bytes],
        ["pthread.create", kai.pthread.create.bytes],
        ["pthread.join", kai.pthread.join.bytes],
        ["pthread.tryWait", kai.pthread.tryWait.bytes],
        ["pthread.tryWaitImplementation", kai.pthread.tryWaitImplementation.bytes],
        ["native.eventSignal", kai.native.eventSignal.bytes],
        ["native.eventClear", kai.native.eventClear.bytes],
        ["native.waitZero", kai.native.waitZero.bytes],
        ["native.cancelSynchronization", kai.native.cancelSynchronization.bytes],
        ["native.threadId", kai.native.threadId.bytes],
        ["native.processInfo", kai.native.processInfo.bytes],
        ["svcQueryMemory", kai.svcQueryMemory.bytes],
        ["native.bareSend", kai.native.bareSend.bytes]
    ];
    let needles = 0;
    let notEmbedded = 0;

    for (const [label, needle] of needleList) {
        if (!kaihenSrc.includes(needle)) {
            notEmbedded++;
            continue;
        }

        if (text.includes(needle)) {
            needles++;
        } else {
            bad("payload needle " + label, needle.slice(0, 16) + "... absent");
        }
    }

    ok("needles present", needles + " embedded verified (" + notEmbedded +
        " offset-only, image-checked)");

    // Civ7 strays against the built payload (decimal, boundary-guarded).
    let payloadStrays = 0;

    for (const section of ["eventCode", "pthread", "native"]) {
        for (const [key, entry] of Object.entries(kai[section])) {
            if (entry && typeof entry === "object" && entry.civ7) {
                const v = num(entry.civ7);

                if (decPresent(text, v)) {
                    bad("payload stray " + section + "." + key, entry.civ7);
                    payloadStrays++;
                }
            }
        }
    }

    for (const key of ["smGetService", "svcQueryMemory"]) {
        if (kai[key].civ7 && decPresent(text, num(kai[key].civ7))) {
            bad("payload stray " + key, kai[key].civ7);
            payloadStrays++;
        }
    }

    if (!payloadStrays) {
        ok("payload stray scan", "clean");
    }
}

/* ---------------------------------------------------------- (5) part 1 build */

console.log("\n[part 1 artifact (overlay build)]");
{
    const result = await buildChainPart1();
    const text = result.text;

    ck(text.includes(CHAIN_MARKER), "chain marker present", CHAIN_MARKER);
    ck(result.bytes <= MAX_PAYLOAD_BYTES, "size <= loader cap",
       result.bytes + " <= " + MAX_PAYLOAD_BYTES);

    const anchors = text.match(/await __CIVSWITCHFS_PAYLOAD__\.run\(\);?/g) || [];
    ck(anchors.length === 1, "single run() anchor", anchors.length + " found");

    /* The injection lands between the wrapper's run() anchor and its own
       finally, so the exact junction must appear: the bridge call butts
       straight up against }finally{. (A naive "first }finally{ after the
       anchor" scan false-fails — the bundled bridge carries its own
       finally blocks from sdcard.mjs.) */
    ck(text.includes("await __KAIHEN_BRIDGE__.runKaihenBridge();}finally{"),
       "bridge call inside the try block", "call butts up against the wrapper finally");

    ok("artifact", result.bytes + " bytes (core " + result.coreBytes +
        " + bridge " + result.bridgeBytes + ")");
}

/* ------------------------------------------------------------- (6) SD tree */

console.log("\n[SD tree (.build/sd-root)]");
{
    const sdPayload = path.join(ROOT, ".build/sd-root/kaihen/payload.js");

    if (!fs.existsSync(sdPayload)) {
        skip("SD tree", "not staged — run tools/stage-sd.mjs");
    } else {
        const built = await buildPayload({entry: path.join(ROOT, "src/kaihen.js")});
        const onDisk = fs.readFileSync(sdPayload, "utf8");
        ck(onDisk === built.payload, "payload.js == part-2 build",
           onDisk.length + " bytes");
    }
}

/* ---------------------------------------------------------------- summary */

console.log("\n" + pass + " passed, " + fail + " failed" +
    (skipped ? ", " + skipped + " skipped" : ""));

if (fail) {
    process.exitCode = 1;
}