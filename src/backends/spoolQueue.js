'use strict';

const fs = require('fs');
const path = require('path');
const { ensureDir } = require('../config');

/**
 * Scenario 5: Persistent Offline Spool Queue Fallback
 * Saves print jobs safely to disk if every physical backend is temporarily unavailable
 * so no label job is ever lost. Jobs can be flushed once the printer reconnects.
 */
class SpoolQueueBackend {
  constructor(dataDir, logger) {
    this.id = 'spool-queue';
    this.label = 'Offline Spool Queue (Safe Fallback)';
    this.queueDir = ensureDir(path.join(dataDir, 'queue'));
    this.logger = logger;
    this.lastProbe = { available: true, queueDir: this.queueDir };
  }

  async probe() {
    this.lastProbe = {
      available: true,
      queueDir: this.queueDir,
      pendingCount: this.listJobs().length,
    };
    return this.lastProbe;
  }

  async sendRaw(rawBytes, meta = {}) {
    ensureDir(this.queueDir);
    const id = `job-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const payload = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(String(rawBytes), 'utf8');
    const record = {
      id,
      createdAt: new Date().toISOString(),
      meta,
      bytes: payload.length,
      payloadBase64: payload.toString('base64'),
    };
    const file = path.join(this.queueDir, `${id}.json`);
    fs.writeFileSync(file, JSON.stringify(record, null, 2), 'utf8');
    this.logger.warn('Printer unavailable — job saved to offline spool queue', { id, bytes: payload.length });
    return { backend: this.id, queued: true, jobId: id, bytesWritten: payload.length };
  }

  listJobs() {
    try {
      return fs.readdirSync(this.queueDir)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .map((file) => {
          const full = path.join(this.queueDir, file);
          try {
            const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
            return { id: parsed.id, createdAt: parsed.createdAt, bytes: parsed.bytes, meta: parsed.meta, file: full };
          } catch (_err) {
            return null;
          }
        })
        .filter(Boolean);
    } catch (_err) {
      return [];
    }
  }

  readJobPayload(id) {
    const full = path.join(this.queueDir, `${id}.json`);
    if (!fs.existsSync(full)) return null;
    const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
    return { ...parsed, buffer: Buffer.from(parsed.payloadBase64, 'base64'), file: full };
  }

  removeJob(id) {
    const full = path.join(this.queueDir, `${id}.json`);
    if (fs.existsSync(full)) {
      fs.unlinkSync(full);
      return true;
    }
    return false;
  }
}

module.exports = { SpoolQueueBackend };
