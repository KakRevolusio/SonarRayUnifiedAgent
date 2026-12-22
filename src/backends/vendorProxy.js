'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const { spawn } = require('child_process');

/**
 * Scenario 1: Vendor Proxy Backend
 * Forwards native web_* JSON RPC requests to DSTP2xWebPrtServer.exe (Windows)
 * so 100% of proprietary libDSThermal.dll RFID/template/PDF features continue working.
 */
class VendorProxyBackend {
  constructor(config, logger) {
    this.id = 'vendor-proxy';
    this.label = 'Vendor WebPrtServer Proxy (libDSThermal)';
    this.config = config;
    this.logger = logger;
    this.child = null;
    this.lastProbe = null;
  }

  get targetUrl() {
    return (this.config.vendorProxy && this.config.vendorProxy.httpUrl) || 'http://127.0.0.1:19001';
  }

  get timeoutMs() {
    return Number((this.config.vendorProxy && this.config.vendorProxy.timeoutMs) || 4000);
  }

  async ensureRunning() {
    const cfg = this.config.vendorProxy || {};
    if (!cfg.enabled || !cfg.autoStart || !cfg.exePath) return false;
    if (this.child && !this.child.killed) return true;
    if (!fs.existsSync(cfg.exePath)) return false;
    try {
      const cwd = require('path').dirname(cfg.exePath);
      this.child = spawn(cfg.exePath, [], {
        cwd,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      this.child.unref();
      this.logger.info('Auto-started vendor DSTP2xWebPrtServer', { exePath: cfg.exePath });
      await new Promise((r) => setTimeout(r, 800));
      return true;
    } catch (err) {
      this.logger.warn('Failed to auto-start vendor server', { error: err.message });
      return false;
    }
  }

  httpPostJson(urlStr, payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      let url;
      try {
        url = new URL(urlStr);
      } catch (err) {
        return reject(new Error(`Invalid vendor proxy URL: ${urlStr}`));
      }
      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      const mod = url.protocol === 'https:' ? https : http;
      const req = mod.request({
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname || '/',
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json;charset=utf-8',
          'Content-Length': body.length,
          Connection: 'close',
        },
        agent: false,
        rejectUnauthorized: false,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`Vendor proxy HTTP ${res.statusCode}: ${text.slice(0, 120)}`));
          }
          try {
            resolve(JSON.parse(text));
          } catch (_err) {
            reject(new Error(`Vendor proxy returned non-JSON response`));
          }
        });
      });
      req.on('timeout', () => {
        req.destroy(new Error('Vendor proxy timeout'));
      });
      req.on('error', reject);
      req.write(body);
      req.end();
    });
  }

  async probe() {
    const cfg = this.config.vendorProxy || {};
    if (!cfg.enabled) {
      this.lastProbe = { available: false, reason: 'disabled in config' };
      return this.lastProbe;
    }
    const candidateUrls = [cfg.httpUrl].filter(Boolean);
    if (cfg.legacyHttpUrl && cfg.legacyHttpUrl !== cfg.httpUrl && !this._isSelfUrl(cfg.legacyHttpUrl)) {
      candidateUrls.push(cfg.legacyHttpUrl);
    }
    if (candidateUrls.length === 0) {
      this.lastProbe = { available: false, reason: 'no vendor proxy URL configured' };
      return this.lastProbe;
    }

    for (const urlStr of candidateUrls) {
      try {
        const res = await this.httpPostJson(urlStr, {
          version: '1.0',
          seqNo: `probe-${Date.now()}`,
          funcName: 'web_GetLibVersion',
          inParams: {},
        }, Math.min(1200, this.timeoutMs));
        if (res && typeof res === 'object' && ('rtnCode' in res || 'outParams' in res)) {
          this.activeUrl = urlStr;
          this.lastProbe = {
            available: true,
            url: urlStr,
            libVersion: res.outParams && res.outParams.libVersion ? res.outParams.libVersion : 'detected',
          };
          return this.lastProbe;
        }
      } catch (_err) {
        // try next URL
      }
    }

    if (process.platform === 'win32' && cfg.autoStart && cfg.exePath) {
      const started = await this.ensureRunning();
      if (started) {
        try {
          const res = await this.httpPostJson(this.targetUrl, {
            version: '1.0',
            seqNo: `probe2-${Date.now()}`,
            funcName: 'web_GetLibVersion',
            inParams: {},
          }, Math.min(2000, this.timeoutMs));
          if (res && typeof res === 'object') {
            this.activeUrl = this.targetUrl;
            this.lastProbe = { available: true, url: this.targetUrl };
            return this.lastProbe;
          }
        } catch (_err) {
          // fall through
        }
      }
    }

    this.lastProbe = { available: false, reason: 'vendor WebPrtServer not reachable' };
    return this.lastProbe;
  }

  _isSelfUrl(urlStr) {
    try {
      const u = new URL(urlStr);
      const isLocal = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
      return isLocal && Number(u.port) === Number(this.config.activeHttpPort || this.config.httpPort);
    } catch (_err) {
      return false;
    }
  }

  async sendRpc(envelope) {
    const urlStr = this.activeUrl || this.targetUrl;
    if (this._isSelfUrl(urlStr)) {
      throw new Error('Refusing recursive proxy to self');
    }
    const response = await this.httpPostJson(urlStr, envelope, this.timeoutMs);
    return { backend: this.id, response };
  }

  async sendRaw(rawBytes, meta = {}) {
    const dataStr = Buffer.isBuffer(rawBytes) ? rawBytes.toString('utf8') : String(rawBytes);
    const envelope = {
      version: '1.0',
      seqNo: `raw-${Date.now()}`,
      funcName: 'web_TransRecvData',
      inParams: {
        devHdl: meta.devHdl || '0',
        data: dataStr,
        timeout: this.timeoutMs,
      },
    };
    const result = await this.sendRpc(envelope);
    if (result.response && Number(result.response.rtnCode) !== 0) {
      throw new Error(result.response.rsltMsg || `Vendor rtnCode=${result.response.rtnCode}`);
    }
    return { backend: this.id, bytesWritten: Buffer.byteLength(dataStr), response: result.response };
  }
}

module.exports = { VendorProxyBackend };
