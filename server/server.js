'use strict';
/**
 * Signaling + relay server for Remote Desk.
 *
 * Host registers -> gets a 9-digit ID (and optional alias, e.g. "office-mac").
 * Viewer connects with ID or alias + session password (or unattended password).
 * Server verifies credentials and asks the host for consent (unless unattended
 * password matched). After approval it ONLY relays WebRTC signaling (SDP / ICE).
 * Video (H.264, SRTP), input, chat, clipboard, and files flow peer-to-peer over
 * encrypted DTLS/SRTP data channels (or via a TURN relay).
 *
 * ICE config (env):
 *   STUN_URLS   comma list, default stun:stun.l.google.com:19302 ('' disables)
 *   TURN_URL    e.g. turn:turn.example.com:3478   (coturn)
 *   TURN_SECRET coturn static-auth-secret -> ephemeral per-session credentials
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { normalizeAlias, verifyPassword } = require('../host/features/config');

const PORT = Number(process.env.PORT || 8080);
const VIEWER_DIR = path.join(__dirname, '..', 'viewer');
const LANDING_DIR = path.join(__dirname, '..', 'landing');
const DOWNLOADS_DIR = path.join(__dirname, '..', 'downloads');
const MAX_FAILS = 5;            // wrong passwords before lockout
const LOCK_MS = 60_000;         // lockout duration
const STARTED_AT = Date.now();

const STATIC_FILES = {
  '/': { dir: VIEWER_DIR, file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { dir: VIEWER_DIR, file: 'index.html', type: 'text/html; charset=utf-8' },
  '/style.css': { dir: VIEWER_DIR, file: 'style.css', type: 'text/css; charset=utf-8' },
  '/app.js': { dir: VIEWER_DIR, file: 'app.js', type: 'application/javascript; charset=utf-8' },
  '/landing': { dir: LANDING_DIR, file: 'index.html', type: 'text/html; charset=utf-8' },
  '/landing/': { dir: LANDING_DIR, file: 'index.html', type: 'text/html; charset=utf-8' },
  '/landing/index.html': { dir: LANDING_DIR, file: 'index.html', type: 'text/html; charset=utf-8' },
  '/pricing': { dir: LANDING_DIR, file: 'pricing.html', type: 'text/html; charset=utf-8' },
  '/pricing/': { dir: LANDING_DIR, file: 'pricing.html', type: 'text/html; charset=utf-8' },
  '/landing/pricing.html': { dir: LANDING_DIR, file: 'pricing.html', type: 'text/html; charset=utf-8' },
  '/download': { dir: LANDING_DIR, file: 'download.html', type: 'text/html; charset=utf-8' },
  '/download/': { dir: LANDING_DIR, file: 'download.html', type: 'text/html; charset=utf-8' },
  '/landing/download.html': { dir: LANDING_DIR, file: 'download.html', type: 'text/html; charset=utf-8' },
  '/landing/style.css': { dir: LANDING_DIR, file: 'style.css', type: 'text/css; charset=utf-8' },
  '/landing/script.js': { dir: LANDING_DIR, file: 'script.js', type: 'application/javascript; charset=utf-8' },
};

/** @type {Map<string, Host>} */
const hosts = new Map();
/** @type {Map<string, string>} alias -> host id */
const aliases = new Map();
/** @type {Map<string, {fails:number, until:number}>} */
const ipFails = new Map();

const sha = (salt, pw) =>
  crypto.createHash('sha256').update(salt).update(pw).digest();

function iceServers() {
  const out = [];
  const stun = (process.env.STUN_URLS ?? 'stun:stun.l.google.com:19302')
    .split(',').map((x) => x.trim()).filter(Boolean);
  if (stun.length) out.push({ urls: stun });
  if (process.env.TURN_URL && process.env.TURN_SECRET) {
    const username = `${Math.floor(Date.now() / 1000) + 3600}:remote-desk`;
    const credential = crypto.createHmac('sha1', process.env.TURN_SECRET).update(username).digest('base64');
    out.push({ urls: process.env.TURN_URL.split(',').map((x) => x.trim()), username, credential });
  }
  return out;
}

function newId() {
  for (;;) {
    const id = String(crypto.randomInt(100_000_000, 1_000_000_000));
    if (!hosts.has(id)) return id;
  }
}

function send(ws, obj) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function locked(rec) {
  return Boolean(rec && rec.until > Date.now());
}

function noteFail(map, key) {
  const rec = map.get(key) || { fails: 0, until: 0 };
  rec.fails += 1;
  if (rec.fails >= MAX_FAILS) {
    rec.until = Date.now() + LOCK_MS;
    rec.fails = 0;
  }
  map.set(key, rec);
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({
      ok: true,
      hosts: hosts.size,
      uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
    }));
  }
  if (urlPath.startsWith('/downloads/')) {
    const fileName = path.basename(urlPath);
    const fullPath = path.join(DOWNLOADS_DIR, fileName);
    if (!fullPath.startsWith(DOWNLOADS_DIR + path.sep) || !fs.existsSync(fullPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: 'Installer not yet uploaded' }));
    }
    const stat = fs.statSync(fullPath);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(fullPath).pipe(res);
    return;
  }
  const entry = STATIC_FILES[urlPath];
  if (entry) {
    fs.readFile(path.join(entry.dir, entry.file), (err, buf) => {
      if (err) { res.writeHead(500); return res.end('viewer asset missing'); }
      res.writeHead(200, {
        'Content-Type': entry.type,
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store',
      });
      res.end(buf);
    });
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8 * 1024 * 1024 });

wss.on('connection', (ws, req) => {
  const ip = req.socket.remoteAddress || 'unknown';
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.role = null;

  ws.on('message', (data, isBinary) => {
    if (isBinary || data.length > 64 * 1024) return;
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (!msg || typeof msg.t !== 'string') return;

    switch (msg.t) {
      case 'register': return onRegister(ws, msg);
      case 'connect': return onConnect(ws, msg, ip);
      case 'accept': return onDecision(ws, true);
      case 'reject': return onDecision(ws, false);
      case 'end': return endSession(ws);
      case 'signal': {
        const d = msg.d;
        if (!d || typeof d !== 'object') return;
        if (ws.role === 'viewer' && ws.approved) send(ws.host.ws, { t: 'signal', d });
        else if (ws.role === 'host' && ws.host.viewer && ws.host.viewer.approved) send(ws.host.viewer, { t: 'signal', d });
        return;
      }
      default: return;
    }
  });

  ws.on('close', () => {
    if (ws.role === 'host') {
      if (ws.host.viewer) {
        send(ws.host.viewer, { t: 'ended', reason: 'host-offline' });
        ws.host.viewer.close();
      }
      if (hosts.get(ws.host.id) === ws.host) hosts.delete(ws.host.id);
      if (ws.host.alias && aliases.get(ws.host.alias) === ws.host.id) aliases.delete(ws.host.alias);
    } else if (ws.role === 'viewer' && ws.host) {
      if (ws.host.viewer === ws) {
        ws.host.viewer = null;
        send(ws.host.ws, { t: 'viewer-gone' });
      }
    }
  });
  ws.on('error', () => {});
});

function onRegister(ws, msg) {
  if (ws.role) return;
  if (typeof msg.pw !== 'string' || msg.pw.length < 6 || msg.pw.length > 64) {
    return send(ws, { t: 'error', reason: 'bad-password' });
  }
  let id = typeof msg.id === 'string' && /^\d{9}$/.test(msg.id) ? msg.id : null;
  if (!id || hosts.has(id)) id = newId();

  let alias = normalizeAlias(msg.alias);
  if (alias && aliases.has(alias)) alias = null; // keep registration working if alias is taken

  const unattendedHash = typeof msg.unattendedHash === 'string' && msg.unattendedHash.includes(':')
    ? msg.unattendedHash
    : null;

  const salt = crypto.randomBytes(16);
  const host = {
    id,
    alias,
    ws,
    salt,
    hash: sha(salt, msg.pw),
    unattendedHash,
    viewer: null,
    lock: { fails: 0, until: 0 },
  };
  hosts.set(id, host);
  if (alias) aliases.set(alias, id);
  ws.role = 'host';
  ws.host = host;
  send(ws, { t: 'registered', id, alias, ice: iceServers() });
}

function findHost(rawTarget) {
  if (typeof rawTarget !== 'string') return null;
  const trimmed = rawTarget.trim();
  const digits = trimmed.replace(/\s/g, '');
  if (/^\d{9}$/.test(digits)) return hosts.get(digits) || null;
  const alias = normalizeAlias(trimmed);
  if (alias && aliases.has(alias)) return hosts.get(aliases.get(alias)) || null;
  return null;
}

function onConnect(ws, msg, ip) {
  if (ws.role) return;
  const ipRec = ipFails.get(ip);
  if (locked(ipRec)) return send(ws, { t: 'denied', reason: 'locked' });

  const host = findHost(msg.id);
  const fail = () => { noteFail(ipFails, ip); send(ws, { t: 'denied', reason: 'bad-credentials' }); };
  if (!host || typeof msg.pw !== 'string') return fail();
  if (locked(host.lock)) return send(ws, { t: 'denied', reason: 'locked' });

  const sessionMatch = crypto.timingSafeEqual(sha(host.salt, msg.pw), host.hash);
  const unattendedMatch = !sessionMatch && host.unattendedHash
    ? verifyPassword(msg.pw, host.unattendedHash)
    : false;

  if (!sessionMatch && !unattendedMatch) {
    noteFail(ipFails, ip);
    hostFail(host);
    return send(ws, { t: 'denied', reason: 'bad-credentials' });
  }
  if (host.viewer) return send(ws, { t: 'denied', reason: 'busy' });

  ws.role = 'viewer';
  ws.host = host;
  ws.approved = false;
  host.viewer = ws;
  const ice = iceServers();
  send(ws, { t: 'waiting', ice, alias: host.alias, unattended: unattendedMatch });
  send(host.ws, { t: 'viewer-request', ip, ice, unattended: unattendedMatch });
}

function hostFail(host) {
  host.lock.fails += 1;
  if (host.lock.fails >= MAX_FAILS) {
    host.lock.until = Date.now() + LOCK_MS;
    host.lock.fails = 0;
  }
}

function onDecision(ws, accepted) {
  if (ws.role !== 'host') return;
  const v = ws.host.viewer;
  if (!v) return;
  if (accepted) {
    v.approved = true;
    send(v, { t: 'ready', alias: ws.host.alias });
    send(ws, { t: 'session-start' });
  } else {
    send(v, { t: 'denied', reason: 'rejected-by-host' });
    ws.host.viewer = null;
    v.close();
  }
}

function endSession(ws) {
  if (ws.role === 'host' && ws.host.viewer) {
    send(ws.host.viewer, { t: 'ended', reason: 'host-ended' });
    ws.host.viewer.close();
    ws.host.viewer = null;
  } else if (ws.role === 'viewer') {
    ws.close();
  }
}

// drop dead sockets & purge expired IP lockout records
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
  const now = Date.now();
  for (const [ip, rec] of ipFails.entries()) {
    if (rec.until > 0 && rec.until <= now && rec.fails === 0) ipFails.delete(ip);
  }
}, 20_000).unref();

server.listen(PORT, () => console.log(`remote-desk server listening on :${PORT}`));
