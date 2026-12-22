#!/usr/bin/env bash
set -euo pipefail

if command -v systemctl >/dev/null 2>&1; then
  systemctl --user disable --now sonaray-unified-agent.service >/dev/null 2>&1 || true
  rm -f "${HOME}/.config/systemd/user/sonaray-unified-agent.service"
  systemctl --user daemon-reload >/dev/null 2>&1 || true
fi
rm -f "${HOME}/.config/autostart/sonaray-unified-agent.desktop"
pkill -f "sonaray-unified-agent/app/src/index.js" >/dev/null 2>&1 || true
echo "SONARAY Unified Agent stopped & autostart entries removed."
