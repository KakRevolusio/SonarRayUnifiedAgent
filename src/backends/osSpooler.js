'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

/**
 * Scenario 4: OS Spooler / CUPS Raw Queue Backend
 * - macOS & Linux: discovers printers via `lpstat -p` / `lpstat -a`, prints with `lp -d <queue> -o raw`
 * - Windows: discovers printers via PowerShell `Get-Printer`, sends raw bytes via WinSpool P/Invoke helper
 */
class OsSpoolerBackend {
  constructor(config, logger) {
    this.id = 'os-spooler';
    this.label = process.platform === 'win32' ? 'Windows Print Spooler (RAW)' : 'CUPS Spooler (RAW)';
    this.config = config;
    this.logger = logger;
    this.lastProbe = null;
  }

  get matchPatterns() {
    const patterns = (this.config.printer && this.config.printer.matchPatterns) || ['SONARAY', 'SL-3240', 'SL3240'];
    return patterns.map((p) => String(p).toLowerCase());
  }

  listQueues() {
    if (process.platform === 'win32') {
      return this._listWindowsQueues();
    }
    return this._listCupsQueues();
  }

  _findBin(name, fallbacks = []) {
    for (const p of fallbacks) {
      if (fs.existsSync(p)) return p;
    }
    return name;
  }

  _listCupsQueues() {
    try {
      const lpstat = this._findBin('lpstat', ['/usr/bin/lpstat', '/usr/local/bin/lpstat']);
      const out = execFileSync(lpstat, ['-a'], { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] });
      return out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => line.split(/\s+/)[0])
        .filter(Boolean);
    } catch (_err) {
      return [];
    }
  }

  _discoverCupsUsbUris() {
    if (process.platform === 'win32') return [];
    try {
      const lpinfo = this._findBin('lpinfo', ['/usr/sbin/lpinfo', '/usr/bin/lpinfo']);
      const out = execFileSync(lpinfo, ['-v'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      return out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('direct usb://'))
        .map((line) => line.replace(/^direct\s+/, '').trim())
        .filter((uri) => {
          const low = uri.toLowerCase();
          return this.matchPatterns.some((pat) => low.includes(pat));
        });
    } catch (_err) {
      return [];
    }
  }

  _ensureCupsRawQueue(uri) {
    const queueName = 'SONARAY_SL_3240RZ';
    const lpadmin = this._findBin('lpadmin', ['/usr/sbin/lpadmin', '/usr/bin/lpadmin']);
    const attempts = [
      ['-p', queueName, '-E', '-v', uri, '-D', 'SONARAY SL-3240RZ', '-L', 'USB', '-o', 'printer-is-shared=false'],
      ['-p', queueName, '-E', '-v', uri, '-m', 'raw', '-o', 'printer-is-shared=false'],
    ];
    for (const args of attempts) {
      try {
        execFileSync(lpadmin, args, { encoding: 'utf8', timeout: 6000, stdio: ['ignore', 'pipe', 'pipe'] });
        this.logger.info('Auto-registered CUPS raw queue for USB printer', { queueName, uri });
        return queueName;
      } catch (err) {
        this.logger.warn('lpadmin attempt failed', { error: err.message });
      }
    }
    return null;
  }

  _listWindowsQueues() {
    try {
      const psCmd = 'Get-Printer | Select-Object -ExpandProperty Name';
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
        encoding: 'utf8',
        timeout: 4000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    } catch (_err) {
      return [];
    }
  }

  pickQueue(queues) {
    const preferred = this.config.printer && this.config.printer.preferredQueue;
    if (preferred && queues.includes(preferred)) return preferred;
    for (const q of queues) {
      const low = q.toLowerCase();
      if (this.matchPatterns.some((pat) => low.includes(pat))) {
        return q;
      }
    }
    return null;
  }

  async probe() {
    let queues = this.listQueues();
    let matched = this.pickQueue(queues);

    // Auto-discover & register USB printer queue on macOS/Linux (zero manual setup)
    if (!matched && process.platform !== 'win32') {
      const uris = this._discoverCupsUsbUris();
      if (uris.length > 0) {
        const created = this._ensureCupsRawQueue(uris[0]);
        if (created) {
          queues = this.listQueues();
          matched = this.pickQueue(queues) || created;
        }
      }
    }

    if (!matched) {
      this.lastProbe = {
        available: false,
        queues,
        reason: queues.length ? 'no queue matches SONARAY/SL-3240RZ' : 'no OS print queues found',
      };
      return this.lastProbe;
    }
    this.lastProbe = { available: true, queue: matched, queues };
    return this.lastProbe;
  }

  async sendRaw(rawBytes, meta = {}) {
    const queues = this.listQueues();
    const queue = meta.queue || this.pickQueue(queues);
    if (!queue) {
      throw new Error('No matching OS print queue found for SONARAY SL-3240RZ');
    }
    const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(String(rawBytes), 'utf8');
    const tmpFile = path.join(os.tmpdir(), `sonaray-job-${Date.now()}-${Math.random().toString(16).slice(2)}.bin`);
    fs.writeFileSync(tmpFile, buf);
    try {
      if (process.platform === 'win32') {
        this._sendWindowsRaw(queue, tmpFile);
      } else {
        const lpBin = this._findBin('lp', ['/usr/bin/lp', '/usr/local/bin/lp']);
        execFileSync(lpBin, ['-d', queue, '-o', 'raw', tmpFile], {
          encoding: 'utf8',
          timeout: 8000,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }
      this.logger.info('Sent raw payload via OS spooler', { queue, bytes: buf.length });
      return { backend: this.id, queue, bytesWritten: buf.length };
    } finally {
      try { fs.unlinkSync(tmpFile); } catch (_err) { /* ignore */ }
    }
  }

  _sendWindowsRaw(queueName, filePath) {
    // Sends true RAW bytes through WinSpool (works with ZPL printers without altering margins/scaling).
    const safeQueue = queueName.replace(/'/g, "''");
    const safeFile = filePath.replace(/'/g, "''");
    const psScript = `
$code = @"
using System;
using System.IO;
using System.Runtime.InteropServices;
public class RawPrinter {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public class DOCINFOA {
    [MarshalAs(UnmanagedType.LPWStr)] public string pDocName = "SonarRayRawJob";
    [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile = null;
    [MarshalAs(UnmanagedType.LPWStr)] public string pDataType = "RAW";
  }
  [DllImport("winspool.drv", EntryPoint="OpenPrinterW", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool OpenPrinter(string szPrinter, out IntPtr hPrinter, IntPtr pd);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool ClosePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", EntryPoint="StartDocPrinterW", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool StartDocPrinter(IntPtr hPrinter, int level, [In] DOCINFOA di);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool EndDocPrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool StartPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool EndPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError=true)]
  public static extern bool WritePrinter(IntPtr hPrinter, byte[] pBytes, int dwCount, out int dwWritten);
  public static void SendFile(string printer, string path) {
    IntPtr h;
    if (!OpenPrinter(printer, out h, IntPtr.Zero)) throw new Exception("OpenPrinter failed");
    try {
      byte[] bytes = File.ReadAllBytes(path);
      var di = new DOCINFOA();
      if (!StartDocPrinter(h, 1, di)) throw new Exception("StartDocPrinter failed");
      StartPagePrinter(h);
      int written = 0;
      if (!WritePrinter(h, bytes, bytes.Length, out written)) throw new Exception("WritePrinter failed");
      EndPagePrinter(h);
      EndDocPrinter(h);
    } finally { ClosePrinter(h); }
  }
}
"@
Add-Type -TypeDefinition $code
[RawPrinter]::SendFile('${safeQueue}', '${safeFile}')
`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
}

module.exports = { OsSpoolerBackend };
