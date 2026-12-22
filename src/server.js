'use strict';

/**
 * HTTP/HTTPS + WebSocket server exposing:
 *   - DSTP2x WebPrtServer-compatible JSON RPC (`POST /` and WebSocket `ws://127.0.0.1:9002`)
 *   - REST endpoints (`/health`, `/api/status`, `/api/print/zpl`, `/api/print/test`, `/api/queue/*`)
 *   - Local diagnostic dashboard (`GET /`)
 * Includes CORS + Private Network Access headers and automatic port-offset fallback.
 */

const http = require('http');
const https = require('https');
const { attachWebSocketServer } = require('./wsServer');
const { ensureLocalTlsCert } = require('./tls');
const { saveUserConfig } = require('./config');
const { buildTestLabelZpl, buildZplFromElements, resolveLabelGeometry } = require('./zpl');

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type,x-access-token,x-sign,x-tenant-id,x-timestamp,x-version');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
}

function sendJson(res, statusCode, obj) {
  const body = Buffer.from(JSON.stringify(obj, null, 2), 'utf8');
  setCors(res);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json;charset=utf-8',
    'Content-Length': body.length,
  });
  res.end(body);
}

function readBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function listenWithFallback(server, host, basePort, offsets = [0, 10, 20, 30, 100]) {
  return new Promise((resolve, reject) => {
    let idx = 0;
    const tryNext = () => {
      if (idx >= offsets.length) {
        return reject(new Error(`Unable to bind ${host} near port ${basePort}`));
      }
      const port = Number(basePort) + Number(offsets[idx++]);
      const onError = (err) => {
        if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
          server.removeListener('listening', onListening);
          tryNext();
        } else {
          reject(err);
        }
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    };
    tryNext();
  });
}

function renderDashboardHtml(status, info) {
  const label = status.label;
  const rows = status.backends.map((b) => {
    const badgeColor = b.state === 'healthy' || b.state === 'ready' ? '#15803d'
      : b.state === 'degraded' ? '#b45309' : '#64748b';
    return `<tr>
      <td><strong>${b.id}</strong><br><small style="color:#64748b">${b.label}</small></td>
      <td><span style="background:${badgeColor};color:#fff;padding:2px 8px;border-radius:999px;font-size:12px">${b.state}</span></td>
      <td>${b.lastProbe && b.lastProbe.available ? 'Available' : (b.lastProbe && b.lastProbe.reason) || b.lastError || '-'}</td>
      <td>${b.failures || 0}</td>
    </tr>`;
  }).join('');

  return `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8">
  <title>SONARAY Unified Agent</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 24px; background: #f8fafc; color: #0f172a; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; margin-bottom: 16px; max-width: 960px; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #e2e8f0; font-size: 14px; }
    button { background: #0f172a; color: #fff; border: 0; border-radius: 8px; padding: 8px 14px; cursor: pointer; margin-right: 8px; font-size: 13px; }
    button.secondary { background: #e2e8f0; color: #0f172a; }
    pre { background: #0f172a; color: #e2e8f0; padding: 12px; border-radius: 8px; overflow: auto; font-size: 12px; max-height: 220px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
    .stat { background: #f1f5f9; border-radius: 8px; padding: 12px; }
    .stat .k { font-size: 12px; color: #64748b; }
    .stat .v { font-size: 16px; font-weight: 600; margin-top: 4px; }
  </style>
</head>
<body>
  <div class="card">
    <h1 style="margin:0 0 6px">SONARAY Unified Print &amp; RFID Agent</h1>
    <p style="margin:0;color:#475569">Platform: <b>${info.platform}</b> | HTTP: <b>${info.httpProtocol}://${info.host}:${info.activeHttpPort}</b> | WS: <b>${info.wsProtocol}://${info.host}:${info.activeWsPort}</b></p>
    <div class="grid" style="margin-top:16px">
      <div class="stat"><div class="k">Active Backend</div><div class="v">${status.activeBackend || 'none'}</div></div>
      <div class="stat"><div class="k">Label Default</div><div class="v">${label.widthMm.toFixed(2)} × ${label.heightMm.toFixed(2)} mm (${label.orientation})</div></div>
      <div class="stat"><div class="k">Margins (L/T/R/B)</div><div class="v">${label.marginLeftMm}/${label.marginTopMm}/${label.marginRightMm}/${label.marginBottomMm} mm</div></div>
      <div class="stat"><div class="k">Offline Queue</div><div class="v">${status.pendingQueueCount} job</div></div>
    </div>
    <div style="margin-top:16px">
      <button onclick="doAction('/api/print/test', {})">Test Print Label</button>
      <button class="secondary" onclick="doAction('/api/backends/probe', {reset:true})">Probe &amp; Reset Fallback</button>
      <button class="secondary" onclick="doAction('/api/queue/flush', {})">Flush Offline Queue</button>
    </div>
  </div>
  <div class="card">
    <h2 style="margin:0 0 8px;font-size:18px">Skenario Fallback Otomatis</h2>
    <table>
      <thead><tr><th>Backend</th><th>Status</th><th>Detail / Alasan</th><th>Failures</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>
  <div class="card">
    <h2 style="margin:0 0 8px;font-size:18px">Output Aksi Terakhir</h2>
    <pre id="out">Siap.</pre>
  </div>
  <script>
    async function doAction(url, body) {
      const out = document.getElementById('out');
      out.textContent = 'Memproses ' + url + '...';
      try {
        const res = await fetch(url, { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) });
        out.textContent = JSON.stringify(await res.json(), null, 2);
      } catch (e) {
        out.textContent = String(e);
      }
    }
  </script>
</body>
</html>`;
}

async function createAgentServer({ config, router, logger, dataDir, userConfigPath }) {
  const tlsOptions = ensureLocalTlsCert(config, dataDir, logger);
  const httpProtocol = tlsOptions ? 'https' : 'http';
  const wsProtocol = tlsOptions ? 'wss' : 'ws';

  const requestHandler = async (req, res) => {
    setCors(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    const url = new URL(req.url || '/', `${httpProtocol}://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, {
          ok: true,
          service: 'sonaray-unified-agent',
          platform: process.platform,
          activeBackend: router.activeBackendId,
          tls: Boolean(tlsOptions),
        });
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        return sendJson(res, 200, {
          ok: true,
          platform: process.platform,
          host: config.host,
          httpPort: config.activeHttpPort,
          wsPort: config.activeWsPort,
          tls: Boolean(tlsOptions),
          ...router.getStatusSnapshot(),
          recentLogs: logger.recent.slice(-40),
        });
      }

      if (req.method === 'GET' && pathname === '/api/queue') {
        const q = router.backends.get('spool-queue');
        return sendJson(res, 200, { ok: true, jobs: q ? q.listJobs() : [] });
      }

      if (req.method === 'POST' && pathname === '/api/queue/flush') {
        const result = await router.flushQueue();
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (req.method === 'POST' && pathname === '/api/backends/probe') {
        const raw = await readBody(req);
        const body = raw ? JSON.parse(raw) : {};
        const probes = await router.probeAll({ reset: Boolean(body.reset) });
        return sendJson(res, 200, { ok: true, activeBackend: router.activeBackendId, backends: probes });
      }

      if (req.method === 'POST' && pathname === '/api/config') {
        const raw = await readBody(req);
        const patch = raw ? JSON.parse(raw) : {};
        const updated = saveUserConfig(patch, userConfigPath);
        Object.assign(config, updated);
        return sendJson(res, 200, { ok: true, label: resolveLabelGeometry(config.label), config });
      }

      if (req.method === 'POST' && pathname === '/api/print/test') {
        const raw = await readBody(req);
        const body = raw ? JSON.parse(raw) : {};
        const zpl = buildTestLabelZpl(config.label, body);
        const result = await router.sendRawWithFallback(zpl, { funcName: 'test-print' });
        return sendJson(res, 200, { ...result, zpl });
      }

      if (req.method === 'POST' && pathname === '/api/print/zpl') {
        const raw = await readBody(req);
        const body = raw ? JSON.parse(raw) : {};
        const zpl = body.zpl
          ? String(body.zpl)
          : buildZplFromElements({ ...config.label, ...(body.label || {}) }, body.elements || [], body.rfid || null, body.copies || 1);
        const result = await router.sendRawWithFallback(zpl, {
          networkHost: body.networkHost,
          networkPort: body.networkPort,
          queue: body.queue,
          devicePath: body.devicePath,
          physicalOnly: Boolean(body.physicalOnly),
          funcName: 'print-zpl',
        });
        return sendJson(res, 200, result);
      }

      if (req.method === 'GET' && pathname === '/') {
        const status = router.getStatusSnapshot();
        const html = renderDashboardHtml(status, {
          platform: process.platform,
          host: config.host,
          httpProtocol,
          wsProtocol,
          activeHttpPort: config.activeHttpPort,
          activeWsPort: config.activeWsPort,
        });
        const buf = Buffer.from(html, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8', 'Content-Length': buf.length });
        return res.end(buf);
      }

      // Drop-in compatibility with DSTP2xWebPrtServer HTTP JSON RPC (POST to any path with funcName)
      if (req.method === 'POST') {
        const raw = await readBody(req);
        let parsed;
        try {
          parsed = JSON.parse(raw || '{}');
        } catch (_err) {
          return sendJson(res, 400, { rtnCode: -400, rsltMsg: 'body Json Parse error', outParams: {} });
        }
        if (parsed && parsed.funcName) {
          const rpcResp = await router.handleWebPrtRpc(parsed);
          return sendJson(res, 200, rpcResp);
        }
      }

      return sendJson(res, 404, { ok: false, error: `Route not found: ${req.method} ${pathname}` });
    } catch (err) {
      logger.error('HTTP request error', { method: req.method, pathname, error: err.message });
      return sendJson(res, 500, { ok: false, error: err.message, attempts: err.attempts || [] });
    }
  };

  const httpServer = tlsOptions ? https.createServer(tlsOptions, requestHandler) : http.createServer(requestHandler);
  const wsHttpServer = tlsOptions ? https.createServer(tlsOptions, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('SONARAY Unified Agent WebSocket endpoint\n');
  }) : http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('SONARAY Unified Agent WebSocket endpoint\n');
  });

  const handleWsMessage = async (text, reply) => {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (_err) {
      return reply({ rtnCode: -400, rsltMsg: 'body Json Parse error', outParams: {} });
    }
    if (parsed && parsed.funcName) {
      const rpcResp = await router.handleWebPrtRpc(parsed);
      return reply(rpcResp);
    }
    if (parsed && parsed.type === 'status') {
      return reply({ type: 'status', ...router.getStatusSnapshot() });
    }
    return reply({ rtnCode: -400, rsltMsg: 'missing funcName', outParams: {} });
  };

  const wsMain = attachWebSocketServer(wsHttpServer, { onMessage: handleWsMessage, logger });
  // Also allow WS upgrade directly on the HTTP port as a convenience fallback.
  const wsHttp = attachWebSocketServer(httpServer, { onMessage: handleWsMessage, logger });

  const offsets = Array.isArray(config.fallbackPortOffsets) ? config.fallbackPortOffsets : [0, 10, 20, 30, 100];
  const activeHttpPort = await listenWithFallback(httpServer, config.host, config.httpPort, offsets);
  const activeWsPort = await listenWithFallback(wsHttpServer, config.host, config.wsPort, offsets);

  config.activeHttpPort = activeHttpPort;
  config.activeWsPort = activeWsPort;

  const close = () => Promise.all([
    new Promise((r) => {
      for (const s of wsHttp.clients) { try { s.destroy(); } catch (_err) {} }
      if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
      httpServer.close(() => r());
    }),
    new Promise((r) => {
      for (const s of wsMain.clients) { try { s.destroy(); } catch (_err) {} }
      if (typeof wsHttpServer.closeAllConnections === 'function') wsHttpServer.closeAllConnections();
      wsHttpServer.close(() => r());
    }),
  ]);

  return {
    httpServer,
    wsHttpServer,
    ws: wsMain,
    activeHttpPort,
    activeWsPort,
    httpProtocol,
    wsProtocol,
    tlsEnabled: Boolean(tlsOptions),
    close,
  };
}

module.exports = { createAgentServer, listenWithFallback };
