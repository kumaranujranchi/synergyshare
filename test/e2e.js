'use strict';
// End-to-end: server + host agent (DRY_INPUT + alias + file root) + scripted WebRTC viewer.
// Checks: auth (wrong pw, alias), consent, WebRTC H.264 RTP, input clamping,
//         host-info, displays, quality preset, clipboard, chat, and file manager round-trip.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const WebSocket = require('ws');
const ndc = require('node-datachannel');

const root = path.join(__dirname, '..');
const WIN = process.env.E2E_BACKEND === 'win';
const PORT = WIN ? 18081 : 18080;
const PW = crypto.randomBytes(9).toString('base64url');
const ALIAS = WIN ? 'win-e2e' : 'mac-e2e';
console.log(`== e2e with ${WIN ? 'WINDOWS backend (fake ffmpeg)' : 'macOS backend (real capture)'} ==`);

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-test-'));
const FILE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-files-'));
const procs = [];
const run = (file, args, env = {}) => {
  const p = spawn('node', [file, ...args], { cwd: root, env: { ...process.env, ...env } });
  procs.push(p);
  p.stdout.on('data', (d) => process.env.V && process.stdout.write(`[${path.basename(file)}] ${d}`));
  p.stderr.on('data', (d) => process.env.V && process.stdout.write(`[${path.basename(file)}!] ${d}`));
  return p;
};
const done = (code, msg) => {
  console.log(msg);
  procs.forEach((p) => p.kill());
  try { ndc.cleanup(); } catch {}
  try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(FILE_ROOT, { recursive: true, force: true }); } catch {}
  process.exit(code);
};
setTimeout(() => done(1, 'FAIL: timeout'), 30000);

run('server/server.js', [], { PORT, STUN_URLS: '' });
setTimeout(() => {
  const host = run(
    'host/host.js',
    ['--server', `ws://localhost:${PORT}/ws`, '--password', PW, '--alias', ALIAS, '--file-root', FILE_ROOT, '--auto-accept'],
    {
      DRY_INPUT: '1',
      DRY_CLIPBOARD: '1',
      HOME: TEST_HOME,
      ...(WIN ? {
        RD_BACKEND: 'win',
        FFMPEG_PATH: path.join(__dirname, 'fake-ffmpeg.js'),
        RD_FFMPEG_INPUT: JSON.stringify(['-f', 'lavfi', '-i', 'unused']),
      } : {}),
    }
  );
  let hostId = null, helperLog = '';
  host.stderr.on('data', (d) => { helperLog += d; });
  host.stdout.on('data', (d) => {
    const m = /ID\s+:\s+(\d{3} \d{3} \d{3})/.exec(d.toString());
    if (m && !hostId) {
      hostId = m[1].replace(/\s/g, '');
      badThenGood(hostId, () => helperLog);
    }
  });
}, 500);

function badThenGood(id, getLog) {
  const bad = new WebSocket(`ws://localhost:${PORT}/ws`);
  bad.on('open', () => bad.send(JSON.stringify({ t: 'connect', id, pw: 'wrong-pass' })));
  bad.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.t === 'denied' && m.reason === 'bad-credentials') {
      console.log('PASS: wrong password rejected');
      good(`${ALIAS}@ad`, getLog); // test connecting via alias!
    } else {
      done(1, 'FAIL: wrong password gave ' + d);
    }
  });
}

function good(target, getLog) {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
  const pc = new ndc.PeerConnection('viewer', { iceServers: [] });
  let rtp = 0, keyframeSeen = false, sentInput = false, finished = false;
  const types = new Set();
  const flags = {
    hostInfo: false,
    displays: false,
    qualityAck: false,
    clipRoundTrip: false,
    chatEcho: false,
    fileRoundTrip: false,
  };
  const dlChunks = [];

  pc.onLocalDescription((sdp, type) => ws.send(JSON.stringify({ t: 'signal', d: { type, sdp } })));
  pc.onLocalCandidate((candidate, mid) => ws.send(JSON.stringify({ t: 'signal', d: { candidate, mid } })));
  pc.onStateChange((s) => { if (s === 'connected') console.log('PASS: WebRTC connected via alias'); });

  pc.onTrack((track) => {
    track.onMessage((pkt) => {
      if (pkt.length < 13 || (pkt[0] >> 6) !== 2) return;
      if ((pkt[1] & 0x7f) !== 96) return;
      rtp++;
      const nal = pkt[12] & 0x1f;
      types.add(nal);
      if ([5, 7, 8, 24, 28].includes(nal)) keyframeSeen = true;
      if (rtp === 1) console.log(`PASS: first H.264 RTP packet (${pkt.length} bytes, NAL type ${nal})`);
      maybeFinish();
    });
  });

  pc.onDataChannel((dc) => {
    const label = dc.getLabel();
    if (label === 'ctl') {
      dc.onMessage((raw) => {
        let m; try { m = JSON.parse(raw.toString()); } catch { return; }
        if (m.t === 'host-info' && m.info && m.info.hostname) flags.hostInfo = true;
        if (m.t === 'displays' && Array.isArray(m.displays)) flags.displays = true;
        if (m.t === 'quality-ack' && m.preset === 'balanced') flags.qualityAck = true;
        if (m.t === 'clip-ack' && m.ok) dc.sendMessage(JSON.stringify({ t: 'clip-get' }));
        if (m.t === 'clip-data' && m.text === 'clipboard-e2e-ok') flags.clipRoundTrip = true;
        if (m.t === 'chat' && m.text === 'hello-from-e2e') flags.chatEcho = true;
        maybeFinish();
      });
      dc.onOpen(() => {
        dc.sendMessage(JSON.stringify({ t: 'move', x: 0.25, y: 0.75 }));
        dc.sendMessage(JSON.stringify({ t: 'key', down: true, code: 'KeyA', m: ['shift'] }));
        dc.sendMessage(JSON.stringify({ t: 'move', x: 99, y: -5 }));
        dc.sendMessage(JSON.stringify({ t: 'rm-rf', x: 1 }));
        dc.sendMessage(JSON.stringify({ t: 'sysinfo' }));
        dc.sendMessage(JSON.stringify({ t: 'displays' }));
        dc.sendMessage(JSON.stringify({ t: 'quality', preset: 'balanced' }));
        dc.sendMessage(JSON.stringify({ t: 'clip-set', text: 'clipboard-e2e-ok' }));
        dc.sendMessage(JSON.stringify({ t: 'chat', text: 'hello-from-e2e' }));
        sentInput = true;
      });
    } else if (label === 'files') {
      dc.onMessage((raw) => {
        let m; try { m = JSON.parse(raw.toString()); } catch { return; }
        if (m.t === 'file-ul-done-ack') {
          dc.sendMessage(JSON.stringify({ t: 'file-dl', id: 'dl-1', path: m.rel }));
        } else if (m.t === 'file-dl-chunk') {
          dlChunks.push(Buffer.from(m.data, 'base64'));
        } else if (m.t === 'file-dl-done') {
          const text = Buffer.concat(dlChunks).toString('utf8');
          if (text === 'e2e-file-payload') flags.fileRoundTrip = true;
          maybeFinish();
        }
      });
      dc.onOpen(() => {
        const data = Buffer.from('e2e-file-payload');
        dc.sendMessage(JSON.stringify({ t: 'file-ul-start', id: 'ul-1', dir: '', name: 'e2e.txt', size: data.length }));
        dc.sendMessage(JSON.stringify({ t: 'file-ul-chunk', id: 'ul-1', data: data.toString('base64') }));
        dc.sendMessage(JSON.stringify({ t: 'file-ul-done', id: 'ul-1' }));
      });
    }
  });

  function maybeFinish() {
    if (finished) return;
    const allFlags = Object.values(flags).every(Boolean);
    if (rtp >= 30 && keyframeSeen && sentInput && allFlags) {
      finished = true;
      setTimeout(() => {
        const log = getLog();
        const checks = [
          ['input move reached helper', /DRY move 0\.25,0\.75/.test(log)],
          ['input key reached helper', /DRY key KeyA/.test(log)],
          ['out-of-range move clamped', /DRY move 1\.0,0\.0/.test(log) || /DRY move 1,0/.test(log)],
          ['unknown command dropped', !/rm-rf/.test(log)],
          ['keyframe data seen', keyframeSeen],
          ['host-info received', flags.hostInfo],
          ['displays list received', flags.displays],
          ['quality preset ack', flags.qualityAck],
          ['clipboard round-trip', flags.clipRoundTrip],
          ['chat echo received', flags.chatEcho],
          ['file upload+download round-trip', flags.fileRoundTrip],
        ];
        let ok = true;
        for (const [name, pass] of checks) {
          console.log(`${pass ? 'PASS' : 'FAIL'}: ${name}`);
          ok = ok && pass;
        }
        done(ok ? 0 : 1, ok ? `PASS: ${rtp}+ H.264 RTP packets (NAL types ${[...types].join(',')}). All checks passed.` : 'FAIL: see above');
      }, 400);
    }
  }

  ws.on('open', () => ws.send(JSON.stringify({ t: 'connect', id: target, pw: PW })));
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (m.t === 'ready') console.log('PASS: host approved, session ready');
    else if (m.t === 'signal') {
      if (m.d.sdp) pc.setRemoteDescription(m.d.sdp, m.d.type);
      else if (m.d.candidate) pc.addRemoteCandidate(m.d.candidate, m.d.mid || '0');
    }
  });
}
