'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { mmToDots, resolveLabelGeometry, buildTestLabelZpl, buildZplFromElements } = require('../src/zpl');
const { BackendRouter } = require('../src/backends/router');
const { SpoolQueueBackend } = require('../src/backends/spoolQueue');
const { RawTcpBackend } = require('../src/backends/rawTcp');
const { VendorProxyBackend } = require('../src/backends/vendorProxy');
const { createAgentServer } = require('../src/server');
const { Logger } = require('../src/logger');
const { isCertValid, ensureLocalTlsCert } = require('../src/tls');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sonaray-test-'));
}

function makeSilentLogger() {
  return new Logger({ level: 'silent' });
}

function httpRequest(port, method, urlPath, bodyObj) {
  return new Promise((resolve, reject) => {
    const body = bodyObj !== undefined ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: body ? { 'Content-Type': 'application/json', 'Content-Length': body.length, Connection: 'close' } : { Connection: 'close' },
      agent: false,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_err) { /* html/text */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function wsRoundTrip(port, jsonPayload) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    const key = crypto.randomBytes(16).toString('base64');
    let stage = 'handshake';
    let buf = Buffer.alloc(0);

    sock.on('error', reject);
    sock.on('connect', () => {
      sock.write(
        `GET / HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`
      );
    });

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'handshake') {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const header = buf.subarray(0, idx).toString('utf8');
        assert.match(header, /101 Switching Protocols/);
        buf = buf.subarray(idx + 4);
        stage = 'frame';

        // Send masked client text frame
        const payload = Buffer.from(JSON.stringify(jsonPayload), 'utf8');
        const mask = crypto.randomBytes(4);
        const masked = Buffer.alloc(payload.length);
        for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
        const hdr = payload.length < 126
          ? Buffer.from([0x81, 0x80 | payload.length])
          : Buffer.from([0x81, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
        sock.write(Buffer.concat([hdr, mask, masked]));
      }
      if (stage === 'frame' && buf.length >= 2) {
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        }
        if (buf.length < off + len) return;
        const msg = buf.subarray(off, off + len).toString('utf8');
        sock.destroy();
        resolve(JSON.parse(msg));
      }
    });
  });
}

test('ZPL geometry enforces 65.00x45.00mm Portrait @ 203 DPI with 0 margins', () => {
  assert.equal(mmToDots(65, 203), 519);
  assert.equal(mmToDots(45, 203), 360);
  const g = resolveLabelGeometry({ widthMm: 65, heightMm: 45, orientation: 'portrait', dpi: 203 });
  assert.equal(g.widthDots, 519);
  assert.equal(g.heightDots, 360);
  assert.equal(g.originXDots, 0);
  assert.equal(g.originYDots, 0);
  assert.equal(g.zplOrientation, 'N');

  const testZpl = buildTestLabelZpl({ widthMm: 65, heightMm: 45, dpi: 203 }, { epc: 'e2003412' });
  assert.match(testZpl, /\^PW519/);
  assert.match(testZpl, /\^LL360/);
  assert.match(testZpl, /\^LH0,0/);
  assert.match(testZpl, /\^RFW,H\^FDE2003412\^FS/);

  const customZpl = buildZplFromElements(
    { widthMm: 65, heightMm: 45, dpi: 203 },
    [{ type: 'text', x: 5, y: 5, unit: 'mm', text: 'HELLO' }, { type: 'qr', x: 10, y: 15, unit: 'mm', data: 'ID-123' }],
    { epc: 'AABBCCDD' },
    2
  );
  assert.match(customZpl, /\^FDHELLO\^FS/);
  assert.match(customZpl, /\^FDQA,ID-123\^FS/);
  assert.match(customZpl, /\^RFW,H,1,2,1\^FD1000\^FS/);
  assert.match(customZpl, /\^RFW,H,2,4,1\^FDAABBCCDD\^FS/);
  assert.match(customZpl, /\^PQ2/);
});

test('BackendRouter fails over automatically with circuit breaker and offline queue flush', async () => {
  const dir = makeTempDir();
  const logger = makeSilentLogger();
  let callsA = 0;
  let callsB = 0;
  let bOnline = false;

  const backendA = {
    id: 'vendor-proxy',
    label: 'Mock A',
    async probe() { return { available: true }; },
    async sendRaw() { callsA++; throw new Error('vendor crashed'); },
  };
  const backendB = {
    id: 'direct-usb',
    label: 'Mock B',
    async probe() { return bOnline ? { available: true } : { available: false, reason: 'unplugged' }; },
    async sendRaw(buf) { callsB++; return { backend: 'direct-usb', bytesWritten: Buffer.byteLength(buf) }; },
  };
  const queue = new SpoolQueueBackend(dir, logger);

  const router = new BackendRouter({
    fallbackOrder: ['vendor-proxy', 'direct-usb', 'spool-queue'],
    allowQueueFallback: true,
    retryPerBackend: 0,
    circuitBreakerCooldownMs: 60000,
    label: { widthMm: 65, heightMm: 45, dpi: 203 },
  }, dir, logger, [backendA, backendB, queue]);

  // 1st job: A throws -> B offline -> safely stored in spool-queue
  const r1 = await router.sendRawWithFallback('^XA^XZ');
  assert.equal(r1.backend, 'spool-queue');
  assert.equal(r1.queued, true);
  assert.equal(r1.fallbackUsed, true);
  assert.equal(callsA, 1);
  assert.equal(queue.listJobs().length, 1);

  // 2nd job: A is circuit-open (skipped!), B recovers -> delivered directly via B
  bOnline = true;
  const r2 = await router.sendRawWithFallback('^XA^XZ');
  assert.equal(r2.backend, 'direct-usb');
  assert.equal(callsA, 1, 'Circuit breaker should skip degraded backend A');
  assert.equal(callsB, 1);

  // Flush offline queue -> job 1 delivered via B and removed from queue
  const flushed = await router.flushQueue();
  assert.equal(flushed.flushed, 1);
  assert.equal(flushed.remaining, 0);
  assert.equal(callsB, 2);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('RawTcpBackend sends raw ZPL bytes over TCP 9100 simulation', async () => {
  const received = [];
  const tcpSrv = net.createServer((sock) => {
    sock.on('data', (c) => received.push(c));
    sock.on('end', () => sock.end());
  });
  await new Promise((r) => tcpSrv.listen(0, '127.0.0.1', r));
  const port = tcpSrv.address().port;

  const backend = new RawTcpBackend({ printer: { networkHost: '127.0.0.1', networkPort: port } }, makeSilentLogger());
  const probe = await backend.probe();
  assert.equal(probe.available, true);

  const res = await backend.sendRaw('^XA^PW520^LL360^XZ\n');
  assert.equal(res.backend, 'raw-tcp');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(Buffer.concat(received).toString('utf8'), '^XA^PW520^LL360^XZ\n');

  await new Promise((r) => tcpSrv.close(r));
});

test('VendorProxyBackend transparently proxies and fails over when down', async () => {
  const dir = makeTempDir();
  const logger = makeSilentLogger();
  const mockVendor = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        version: '1.0',
        seqNo: body.seqNo,
        funcName: body.funcName,
        rtnCode: 0,
        rsltMsg: 'OK',
        outParams: { libVersion: 'MOCK-VENDOR-2.0' },
      }));
    });
  });
  await new Promise((r) => mockVendor.listen(0, '127.0.0.1', r));
  const vendorPort = mockVendor.address().port;

  const cfg = {
    fallbackOrder: ['vendor-proxy', 'spool-queue'],
    allowQueueFallback: true,
    vendorProxy: { enabled: true, httpUrl: `http://127.0.0.1:${vendorPort}`, autoStart: false, timeoutMs: 1500 },
    label: { widthMm: 65, heightMm: 45, dpi: 203 },
    printer: { model: 'SONARAY SL-3240RZ' },
  };
  const router = new BackendRouter(cfg, dir, logger, [
    new VendorProxyBackend(cfg, logger),
    new SpoolQueueBackend(dir, logger),
  ]);

  const r1 = await router.handleWebPrtRpc({ version: '1.0', seqNo: '1', funcName: 'web_GetLibVersion', inParams: {} });
  assert.equal(r1._agentBackend, 'vendor-proxy');
  assert.equal(r1.outParams.libVersion, 'MOCK-VENDOR-2.0');

  // Stop vendor server -> automatic fallback to native handler
  if (typeof mockVendor.closeAllConnections === 'function') mockVendor.closeAllConnections();
  await new Promise((r) => mockVendor.close(r));
  const r2 = await router.handleWebPrtRpc({ version: '1.0', seqNo: '2', funcName: 'web_GetLibVersion', inParams: {} });
  assert.equal(r2._agentBackend, 'unified-native');
  assert.match(r2.outParams.libVersion, /SonarRayUnifiedAgent/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('HTTP + WebSocket + port fallback + WebPrtServer RPC end-to-end', async () => {
  const dir = makeTempDir();
  const logger = makeSilentLogger();

  // Occupy base HTTP port to verify automatic port offset fallback
  const blocker = http.createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const busyPort = blocker.address().port;
  const wsBasePort = busyPort + 200;

  const cfg = {
    host: '127.0.0.1',
    httpPort: busyPort,
    wsPort: wsBasePort,
    fallbackPortOffsets: [0, 10, 20],
    enableTls: false,
    fallbackOrder: ['spool-queue'],
    allowQueueFallback: true,
    printer: { model: 'SONARAY SL-3240RZ', matchPatterns: ['SONARAY'] },
    label: { widthMm: 65, heightMm: 45, orientation: 'portrait', dpi: 203, marginTopMm: 0, marginRightMm: 0, marginBottomMm: 0, marginLeftMm: 0 },
    vendorProxy: { enabled: false },
  };
  const router = new BackendRouter(cfg, dir, logger, [new SpoolQueueBackend(dir, logger)]);
  const srv = await createAgentServer({ config: cfg, router, logger, dataDir: dir, userConfigPath: path.join(dir, 'config.json') });

  assert.equal(srv.activeHttpPort, busyPort + 10, 'Should auto-fallback to +10 port offset');

  const health = await httpRequest(srv.activeHttpPort, 'GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);

  const dash = await httpRequest(srv.activeHttpPort, 'GET', '/');
  assert.equal(dash.status, 200);
  assert.match(dash.text, /SONARAY Unified Print/);

  // Create label context + draw text + set RFID + print via WebPrtServer RPC envelope
  const lc = await httpRequest(srv.activeHttpPort, 'POST', '/', { version: '1.0', seqNo: '10', funcName: 'web_CreateLabelContext', inParams: {} });
  assert.equal(lc.json.rtnCode, 0);
  const lcHdl = lc.json.outParams.lcHdl;
  await httpRequest(srv.activeHttpPort, 'POST', '/', { version: '1.0', seqNo: '11', funcName: 'web_Lbl_DrawText', inParams: { lcHdl, x: 5, y: 5, unit: 'mm', text: 'TAG-01' } });
  await httpRequest(srv.activeHttpPort, 'POST', '/', { version: '1.0', seqNo: '12', funcName: 'web_LcRfid_SetData', inParams: { lcHdl, epc: '11223344' } });
  const pr = await httpRequest(srv.activeHttpPort, 'POST', '/', { version: '1.0', seqNo: '13', funcName: 'web_PrintLc', inParams: { lcHdl } });
  assert.equal(pr.json.rtnCode, 0);
  assert.equal(pr.json.outParams.queued, true);

  // Verify WebSocket RPC round-trip
  const wsResp = await wsRoundTrip(srv.activeWsPort, { version: '1.0', seqNo: 'ws-1', funcName: 'web_GetPrtName', inParams: {} });
  assert.equal(wsResp.rtnCode, 0);
  assert.equal(wsResp.seqNo, 'ws-1');
  assert.equal(wsResp.outParams.prtName, 'SONARAY SL-3240RZ');

  await srv.close();
  if (typeof blocker.closeAllConnections === 'function') blocker.closeAllConnections();
  await new Promise((r) => blocker.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('TLS helper detects expired vendor server.crt and regenerates fresh localhost cert', () => {
  const expiredCert = path.join(__dirname, '..', '..', 'Micro Servel Local Print', 'x64', 'crt', 'server.crt');
  if (fs.existsSync(expiredCert)) {
    const check = isCertValid(expiredCert);
    assert.equal(check.valid, false);
    assert.equal(check.reason, 'expired');
  }

  const dir = makeTempDir();
  const tls = ensureLocalTlsCert({ enableTls: true }, dir, makeSilentLogger());
  assert.ok(tls && tls.cert && tls.key, 'Should generate valid self-signed localhost TLS cert');
  assert.equal(isCertValid(tls.certPath).valid, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('web_DSTP2x_LoadPdf -> SetPdfRFIDData -> PrintPdf -> DeletePdf renders ZPL ^GFA cleanly', async () => {
  const dir = makeTempDir();
  const logger = makeSilentLogger();
  const samplePdfDataUri = 'data:application/pdf;base64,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';

  const captured = [];
  const captureBackend = {
    id: 'direct-usb',
    label: 'Mock Capture',
    async probe() { return { available: true }; },
    async sendRaw(data) {
      captured.push(String(data));
      return { backend: 'direct-usb', bytesWritten: Buffer.byteLength(data) };
    },
  };
  const cfg = {
    fallbackOrder: ['direct-usb'],
    allowQueueFallback: false,
    vendorProxy: { enabled: false },
    printer: { model: 'SONARAY SL-3240RZ' },
    label: { widthMm: 65, heightMm: 45, orientation: 'portrait', dpi: 203, marginTopMm: 0, marginRightMm: 0, marginBottomMm: 0, marginLeftMm: 0 },
  };
  const router = new BackendRouter(cfg, dir, logger, [captureBackend]);

  const load = await router.handleWebPrtRpc({
    version: '1.0',
    seqNo: 'pdf-1',
    funcName: 'web_DSTP2x_LoadPdf',
    inParams: { pdfFileSrcType: '2', pdfFileSrc: samplePdfDataUri },
  });
  assert.equal(load.rtnCode, 0);
  assert.equal(load.outParams.pageCount, 1);
  const pdfHdl = load.outParams.pdfHdl;
  assert.ok(pdfHdl);

  // Verify exact vendor status schema (all serialized as strings by DSTP2xWebPrtServer.exe)
  const st = await router.handleWebPrtRpc({
    version: '1.0',
    seqNo: 'pdf-st',
    funcName: 'web_DSTP2x_GetPrtStatus',
    inParams: { devHdl: '1' },
  });
  assert.equal(st.rtnCode, 0);
  assert.equal(st.outParams.isReady, '1');
  assert.equal(st.outParams.mainStatusCode, '0');
  assert.equal(st.outParams.warnCode, '0');
  assert.equal(st.outParams.errorCode, '0');
  assert.equal(st.outParams.prtStatusDesc, 'Ready');

  // Verify emulation / dpi / offset setters succeed (commonly called right before PrintPdf)
  const emu = await router.handleWebPrtRpc({ version: '1.0', seqNo: 'pdf-emu', funcName: 'web_DSTP2x_SetPrnEmulation', inParams: { emulation: '1' } });
  assert.equal(emu.rtnCode, 0);
  const dpi = await router.handleWebPrtRpc({ version: '1.0', seqNo: 'pdf-dpi', funcName: 'web_DSTP2x_SetImgDpi', inParams: { dpi: '203' } });
  assert.equal(dpi.rtnCode, 0);

  const rfid = await router.handleWebPrtRpc({
    version: '1.0',
    seqNo: 'pdf-2',
    funcName: 'web_DSTP2x_SetPdfRFIDData',
    inParams: { rfidRgnType: '1', rfidDataFmt: 2, data: 'A00000041932' },
  });
  assert.equal(rfid.rtnCode, 0);

  const pr = await router.handleWebPrtRpc({
    version: '1.0',
    seqNo: 'pdf-3',
    funcName: 'web_DSTP2x_PrintPdf',
    inParams: { pdfHdl, pageNo: 1, outFileType: '0', rfidReadType: '2' },
  });
  assert.equal(pr.rtnCode, 0);
  assert.equal(pr.outParams.pagesPrinted, 1);
  assert.equal(captured.length, 1);
  assert.match(captured[0], /\^PW519/);
  assert.match(captured[0], /\^LL360/);
  assert.match(captured[0], /\^GFA,/);
  // Exact 12-hex-char (6 byte / 3 word) EPC sets PC bits to 0x1800 so readers don't append trailing zeros
  assert.match(captured[0], /\^RFW,H,1,2,1\^FD1800\^FS/);
  assert.match(captured[0], /\^RFW,H,2,6,1\^FDA00000041932\^FS/);

  const del = await router.handleWebPrtRpc({
    version: '1.0',
    seqNo: 'pdf-4',
    funcName: 'web_DSTP2x_DeletePdf',
    inParams: { pdfHdl },
  });
  assert.equal(del.rtnCode, 0);

  fs.rmSync(dir, { recursive: true, force: true });
});
