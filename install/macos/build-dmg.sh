#!/usr/bin/env bash
set -euo pipefail

# Builds a double-clickable macOS DMG containing:
#   1. Install SONARAY Agent.pkg  (zero-Terminal GUI installer + auto-start LaunchAgent)
#   2. Uninstall SONARAY Agent.app (zero-Terminal GUI uninstaller)
#   3. Open Dashboard.webloc       (shortcut to http://127.0.0.1:9001)
#   4. Panduan Singkat.txt

VERSION="1.0.0"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_SRC="$(cd "${SCRIPT_DIR}/../.." && pwd)"
DIST_DIR="${AGENT_SRC}/dist"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/sonaray-dmg-build.XXXXXX")"
trap 'rm -rf "${WORK_DIR}"' EXIT

APP_SUPPORT_REL="Library/Application Support/SonarRayUnifiedAgent"
PKG_ROOT="${WORK_DIR}/pkg-root"
PKG_SCRIPTS="${WORK_DIR}/pkg-scripts"
DMG_STAGE="${WORK_DIR}/dmg-stage"
PKG_COMPONENT="${WORK_DIR}/SonarRayComponent.pkg"
PKG_FINAL="${DMG_STAGE}/Install SONARAY Agent.pkg"
DMG_OUT="${DIST_DIR}/SONARAY-Unified-Agent-${VERSION}.dmg"

mkdir -p "${DIST_DIR}" "${PKG_ROOT}/${APP_SUPPORT_REL}/app" "${PKG_SCRIPTS}" "${DMG_STAGE}"

echo "[1/5] Staging application files..."
mkdir -p "${PKG_ROOT}/Applications"
cp -R "${AGENT_SRC}/src" "${PKG_ROOT}/${APP_SUPPORT_REL}/app/src"
cp -R "${AGENT_SRC}/config" "${PKG_ROOT}/${APP_SUPPORT_REL}/app/config"
cp "${AGENT_SRC}/package.json" "${PKG_ROOT}/${APP_SUPPORT_REL}/app/package.json"
chmod +x "${PKG_ROOT}/${APP_SUPPORT_REL}/app/src/index.js"

# Create a GUI helper app in /Applications (like Discord) to check status or restart cleanly
cat > "${WORK_DIR}/launcher.applescript" <<'APPLESCRIPT'
set choice to button returned of (display dialog "SONARAY Print Server berjalan otomatis di background (port 9001/9002).\n\nPilih tindakan:" buttons {"Tutup", "Restart Server", "Buka Dashboard"} default button "Buka Dashboard" with title "SONARAY Print Server")
if choice is "Buka Dashboard" then
	open location "http://127.0.0.1:9001"
else if choice is "Restart Server" then
	try
		do shell script "/bin/launchctl kickstart -k gui/$(id -u)/com.sonaray.unified-agent || /bin/launchctl load -w /Library/LaunchAgents/com.sonaray.unified-agent.plist"
		display dialog "SONARAY Print Server berhasil di-restart dan aktif di http://127.0.0.1:9001" buttons {"OK"} default button "OK" with title "SONARAY Print Server"
	on error errMsg
		display dialog "Gagal restart: " & errMsg buttons {"OK"} default button "OK" with icon stop with title "SONARAY Print Server"
	end try
end if
APPLESCRIPT
osacompile -o "${PKG_ROOT}/Applications/SONARAY Print Server.app" "${WORK_DIR}/launcher.applescript"

# Runtime wrapper dynamically discovers Node.js on Apple Silicon, Intel, Homebrew, nvm, or system PATH
cat > "${PKG_ROOT}/${APP_SUPPORT_REL}/run-agent.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"
APP_ENTRY="/Library/Application Support/SonarRayUnifiedAgent/app/src/index.js"

find_node() {
  for candidate in \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    /usr/bin/node \
    "${HOME}/.volta/bin/node" \
    "${HOME}/.asdf/shims/node"; do
    if [ -x "${candidate}" ]; then
      echo "${candidate}"
      return 0
    fi
  done
  if [ -d "${HOME}/.nvm/versions/node" ]; then
    local latest
    latest="$(ls -1d "${HOME}/.nvm/versions/node/"v* 2>/dev/null | sort -V | tail -n 1 || true)"
    if [ -n "${latest}" ] && [ -x "${latest}/bin/node" ]; then
      echo "${latest}/bin/node"
      return 0
    fi
  fi
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  return 1
}

NODE_BIN="$(find_node || true)"
if [ -z "${NODE_BIN}" ]; then
  echo "ERROR: Node.js (>=18) not found." >&2
  exit 127
fi

exec "${NODE_BIN}" "${APP_ENTRY}"
EOF
chmod +x "${PKG_ROOT}/${APP_SUPPORT_REL}/run-agent.sh"

cat > "${PKG_ROOT}/${APP_SUPPORT_REL}/uninstall.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

PLIST="/Library/LaunchAgents/com.sonaray.unified-agent.plist"
CONSOLE_USER="$(stat -f '%Su' /dev/console 2>/dev/null || true)"
if [ -n "${CONSOLE_USER}" ] && [ "${CONSOLE_USER}" != "root" ]; then
  USER_UID="$(id -u "${CONSOLE_USER}" 2>/dev/null || true)"
  if [ -n "${USER_UID}" ]; then
    launchctl asuser "${USER_UID}" launchctl bootout "gui/${USER_UID}" "${PLIST}" >/dev/null 2>&1 || \
    launchctl asuser "${USER_UID}" launchctl unload "${PLIST}" >/dev/null 2>&1 || true
  fi
fi
rm -f "${PLIST}"
pkill -f "SonarRayUnifiedAgent/app/src/index.js" >/dev/null 2>&1 || true
rm -rf "/Library/Application Support/SonarRayUnifiedAgent"
rm -rf "/Applications/SONARAY Print Server.app"
EOF
chmod +x "${PKG_ROOT}/${APP_SUPPORT_REL}/uninstall.sh"

echo "[2/5] Writing PKG postinstall script..."
cat > "${PKG_SCRIPTS}/postinstall" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/Library/Application Support/SonarRayUnifiedAgent"
PLIST_PATH="/Library/LaunchAgents/com.sonaray.unified-agent.plist"
CONSOLE_USER="$(stat -f '%Su' /dev/console 2>/dev/null || true)"
USER_UID=""
USER_HOME=""
if [ -n "${CONSOLE_USER}" ] && [ "${CONSOLE_USER}" != "root" ]; then
  USER_UID="$(id -u "${CONSOLE_USER}" 2>/dev/null || true)"
  USER_HOME="$(dscl . -read "/Users/${CONSOLE_USER}" NFSHomeDirectory 2>/dev/null | awk '{print $2}' || true)"
fi

# Create global LaunchAgent so background service starts automatically for logged-in users
mkdir -p /Library/LaunchAgents /Users/Shared/SonarRayUnifiedAgent
chmod 777 /Users/Shared/SonarRayUnifiedAgent
cat > "${PLIST_PATH}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.sonaray.unified-agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${APP_DIR}/run-agent.sh</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>${APP_DIR}/app</string>
  <key>ProcessType</key>
  <string>Background</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>/Users/Shared/SonarRayUnifiedAgent/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/Shared/SonarRayUnifiedAgent/launchd.err.log</string>
</dict>
</plist>
PLIST
chmod 644 "${PLIST_PATH}"
chown root:wheel "${PLIST_PATH}"

# Check if Node.js exists on target MacBook
NODE_FOUND=""
for c in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
  if [ -x "${c}" ]; then NODE_FOUND="${c}"; break; fi
done
if [ -z "${NODE_FOUND}" ] && [ -n "${USER_HOME}" ] && [ -d "${USER_HOME}/.nvm/versions/node" ]; then
  NODE_FOUND="$(ls -1d "${USER_HOME}/.nvm/versions/node/"v* 2>/dev/null | sort -V | tail -n 1 || true)"
fi

# Pre-create user config (65x45 mm, Portrait, Margin 0) if absent
if [ -n "${USER_HOME}" ] && [ -n "${CONSOLE_USER}" ]; then
  DATA_DIR="${USER_HOME}/Library/Application Support/SonarRayUnifiedAgent"
  if [ ! -f "${DATA_DIR}/config.json" ]; then
    mkdir -p "${DATA_DIR}/logs" "${DATA_DIR}/queue"
    cat > "${DATA_DIR}/config.json" <<CFG
{
  "host": "127.0.0.1",
  "httpPort": 9001,
  "wsPort": 9002,
  "enableTls": false,
  "printer": {
    "model": "SONARAY SL-3240RZ"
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
CFG
    chown -R "${CONSOLE_USER}":staff "${DATA_DIR}" 2>/dev/null || true
  fi
fi

# Immediately start background service for the active GUI user
if [ -n "${NODE_FOUND}" ] && [ -n "${USER_UID}" ]; then
  launchctl asuser "${USER_UID}" launchctl bootout "gui/${USER_UID}" "${PLIST_PATH}" >/dev/null 2>&1 || true
  launchctl asuser "${USER_UID}" launchctl bootstrap "gui/${USER_UID}" "${PLIST_PATH}" >/dev/null 2>&1 || \
  launchctl asuser "${USER_UID}" launchctl load -w "${PLIST_PATH}" >/dev/null 2>&1 || true
elif [ -z "${NODE_FOUND}" ] && [ -n "${USER_UID}" ]; then
  # Friendly native GUI alert if Node.js is not yet installed (no silent failure)
  launchctl asuser "${USER_UID}" osascript -e 'display dialog "SONARAY Unified Agent sudah terpasang, tetapi Node.js (>=18) belum ditemukan di Mac ini.\n\nSetelah Anda memasang Node.js dari nodejs.org, agent akan otomatis berjalan di background." buttons {"Buka nodejs.org", "Nanti"} default button "Buka nodejs.org" with title "SONARAY Unified Agent"' >/dev/null 2>&1 && \
  launchctl asuser "${USER_UID}" open "https://nodejs.org/en/download" >/dev/null 2>&1 || true
fi

exit 0
EOF
chmod +x "${PKG_SCRIPTS}/postinstall"

echo "[3/5] Building macOS Installer PKG..."
pkgbuild \
  --root "${PKG_ROOT}" \
  --scripts "${PKG_SCRIPTS}" \
  --identifier "com.sonaray.unified-agent" \
  --version "${VERSION}" \
  --install-location "/" \
  "${PKG_COMPONENT}"

cat > "${WORK_DIR}/distribution.xml" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="1">
  <title>SONARAY Unified Print &amp; RFID Agent ${VERSION}</title>
  <options customize="never" require-scripts="false" hostArchitectures="arm64,x86_64"/>
  <choices-outline>
    <line choice="default">
      <line choice="com.sonaray.unified-agent"/>
    </line>
  </choices-outline>
  <choice id="default"/>
  <choice id="com.sonaray.unified-agent" visible="false">
    <pkg-ref id="com.sonaray.unified-agent"/>
  </choice>
  <pkg-ref id="com.sonaray.unified-agent" version="${VERSION}" onConclusion="none">SonarRayComponent.pkg</pkg-ref>
</installer-gui-script>
EOF

productbuild \
  --distribution "${WORK_DIR}/distribution.xml" \
  --package-path "${WORK_DIR}" \
  "${PKG_FINAL}"

echo "[4/5] Creating GUI Uninstaller app & dashboard shortcut..."
cat > "${WORK_DIR}/uninstall.applescript" <<'APPLESCRIPT'
set confirmResult to display dialog "Hapus SONARAY Unified Agent dan hentikan layanan background?" buttons {"Batal", "Uninstall"} default button "Batal" with title "Uninstall SONARAY Agent" with icon caution
if button returned of confirmResult is "Uninstall" then
	try
		do shell script "/bin/bash '/Library/Application Support/SonarRayUnifiedAgent/uninstall.sh'" with administrator privileges
		display dialog "SONARAY Unified Agent berhasil dihapus." buttons {"OK"} default button "OK" with title "Uninstall Selesai"
	on error errMsg
		display dialog "Gagal menghapus: " & errMsg buttons {"OK"} default button "OK" with title "Uninstall Gagal" with icon stop
	end try
end if
APPLESCRIPT
osacompile -o "${DMG_STAGE}/Uninstall SONARAY Agent.app" "${WORK_DIR}/uninstall.applescript"

cat > "${DMG_STAGE}/Open Dashboard.webloc" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>URL</key>
  <string>http://127.0.0.1:9001</string>
</dict>
</plist>
EOF

cat > "${DMG_STAGE}/Panduan Singkat.txt" <<'EOF'
SONARAY Unified Print & RFID Agent (macOS)
==========================================

1. Klik dua kali "Install SONARAY Agent.pkg" (tanpa perlu buka Terminal).
   (Jika macOS Gatekeeper memblokir karena belum notarized Apple:
    Klik kanan file .pkg -> Open -> Open.)
2. Setelah selesai, agent langsung berjalan otomatis di background
   (otomatis menyala lagi setiap Mac di-restart / login).
3. Klik dua kali "Open Dashboard.webloc" untuk membuka http://127.0.0.1:9001
   (cek printer, ukuran label default 65x45mm margin 0, dan Test Print).
4. Untuk menghapus kapan saja, klik dua kali "Uninstall SONARAY Agent.app".

Catatan: Membutuhkan Node.js >= 18 (unduh di https://nodejs.org bila belum ada).
EOF

echo "[5/5] Creating DMG image..."
rm -f "${DMG_OUT}"
hdiutil create \
  -volname "SONARAY Unified Agent" \
  -srcfolder "${DMG_STAGE}" \
  -ov \
  -format UDZO \
  "${DMG_OUT}"

echo ""
echo "SUCCESS: ${DMG_OUT}"
ls -lh "${DMG_OUT}"
