/*
 * Arithmetic for the cache-alias header.
 *
 * The header is 18 bytes: the entry's logical offset (8 bytes, little-endian), the range
 * it covers (8 bytes), the data flag, and the terminating NUL. A copy wave writes a
 * prefix of that header and stops at the first NUL, so a zero byte can only be written by
 * the step whose terminator lands on it. The header therefore costs one wave per zero
 * byte, terminator included.
 *
 * The offset stays fixed at 0x1400000 because the cache lookup compares a block-aligned
 * read offset against the entry's key: only a 0x4000-aligned key can ever hit. Two runs
 * with a 0x200 and a 0x3E00 tail installed every copy wave and never hit, while the
 * aligned 0x1400000 does.
 *
 * The header also travels as a path, and the media path rejects invalid UTF-8. A byte like
 * 0xBE is a continuation byte on its own, so the whole request fails and the step copies
 * nothing. Only ASCII survives, which is what `isPathSafeHeader` enforces before a wave is
 * spent.
 */

/** Count the zero bytes, which is the number of copy waves the header costs. */
export function zeroByteCount(bytes) {
    let zeros = 0;

    for (let index = 0; index < bytes.length; index++) {
        if (bytes[index] === 0) {
            zeros++;
        }
    }

    return zeros;
}

/** Copy waves one header costs: one per zero byte, terminator included. */
export function stepCount(headerBytes) {
    return zeroByteCount(headerBytes);
}

/**
 * True when every byte can travel in a path: a NUL for the step terminator, or a
 * printable byte that the normalizer does not treat as a separator. A zero byte is the
 * mechanism, everything else has to be ASCII and stay clear of `/` and `\`.
 */
export function isPathSafeHeader(headerBytes) {
    for (let index = 0; index < headerBytes.length; index++) {
        const byte = headerBytes[index];

        if (byte === 0) {
            continue;
        }

        if (byte === 0x2F || byte === 0x5C || byte < 0x01 || byte > 0x7F) {
            return false;
        }
    }

    return true;
}
