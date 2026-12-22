'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { ensureDir } = require('./config');

/**
 * Checks if a PEM certificate file is valid and not expired.
 */
function isCertValid(certPath, minDaysRemaining = 1) {
  if (!certPath || !fs.existsSync(certPath)) return { valid: false, reason: 'missing' };
  try {
    const out = execFileSync('openssl', ['x509', '-in', certPath, '-enddate', '-noout'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const m = out.match(/notAfter=(.+)/i);
    if (!m) return { valid: false, reason: 'unparseable' };
    const expiry = Date.parse(m[1]);
    if (Number.isNaN(expiry)) return { valid: false, reason: 'invalid-date' };
    const remainingMs = expiry - Date.now();
    if (remainingMs < minDaysRemaining * 86400 * 1000) {
      return { valid: false, reason: 'expired', notAfter: m[1] };
    }
    return { valid: true, notAfter: m[1] };
  } catch (_err) {
    return { valid: false, reason: 'openssl-check-failed' };
  }
}

/**
 * Attempts to generate a fresh localhost self-signed certificate.
 * Returns { key, cert, certPath, keyPath } on success, or null if OpenSSL is unavailable.
 */
function ensureLocalTlsCert(config, dataDir, logger) {
  if (!config.enableTls) return null;

  const certDir = ensureDir(path.join(dataDir, 'certs'));
  const certPath = config.tlsCertPath || path.join(certDir, 'localhost.crt');
  const keyPath = config.tlsKeyPath || path.join(certDir, 'localhost.key');

  const check = isCertValid(certPath);
  if (check.valid && fs.existsSync(keyPath)) {
    return {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
      certPath,
      keyPath,
      notAfter: check.notAfter,
    };
  }

  logger.warn('TLS certificate missing or expired, attempting automatic regeneration', { certPath, reason: check.reason });
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '365', '-nodes',
      '-keyout', keyPath,
      '-out', certPath,
      '-subj', '/CN=localhost/O=SonarRay Unified Agent',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ], { timeout: 10000, stdio: ['ignore', 'ignore', 'ignore'] });

    return {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
      certPath,
      keyPath,
      regenerated: true,
    };
  } catch (err) {
    logger.warn('TLS cert auto-regeneration failed — falling back to plain HTTP/WS on loopback', { error: err.message });
    return null;
  }
}

module.exports = { isCertValid, ensureLocalTlsCert };
