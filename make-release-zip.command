#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")"

# Verify required release files exist.
for path in \
    README.md \
    LICENSE \
    .gitignore \
    .github \
    Makefile \
    sender.c \
    commands.c \
    keyboard.c \
    civswitch-hid.c \
    indent-test.bas \
    upstream.lock \
    vendor/libusbd/Makefile \
    vendor/libusbd/LICENSE-APSL-2.0.txt \
    vendor/macos_usb_gadget_poc/LICENSE-APSL-2.0.txt \
    vendor/ns2jb/run.cjs \
    assets/bootstrap.bas \
    assets/bootstrap.bas.sha256
do
    [[ -e "$path" ]] || {
        echo "Missing package input: $path" >&2
        exit 1
    }
done

# Verify bootstrap integrity.
shasum -a 256 -c assets/bootstrap.bas.sha256

# Reject nested Git metadata.
[[ ! -e vendor/.git ]] || {
    echo "Nested Git metadata detected" >&2
    exit 1
}

# Create temporary packaging directory.
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/mac2jb"

# Copy release source files.
for item in \
    README.md \
    LICENSE \
    .gitignore \
    .github \
    Makefile \
    sender.c \
    commands.c \
    keyboard.c \
    civswitch-hid.c \
    mac2jb.command \
    setup.sh \
    fetch-bootstrap.sh \
    indent-test.bas \
    upstream.lock \
    make-release-zip.command \
    scripts \
    integrations \
    gui \
    packaging \
    drivers \
    assets \
    vendor
do
    if [[ -e "$item" ]]; then
        cp -R "$item" "$TMP/mac2jb/"
    fi
done

# Record the source build identity.
python3 - "$PWD/gui/Info.plist" "$TMP/mac2jb" <<'PYTEST'
import json, plistlib, sys
from pathlib import Path
info, stage = map(Path, sys.argv[1:])
test = plistlib.loads(info.read_bytes()).get('MAC2JBTestBuild') is True
(stage/'packaging/test-build.json').write_text(json.dumps({'testBuild':test})+'\n')
PYTEST

# Exclude generated runtime data, memory captures, and session logs.
rm -rf "$TMP/mac2jb/vendor/ns2jb/runs"
rm -rf "$TMP/mac2jb/vendor/ns2jb/dumps"
for removed in \
    vendor/IZ2S-Platform vendor/IZDOOM vendor/BlitBun \
    vendor/ns2jb-hosts/izmysh-legacy \
    vendor/MintBrew vendor/HBLauncher vendor/GPUBrewLauncher \
    integrations/mintbrew-native \
    scripts/gui-native-hblauncher.cjs scripts/gui-custom-homebrew.cjs \
    scripts/gui-hblauncher.cjs scripts/gui-gpubrewlauncher.cjs \
    scripts/custom-rpc-package.cjs scripts/check-custom-launcher-bundle.cjs \
    scripts/check-homebrew-runtime.cjs scripts/prepare-homebrew-runtime.py \
    packaging/GPUBrewLauncher-provenance.json packaging/GPUBrewLauncher-SHA256SUMS \
    packaging/HBLauncher-v0.2.0-SHA256SUMS packaging/homebrew-runtime.lock.json \
    packaging/homebrew packaging/licenses/python-3.13.17 \
    assets/homebrew-apps scripts/prepare-homebrew-apps.cjs \
    packaging/ftpd-sb-v0.1.0-SHA256SUMS packaging/ftpd-sb-v0.1.0-release-SHA256SUMS \
    packaging/ftpd-sb-v0.1.0-provenance.json \
    integrations/civswitch/send-payload.cjs integrations/civswitch/send-payload.test.cjs \
    integrations/civswitchfs-kaihen/upstream/dist/chain.js \
    gui/ArtemisHTTPView.swift gui/ArtemisUpdateChecker.swift \
    scripts/test-artemis-http.sh scripts/test-artemis-http.swift \
    scripts/test-artemis-update.sh scripts/test-artemis-update.swift \
    gui/ArtemisFSModel.swift gui/CivSwitchFSModel.swift \
    integrations/artemis-fs scripts/prepare-artemis-fs.cjs \
    integrations/civswitch/fs-host.cjs integrations/civswitch/fs-host.test.cjs \
    integrations/civswitch/fs-preflight.js scripts/prepare-civswitch-savekit.cjs \
    scripts/gui-ouncecake-civ7.cjs scripts/test-gui-ouncecake-civ7.cjs \
    vendor/OunceCake-Civ7 packaging/OunceCake-Civ7-provenance.json \
    packaging/OunceCake-Civ7-SHA256SUMS \
    vendor/ns2-savekit/tools/artemis-http.cjs vendor/ns2-savekit/tools/transports \
    vendor/ns2-savekit/tests/test_artemis_http.cjs \
    scripts/test-webkit-staging.sh scripts/test-webkit-staging.swift \
    integrations/mintbrew-file-explorer integrations/mintnes \
    scripts/gui-mintbrew.cjs scripts/prepare-mintbrew.cjs \
    integrations/izlauncher-shell integrations/blitbun integrations/vacootube \
    integrations/civswitch-control-center vendor/CivSwitch-ControlCenter \
    integrations/izdoom integrations/mintbrew-iz-exchange \
    integrations/super-file-bros integrations/civswitch/izlauncher-save \
    scripts/gui-izlauncher.cjs scripts/gui-civswitch-izlauncher.cjs \
    scripts/gui-civswitch-izlauncher-save.cjs scripts/prepare-izlauncher.cjs \
    scripts/check-izlauncher-runtime.cjs scripts/izlauncher-modules.cjs \
    scripts/izlauncher-panel.cjs scripts/stage-custom-izmodule.cjs \
    scripts/build-seedsow-full-showcase.cjs \
    integrations/civswitch/hello.js integrations/civswitch/send-hello.cjs \
    integrations/civswitch/send-hello.test.cjs \
    integrations/balatro-rce/balatro-cpypwn-showcase.zip \
    integrations/balatro-rce/showcase.lua integrations/balatro-rce/build-showcase.py \
    integrations/seedsow-lua \
    integrations/ns2jb-showcase \
    integrations/artemis/cpypwn-showcase.lua \
    integrations/artemis/cpypwn-kaleidoscope.lua \
    integrations/artemis/cpypwn-full-showcase.lua \
    integrations/artemis/README-seedsow-full-showcase.txt \
    integrations/artemis/seedsowhax-v1-mac2jb.zip \
    integrations/artemis/norahax-v1-mac2jb.zip \
    integrations/artemis/seedsowhax-v2-mac2jb.zip \
    integrations/artemis/norahax-v2-mac2jb.zip \
    integrations/artemis/hamihax-v2-mac2jb.zip \
    integrations/artemis/norahax-nora1-mac2jb.zip \
    integrations/gravcirc-rce/GC-v1.1-cpypwn-showcase.zip \
    integrations/gravcirc-rce/cpypwn-circuit-showcase.lua \
    integrations/gravcirc-rce/build-cpypwn-save.py \
    integrations/gravcirc-rce/send-showcase.py \
    packaging/IZ2S-Platform-provenance.json packaging/IZ2S-Platform-SHA256SUMS \
    packaging/IZMYSH-legacy-provenance.json packaging/IZMYSH-legacy-SHA256SUMS \
    packaging/IZCIVSwitch-izlauncher-save.json \
    scripts/gui-savekit.cjs scripts/test-gui-savekit.cjs \
    scripts/build-artemis-bundles.cjs scripts/seedsow-full-save.cjs \
    integrations/artemis integrations/balatro-rce integrations/gravcirc-rce \
    integrations/seedsow-editor-pro \
    packaging/ArtemisLauncher-v1.json packaging/ArtemisLauncher-v2.json \
    packaging/ArtemisLauncher-nora1.json packaging/ArtemisLauncher-bundles.json \
    packaging/ArtemisLauncher-upstream-saves.json packaging/ArtemisLauncher-seedsow-full.json \
    packaging/SeedsowEditorPro-v0.4.0.json \
    packaging/GravCirc-v1.1.json packaging/GravCirc-v1.1-SHA256SUMS \
    vendor/ns2-savekit/Seedsow-Lua-Editor-Save.zip vendor/ns2-savekit/EDITOR-LICENSE \
    vendor/ns2-savekit/EDITOR-THIRD-PARTY-NOTICES.md
do
    rm -rf "$TMP/mac2jb/$removed"
done

# A source package must not include executable kernel extensions, machine-local
# Xcode data, or the unused unlicensed upstream USB-device example.
rm -rf "$TMP/mac2jb/vendor/macos_usb_gadget_poc/usbgadget.kext" \
       "$TMP/mac2jb/vendor/macos_usb_gadget_poc/usb_device"
find "$TMP/mac2jb" -type d \( -name xcuserdata -o -name project.xcworkspace -o -name __pycache__ -o -name '*.dSYM' \) -prune -exec rm -rf {} +

# Remove compiled binaries and local artifacts.
find "$TMP/mac2jb" -type f \( \
    -name '.DS_Store' -o \
    -name '._*' -o \
    -name '*.o' -o \
    -name '*.pyc' -o \
    -name '*.dylib' -o \
    -name 'mac2jb-send' -o \
    -name 'mac2jb-commands' -o \
    -name 'mac2jb-keyboard' -o \
    -name '*.log' -o \
    -name '*.xcuserstate' -o \
    -name '*.kate-swp' \
\) -delete

# Remove additional Git metadata if present.
find "$TMP/mac2jb" -name '.git' -type d -prune -exec rm -rf {} +

# Create release archive.
OUT="$PWD/mac2jb-complete.zip"
rm -f "$OUT"

(
    cd "$TMP"
    /usr/bin/ditto -c -k --norsrc --keepParent mac2jb "$OUT"
)

echo "Created release archive: $OUT"
echo "Runtime session data excluded."
