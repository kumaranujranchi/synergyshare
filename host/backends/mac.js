'use strict';
/** macOS backend: Swift helper (ScreenCaptureKit -> VideoToolbox H.264, CGEvent input). */
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

module.exports = function createBackend({ onFrame, onError, onEvent }) {
  const src = path.join(__dirname, '..', 'helper.swift');
  let bin = path.join(__dirname, '..', 'helper');
  if (bin.includes('app.asar' + path.sep)) {
    const unpacked = bin.replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);
    if (fs.existsSync(unpacked)) bin = unpacked;
  }
  if (!fs.existsSync(bin)) {
    console.log('Building native helper...');
    const r = spawnSync('swiftc', ['-swift-version', '5', '-O', src, '-o', bin], { stdio: 'inherit' });
    if (r.status !== 0) throw new Error('could not compile host/helper.swift (install Xcode command line tools)');
  }
  const helper = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
  helper.stderr.on('data', (d) => process.stderr.write(`[helper] ${d}`));
  helper.on('exit', (c) => onError(`helper exited (${c})`, true));
  const cmd = (o) => {
    try { helper.stdin.write(JSON.stringify(o) + '\n'); } catch {}
  };

  let displays = [];

  // frames from helper: [u32 len][u8 kind][payload]
  // kind 0 = P-frame, kind 1 = keyframe, kind 2 = JSON control event
  let buf = Buffer.alloc(0);
  helper.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 5) {
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) break;
      const kind = buf[4];
      const payload = buf.subarray(5, 4 + len);
      buf = buf.subarray(4 + len);
      if (kind === 2) {
        try {
          const ev = JSON.parse(payload.toString('utf8'));
          if (ev.t === 'displays' && Array.isArray(ev.displays)) displays = ev.displays;
          if (onEvent) onEvent(ev);
        } catch {}
      } else {
        onFrame(payload, kind === 1);
      }
    }
  });

  // query initial display list
  cmd({ t: 'displays' });

  return {
    name: 'macOS (ScreenCaptureKit + VideoToolbox hardware H.264)',
    start: () => cmd({ t: 'capture', on: true }),
    stop: () => cmd({ t: 'capture', on: false }),
    keyframe: () => cmd({ t: 'keyframe' }),
    setBitrate: (bps) => cmd({ t: 'bitrate', bps }),
    listDisplays: () => { cmd({ t: 'displays' }); return displays; },
    setDisplay: (id) => cmd({ t: 'display', id: Number(id) }),
    releaseAll: () => cmd({ t: 'release' }),
    input: (e) => cmd(e),
    close: () => helper.kill(),
  };
};
