// Pure helpers for the RO ExeFS donor package (/kaihen/cache/ro-donor.nsp).
//
// Loader's CodeFS mount is swapped with an open IFileSystem domain object. The
// object must be backed by a real filesystem whose root holds `main` (kaiHEN's
// RO frontend from SD) and `main.npdm` (the running firmware's genuine RO
// policy, read live from RO CodeFS). Packing those two files into one PFS0
// ExeFS package mirrors kaiHEN's native writeExeFsPackage() byte layout.

export const DONOR_CACHE_DIR = "/kaihen/cache";
export const DONOR_CACHE_PATH = DONOR_CACHE_DIR + "/ro-donor.nsp";
export const DONOR_PACKAGE_FSPATH = "@Sdcard:" + DONOR_CACHE_PATH;

const PFS0_ENTRY_BYTES = 24;
const PFS0_NAMES_OFFSET = 16 + 2 * PFS0_ENTRY_BYTES;
const PFS0_NAMES_SIZE = 15; // sizeof("main") + sizeof("main.npdm")
const PFS0_HEADER_SIZE = PFS0_NAMES_OFFSET + PFS0_NAMES_SIZE;
const POLICY_MIN_BYTES = 0x200;
const POLICY_MAX_BYTES = 0x8000;

function writeU32(bytes, offset, value) {
    bytes[offset] = value & 0xff;
    bytes[offset + 1] = (value >>> 8) & 0xff;
    bytes[offset + 2] = (value >>> 16) & 0xff;
    bytes[offset + 3] = (value >>> 24) & 0xff;
}

function writeU64(bytes, offset, value) {
    let v = BigInt(value);
    for (let i = 0; i < 8; i++) {
        bytes[offset + i] = Number(v & 0xffn);
        v >>= 8n;
    }
}

// FNV-1a 32-bit fingerprint for quick support checks (e.g. SD ro/main or
// live policy identity) without logging or transferring file bytes.
export function fnv1a32Hex(bytes, maxBytes = 0) {
    const limit = maxBytes > 0 ? Math.min(bytes.length, maxBytes) : bytes.length;
    let h = 0x811c9dc5;
    for (let i = 0; i < limit; i++) {
        h ^= Number(bytes[i]) & 0xff;
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return (h >>> 0).toString(16).padStart(8, "0");
}

export function sameBytes(left, right) {
    if (!left || !right || left.length !== right.length) {
        return false;
    }

    for (let i = 0; i < left.length; i++) {
        if (left[i] !== right[i]) {
            return false;
        }
    }
    return true;
}

// Validate the policy read from RO CodeFS (/main.npdm) and return a byte array.
export function validateRoPolicy(bytes) {
    const badLength = !Number.isSafeInteger(bytes && bytes.length) ||
        (bytes && (bytes.length < POLICY_MIN_BYTES ||
            bytes.length > POLICY_MAX_BYTES));

    if (!bytes || typeof bytes.length !== "number" || badLength) {
        throw new Error("invalid live RO policy size: " +
            (bytes && bytes.length));
    }

    if (bytes[0] !== 0x4d || bytes[1] !== 0x45 ||
        bytes[2] !== 0x54 || bytes[3] !== 0x41) {
        throw new Error("live RO policy is not a META NPDM");
    }

    const out = new Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) {
        out[i] = Number(bytes[i]) & 0xff;
    }
    return out;
}

// Build the PFS0 byte image with entries `main` and `main.npdm`.
// Field offsets mirror kaiHEN common/policy_package.cpp writeExeFsPackage().
export function buildRoDonorPackage(mainBytes, policyInput) {
    if (!mainBytes || !Number.isSafeInteger(mainBytes.length) ||
        mainBytes.length < 4) {
        throw new Error("invalid RO main image for donor package");
    }

    const policy = validateRoPolicy(policyInput);
    const mainSize = mainBytes.length;
    const policySize = policy.length;
    const policyOffset = Math.floor((mainSize + 0x1f) / 0x20) * 0x20;
    const totalSize = PFS0_HEADER_SIZE + policyOffset + policySize;
    const out = new Array(totalSize).fill(0);

    out[0] = 0x50; // P
    out[1] = 0x46; // F
    out[2] = 0x53; // S
    out[3] = 0x30; // 0
    writeU32(out, 4, 2);
    writeU32(out, 8, PFS0_NAMES_SIZE);

    // Entry 0: main, name offset 0.
    writeU64(out, 16, 0);
    writeU64(out, 16 + 8, mainSize);
    writeU32(out, 32, 0);

    // Entry 1: main.npdm, name offset 5.
    writeU64(out, 40, policyOffset);
    writeU64(out, 48, policySize);
    writeU32(out, 56, 5);

    const names = "main\0main.npdm\0";

    if (names.length !== PFS0_NAMES_SIZE) {
        throw new Error("internal PFS0 header layout mismatch");
    }

    for (let i = 0; i < names.length; i++) {
        out[PFS0_NAMES_OFFSET + i] = names.charCodeAt(i);
    }

    for (let i = 0; i < mainSize; i++) {
        out[PFS0_HEADER_SIZE + i] = Number(mainBytes[i]) & 0xff;
    }
    const policyStart = PFS0_HEADER_SIZE + policyOffset;
    for (let i = 0; i < policySize; i++) {
        out[policyStart + i] = policy[i];
    }
    return out;
}

// Ensure the cached PFS0 on SD equals packageBytes. Uses zero commits on a
// cache hit and exactly one commit when writing. `io` methods are synchronous
// filesystem primitives (no awaits between write and commit).
export function ensureRoDonorCache(io, packageBytes, paths = null) {
    const dirPath = (paths && paths.dirPath) || DONOR_CACHE_DIR;
    const filePath = (paths && paths.filePath) || DONOR_CACHE_PATH;
    let exists = false;
    try {
        exists = io.exists(filePath) === true;
    } catch {
        exists = false;
    }

    if (exists) {
        let existing = null;
        try {
            existing = io.readAll(filePath);
        } catch {
            existing = null;
        }

        if (existing !== null && sameBytes(existing, packageBytes)) {
            return {cache: "hit", size: packageBytes.length};
        }
    }

    io.ensureDir(dirPath);

    if (exists) {
        io.removeFile(filePath);
    }

    io.writeNewFile(filePath, packageBytes);
    io.commit();

    const back = io.readAll(filePath);

    if (!sameBytes(back, packageBytes)) {
        throw new Error("RO donor package readback differs after write");
    }

    return {cache: "write", size: packageBytes.length};
}
