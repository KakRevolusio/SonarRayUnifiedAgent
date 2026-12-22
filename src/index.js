#!/usr/bin/env node
'use strict';

/**
 * Entry point for the SONARAY Unified Print & RFID Agent.
 * Supports `--doctor` (backend diagnostics), `--test-print` (CLI smoke test),
 * and daemon mode with a single-instance `/health` guard to prevent duplicate
 * background processes from drifting onto fallback ports after reboot.
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { loadConfig, ensureDir } = require('./config');
const { Logger } = require('./logger');
const { BackendRouter } = require('./backends/router');
const { createAgentServer } = require('./server');
const { buildTestLabelZpl } = require('./zpl');

function isAgentAlreadyRunning(host, port, useTls = false) {
  return new Promise((resolve) => {
    const mod = useTls ? https : http;
    const req = mod.request({
      hostname: host || '127.0.0.1',
      port: Number(port || 9001),
      path: '/health',
      method: 'GET',
      timeout: 1000,
      rejectUnauthorized: false,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(Boolean(parsed && parsed.ok && parsed.service === 'sonaray-unified-agent'));
        } catch (_err) {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

async function main() {
  const args = process.argv.slice(2);
  const isDoctor = args.includes('--doctor');
  const isTestPrint = args.includes('--test-print');

  const { config, userConfigPath, dataDir } = loadConfig();
  ensureDir(dataDir);
  const logger = new Logger({
    level: config.logLevel,
    logDir: path.join(dataDir, 'logs'),
    retentionDays: config.logRetentionDays,
  });

  const router = new BackendRouter(config, dataDir, logger);

  if (isDoctor) {
    const probes = await router.probeAll({ reset: true });
    console.log(JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      dataDir,
      userConfigPath,
      label: router.getStatusSnapshot().label,
      activeBackend: router.activeBackendId,
      backends: probes,
    }, null, 2));
    return;
  }

  if (isTestPrint) {
    const zpl = buildTestLabelZpl(config.label);
    const result = await router.sendRawWithFallback(zpl, { funcName: 'cli-test-print' });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  // Single-instance guard: if another copy is already listening cleanly (e.g. from both
  // Scheduled Task and Run registry / systemd and XDG autostart), exit 0 instead of
  // silently jumping to fallback port 9011.
  const alreadyUp = await isAgentAlreadyRunning(config.host, config.httpPort, Boolean(config.enableTls));
  if (alreadyUp) {
    logger.info('SONARAY Unified Agent is already running — skipping duplicate instance', {
      host: config.host,
      port: config.httpPort,
    });
    return;
  }

  const probes = await router.probeAll();
  const srv = await createAgentServer({ config, router, logger, dataDir, userConfigPath });

  const stateFile = path.join(dataDir, 'runtime-state.json');
  const state = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    platform: process.platform,
    host: config.host,
    httpUrl: `${srv.httpProtocol}://${config.host}:${srv.activeHttpPort}`,
    wsUrl: `${srv.wsProtocol}://${config.host}:${srv.activeWsPort}`,
    activeBackend: router.activeBackendId,
    tlsEnabled: srv.tlsEnabled,
  };
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');

  logger.info('SONARAY Unified Agent started', {
    ...state,
    availableBackends: probes.filter((p) => p.probe.available).map((p) => p.id),
  });

  const shutdown = async (sig) => {
    logger.info(`Received ${sig}, shutting down gracefully`);
    try { await srv.close(); } catch (_err) { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
}

module.exports = { main };
