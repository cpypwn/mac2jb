// Pure failure classification and recovery wording for the kaiHEN autoloader
// overlay. Kept free of coreRuntime so host tests can exercise every branch.

// Classify a failure from the overlay phase ("prepare", "boot", or "fs") and
// the error text. Failures in prepare/boot happen AFTER FS promotion has
// already succeeded, inside kaihen SD staging, Loader mount swap, or native
// kaihen bootstrap — hence a likely kaihen / SD setup issue, not a brick.
export function classifyKaihenFailure({phase = "boot", message = ""} = {}) {
    const text = String(message || "");
    const lower = text.toLowerCase();

    if (phase === "fs") {
        return {
            category: "fs",
            kaihenIssue: false,
            hint: "FS promotion failed before kaihen staging; hard power off is required by the chain."
        };
    }

    if (phase === "prepare") {
        if (lower.includes("missing") || lower.includes("sdcard") ||
            lower.includes("sd card")) {
            return {
                category: "sd-files",
                kaihenIssue: true,
                hint: "SD kaihen files are missing/invalid; re-extract a clean kaihen sdcard folder onto the card."
            };
        }

        return {
            category: "donor",
            kaihenIssue: true,
            hint: "RO donor/policy staging failed; likely SD ro/main, RO CodeFS, or kaihen setup."
        };
    }

    if (lower.includes("did not exit in time") || lower.includes("timeout")) {
        return {
            category: "bootstrap-timeout",
            kaihenIssue: true,
            hint: "Native kaihen bootstrap hung at the op in BOOT-TRACE above; check SD plugins or mixed/old kaihen files."
        };
    }

    if (lower.includes("bootstrap") || lower.includes("pthread") ||
        lower.includes("ldr:ro") || lower.includes("mapnro") ||
        lower.includes("nro")) {
        return {
            category: "bootstrap",
            kaihenIssue: true,
            hint: "Native kaihen bootstrap failed; check for a clean single kaihen build and stale plugins on SD."
        };
    }

    return {
        category: "launch",
        kaihenIssue: true,
        hint: "RO launch / CodeFS mount failed before bootstrap; try clean kaihen 20261219.1 on a fresh profile."
    };
}

// One concise final line for the panel. Keeps the STATE IS SAFE TO RESTART /
// STATE IS UNSAFE markers that log-levels.mjs and downstream tools look for.
export function recoverySummaryLine(info, retiredSafe, threadLive = false) {
    if (threadLive) {
        return "STATE IS UNSAFE - bootstrap still running; don't close Civ7. Console/save safe: hold Power 15s, cold boot.";
    }

    if (retiredSafe) {
        return "STATE IS SAFE TO RESTART - chain retired cleanly. You can close Civ7 normally and retry Load Game.";
    }

    if (info && info.kaihenIssue) {
        return "STATE IS UNSAFE - do not close Civ7 directly. Console/save are safe; hold Power 15s, cold boot, retry Load Game.";
    }

    return "STATE IS UNSAFE - do not close Civ7 directly. Hold Power 15s to power off, then cold boot normally.";
}
