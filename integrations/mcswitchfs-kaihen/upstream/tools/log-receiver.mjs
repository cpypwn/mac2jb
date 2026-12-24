/**
 * Receive the payload's fire-and-forget UDP log relay.
 *
 * The persist image runs from a save trigger and never opens the loader's listening
 * socket, so this is the only way its log reaches the PC. The image carries the address it
 * sends to, so it has to be installed with `--relay <this-machine-ip>`. Start the receiver
 * before loading the game; lines are timestamped, mirrored to `logs/`, and gap-annotated so
 * a dropped datagram is visible instead of silently missing.
 */

import dgram from "node:dgram";
import {closeSync, mkdirSync, openSync, writeSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PORT = 9027;
const MAX_DATAGRAM_BYTES = 4096;

function formatTimestamp(date = new Date()) {
    const pad = (value, width = 2) => String(value).padStart(width, "0");
    return `[${pad(date.getHours())}:${pad(date.getMinutes())}:` +
        `${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}] `;
}

function createLogFile() {
    const directory = path.join(ROOT, "logs");
    mkdirSync(directory, {recursive: true});
    const stamp = new Date().toISOString()
        .replace(/[-:]/g, "")
        .replace("T", "-")
        .replace(".", "-");

    for (let suffix = 0; ; suffix++) {
        const name = suffix > 0 ? `${stamp}-persist-${suffix}.log` : `${stamp}-persist.log`;
        const filePath = path.join(directory, name);

        try {
            return {filePath, fileDescriptor: openSync(filePath, "wx")};
        } catch (error) {
            if (error?.code !== "EEXIST") {
                throw error;
            }
        }
    }
}

/*
 * The sender prefixes every datagram with `#<sequence> `. A line that lost its prefix is
 * still printed: the payload side of the relay is the one place allowed to be imperfect.
 */
function parseDatagram(text) {
    const match = /^#(\d+) ([\s\S]*)$/.exec(text);

    if (!match) {
        return {sequence: null, line: text};
    }

    return {sequence: Number(match[1]), line: match[2]};
}

/*
 * The receiver binds 0.0.0.0, so the console still needs this machine's own address. Printing
 * the interfaces saves a trip to the OS network settings and keeps the install command
 * copy-pasteable.
 */
function localIPv4Addresses() {
    const addresses = [];

    for (const entries of Object.values(os.networkInterfaces())) {
        for (const entry of entries || []) {
            const isIPv4 = entry.family === "IPv4" || entry.family === 4;

            if (isIPv4 && !entry.internal && !addresses.includes(entry.address)) {
                addresses.push(entry.address);
            }
        }
    }

    return addresses;
}

function parseArgs(args) {
    const options = {port: DEFAULT_PORT};

    for (let index = 0; index < args.length; index++) {
        const arg = args[index];

        if (arg === "--port") {
            const value = args[++index];

            if (!value) {
                throw new Error("Missing value for --port");
            }

            options.port = Number(value);
            continue;
        }

        if (arg === "--help" || arg === "-h") {
            options.help = true;
            continue;
        }

        throw new Error(`Unknown option: ${arg}`);
    }

    if (!options.help && (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535)) {
        throw new Error("Invalid port");
    }

    return options;
}

const options = parseArgs(process.argv.slice(2));

if (options.help) {
    console.log("Usage: npm run relay -- [--port 9027]");
    process.exit(0);
}

const {filePath, fileDescriptor} = createLogFile();
let lastSequence = null;
let datagrams = 0;
let lostDatagrams = 0;
let receivedBytes = 0;
let sender = "";

function writeLine(line) {
    const text = formatTimestamp() + line + "\n";
    process.stdout.write(text);

    try {
        writeSync(fileDescriptor, text);
    } catch (error) {
        process.stderr.write("log file write error: " + String(error?.message || error) + "\n");
    }
}

const server = dgram.createSocket("udp4");

server.on("message", (message, remote) => {
    datagrams++;
    receivedBytes += message.length;
    sender = remote.address;

    const text = message.toString("utf8", 0, Math.min(message.length, MAX_DATAGRAM_BYTES));
    const {sequence, line} = parseDatagram(text);

    if (sequence !== null) {
        if (lastSequence !== null && sequence > lastSequence + 1) {
            lostDatagrams += sequence - lastSequence - 1;
            writeLine(`[relay gap: ${sequence - lastSequence - 1} datagram(s) not received]`);
        }

        if (lastSequence === null || sequence > lastSequence) {
            lastSequence = sequence;
        }
    }

    writeLine(line);
});

server.on("error", error => {
    process.stderr.write("log receiver error: " + String(error?.message || error) + "\n");
    process.exitCode = 1;
    server.close();
});

server.on("listening", () => {
    const address = server.address();

    console.log(`Persist log relay listening on 0.0.0.0:${address.port}`);
    console.log(`Writing ${path.relative(process.cwd(), filePath)}`);

    /*
     * The payload sends to the port it was built with, so a receiver on another port has to
     * name it in the install command: a bare --relay would aim the image at the default.
     */
    const portFlag = address.port === DEFAULT_PORT ? "" : " --relay-port " + address.port;

    for (const localAddress of localIPv4Addresses()) {
        console.log("Install with: npm run persist -- <console-ip> --relay " + localAddress + portFlag);
    }
});

function stop() {
    writeLine(`[receiver] ${datagrams} datagrams, ${receivedBytes} bytes, ` +
        `${lostDatagrams} lost, last sender ${sender || "none"}`);
    server.close();

    try {
        closeSync(fileDescriptor);
    } catch {
        // The summary is already on screen and in the file; nothing left to repair.
    }

    process.exit(0);
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);

server.bind(options.port);
