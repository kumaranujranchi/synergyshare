'use strict';
/**
 * Host configuration, unattended password hashing (scrypt), alias validation,
 * granular session permissions, and remote system information snapshot.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_PERMISSIONS = Object.freeze({
  input: true,        // mouse & keyboard control
  clipboard: true,    // two-way clipboard sync
  files: true,        // remote file manager & transfers
  chat: true,         // two-way text chat
  sysinfo: true,      // view OS / hardware info
  lockScreen: true,   // allow lock workstation action
  audio: false,       // audio loopback (requires virtual driver on macOS)
});

const ALIAS_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/i;

function normalizeAlias(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase().replace(/@ad$/, '');
  return ALIAS_RE.test(cleaned) ? cleaned : null;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const [salt, hex] = stored.split(':');
  if (!salt || !hex) return false;
  try {
    const a = crypto.scryptSync(password, salt, 32);
    const b = Buffer.from(hex, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function normalizePermissions(raw) {
  const out = { ...DEFAULT_PERMISSIONS };
  if (!raw || typeof raw !== 'object') return out;
  for (const key of Object.keys(DEFAULT_PERMISSIONS)) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  return out;
}

function loadConfig(filePath) {
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {}
  return {
    id: typeof data.id === 'string' && /^\d{9}$/.test(data.id) ? data.id : null,
    alias: normalizeAlias(data.alias),
    unattendedHash: typeof data.unattendedHash === 'string' ? data.unattendedHash : null,
    permissions: normalizePermissions(data.permissions),
    fileRoot: typeof data.fileRoot === 'string' && data.fileRoot.trim() ? data.fileRoot.trim() : os.homedir(),
  };
}

function saveConfig(filePath, cfg) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const payload = {
    id: cfg.id || null,
    alias: normalizeAlias(cfg.alias),
    unattendedHash: cfg.unattendedHash || null,
    permissions: normalizePermissions(cfg.permissions),
    fileRoot: cfg.fileRoot || os.homedir(),
  };
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), { mode: 0o600 });
  return payload;
}

function collectSystemInfo(backendName, displays = [], permissions = DEFAULT_PERMISSIONS) {
  const cpus = os.cpus() || [];
  return {
    hostname: os.hostname(),
    platform: os.platform(),
    arch: os.arch(),
    release: os.release(),
    uptimeSec: Math.round(os.uptime()),
    cpuModel: cpus[0] ? cpus[0].model.trim() : 'unknown',
    cpuCores: cpus.length,
    totalMemMB: Math.round(os.totalmem() / (1024 * 1024)),
    freeMemMB: Math.round(os.freemem() / (1024 * 1024)),
    user: os.userInfo().username,
    homeDir: os.homedir(),
    backend: backendName,
    displays,
    permissions: normalizePermissions(permissions),
    nodeVersion: process.version,
  };
}

module.exports = {
  DEFAULT_PERMISSIONS,
  normalizeAlias,
  hashPassword,
  verifyPassword,
  normalizePermissions,
  loadConfig,
  saveConfig,
  collectSystemInfo,
};
