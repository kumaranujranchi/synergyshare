'use strict';
/**
 * Host agent (macOS + Windows): registers with the signaling server, asks the local user for
 * consent (or auto-accepts matching unattended password), then streams the screen as H.264
 * over WebRTC and handles remote input, clipboard, file manager, chat, multi-monitor switching,
 * quality presets, permissions, and system actions.
 *
 * Flags:
 *   --server <ws://.../ws>      signaling server URL (default ws://localhost:8080/ws)
 *   --password <secret>         one-time session password (random if omitted)
 *   --alias <name>              optional human-friendly alias (e.g. office-mac)
 *   --set-unattended <secret>   hash & save a persistent unattended access password, then exit
 *   --unattended                auto-accept connections matching the saved unattended password
 *   --auto-accept               auto-accept all authenticated connections (testing/kiosk)
 *   --view-only                 disable remote mouse/keyboard input
 *   --no-files                  disable file manager / file transfer
 *   --no-clipboard              disable clipboard sync
 *   --file-root <dir>           root folder accessible to remote file manager (default home dir)
 */
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { spawnSync } = require('child_process');
const WebSocket = require('ws');
const ndc = require('node-datachannel');

const {
  normalizeAlias,
  hashPassword,
  normalizePermissions,
  loadConfig,
  saveConfig,
  collectSystemInfo,
} = require('./features/config');
const { createClipboard } = require('./features/clipboard');
const { createFileManager } = require('./features/files');

const argv = process.argv.slice(2);
const arg = (name, def) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : def; };
const hasFlag = (name) => argv.includes(name);

const ID_FILE = path.join(os.homedir(), '.remote-desk-host.json');
const cfg = loadConfig(ID_FILE);

// Handle one-time setup of unattended password
const newUnattended = arg('--set-unattended', null);
if (newUnattended !== null) {
  if (newUnattended.length < 6) {
    console.error('Unattended password must be at least 6 characters.');
    process.exit(1);
  }
  cfg.unattendedHash = hashPassword(newUnattended);
  saveConfig(ID_FILE, cfg);
  console.log(`Unattended password saved (scrypt hashed) to ${ID_FILE}`);
  process.exit(0);
}

const SERVER = arg('--server', process.env.RD_SERVER || 'ws://localhost:8080/ws');
const AUTO_ACCEPT = hasFlag('--auto-accept');
const ALLOW_UNATTENDED = hasFlag('--unattended');
const IPC_MODE = hasFlag('--ipc');
const ipcEmit = (obj) => { if (IPC_MODE) process.stdout.write(`RD_IPC:${JSON.stringify(obj)}\n`); };
const PASSWORD = arg('--password', null) || crypto.randomBytes(6).toString('base64url').slice(0, 8);
const ALIAS = normalizeAlias(arg('--alias', null)) || cfg.alias;
const FILE_ROOT = arg('--file-root', null) || cfg.fileRoot || os.homedir();

const permissions = normalizePermissions({
  ...cfg.permissions,
  ...(hasFlag('--view-only') ? { input: false } : {}),
  ...(hasFlag('--no-files') ? { files: false } : {}),
  ...(hasFlag('--no-clipboard') ? { clipboard: false } : {}),
});

const QUALITY_PRESETS = {
  auto: { max: Number(process.env.BITRATE || 4_000_000), min: 500_000, aimd: true },
  high: { max: 8_000_000, min: 2_000_000, aimd: false },
  balanced: { max: 3_500_000, min: 1_000_000, aimd: true },
  low: { max: 1_200_000, min: 300_000, aimd: true },
};

const BACKENDS = { darwin: 'mac', win32: 'win' };
const kind = process.env.RD_BACKEND || BACKENDS[process.platform];
if (!['mac', 'win'].includes(kind)) {
  console.error('Host supports macOS and Windows (Linux is on the roadmap).');
  process.exit(1);
}
ndc.initLogger('Warning', (level, msg) => console.error(`[webrtc:${level}] ${msg}`));

const clipboard = createClipboard({ dry: process.env.DRY_CLIPBOARD === '1' || process.env.DRY_INPUT === '1' });
const fileManager = createFileManager({ rootDir: FILE_ROOT });

let ws = null;
let session = null; // { pc, track, rtp, ctl, mv, files, t0, bitrate, quality, calm, connected }
let cachedDisplays = [];

let backend;
try {
  backend = require(`./backends/${kind}`)({
    onFrame: (au) => sendVideo(au),
    onEvent: (ev) => {
      if (ev && ev.t === 'displays' && Array.isArray(ev.displays)) {
        cachedDisplays = ev.displays;
        sendCtl({ t: 'displays', displays: cachedDisplays });
      }
    },
    onError: (msg, fatal) => {
      console.error(`[backend] ${msg}`);
      if (fatal) process.exit(1);
      if (session) { wsSend({ t: 'end' }); endSession(); }
    },
  });
} catch (e) {
  console.error(`Cannot start ${kind} backend: ${e.message}`);
  process.exit(1);
}
console.log(`Backend: ${backend.name}`);

function sendVideo(au) {
  const s = session;
  if (!s || !s.track || !s.track.isOpen()) return;
  s.rtp.timestamp = (((Date.now() - s.t0) * 90) >>> 0);
  s.track.sendMessageBinary(au);
}

function sendChannel(ch, obj) {
  if (!ch || !ch.isOpen()) return;
  try { ch.sendMessage(JSON.stringify(obj)); } catch {}
}
const sendCtl = (obj) => session && sendChannel(session.ctl, obj);
const sendFiles = (obj) => session && sendChannel(session.files, obj);

function sendHostInfo() {
  const displays = backend.listDisplays ? backend.listDisplays() : cachedDisplays;
  if (Array.isArray(displays) && displays.length) cachedDisplays = displays;
  const info = collectSystemInfo(backend.name, cachedDisplays, permissions);
  info.id = cfg.id;
  info.alias = ALIAS;
  info.fileRoot = fileManager.root;
  sendCtl({ t: 'host-info', info });
}

// ---------------- remote input & control: validate everything ----------------
const MODS = new Set(['shift', 'ctrl', 'alt', 'meta']);
const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo);
function sanitize(e) {
  if (!e || typeof e !== 'object') return null;
  switch (e.t) {
    case 'move': return { t: 'move', x: num(e.x, 0, 1), y: num(e.y, 0, 1) };
    case 'down': case 'up':
      return { t: e.t, x: num(e.x, 0, 1), y: num(e.y, 0, 1), b: [0, 1, 2].includes(e.b) ? e.b : 0, n: Math.round(num(e.n, 1, 3)) };
    case 'scroll': return { t: 'scroll', dx: num(e.dx, -2000, 2000), dy: num(e.dy, -2000, 2000) };
    case 'key':
      if (typeof e.code !== 'string' || e.code.length > 20) return null;
      return { t: 'key', down: !!e.down, code: e.code, m: Array.isArray(e.m) ? e.m.filter((x) => MODS.has(x)) : [] };
    default: return null;
  }
}

function lockLocalScreen() {
  if (process.env.DRY_INPUT === '1') {
    console.error('[host] DRY lock-screen');
    return { ok: true, message: 'Lock screen triggered (dry run)' };
  }
  try {
    if (process.platform === 'darwin') {
      spawnSync('pmset', ['displaysleepnow'], { timeout: 3000 });
      return { ok: true, message: 'Display sleep / lock triggered on macOS' };
    }
    if (process.platform === 'win32') {
      spawnSync('rundll32.exe', ['user32.dll,LockWorkStation'], { timeout: 3000 });
      return { ok: true, message: 'Windows workstation locked' };
    }
  } catch (err) {
    return { ok: false, message: `Lock failed: ${err.message}` };
  }
  return { ok: false, message: 'Unsupported platform' };
}

function onPeerMessage(raw) {
  if (!session) return;
  let e;
  try { e = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString()); } catch { return; }
  if (!e || typeof e.t !== 'string') return;

  switch (e.t) {
    case 'keyframe':
      return backend.keyframe();
    case 'stats':
      return adaptBitrate(num(e.loss, 0, 1));
    case 'sysinfo':
      if (!permissions.sysinfo) return sendCtl({ t: 'notice', level: 'warn', text: 'System info is disabled by host permissions.' });
      return sendHostInfo();
    case 'displays': {
      const list = backend.listDisplays ? backend.listDisplays() : cachedDisplays;
      return sendCtl({ t: 'displays', displays: list });
    }
    case 'set-display':
      if (backend.setDisplay) backend.setDisplay(e.id);
      return;
    case 'quality': {
      const preset = QUALITY_PRESETS[e.preset] || QUALITY_PRESETS.auto;
      session.quality = e.preset in QUALITY_PRESETS ? e.preset : 'auto';
      session.bitrate = preset.max;
      session.calm = 0;
      backend.setBitrate(session.bitrate);
      return sendCtl({ t: 'quality-ack', preset: session.quality, bitrate: session.bitrate });
    }
    case 'clip-get':
      if (!permissions.clipboard) return sendCtl({ t: 'notice', level: 'warn', text: 'Clipboard sync is disabled by host.' });
      return sendCtl({ t: 'clip-data', text: clipboard.read() });
    case 'clip-set':
      if (!permissions.clipboard) return sendCtl({ t: 'notice', level: 'warn', text: 'Clipboard sync is disabled by host.' });
      if (typeof e.text === 'string') {
        const ok = clipboard.write(e.text);
        sendCtl({ t: 'clip-ack', ok, length: e.text.length });
      }
      return;
    case 'chat':
      if (!permissions.chat) return sendCtl({ t: 'notice', level: 'warn', text: 'Chat is disabled by host.' });
      if (typeof e.text === 'string' && e.text.trim()) {
        const text = e.text.trim().slice(0, 2000);
        const ts = Date.now();
        console.log(`\n[Viewer chat] ${text}`);
        ipcEmit({ e: 'chat', from: 'viewer', text, ts });
        sendCtl({ t: 'chat', from: 'viewer', text, ts });
      }
      return;
    case 'action': {
      if (e.name === 'release-all') {
        if (backend.releaseAll) backend.releaseAll();
        return sendCtl({ t: 'notice', level: 'info', text: 'Released all held keys and mouse buttons.' });
      }
      if (e.name === 'keyframe') {
        backend.keyframe();
        return sendCtl({ t: 'notice', level: 'info', text: 'Requested fresh keyframe.' });
      }
      if (e.name === 'lock-screen') {
        if (!permissions.lockScreen) return sendCtl({ t: 'notice', level: 'warn', text: 'Lock screen is disabled by host permissions.' });
        const r = lockLocalScreen();
        return sendCtl({ t: 'notice', level: r.ok ? 'info' : 'warn', text: r.message });
      }
      if (e.name === 'ctrl-alt-del') {
        return sendCtl({
          t: 'notice',
          level: 'warn',
          text: process.platform === 'win32'
            ? 'Windows blocks Ctrl+Alt+Del in user-mode sessions (requires a SYSTEM service).'
            : 'Ctrl+Alt+Del is Windows-only. Use Lock Screen instead on macOS.',
        });
      }
      return;
    }
    default: {
      if (!permissions.input) return; // view-only mode enforced strictly on host
      const clean = sanitize(e);
      if (clean) backend.input(clean);
    }
  }
}

function onFileMessage(raw) {
  if (!session) return;
  let m;
  try { m = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString()); } catch { return; }
  if (!m || typeof m.t !== 'string') return;
  if (!permissions.files) {
    return sendFiles({ t: 'file-error', reqId: m.reqId, error: 'File transfer is disabled by host permissions.' });
  }
  try {
    switch (m.t) {
      case 'file-list': {
        const res = fileManager.list(m.path || '');
        return sendFiles({ t: 'file-list-res', reqId: m.reqId, ...res });
      }
      case 'file-mkdir': {
        fileManager.mkdir(m.path || '', m.name);
        return sendFiles({ t: 'file-op-ok', reqId: m.reqId, op: 'mkdir' });
      }
      case 'file-delete': {
        fileManager.remove(m.path || '');
        return sendFiles({ t: 'file-op-ok', reqId: m.reqId, op: 'delete' });
      }
      case 'file-dl': {
        return fileManager.readForDownload(m.path || '', sendFiles, m.id || String(Date.now()));
      }
      case 'file-ul-start': {
        const res = fileManager.startUpload(m.id, m.dir || '', m.name, m.size);
        return sendFiles({ t: 'file-ul-ack', ...res });
      }
      case 'file-ul-chunk': {
        const res = fileManager.writeUploadChunk(m.id, m.data);
        return sendFiles({ t: 'file-ul-progress', ...res });
      }
      case 'file-ul-done': {
        const res = fileManager.finishUpload(m.id);
        return sendFiles({ t: 'file-ul-done-ack', ...res });
      }
      case 'file-ul-cancel': {
        fileManager.cancelUpload(m.id);
        return sendFiles({ t: 'file-ul-cancelled', id: m.id });
      }
      default:
        return;
    }
  } catch (err) {
    sendFiles({ t: 'file-error', reqId: m.reqId, id: m.id, error: err.message });
  }
}

// Simple AIMD congestion control driven by the viewer's reported packet loss.
function adaptBitrate(loss) {
  const s = session;
  if (!s) return;
  const preset = QUALITY_PRESETS[s.quality] || QUALITY_PRESETS.auto;
  if (!preset.aimd) return;
  if (loss > 0.05) {
    s.bitrate = Math.max(preset.min, Math.round(s.bitrate * 0.7));
    s.calm = 0;
  } else if (loss < 0.005 && ++s.calm >= 3) {
    s.bitrate = Math.min(preset.max, Math.round(s.bitrate * 1.1));
    s.calm = 0;
  } else {
    return;
  }
  backend.setBitrate(s.bitrate);
}

// ---------------- WebRTC session ----------------
function toRtcIce(list) {
  const out = [];
  for (const srv of list || []) {
    for (const u of [].concat(srv.urls || [])) {
      const m = /^(stun|turns?):([^:?]+)(?::(\d+))?/.exec(u);
      if (!m) continue;
      const port = Number(m[3] || (m[1] === 'turns' ? 5349 : 3478));
      if (m[1] === 'stun') out.push(`stun:${m[2]}:${port}`);
      else out.push({
        hostname: m[2],
        port,
        username: srv.username,
        password: srv.credential,
        relayType: m[1] === 'turns' ? 'TurnTls' : /transport=tcp/.test(u) ? 'TurnTcp' : 'TurnUdp',
      });
    }
  }
  return out;
}

function startSession(ice) {
  endSession();
  const pc = new ndc.PeerConnection('host', { iceServers: toRtcIce(ice) });
  pc.onLocalDescription((sdp, type) => wsSend({ t: 'signal', d: { type, sdp } }));
  pc.onLocalCandidate((candidate, mid) => wsSend({ t: 'signal', d: { candidate, mid } }));

  const video = new ndc.Video('video', 'SendOnly');
  video.addH264Codec(96);
  const ssrc = crypto.randomBytes(4).readUInt32BE(0);
  const rtp = new ndc.RtpPacketizationConfig(ssrc, 'remote-desk', 96, 90000);
  const packetizer = new ndc.H264RtpPacketizer('StartSequence', rtp, 1200);
  packetizer.addToChain(new ndc.RtcpSrReporter(rtp));
  packetizer.addToChain(new ndc.RtcpNackResponder());
  const track = pc.addTrack(video);
  track.setMediaHandler(packetizer);

  const ctl = pc.createDataChannel('ctl');
  const mv = pc.createDataChannel('move', { unordered: true, maxRetransmits: 0 });
  const files = pc.createDataChannel('files');

  ctl.onOpen(() => {
    sendHostInfo();
    sendCtl({ t: 'permissions', permissions });
  });
  ctl.onMessage(onPeerMessage);
  mv.onMessage(onPeerMessage);
  files.onMessage(onFileMessage);

  const s = {
    pc, track, rtp, ctl, mv, files,
    t0: Date.now(),
    bitrate: QUALITY_PRESETS.auto.max,
    quality: 'auto',
    calm: 0,
  };
  session = s;

  pc.onStateChange((state) => {
    if (session !== s) return;
    if (state === 'connected') {
      const p = pc.getSelectedCandidatePair();
      console.log(`WebRTC connected (${p ? `${p.local.type} <-> ${p.remote.type}` : 'unknown path'}). Screen is being shared.`);
      ipcEmit({ e: 'session-connected', path: p ? `${p.local.type} <-> ${p.remote.type}` : 'unknown' });
      console.log('Host commands: /chat <msg> | /perm <input|clipboard|files|chat|lockScreen> <on|off> | /end');
      backend.setBitrate(s.bitrate);
      backend.start();
    } else if (['failed', 'closed', 'disconnected'].includes(state)) {
      console.log(`WebRTC ${state}. Ending session.`);
      ipcEmit({ e: 'session-ended', reason: state });
      wsSend({ t: 'end' });
      endSession();
    }
  });
}

function endSession() {
  const s = session;
  if (!s) return;
  session = null;
  fileManager.cleanup();
  if (backend.releaseAll) backend.releaseAll();
  backend.stop();
  try { s.track.close(); } catch {}
  try { s.pc.close(); } catch {}
}

function onSignal(d) {
  const s = session;
  if (!s || !d) return;
  try {
    if (typeof d.sdp === 'string') s.pc.setRemoteDescription(d.sdp, d.type);
    else if (typeof d.candidate === 'string') s.pc.addRemoteCandidate(d.candidate, d.mid || '0');
  } catch (e) { console.error('signal error:', e.message); }
}

// ---------------- consent + interactive console + signaling socket ----------------
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
let pendingPrompt = null;

rl.on('line', (line) => {
  if (IPC_MODE && line.trim().startsWith('{')) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.cmd === 'accept' || msg.cmd === 'reject') {
      if (pendingPrompt) {
        const fn = pendingPrompt;
        pendingPrompt = null;
        fn(msg.cmd === 'accept' ? 'y' : 'n');
      } else {
        wsSend({ t: msg.cmd });
      }
      return;
    }
    if (msg.cmd === 'end' && session) {
      wsSend({ t: 'end' });
      endSession();
      ipcEmit({ e: 'session-ended', reason: 'host-ended' });
      return;
    }
    if (msg.cmd === 'chat' && session && typeof msg.text === 'string' && msg.text.trim()) {
      const text = msg.text.trim().slice(0, 2000);
      const ts = Date.now();
      sendCtl({ t: 'chat', from: 'host', text, ts });
      ipcEmit({ e: 'chat', from: 'host', text, ts });
      return;
    }
    if (msg.cmd === 'perm' && msg.key in permissions && typeof msg.on === 'boolean') {
      permissions[msg.key] = msg.on;
      sendCtl({ t: 'permissions', permissions });
      ipcEmit({ e: 'permissions', permissions });
      return;
    }
    return;
  }
  if (pendingPrompt) {
    const fn = pendingPrompt;
    pendingPrompt = null;
    return fn(line);
  }
  const t = line.trim();
  if (!t || !session) return;
  if (t === '/end') {
    wsSend({ t: 'end' });
    endSession();
    console.log('Session ended by host.');
  } else if (t.startsWith('/chat ')) {
    const text = t.slice(6).trim();
    if (text) {
      sendCtl({ t: 'chat', from: 'host', text, ts: Date.now() });
      console.log(`[You -> Viewer] ${text}`);
    }
  } else if (t.startsWith('/perm ')) {
    const [, key, val] = t.split(/\s+/);
    if (key in permissions && (val === 'on' || val === 'off')) {
      permissions[key] = val === 'on';
      sendCtl({ t: 'permissions', permissions });
      console.log(`Permission ${key} -> ${val.toUpperCase()}`);
    } else {
      console.log('Usage: /perm <input|clipboard|files|chat|sysinfo|lockScreen> <on|off>');
    }
  }
});

const ask = (q) => new Promise((res) => {
  process.stdout.write(q);
  pendingPrompt = res;
});
const wsSend = (o) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o)); };

let retry = 1000;
let pendingIce = [];
function connect() {
  ws = new WebSocket(SERVER);
  ws.on('open', () => {
    retry = 1000;
    wsSend({
      t: 'register',
      id: cfg.id,
      alias: ALIAS,
      pw: PASSWORD,
      unattendedHash: ALLOW_UNATTENDED ? cfg.unattendedHash : null,
    });
  });
  ws.on('message', async (data, isBinary) => {
    if (isBinary) return;
    let m; try { m = JSON.parse(data.toString()); } catch { return; }

    if (m.t === 'registered') {
      cfg.id = m.id;
      cfg.alias = m.alias || ALIAS;
      cfg.permissions = permissions;
      cfg.fileRoot = FILE_ROOT;
      saveConfig(ID_FILE, cfg);
      console.log('\n========================================');
      console.log(` Your ID       : ${m.id.replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3')}`);
      if (m.alias) console.log(` Alias         : ${m.alias}@ad`);
      console.log(` Password      : ${PASSWORD}`);
      console.log(` Unattended    : ${ALLOW_UNATTENDED && cfg.unattendedHash ? 'ENABLED' : 'off'}`);
      console.log(` Permissions   : ${Object.entries(permissions).filter(([, v]) => v).map(([k]) => k).join(', ') || 'view-only'}`);
      console.log(` File Root     : ${fileManager.root}`);
      console.log(` Server        : ${SERVER}`);
      console.log('========================================\nWaiting for connections...');
      ipcEmit({
        e: 'registered',
        id: m.id,
        alias: m.alias || null,
        password: PASSWORD,
        unattended: Boolean(ALLOW_UNATTENDED && cfg.unattendedHash),
        permissions,
        fileRoot: fileManager.root,
        server: SERVER,
      });
    } else if (m.t === 'viewer-request') {
      pendingIce = m.ice || [];
      if (AUTO_ACCEPT || (ALLOW_UNATTENDED && m.unattended)) {
        console.log(`\nAuto-accepted connection from ${m.ip} (${m.unattended ? 'unattended password' : 'auto-accept'}).`);
        ipcEmit({ e: 'viewer-request', ip: m.ip, unattended: Boolean(m.unattended), autoAccepted: true });
        wsSend({ t: 'accept' });
      } else if (IPC_MODE) {
        ipcEmit({ e: 'viewer-request', ip: m.ip, unattended: false, autoAccepted: false });
        const ans = await ask('');
        wsSend({ t: /^y/i.test(ans) ? 'accept' : 'reject' });
      } else {
        const ans = await ask(`\nIncoming connection from ${m.ip}. Allow remote control? (y/N) `);
        wsSend({ t: /^y/i.test(ans) ? 'accept' : 'reject' });
      }
    } else if (m.t === 'session-start') {
      console.log('Session approved. Negotiating WebRTC...');
      ipcEmit({ e: 'session-start' });
      startSession(pendingIce);
    } else if (m.t === 'signal') {
      onSignal(m.d);
    } else if (m.t === 'viewer-gone') {
      console.log('Viewer disconnected.');
      ipcEmit({ e: 'session-ended', reason: 'viewer-gone' });
      endSession();
    } else if (m.t === 'error') {
      console.error('Server error:', m.reason);
      ipcEmit({ e: 'error', reason: m.reason });
      process.exit(1);
    }
  });
  ws.on('close', () => {
    endSession();
    console.log(`Disconnected. Retrying in ${retry / 1000}s...`);
    ipcEmit({ e: 'disconnected', retryMs: retry });
    setTimeout(connect, retry);
    retry = Math.min(retry * 2, 15000);
  });
  ws.on('error', () => {});
}
connect();

process.on('SIGINT', () => {
  endSession();
  backend.close();
  ndc.cleanup();
  process.exit(0);
});
