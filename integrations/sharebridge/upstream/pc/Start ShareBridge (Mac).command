#!/bin/sh
# ShareBridge server: double-click to start (macOS).
cd "$(dirname "$0")" || exit 1
if command -v python3 >/dev/null 2>&1; then
    python3 relay_server.py
else
    echo "Python 3 is needed: get it from https://www.python.org/downloads/"
fi
printf "Press Enter to close this window."
read -r _
