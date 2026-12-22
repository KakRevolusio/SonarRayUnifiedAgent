#!/usr/bin/env bash
set -euo pipefail

# SONARAY SL-3240RZ Unified Agent Installer for macOS (with multi-scenario fallbacks)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_SRC="$(cd "${SCRIPT_DIR}/../.." && pwd)"
INSTALL_DIR="${HOME}/Library/Application Support/SonarRayUnifiedAgent/app"
DATA_DIR="${HOME}/Library/Application Support/SonarRayUnifiedAgent"
PLIST_PATH="${HOME}/Library/LaunchAgents/com.sonaray.unified-agent.plist"
PRINTER_IP="${SONARAY_PRINTER_IP:-}"
PRINTER_PORT="${SONARAY_PRINTER_PORT:-9100}"

echo "=== SONARAY Unified Agent Installer (macOS) ==="

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js (>=18) is required. Install via https://nodejs.org or 'brew install node'."
  exit 1
fi
NODE_BIN="$(command -v node)"
echo "Node.js: ${NODE_BIN} ($("${NODE_BIN}" --version))"

mkdir -p "${INSTALL_DIR}" "${DATA_DIR}/logs" "${DATA_DIR}/queue" "${HOME}/Library/LaunchAgents"
rm -rf "${INSTALL_DIR}/src" "${INSTALL_DIR}/config"
cp -R "${AGENT_SRC}/src" "${INSTALL_DIR}/src"
cp -R "${AGENT_SRC}/config" "${INSTALL_DIR}/config"
cp "${AGENT_SRC}/package.json" "${INSTALL_DIR}/package.json"

# Write default user config (65x45 mm, Portrait, Margin 0) if absent
if [ ! -f "${DATA_DIR}/config.json" ]; then
  cat > "${DATA_DIR}/config.json" <<EOF
{
  "host": "127.0.0.1",
  "httpPort": 9001,
  "wsPort": 9002,
  "enableTls": false,
  "printer": {
    "model": "SONARAY SL-3240RZ",
    "networkHost": "${PRINTER_IP}",
    "networkPort": ${PRINTER_PORT}
  },
  "label": {
    "unit": "mm",
    "orientation": "portrait",
    "widthMm": 65.0,
    "heightMm": 45.0,
    "dpi": 203,
    "marginTopMm": 0.0,
    "marginRightMm": 0.0,
    "marginBottomMm": 0.0,
    "marginLeftMm": 0.0
  },
  "vendorProxy": {
    "enabled": false
  }
}
EOF
fi

# Optional CUPS raw queue detection hint
if command -v lpstat >/dev/null 2>&1; then
  if lpstat -a 2>/dev/null | grep -qiE "SONARAY|SL-?3240"; then
    echo "OK: Found matching CUPS printer queue."
  else
    echo "NOTE: No CUPS queue matching SONARAY SL-3240RZ yet."
    echo "      Agent will automatically try direct-usb (/dev/cu.usb*), raw-tcp (${PRINTER_PORT}), or offline spool-queue."
  fi
fi

# Background auto-start fallback chain:
# Scenario A: launchd LaunchAgent
AUTOSTART_OK=0
cat > "${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.sonaray.unified-agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${INSTALL_DIR}/src/index.js</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>SONARAY_DATA_DIR</key>
    <string>${DATA_DIR}</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>${INSTALL_DIR}</string>
  <key>ProcessType</key>
  <string>Background</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${DATA_DIR}/logs/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>${DATA_DIR}/logs/launchd.err.log</string>
</dict>
</plist>
EOF

if launchctl bootout "gui/$(id -u)" "${PLIST_PATH}" >/dev/null 2>&1; then true; fi
if launchctl bootstrap "gui/$(id -u)" "${PLIST_PATH}" >/dev/null 2>&1 || launchctl load -w "${PLIST_PATH}" >/dev/null 2>&1; then
  echo "OK: Registered launchd LaunchAgent (auto-starts at login & auto-restarts on crash)."
  AUTOSTART_OK=1
fi

# Scenario B: fallback to background nohup + shell profile marker
if [ "${AUTOSTART_OK}" -eq 0 ]; then
  echo "WARN: launchctl unavailable — falling back to direct background daemon."
  LAUNCHER="${INSTALL_DIR}/start-bg.sh"
  cat > "${LAUNCHER}" <<EOF
#!/usr/bin/env bash
if ! pgrep -f "${INSTALL_DIR}/src/index.js" >/dev/null 2>&1; then
  SONARAY_DATA_DIR="${DATA_DIR}" nohup "${NODE_BIN}" "${INSTALL_DIR}/src/index.js" >> "${DATA_DIR}/logs/daemon.log" 2>&1 &
fi
EOF
  chmod +x "${LAUNCHER}"
  "${LAUNCHER}"
fi

sleep 1
if command -v curl >/dev/null 2>&1; then
  echo "Health check:"
  curl -sS "http://127.0.0.1:9001/health" || true
  echo ""
fi
echo "Dashboard: http://127.0.0.1:9001"
