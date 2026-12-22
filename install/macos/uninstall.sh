#!/usr/bin/env bash
set -euo pipefail

PLIST_PATH="${HOME}/Library/LaunchAgents/com.sonaray.unified-agent.plist"
if [ -f "${PLIST_PATH}" ]; then
  launchctl bootout "gui/$(id -u)" "${PLIST_PATH}" >/dev/null 2>&1 || launchctl unload "${PLIST_PATH}" >/dev/null 2>&1 || true
  rm -f "${PLIST_PATH}"
fi
pkill -f "SonarRayUnifiedAgent/app/src/index.js" >/dev/null 2>&1 || true
echo "SONARAY Unified Agent stopped & LaunchAgent removed."
