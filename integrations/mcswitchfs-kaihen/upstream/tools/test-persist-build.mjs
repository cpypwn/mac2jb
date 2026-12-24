/*
 * Host-side test for the pure persist builders: the save-first gate splice,
 * the production manifest surgery, the content-addressed marker and the
 * deploy-script rendering. Inline CRLF runner / manifest fixtures only —
 * nothing reads dist/ or the sibling bedrop checkout, so the bench runs
 * anywhere the repo does.
 */

import assert from "node:assert/strict";
import vm from "node:vm";

import {
    KAIHEN_SUBPACK_NAME,
    MAIN_MARKER,
    NET_SUBPACK_NAME,
    PACK_UUID,
    PERSIST_FORMAT,
    buildDeployScript,
    buildPersistMarker,
    buildProductionManifest,
    buildUpgradedMain,
    mkdirLevels
} from "./persist-build.mjs";
import {CHAIN_MARKER} from "./overlay.mjs";

// ---- fixtures -----------------------------------------------------------------

/*
 * A miniature of the pinned runner's shape: the listener is defined before a
 * standalone call site, and the call site sits in an async context (the real
 * one is inside the runner's try/catch, so the gate's awaits are legal there).
 */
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

/*
 * Stock-manifest shape: modules is the last property, so the JSON.stringify
 * output ends with the "    ]\n}" anchor the surgery targets.
 */
const MANIFEST_FIXTURE = JSON.stringify({
    format_version: 2,
    header: {
        description: "Payload runner pack",
        name: "Payload runner",
        uuid: PACK_UUID,
        version: [0, 0, 1]
    },
    modules: [
        {
            description: "Payload runner pack",
            type: "resources",
            uuid: "a41c65ca-f10d-4338-b559-8ee98d50d572",
            version: [0, 0, 1]
        }
    ]
}, null, 4);

const MARKER_FIELDS = {
    format: PERSIST_FORMAT,
    payloadVersion: 6,
    part1: {file: "core.js", bytes: 512, sha256: "ab".repeat(32), marker: CHAIN_MARKER}
};

// ---- the gate splice -----------------------------------------------------------

{
    const built = buildUpgradedMain(RUNNER_FIXTURE, {part1Bytes: 512, marker: CHAIN_MARKER});
    const text = built.text;
    const origLines = RUNNER_FIXTURE.split("\r\n");
    const callIdx = origLines.findIndex(line => line.trim() === "remote_js_loader();");

    assert.equal(built.callLine, callIdx + 1);
    assert.equal(built.indent, "        ");

    // everything outside the call site is byte-identical
    const prefix = origLines.slice(0, callIdx).join("\r\n");
    const suffix = origLines.slice(callIdx + 1).join("\r\n");

    assert.ok(text.startsWith(prefix), "prefix changed");
    assert.ok(text.endsWith(suffix), "suffix changed");
    assert.ok(text.includes("async function remote_js_loader() {"), "listener gone");

    // the gate carries the build-time fields
    assert.ok(text.includes("SAVE_FIRST_EXPECTED_BYTES = 512"), "core size missing");
    assert.ok(text.includes(CHAIN_MARKER), "chain marker missing");
    assert.ok(text.includes("// ==== save-first gate"), "gate start missing");
    assert.ok(text.includes("// ==== end save-first gate ===="), "gate end missing");

    // CRLF preserved: every LF belongs to a CRLF
    const lf = (text.match(/\n/g) || []).length;
    const cr = (text.match(/\r/g) || []).length;

    assert.equal(lf, cr, "CRLF not preserved");

    // the spliced file parses
    new vm.Script(text, {filename: "fixture-upgraded.js"});
}

/* Every rejection path of the splice. */
{
    assert.throws(() => buildUpgradedMain("no crlf here\n        remote_js_loader();\n", {
        part1Bytes: 1,
        marker: "m"
    }), /no CRLF/);

    const noCall = RUNNER_FIXTURE.replace("        remote_js_loader();\r\n", "");

    assert.throws(() => buildUpgradedMain(noCall, {part1Bytes: 1, marker: "m"}),
                  /exactly 1 call-site line, found 0/);

    const twoCalls = RUNNER_FIXTURE.replace("        remote_js_loader();", "        remote_js_loader();\r\n        remote_js_loader();");

    assert.throws(() => buildUpgradedMain(twoCalls, {part1Bytes: 1, marker: "m"}),
                  /exactly 1 call-site line, found 2/);

    // listener defined AFTER the call site
    const lateListener = [
        "async function bedropMain() {",
        "        remote_js_loader();",
        "}",
        "async function remote_js_loader() {",
        "}"
    ].join("\r\n");

    assert.throws(() => buildUpgradedMain(lateListener, {part1Bytes: 1, marker: "m"}),
                  /not before the call site/);
}

// ---- the production manifest ------------------------------------------------------

{
    const built = buildProductionManifest(MANIFEST_FIXTURE);
    const man = JSON.parse(built.text);

    assert.equal(man.header.uuid, PACK_UUID, "header uuid changed");
    assert.equal(man.subpacks.length, 2, "want exactly 2 subpacks");

    const net = man.subpacks.find(s => s.folder_name === "net");
    const kaihen = man.subpacks.find(s => s.folder_name === "kaihen");

    assert.equal(net.name, NET_SUBPACK_NAME);
    assert.equal(net.memory_tier, 0);
    assert.equal(kaihen.name, KAIHEN_SUBPACK_NAME);
    assert.equal(kaihen.memory_tier, 1);

    // header + modules region byte-identical to the stock text
    const anchor = "    ]\n}";

    assert.ok(built.text.startsWith(MANIFEST_FIXTURE.slice(0, MANIFEST_FIXTURE.indexOf(anchor))),
              "header/modules region changed");
}

{
    // anchor must appear exactly once
    const dup = "    ]\n}\n    ]\n}";

    assert.throws(() => buildProductionManifest(dup), /found 2 times/);
    assert.throws(() => buildProductionManifest("{}"), /found 0 times/);

    // CRLF manifest breaks the anchor assumption
    assert.throws(() => buildProductionManifest(MANIFEST_FIXTURE.replace(/\n/g, "\r\n")),
                  /has CRLF/);

    // wrong pack uuid fails the structure gate
    const wrongUuid = JSON.stringify({
        format_version: 2,
        header: {uuid: "00000000-0000-0000-0000-000000000000"},
        modules: [{type: "resources"}]
    }, null, 4);

    assert.throws(() => buildProductionManifest(wrongUuid), /uuid mismatch/);
}

// ---- the content-addressed marker ---------------------------------------------------

{
    const first = buildPersistMarker(MARKER_FIELDS);
    const second = buildPersistMarker(MARKER_FIELDS);

    assert.equal(first, second, "marker is not deterministic");
    assert.ok(first.endsWith("\n"), "marker lacks trailing newline");

    const parsed = JSON.parse(first);

    assert.equal(parsed.part1.bytes, 512);
    assert.equal(parsed.part1.marker, CHAIN_MARKER);

    // the gate's marker read is bounded at 0x1000 bytes
    assert.throws(() => buildPersistMarker({blob: "x".repeat(0x1000)}), /marker read bound/);

    // ASCII-only
    assert.throws(() => buildPersistMarker({note: "café \u2603"}), /ASCII/);
}

// ---- the deploy script -----------------------------------------------------------------

{
    const deploy = buildDeployScript({
        mainSize: 256,
        coreSize: 512,
        persistSize: 128,
        manifestSize: 64,
        mainMarker: MAIN_MARKER,
        coreMarker: CHAIN_MARKER,
        mkdirs: ["user0:/games/subpacks/kaihen/hbui/"],
        persistExpected: {
            payloadVersion: 6,
            part1Bytes: 512,
            part1Sha256: "ab".repeat(32),
            runnerBytes: 256,
            runnerSha256: "cd".repeat(32),
            manifestBytes: 64,
            manifestSha256: "ef".repeat(32),
            part2Bytes: 1024,
            part2Sha256: "01".repeat(32)
        }
    });

    // no placeholder survives the render (the chain marker itself is a value)
    for (const placeholder of [
        "__SAVE_MAIN__", "__SAVE_CORE__", "__SAVE_PERSIST__", "__SAVE_MANIFEST__",
        "__MAIN_SIZE__", "__CORE_SIZE__", "__PERSIST_SIZE__", "__MANIFEST_SIZE__",
        "__MAIN_MARKER__", "__CORE_MARKER__", "__MKDIRS__", "__PACK_UUID__",
        "__PERSIST_EXPECTED__", "__KAIHEN_NAME__", "__NET_NAME__"
    ]) {
        assert.ok(!deploy.text.includes(placeholder), "unsubstituted placeholder: " + placeholder);
    }

    // the baked constants are all present
    assert.ok(deploy.text.includes("const PUBLISH = true;"), "PUBLISH flag missing");
    assert.ok(deploy.text.includes("SAVE_FIRST_EXPECTED_BYTES = 512"), "cross-check missing");
    assert.ok(deploy.text.includes(PACK_UUID), "pack uuid missing");
    assert.ok(deploy.text.includes(KAIHEN_SUBPACK_NAME), "kaihen subpack name missing");
    assert.ok(deploy.text.includes(NET_SUBPACK_NAME), "net subpack name missing");
    assert.ok(deploy.text.includes("\"user0:/games/subpacks/kaihen/hbui/\""), "mkdirs missing");

    // parses as a standalone script
    new vm.Script(deploy.text, {filename: "fixture-deploy.js"});
}

// ---- mkdir levels ------------------------------------------------------------------------

{
    assert.deepEqual(mkdirLevels(["user0:/a/b/"]), ["user0:/a/", "user0:/a/b/"]);
    assert.deepEqual(mkdirLevels(["user0:/a/b/", "user0:/a/c/"]),
                     ["user0:/a/", "user0:/a/b/", "user0:/a/c/"]);
    assert.deepEqual(mkdirLevels([]), []);
}

console.log("persist builders ok");