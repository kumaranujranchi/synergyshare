'use strict';
/**
 * Windows backend: ffmpeg does screen capture + H.264 encoding, Node does input via SendInput.
 *
 *   capture : DXGI Desktop Duplication (ffmpeg "ddagrab", ffmpeg >= 6.0), falls back to gdigrab
 *   encoder : NVENC / Intel QuickSync / AMD AMF if one works on this PC, else libx264 (software)
 *   output  : Constrained Baseline H.264, no B-frames, keyframe every 2 s, 1 access unit per frame
 *
 * Needs ffmpeg on PATH (winget install Gyan.FFmpeg), or FFMPEG_PATH, or host/bin/ffmpeg.exe.
 */
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const { AnnexBSplitter } = require('./annexb');

const FPS = Number(process.env.FPS || 30);
const MAX_WIDTH = Number(process.env.MAX_WIDTH || 1920);
const GOP = FPS * 2;
const RESTART_GAP_MS = 8000;

function findFfmpeg() {
  const candidates = [process.env.FFMPEG_PATH, path.join(__dirname, '..', 'bin', 'ffmpeg.exe'), 'ffmpeg'].filter(Boolean);
  for (const c of candidates) {
    const r = spawnSync(c, ['-hide_banner', '-version'], { timeout: 8000 });
    if (r.status === 0) return c;
  }
  throw new Error('ffmpeg not found. Install it with:  winget install Gyan.FFmpeg   (then reopen the terminal), or set FFMPEG_PATH.');
}

function encoderArgs(enc, bps) {
  const b = String(bps), max = String(Math.round(bps * 1.5)), buf = String(Math.round((bps / FPS) * 2)), g = String(GOP);
  switch (enc) {
    case 'h264_nvenc':
      return ['-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'll', '-profile:v', 'baseline', '-rc', 'cbr',
        '-b:v', b, '-maxrate', b, '-bufsize', buf, '-g', g, '-bf', '0', '-forced-idr', '1'];
    case 'h264_qsv':
      return ['-c:v', 'h264_qsv', '-profile:v', 'baseline', '-preset', 'veryfast', '-look_ahead', '0', '-async_depth', '1',
        '-b:v', b, '-maxrate', max, '-g', g, '-bf', '0'];
    case 'h264_amf':
      return ['-c:v', 'h264_amf', '-usage', 'ultralowlatency', '-profile:v', 'constrained_baseline', '-rc', 'cbr',
        '-b:v', b, '-g', g];
    default:
      return ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-profile:v', 'baseline',
        '-b:v', b, '-maxrate', max, '-bufsize', buf, '-g', g, '-bf', '0', '-x264-params', 'repeat-headers=1'];
  }
}

function queryWindowsDisplays(activeIdx) {
  if (process.platform !== 'win32') {
    return [{ id: 0, index: 0, name: 'Primary Display (virtual)', width: 1920, height: 1080, primary: true, active: true }];
  }
  try {
    const ps = 'Add-Type -AssemblyName System.Windows.Forms; $i=0; [System.Windows.Forms.Screen]::AllScreens | ForEach-Object { [pscustomobject]@{ id=$i; index=$i; name=($_.DeviceName + " (" + $_.Bounds.Width + "x" + $_.Bounds.Height + ")"); width=$_.Bounds.Width; height=$_.Bounds.Height; primary=$_.Primary }; $i++ } | ConvertTo-Json -Compress';
    const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 5000 });
    if (r.status === 0 && r.stdout.trim()) {
      const parsed = JSON.parse(r.stdout.trim());
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      return arr.map((d) => ({ ...d, active: d.index === activeIdx }));
    }
  } catch {}
  return [{ id: 0, index: 0, name: 'Display 1', width: 0, height: 0, primary: true, active: activeIdx === 0 }];
}

module.exports = function createBackend({ onFrame, onError, onEvent }) {
  const log = (m) => process.stderr.write(`[win] ${m}\n`);
  const FFMPEG = findFfmpeg();

  let input;
  if (process.platform === 'win32' && process.env.DRY_INPUT !== '1') {
    input = require('./win-input').createInput(log);
  } else {
    input = {
      handle(e) { log(`DRY ${e.t === 'key' ? `key ${e.code}` : e.t === 'move' ? `move ${e.x},${e.y}` : e.t}`); },
      releaseAll() {},
    };
  }

  let monitorIdx = Number(process.env.RD_MONITOR || 0) | 0;
  let encoder = process.env.RD_ENCODER || null;
  function probeEncoder() {
    if (encoder) return encoder;
    for (const enc of ['h264_nvenc', 'h264_qsv', 'h264_amf']) {
      const r = spawnSync(FFMPEG, ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'color=s=640x360:r=30',
        '-frames:v', '3', '-pix_fmt', 'yuv420p', '-c:v', enc, '-f', 'null', '-'], { timeout: 10000 });
      if (r.status === 0) { encoder = enc; break; }
    }
    encoder = encoder || 'libx264';
    log(`encoder: ${encoder}${encoder === 'libx264' ? ' (software; no working GPU encoder found)' : ' (hardware)'}`);
    return encoder;
  }

  let capture = process.env.RD_CAPTURE === 'gdigrab' ? 'gdigrab' : 'ddagrab';
  function inputArgs() {
    if (process.env.RD_FFMPEG_INPUT) return JSON.parse(process.env.RD_FFMPEG_INPUT);
    if (capture === 'gdigrab') return ['-f', 'gdigrab', '-framerate', String(FPS), '-draw_mouse', '1', '-i', 'desktop'];
    return ['-f', 'lavfi', '-i', `ddagrab=output_idx=${monitorIdx}:framerate=${FPS}:draw_mouse=1`];
  }
  function filter() {
    const scale = `scale=w='min(${MAX_WIDTH},iw)':h=-2:flags=fast_bilinear,format=yuv420p,fps=${FPS}`;
    return capture === 'ddagrab' && !process.env.RD_FFMPEG_INPUT ? `hwdownload,format=bgra,${scale}` : scale;
  }

  let bitrate = 4_000_000, running = false, proc = null, gen = 0, startedAt = 0, lastRestart = 0, fails = 0;

  function spawnFfmpeg() {
    const my = ++gen;
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', ...inputArgs(), '-vf', filter(),
      ...encoderArgs(probeEncoder(), bitrate), '-f', 'h264', '-bsf:v', 'h264_metadata=aud=insert', 'pipe:1'];
    const p = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    proc = p; startedAt = Date.now(); lastRestart = startedAt;
    const splitter = new AnnexBSplitter((au, key) => { if (my === gen) onFrame(au, key); });
    p.stdout.on('data', (c) => { if (my === gen) splitter.push(c); });
    p.stderr.on('data', (d) => log(`ffmpeg: ${String(d).trim()}`));
    p.on('error', (e) => { if (my === gen) { running = false; onError(`cannot run ffmpeg: ${e.message}`); } });
    p.on('exit', (code) => {
      if (my !== gen) return;
      proc = null;
      if (!running) return;
      const early = Date.now() - startedAt < 4000;
      if (early && capture === 'ddagrab' && !process.env.RD_FFMPEG_INPUT) {
        log('ddagrab failed (ffmpeg older than 6.0?) -> falling back to gdigrab');
        capture = 'gdigrab';
      } else if (++fails > 3) {
        running = false;
        return onError(`ffmpeg keeps exiting (code ${code})`);
      }
      setTimeout(() => { if (running && !proc) spawnFfmpeg(); }, 1000);
    });
    setTimeout(() => { if (my === gen && proc) fails = 0; }, 10000).unref();
  }

  function killFfmpeg() { gen++; const p = proc; proc = null; if (p) p.kill(); }

  return {
    name: 'Windows (ffmpeg capture + H.264, SendInput)',
    start() { if (running) return; running = true; fails = 0; spawnFfmpeg(); },
    stop() { running = false; killFfmpeg(); input.releaseAll(); },
    keyframe() {},
    setBitrate(bps) {
      const next = Math.min(Math.max(Math.round(bps), 300_000), 20_000_000);
      const big = Math.abs(next - bitrate) / bitrate > 0.35;
      if (!running) { bitrate = next; return; }
      if (big && Date.now() - lastRestart > RESTART_GAP_MS) {
        bitrate = next;
        log(`bitrate -> ${next / 1000}kbps (restarting encoder)`);
        killFfmpeg();
        spawnFfmpeg();
      }
    },
    listDisplays() {
      const list = queryWindowsDisplays(monitorIdx);
      if (onEvent) onEvent({ t: 'displays', displays: list });
      return list;
    },
    setDisplay(id) {
      const next = Math.max(0, Number(id) | 0);
      if (next !== monitorIdx) {
        monitorIdx = next;
        log(`switching to monitor ${monitorIdx}`);
        if (running) { killFfmpeg(); spawnFfmpeg(); }
      }
      const list = queryWindowsDisplays(monitorIdx);
      if (onEvent) onEvent({ t: 'displays', displays: list });
    },
    releaseAll: () => input.releaseAll(),
    input: (e) => input.handle(e),
    close() { running = false; killFfmpeg(); input.releaseAll(); },
  };
};

module.exports.findFfmpeg = findFfmpeg;
module.exports.encoderArgs = encoderArgs;
