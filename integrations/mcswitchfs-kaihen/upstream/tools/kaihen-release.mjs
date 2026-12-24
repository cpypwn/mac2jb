/*
 * kaihen-release.mjs — the pinned kaiHEN release: one manifest, shared resolution.
 *
 * kaihen-release.json (repo root) pins the exact release this repository
 * builds against: identity, zip name, extraction directory, sha256 + size,
 * and the download URL. stage-sd.mjs, package-release.mjs and
 * fetch-release.mjs all resolve through here, so there is exactly one place
 * that says which release the build consumes.
 *
 * Pinning policy: never point url at a "latest" alias or a floating tag.
 * Bumping the release means editing the manifest (url + zipName + hashes
 * together), re-running the full build, and re-proving on console — a moved
 * or newer asset fails fetch-release's sha256/size check by design.
 */

import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PIN_PATH = path.join(ROOT, "kaihen-release.json");

const SHA_RE = /^[0-9a-f]{64}$/;

/**
 * Read + validate the release pin. Throws on a missing or malformed
 * manifest — every consumer fails loudly rather than guessing a release.
 */
export function readReleasePin() {
    if (!fs.existsSync(PIN_PATH)) {
        throw new Error("release pin missing: kaihen-release.json (repo root)");
    }

    const pin = JSON.parse(fs.readFileSync(PIN_PATH, "utf8"));
    const strings = ["release", "zipName", "extractDir", "url"];

    for (const field of strings) {
        if (typeof pin[field] !== "string") {
            throw new Error("release pin field not a string: " + field);
        }
    }

    if (typeof pin.zipSha256 !== "string" || !SHA_RE.test(pin.zipSha256)) {
        throw new Error("release pin zipSha256 is not a sha256 hex string");
    }

    if (!Number.isInteger(pin.zipBytes) || pin.zipBytes <= 0) {
        throw new Error("release pin zipBytes is not a positive integer");
    }

    if (pin.extractDir.includes("/") || pin.extractDir.includes("\\") ||
        pin.extractDir === "." || pin.extractDir === "..") {
        throw new Error("release pin extractDir must be a plain directory name");
    }

    if (pin.zipName.includes("/")) {
        throw new Error("release pin zipName must be a plain file name");
    }

    return pin;
}

/** The unpacked release's expected location: next to the repository. */
export function releaseDir(pin) {
    return path.join(ROOT, "..", pin.extractDir);
}

/**
 * Resolve the release directory: --dir / --release wins; otherwise the
 * pinned extractDir next to the repository must exist (fetch it with
 * tools/fetch-release.mjs). Returns {pin, dir}.
 */
export function resolveReleaseDir(explicit) {
    const pin = readReleasePin();

    if (explicit !== "" && explicit !== undefined) {
        const dir = path.resolve(explicit);

        if (!fs.existsSync(dir)) {
            throw new Error("release directory not found: " + dir);
        }

        return {pin, dir};
    }

    const dir = releaseDir(pin);

    if (!fs.existsSync(dir)) {
        throw new Error("pinned kaiHEN release not found: " + dir +
            "\nfetch it with: node tools/fetch-release.mjs (or pass the " +
            "directory explicitly)");
    }

    return {pin, dir};
}