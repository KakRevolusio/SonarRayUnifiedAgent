'use strict';

const { VendorProxyBackend } = require('./vendorProxy');
const { DirectUsbBackend } = require('./directUsb');
const { RawTcpBackend } = require('./rawTcp');
const { OsSpoolerBackend } = require('./osSpooler');
const { SpoolQueueBackend } = require('./spoolQueue');
const {
  resolveLabelGeometry,
  buildTestLabelZpl,
  buildZplFromElements,
  buildRfidReadZpl,
} = require('../zpl');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  resolvePdfBuffer,
  inspectPdfMetadata,
  renderPdfPageToZpl,
} = require('../pdf');

/**
 * Multi-scenario backend router with automatic failover & circuit-breaker cooldowns.
 * If backend #1 is missing or fails, transparently tries backend #2, #3, ... down to spool-queue.
 */
class BackendRouter {
  constructor(config, dataDir, logger, customBackends = null) {
    this.config = config;
    this.dataDir = dataDir;
    this.logger = logger;

    if (customBackends) {
      this.backends = new Map(customBackends.map((b) => [b.id, b]));
    } else {
      const list = [
        new VendorProxyBackend(config, logger),
        new DirectUsbBackend(config, logger),
        new RawTcpBackend(config, logger),
        new OsSpoolerBackend(config, logger),
        new SpoolQueueBackend(dataDir, logger),
      ];
      this.backends = new Map(list.map((b) => [b.id, b]));
    }

    this.health = new Map(); // id -> { state, failures, openUntil, lastError, lastSuccessAt, lastProbe }
    this.activeBackendId = null;
    this.labelContexts = new Map(); // handle -> { widthMm, heightMm, elements, rfid }
    this.pdfContexts = new Map(); // handle -> { filePath, pageCount, widthMm, heightMm, prnMode, syncType, timeout, rotateAngle, threshold, rfid }
    this.connections = new Map(); // devHdl -> { devName, backend }
    this.nextHandle = 1;
    this.rfidPower = { read: 20, write: 20, proto: 'GEN2' };
    this.lastPdfSettings = {
      prnMode: 0,
      syncType: 0,
      timeout: 10000,
      widthMm: null,
      heightMm: null,
      rotateAngle: 0,
      threshold: 165,
      rfid: null,
    };
  }

  getOrderedIds() {
    const configured = Array.isArray(this.config.fallbackOrder)
      ? this.config.fallbackOrder
      : ['vendor-proxy', 'direct-usb', 'raw-tcp', 'os-spooler', 'spool-queue'];
    return configured.filter((id) => {
      if (!this.backends.has(id)) return false;
      if (id === 'spool-queue' && this.config.allowQueueFallback === false) return false;
      return true;
    });
  }

  _getHealth(id) {
    if (!this.health.has(id)) {
      this.health.set(id, {
        state: 'unknown',
        failures: 0,
        openUntil: 0,
        lastError: null,
        lastSuccessAt: null,
        lastProbe: null,
      });
    }
    return this.health.get(id);
  }

  _recordSuccess(id) {
    const h = this._getHealth(id);
    h.state = 'healthy';
    h.failures = 0;
    h.openUntil = 0;
    h.lastError = null;
    h.lastSuccessAt = new Date().toISOString();
    this.activeBackendId = id;
  }

  _recordFailure(id, err) {
    const h = this._getHealth(id);
    h.failures += 1;
    h.lastError = err ? err.message : 'unknown error';
    const cooldown = Number(this.config.circuitBreakerCooldownMs ?? 15000);
    h.openUntil = Date.now() + cooldown;
    h.state = 'degraded';
  }

  isCircuitOpen(id) {
    const h = this._getHealth(id);
    return h.openUntil > Date.now();
  }

  resetCircuitBreakers() {
    for (const h of this.health.values()) {
      h.openUntil = 0;
      h.failures = 0;
      h.state = 'unknown';
    }
  }

  async probeAll({ reset = false } = {}) {
    if (reset) this.resetCircuitBreakers();
    const results = [];
    for (const id of this.getOrderedIds()) {
      const backend = this.backends.get(id);
      let probe;
      try {
        probe = await backend.probe();
      } catch (err) {
        probe = { available: false, reason: err.message };
      }
      const h = this._getHealth(id);
      h.lastProbe = probe;
      if (probe.available && h.openUntil <= Date.now()) {
        h.state = 'ready';
      } else if (!probe.available) {
        h.state = 'unavailable';
      }
      results.push({ id, label: backend.label || id, ...h, probe });
    }
    const firstPhysical = results.find((r) => r.id !== 'spool-queue' && r.probe.available);
    this.activeBackendId = firstPhysical ? firstPhysical.id : (results.find((r) => r.probe.available)?.id || null);
    return results;
  }

  async sendRawWithFallback(rawBytes, meta = {}) {
    const ordered = this.getOrderedIds();
    const attempts = [];
    const maxRetries = Math.max(0, Number(this.config.retryPerBackend ?? 0));
    const physicalOnly = Boolean(meta.physicalOnly);

    for (const id of ordered) {
      if (physicalOnly && id === 'spool-queue') continue;
      if (this.isCircuitOpen(id) && id !== 'spool-queue') {
        attempts.push({ backend: id, skipped: true, reason: 'circuit-open' });
        continue;
      }
      const backend = this.backends.get(id);
      let lastErr = null;
      let available = true;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const probe = await backend.probe();
          if (!probe.available) {
            available = false;
            lastErr = new Error(probe.reason || 'backend unavailable');
            break;
          }
          const result = await backend.sendRaw(rawBytes, meta);
          this._recordSuccess(id);
          return {
            ok: true,
            ...result,
            attempts,
            fallbackUsed: attempts.length > 0,
          };
        } catch (err) {
          lastErr = err;
          this.logger.warn(`Backend "${id}" attempt ${attempt + 1} failed`, { error: err.message });
        }
      }
      if (id !== 'spool-queue' && available) {
        this._recordFailure(id, lastErr);
      }
      attempts.push({ backend: id, error: lastErr ? lastErr.message : 'failed' });
    }

    const err = new Error('All configured print backends failed');
    err.attempts = attempts;
    throw err;
  }

  async flushQueue() {
    const queueBackend = this.backends.get('spool-queue');
    if (!queueBackend) return { flushed: 0, remaining: 0, errors: [] };
    const jobs = queueBackend.listJobs();
    let flushed = 0;
    const errors = [];
    for (const job of jobs) {
      const full = queueBackend.readJobPayload(job.id);
      if (!full) continue;
      try {
        await this.sendRawWithFallback(full.buffer, { ...full.meta, physicalOnly: true });
        queueBackend.removeJob(job.id);
        flushed += 1;
      } catch (err) {
        errors.push({ id: job.id, error: err.message });
        break;
      }
    }
    return {
      flushed,
      remaining: queueBackend.listJobs().length,
      errors,
    };
  }

  getStatusSnapshot() {
    const backends = this.getOrderedIds().map((id) => {
      const b = this.backends.get(id);
      const h = this._getHealth(id);
      return {
        id,
        label: b.label || id,
        state: h.state,
        failures: h.failures,
        circuitOpen: this.isCircuitOpen(id),
        lastError: h.lastError,
        lastSuccessAt: h.lastSuccessAt,
        lastProbe: h.lastProbe,
      };
    });
    const queueBackend = this.backends.get('spool-queue');
    return {
      activeBackend: this.activeBackendId,
      fallbackOrder: this.getOrderedIds(),
      label: resolveLabelGeometry(this.config.label),
      pendingQueueCount: queueBackend ? queueBackend.listJobs().length : 0,
      backends,
    };
  }

  /**
   * Handles WebPrtServer JSON RPC envelope ({ version, seqNo, funcName, inParams }).
   * First attempts vendor-proxy when available (100% fidelity to libDSThermal.dll),
   * and automatically falls back to native cross-platform ZPL/RFID handlers.
   */
  async handleWebPrtRpc(envelope) {
    const req = envelope || {};
    const rawName = String(req.funcName || '').trim();
    const normName = rawName.replace(/^web_DSTP2x_/, '').replace(/^web_/, '').replace(/^DSTP2x_/, '');
    const inParams = req.inParams || {};

    const reply = (rtnCode, rsltMsg, outParams = {}, backend = 'unified-native') => ({
      version: req.version || '1.0',
      seqNo: req.seqNo || '',
      funcName: rawName,
      rtnCode,
      rsltMsg,
      outParams,
      _agentBackend: backend,
    });

    // Scenario 1: Try Vendor Proxy transparently if healthy & configured
    const vendor = this.backends.get('vendor-proxy');
    if (vendor && !this.isCircuitOpen('vendor-proxy')) {
      try {
        const probe = await vendor.probe();
        if (probe.available) {
          const proxied = await vendor.sendRpc({
            version: req.version || '1.0',
            seqNo: req.seqNo || '',
            funcName: rawName,
            inParams,
          });
          this._recordSuccess('vendor-proxy');
          return {
            ...proxied.response,
            _agentBackend: 'vendor-proxy',
          };
        }
      } catch (err) {
        this._recordFailure('vendor-proxy', err);
        this.logger.warn('Vendor proxy RPC failed, switching to native fallback', { funcName: rawName, error: err.message });
      }
    }

    // Native cross-platform fallback handlers (Windows / macOS / Linux)
    try {
      switch (normName) {
        case 'GetLibVersion':
          return reply(0, 'OK', { libVersion: 'SonarRayUnifiedAgent-1.0.0 (cross-platform ZPL/RFID fallback)' });

        case 'SetLibLang':
          return reply(0, 'OK', {});

        case 'ApiRtnCodeToMsg':
          return reply(0, 'OK', { codeDesc: Number(inParams.sdkErrCode) === 0 ? 'OK' : `Error ${inParams.sdkErrCode}` });

        case 'EnumDev': {
          const probes = await this.probeAll();
          const list = [];
          for (const p of probes) {
            if (p.id === 'direct-usb' && p.probe.devices) {
              for (const d of p.probe.devices) list.push(`USB:${d.path}`);
            } else if (p.id === 'raw-tcp' && p.probe.available) {
              list.push(`NET:${p.probe.host}:${p.probe.port}`);
            } else if (p.id === 'os-spooler' && p.probe.queues) {
              for (const q of p.probe.queues) list.push(`SPOOL:${q}`);
            }
          }
          return reply(0, 'OK', { enumList: list.join(','), devNum: list.length });
        }

        case 'ConnEnumeratedDev': {
          const devName = String(inParams.devName || this.config.printer.model);
          const hdl = String(this.nextHandle++);
          const conn = { devName, mode: 'auto' };
          if (devName.startsWith('USB:')) {
            conn.devicePath = devName.slice(4);
          } else if (devName.startsWith('SPOOL:')) {
            conn.queue = devName.slice(6);
          } else if (devName.startsWith('NET:')) {
            const [host, portStr] = devName.slice(4).split(':');
            conn.networkHost = host;
            conn.networkPort = Number(portStr) || 9100;
          }
          this.connections.set(hdl, conn);
          return reply(0, 'OK', { devHdl: hdl });
        }

        case 'ConnNetworkDev': {
          const ipPort = String(inParams.ipPort || '');
          const [host, portStr] = ipPort.split(':');
          const hdl = String(this.nextHandle++);
          this.connections.set(hdl, {
            devName: ipPort,
            mode: 'tcp',
            networkHost: host,
            networkPort: Number(portStr) || 9100,
          });
          return reply(0, 'OK', { devHdl: hdl });
        }

        case 'ConnSerialDev': {
          const serialNo = String(inParams.serialNo || '');
          const hdl = String(this.nextHandle++);
          this.connections.set(hdl, { devName: serialNo, mode: 'usb', devicePath: serialNo });
          return reply(0, 'OK', { devHdl: hdl });
        }

        case 'DisconnDev':
          this.connections.delete(String(inParams.devHdl || ''));
          return reply(0, 'OK', {});

        case 'GetPrtName':
          return reply(0, 'OK', { prtName: this.config.printer.model });

        case 'GetPrtSN':
          return reply(0, 'OK', { prtSN: 'UNKNOWN-FALLBACK' });

        case 'GetPrtFWVer':
          return reply(0, 'OK', { prtFWVer: 'ZPL-FALLBACK', fwVer: 'ZPL-FALLBACK' });

        case 'GetPrtStatus': {
          const probes = await this.probeAll();
          const online = probes.some((p) => p.id !== 'spool-queue' && p.probe.available);
          return reply(0, 'OK', {
            // Exact types emitted by vendor DSTP2xWebPrtServer.exe (all via JsonSetString):
            isReady: online ? '1' : '0',
            mainStatusCode: online ? '0' : '1',
            warnCode: '0',
            errorCode: online ? '0' : '1',
            prtStatusDesc: online ? 'Ready' : 'Offline',
          });
        }

        case 'SetPrnEmulation':
          this.lastPdfSettings.emulation = inParams.emulation;
          return reply(0, 'OK', {});

        case 'SetImgDpi': {
          const dpi = Number(inParams.dpi || 0);
          if (dpi > 0) this.lastPdfSettings.dpi = dpi;
          return reply(0, 'OK', {});
        }

        case 'SetPrnOffset':
          this.lastPdfSettings.xOffset = Number(inParams.xOffset || 0);
          this.lastPdfSettings.yOffset = Number(inParams.yOffset || 0);
          return reply(0, 'OK', {});

        case 'SetRTStatus':
        case 'SetCommTimeout':
        case 'SetNetEnumRecvTimes':
        case 'SetNetEnumSubNets':
        case 'TurnOnCutter':
        case 'TurnOffCutter':
        case 'MovePaper':
        case 'CutPaper':
        case 'LocateBlackMark':
        case 'RestartPrt':
          return reply(0, 'OK', {});

        case 'TransRecvData': {
          const conn = this.connections.get(String(inParams.devHdl || '')) || {};
          const raw = inParams.data || inParams.sendData || '';
          const res = await this.sendRawWithFallback(raw, {
            ...conn,
            expectResponse: Boolean(inParams.needRecv),
            funcName: normName,
          });
          return reply(0, res.queued ? 'QUEUED_OFFLINE' : 'OK', {
            recvData: res.rawResponse || '',
            bytesWritten: res.bytesWritten,
            queued: Boolean(res.queued),
          }, res.backend);
        }

        case 'CreateLabelContext': {
          const hdl = String(this.nextHandle++);
          this.labelContexts.set(hdl, {
            widthMm: Number(inParams.widthMm || inParams.width || this.config.label.widthMm),
            heightMm: Number(inParams.heightMm || inParams.height || this.config.label.heightMm),
            elements: [],
            rfid: null,
          });
          return reply(0, 'OK', { lcHdl: hdl, labelHdl: hdl });
        }

        case 'DeleteLabelContext':
          this.labelContexts.delete(String(inParams.lcHdl || inParams.labelHdl || ''));
          return reply(0, 'OK', {});

        case 'Lbl_DrawText': {
          const ctx = this.labelContexts.get(String(inParams.lcHdl || inParams.labelHdl || ''));
          if (!ctx) return reply(-1, 'Label context not found');
          ctx.elements.push({ type: 'text', ...inParams });
          return reply(0, 'OK', {});
        }

        case 'Lbl_DrawBarCode': {
          const ctx = this.labelContexts.get(String(inParams.lcHdl || inParams.labelHdl || ''));
          if (!ctx) return reply(-1, 'Label context not found');
          ctx.elements.push({ type: 'barcode', ...inParams });
          return reply(0, 'OK', {});
        }

        case 'Lbl_DrawLine': {
          const ctx = this.labelContexts.get(String(inParams.lcHdl || inParams.labelHdl || ''));
          if (!ctx) return reply(-1, 'Label context not found');
          ctx.elements.push({ type: 'line', ...inParams });
          return reply(0, 'OK', {});
        }

        case 'LcRfid_SetData': {
          const ctx = this.labelContexts.get(String(inParams.lcHdl || inParams.labelHdl || ''));
          if (!ctx) return reply(-1, 'Label context not found');
          ctx.rfid = {
            epc: inParams.epc || inParams.data || '',
            dataMode: inParams.dataMode || 'hex',
          };
          return reply(0, 'OK', {});
        }

        case 'PrintLc': {
          const ctx = this.labelContexts.get(String(inParams.lcHdl || inParams.labelHdl || ''));
          if (!ctx) return reply(-1, 'Label context not found');
          const zpl = buildZplFromElements(
            { ...this.config.label, widthMm: ctx.widthMm, heightMm: ctx.heightMm },
            ctx.elements,
            ctx.rfid,
            inParams.copies || 1
          );
          const conn = this.connections.get(String(inParams.devHdl || '')) || {};
          const res = await this.sendRawWithFallback(zpl, { ...conn, funcName: normName });
          return reply(0, res.queued ? 'QUEUED_OFFLINE' : 'OK', { queued: Boolean(res.queued) }, res.backend);
        }

        case 'PrintSelfCheckPage': {
          const zpl = buildTestLabelZpl(this.config.label, { title: 'SELF-CHECK OK' });
          const conn = this.connections.get(String(inParams.devHdl || '')) || {};
          const res = await this.sendRawWithFallback(zpl, { ...conn, funcName: normName });
          return reply(0, res.queued ? 'QUEUED_OFFLINE' : 'OK', { queued: Boolean(res.queued) }, res.backend);
        }

        case 'LocateLabel':
        case 'RFID_LocateLabel': {
          const zpl = '^XA^JC^XZ\n';
          const conn = this.connections.get(String(inParams.devHdl || '')) || {};
          const res = await this.sendRawWithFallback(zpl, { ...conn, funcName: normName });
          return reply(0, 'OK', {}, res.backend);
        }

        case 'RFID_ReadData': {
          const zpl = buildRfidReadZpl(inParams.rfidType || 'EPC', inParams.userDataLen || 6);
          const conn = this.connections.get(String(inParams.devHdl || '')) || {};
          const res = await this.sendRawWithFallback(zpl, {
            ...conn,
            expectResponse: true,
            physicalOnly: true,
            funcName: normName,
          });
          const raw = res.rawResponse || '';
          const match = raw.match(/EPC:([0-9A-Fa-f]+)/);
          return reply(0, 'OK', {
            epc: match ? match[1] : raw.trim(),
            tid: '',
            user: '',
          }, res.backend);
        }

        case 'LoadPdf': {
          const pdfBuf = await resolvePdfBuffer(inParams.pdfFileSrcType, inParams.pdfFileSrc);
          const meta = inspectPdfMetadata(pdfBuf);
          const tmpPdf = path.join(os.tmpdir(), `sonaray-loaded-${Date.now()}-${Math.random().toString(16).slice(2)}.pdf`);
          fs.writeFileSync(tmpPdf, pdfBuf);
          const hdl = String(this.nextHandle++);
          this.pdfContexts.set(hdl, {
            filePath: tmpPdf,
            pageCount: meta.pageCount,
            widthMm: meta.widthMm || this.config.label.widthMm,
            heightMm: meta.heightMm || this.config.label.heightMm,
            rotateAngle: this.lastPdfSettings.rotateAngle,
            threshold: this.lastPdfSettings.threshold,
            rfid: this.lastPdfSettings.rfid,
          });
          this.logger.info('Loaded PDF via native cross-platform handler', { pdfHdl: hdl, pageCount: meta.pageCount, bytes: pdfBuf.length });
          return reply(0, 'OK', { pdfHdl: hdl, pageCount: meta.pageCount });
        }

        case 'SetPdfPrnMode':
          this.lastPdfSettings.prnMode = Number(inParams.prnMode ?? 0);
          return reply(0, 'OK', {});

        case 'SetPdfPrnSyncType':
          this.lastPdfSettings.syncType = Number(inParams.syncType ?? 0);
          return reply(0, 'OK', {});

        case 'SetPdfPrnTimeout':
          this.lastPdfSettings.timeout = Number(inParams.timeout ?? 10000);
          return reply(0, 'OK', {});

        case 'SetPdfPrnSize': {
          const w = Number(inParams.width || 0);
          const h = Number(inParams.height || 0);
          this.lastPdfSettings.widthMm = w > 0 ? w : null;
          this.lastPdfSettings.heightMm = h > 0 ? h : null;
          for (const ctx of this.pdfContexts.values()) {
            if (w > 0) ctx.widthMm = w;
            if (h > 0) ctx.heightMm = h;
          }
          return reply(0, 'OK', {});
        }

        case 'SetPdfPrnRotate': {
          const angle = Number(inParams.angle || 0);
          this.lastPdfSettings.rotateAngle = angle;
          for (const ctx of this.pdfContexts.values()) ctx.rotateAngle = angle;
          return reply(0, 'OK', {});
        }

        case 'SetPdfHalftoneAlgo': {
          const threshold = Number(inParams.threshold || 165);
          this.lastPdfSettings.threshold = threshold;
          for (const ctx of this.pdfContexts.values()) ctx.threshold = threshold;
          return reply(0, 'OK', {});
        }

        case 'SetPdfRFIDData': {
          const rfid = {
            rgnType: inParams.rfidRgnType,
            dataFmt: inParams.rfidDataFmt,
            data: inParams.data || inParams.epc || '',
          };
          this.lastPdfSettings.rfid = rfid;
          for (const ctx of this.pdfContexts.values()) ctx.rfid = rfid;
          return reply(0, 'OK', {});
        }

        case 'PrintPdf': {
          const pdfHdl = String(inParams.pdfHdl || '');
          const ctx = this.pdfContexts.get(pdfHdl);
          if (!ctx || !fs.existsSync(ctx.filePath)) {
            return reply(-1, `PDF handle not found: ${pdfHdl}`);
          }
          const pageNo = Number(inParams.pageNo || 0);
          const pages = pageNo > 0
            ? [pageNo]
            : Array.from({ length: ctx.pageCount }, (_, i) => i + 1);
          const conn = this.connections.get(String(inParams.devHdl || '')) || {};
          const widthMm = this.lastPdfSettings.widthMm || ctx.widthMm || this.config.label.widthMm;
          const heightMm = this.lastPdfSettings.heightMm || ctx.heightMm || this.config.label.heightMm;

          let lastRes = null;
          let zplAll = '';
          let engine = '';
          for (const p of pages) {
            const rendered = renderPdfPageToZpl(ctx.filePath, this.config.label, {
              pageNo: p,
              widthMm,
              heightMm,
              rotateAngle: ctx.rotateAngle ?? this.lastPdfSettings.rotateAngle,
              threshold: ctx.threshold ?? this.lastPdfSettings.threshold,
              rfid: ctx.rfid ?? this.lastPdfSettings.rfid,
              copies: inParams.copies || 1,
            });
            engine = rendered.engine;
            zplAll += rendered.zpl;
          }

          lastRes = await this.sendRawWithFallback(zplAll, { ...conn, funcName: 'PrintPdf' });
          // Reset one-shot RFID payload after printing so next job won't accidentally reuse it
          this.lastPdfSettings.rfid = null;
          ctx.rfid = null;

          return reply(0, lastRes.queued ? 'QUEUED_OFFLINE' : 'OK', {
            outFile: '',
            outRFID: '',
            pagesPrinted: pages.length,
            rasterEngine: engine,
            queued: Boolean(lastRes.queued),
          }, lastRes.backend);
        }

        case 'DeletePdf': {
          const pdfHdl = String(inParams.pdfHdl || '');
          const ctx = this.pdfContexts.get(pdfHdl);
          if (ctx) {
            try { if (fs.existsSync(ctx.filePath)) fs.unlinkSync(ctx.filePath); } catch (_err) { /* ignore */ }
            this.pdfContexts.delete(pdfHdl);
          }
          return reply(0, 'OK', {});
        }

        case 'RFID_GetReadPower':
          return reply(0, 'OK', { power: this.rfidPower.read });
        case 'RFID_SetReadPower':
          this.rfidPower.read = Number(inParams.power ?? this.rfidPower.read);
          return reply(0, 'OK', { power: this.rfidPower.read });
        case 'RFID_GetWritePower':
          return reply(0, 'OK', { power: this.rfidPower.write });
        case 'RFID_SetWritePower':
          this.rfidPower.write = Number(inParams.power ?? this.rfidPower.write);
          return reply(0, 'OK', { power: this.rfidPower.write });
        case 'RFID_GetProto':
          return reply(0, 'OK', { proto: this.rfidPower.proto });
        case 'RFID_SetProto':
          this.rfidPower.proto = String(inParams.proto || this.rfidPower.proto);
          return reply(0, 'OK', { proto: this.rfidPower.proto });

        default:
          return reply(-404, `Function "${rawName}" requires vendor-proxy (DSTP2xWebPrtServer) which is currently unavailable on ${process.platform}.`, {
            fallbackAvailable: true,
            platform: process.platform,
            hint: 'Use ZPL/raw endpoints (/api/print/zpl or web_TransRecvData) or install vendor SDK on Windows/Linux.',
          });
      }
    } catch (err) {
      return reply(-500, err.message, { attempts: err.attempts || [] });
    }
  }
}

module.exports = { BackendRouter };
