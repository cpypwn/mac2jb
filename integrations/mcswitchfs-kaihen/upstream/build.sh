#!/bin/sh
#
# build.sh — one entry point for building, testing and releasing.
#
# Usage:
#   ./build.sh            test build: loader + chain + SD tree + persist set
#   ./build.sh release    test build + the release artifact (folder + zip)
#   ./build.sh check      lint, style and tests
#   ./build.sh fetch      fetch + verify the pinned kaiHEN release
#   ./build.sh clean      remove dist/ and .build/
#
set -eu

cd "$(dirname "$0")"

mode="${1:-test}"

step() {
    printf '\n=== %s ===\n' "$1"
}

ensure_deps() {
    if [ ! -d node_modules ]; then
        echo "node_modules missing - running npm install"
        npm install
    fi
}

test_build() {
    ensure_deps

    step "build loader (dist/core.js)"
    npm run build

    step "build chain part 1 (dist/core-chain.js)"
    node tools/overlay.mjs

    step "stage the SD tree (.build/sd-root/)"
    node tools/stage-sd.mjs

    step "build the persist set (dist/persist/)"
    node tools/persist-build.mjs

    step "test build complete"
    echo "  dist/core-chain.js  - chain part 1 (network send / save-first gate)"
    echo "  .build/sd-root/     - SD card tree (copy its contents to the card)"
    echo "  dist/persist/       - persist set (node persist-send.mjs <console-ip>)"
}

release_build() {
    test_build

    step "package the release artifact"
    node tools/package-release.mjs

    step "release ready"
    echo "  upload dist/release/MCSwitchFS-kaiHEN-v*.zip as the release asset"
}

case "$mode" in
    test)
        test_build
        ;;
    release)
        release_build
        ;;
    check)
        ensure_deps
        npm run check
        ;;
    fetch)
        node tools/fetch-release.mjs "${@:2}"
        ;;
    clean)
        rm -rf dist .build
        echo "removed dist/ and .build/"
        ;;
    *)
        echo "usage: ./build.sh [test|release|check|fetch|clean] [fetch args]" >&2
        exit 1
        ;;
esac