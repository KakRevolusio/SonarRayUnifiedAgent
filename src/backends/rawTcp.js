'use strict';

const net = require('net');

/**
 * Scenario 3: Network Raw TCP (JetDirect 9100) Backend
 * Works identically on Windows, macOS, and Linux for Ethernet/Wi-Fi printers.
 */
class RawTcpBackend {
  constructor(config, logger) {
    this.id = 'raw-tcp';
    this.label = 'Network Raw TCP (Port 9100)';
    this.config = config;
    this.logger = logger;
    this.lastProbe = null;
  }

  get host() {
    return (this.config.printer && this.config.printer.networkHost) || '';
  }

  get port() {
    return Number((this.config.printer && this.config.printer.networkPort) || 9100);
  }

  async probe() {
    if (!this.host) {
      this.lastProbe = { available: false, reason: 'printer.networkHost not configured' };
      return this.lastProbe;
    }
    const ok = await new Promise((resolve) => {
      const sock = net.createConnection({ host: this.host, port: this.port, timeout: 1200 });
      sock.once('connect', () => {
        sock.destroy();
        resolve(true);
      });
      sock.once('timeout', () => {
        sock.destroy();
        resolve(false);
      });
      sock.once('error', () => {
        sock.destroy();
        resolve(false);
      });
    });
    this.lastProbe = ok
      ? { available: true, host: this.host, port: this.port }
      : { available: false, host: this.host, port: this.port, reason: 'TCP port unreachable' };
    return this.lastProbe;
  }

  async sendRaw(rawBytes, meta = {}) {
    const host = meta.networkHost || this.host;
    const port = Number(meta.networkPort || this.port);
    if (!host) {
      throw new Error('No printer network host configured');
    }
    const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(String(rawBytes), 'utf8');
    const timeoutMs = Number(meta.timeoutMs || 5000);

    const responseChunks = [];
    await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host, port, timeout: timeoutMs });
      let done = false;
      const finish = (err) => {
        if (done) return;
        done = true;
        sock.destroy();
        if (err) reject(err);
        else resolve();
      };
      sock.once('error', finish);
      sock.once('timeout', () => finish(new Error(`TCP timeout connecting to ${host}:${port}`)));
      sock.once('connect', () => {
        sock.write(buf, (writeErr) => {
          if (writeErr) return finish(writeErr);
          if (meta.expectResponse) {
            sock.setTimeout(Math.min(1500, timeoutMs));
            sock.on('data', (chunk) => responseChunks.push(chunk));
            sock.once('end', () => finish());
            sock.once('timeout', () => finish());
          } else {
            sock.end(() => finish());
          }
        });
      });
    });

    const resp = responseChunks.length > 0 ? Buffer.concat(responseChunks).toString('utf8') : '';
    this.logger.info('Sent raw payload via TCP', { host, port, bytes: buf.length });
    return {
      backend: this.id,
      host,
      port,
      bytesWritten: buf.length,
      ...(resp ? { rawResponse: resp } : {}),
    };
  }
}

module.exports = { RawTcpBackend };
