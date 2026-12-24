/*
 * Host-side test for the payload's fire-and-forget log relay.
 *
 * The relay runs on a console we cannot attach a debugger to, and its failure mode is
 * silence: it must call the right syscall, put the address in the right byte order, and
 * give up quietly when nobody listens. This test stubs the socket calls so those four
 * contracts are checked here instead. The source is a classic loader script, so it is
 * evaluated with its free variables bound to the stubs.
 */

import assert from "node:assert/strict";
import fs from "node:fs";

const F_SOCKET = 1n;
const F_CONNECT = 2n;
const F_SEND = 3n;
const F_SOCKCLOSE = 4n;
const RELAY_MAX_BYTES = 1100;

const memory = new Map();
const sent = [];
const connects = [];
const sockets = [];
const closedSockets = [];
const freed = [];
let nextPointer = 0x1000n;
let sendResult = 0n;
let connectResult = 0n;

function readBytes(address, length) {
    const bytes = [];

    for (let index = 0; index < length; index++) {
        bytes.push(memory.get(address + BigInt(index)) ?? 0);
    }

    return bytes;
}

function call_rop(gadget, arg1, arg2, arg3, _flags) {
    if (gadget === F_SOCKET) {
        sockets.push([Number(arg1), Number(arg2), Number(arg3)]);
        return BigInt(sockets.length);
    }

    if (gadget === F_CONNECT) {
        connects.push({fd: Number(arg1), sockaddr: readBytes(arg2, 16), length: Number(arg3)});
        return connectResult;
    }

    if (gadget === F_SEND) {
        sent.push(readBytes(arg2, Number(arg3)));
        return sendResult < 0n ? sendResult : BigInt(Number(arg3));
    }

    if (gadget === F_SOCKCLOSE) {
        closedSockets.push(Number(arg1));
        return 0n;
    }

    throw new Error("unexpected gadget " + gadget);
}

function malloc(size) {
    const pointer = nextPointer;
    nextPointer += BigInt(size) + 8n;
    return pointer;
}

function free(pointer) {
    freed.push(pointer);
}

function write_bytes(address, bytes) {
    for (let index = 0; index < bytes.length; index++) {
        memory.set(address + BigInt(index), Number(bytes[index]) & 0xff);
    }
}

const source = fs.readFileSync(new URL("../src/core/ipc/socket.js", import.meta.url), "utf8");
const factory = new Function("call_rop", "malloc", "free", "write_bytes",
                             "F_Socket", "F_Connect", "F_Send", "F_SockClose",
                             source + "\nreturn {openLogRelay, sendLogRelay, closeLogRelay, parseLogRelayHost, logRelaySockaddrBytes};");
const relayApi = factory(call_rop, malloc, free, write_bytes,
                         F_SOCKET, F_CONNECT, F_SEND, F_SOCKCLOSE);

// ----- Address parsing -----
assert.deepEqual(relayApi.parseLogRelayHost("192.168.1.20"), [192, 168, 1, 20]);
assert.deepEqual(relayApi.parseLogRelayHost(" 10.0.0.1 "), [10, 0, 0, 1]);

for (const rejected of ["", "192.168.1", "192.168.1.256", "192.168.1.a", "192.168.1.1.1", null, undefined]) {
    assert.equal(relayApi.parseLogRelayHost(rejected), null, "accepted " + String(rejected));
}

// ----- sockaddr_in layout: length, family, network-order port, then the octets -----
assert.deepEqual(relayApi.logRelaySockaddrBytes(9027, [192, 168, 1, 20]),
                 [16, 2, 0x23, 0x43, 192, 168, 1, 20, 0, 0, 0, 0, 0, 0, 0, 0]);

// ----- Open: one DGRAM socket, one connect to that sockaddr -----
const relay = relayApi.openLogRelay("192.168.1.20", 9027);
assert.ok(relay, "relay should open");
assert.deepEqual(sockets, [[2, 2, 0]], "AF_INET, SOCK_DGRAM, protocol 0");
assert.deepEqual(connects, [{
    fd: 1,
    sockaddr: [16, 2, 0x23, 0x43, 192, 168, 1, 20, 0, 0, 0, 0, 0, 0, 0, 0],
    length: 16
}]);

// ----- Framing: a sequence prefix per datagram, one datagram per line -----
assert.equal(relayApi.sendLogRelay(relay, "first line"), true);
assert.equal(relayApi.sendLogRelay(relay, "second line"), true);
assert.deepEqual(sent.slice(0, 2).map(bytes => Buffer.from(bytes).toString("utf8")),
                 ["#0 first line", "#1 second line"]);

// ----- UTF-8: the microsecond sign every verbose timing line carries -----
relayApi.sendLogRelay(relay, "margin=746/300µs");
assert.deepEqual(sent[2], [...Buffer.from("#2 margin=746/300µs", "utf8")]);

// ----- Truncation: one long line still fits one datagram -----
relayApi.sendLogRelay(relay, "x".repeat(4000));
assert.equal(sent[3].length, RELAY_MAX_BYTES, "datagram is capped at the sender limit");
assert.deepEqual(sent[3].slice(0, 5), [...Buffer.from("#3 xx", "utf8")]);

// ----- Close on a healthy relay: last marker, socket closed, buffers released -----
relayApi.closeLogRelay(relay);
assert.equal(Buffer.from(sent[sent.length - 1]).toString("utf8"), "#4 [relay] end of run");
assert.deepEqual(closedSockets, [1]);
assert.equal(freed.length, 2, "sockaddr and buffer released");

relayApi.closeLogRelay(relay);
assert.equal(closedSockets.length, 1, "second close is inert");
assert.equal(freed.length, 2);

// ----- Failure limit: a dead receiver stops costing sends -----
const deadRelay = relayApi.openLogRelay("192.168.1.20", 9027);
assert.ok(deadRelay, "a second relay opens its own socket");

const beforeFailures = sent.length;
sendResult = -1n;

for (let attempt = 0; attempt < 8; attempt++) {
    relayApi.sendLogRelay(deadRelay, "lost " + attempt);
}

assert.equal(sent.length, beforeFailures + 4, "four failed sends reach the limit and the relay goes quiet");
assert.equal(relayApi.sendLogRelay(deadRelay, "still quiet"), false);
assert.equal(sent.length, beforeFailures + 4);

relayApi.closeLogRelay(deadRelay);
assert.equal(sent.length, beforeFailures + 4, "a relay that went quiet sends no closing marker");
assert.deepEqual(closedSockets, [1, 2], "the quiet relay still closes its socket");

// ----- An unusable configuration never throws, it returns null -----
assert.equal(relayApi.openLogRelay("", 9027), null,
             "an empty address has no relay, not a broadcast one");
assert.equal(relayApi.openLogRelay("192.168.1.20", 0), null);
assert.equal(relayApi.openLogRelay("192.168.1.20", 70000), null);

sendResult = 0n;
connectResult = -1n;

const refusedFd = sockets.length + 1;

assert.equal(relayApi.openLogRelay("192.168.1.20", 9027), null, "failed connect is not a relay");
assert.equal(closedSockets[closedSockets.length - 1], refusedFd, "the refused socket is closed");

console.log("log relay contracts hold");
