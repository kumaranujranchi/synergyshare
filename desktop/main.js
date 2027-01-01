'use strict';
/**
 * Electron main process for Remote Desk desktop app.
 *
 * Wraps the existing viewer UI (viewer/index.html) and drives the existing
 * host agent (host/host.js --ipc) in a single double-click desktop app with
 * system tray, native incoming-connection consent dialogs, and settings storage.
 */
const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, clipboard, nativeImage } = require('electron');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const APP_ROOT = path.join(__dirname, '..');
const HOST_SCRIPT = path.join(APP_ROOT, 'host', 'host.js');
const VIEWER_INDEX = path.join(APP_ROOT, 'viewer', 'index.html');
const HOST_CWD = APP_ROOT.includes('app.asar' + path.sep) ? process.resourcesPath : APP_ROOT;

// Minimal 16x16 red rounded square tray icon (no external asset files required)
const TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAWElEQVR4nGNgGAWjYBQMJMBISsr/n5GR8T8DEwMDwyA2gImRkeE/AwMDw38mJqb/DAwMDP8ZGBj+MzEx/WdAQwMDg+EAMoYBQwMjIyMDw0CGh6F5eRQAAK2sF/1x2W9AAAAAAElFTkSuQmCC';

let win = null;
let tray = null;
let hostProc = null;
let hostBuf = '';

const defaultSettings = () => ({
  serverUrl: process.env.RD_SERVER || 'ws://localhost:8080/ws',
  alias: '',
  unattendedEnabled: false,
  autoStartHost: true,
  viewOnly: false,
  allowFiles: true,
  allowClipboard: true,
});

let settingsPath = '';
let settings = defaultSettings();

const hostState = {
  running: false,
  status: 'stopped', // stopped | connecting | online | busy | disconnected | error
  id: null,
  alias: null,
  password: null,
  unattended: false,
  permissions: { input: true, clipboard: true, files: true, chat: true, sysinfo: true, lockScreen: true },
  fileRoot: null,
  sessionPath: null,
  lastError: null,
};

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    settings = { ...defaultSettings(), ...raw };
  } catch {
    settings = defaultSettings();
  }
}

function saveSettings(next) {
  settings = { ...settings, ...next };
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), { mode: 0o600 });
}

function formatId(id) {
  return typeof id === 'string' ? id.replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3') : '—';
}

function pushState() {
  if (win && !win.isDestroyed()) {
    win.webContents.send('desktop:state', { settings, host: hostState });
  }
  updateTrayMenu();
}

function httpBaseFromWs(wsUrl) {
  try {
    const u = new URL(wsUrl);
    const proto = u.protocol === 'wss:' ? 'https:' : 'http:';
    return `${proto}//${u.host}`;
  } catch {
    return 'http://localhost:8080';
  }
}

function startHost() {
  if (hostProc) return;
  const args = [HOST_SCRIPT, '--ipc', '--server', settings.serverUrl];
  if (settings.alias && settings.alias.trim()) args.push('--alias', settings.alias.trim());
  if (settings.unattendedEnabled) args.push('--unattended');
  if (settings.viewOnly) args.push('--view-only');
  if (!settings.allowFiles) args.push('--no-files');
  if (!settings.allowClipboard) args.push('--no-clipboard');

  hostState.running = true;
  hostState.status = 'connecting';
  hostState.lastError = null;
  pushState();

  hostProc = spawn(process.execPath, args, {
    cwd: HOST_CWD,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });

  hostBuf = '';
  hostProc.stdout.on('data', (chunk) => {
    hostBuf += chunk.toString('utf8');
    let nl;
    while ((nl = hostBuf.indexOf('\n')) >= 0) {
      const line = hostBuf.slice(0, nl).trim();
      hostBuf = hostBuf.slice(nl + 1);
      if (line.startsWith('RD_IPC:')) {
        try {
          handleHostEvent(JSON.parse(line.slice(7)));
        } catch {}
      }
    }
  });
  hostProc.stderr.on('data', (d) => {
    process.stderr.write(`[host] ${d}`);
  });
  hostProc.on('exit', (code) => {
    hostProc = null;
    hostState.running = false;
    hostState.status = code && code !== 0 ? 'error' : 'stopped';
    hostState.sessionPath = null;
    if (code && code !== 0 && !hostState.lastError) {
      hostState.lastError = `Host exited with code ${code}`;
    }
    pushState();
  });
}

function stopHost() {
  if (!hostProc) return;
  const p = hostProc;
  hostProc = null;
  try { p.kill('SIGINT'); } catch {}
  hostState.running = false;
  hostState.status = 'stopped';
  hostState.sessionPath = null;
  pushState();
}

function sendHostCmd(obj) {
  if (hostProc && hostProc.stdin.writable) {
    hostProc.stdin.write(JSON.stringify(obj) + '\n');
  }
}

async function handleHostEvent(ev) {
  switch (ev.e) {
    case 'registered':
      hostState.status = 'online';
      hostState.id = ev.id;
      hostState.alias = ev.alias;
      hostState.password = ev.password;
      hostState.unattended = ev.unattended;
      hostState.permissions = ev.permissions || hostState.permissions;
      hostState.fileRoot = ev.fileRoot;
      hostState.lastError = null;
      pushState();
      break;
    case 'viewer-request':
      if (ev.autoAccepted) {
        hostState.status = 'busy';
        pushState();
        return;
      }
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
      {
        const res = await dialog.showMessageBox(win || undefined, {
          type: 'question',
          buttons: ['Allow Remote Control', 'Decline'],
          defaultId: 1,
          cancelId: 1,
          title: 'Incoming Remote Desk Connection',
          message: `Allow connection from ${ev.ip}?`,
          detail: 'Accepting will share your screen and grant the enabled permissions for this session.',
        });
        sendHostCmd({ cmd: res.response === 0 ? 'accept' : 'reject' });
      }
      break;
    case 'session-start':
      hostState.status = 'busy';
      pushState();
      break;
    case 'session-connected':
      hostState.status = 'busy';
      hostState.sessionPath = ev.path || null;
      pushState();
      break;
    case 'session-ended':
      hostState.status = hostState.running ? 'online' : 'stopped';
      hostState.sessionPath = null;
      pushState();
      break;
    case 'permissions':
      hostState.permissions = ev.permissions || hostState.permissions;
      pushState();
      break;
    case 'disconnected':
      hostState.status = 'disconnected';
      hostState.sessionPath = null;
      pushState();
      break;
    case 'error':
      hostState.status = 'error';
      hostState.lastError = ev.reason || 'Host error';
      pushState();
      break;
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 880,
    minHeight: 600,
    backgroundColor: '#0f1318',
    title: 'Remote Desk',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(VIEWER_INDEX);
  win.webContents.on('did-finish-load', () => pushState());
  win.on('closed', () => { win = null; });
}

function updateTrayMenu() {
  if (!tray) return;
  const idLabel = hostState.id ? `Your ID: ${formatId(hostState.id)}` : 'Your ID: Offline';
  tray.setToolTip(`Remote Desk — ${hostState.status}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: idLabel, enabled: false },
    { label: `Status: ${hostState.status}`, enabled: false },
    { type: 'separator' },
    {
      label: 'Open Remote Desk',
      click: () => {
        if (!win) createWindow();
        else { win.show(); win.focus(); }
      },
    },
    {
      label: 'Copy Desk ID',
      enabled: Boolean(hostState.id),
      click: () => hostState.id && clipboard.writeText(hostState.id),
    },
    {
      label: hostState.running ? 'Stop Host Agent' : 'Start Host Agent',
      click: () => (hostState.running ? stopHost() : startHost()),
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]));
}

function createTray() {
  try {
    const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
    tray = new Tray(icon);
    updateTrayMenu();
  } catch {}
}

// ---- IPC handlers ----
ipcMain.handle('desktop:getState', () => ({
  settings,
  host: hostState,
  wsUrl: settings.serverUrl,
  httpBase: httpBaseFromWs(settings.serverUrl),
}));
ipcMain.handle('desktop:saveSettings', (_, next) => {
  saveSettings(next || {});
  if (hostProc) { stopHost(); setTimeout(startHost, 300); }
  else pushState();
  return { ok: true, settings };
});
ipcMain.handle('desktop:setUnattended', (_, secret) => {
  if (typeof secret !== 'string' || secret.length < 6) {
    return { ok: false, error: 'Password must be at least 6 characters.' };
  }
  const r = spawnSync(process.execPath, [HOST_SCRIPT, '--set-unattended', secret], {
    cwd: HOST_CWD,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
  });
  if (r.status !== 0) return { ok: false, error: (r.stderr || 'Failed to save password').trim() };
  saveSettings({ unattendedEnabled: true });
  if (hostProc) { stopHost(); setTimeout(startHost, 300); }
  return { ok: true };
});
ipcMain.handle('desktop:startHost', () => { startHost(); return { ok: true }; });
ipcMain.handle('desktop:stopHost', () => { stopHost(); return { ok: true }; });
ipcMain.handle('desktop:endSession', () => { sendHostCmd({ cmd: 'end' }); return { ok: true }; });
ipcMain.handle('desktop:togglePerm', (_, key, on) => {
  sendHostCmd({ cmd: 'perm', key, on: Boolean(on) });
  return { ok: true };
});
ipcMain.handle('desktop:copyText', (_, text) => {
  clipboard.writeText(String(text || ''));
  return { ok: true };
});

app.whenReady().then(() => {
  settingsPath = path.join(app.getPath('userData'), 'settings.json');
  loadSettings();
  createWindow();
  createTray();
  if (settings.autoStartHost) startHost();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (!win) createWindow();
});

app.on('before-quit', () => stopHost());
