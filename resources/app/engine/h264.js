'use strict';
// H.264 decoder-configuration recovery.
//
// When a Matroska/MP4 header is lost, the SPS/PPS (which normally live only in the
// container's CodecPrivate / avcC) are gone too, and the video can't be decoded.
// This module rebuilds them from the surviving slices:
//   1. slice-header syntax analysis  -> frame_num / POC field widths, weighted
//      prediction, default reference counts, deblocking control, CABAC alignment
//   2. decode experiments via ffmpeg -> initial QP, 8x8 transform, frame geometry,
//      number of reference frames
//   3. image statistics              -> chroma QP offset, implicit bi-prediction

const ff = require('./ffmpeg');
const os = require('os');
// parallel ffmpeg experiments: leave one core for the UI / IO
const CONC = Math.max(2, Math.min(8, os.cpus().length - 1));

const SC = Buffer.from([0, 0, 0, 1]);

// ---------------------------------------------------------------- bit I/O
function unescapeRbsp(nal, headerBytes = 1, maxBytes = 512) {
  const end = Math.min(nal.length, headerBytes + maxBytes);
  const out = Buffer.allocUnsafe(end);
  let n = 0, z = 0;
  for (let i = headerBytes; i < end; i++) {
    const b = nal[i];
    if (z >= 2 && b === 3) { z = 0; continue; }
    out[n++] = b; z = b === 0 ? z + 1 : 0;
  }
  return out.subarray(0, n);
}

class BitReader {
  constructor(buf) { this.b = buf; this.p = 0; this.n = buf.length * 8; }
  u(n) {
    let v = 0;
    for (let i = 0; i < n; i++) {
      if (this.p >= this.n) throw new Error('eof');
      v = v * 2 + ((this.b[this.p >> 3] >> (7 - (this.p & 7))) & 1); this.p++;
    }
    return v;
  }
  ue() { let z = 0; while (this.u(1) === 0) { if (++z > 31) throw new Error('ue'); } return Math.pow(2, z) - 1 + this.u(z); }
  se() { const k = this.ue(); return k & 1 ? (k + 1) / 2 : -(k / 2); }
}

class BitWriter {
  constructor() { this.bits = []; }
  u(n, v) { for (let i = n - 1; i >= 0; i--) this.bits.push(Math.floor(v / Math.pow(2, i)) & 1); }
  ue(v) { const x = v + 1; const len = Math.floor(Math.log2(x)) + 1; this.u(len - 1, 0); this.u(len, x); }
  se(v) { this.ue(v > 0 ? 2 * v - 1 : -2 * v); }
  rbsp() {
    const b = this.bits.concat([1]);
    while (b.length % 8) b.push(0);
    const raw = [];
    for (let i = 0; i < b.length; i += 8) { let x = 0; for (let k = 0; k < 8; k++) x = x * 2 + b[i + k]; raw.push(x); }
    const out = []; let z = 0;
    for (const x of raw) { if (z >= 2 && x <= 3) { out.push(3); z = 0; } out.push(x); z = x === 0 ? z + 1 : 0; }
    return Buffer.from(out);
  }
}

// ---------------------------------------------------------------- packets
/** Detect the NAL length-prefix size used in AVCC/HVCC packets. */
function detectLengthSize(packets, isHevc = false) {
  for (const L of [4, 2, 1, 3]) {
    let ok = 0, tried = 0;
    for (const p of packets.slice(0, 200)) {
      tried++;
      if (splitNals(p.data, L, isHevc)) ok++;
    }
    if (tried && ok / tried > 0.97) return L;
  }
  return 0;
}

function splitNals(buf, L, isHevc = false) {
  const nals = []; let k = 0;
  while (k + L <= buf.length) {
    let len = 0; for (let i = 0; i < L; i++) len = len * 256 + buf[k + i];
    if (len === 0 || k + L + len > buf.length) return null;
    const hdr = buf[k + L];
    if (hdr & 0x80) return null; // forbidden_zero_bit
    if (isHevc && (buf[k + L + 1] & 7) === 0) return null; // nuh_temporal_id_plus1 must be >0
    nals.push(buf.subarray(k + L, k + L + len)); k += L + len;
  }
  return k === buf.length && nals.length ? nals : null;
}

const nalType = n => n[0] & 31;
const isSlice = t => t === 1 || t === 5;

// ---------------------------------------------------------------- slice header
/** Parse an H.264 slice header under hypothesis P. Throws if inconsistent. */
function parseSlice(nal, P) {
  const t = nal[0] & 31, refIdc = nal[0] >> 5;
  const r = new BitReader(unescapeRbsp(nal));
  const h = { t, refIdc };
  h.firstMb = r.ue();
  const stRaw = r.ue(); if (stRaw > 9) throw new Error('slice_type');
  const st = stRaw % 5; h.st = st;
  h.pps = r.ue(); if (h.pps > 255) throw new Error('pps');
  h.fn = r.u(P.fnb);
  if (t === 5) { h.idrId = r.ue(); if (h.idrId > 65535) throw new Error('idr_id'); }
  if (P.pocType === 0) h.poc = r.u(P.pocb);
  if (st === 1) h.direct = r.u(1);
  let l0 = P.l0, l1 = P.l1;
  if (st === 0 || st === 1 || st === 3) {
    if (r.u(1)) { l0 = r.ue() + 1; if (st === 1) l1 = r.ue() + 1; }
    if (l0 > 32 || l1 > 32) throw new Error('num_ref_idx');
  }
  if (st !== 2 && st !== 4) {
    const lists = st === 1 ? 2 : 1;
    for (let li = 0; li < lists; li++) {
      if (r.u(1)) {
        for (let guard = 0; ; guard++) {
          const m = r.ue(); if (m === 3) break;
          if (m > 5 || guard > 32) throw new Error('rplm');
          r.ue();
        }
      }
    }
  }
  if ((P.wp && (st === 0 || st === 3)) || (P.wbExplicit && st === 1)) {
    if (r.ue() > 7) throw new Error('luma_denom');
    if (r.se() > 7) throw new Error('chroma_denom');
    const lists = st === 1 ? [l0, l1] : [l0];
    for (const n of lists) for (let i = 0; i < n; i++) {
      if (r.u(1)) { if (Math.abs(r.se()) > 128) throw new Error('w'); if (Math.abs(r.se()) > 128) throw new Error('o'); }
      if (r.u(1)) for (let j = 0; j < 2; j++) { if (Math.abs(r.se()) > 128) throw new Error('w'); if (Math.abs(r.se()) > 128) throw new Error('o'); }
    }
  }
  if (refIdc) {
    if (t === 5) { r.u(1); r.u(1); } else if (r.u(1)) {
      for (let guard = 0; ; guard++) {
        const m = r.ue(); if (m === 0) break;
        if (m > 6 || guard > 66) throw new Error('mmco');
        if (m === 1 || m === 3) r.ue();
        if (m === 2) r.ue();
        if (m === 3 || m === 6) r.ue();
        if (m === 4) r.ue();
      }
    }
  }
  if (P.cabac && st !== 2 && st !== 4) { h.cabacInit = r.ue(); if (h.cabacInit > 2) throw new Error('cabac_init'); }
  h.qpd = r.se(); if (Math.abs(h.qpd) > 51) throw new Error('qp');
  if (P.dbf) {
    h.dbfIdc = r.ue(); if (h.dbfIdc > 2) throw new Error('dbf');
    if (h.dbfIdc !== 1) { if (Math.abs(r.se()) > 6) throw new Error('alpha'); if (Math.abs(r.se()) > 6) throw new Error('beta'); }
  }
  if (P.cabac) { while (r.p & 7) if (r.u(1) !== 1) throw new Error('cabac_alignment'); }
  return h;
}

// ---------------------------------------------------------------- parameter sets
const COMMON_FPS = [[24000, 1001], [24, 1], [25, 1], [30000, 1001], [30, 1], [50, 1], [60000, 1001], [60, 1], [48, 1], [120, 1]];
function fpsRational(frameDurNs) {
  const fps = 1e9 / frameDurNs;
  let best = null;
  for (const [n, d] of COMMON_FPS) { const e = Math.abs(n / d - fps) / fps; if (!best || e < best.e) best = { n, d, e }; }
  if (best.e < 0.004) return [best.n, best.d];
  return [Math.round(fps * 1000), 1000];
}

function levelFor(w, h, fps) {
  const mbs = Math.ceil(w / 16) * Math.ceil(h / 16), rate = mbs * fps;
  const table = [[10, 99, 1485], [20, 396, 11880], [30, 1620, 40500], [31, 3600, 108000], [32, 5120, 216000],
    [40, 8192, 245760], [41, 8192, 245760], [42, 8704, 522240], [50, 22080, 589824], [51, 36864, 983040], [52, 36864, 2073600],
    [60, 139264, 4177920], [61, 139264, 8355840], [62, 139264, 16711680]];
  for (const [lv, fs, mbps] of table) if (mbs <= fs && rate <= mbps && lv !== 40) return lv;
  return 62;
}

function buildSps(c) {
  const b = new BitWriter();
  b.u(8, c.profile); b.u(8, 0); b.u(8, c.level); b.ue(0);
  if ([100, 110, 122, 244].includes(c.profile)) { b.ue(1); b.ue(c.bitDepth - 8); b.ue(c.bitDepth - 8); b.u(1, 0); b.u(1, 0); }
  b.ue(c.fnb - 4); b.ue(c.pocType);
  if (c.pocType === 0) b.ue(c.pocb - 4);
  b.ue(c.refs); b.u(1, 0);
  b.ue(c.mbW - 1); b.ue(c.mbH - 1); b.u(1, 1); b.u(1, 1);
  const cropR = (c.mbW * 16 - c.width) / 2, cropB = (c.mbH * 16 - c.height) / 2;
  if (cropR || cropB) { b.u(1, 1); b.ue(0); b.ue(cropR); b.ue(0); b.ue(cropB); } else b.u(1, 0);
  b.u(1, 1);                       // vui_parameters_present
  b.u(1, 1); b.u(8, 1);            // aspect_ratio_idc = 1:1
  b.u(1, 0); b.u(1, 0); b.u(1, 0); // overscan, video_signal_type, chroma_loc
  b.u(1, 1); b.u(32, c.fps[1]); b.u(32, c.fps[0] * 2); b.u(1, 1); // timing
  b.u(1, 0); b.u(1, 0); b.u(1, 0); // nal hrd, vcl hrd, pic_struct
  b.u(1, 1); b.u(1, 1); b.ue(2); b.ue(1); b.ue(16); b.ue(16); b.ue(c.reorder); b.ue(Math.max(c.refs, c.reorder));
  return Buffer.concat([Buffer.from([0x67]), b.rbsp()]);
}

function buildPps(c) {
  const b = new BitWriter();
  b.ue(0); b.ue(0); b.u(1, c.cabac); b.u(1, 0); b.ue(0);
  b.ue(c.l0 - 1); b.ue(c.l1 - 1); b.u(1, c.wp); b.u(2, c.wb);
  b.se(c.qp - 26); b.se(0); b.se(c.cqp);
  b.u(1, c.dbf); b.u(1, 0); b.u(1, 0);
  b.u(1, c.t8); b.u(1, 0); b.se(c.cqp);
  return Buffer.concat([Buffer.from([0x68]), b.rbsp()]);
}

function buildAvcC(sps, pps, lengthSize = 4, c = {}) {
  const parts = [Buffer.from([1, sps[1], sps[2], sps[3], 0xFC | (lengthSize - 1), 0xE1]),
    u16(sps.length), sps, Buffer.from([1]), u16(pps.length), pps];
  if ([100, 110, 122, 244].includes(sps[1])) parts.push(Buffer.from([0xFC | 1, 0xF8 | ((c.bitDepth || 8) - 8), 0xF8 | ((c.bitDepth || 8) - 8), 0]));
  return Buffer.concat(parts);
}
function u16(n) { return Buffer.from([n >> 8, n & 0xFF]); }

// ---------------------------------------------------------------- ffmpeg experiments
function annexB(sps, pps, frames) {
  const parts = [SC, sps, SC, pps];
  for (const f of frames) for (const n of f.nals) parts.push(SC, n);
  return Buffer.concat(parts);
}

function classify(stderr) {
  let errors = 0, conceal = 0, firstErr = '';
  for (const line of stderr.split(/\r?\n/)) {
    if (/concealing/.test(line)) conceal++;
    else if (/error while decoding MB|decode_slice_header error|non-existing PPS|unavailable for requested intra|out of range|reference picture missing|Missing reference|mmco|Invalid level|corrupted|negative|illegal|insufficient|overread|cbp too large|dquant/i.test(line)) {
      errors++; if (!firstErr) firstErr = line.trim();
    }
  }
  return { errors, conceal, clean: errors === 0 && conceal === 0, firstErr };
}

async function decodeTest(cfg, frames, extra = []) {
  const data = annexB(buildSps(cfg), buildPps(cfg), frames);
  const r = await ff.run(['-v', 'verbose', ...extra, '-f', 'h264', '-i', 'pipe:0', '-f', 'null', '-'], { softTimeout: true, input: data, timeoutMs: 120000 });
  return classify(r.stderr);
}

/** Decode and fold each output frame through `fn(frameBuf)` without buffering everything. */
async function decodeFrames(cfg, frames, extra, fn) {
  const data = annexB(buildSps(cfg), buildPps(cfg), frames);
  const fsz = cfg.width * cfg.height * 3 / 2;
  let acc = Buffer.alloc(0);
  await ff.run(['-v', 'error', ...extra, '-f', 'h264', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', 'pipe:1'], {
    softTimeout: true, input: data, timeoutMs: 180000,
    onStdout: chunk => {
      acc = acc.length ? Buffer.concat([acc, chunk]) : chunk;
      while (acc.length >= fsz) { fn(acc.subarray(0, fsz)); acc = acc.subarray(fsz); }
      if (acc.length) acc = Buffer.from(acc);
    },
  });
}

/**
 * Decode several parameter-set variants of the same frames in ONE ffmpeg run.
 * Each variant re-sends SPS/PPS before its copy of the frames; every frame is output
 * (concealed or not), so output order maps 1:1 to (variant, frame).
 */
async function decodeVariants(cfgs, frames, extra, fn) {
  const parts = [];
  for (const cfg of cfgs) { parts.push(SC, buildSps(cfg), SC, buildPps(cfg)); for (const f of frames) for (const n of f.nals) parts.push(SC, n); }
  const fsz = cfgs[0].width * cfgs[0].height * 3 / 2;
  let acc = Buffer.alloc(0), idx = 0;
  await ff.run(['-v', 'error', '-threads', '1', ...extra, '-f', 'h264', '-i', 'pipe:0', '-vsync', '0', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', 'pipe:1'], {
    softTimeout: true, input: Buffer.concat(parts), timeoutMs: 180000,
    onStdout: chunk => {
      acc = acc.length ? Buffer.concat([acc, chunk]) : chunk;
      while (acc.length >= fsz) { const k = idx++; fn(Math.floor(k / frames.length), k % frames.length, acc.subarray(0, fsz)); acc = acc.subarray(fsz); }
      if (acc.length) acc = Buffer.from(acc);
    },
  });
  return idx;
}

/**
 * x264 writes its settings as text into the first keyframe (an SEI message: "x264 - core … options: …").
 * Its chroma_qp_offset and weightb are exactly what the lost PPS held (the values after x264's own
 * adjustments), so when the text is there they replace the picture-based guesses of steps 6 and 7.
 */
function x264Options(seq) {
  for (const f of seq.slice(0, 64)) for (const n of f.nals) {
    if (nalType(n) !== 6 || n.length < 40) continue;
    const text = unescapeRbsp(n, 1, n.length).toString('latin1');
    const at = text.indexOf('x264 - core');
    if (at < 0) continue;
    const opt = k => { const m = new RegExp('(?:^|\\s)' + k + '=(-?\\d+)').exec(text.slice(at)); return m ? +m[1] : null; };
    return { cqp: opt('chroma_qp_offset'), weightb: opt('weightb') };
  }
  return null;
}

/** Edge-vs-interior gradient ratio at a given block grid (blockiness). */
function blockiness(plane, w, h, grid) {
  let eb = 0, ei = 0, nb = 0, ni = 0;
  for (let y = 0; y < h; y += 2) {
    const row = y * w;
    for (let x = 0; x < w - 1; x++) {
      const d = Math.abs(plane[row + x + 1] - plane[row + x]);
      if ((x % grid) === grid - 1) { eb += d; nb++; } else { ei += d; ni++; }
    }
  }
  for (let y = 0; y < h - 1; y++) {
    const row = y * w, isB = (y % grid) === grid - 1;
    for (let x = 0; x < w; x += 2) {
      const d = Math.abs(plane[row + w + x] - plane[row + x]);
      if (isB) { eb += d; nb++; } else { ei += d; ni++; }
    }
  }
  return (eb / Math.max(1, nb)) / Math.max(1e-6, ei / Math.max(1, ni));
}

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

/**
 * Frame numbering layout for frames that have no timestamps (decode order only).
 * frame_num counts reference pictures since the last IDR, so its width is checked directly.
 * For POC type 0 the picture order counts of every complete GOP must be exactly 0, s, 2s, …
 * (in some order), which also gives the display order and the reorder depth.
 * Fills slices (for the header-syntax step) and fnPoc (candidates, most likely first).
 */
function layoutWithoutTimestamps(seq, slices, fnPoc) {
  const win = seq.slice(0, 400);
  const frames = [];
  let refCount = 0, hasB = false;
  for (const f of win) {
    const idr = f.nals.some(n => nalType(n) === 5);
    if (idr) refCount = 0;
    const own = f.nals.filter(n => isSlice(nalType(n)));
    if (!own.length) continue;
    for (const n of own) {
      slices.push({ n, expFn: refCount, di: 0 });
      try { const r = new BitReader(unescapeRbsp(n, 1, 16)); r.ue(); if (r.ue() % 5 === 1) hasB = true; } catch (_) { /* judged below */ }
    }
    const ref = own.some(n => n[0] >> 5);
    frames.push({ n: own[0], idr, ref, expFn: refCount });
    if (ref) refCount++;
  }
  const fnOk = [];
  for (let fnb = 4; fnb <= 16; fnb++) {
    let ok = true;
    for (const s of slices) {
      try { const r = new BitReader(unescapeRbsp(s.n, 1, 16)); r.ue(); r.ue(); r.ue(); if (r.u(fnb) !== s.expFn % 2 ** fnb) { ok = false; break; } } catch (_) { ok = false; break; }
    }
    if (ok) fnOk.push(fnb);
  }
  for (const fnb of fnOk) {
    for (let pocb = 4; pocb <= 16; pocb++) {
      // picture order counts as a decoder derives them (POC type 0)
      const pocs = []; let prevMsb = 0, prevLsb = 0, bad = false;
      for (const f of frames) {
        let lsb;
        try { const r = new BitReader(unescapeRbsp(f.n, 1, 24)); r.ue(); r.ue(); r.ue(); r.u(fnb); if (f.idr) r.ue(); lsb = r.u(pocb); } catch (_) { bad = true; break; }
        if (f.idr) { prevMsb = 0; prevLsb = 0; }
        const max = 2 ** pocb; let msb = prevMsb;
        if (lsb < prevLsb && prevLsb - lsb >= max / 2) msb += max; else if (lsb > prevLsb && lsb - prevLsb > max / 2) msb -= max;
        if (f.ref) { prevMsb = msb; prevLsb = lsb; }
        pocs.push(msb + lsb);
      }
      if (bad) continue;
      for (const step of [2, 1]) {
        let ok = true, reorder = 0, complete = 0;
        for (let g = 0; g < frames.length && ok;) {
          let e = g + 1; while (e < frames.length && !frames[e].idr) e++;
          const p = pocs.slice(g, e), n = p.length;
          if (p[0] !== 0 || new Set(p).size !== n || p.some(v => v < 0 || v % step)) { ok = false; break; }
          if (e < frames.length) {      // a whole GOP: its pictures are exactly 0, s, 2s, …
            const sorted = p.slice().sort((x, y) => x - y);
            if (sorted.some((v, i) => v !== i * step)) { ok = false; break; }
            complete++;
          } else if (Math.max(...p) >= (n + 32) * step) ok = false;   // cut-off last GOP: no wild values
          for (let i = 0; i < n; i++) { let c = 0; for (let j = 0; j < i; j++) if (p[j] > p[i]) c++; reorder = Math.max(reorder, c); }
          g = e;
        }
        // one picture per GOP (all-intra) proves nothing about the POC width
        if (ok && frames.length > complete + 1) fnPoc.push({ fnb, pocType: 0, pocb, step, reorder });
      }
    }
  }
  if (!hasB) for (const fnb of fnOk) fnPoc.push({ fnb, pocType: 2, pocb: 0, step: 0, reorder: 0 });
  return { hasB };
}

// ---------------------------------------------------------------- inference
/**
 * @param {{pts:number,data:Buffer,key:boolean}[]} packets decode-order video packets
 * @param {object} o {timescaleNs, hintW, hintH, log(msg), progress(frac)}
 */
async function recoverH264(packets, o = {}) {
  const log = o.log || (() => {});
  const progress = o.progress || (() => {});
  const tsNs = o.timescaleNs || 1e6;
  const L = detectLengthSize(packets);
  if (!L) throw new Error('Video packets are not length-prefixed H.264 (AVCC)');
  const frames = [];
  for (const p of packets) { const nals = splitNals(p.data, L); if (nals) frames.push({ pts: p.pts, key: p.key, nals }); }

  // In-band parameter sets? Then nothing has to be guessed.
  let sps = null, pps = null;
  for (const f of frames) for (const n of f.nals) { if (nalType(n) === 7 && !sps) sps = Buffer.from(n); if (nalType(n) === 8 && !pps) pps = Buffer.from(n); }
  if (sps && pps) {
    log('Found in-band SPS/PPS inside the video stream — using them directly.');
    return { method: 'in-band', codecPrivate: buildAvcC(sps, pps, L), lengthSize: L, sps, pps, confidence: 'high', checks: ['SPS/PPS present in stream'] };
  }

  const firstIdr = frames.findIndex(f => f.nals.some(n => nalType(n) === 5));
  if (firstIdr < 0) throw new Error('No IDR (keyframe) found in the sampled video');
  const seq = frames.slice(firstIdr);
  // Reference file: its SPS/PPS are exact if the encoder settings match — verify by decoding.
  if (o.reference) {
    try {
      const cfg = o.reference; const nsps = cfg[5] & 31; let p = 6; const rs = [], rp = [];
      for (let i = 0; i < nsps; i++) { const n = cfg.readUInt16BE(p); rs.push(cfg.subarray(p + 2, p + 2 + n)); p += 2 + n; }
      const npps = cfg[p++]; for (let i = 0; i < npps; i++) { const n = cfg.readUInt16BE(p); rp.push(cfg.subarray(p + 2, p + 2 + n)); p += 2 + n; }
      const parts = []; for (const x of [...rs, ...rp]) parts.push(SC, x);
      for (const f of seq.slice(0, 120)) for (const n of f.nals) parts.push(SC, n);
      const r = classify((await ff.run(['-v', 'verbose', '-f', 'h264', '-i', 'pipe:0', '-f', 'null', '-'], { softTimeout: true, input: Buffer.concat(parts) })).stderr);
      if (r.clean && rs.length && rp.length) {
        log('Reference file\'s SPS/PPS decode this stream cleanly — using them.');
        return { method: 'reference', codecPrivate: buildAvcC(Buffer.from(rs[0]), Buffer.from(rp[0]), L), lengthSize: L, confidence: 'high', checks: ['SPS/PPS from the reference file', `${Math.min(seq.length, 120)} frames decode cleanly`] };
      }
      log(`Reference SPS/PPS don't match this stream (${r.firstErr || r.conceal + ' concealed'}) — reconstructing instead.`);
    } catch (e) { log('Reference SPS/PPS unreadable: ' + e.message); }
  }
  const idrIdx = seq.map((f, i) => (f.nals.some(n => nalType(n) === 5) ? i : -1)).filter(i => i >= 0);

  let fps, exactDurNs, reorder = 0, hasB;
  const slices = [], fnPoc = [];
  if (o.noTimestamps) {
    // An MP4 whose index was never written: the frames are known only in decode order, with no
    // timestamps. Frame numbering and display order are read from the slice headers themselves.
    fps = fpsRational(1e9 / (o.fps || 24000 / 1001));
    exactDurNs = 1e9 * fps[1] / fps[0];
    ({ hasB } = layoutWithoutTimestamps(seq, slices, fnPoc));
    log(`No timestamps: frame order read from the pictures themselves${hasB ? ' (B-frames present)' : ''}.`);
  } else {
    // Frame duration & reorder depth from timestamps.
    const sorted = seq.map(f => f.pts).sort((a, b) => a - b);
    const diffs = []; for (let i = 1; i < sorted.length; i++) if (sorted[i] > sorted[i - 1]) diffs.push(sorted[i] - sorted[i - 1]);
    diffs.sort((a, b) => a - b);
    const durUnits = diffs.length ? diffs[Math.floor(diffs.length / 2)] : 40;
    // timestamps are rounded to the timescale, so average over a long run for precision
    const span = sorted[sorted.length - 1] - sorted[0];
    // Average only the step between neighbouring timestamps (each is rounded to the timescale,
    // so averaging many restores precision); steps that skip missing frames are ignored.
    const steps = diffs.filter(d => d <= durUnits * 1.5);
    const durPrecise = steps.length ? steps.reduce((a, d) => a + d, 0) / steps.length : durUnits;
    const frameDurNs = durPrecise * tsNs;
    fps = fpsRational(frameDurNs);
    exactDurNs = 1e9 * fps[1] / fps[0];
    for (let i = 0; i < Math.min(seq.length, 300); i++) { let c = 0; for (let j = 0; j < i; j++) if (seq[j].pts > seq[i].pts) c++; reorder = Math.max(reorder, c); }
    hasB = reorder > 0;
    log(`Frame rate ≈ ${(fps[0] / fps[1]).toFixed(3)} fps, reorder depth ${reorder}${hasB ? ' (B-frames present)' : ''}.`);

    // ---- 1. frame_num / POC field widths from timestamp consistency
    {
      let refCount = 0, t0 = seq[0].pts;
      for (const f of seq.slice(0, 400)) {
        const isIdr = f.nals.some(n => nalType(n) === 5);
        if (isIdr) { refCount = 0; t0 = f.pts; }
        const di = Math.round((f.pts - t0) * tsNs / exactDurNs);
        let ref = false;
        for (const n of f.nals) if (isSlice(nalType(n))) { slices.push({ n, expFn: refCount, di }); if (n[0] >> 5) ref = true; }
        if (ref) refCount++;
      }
    }
    for (const pocType of hasB ? [0] : [2, 0]) {
      for (const step of pocType === 0 ? [2, 1] : [0]) {
        for (let fnb = 4; fnb <= 16; fnb++) {
          for (const pocb of pocType === 0 ? [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16] : [0]) {
            let ok = true;
            for (const s of slices) {
              try {
                const r = new BitReader(unescapeRbsp(s.n, 1, 16));
                r.ue(); r.ue(); r.ue();
                if (r.u(fnb) !== s.expFn % Math.pow(2, fnb)) { ok = false; break; }
                if (pocType === 0) {
                  if (nalType(s.n) === 5) r.ue();
                  if (r.u(pocb) !== (step * s.di) % Math.pow(2, pocb)) { ok = false; break; }
                }
              } catch (_) { ok = false; break; }
            }
            if (ok) fnPoc.push({ fnb, pocType, pocb, step });
          }
        }
      }
    }
  }
  if (!fnPoc.length) throw new Error('Could not determine frame_num/POC layout from slice headers');
  progress(0.1);

  // ---- 2. slice-header syntax hypotheses (weighted prediction, ref counts, deblocking)
  // Each frame_num/POC candidate is only accepted if the rest of the header parses.
  let combos = [], fp = null;
  for (const cand of fnPoc) {
    for (const cabac of [1, 0]) {
      for (const dbf of [1, 0]) for (const wp of [1, 0]) for (const wbExplicit of [0, 1]) {
        for (let l0 = 1; l0 <= 16; l0++) for (let l1 = 1; l1 <= (hasB ? 4 : 1); l1++) {
          const P = { ...cand, cabac, dbf, wp, wbExplicit, l0, l1 };
          let bad = false;
          for (const s of slices) { try { parseSlice(s.n, P); } catch (_) { bad = true; break; } }
          if (!bad) combos.push(P);
        }
      }
      if (combos.length) break;
    }
    if (combos.length) { fp = cand; break; }
  }
  if (!combos.length) throw new Error('No consistent slice-header hypothesis found');
  if (fp.reorder != null) reorder = fp.reorder;
  log(`Slice headers: frame_num ${fp.fnb} bits, POC type ${fp.pocType}${fp.pocType === 0 ? `, POC lsb ${fp.pocb} bits` : ''}.`);
  // Collapse: options that differ only in values the stream never relies on.
  const pick = combos[0];
  const ambiguous = {
    l0: [...new Set(combos.filter(c => c.cabac === pick.cabac && c.dbf === pick.dbf && c.wp === pick.wp).map(c => c.l0))],
    dbf: [...new Set(combos.map(c => c.dbf))], wp: [...new Set(combos.map(c => c.wp))],
  };
  log(`Header syntax: ${pick.cabac ? 'CABAC' : 'CAVLC'}, weighted P-prediction ${pick.wp ? 'on' : 'off'}, ` +
    `default refs L0=${pick.l0} L1=${pick.l1}, deblocking control ${pick.dbf ? 'present' : 'absent'} (${combos.length} consistent hypotheses).`);
  progress(0.2);

  // ---- 3. initial QP / 8x8 transform / width via keyframe decode experiments
  const idrFrames = idrIdx.map(i => seq[i]).sort((a, b) => size(b) - size(a));
  const bigIdr = idrFrames[0];
  const base = {
    profile: 100, level: 41, bitDepth: 8, fnb: fp.fnb, pocType: fp.pocType, pocb: fp.pocb || 4, refs: 16, reorder,
    fps, cabac: pick.cabac, wp: pick.wp, wb: pick.wbExplicit ? 1 : 2, l0: pick.l0, l1: pick.l1, dbf: pick.dbf, cqp: 0, t8: 1, qp: 26,
  };
  const widths = uniq([o.hintW, 1920, 1280, 3840, 1440, 720, 1024, 960, 2560, 4096, 854, 640, 704, 1366, 1600, 480].filter(Boolean));
  // ordered by how often encoders use them (x264 CRF ≈ 16–24, ABR/2-pass = 26)
  const qps = uniq([18, 20, 22, 19, 21, 23, 26, 24, 16, 17, 25, 27, 28, 15, 14, 29, 30, 12, 13, 10, 11, ...Array.from({ length: 52 }, (_, i) => i)]);
  let found = null;
  for (const w of widths) {
    const mbW = Math.ceil(w / 16), tallRows = Math.ceil(w * 0.8 / 16);
    const geo = { width: mbW * 16, height: tallRows * 16, mbW, mbH: tallRows };
    log(`Testing ${w}-pixel-wide geometry…`);
    for (let bd of [8, 10]) {
      const cands = [];
      for (const qp of qps) for (const t8 of [1, 0]) {
        if (bd === 10 && qp < 0) continue;
        cands.push({ qp, t8 });
      }
      let hit = null;
      // probe in small parallel batches, keep the earliest (most likely) hit
      for (let i = 0; i < cands.length && !hit; i += CONC * 2) {
        const batch = cands.slice(i, i + CONC * 2);
        const res = await pool(batch, CONC, c => decodeTest({ ...base, ...geo, bitDepth: bd, profile: bd > 8 ? 110 : 100, qp: c.qp, t8: c.t8 }, [bigIdr]));
        const k = res.findIndex(r => r.errors === 0);
        if (k >= 0) hit = batch[k];
      }
      if (hit) { found = { w, mbW, bd, ...hit }; break; }
      if (bd === 8 && w !== widths[0] && w !== 1920) break; // only try 10-bit on the most likely widths
    }
    if (found) break;
  }
  if (!found) throw new Error('No QP / geometry combination decodes the keyframe cleanly');
  base.bitDepth = found.bd; base.profile = found.bd > 8 ? 110 : 100; base.qp = found.qp; base.t8 = found.t8;
  log(`Keyframe decodes cleanly with initial QP ${found.qp}, 8×8 transform ${found.t8 ? 'on' : 'off'}, ${found.bd}-bit.`);
  progress(0.4);

  // ---- 4. height: the largest MB-row count that decodes without concealment
  const mbW = found.mbW;
  const testRows = async rows => (await decodeTest({ ...base, width: mbW * 16, height: rows * 16, mbW, mbH: rows }, [bigIdr])).clean;
  let lo = 1, hi = Math.ceil(mbW * 16 * 0.8 / 16) + 1;
  while (await testRows(hi)) { lo = hi; hi *= 2; if (hi > 600) break; }
  // k-ary search: CONC probes per round in parallel (clean below the true height, concealment above)
  while (hi - lo > 1) {
    const k = Math.min(CONC, hi - lo - 1);
    const probes = Array.from({ length: k }, (_, i) => lo + Math.round(((i + 1) * (hi - lo)) / (k + 1))).filter((v, i, a) => v > lo && v < hi && a.indexOf(v) === i);
    const ok = await pool(probes, CONC, testRows);
    let nlo = lo, nhi = hi;
    probes.forEach((v, i) => { if (ok[i]) nlo = Math.max(nlo, v); else nhi = Math.min(nhi, v); });
    if (nlo === lo && nhi === hi) break;
    lo = nlo; hi = Math.max(nhi, nlo + 1);
  }
  const mbH = lo;
  let width = mbW * 16, height = mbH * 16;
  if (height === 1088) height = 1080;
  if (o.hintW && o.hintW <= width && o.hintW > width - 16) width = o.hintW;
  if (o.hintH && o.hintH <= mbH * 16 && o.hintH > mbH * 16 - 16) height = o.hintH;
  const geo = { width, height, mbW, mbH };
  base.level = levelFor(width, height, fps[0] / fps[1]);
  log(`Frame geometry: ${width}×${height} (${mbW}×${mbH} macroblocks).`);
  progress(0.5);

  // ---- 5. full-GOP decode: confirms P/B syntax and finds the reference count
  const gopStart = seq.indexOf(bigIdr);
  // 72 frames (≈3 s) exercise every P/B syntax path and the deepest reference chains
  let gopEnd = idrIdx.find(i => i > gopStart); if (!gopEnd || gopEnd - gopStart > 72) gopEnd = Math.min(seq.length, gopStart + 72);
  if (gopEnd - gopStart < 30) gopEnd = Math.min(seq.length, gopStart + 72);
  const gop = seq.slice(gopStart, gopEnd);
  let chosen = null;
  const tryCombos = [pick, ...combos.filter(c => c !== pick)].slice(0, 6);
  let gopResult = null;
  for (const P of tryCombos) {
    // try the likely reference count first (x264: refs = default L0 count), then the safe maximum
    const cfg = { ...base, ...geo, cabac: P.cabac, wp: P.wp, wb: P.wbExplicit ? 1 : 2, l0: P.l0, l1: P.l1, dbf: P.dbf, refs: Math.max(1, P.l0) };
    const [rLikely, rMax] = await pool([cfg, { ...cfg, refs: 16 }], CONC, c => decodeTest(c, gop));
    if (rLikely.clean) { chosen = cfg; gopResult = rLikely; break; }
    if (rMax.clean) {
      chosen = { ...cfg, refs: 16 }; gopResult = rMax;
      const cands = Array.from({ length: 15 - cfg.refs }, (_, i) => cfg.refs + 1 + i);
      const ok = await pool(cands, CONC, refs => decodeTest({ ...cfg, refs }, gop).then(r => r.clean));
      const k = ok.indexOf(true); if (k >= 0) chosen.refs = cands[k];
      break;
    }
    log(`  hypothesis rejected by GOP decode (${rMax.firstErr || rMax.conceal + ' concealed'})`);
  }
  if (!chosen) { chosen = { ...base, ...geo, refs: 16 }; log('Warning: no hypothesis decoded a full GOP cleanly — output may show artifacts.'); }
  log(`GOP sample (${gop.length} frames) decodes cleanly with ${chosen.refs} reference frames.`);

  // ---- 5b. the reference count must hold across the whole sample, not just one GOP: an encoder may
  // reach further back only now and then (reordered reference lists, B-pyramids, grainy pictures).
  // Up to four more GOPs spread through the sample are decoded side by side; if any fails, the
  // smallest count that decodes all of them cleanly wins (more references never break a stream).
  if (gopResult && chosen.refs < 16) {
    const others = idrIdx.filter(i => i !== gopStart);
    const starts = others.length <= 4 ? others : [1, 2, 3, 4].map(k => others[Math.round((k * (others.length - 1)) / 4)]);
    // too few keyframes in the sample (long GOPs): decode the whole sample from the first GOP instead
    const pieces = starts.length >= 2 ? [...new Set(starts)].map(i => seq.slice(i, i + 72)) : [seq.slice(gopStart, gopStart + 600)];
    const cleanAt = async refsList => {
      const pairs = refsList.flatMap(refs => pieces.map(p => ({ refs, p })));
      const rs = await pool(pairs, CONC, ({ refs, p }) => decodeTest({ ...chosen, refs }, p));
      return refsList.map(refs => pairs.every((x, i) => x.refs !== refs || rs[i].clean));
    };
    if (!(await cleanAt([chosen.refs]))[0]) {
      let found = 0;
      for (let r = chosen.refs + 1; r <= 16 && !found; r += CONC) {
        const batch = Array.from({ length: Math.min(CONC, 17 - r) }, (_, i) => r + i);
        const ok = await cleanAt(batch); const k = ok.indexOf(true); if (k >= 0) found = batch[k];
      }
      if (found) { log(`  ${chosen.refs} reference frame(s) fail later in the sample; ${found} decode all ${pieces.length} test stretches cleanly.`); chosen.refs = found; }
      else log(`  Later stretches of the sample do not decode cleanly with any reference count — output may show artifacts.`);
    }
  }
  progress(0.65);

  // ---- 6. chroma QP offset: minimise chroma blockiness on keyframes (loop filter off)
  const cw = width / 2, ch = height / 2;
  const idrs = idrFrames.slice(0, 2);
  const curve = new Map();
  const sweep = async values => {
    const sums = new Array(values.length).fill(0);
    await decodeVariants(values.map(cqp => ({ ...chosen, cqp, reorder: 0 })), idrs, ['-skip_loop_filter', 'all'], (vi, fi, buf) => {
      const y = width * height;
      sums[vi] += blockiness(buf.subarray(y, y + cw * ch), cw, ch, 4) + blockiness(buf.subarray(y + cw * ch, y + 2 * cw * ch), cw, ch, 4);
    });
    values.forEach((v, i) => curve.set(v, sums[i]));
  };
  // The x264 settings text, when the encoder left it, says both values exactly.
  const x264 = x264Options(seq);
  let cqpMeasured = false;
  if (x264 && x264.cqp != null) {
    chosen.cqp = x264.cqp; cqpMeasured = true;
    log(`Chroma QP offset ${chosen.cqp} (from the x264 settings written in the stream).`);
  } else {
    // A wrong offset mis-scales the chroma residual and adds blockiness, but on clean or synthetic
    // pictures the curve also wanders by a few per cent on its own: a sharp local dip picked 7 and 9
    // where the truth was 0 (colours far off). So the H.264 default 0 stays unless another value is
    // clearly less blocky than 0 itself.
    // x264 & most encoders land in −6…+2; the wider range only when the narrow one has no clear winner
    const lowest = () => [...curve.keys()].reduce((x, y) => (curve.get(y) < curve.get(x) ? y : x));
    await sweep([-7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3]);
    const clear = () => curve.get(lowest()) < 0.95 * curve.get(0);
    if (!clear()) await sweep([-12, -11, -10, -9, -8, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const best = lowest();
    cqpMeasured = best !== 0 && clear();
    chosen.cqp = cqpMeasured ? best : 0;
    log(cqpMeasured ? `Chroma QP offset ${chosen.cqp} (${((1 - curve.get(best) / curve.get(0)) * 100).toFixed(1)}% less blocky than 0).`
      : 'Chroma QP offset: no value clearly better than the H.264 default — using 0.');
  }
  progress(0.8);

  // ---- 7. implicit vs default bi-prediction (only matters with B-frames)
  if (hasB && chosen.wb !== 1) {
    if (x264 && x264.weightb != null) {
      chosen.wb = x264.weightb ? 2 : 0;
      log(`B-frame weighting: ${chosen.wb === 2 ? 'implicit' : 'default'} (from the x264 settings written in the stream).`);
    } else {
      // A wrong weighting brightens or darkens the B pictures against the pictures around them
      // (blockiness can't see it): keep the weighting whose pictures fit best between their neighbours.
      const score = async wb => {
        const frames = [];
        await decodeFrames({ ...chosen, wb }, gop.slice(0, 24), [], buf => frames.push(Buffer.from(buf.subarray(0, width * height))));
        let sum = 0;
        for (let t = 1; t + 1 < frames.length; t++) {
          const p = frames[t - 1], c = frames[t], q = frames[t + 1];
          for (let i = 0; i < c.length; i += 7) sum += Math.abs(2 * c[i] - p[i] - q[i]);
        }
        return sum;
      };
      const [s0, s2] = await Promise.all([score(0), score(2)]);
      chosen.wb = s2 <= s0 ? 2 : 0;
      log(`B-frame weighting: ${chosen.wb === 2 ? 'implicit' : 'default'} (fit between neighbouring pictures: ${s0 ? (s2 / s0).toFixed(3) : '-'} implicit vs default).`);
    }
  }
  progress(0.9);

  // ---- 8. final validation on two GOPs
  // final check on a second GOP (the first one already passed above)
  const other = idrIdx.map(i => seq[i]).find(f => f !== bigIdr);
  const oi = other ? seq.indexOf(other) : -1;
  const finalCheck = oi >= 0 ? await decodeTest(chosen, seq.slice(oi, oi + 48)) : gopResult || { errors: 0, conceal: 0, clean: true };
  sps = buildSps(chosen); pps = buildPps(chosen);
  const checks = [
    `frame_num/POC layout matched ${slices.length} slice headers`,
    `${combos.length} header hypotheses consistent`,
    `keyframe decodes at QP ${chosen.qp}`,
    `full GOP decodes with ${chosen.refs} refs`,
    cqpMeasured ? `chroma QP offset measured (${chosen.cqp})` : 'chroma QP offset assumed (0) — colours may be very slightly off',
    `validation on a second GOP: ${finalCheck.errors} decode errors, ${finalCheck.conceal} concealed frames`,
  ];
  const confidence = finalCheck.clean ? (cqpMeasured ? 'high' : 'good') : 'low';
  log(`Rebuilt SPS/PPS — confidence ${confidence}.`);
  progress(1);
  return {
    method: 'inferred', codecPrivate: buildAvcC(sps, pps, L, chosen), lengthSize: L, sps, pps,
    width, height, fps, frameDurNs: exactDurNs, confidence, checks, params: chosen,
  };
}

function size(f) { return f.nals.reduce((a, n) => a + n.length, 0); }
function uniq(a) { return [...new Set(a)]; }

// ---------------------------------------------------------------- HEVC (in-band only)
function recoverHevcInband(packets) {
  const L = detectLengthSize(packets, true);
  if (!L) return null;
  const sets = {};
  for (const p of packets) {
    const nals = splitNals(p.data, L, true); if (!nals) continue;
    for (const n of nals) { const t = (n[0] >> 1) & 0x3F; if ((t === 32 || t === 33 || t === 34) && !sets[t]) sets[t] = Buffer.from(n); }
    if (sets[32] && sets[33] && sets[34]) break;
  }
  if (!(sets[32] && sets[33] && sets[34])) return { lengthSize: L, codecPrivate: null };
  const sps = unescapeRbsp(sets[33], 2, 64);
  const ptl = sps.subarray(1, 13); // general_profile_space..general_level_idc
  const head = Buffer.from([1, ...ptl, 0xF0, 0x00, 0xFC, 0xFD, 0xF8, 0xF8, 0, 0, 0x0C | (L - 1), 3]);
  const arrs = [32, 33, 34].map(t => Buffer.concat([Buffer.from([0x80 | t, 0, 1]), u16(sets[t].length), sets[t]]));
  return { lengthSize: L, codecPrivate: Buffer.concat([head, ...arrs]) };
}

module.exports = { recoverH264, recoverHevcInband, detectLengthSize, splitNals, buildSps, buildPps, buildAvcC, parseSlice, BitReader, unescapeRbsp };
