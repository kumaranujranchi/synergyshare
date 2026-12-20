'use strict';
/**
 * Safe cross-platform text clipboard read/write (no shell injection).
 * Supports macOS (pbpaste/pbcopy), Windows (PowerShell Get/Set-Clipboard),
 * and an in-memory mock when DRY_CLIPBOARD=1 (for automated tests).
 */
const { spawnSync } = require('child_process');

const MAX_CLIP_BYTES = 128 * 1024; // 128 KB text safety cap

function createClipboard({ dry = false, platform = process.platform } = {}) {
  let mem = '';

  function read() {
    if (dry) return mem;
    try {
      if (platform === 'darwin') {
        const r = spawnSync('pbpaste', [], { encoding: 'utf8', timeout: 3000, maxBuffer: MAX_CLIP_BYTES * 2 });
        return r.status === 0 ? String(r.stdout || '').slice(0, MAX_CLIP_BYTES) : '';
      }
      if (platform === 'win32') {
        const r = spawnSync('powershell', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], {
          encoding: 'utf8', timeout: 5000, maxBuffer: MAX_CLIP_BYTES * 2,
        });
        return r.status === 0 ? String(r.stdout || '').slice(0, MAX_CLIP_BYTES) : '';
      }
      return '';
    } catch {
      return '';
    }
  }

  function write(text) {
    if (typeof text !== 'string') return false;
    const clipped = text.length > MAX_CLIP_BYTES ? text.slice(0, MAX_CLIP_BYTES) : text;
    if (dry) {
      mem = clipped;
      return true;
    }
    try {
      if (platform === 'darwin') {
        const r = spawnSync('pbcopy', [], { input: clipped, encoding: 'utf8', timeout: 3000 });
        return r.status === 0;
      }
      if (platform === 'win32') {
        // Pass text via stdin so no escaping/injection issues can ever happen.
        const r = spawnSync(
          'powershell',
          ['-NoProfile', '-Command', '[Console]::In.ReadToEnd() | Set-Clipboard'],
          { input: clipped, encoding: 'utf8', timeout: 5000 }
        );
        return r.status === 0;
      }
      return false;
    } catch {
      return false;
    }
  }

  return { read, write };
}

module.exports = { createClipboard, MAX_CLIP_BYTES };
