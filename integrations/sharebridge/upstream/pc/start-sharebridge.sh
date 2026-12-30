#!/bin/sh
# ShareBridge server (Linux): sh start-sharebridge.sh
cd "$(dirname "$0")" || exit 1
exec python3 relay_server.py "$@"
