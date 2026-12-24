// Render every log line in one styled <pre> block and forward it to the persistence layer when one exists.
const MAX_VISIBLE_LOG_LINES = 100;

/* Written to scrollTop to reach the last row; the browser clamps it, so no layout is read. */
const LAYOUT_END = 1e7;
let clearCurrentVisualLog = function () {};

/** Clear the on-screen log panel, so the next attempt starts from an empty one. */
export function clearVisualLog() {
    const hostWindow = globalThis.window || globalThis;
    let logger = hostWindow.log;

    if (typeof logger?.clear !== "function") {
        logger = globalThis.log;
    }

    if (typeof logger?.clear === "function") {
        return Reflect.apply(logger.clear, logger, []);
    }

    clearCurrentVisualLog();
}

/*
 * Pacing of the on-screen overlay, in milliseconds. A line costs 16.3 ms when it awaits its
 * display frame, and a run writes about a hundred and sixty of them, so the wait is paid at most
 * once per pacing window and every line in between resolves at once. The rows still land in the
 * DOM in order.
 */
const LOG_FRAME_PACING_MS = 50;

let lastFrameWaitAt = 0;

/**
 * Route the loader's own console output through the payload log. The patch only lands once.
 *
 * @param {object} input Patch inputs.
 * @param {boolean} input.overlay False keeps the log chain and the persistence forwarder but
 *     skips the on-screen panel and its frame pacing. A run whose log is captured on the PC pays
 *     for an overlay nobody reads; the panel exists for the runs where the console screen is the
 *     only output.
 */
export function installLoaderLogPatch({overlay = true} = {}) {
    const hostWindow = globalThis.window || globalThis;

    if (typeof hostWindow.log?.clear === "function") {
        return;
    }

    /* What the patch displaces: the loader's own log function, captured before the overlay
     * takes over the display. Chained below on every line. */
    const previousLog = globalThis.log;

    const document = globalThis.document;
    let output = null;
    let compact = false;
    const visibleLines = [];

    clearCurrentVisualLog = function () {
        visibleLines.length = 0;

        if (output?.isConnected) {
            output.textContent = "";
        }
    };

    /*
     * Whether the current output already carries the stylesheet. `applyConsoleStyle` reads the
     * viewport width and rewrites sixteen properties, so styling is a creation cost, not a
     * per-line one.
     */
    let styled = false;

    function ensureOutput() {
        if (!document?.body) {
            return null;
        }

        if (!output?.isConnected) {
            styled = false;
            visibleLines.length = 0;
            output = document.createElement("pre");
            document.body.appendChild(output);
        }

        // After the patch, this element is the only visible log buffer.
        for (const nativeOutput of document.querySelectorAll("pre")) {
            if (nativeOutput !== output && nativeOutput.parentNode) {
                nativeOutput.parentNode.removeChild(nativeOutput);
            }
        }

        if (!styled) {
            compact = applyConsoleStyle(output, document);
            styled = true;
        }

        return output;
    }

    const patchedLog = function (...args) {
        const message = String(args[0]);

        if (!overlay) {
            forwardPersistedLog(message);

            if (typeof previousLog === "function") {
                const chained = previousLog.apply(this, args);

                if (chained && typeof chained.catch === "function") {
                    chained.catch(() => {});
                }

                /*
                 * Return the loader's own promise, not a resolved placeholder: the logger awaits
                 * it to stay locked in step with the display, so the screen shows the latest line
                 * and no backlog builds up to scroll stale content after the run. The catch above
                 * keeps a display failure from surfacing as an unhandled rejection.
                 */
                return chained || Promise.resolve();
            }

            return Promise.resolve();
        }

        const timestamp = formatTimestamp(new Date());
        const messageLines = message.replace(/\r\n?/g, "\n")
            .split("\n");

        const logOutput = ensureOutput();

        if (logOutput) {
            appendLogRows(logOutput, document, messageLines, timestamp,
                          compact, visibleLines);
            /* A write, not a read: `scrollHeight` forces a layout of every appended row. */
            logOutput.scrollTop = LAYOUT_END;
        }

        forwardPersistedLog(message);

        /*
         * Chain the original: it owns the TCP echo that --save-logs collects on the PC and
         * the relay wrap when one is armed, so this patch is a tap, never a replacement -- a
         * line that stops here would vanish from the PC-side record. The overlay stays the
         * only visible surface: ensureOutput detaches the original's own <pre>, so its
         * display side effect disappears and only its echo survives.
         */
        if (typeof previousLog === "function") {
            const pending = previousLog.apply(this, args);

            if (pending && typeof pending.catch === "function") {
                pending.catch(() => {});
            }
        }

        const now = Date.now();

        if (now - lastFrameWaitAt < LOG_FRAME_PACING_MS) {
            return Promise.resolve();
        }

        lastFrameWaitAt = now;
        return waitForDisplayFrame(hostWindow);
    };

    patchedLog.clear = clearCurrentVisualLog;
    /*
     * A milestone needs one real frame, not the paced promise patchedLog returns: after a line
     * written less than one pacing window ago, that promise is already resolved and the caller
     * would continue without a repaint. Only the overlay can wait for a frame, so a run without
     * it exposes no hook and logMilestone pays nothing.
     */
    patchedLog.requestFrame = overlay
        ? function () {
            lastFrameWaitAt = Date.now();
            return waitForDisplayFrame(hostWindow);
        }
        : null;
    hostWindow.log = patchedLog;
    globalThis.log = patchedLog;

    if (overlay) {
        ensureOutput();
    }
}

function forwardPersistedLog(message) {
    const forwarder = globalThis.__CIVSWITCHFS_PERSIST_LOG_FORWARDER__;

    if (typeof forwarder !== "function") {
        return;
    }

    try {
        Reflect.apply(forwarder, globalThis, [message]);
    } catch {}
}

/*
 * One rendered frame before the caller continues -- a bare rAF await, except that the host does
 * not always paint: the chat loader's frame pump can be idle while a payload runs, and there a
 * bare await never returns. The frame loop is therefore learned once on
 * the first line that waits: "alive" awaits the frame on every later line, "dead" resolves at
 * once, so the run pays the bound at most once (FRAME_WAIT_BOUND_MS).
 */
const FRAME_WAIT_BOUND_MS = 500;
let frameLoop = "unknown";

function waitForDisplayFrame(hostWindow) {
    if (frameLoop === "dead") {
        return Promise.resolve();
    }

    let requestFrame = hostWindow.requestAnimationFrame;
    let frameWindow = hostWindow;

    if (typeof requestFrame !== "function") {
        requestFrame = globalThis.requestAnimationFrame;
        frameWindow = globalThis;
    }

    if (typeof requestFrame !== "function") {
        return Promise.resolve();
    }

    if (frameLoop === "alive" || typeof globalThis.setTimeout !== "function") {
        return new Promise(resolve => requestFrame.call(frameWindow, resolve));
    }

    return new Promise(resolve => {
        let settled = false;

        const settle = outcome => {
            if (settled) {
                return;
            }

            settled = true;
            frameLoop = outcome;
            globalThis.clearTimeout(timer);
            resolve();
        };

        const timer = globalThis.setTimeout(() => settle("dead"), FRAME_WAIT_BOUND_MS);

        try {
            requestFrame.call(frameWindow, () => settle("alive"));
        } catch {
            settle("dead");
        }
    });
}

function formatTimestamp(date) {
    const twoDigits = value => String(value).padStart(2, "0");
    const threeDigits = value => String(value).padStart(3, "0");
    return twoDigits(date.getHours()) + ":" +
        twoDigits(date.getMinutes()) + ":" +
        twoDigits(date.getSeconds()) + "." +
        threeDigits(date.getMilliseconds());
}

function applyConsoleStyle(output, document) {
    const viewportWidth = Number(document?.documentElement?.clientWidth) ||
        Number(globalThis.innerWidth) || 0;
    const compact = viewportWidth > 0 && viewportWidth <= 700;
    let fontSize;

    if (compact) {
        fontSize = "15px";
    } else {
        fontSize = "18px";
    }

    output.setAttribute("aria-label", "CivSwitchFS logs");
    output.setAttribute("role", "log");
    Object.assign(output.style, {
        position: "fixed",
        top: "0",
        left: "0",
        right: "0",
        bottom: "0",
        zIndex: "2147483647",
        boxSizing: "border-box",
        margin: "0",
        padding: "10px 0 22px",
        overflowY: "auto",
        overflowX: "hidden",
        fontFamily: "Consolas, 'Liberation Mono', monospace",
        fontSize,
        lineHeight: "1.5",
        background: "#282c34",
        color: "#f2f3f5",
        whiteSpace: "normal",
        overscrollBehavior: "contain"
    });
    return compact;
}

function appendLogRows(output, document, lines, timestamp, compact,
                       visibleLines) {
    for (const line of lines.slice(-MAX_VISIBLE_LOG_LINES)) {
        const row = document.createElement("div");
        Object.assign(row.style, {
            display: "flex",
            alignItems: "center",
            boxSizing: "border-box",
            padding: compact ? "3px 10px" : "3px 14px",
            fontSize: compact ? "15px" : "18px",
            lineHeight: "1.5"
        });

        const stamp = document.createElement("span");
        stamp.textContent = timestamp;
        Object.assign(stamp.style, {
            color: "#9bcaff",
            flex: "0 0 13ch",
            whiteSpace: "nowrap",
            fontSize: compact ? "12px" : "14px",
            lineHeight: "1.5",
            userSelect: "none",
            marginRight: compact ? "12px" : "18px"
        });

        const content = document.createElement("span");
        content.textContent = line || "\u00a0";
        Object.assign(content.style, {
            minWidth: "0",
            color: "#e8ece8",
            whiteSpace: "pre-wrap",
            overflowWrap: "break-word",
            wordBreak: "break-word"
        });

        row.appendChild(stamp);
        row.appendChild(content);
        output.appendChild(row);
        visibleLines.push(row);

        while (visibleLines.length > MAX_VISIBLE_LOG_LINES) {
            const oldestLine = visibleLines.shift();

            if (oldestLine?.parentNode === output) {
                output.removeChild(oldestLine);
            }
        }
    }
}

/**
 * Bind controller and engine input to the two run controls, stop and the verbose
 * toggle. Returns the handles that run() clears in its finally, so a finished run
 * leaves no listener behind.
 */
export function installRunInputControls({
    onStop, onToggleVerbose
} = {}) {
    const window = globalThis.window;

    if (!window?.addEventListener) {
        return {dispose() {}};
    }

    const statuses = window.InputActionStatuses || {
        START: 0,
        FINISH: 1,
        UPDATE: 2
    };
    let disposed = false;
    let inputTimer = null;
    let runCallbacks = {onStop, onToggleVerbose};
    let controllerPrevious = Object.create(null);
    let lastVerboseToggleAt = 0;
    let engineStopActive = false;

    function consume(event) {
        event?.preventDefault?.();
        event?.stopImmediatePropagation?.();
    }

    function requestStop(event) {
        if (typeof runCallbacks.onStop !== "function") {
            return false;
        }

        consume(event);
        runCallbacks.onStop();
        return true;
    }

    function requestToggleVerbose() {
        if (typeof runCallbacks.onToggleVerbose !== "function") {
            return false;
        }

        const now = Date.now();

        if (now - lastVerboseToggleAt < 180) {
            return true;
        }

        lastVerboseToggleAt = now;
        runCallbacks.onToggleVerbose();
        return true;
    }

    function handleEngineStop(event) {
        const callback = runCallbacks.onStop;

        if (typeof callback !== "function") {
            return;
        }

        const isFinished = event.detail?.status === statuses.FINISH;
        const isActive = engineStopActive;
        consume(event);

        if (!isActive) {
            requestStop(event);
        }

        engineStopActive = !isFinished;
    }

    function handleEngineToggle(event) {
        if (typeof runCallbacks.onToggleVerbose !== "function") {
            return;
        }

        const status = event.detail?.status;
        const isStart = status === statuses.START ||
            String(status).toLowerCase() === "start";
        const isFinished = status === statuses.FINISH ||
            String(status).toLowerCase() === "finish";

        if (!isStart && !isFinished && status != null) {
            return;
        }

        consume(event);

        if (!isFinished) {
            requestToggleVerbose();
        }
    }

    function onEngineInput(event) {
        if (disposed) {
            return;
        }

        const detail = event.detail || {};
        let name = "";

        if (typeof detail.name === "string") {
            name = detail.name.toLowerCase();
        }

        let isCancel = false;
        // Use the game's cancel helper when it exists, since the raw action names vary.
        try {
            isCancel = typeof event.isCancelInput === "function" &&
                event.isCancelInput() === true;
        } catch {}

        if (isCancel || name === "back" ||
            name === "cancel" || name === "ui-back") {
            handleEngineStop(event);
            return;
        }

        if (name === "shell-action-1") {
            // Swallow X so it never reaches the game: it has no payload action left.
            consume(event);
            return;
        }

        if (isVerboseToggleAction(name)) {
            handleEngineToggle(event);
            return;
        }
    }

    function pollGamepad() {
        let navigator = globalThis.navigator;

        if (typeof window.navigator?.getGamepads === "function") {
            navigator = window.navigator;
        }

        if (!navigator || typeof navigator.getGamepads !== "function") {
            return;
        }

        let pads;
        try {
            pads = navigator.getGamepads();
        } catch {
            return;
        }

        const pad = selectGamepad(pads);

        if (!pad) {
            controllerPrevious = Object.create(null);
            return;
        }

        function pressed(index) {
            return Boolean(pad.buttons[index] && pad.buttons[index].pressed);
        }

        // Standard Gamepad layout on Nintendo hardware: B is south (0), Y is west (2), X is north (3).
        for (const button of [0, 2]) {
            const current = pressed(button);

            if (current && controllerPrevious[button] !== true) {
                if (button === 2) {
                    requestToggleVerbose();
                } else {
                    requestStop();
                }
            }

            controllerPrevious[button] = current;
        }
    }

    window.addEventListener("engine-input", onEngineInput, true);

    inputTimer = setInterval(pollGamepad, 40);

    const controls = {
        clearRunActions() {
            runCallbacks = {onStop: null, onToggleVerbose: null};
        },
        dispose() {
            if (disposed) {
                return;
            }

            disposed = true;

            if (inputTimer !== null) {
                clearInterval(inputTimer);
            }

            window.removeEventListener("engine-input", onEngineInput, true);
        }
    };
    return controls;
}

function selectGamepad(pads) {
    let fallbackPad = null;
    for (let index = 0; index < pads.length; index++) {
        const candidate = pads[index];

        if (!candidate || candidate.connected === false) {
            continue;
        }

        if (!fallbackPad && candidate.buttons?.length >= 4) {
            fallbackPad = candidate;
        }

        if (candidate.mapping === "standard") {
            return candidate;
        }
    }
    return fallbackPad;
}

function isVerboseToggleAction(name) {
    return name === "shell-action-2" || name === "shell-action-y" ||
        name === "button-y" || name === "gamepad-y" || name === "y";
}
