#!/usr/bin/env python3
"""
Cross-platform builder for Linux single-file installers (runs cleanly on macOS/Linux/Windows):
  1. dist/SONARAY-Unified-Agent-1.0.0-all.deb     (Debian/Ubuntu/Mint/Pop!_OS/etc., amd64 & arm64)
  2. dist/SONARAY-Unified-Agent-1.0.0-linux.run   (Universal self-extracting installer for ALL Linux distros)
"""
import base64
import gzip
import io
import os
import tarfile
import time
from pathlib import Path

VERSION = "1.0.0"
PKG_NAME = "sonaray-unified-agent"
SCRIPT_DIR = Path(__file__).resolve().parent
AGENT_DIR = SCRIPT_DIR.parent.parent
DIST_DIR = AGENT_DIR / "dist"
NOW = int(time.time())


def add_bytes(tf: tarfile.TarFile, arcname: str, data: bytes, mode: int = 0o644) -> None:
    info = tarfile.TarInfo(name=arcname)
    info.size = len(data)
    info.mode = mode
    info.uid = 0
    info.gid = 0
    info.uname = "root"
    info.gname = "root"
    info.mtime = NOW
    tf.addfile(info, io.BytesIO(data))


def add_dir(tf: tarfile.TarFile, arcname: str, mode: int = 0o755) -> None:
    info = tarfile.TarInfo(name=arcname)
    info.type = tarfile.DIRTYPE
    info.mode = mode
    info.uid = 0
    info.gid = 0
    info.uname = "root"
    info.gname = "root"
    info.mtime = NOW
    tf.addfile(info)


def make_targz(populate_fn) -> bytes:
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.GNU_FORMAT) as tf:
        populate_fn(tf)
    out = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=out, mtime=NOW) as gz:
        gz.write(raw.getvalue())
    return out.getvalue()


def write_ar_deb(out_path: Path, members: list[tuple[str, bytes]]) -> None:
    """Writes a strict POSIX/GNU ar archive compatible with dpkg & apt."""
    chunks = [b"!<arch>\n"]
    for name, content in members:
        assert len(name) <= 16, f"ar member name too long: {name}"
        header = (
            f"{name:<16}"
            f"{NOW:<12}"
            f"{0:<6}"
            f"{0:<6}"
            f"{'100644':<8}"
            f"{len(content):<10}"
            "`\n"
        ).encode("ascii")
        assert len(header) == 60
        chunks.append(header)
        chunks.append(content)
        if len(content) % 2 == 1:
            chunks.append(b"\n")
    out_path.write_bytes(b"".join(chunks))


def add_agent_tree(tf: tarfile.TarFile, prefix: str) -> None:
    add_dir(tf, prefix)
    add_bytes(tf, f"{prefix}/package.json", (AGENT_DIR / "package.json").read_bytes(), 0o644)
    for sub in ("src", "config"):
        base = AGENT_DIR / sub
        added_dirs = set()
        for root, dirs, files in os.walk(base):
            dirs[:] = sorted(d for d in dirs if not d.startswith("."))
            files = sorted(f for f in files if not f.startswith(".") and not f.startswith("._"))
            rel_root = Path(root).relative_to(AGENT_DIR).as_posix()
            arc_dir = f"{prefix}/{rel_root}"
            if arc_dir not in added_dirs:
                add_dir(tf, arc_dir, 0o755)
                added_dirs.add(arc_dir)
            for fn in files:
                fp = Path(root) / fn
                mode = 0o755 if fp.name == "index.js" else 0o644
                add_bytes(tf, f"{prefix}/{rel_root}/{fn}", fp.read_bytes(), mode)


def build_deb(out_path: Path) -> None:
    control_text = f"""Package: {PKG_NAME}
Version: {VERSION}
Section: utils
Priority: optional
Architecture: all
Depends: nodejs (>= 18) | nodejs
Recommends: poppler-utils, cups-client
Maintainer: SONARAY Local Integration <support@localhost>
Description: SONARAY SL-3240RZ Unified Print & RFID Local Agent
 Cross-platform background print and RFID bridge compatible with
 DSTP2xWebPrtServer (HTTP 9001 / WebSocket 9002) with automatic
 multi-scenario fallbacks (direct USB, CUPS RAW, TCP 9100, offline queue),
 default 65x45mm Portrait margin-0 ZPL formatting, and PDF-to-ZPL rendering.
"""

    postinst = r"""#!/bin/sh
set -e

if command -v udevadm >/dev/null 2>&1; then
  udevadm control --reload-rules >/dev/null 2>&1 || true
  udevadm trigger --subsystem-match=usbmisc >/dev/null 2>&1 || true
fi

TARGET_USER="${SUDO_USER:-}"
if [ -z "$TARGET_USER" ] || [ "$TARGET_USER" = "root" ]; then
  if command -v loginctl >/dev/null 2>&1; then
    TARGET_USER="$(loginctl list-users --no-legend 2>/dev/null | awk '$2 != "root" {print $2; exit}' || true)"
  fi
fi

if [ -n "$TARGET_USER" ] && [ "$TARGET_USER" != "root" ]; then
  USER_UID="$(id -u "$TARGET_USER" 2>/dev/null || true)"
  USER_HOME="$(getent passwd "$TARGET_USER" 2>/dev/null | cut -d: -f6 || true)"
  if [ -n "$USER_HOME" ]; then
    DATA_DIR="$USER_HOME/.local/share/sonaray-unified-agent"
    mkdir -p "$DATA_DIR/logs" "$DATA_DIR/queue"
    if [ ! -f "$DATA_DIR/config.json" ]; then
      cat > "$DATA_DIR/config.json" <<'CFG'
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
    fi
    chown -R "$TARGET_USER":"$(id -gn "$TARGET_USER")" "$DATA_DIR" 2>/dev/null || true
    # Add desktop user to lp group for direct /dev/usb/lp* access
    usermod -aG lp "$TARGET_USER" >/dev/null 2>&1 || true
    # Enable systemd --user service + lingering so it survives logout & reboot automatically
    if [ -n "$USER_UID" ] && command -v loginctl >/dev/null 2>&1; then
      loginctl enable-linger "$TARGET_USER" >/dev/null 2>&1 || true
    fi
    if [ -n "$USER_UID" ] && [ -S "/run/user/$USER_UID/bus" ] && command -v systemctl >/dev/null 2>&1; then
      su - "$TARGET_USER" -c "XDG_RUNTIME_DIR=/run/user/$USER_UID systemctl --user daemon-reload && XDG_RUNTIME_DIR=/run/user/$USER_UID systemctl --user enable --now sonaray-unified-agent.service" >/dev/null 2>&1 || true
    fi
  fi
fi

echo "SONARAY Unified Agent installed. Dashboard: http://127.0.0.1:9001"
if ! command -v pdftoppm >/dev/null 2>&1 && ! command -v gs >/dev/null 2>&1; then
  echo "TIP: Install poppler-utils (sudo apt install poppler-utils) for PDF label printing from website."
fi
exit 0
"""

    prerm = r"""#!/bin/sh
set -e
if [ "$1" = "remove" ] || [ "$1" = "purge" ]; then
  TARGET_USER="${SUDO_USER:-}"
  if [ -n "$TARGET_USER" ] && [ "$TARGET_USER" != "root" ]; then
    USER_UID="$(id -u "$TARGET_USER" 2>/dev/null || true)"
    if [ -n "$USER_UID" ] && [ -S "/run/user/$USER_UID/bus" ] && command -v systemctl >/dev/null 2>&1; then
      su - "$TARGET_USER" -c "XDG_RUNTIME_DIR=/run/user/$USER_UID systemctl --user disable --now sonaray-unified-agent.service" >/dev/null 2>&1 || true
    fi
  fi
  pkill -f "/opt/sonaray-unified-agent/src/index.js" >/dev/null 2>&1 || true
fi
exit 0
"""

    postrm = r"""#!/bin/sh
set -e
if [ "$1" = "purge" ]; then
  rm -rf /opt/sonaray-unified-agent
fi
exit 0
"""

    udev_rule = (
        'SUBSYSTEM=="usbmisc", KERNEL=="lp*", MODE="0666", GROUP="lp"\n'
        'SUBSYSTEM=="usb", ATTR{bInterfaceClass}=="07", MODE="0666", GROUP="lp"\n'
    )

    systemd_unit = """[Unit]
Description=SONARAY Unified Print & RFID Agent
After=network.target

[Service]
Type=simple
ExecStart=/usr/bin/sonaray-agent
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
"""

    desktop_entry = """[Desktop Entry]
Type=Application
Name=SONARAY Unified Agent
Comment=Background Print & RFID Agent for SONARAY SL-3240RZ
Exec=/usr/bin/sonaray-agent
Hidden=false
NoDisplay=true
X-GNOME-Autostart-enabled=true
"""

    launcher = """#!/usr/bin/env bash
set -euo pipefail
export PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"
for candidate in /usr/bin/node /usr/local/bin/node /opt/node/bin/node; do
  if [ -x "${candidate}" ]; then
    exec "${candidate}" /opt/sonaray-unified-agent/src/index.js "$@"
  fi
done
if command -v node >/dev/null 2>&1; then
  exec "$(command -v node)" /opt/sonaray-unified-agent/src/index.js "$@"
fi
echo "ERROR: Node.js (>=18) not found." >&2
exit 127
"""

    def populate_control(tf: tarfile.TarFile) -> None:
        add_dir(tf, ".")
        add_bytes(tf, "./control", control_text.encode("utf-8"), 0o644)
        add_bytes(tf, "./postinst", postinst.encode("utf-8"), 0o755)
        add_bytes(tf, "./prerm", prerm.encode("utf-8"), 0o755)
        add_bytes(tf, "./postrm", postrm.encode("utf-8"), 0o755)

    def populate_data(tf: tarfile.TarFile) -> None:
        add_dir(tf, ".")
        add_dir(tf, "./opt")
        add_agent_tree(tf, "./opt/sonaray-unified-agent")
        add_dir(tf, "./etc")
        add_dir(tf, "./etc/udev")
        add_dir(tf, "./etc/udev/rules.d")
        add_bytes(tf, "./etc/udev/rules.d/99-sonaray-printer.rules", udev_rule.encode("utf-8"), 0o644)
        add_dir(tf, "./etc/systemd")
        add_dir(tf, "./etc/systemd/user")
        add_bytes(tf, "./etc/systemd/user/sonaray-unified-agent.service", systemd_unit.encode("utf-8"), 0o644)
        add_dir(tf, "./etc/xdg")
        add_dir(tf, "./etc/xdg/autostart")
        add_bytes(tf, "./etc/xdg/autostart/sonaray-unified-agent.desktop", desktop_entry.encode("utf-8"), 0o644)
        add_dir(tf, "./usr")
        add_dir(tf, "./usr/bin")
        add_bytes(tf, "./usr/bin/sonaray-agent", launcher.encode("utf-8"), 0o755)

    write_ar_deb(out_path, [
        ("debian-binary", b"2.0\n"),
        ("control.tar.gz", make_targz(populate_control)),
        ("data.tar.gz", make_targz(populate_data)),
    ])


def build_self_extracting_run(out_path: Path) -> None:
    def populate_bundle(tf: tarfile.TarFile) -> None:
        add_agent_tree(tf, "SonarRayUnifiedAgent")
        add_dir(tf, "SonarRayUnifiedAgent/install")
        add_dir(tf, "SonarRayUnifiedAgent/install/linux")
        add_bytes(tf, "SonarRayUnifiedAgent/install/linux/install.sh", (SCRIPT_DIR / "install.sh").read_bytes(), 0o755)
        add_bytes(tf, "SonarRayUnifiedAgent/install/linux/uninstall.sh", (SCRIPT_DIR / "uninstall.sh").read_bytes(), 0o755)
        add_bytes(tf, "SonarRayUnifiedAgent/README.md", (AGENT_DIR / "README.md").read_bytes(), 0o644)

    tgz = make_targz(populate_bundle)
    b64 = base64.encodebytes(tgz).decode("ascii")

    script = f"""#!/usr/bin/env bash
set -euo pipefail
echo "=== SONARAY Unified Print & RFID Agent v{VERSION} (Universal Linux Installer) ==="
TMPDIR_WORK="$(mktemp -d "${{TMPDIR:-/tmp}}/sonaray-install.XXXXXX")"
trap 'rm -rf "${{TMPDIR_WORK}}"' EXIT

base64 -d <<'__SONARAY_ARCHIVE_B64__' | tar -xzf - -C "${{TMPDIR_WORK}}"
{b64}__SONARAY_ARCHIVE_B64__

chmod +x "${{TMPDIR_WORK}}/SonarRayUnifiedAgent/install/linux/install.sh"
exec "${{TMPDIR_WORK}}/SonarRayUnifiedAgent/install/linux/install.sh" "$@"
"""
    out_path.write_bytes(script.encode("utf-8"))
    out_path.chmod(0o755)


def main() -> None:
    DIST_DIR.mkdir(parents=True, exist_ok=True)
    deb_path = DIST_DIR / f"SONARAY-Unified-Agent-{VERSION}-all.deb"
    run_path = DIST_DIR / f"SONARAY-Unified-Agent-{VERSION}-linux.run"
    build_deb(deb_path)
    build_self_extracting_run(run_path)
    print(f"OK: {deb_path} ({deb_path.stat().st_size:,} bytes)")
    print(f"OK: {run_path} ({run_path.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
