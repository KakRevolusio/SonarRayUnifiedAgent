'use strict';

/**
 * Configuration loader and persistence helper.
 * Merges `config/default.json`, per-user `config.json` (stripping UTF-8 BOM if
 * written by Windows PowerShell 5.1), and optional `SONARAY_*` environment overrides.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_CONFIG_PATH = path.join(__dirname, '..', 'config', 'default.json');

function getDataDir() {
  if (process.env.SONARAY_DATA_DIR) {
    return process.env.SONARAY_DATA_DIR;
  }
  const home = os.homedir();
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || process.env.APPDATA || home;
    return path.join(base, 'SonarRayUnifiedAgent');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'SonarRayUnifiedAgent');
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return path.join(xdg, 'sonaray-unified-agent');
}

function getUserConfigPath() {
  return process.env.SONARAY_CONFIG_PATH || path.join(getDataDir(), 'config.json');
}

function deepMerge(target, source) {
  const out = Array.isArray(target) ? [...target] : { ...target };
  if (!source || typeof source !== 'object') return out;
  for (const [k, v] of Object.entries(source)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

function loadConfig(overridePath) {
  const defaults = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));
  const userPath = overridePath || getUserConfigPath();
  let userCfg = {};
  if (fs.existsSync(userPath)) {
    try {
      const raw = fs.readFileSync(userPath, 'utf8').replace(/^\uFEFF/, '');
      userCfg = JSON.parse(raw);
    } catch (_err) {
      userCfg = {};
    }
  }
  const merged = deepMerge(defaults, userCfg);
  if (process.env.SONARAY_HOST) merged.host = process.env.SONARAY_HOST;
  if (process.env.SONARAY_HTTP_PORT) merged.httpPort = Number(process.env.SONARAY_HTTP_PORT);
  if (process.env.SONARAY_WS_PORT) merged.wsPort = Number(process.env.SONARAY_WS_PORT);
  if (process.env.SONARAY_PRINTER_IP) merged.printer.networkHost = process.env.SONARAY_PRINTER_IP;
  if (process.env.SONARAY_PRINTER_PORT) merged.printer.networkPort = Number(process.env.SONARAY_PRINTER_PORT);
  return { config: merged, userConfigPath: userPath, dataDir: getDataDir() };
}

function saveUserConfig(patch, targetPath) {
  const { config, userConfigPath } = loadConfig(targetPath);
  const next = deepMerge(config, patch);
  const dest = targetPath || userConfigPath;
  ensureDir(path.dirname(dest));
  fs.writeFileSync(dest, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

module.exports = {
  DEFAULT_CONFIG_PATH,
  getDataDir,
  getUserConfigPath,
  deepMerge,
  ensureDir,
  loadConfig,
  saveUserConfig,
};
