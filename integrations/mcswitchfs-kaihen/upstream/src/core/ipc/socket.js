// ----- Fire-and-forget UDP log relay -----

/*
 * A persist run is launched from a save trigger, so the payload never owns the loader's
 * listening socket: without a relay those runs leave no log on the PC at all. The sender
 * lives in the payload so both launch paths share one implementation and nothing here
 * depends on which loader build carried it.
 *
 * The transport is UDP on purpose. The receiver can be absent, the PC can sit on another
 * subnet, the network can be down: a datagram that reaches nobody costs one failed Send
 * and nothing else. Each line carries a sequence prefix, so the receiver names what the
 * network dropped instead of losing it silently.
 */
const LOG_RELAY_AF_INET = 2;
const LOG_RELAY_SOCK_DGRAM = 2;
const LOG_RELAY_MAX_BYTES = 1100;
const LOG_RELAY_FAILURE_LIMIT = 4;
const LOG_RELAY_SOCKADDR_BYTES = 16;

/**
 * Open a connected UDP socket aimed at the PC log receiver.
 *
 * A malformed address, a refused socket or a failed connect all return null, and the
 * caller carries on without a relay: the console screen stays the fallback. Nothing here
 * throws, because losing a diagnostic channel must never abort a run.
 *
 * The address is always the receiver's own; there is no broadcast fallback, so a payload
 * built without an address simply has no relay to open.
 *
 * @param {string} host Dotted-quad address of the receiver.
 * @param {number} port UDP port of the receiver.
 * @returns {object|null} `{fd, sockaddr, buffer, sequence, failures, closed}` or null.
 */
function openLogRelay(host, port) {
    const address = parseLogRelayHost(host);

    if (!address || !Number.isInteger(port) || port < 1 || port > 65535) {
        return null;
    }

    let fd = -1;
    let sockaddr = 0n;
    let buffer = 0n;

    try {
        fd = Number(BigInt.asIntN(32, call_rop(F_Socket, BigInt(LOG_RELAY_AF_INET),
                                               BigInt(LOG_RELAY_SOCK_DGRAM), 0n)));

        if (fd < 0) {
            return null;
        }

        sockaddr = malloc(LOG_RELAY_SOCKADDR_BYTES);
        buffer = malloc(LOG_RELAY_MAX_BYTES + 1);

        if (!sockaddr || !buffer) {
            freeLogRelayAllocation(sockaddr);
            freeLogRelayAllocation(buffer);
            closeLogRelaySocket(fd);
            return null;
        }

        write_bytes(sockaddr, logRelaySockaddrBytes(port, address));

        const connected = BigInt.asIntN(32, call_rop(F_Connect, BigInt(fd), sockaddr,
                                                     BigInt(LOG_RELAY_SOCKADDR_BYTES)));

        if (connected !== 0n) {
            freeLogRelayAllocation(sockaddr);
            freeLogRelayAllocation(buffer);
            closeLogRelaySocket(fd);
            return null;
        }

        return {fd, sockaddr, buffer, sequence: 0, failures: 0, closed: false};
    } catch (error) {
        freeLogRelayAllocation(sockaddr);
        freeLogRelayAllocation(buffer);
        closeLogRelaySocket(fd);
        return null;
    }
}

/**
 * Send one log line as one datagram.
 *
 * Never retries: after `LOG_RELAY_FAILURE_LIMIT` consecutive failures the relay goes
 * quiet, so a dead receiver costs a few failed sends instead of one per log line for the
 * rest of the run.
 *
 * @param {object} relay Value returned by `openLogRelay`.
 * @param {string} message Line to send; truncated to fit one datagram.
 * @returns {boolean} True when the datagram left the console.
 */
function sendLogRelay(relay, message) {
    if (!relay || relay.closed || relay.failures >= LOG_RELAY_FAILURE_LIMIT) {
        return false;
    }

    try {
        const bytes = encodeLogRelayLine("#" + relay.sequence + " " + message);
        const length = bytes.length > LOG_RELAY_MAX_BYTES ? LOG_RELAY_MAX_BYTES : bytes.length;

        relay.sequence++;

        if (length > 0) {
            write_bytes(relay.buffer, length === bytes.length ? bytes : bytes.subarray(0, length));
        }

        const sent = BigInt.asIntN(32, call_rop(F_Send, BigInt(relay.fd), relay.buffer,
                                                BigInt(length), 0n));

        if (sent < 0n) {
            relay.failures++;
            return false;
        }

        relay.failures = 0;
        return true;
    } catch (error) {
        relay.failures = LOG_RELAY_FAILURE_LIMIT;
        return false;
    }
}

/**
 * Send a last marker, close the socket and release the two buffers.
 *
 * Safe to call twice and safe to call on a relay that never opened a socket.
 *
 * @param {object|null} relay Value returned by `openLogRelay`.
 * @returns {void}
 */
function closeLogRelay(relay) {
    if (!relay || relay.closed) {
        return;
    }

    sendLogRelay(relay, "[relay] end of run");
    relay.closed = true;
    closeLogRelaySocket(relay.fd);
    freeLogRelayAllocation(relay.buffer);
    freeLogRelayAllocation(relay.sockaddr);
    relay.buffer = 0n;
    relay.sockaddr = 0n;
}

/**
 * Split a dotted-quad string into octets, or null when it is not one.
 *
 * @param {string} host Candidate address.
 * @returns {number[]|null} Four octets.
 */
function parseLogRelayHost(host) {
    if (typeof host !== "string") {
        return null;
    }

    const parts = host.trim().split(".");

    if (parts.length !== 4) {
        return null;
    }

    const octets = [];

    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) {
            return null;
        }

        const value = Number(part);

        if (value > 255) {
            return null;
        }

        octets.push(value);
    }

    return octets;
}

/*
 * `sockaddr_in` as the libnx layout: length, family, network-order port, then the four
 * address octets in network order and eight padding bytes.
 */
function logRelaySockaddrBytes(port, address) {
    const bytes = [LOG_RELAY_SOCKADDR_BYTES, LOG_RELAY_AF_INET,
        (port >> 8) & 0xff, port & 0xff];

    for (const octet of address) {
        bytes.push(octet);
    }

    while (bytes.length < LOG_RELAY_SOCKADDR_BYTES) {
        bytes.push(0);
    }

    return bytes;
}

/*
 * UTF-8 bytes without TextEncoder. The Coherent runtime ships the deprecated `unescape`,
 * and the loader's own log relay already relies on this exact pair for every line it
 * sends, so this is the encoding proven in this runtime rather than a new assumption.
 */
function encodeLogRelayLine(text) {
    const escaped = unescape(encodeURIComponent(text));
    const bytes = new Uint8Array(escaped.length);

    for (let index = 0; index < escaped.length; index++) {
        bytes[index] = escaped.charCodeAt(index) & 0xff;
    }

    return bytes;
}

function closeLogRelaySocket(fd) {
    if (fd < 0) {
        return;
    }

    try {
        call_rop(F_SockClose, BigInt(fd));
    } catch (error) {
        // The descriptor is lost either way, and teardown must not throw.
    }
}

function freeLogRelayAllocation(pointer) {
    if (!pointer) {
        return;
    }

    try {
        free(pointer);
    } catch (error) {
        // Same contract as the socket close: a diagnostic channel never fails a run.
    }
}
