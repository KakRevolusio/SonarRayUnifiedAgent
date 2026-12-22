'use strict';

/**
 * Lightweight structured logger with daily file rotation, retention cleanup,
 * and an in-memory ring buffer exposed through `GET /api/status` for the dashboard.
 */

const fs = require('fs');
const path = require('path');
const { ensureDir } = require('./config');

const LEVELS = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
};

class Logger {
  constructor({ level = 'info', logDir = null, retentionDays = 7, maxMemory = 200 } = {}) {
    this.level = LEVELS[level] !== undefined ? LEVELS[level] : LEVELS.info;
    this.logDir = logDir;
    this.retentionDays = retentionDays;
    this.maxMemory = maxMemory;
    this.recent = [];
    if (this.logDir) {
      try {
        ensureDir(this.logDir);
        this.pruneOldLogs();
      } catch (_err) {
        this.logDir = null;
      }
    }
  }

  pruneOldLogs() {
    if (!this.logDir || !this.retentionDays) return;
    const cutoff = Date.now() - this.retentionDays * 24 * 60 * 60 * 1000;
    try {
      for (const file of fs.readdirSync(this.logDir)) {
        if (!file.startsWith('agent-') || !file.endsWith('.log')) continue;
        const full = path.join(this.logDir, file);
        const stat = fs.statSync(full);
        if (stat.mtimeMs < cutoff) {
          fs.unlinkSync(full);
        }
      }
    } catch (_err) {
      // ignore cleanup failures
    }
  }

  write(levelName, msg, meta) {
    const lvl = LEVELS[levelName] || LEVELS.info;
    const entry = {
      ts: new Date().toISOString(),
      level: levelName,
      msg,
      ...(meta !== undefined ? { meta } : {}),
    };
    this.recent.push(entry);
    if (this.recent.length > this.maxMemory) {
      this.recent.shift();
    }
    if (lvl > this.level) return;

    const line = `[${entry.ts}] [${levelName.toUpperCase()}] ${msg}${meta !== undefined ? ' ' + safeStringify(meta) : ''}`;
    if (this.logDir) {
      const dateTag = entry.ts.slice(0, 10);
      try {
        fs.appendFileSync(path.join(this.logDir, `agent-${dateTag}.log`), line + '\n', 'utf8');
      } catch (_err) {
        // ignore write failure
      }
    }
    if (levelName === 'error') {
      process.stderr.write(line + '\n');
    } else if (process.env.SONARAY_QUIET !== '1') {
      process.stdout.write(line + '\n');
    }
  }

  error(msg, meta) { this.write('error', msg, meta); }
  warn(msg, meta) { this.write('warn', msg, meta); }
  info(msg, meta) { this.write('info', msg, meta); }
  debug(msg, meta) { this.write('debug', msg, meta); }
}

function safeStringify(v) {
  try {
    return JSON.stringify(v);
  } catch (_err) {
    return String(v);
  }
}

module.exports = { Logger, LEVELS };
