#!/usr/bin/env node
'use strict';
// Stand-in for ffmpeg in tests: emits a synthetic Annex-B stream with AUDs, like
// `ffmpeg ... -f h264 -bsf:v h264_metadata=aud=insert pipe:1` would. (NAL payloads are
// dummy bytes, so this tests plumbing and framing, not picture quality.)
const a = process.argv.slice(2);
if (a.includes('-version')) { console.log('ffmpeg version fake-test'); process.exit(0); }
if (a.includes('-filters')) { console.log(' ... ddagrab           V->V       Grab Windows Desktop images using Desktop Duplication API'); process.exit(0); }
if (a.includes('-frames:v')) process.exit(1);            // encoder probe: pretend no GPU encoder -> libx264 path
const SC = Buffer.from([0, 0, 0, 1]);
const nal = (hdr, n) => Buffer.concat([SC, Buffer.from([hdr]), Buffer.alloc(n, 0x55)]);
let i = 0;
const timer = setInterval(() => {
  const key = i % 60 === 0;
  const au = [nal(0x09, 1)];                              // AUD
  if (key) au.push(nal(0x67, 20), nal(0x68, 4));          // SPS, PPS
  au.push(nal(key ? 0x65 : 0x41, key ? 4000 : 300));      // IDR / P slice
  process.stdout.write(Buffer.concat(au));
  i++;
}, 33);
process.on('SIGTERM', () => { clearInterval(timer); process.exit(0); });
process.stdout.on('error', () => process.exit(0));
