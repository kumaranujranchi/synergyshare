'use strict';
const assert = require('assert');
const { AnnexBSplitter, findStarts } = require('../host/backends/annexb');
const { translate, defineTypes, K, MOUSE, KEY } = require('../host/backends/win-input');
let n = 0;
const test = (name, fn) => { fn(); n++; console.log('PASS:', name); };

const SC4 = Buffer.from([0, 0, 0, 1]), SC3 = Buffer.from([0, 0, 1]);
const nal = (type, len, sc = SC4) => Buffer.concat([sc, Buffer.from([type]), Buffer.alloc(len, 0xaa)]);

function split(stream, chunkSizes) {
  const out = [];
  const sp = new AnnexBSplitter((au, key) => out.push({ au, key }));
  let off = 0, i = 0;
  while (off < stream.length) { const c = chunkSizes[i++ % chunkSizes.length]; sp.push(stream.subarray(off, off + c)); off += c; }
  return out;
}

const stream = Buffer.concat([
  nal(0x09, 1), nal(0x67, 10), nal(0x68, 3), nal(0x65, 500),           // keyframe AU
  nal(0x09, 1), nal(0x41, 80),                                         // P
  nal(0x09, 1), nal(0x41, 90, SC3),                                    // P with a 3-byte start code
  nal(0x09, 1), nal(0x41, 70),                                         // P (emitted when the next AUD is seen)
  nal(0x09, 1), nal(0x41, 5),                                          // next frame has started: previous one is final
]);

test('splits frames on AUDs and flags the keyframe (whole buffer)', () => {
  const r = split(stream, [stream.length]);
  assert.strictEqual(r.length, 4);
  assert.deepStrictEqual(r.map((x) => x.key), [true, false, false, false]);
});
test('same result for every chunking, including 1-byte chunks', () => {
  const whole = split(stream, [stream.length]);
  for (const sizes of [[1], [2], [3, 7], [13], [64], [1000]]) {
    const r = split(stream, sizes);
    assert.strictEqual(r.length, 4, `chunks ${sizes}`);
    assert.deepStrictEqual(r.map((x) => x.key), [true, false, false, false], `chunks ${sizes}`);
    assert.deepStrictEqual(r.map((x) => x.au.length), whole.map((x) => x.au.length), `chunks ${sizes}`);
  }
});
test('AUD is stripped and every NAL gets a 4-byte start code', () => {
  const [k] = split(stream, [stream.length]);
  const starts = findStarts(k.au);
  assert.ok(starts.every((s) => s.len === 4));
  assert.deepStrictEqual(starts.map((s) => k.au[s.pos + s.len] & 0x1f), [7, 8, 5]);
});
test('SPS/PPS are re-attached to later IDR frames that lack them', () => {
  const s2 = Buffer.concat([
    nal(0x09, 1), nal(0x67, 10), nal(0x68, 3), nal(0x65, 100),
    nal(0x09, 1), nal(0x41, 50),
    nal(0x09, 1), nal(0x65, 100),                                      // IDR without headers
    nal(0x09, 1), nal(0x41, 5),
  ]);
  const r = split(s2, [17]);
  const types = findStarts(r[2].au).map((s) => r[2].au[s.pos + s.len] & 0x1f);
  assert.deepStrictEqual(types, [7, 8, 5]);
});
test('header-only chunks (no picture data) are not emitted as frames', () => {
  const r = split(Buffer.concat([nal(0x09, 1), nal(0x67, 10), nal(0x09, 1), nal(0x41, 5), nal(0x09, 1), nal(0x41, 1)]), [5]);
  assert.strictEqual(r.length, 1);
});

// ---- Win32 structs (layout must match winuser.h on 64-bit: INPUT=40, MOUSEINPUT=32, KEYBDINPUT=24) ----
test('Win32 INPUT struct sizes match winuser.h (x64)', () => {
  const koffi = require('koffi');
  const t = defineTypes(koffi);
  assert.strictEqual(koffi.sizeof(t.MOUSEINPUT), 32);
  assert.strictEqual(koffi.sizeof(t.KEYBDINPUT), 24);
  assert.strictEqual(koffi.sizeof(t.INPUT), 40);
});

// ---- input translation ----
const held = () => ({ keys: new Set(), buttons: new Set() });
test('mouse move -> absolute 0..65535', () => {
  const [r] = translate({ t: 'move', x: 0.5, y: 1 }, held());
  assert.deepStrictEqual([r.type, r.u.mi.dx, r.u.mi.dy, r.u.mi.dwFlags], [0, 32768, 65535, MOUSE.MOVE | MOUSE.ABSOLUTE]);
});
test('click = move + button flag; right/middle map correctly; held-state tracked', () => {
  const h = held();
  const d = translate({ t: 'down', x: 0.1, y: 0.1, b: 2 }, h);
  assert.strictEqual(d.length, 2); assert.strictEqual(d[1].u.mi.dwFlags, MOUSE.RIGHTDOWN); assert.ok(h.buttons.has(2));
  translate({ t: 'up', x: 0.1, y: 0.1, b: 2 }, h); assert.ok(!h.buttons.has(2));
  assert.strictEqual(translate({ t: 'down', x: 0, y: 0, b: 1 }, held())[1].u.mi.dwFlags, MOUSE.MIDDLEDOWN);
});
test('release without moving the cursor (noMove)', () => {
  const h = held(); h.buttons.add(0);
  const r = translate({ t: 'up', b: 0, noMove: true }, h);
  assert.strictEqual(r.length, 1); assert.strictEqual(r[0].u.mi.dwFlags, MOUSE.LEFTUP);
});
test('scroll: browser down (+dy) -> negative wheel, as uint32', () => {
  const [r] = translate({ t: 'scroll', dx: 0, dy: 100 }, held());
  assert.strictEqual(r.u.mi.dwFlags, MOUSE.WHEEL);
  assert.strictEqual(r.u.mi.mouseData, (-120) >>> 0);
  assert.strictEqual(translate({ t: 'scroll', dx: 0, dy: 0 }, held()).length, 0);
});
test('keys use scancodes; arrows/right-ctrl are extended; up sets KEYUP', () => {
  const h = held();
  const [a] = translate({ t: 'key', code: 'KeyA', down: true }, h);
  assert.deepStrictEqual([a.type, a.u.ki.wScan, a.u.ki.dwFlags], [1, 0x1e, KEY.SCANCODE]);
  const [up] = translate({ t: 'key', code: 'ArrowUp', down: false }, h);
  assert.strictEqual(up.u.ki.dwFlags, KEY.SCANCODE | KEY.EXTENDED | KEY.UP);
  assert.strictEqual(translate({ t: 'key', code: 'ControlRight', down: true }, h)[0].u.ki.dwFlags & KEY.EXTENDED, KEY.EXTENDED);
  assert.ok(h.keys.has('ControlRight'));
  assert.strictEqual(translate({ t: 'key', code: 'NoSuchKey', down: true }, h).length, 0);
});
test('scancode table has no accidental duplicates', () => {
  const seen = new Map();
  for (const [code, [sc, ext]] of Object.entries(K)) {
    const k = `${sc}:${!!ext}`;
    assert.ok(!seen.has(k), `${code} duplicates ${seen.get(k)}`);
    seen.set(k, code);
  }
});

// ---- config / alias / unattended password / permissions ----
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  normalizeAlias,
  hashPassword,
  verifyPassword,
  normalizePermissions,
  collectSystemInfo,
} = require('../host/features/config');
const { createClipboard, MAX_CLIP_BYTES } = require('../host/features/clipboard');
const { createFileManager } = require('../host/features/files');

test('alias normalization accepts valid names and strips @ad', () => {
  assert.strictEqual(normalizeAlias('Office-Mac@ad'), 'office-mac');
  assert.strictEqual(normalizeAlias('home_pc.1'), 'home_pc.1');
  assert.strictEqual(normalizeAlias('ab'), null);
  assert.strictEqual(normalizeAlias('bad space!'), null);
});

test('scrypt unattended password hashing & timing-safe verification', () => {
  const crypto = require('crypto');
  const sample = crypto.randomBytes(12).toString('base64url');
  const wrong = crypto.randomBytes(12).toString('base64url');
  const h = hashPassword(sample);
  assert.ok(h.includes(':'));
  assert.strictEqual(verifyPassword(sample, h), true);
  assert.strictEqual(verifyPassword(wrong, h), false);
  assert.strictEqual(verifyPassword(sample, 'malformed'), false);
});

test('permissions normalization enforces booleans with defaults', () => {
  const p = normalizePermissions({ input: false, files: 'yes', unknown: true });
  assert.strictEqual(p.input, false);
  assert.strictEqual(p.files, true);
  assert.strictEqual(p.clipboard, true);
  assert.strictEqual('unknown' in p, false);
});

test('collectSystemInfo returns expected fields', () => {
  const info = collectSystemInfo('test-backend', [{ id: 0, name: 'Main' }]);
  assert.strictEqual(info.backend, 'test-backend');
  assert.ok(info.hostname && info.cpuCores >= 1 && info.totalMemMB > 0);
  assert.strictEqual(info.displays.length, 1);
});

// ---- clipboard ----
test('clipboard dry-run reads, writes, and caps size', () => {
  const clip = createClipboard({ dry: true });
  assert.strictEqual(clip.read(), '');
  assert.strictEqual(clip.write('hello remote'), true);
  assert.strictEqual(clip.read(), 'hello remote');
  const huge = 'x'.repeat(MAX_CLIP_BYTES + 100);
  clip.write(huge);
  assert.strictEqual(clip.read().length, MAX_CLIP_BYTES);
});

// ---- file manager ----
test('file manager blocks path traversal and supports mkdir/upload/list/download/delete', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-fm-'));
  try {
    const fm = createFileManager({ rootDir: tmp });
    assert.throws(() => fm.resolveSafe('../../etc/passwd'), /Access denied/);
    assert.throws(() => fm.remove(''), /Cannot delete root/);

    fm.mkdir('', 'docs');
    const ul = fm.startUpload('u1', 'docs', 'hello.txt', 11);
    assert.strictEqual(ul.rel, 'docs/hello.txt');
    fm.writeUploadChunk('u1', Buffer.from('hello world').toString('base64'));
    const done = fm.finishUpload('u1');
    assert.strictEqual(done.size, 11);

    const listing = fm.list('docs');
    assert.strictEqual(listing.items.length, 1);
    assert.strictEqual(listing.items[0].name, 'hello.txt');
    assert.strictEqual(listing.items[0].size, 11);

    const events = [];
    fm.readForDownload('docs/hello.txt', (ev) => events.push(ev), 'dl1');
    const chunks = events.filter((e) => e.t === 'file-dl-chunk').map((e) => Buffer.from(e.data, 'base64'));
    assert.strictEqual(Buffer.concat(chunks).toString('utf8'), 'hello world');
    assert.ok(events.some((e) => e.t === 'file-dl-done'));

    fm.remove('docs/hello.txt');
    assert.strictEqual(fm.list('docs').items.length, 0);
    fm.cleanup();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\nAll ${n} unit tests passed.`);
