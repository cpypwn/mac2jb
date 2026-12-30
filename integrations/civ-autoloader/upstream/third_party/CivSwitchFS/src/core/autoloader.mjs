// Civ-Autoloader entry point for the CivSwitchFS follow-up stage.
//
// Core promotion publishes the retained session in `globalThis.fsKaihen`.
// This module re-arms the endpoint from that snapshot, prepares kaiHEN on the
// SD card, launches the RO frontend and runs the bootstrap. A failure before
// HEN startup retires the retained endpoint and closes the chain's handles; a
// verified startup leaves the endpoint live for HEN and, unless disabled,
// closes Civilization VII cleanly through nn::oe::ExitApplication.
import {
    openFsKaihenInput,
    runFs,
    retireFsKaihenEndpoint,
    closeAutoloaderHandles
} from "./autoloader-fs.mjs";
import {createKaihen} from "./autoloader-kaihen.mjs";
import {
    classifyKaihenFailure,
    recoverySummaryLine
} from "./autoloader-diag.mjs";
import {emitError, emitInfo, emitOk} from "./logger.mjs";

const CONFIG = {
    modules: ["fs", "kaihen"],
    // One-click path: prepare and boot kaiHEN automatically.
    kaihenAuto: true,
    // Build-time manual override.  Set this to true (or define
    // globalThis.__CIVSWITCH_DEV__ before the payload) to only prepare
    // kaiHEN and keep the bridge alive.
    devMode: false
};

function errorText(error) {
    return error && error.message ? error.message : String(error);
}

export async function run() {
    const dev = CONFIG.devMode || globalThis.__CIVSWITCH_DEV__ === true;

    globalThis.__AUTOLOADER_DEV__ = dev;

    globalThis.__AUTOLOADER_FINISH__ = null;

    let input = null;
    let fs = null;
    let prepared = false;
    let success = false;
    let phase = "fs";
    let failure = null;

    try {
        input = await openFsKaihenInput();
        fs = await runFs(input);
        const kaihen = createKaihen(fs);

        phase = "prepare";
        try {
            await kaihen.prepare();
            prepared = true;
        } catch (error) {
            failure = {phase: "prepare", message: errorText(error)};
            await emitError("AUTOLOADER: kaiHEN prepare failed: " + errorText(error));
        }

        if (prepared && CONFIG.modules.includes("kaihen") &&
            CONFIG.kaihenAuto && !dev) {
            phase = "boot";
            try {
                await kaihen.boot();
                await emitOk("AUTOLOADER: HEN: boot sequence complete");
                success = true;
            } catch (error) {
                failure = {phase: "boot", message: errorText(error)};
                await emitError("AUTOLOADER: HEN: auto failed: " + errorText(error));
            }
        } else if (dev) {
            await emitInfo("AUTOLOADER: dev mode; kaiHEN boot skipped");
            // Keep the elevated session usable for manual commands (including
            // henboot) until the operator sends quit or the peer channel ends.
            await fs.keepAlive(kaihen.commands());
        }
    } catch (error) {
        failure = {phase, message: errorText(error)};
        await emitError("AUTOLOADER: ERROR: " + errorText(error));
    }

    if (!success) {
        // If the native bootstrap pthread never exited/joined, it may still be
        // using FS/domain/donor handles and memory right now. Freeze instead
        // of parking, invalidating, or closing handles under it; recovery is a
        // full power off either way.
        const threadLive = globalThis.__AUTOLOADER_BOOT_THREAD_LIVE__ === true;
        let retired = null;

        if (!threadLive && input && input.endpoint) {
            try {
                retired = await retireFsKaihenEndpoint(input);
            } catch (error) {
                await emitError("AUTOLOADER: endpoint retirement failed: " +
                    errorText(error));
            }
        }

        const info = classifyKaihenFailure(failure || {
            phase,
            message: "unknown failure"
        });
        const retiredSafe = Boolean(retired && retired.safe === true);
        // Freeze handles whenever state is not cleanly retired; only release
        // them on a confirmed clean retire.
        const keepHandles = threadLive || !retiredSafe;
        const diagLine = "AUTOLOADER: DIAG: phase=" + (failure ? failure.phase : phase) +
            " kind=" + info.category +
            " saveCommitted=" + (input && input.saveCommitted === true) +
            " retireSafe=" + retiredSafe +
            (threadLive ? " threadLive=true" : "");
        await emitInfo(diagLine);

        if (fs && typeof fs.failureContext === "function") {
            try {
                const sdContext = await fs.failureContext();

                if (sdContext) {
                    await emitInfo("AUTOLOADER: DIAG: SD " + sdContext);
                }
            } catch { /* best-effort SD context */ }
        }

        if (info.kaihenIssue) {
            await emitError("AUTOLOADER: LIKELY KAIHEN ISSUE - " + info.hint);
        }

        if (!keepHandles) {
            if (fs && typeof fs.disposeHandles === "function") {
                fs.disposeHandles();
            }

            await closeAutoloaderHandles();
        }

        await emitError(recoverySummaryLine(info, retiredSafe, threadLive));
        return false;
    }

    await emitOk("AUTOLOADER: kaiHEN installation complete. You can close Civ7 now.");

    if (globalThis.__AUTOLOADER_NO_CLOSE !== true &&
        globalThis.__KH_NO_CLOSE !== true && fs) {
        try {
            await fs.requestCleanExit();
        } catch (error) {
            await emitError("AUTOLOADER: clean exit failed: " + errorText(error) +
                " - close Civ7 manually.");
        }
    }

    return true;
}
