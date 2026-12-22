'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

/**
 * Scenario 2: Direct USB / Serial Device Backend
 * Auto-discovers printer device nodes on Linux, macOS, and Windows without hardcoding USB001.
 * Falls back to CUPS direct USB backend (/usr/libexec/cups/backend/usb or /usr/lib/cups/backend/usb)
 * when macOS/Linux exposes the thermal printer as usb://SONARAY/... instead of /dev/cu.usb*.
 */
class DirectUsbBackend {
  constructor(config, logger) {
    this.id = 'direct-usb';
    this.label = 'Direct USB / Serial Raw Device';
    this.config = config;
    this.logger = logger;
    this.lastProbe = null;
  }

  get matchPatterns() {
    const patterns = (this.config.printer && this.config.printer.matchPatterns) || ['SONARAY', 'SL-3240', 'SL3240'];
    return patterns.map((p) => String(p).toLowerCase());
  }

  _getCupsUsbBackendPath() {
    const candidates = [
      '/usr/libexec/cups/backend/usb',
      '/usr/lib/cups/backend/usb',
    ];
    return candidates.find((p) => fs.existsSync(p)) || null;
  }

  _discoverCupsUsb(out) {
    if (process.platform === 'win32') return;
    const bin = this._getCupsUsbBackendPath();
    if (!bin) return;
    try {
      const stdout = execFileSync(bin, [], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] });
      for (const line of stdout.split(/\r?\n/)) {
        const m = line.match(/^direct\s+(usb:\/\/\S+)/);
        if (!m) continue;
        const uri = m[1];
        const low = uri.toLowerCase();
        if (this.matchPatterns.some((pat) => low.includes(pat))) {
          if (!out.some((d) => d.path === uri)) {
            out.push({ path: uri, type: 'cups-usb-direct', name: uri, backendBin: bin });
          }
        }
      }
    } catch (_err) {
      // ignore if backend requires privileges or fails
    }
  }

  discoverDevices() {
    const found = [];
    const preferred = this.config.printer && this.config.printer.preferredDevicePath;
    if (preferred && fs.existsSync(preferred)) {
      found.push({ path: preferred, type: 'preferred', name: path.basename(preferred) });
    }

    if (process.platform === 'linux') {
      this._scanDir('/dev/usb', /^lp\d+$/, 'usb-lp', found);
      this._scanDir('/dev', /^ttyUSB\d+$/, 'usb-serial', found);
      this._scanDir('/dev', /^ttyACM\d+$/, 'usb-cdc', found);
    } else if (process.platform === 'darwin') {
      this._scanDir('/dev', /^cu\.(usbmodem|usbserial|SLAB_USBtoUART|wchusbserial).+/i, 'usb-serial', found);
    } else if (process.platform === 'win32') {
      if (preferred && /^(\\\\.\\|COM\d+)/i.test(preferred)) {
        if (!found.some((d) => d.path === preferred)) {
          found.push({ path: preferred, type: 'windows-device', name: preferred });
        }
      }
    }

    // Fallback discovery: macOS/Linux CUPS USB printer URIs (e.g. usb://SONARAY/SL-3240RZ?serial=...)
    this._discoverCupsUsb(found);

    return found;
  }

  _scanDir(dir, regex, type, out) {
    try {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir)) {
        if (regex.test(entry)) {
          const full = path.join(dir, entry);
          if (!out.some((d) => d.path === full)) {
            out.push({ path: full, type, name: entry });
          }
        }
      }
    } catch (_err) {
      // ignore permission/missing dir errors
    }
  }

  async probe() {
    const devices = this.discoverDevices();
    if (devices.length === 0) {
      this.lastProbe = { available: false, devices: [], reason: 'no direct USB/serial printer node found' };
      return this.lastProbe;
    }
    this.lastProbe = { available: true, devices, device: devices[0].path, type: devices[0].type };
    return this.lastProbe;
  }

  async sendRaw(rawBytes, meta = {}) {
    const devices = this.discoverDevices();
    const chosen = meta.devicePath
      ? (devices.find((d) => d.path === meta.devicePath) || { path: meta.devicePath, type: meta.devicePath.startsWith('usb://') ? 'cups-usb-direct' : 'custom' })
      : devices[0];
    if (!chosen) {
      throw new Error('No direct USB/serial device available');
    }
    const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(String(rawBytes), 'utf8');

    if (chosen.type === 'cups-usb-direct' || chosen.path.startsWith('usb://')) {
      const bin = chosen.backendBin || this._getCupsUsbBackendPath();
      if (!bin) throw new Error('CUPS USB backend binary not found');
      const tmpFile = path.join(os.tmpdir(), `sonaray-usb-${Date.now()}-${Math.random().toString(16).slice(2)}.bin`);
      fs.writeFileSync(tmpFile, buf);
      try {
        execFileSync(bin, ['1', os.userInfo().username || 'user', 'SonarRayJob', '1', '', tmpFile], {
          env: { ...process.env, DEVICE_URI: chosen.path },
          encoding: 'utf8',
          timeout: 10000,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } finally {
        try { fs.unlinkSync(tmpFile); } catch (_err) { /* ignore */ }
      }
      this.logger.info('Sent raw payload via CUPS direct USB backend', { uri: chosen.path, bytes: buf.length });
      return { backend: this.id, device: chosen.path, transport: 'cups-usb-direct', bytesWritten: buf.length };
    }

    const fd = fs.openSync(chosen.path, 'w');
    try {
      fs.writeSync(fd, buf, 0, buf.length);
    } finally {
      fs.closeSync(fd);
    }
    this.logger.info('Sent raw payload via direct USB/serial', { target: chosen.path, bytes: buf.length });
    return { backend: this.id, device: chosen.path, bytesWritten: buf.length };
  }
}

module.exports = { DirectUsbBackend };
