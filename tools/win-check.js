'use strict';
/**
 * Windows self-check. Run on the Windows PC:   npm run win:check
 * Validates the exact code path the host uses: ffmpeg, screen capture, every H.264 encoder,
 * and Win32 SendInput. Writes win-check-report.txt: send it back if anything fails.
 *
 * Tip: keep moving the mouse / playing a video while it runs.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DRY_INPUT = '1';              // capture tests must never inject input
const SECONDS = Number(process.env.CHECK_SECONDS || 4);
const rows = [];
const say = (status, name, detail = '') => {
  rows.push({ status, name, detail });
  console.log(`${status.padEnd(5)} ${name}${detail ? '  -  ' + detail : ''}`);
};
const win = require('../host/backends/win');

async function main() {
  console.log('\n=== Remote Desk: Windows self-check ===');
  console.log('(keep moving the mouse during the capture tests)\n');

  say(process.platform === 'win32' ? 'PASS' : 'WARN', 'Platform', `${os.platform()} ${os.release()} ${os.arch()}`);
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  say(nodeMajor >= 18 ? 'PASS' : 'FAIL', 'Node.js', process.versions.node + (nodeMajor >= 18 ? '' : ' (need >= 18)'));

  if (process.platform === 'win32') {
    const g = spawnSync('powershell', ['-NoProfile', '-Command',
      '(Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name }) -join "; "'], { encoding: 'utf8', timeout: 15000 });
    say('INFO', 'Graphics adapters', (g.stdout || 'unknown').trim());
  }

  // ---- ffmpeg ----
  let ff;
  try { ff = win.findFfmpeg(); } catch (e) { say('FAIL', 'ffmpeg', e.message); return finish(); }
  const ver = (spawnSync(ff, ['-hide_banner', '-version'], { encoding: 'utf8' }).stdout || '').split('\n')[0];
  const major = Number((/version (?:n)?(\d+)\./.exec(ver) || [])[1]);
  say('PASS', 'ffmpeg found', ver);
  if (!Number.isFinite(major)) say('WARN', 'ffmpeg version', 'dev/git build: cannot tell if >= 6.0; the ddagrab test below decides');
  else say(major >= 6 ? 'PASS' : 'WARN', 'ffmpeg >= 6.0', major >= 6 ? '' : 'older: will fall back to gdigrab (works, uses more CPU)');
  const filters = spawnSync(ff, ['-hide_banner', '-filters'], { encoding: 'utf8', timeout: 15000 }).stdout || '';
  say(/ddagrab/.test(filters) ? 'PASS' : 'WARN', 'ddagrab (DXGI capture) available', /ddagrab/.test(filters) ? '' : 'gdigrab fallback will be used');

  // ---- capture + each encoder through the real backend ----
  const results = [];
  for (const enc of ['libx264', 'h264_nvenc', 'h264_qsv', 'h264_amf']) {
    const r = await runEncoder(enc);
    results.push(r);
    const fps = r.frames / Math.max(0.5, SECONDS - (r.first || 0) / 1000);
    const kbps = Math.round((r.bytes * 8) / SECONDS / 1000);
    const detail = `${r.frames} frames, ${r.keys} keyframes, ~${fps.toFixed(0)} fps, ~${kbps} kbps, first frame after ${r.first ?? '-'} ms`;
    if (r.frames >= 10 && r.keys >= 1) say(fps >= 20 ? 'PASS' : 'WARN', `capture + ${enc}`, detail + (fps >= 20 ? '' : ' (low fps)'));
    else say(enc === 'libx264' ? 'FAIL' : 'SKIP', `capture + ${enc}`,
      (r.frames ? detail : 'no frames') + (enc === 'libx264' ? '' : ' (no such GPU/encoder: normal)') + (r.logs.length ? ' | ' + r.logs.slice(-2).join(' / ').slice(0, 300) : ''));
  }
  const best = ['h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264'].find((e) => results.find((r) => r.enc === e && r.frames >= 10 && r.keys >= 1));
  say(best ? 'INFO' : 'FAIL', 'Encoder the host will pick', best || 'none works');

  // ---- Win32 input ----
  if (process.platform === 'win32') {
    try {
      const koffi = require('koffi');
      const { defineTypes } = require('../host/backends/win-input');
      const { INPUT } = defineTypes(koffi);
      const size = koffi.sizeof(INPUT);
      say(size === 40 ? 'PASS' : 'FAIL', 'INPUT struct size', `${size} bytes (expected 40)`);
      const SendInput = koffi.load('user32.dll').func('uint32 __stdcall SendInput(uint32 cInputs, INPUT *pInputs, int cbSize)');
      const n = SendInput(1, { type: 0, u: { mi: { dx: 0, dy: 0, mouseData: 0, dwFlags: 0x0001, time: 0, dwExtraInfo: 0 } } }, size);
      say(n === 1 ? 'PASS' : 'FAIL', 'SendInput (zero-distance mouse move)', `returned ${n}`);
    } catch (e) { say('FAIL', 'koffi / SendInput', e.message); }
  } else say('SKIP', 'SendInput', 'only on Windows');

  finish();
}

function runEncoder(enc) {
  return new Promise((resolve) => {
    process.env.RD_ENCODER = enc;
    const logs = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (s) => { logs.push(String(s).trim()); return true; };
    let frames = 0, keys = 0, bytes = 0, first = null, err = null;
    const t0 = Date.now();
    let be;
    try {
      be = win({ onFrame: (au, key) => { frames++; bytes += au.length; if (key) keys++; if (first === null) first = Date.now() - t0; }, onError: (m) => { err = m; } });
    } catch (e) { process.stderr.write = origWrite; return resolve({ enc, frames: 0, keys: 0, bytes: 0, first: null, err: e.message, logs: [e.message] }); }
    be.start();
    setTimeout(() => {
      be.stop(); be.close();
      process.stderr.write = origWrite;
      resolve({ enc, frames, keys, bytes, first, err, logs: err ? [...logs, err] : logs });
    }, SECONDS * 1000);
  });
}

function finish() {
  const bad = rows.filter((r) => r.status === 'FAIL').length;
  console.log(`\n${bad ? `RESULT: ${bad} check(s) FAILED` : 'RESULT: all required checks passed'}`);
  const out = path.join(__dirname, '..', 'win-check-report.txt');
  fs.writeFileSync(out, rows.map((r) => `${r.status.padEnd(5)} ${r.name}${r.detail ? '  -  ' + r.detail : ''}`).join('\n') + '\n');
  console.log(`Report saved: ${out}`);
  process.exit(bad ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(2); });
