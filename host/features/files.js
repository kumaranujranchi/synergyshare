'use strict';
/**
 * Safe remote file manager & chunked transfer helper.
 *
 * - All paths are strictly resolved relative to `rootDir` (no `..` escape).
 * - File uploads use base64 chunks into a temporary upload buffer map with a
 *   max size limit, then atomically write to disk.
 * - File downloads read in small chunks so data channels stay responsive.
 */
const fs = require('fs');
const path = require('path');

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB safety cap
const CHUNK_BYTES = 32 * 1024;              // 32 KB raw per chunk (safe for WebRTC DCs)

function sanitizeRelPath(rel) {
  if (typeof rel !== 'string' || !rel.trim() || rel === '.' || rel === '/') return '';
  // Normalize separators and strip null bytes
  return rel.replace(/\0/g, '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function createFileManager({ rootDir, maxUploadBytes = MAX_UPLOAD_BYTES } = {}) {
  const root = path.resolve(rootDir || process.cwd());
  const uploads = new Map(); // id -> { targetPath, relPath, size, received, fd, name }

  function resolveSafe(rel) {
    const clean = sanitizeRelPath(rel);
    const full = path.resolve(root, clean);
    if (full !== root && !full.startsWith(root + path.sep)) {
      throw new Error('Access denied: path outside allowed root');
    }
    return { full, rel: path.relative(root, full).replace(/\\/g, '/') };
  }

  function list(rel = '') {
    const { full, rel: normRel } = resolveSafe(rel);
    const entries = fs.readdirSync(full, { withFileTypes: true });
    const items = [];
    for (const ent of entries) {
      const itemFull = path.join(full, ent.name);
      let stat = null;
      try { stat = fs.statSync(itemFull); } catch { continue; }
      const isDir = ent.isDirectory();
      items.push({
        name: ent.name,
        rel: (normRel ? `${normRel}/` : '') + ent.name,
        isDir,
        size: isDir ? 0 : stat.size,
        mtime: stat.mtimeMs,
      });
    }
    items.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
    return {
      root,
      cwd: normRel,
      parent: normRel ? path.posix.dirname(normRel).replace(/^\.$/, '') : null,
      items: items.slice(0, 500),
      truncated: items.length > 500,
    };
  }

  function mkdir(rel, name) {
    if (typeof name !== 'string' || !name.trim() || /[\/\\:\0]/.test(name)) {
      throw new Error('Invalid folder name');
    }
    const { full } = resolveSafe((rel ? `${sanitizeRelPath(rel)}/` : '') + name.trim());
    fs.mkdirSync(full, { recursive: true });
    return { ok: true };
  }

  function remove(rel) {
    const { full, rel: normRel } = resolveSafe(rel);
    if (!normRel) throw new Error('Cannot delete root folder');
    fs.rmSync(full, { recursive: true, force: false });
    return { ok: true };
  }

  function startUpload(id, dirRel, fileName, size) {
    if (typeof id !== 'string' || !id || uploads.size >= 8) {
      throw new Error('Too many concurrent uploads');
    }
    if (typeof fileName !== 'string' || !fileName.trim() || /[\/\\:\0]/.test(fileName)) {
      throw new Error('Invalid file name');
    }
    const expectedSize = Number(size);
    if (!Number.isFinite(expectedSize) || expectedSize < 0 || expectedSize > maxUploadBytes) {
      throw new Error(`File exceeds max allowed size (${Math.round(maxUploadBytes / (1024 * 1024))} MB)`);
    }
    const safeName = fileName.trim();
    const { full, rel } = resolveSafe((dirRel ? `${sanitizeRelPath(dirRel)}/` : '') + safeName);
    const tmpPath = `${full}.rdpart-${Date.now()}`;
    const fd = fs.openSync(tmpPath, 'w');
    uploads.set(id, { id, fd, tmpPath, targetPath: full, rel, name: safeName, size: expectedSize, received: 0 });
    return { id, rel, name: safeName };
  }

  function writeUploadChunk(id, b64) {
    const up = uploads.get(id);
    if (!up) throw new Error('Upload session not found');
    const buf = Buffer.from(String(b64 || ''), 'base64');
    if (up.received + buf.length > maxUploadBytes) {
      cancelUpload(id);
      throw new Error('Upload exceeded maximum allowed size');
    }
    fs.writeSync(up.fd, buf);
    up.received += buf.length;
    return { id, received: up.received, size: up.size };
  }

  function finishUpload(id) {
    const up = uploads.get(id);
    if (!up) throw new Error('Upload session not found');
    uploads.delete(id);
    try { fs.closeSync(up.fd); } catch {}
    fs.renameSync(up.tmpPath, up.targetPath);
    return { id, rel: up.rel, name: up.name, size: up.received };
  }

  function cancelUpload(id) {
    const up = uploads.get(id);
    if (!up) return;
    uploads.delete(id);
    try { fs.closeSync(up.fd); } catch {}
    try { fs.unlinkSync(up.tmpPath); } catch {}
  }

  function readForDownload(rel, sendFn, id) {
    const { full, rel: normRel } = resolveSafe(rel);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) throw new Error('Cannot download a folder');
    if (stat.size > maxUploadBytes) {
      throw new Error(`File exceeds max allowed size (${Math.round(maxUploadBytes / (1024 * 1024))} MB)`);
    }
    const name = path.basename(full);
    sendFn({ t: 'file-dl-start', id, name, rel: normRel, size: stat.size });
    const fd = fs.openSync(full, 'r');
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    let offset = 0;
    try {
      while (offset < stat.size) {
        const read = fs.readSync(fd, buf, 0, Math.min(CHUNK_BYTES, stat.size - offset), offset);
        if (read <= 0) break;
        sendFn({ t: 'file-dl-chunk', id, data: buf.subarray(0, read).toString('base64'), offset, total: stat.size });
        offset += read;
      }
      sendFn({ t: 'file-dl-done', id, name, size: offset });
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  }

  function cleanup() {
    for (const id of [...uploads.keys()]) cancelUpload(id);
  }

  return { root, resolveSafe, list, mkdir, remove, startUpload, writeUploadChunk, finishUpload, cancelUpload, readForDownload, cleanup };
}

module.exports = { createFileManager, sanitizeRelPath, MAX_UPLOAD_BYTES, CHUNK_BYTES };
