'use strict';
/**
 * Splits an H.264 Annex-B byte stream into access units (one per video frame).
 *
 * ffmpeg is told to insert an Access Unit Delimiter (NAL type 9) before every frame
 * (-bsf:v h264_metadata=aud=insert), so a frame ends when the next AUD arrives.
 * That costs up to one frame interval of latency (33 ms @30fps) but never emits a
 * half-received frame, which would corrupt the picture until the next keyframe.
 *
 * Also guarantees every IDR access unit carries SPS+PPS (some hardware encoders
 * only write them once), so a viewer can start decoding at any keyframe.
 */
const SC4 = Buffer.from([0, 0, 0, 1]);
const SC3 = Buffer.from([0, 0, 1]);

function findStarts(buf) {
  const out = [];
  let i = 0;
  for (;;) {
    const idx = buf.indexOf(SC3, i);
    if (idx < 0) break;
    out.push(idx > 0 && buf[idx - 1] === 0 ? { pos: idx - 1, len: 4 } : { pos: idx, len: 3 });
    i = idx + 3;
  }
  return out;
}

class AnnexBSplitter {
  /** @param {(au: Buffer, isKey: boolean) => void} onAU */
  constructor(onAU) {
    this.onAU = onAU;
    this.buf = Buffer.alloc(0);
    this.nals = [];
    this.sps = null;
    this.pps = null;
  }

  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const starts = findStarts(this.buf);
    // every NAL except the last one is known to be complete
    for (let i = 0; i + 1 < starts.length; i++) {
      this._nal(this.buf.subarray(starts[i].pos + starts[i].len, starts[i + 1].pos));
    }
    if (starts.length) this.buf = this.buf.subarray(starts[starts.length - 1].pos);
    else if (this.buf.length > 16 * 1024 * 1024) this.buf = Buffer.alloc(0); // not Annex-B: don't grow forever
  }

  _nal(data) {
    if (!data.length) return;
    const type = data[0] & 0x1f;
    if (type === 9) return this._emit();           // AUD: previous frame is complete; AUD itself is dropped
    if (type === 7) this.sps = data;
    if (type === 8) this.pps = data;
    this.nals.push(data);
  }

  _emit() {
    const nals = this.nals;
    this.nals = [];
    const types = nals.map((n) => n[0] & 0x1f);
    if (!types.some((t) => t === 1 || t === 5)) return; // no picture data (e.g. stray headers)
    const isKey = types.includes(5);
    const parts = [];
    if (isKey && this.sps && this.pps && !(types.includes(7) && types.includes(8))) {
      parts.push(SC4, this.sps, SC4, this.pps);
    }
    for (const n of nals) parts.push(SC4, n);
    this.onAU(Buffer.concat(parts), isKey);
  }
}

module.exports = { AnnexBSplitter, findStarts };
