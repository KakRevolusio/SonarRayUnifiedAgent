#!/usr/bin/env bash
set -euo pipefail

# SONARAY SL-3240RZ Unified Agent Installer for Linux (with multi-scenario fallbacks)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_SRC="$(cd "${SCRIPT_DIR}/../.." && pwd)"
INSTALL_DIR="${XDG_DATA_HOME:-${HOME}/.local/share}/sonaray-unified-agent/app"
DATA_DIR="${XDG_DATA_HOME:-${HOME}/.local/share}/sonaray-unified-agent"
PRINTER_IP="${SONARAY_PRINTER_IP:-}"
PRINTER_PORT="${SONARAY_PRINTER_PORT:-9100}"

echo "=== SONARAY Unified Agent Installer (Linux) ==="

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js (>=18) is required. Install via your package manager (e.g. sudo apt install nodejs) or https://nodejs.org."
  exit 1
fi
NODE_BIN="$(command -v node)"
echo "Node.js: ${NODE_BIN} ($("${NODE_BIN}" --version))"

# Check PDF rasterizer availability (needed for printing PDF from website)
if command -v pdftoppm >/dev/null 2>&1; then
  echo "OK: PDF rasterizer found (pdftoppm)."
elif command -v gs >/dev/null 2>&1; then
  echo "OK: PDF rasterizer found (Ghostscript)."
else
  echo "WARN: pdftoppm/gs not found. For printing PDF labels from website, install poppler-utils:"
  echo "      Ubuntu/Debian: sudo apt install poppler-utils"
  echo "      Fedora/RHEL  : sudo dnf install poppler-utils"
  echo "      Arch/Manjaro : sudo pacman -S poppler"
fi

mkdir -p "${INSTALL_DIR}" "${DATA_DIR}/logs" "${DATA_DIR}/queue"
rm -rf "${INSTALL_DIR}/src" "${INSTALL_DIR}/config"
cp -R "${AGENT_SRC}/src" "${INSTALL_DIR}/src"
cp -R "${AGENT_SRC}/config" "${INSTALL_DIR}/config"
cp "${AGENT_SRC}/package.json" "${INSTALL_DIR}/package.json"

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

# Suggest udev rule if running non-root
if [ "$(id -u)" -eq 0 ] && [ -d /etc/udev/rules.d ]; then
  cat > /etc/udev/rules.d/99-sonaray-printer.rules <<'EOF'
SUBSYSTEM=="usbmisc", KERNEL=="lp*", MODE="0666"
SUBSYSTEM=="usb", ATTR{bInterfaceClass}=="07", MODE="0666"
EOF
  udevadm control --reload-rules >/dev/null 2>&1 || true
  echo "OK: Installed udev rule for USB thermal printer access."
else
  echo "NOTE: If direct-usb (/dev/usb/lp*) gives permission denied, add your user to 'lp' group: sudo usermod -aG lp \$USER"
fi

# Background auto-start fallback chain:
# Scenario A: systemd --user service
AUTOSTART_OK=0
if command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
  SERVICE_DIR="${HOME}/.config/systemd/user"
  mkdir -p "${SERVICE_DIR}"
  cat > "${SERVICE_DIR}/sonaray-unified-agent.service" <<EOF
[Unit]
Description=SONARAY Unified Print & RFID Agent
After=network.target

[Service]
Type=simple
Environment=SONARAY_DATA_DIR=${DATA_DIR}
ExecStart=${NODE_BIN} ${INSTALL_DIR}/src/index.js
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now sonaray-unified-agent.service
  if command -v loginctl >/dev/null 2>&1; then
    loginctl enable-linger "${USER}" >/dev/null 2>&1 || true
  fi
  echo "OK: Enabled systemd --user service (persists across reboots)."
  AUTOSTART_OK=1
fi

# Scenario B: XDG autostart desktop entry
if [ "${AUTOSTART_OK}" -eq 0 ]; then
  AUTOSTART_DIR="${HOME}/.config/autostart"
  if mkdir -p "${AUTOSTART_DIR}" 2>/dev/null && cat > "${AUTOSTART_DIR}/sonaray-unified-agent.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=SONARAY Unified Agent
Exec=env SONARAY_DATA_DIR=${DATA_DIR} ${NODE_BIN} ${INSTALL_DIR}/src/index.js
Hidden=false
NoDisplay=true
X-GNOME-Autostart-enabled=true
EOF
  then
    echo "OK: Created XDG autostart entry."
    AUTOSTART_OK=1
    SONARAY_DATA_DIR="${DATA_DIR}" nohup "${NODE_BIN}" "${INSTALL_DIR}/src/index.js" >> "${DATA_DIR}/logs/daemon.log" 2>&1 &
  fi
fi

# Scenario C: crontab @reboot fallback
if [ "${AUTOSTART_OK}" -eq 0 ] && command -v crontab >/dev/null 2>&1; then
  (crontab -l 2>/dev/null | grep -v "sonaray-unified-agent" || true; echo "@reboot SONARAY_DATA_DIR=${DATA_DIR} ${NODE_BIN} ${INSTALL_DIR}/src/index.js >> ${DATA_DIR}/logs/daemon.log 2>&1") | crontab -
  echo "OK: Registered crontab @reboot fallback."
  SONARAY_DATA_DIR="${DATA_DIR}" nohup "${NODE_BIN}" "${INSTALL_DIR}/src/index.js" >> "${DATA_DIR}/logs/daemon.log" 2>&1 &
fi

sleep 1
if command -v curl >/dev/null 2>&1; then
  curl -sS "http://127.0.0.1:9001/health" || true
  echo ""
fi
echo "Dashboard: http://127.0.0.1:9001"
