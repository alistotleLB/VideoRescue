'use strict';
// HEVC decoder-configuration recovery (VPS/SPS/PPS) for streams whose header was lost.
//
// Order of preference:
//   1. parameter sets found inside the stream            (exact)
//   2. parameter sets from a reference file              (exact if the encoder settings match; verified)
//   3. reconstruction for x265-encoded streams           (searched + verified)
//
// x265 always writes the same values for ~20 fields (no SPS RPS sets, init_qp 26, single
// PPS, no tiles, WPP on …). The rest is found in stages:
//   slice-header syntax  → SAO, temporal MVP, weighted prediction, WPP, POC width, and the CTU
//                           row count (one WPP entry point per row; offsets must add up)
//   keyframe decodes     → CTU / min-CU size, frame size, intra TU depth, sign hiding,
//                           QP-delta depth, transform skip, bit depth
//   GOP decodes          → AMP, inter TU depth
//   image statistics     → strong intra smoothing, deblocking offsets (via drift at the next IDR)

const os = require('os');
const ff = require('./ffmpeg');
const { BitReader, unescapeRbsp, detectLengthSize, splitNals } = require('./h264');

const CONC = Math.max(2, Math.min(8, os.cpus().length - 1));
const SC = Buffer.from([0, 0, 0, 1]);
const T = n => (n[0] >> 1) & 0x3F;
const isIrap = t => t >= 16 && t <= 23;
const isIdr = t => t === 19 || t === 20;

// ------------------------------------------------------------------ writer
class BW {
  constructor() { this.bits = []; }
  u(n, v) { for (let i = n - 1; i >= 0; i--) this.bits.push(Math.floor(v / 2 ** i) & 1); }
  ue(v) { const x = v + 1, len = Math.floor(Math.log2(x)) + 1; this.u(len - 1, 0); this.u(len, x); }
  se(v) { this.ue(v > 0 ? 2 * v - 1 : -2 * v); }
  nal(h0, h1) {
    const b = this.bits.concat([1]); while (b.length % 8) b.push(0);
    const raw = []; for (let i = 0; i < b.length; i += 8) { let x = 0; for (let k = 0; k < 8; k++) x = x * 2 + b[i + k]; raw.push(x); }
    const out = [h0, h1]; let z = 0;
    for (const x of raw) { if (z >= 2 && x <= 3) { out.push(3); z = 0; } out.push(x); z = x === 0 ? z + 1 : 0; }
    return Buffer.from(out);
  }
}
function ptl(w, c) {
  const prof = c.bitDepth > 8 ? 2 : 1;
  w.u(2, 0); w.u(1, 0); w.u(5, prof);
  for (let j = 0; j < 32; j++) w.u(1, j === prof || (prof === 1 && j === 2) ? 1 : 0);
  w.u(1, 1); w.u(1, 0); w.u(1, 0); w.u(1, 1);   // progressive, !interlaced, !non-packed, frame-only
  w.u(32, 0); w.u(11, 0); w.u(1, 0);           // 43 reserved bits + inbld/reserved
  w.u(8, c.level || 153);
}
function buildVps(c) {
  const w = new BW();
  w.u(4, 0); w.u(1, 1); w.u(1, 1); w.u(6, 0); w.u(3, 0); w.u(1, 1); w.u(16, 0xFFFF);
  ptl(w, c);
  w.u(1, 1); w.ue(c.dpb - 1); w.ue(c.reorder); w.ue(0);
  w.u(6, 0); w.ue(0); w.u(1, 0); w.u(1, 0);
  return w.nal(0x40, 0x01);
}
function buildSps(c) {
  const w = new BW();
  w.u(4, 0); w.u(3, 0); w.u(1, 1);
  ptl(w, c);
  w.ue(0); w.ue(1);
  w.ue(c.codedW); w.ue(c.codedH);
  const cropR = (c.codedW - c.width) / 2, cropB = (c.codedH - c.height) / 2;
  if (cropR || cropB) { w.u(1, 1); w.ue(0); w.ue(cropR); w.ue(0); w.ue(cropB); } else w.u(1, 0);
  w.ue(c.bitDepth - 8); w.ue(c.bitDepth - 8);
  w.ue(c.pocb - 4);
  w.u(1, 1); w.ue(c.dpb - 1); w.ue(c.reorder); w.ue(0);
  const log2ctu = Math.log2(c.ctu), log2min = Math.log2(c.minCb);
  w.ue(log2min - 3); w.ue(log2ctu - log2min);
  const maxTb = Math.min(c.maxTb || 5, log2ctu);
  w.ue(0); w.ue(maxTb - 2);
  w.ue(c.tuInter); w.ue(c.tuIntra);
  w.u(1, c.scaling ? 1 : 0); if (c.scaling) w.u(1, 0);   // scaling lists: the standard default tables
  w.u(1, c.amp); w.u(1, c.sao); w.u(1, 0);
  const sets = c.stRps || [];
  w.ue(sets.length);
  sets.forEach((set, i) => {                               // explicit short-term reference picture sets
    if (i > 0) w.u(1, 0);
    w.ue(set.length); w.ue(0);
    let prev = 0; for (const d of set) { w.ue(-d - prev - 1); w.u(1, 1); prev = -d; }
  });
  w.u(1, c.lt ? 1 : 0); if (c.lt) w.ue(0);
  w.u(1, c.tmvp); w.u(1, c.strongIntra);
  w.u(1, 0); w.u(1, 0);
  return w.nal(0x42, 0x01);
}
function buildPps(c) {
  const w = new BW();
  w.ue(0); w.ue(0); w.u(1, 0); w.u(1, 0); w.u(3, 0);
  w.u(1, c.signHide); w.u(1, c.cabacInit ? 1 : 0); w.ue((c.nref || 1) - 1); w.ue((c.nref1 || c.nref || 1) - 1); w.se(c.initQp || 0);
  w.u(1, 0); w.u(1, c.tskip); w.u(1, c.cuQpDepth >= 0 ? 1 : 0); if (c.cuQpDepth >= 0) w.ue(c.cuQpDepth);
  w.se(c.cbOff || 0); w.se(c.crOff || 0); w.u(1, c.cqo ? 1 : 0); w.u(1, c.wp); w.u(1, c.wbp); w.u(1, 0); w.u(1, 0); w.u(1, c.wpp); w.u(1, c.lfAcross === 0 ? 0 : 1);
  const dbCtl = c.dbOff !== 0 || c.dbDisabled || c.dbOverride;
  w.u(1, dbCtl ? 1 : 0);
  if (dbCtl) { w.u(1, c.dbOverride ? 1 : 0); w.u(1, c.dbDisabled ? 1 : 0); if (!c.dbDisabled) { w.se(c.dbOff); w.se(c.dbOff); } }
  w.u(1, 0); w.u(1, c.listsMod ? 1 : 0); w.ue(0); w.u(1, 0); w.u(1, 0);
  return w.nal(0x44, 0x01);
}
function hvcC(vps, sps, pps, L = 4) {
  const ptlBytes = unescapeRbsp(sps, 2, 32).subarray(1, 13);
  const sp = parseSpsBasic(sps);
  const head = Buffer.from([1, ...ptlBytes, 0xF0, 0x00, 0xFC, 0xFC | 1, 0xF8 | (sp.bitDepth - 8), 0xF8 | (sp.bitDepth - 8), 0, 0, 0x0C | (L - 1), 3]);
  const arr = (t, n) => Buffer.concat([Buffer.from([0x80 | t, 0, 1, n.length >> 8, n.length & 0xFF]), n]);
  return Buffer.concat([head, arr(32, vps), arr(33, sps), arr(34, pps)]);
}
function parseSpsBasic(nal) {
  const r = new BitReader(unescapeRbsp(nal, 2, 64));
  r.u(4); const ms = r.u(3); r.u(1); r.u(8); r.u(32); r.u(32); r.u(16); r.u(8);
  if (ms > 0) { for (let i = 0; i < ms; i++) r.u(2); for (let i = ms; i < 8; i++) r.u(2); }
  r.ue(); const cf = r.ue(); if (cf === 3) r.u(1);
  const w = r.ue(), h = r.ue(); let cw = 0, ch = 0;
  if (r.u(1)) { r.ue(); cw = r.ue(); r.ue(); ch = r.ue(); }
  const bitDepth = r.ue() + 8;
  return { width: w - 2 * cw, height: h - 2 * ch, codedW: w, codedH: h, bitDepth };
}

// ------------------------------------------------------------------ slice header analysis
/** Parse a slice segment header under hypothesis P. Throws if inconsistent. */
function parseSlice(nal, P) {
  const t = T(nal);
  const r = new BitReader(unescapeRbsp(nal, 2, 2048));
  const h = { t };
  if (!r.u(1)) throw new Error('not first slice'); // x265 writes one slice per picture
  if (isIrap(t)) r.u(1);
  if (r.ue() !== 0) throw new Error('pps');
  const st = r.ue(); if (st > 2) throw new Error('slice_type'); h.st = st;
  if (isIrap(t) && st !== 2) throw new Error('irap not I');
  if (!isIdr(t)) {
    h.poc = r.u(P.pocb);
    if (r.u(1)) throw new Error('sps rps');          // no RPS in SPS → flag must be 0
    const nNeg = r.ue(), nPos = r.ue(); if (nNeg > 16 || nPos > 16) throw new Error('rps');
    h.nRefs = 0;
    for (let i = 0; i < nNeg; i++) { r.ue(); h.nRefs += r.u(1); }
    for (let i = 0; i < nPos; i++) { r.ue(); h.nRefs += r.u(1); }
    if (P.tmvp) h.tmvpOn = r.u(1);
  }
  if (P.sao) { h.saoL = r.u(1); h.saoC = r.u(1); }
  let l0 = 1, l1 = 1;
  if (st !== 2) {
    if (r.u(1)) { l0 = r.ue() + 1; if (st === 0) l1 = r.ue() + 1; }
    if (l0 > 16 || l1 > 16) throw new Error('nref');
    if (st === 0) r.u(1);                            // mvd_l1_zero
    if (h.tmvpOn) {
      let fromL0 = 1; if (st === 0) fromL0 = r.u(1);
      if ((fromL0 && l0 > 1) || (!fromL0 && l1 > 1)) { if (r.ue() > 15) throw new Error('col'); }
    }
    if ((P.wp && st === 1) || (P.wbp && st === 0)) {
      if (r.ue() > 7) throw new Error('denom'); r.se();
      const lists = st === 0 ? [l0, l1] : [l0];
      for (const n of lists) {
        const lf = [], cf = [];
        for (let i = 0; i < n; i++) lf.push(r.u(1));
        for (let i = 0; i < n; i++) cf.push(r.u(1));
        for (let i = 0; i < n; i++) {
          if (lf[i]) { r.se(); r.se(); }
          if (cf[i]) for (let j = 0; j < 2; j++) { r.se(); r.se(); }
        }
      }
    }
    if (r.ue() > 4) throw new Error('merge');
  }
  h.qpd = r.se(); if (Math.abs(h.qpd) > 40) throw new Error('qp');
  if (h.saoL || h.saoC || true) h.lfAcross = r.u(1);  // pps_loop_filter_across_slices=1 & deblocking on
  if (P.wpp) {
    h.entries = r.ue(); if (h.entries > 600) throw new Error('entries');
    if (h.entries) { const len = r.ue() + 1; if (len > 32) throw new Error('offlen'); h.offsets = []; for (let i = 0; i < h.entries; i++) h.offsets.push(r.u(len) + 1); }
  }
  // byte_alignment(): a one bit, then zeros
  if (r.u(1) !== 1) throw new Error('align1');
  while (r.p & 7) if (r.u(1) !== 0) throw new Error('align0');
  h.hdrBytes = r.p / 8;
  if (h.offsets) {
    const sum = h.offsets.reduce((a, b) => a + b, 0);
    const dataLen = nal.length - 2 - h.hdrBytes;      // escaped length (offsets count escaped bytes)
    if (sum >= dataLen || dataLen - sum > (sum / h.entries) * 8 + 4096) throw new Error('offsets');
  }
  return h;
}

// ------------------------------------------------------------------ decode experiments
function annexB(c, frames) {
  const parts = [SC, buildVps(c), SC, buildSps(c), SC, buildPps(c)];
  for (const f of frames) for (const n of f.nals) parts.push(SC, n);
  return Buffer.concat(parts);
}
function classify(stderr) {
  let errors = 0, conceal = 0, first = '';
  for (const l of stderr.split(/\r?\n/)) {
    if (/Could not find ref with POC|Error constructing the frame RPS|Skipping (RASL|invalid undecodable)/.test(l)) continue;   // normal when decoding starts mid-stream
    if (!l.trim() || /Stream #|Input #|Output #|Duration|encoder|Metadata|frame=|video:|Press|built with|configuration|lib[a-z]+ +\d|hevc @.*Skipping|Statistics|packets read|frames decoded|decode errors/.test(l)) continue;
    if (/conceal/i.test(l)) conceal++;
    else if (/error|invalid|overread|Could not find ref|out of range|exceed|corrupt|negative|PPS id|SPS|truncated|missing|wrong/i.test(l)) { errors++; if (!first) first = l.trim(); }
  }
  return { errors, conceal, clean: !errors && !conceal, first };
}
async function decodeTest(c, frames) {
  const r = await ff.run(['-v', 'error', '-threads', '1', '-f', 'hevc', '-i', 'pipe:0', '-f', 'null', '-'], { softTimeout: true, input: annexB(c, frames), timeoutMs: 120000 });
  return classify(r.stderr);
}
async function decodeFrames(c, frames, extra, fn) {
  const pix = c.bitDepth > 8 ? 'yuv420p10le' : 'yuv420p', bpp = c.bitDepth > 8 ? 2 : 1;
  const fsz = c.width * c.height * 3 / 2 * bpp;
  let acc = Buffer.alloc(0), k = 0;
  await ff.run(['-v', 'error', ...extra, '-f', 'hevc', '-i', 'pipe:0', '-vsync', '0', '-f', 'rawvideo', '-pix_fmt', pix, 'pipe:1'], {
    softTimeout: true, input: annexB(c, frames), timeoutMs: 180000,
    onStdout: ch => { acc = acc.length ? Buffer.concat([acc, ch]) : ch; while (acc.length >= fsz) { fn(k++, acc.subarray(0, fsz), bpp); acc = acc.subarray(fsz); } if (acc.length) acc = Buffer.from(acc); },
  });
}
/**
 * Decode to a small 8-bit gray picture sequence (nearest-neighbour scaled, so exact zeros survive).
 * ffmpeg's HEVC decoder rarely reports errors for a wrong configuration; instead it stops early and
 * leaves the rest of the first picture at luma 0, which real video never contains (black is 16).
 */
async function grayFrames(c, frames, max = 1) {
  const W = Math.max(64, Math.round(c.width / 4)), H = Math.max(36, Math.round(c.height / 4));
  const r = await ff.run(['-v', 'error', '-threads', '1', '-f', 'hevc', '-i', 'pipe:0', '-vsync', '0', '-vf', `scale=${W}:${H}:flags=neighbor,format=gray`,
    '-frames:v', String(max), '-f', 'rawvideo', 'pipe:1'], { softTimeout: true, input: annexB(c, frames), wantStdout: true, timeoutMs: 120000 });
  const fsz = W * H, out = [];
  for (let k = 0; k + fsz <= (r.stdout || Buffer.alloc(0)).length; k += fsz) out.push(r.stdout.subarray(k, k + fsz));
  return { frames: out, W, H, errors: classify(r.stderr).errors };
}
const zeroFrac = g => { let z = 0; for (let i = 0; i < g.length; i++) if (g[i] === 0) z++; return z / g.length; };
async function keyframeOk(c, frame) {
  const g = await grayFrames(c, [frame], 1);
  if (!g.frames.length) return { ok: false, zf: 1 };
  const zf = zeroFrac(g.frames[0]);
  return { ok: g.errors === 0 && zf < 0.004, zf };
}
/** Mean absolute change between consecutive pictures: garbage from a wrong configuration jumps around. */
async function temporalScore(c, frames) {
  const g = await grayFrames(c, frames, frames.length);
  if (g.frames.length < Math.min(frames.length, 6)) return Infinity;
  let s = 0;
  for (let k = 1; k < g.frames.length; k++) { const a = g.frames[k - 1], b = g.frames[k]; let d = 0; for (let i = 0; i < a.length; i += 3) d += Math.abs(a[i] - b[i]); s += d / (a.length / 3); }
  return s / (g.frames.length - 1) + 50 * zeroFrac(g.frames[0]);
}

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}
function lumaAt(buf, bpp, i) { return bpp === 2 ? buf.readUInt16LE(i * 2) / 4 : buf[i]; }

// ------------------------------------------------------------------ recovery
/**
 * @param packets decode-order packets [{pts, key, data}]
 * @param o {timescaleNs, hintW, hintH, log, progress, reference: hvcC Buffer}
 */
async function recoverHevc(packets, o = {}) {
  const log = o.log || (() => {}), progress = o.progress || (() => {});
  const L = detectLengthSize(packets, true);
  if (!L) throw new Error('Video packets are not length-prefixed HEVC');
  const frames = [];
  for (const p of packets) { const nals = splitNals(p.data, L, true); if (nals) frames.push({ pts: p.pts, key: p.key, nals }); }
  // 1. in-band parameter sets
  const sets = {};
  for (const f of frames) for (const n of f.nals) { const t = T(n); if ((t === 32 || t === 33 || t === 34) && !sets[t]) sets[t] = Buffer.from(n); }
  if (sets[32] && sets[33] && sets[34]) {
    log('Found VPS/SPS/PPS inside the video stream — using them directly.');
    const sp = parseSpsBasic(sets[33]);
    return { method: 'in-band', codecPrivate: hvcC(sets[32], sets[33], sets[34], L), width: sp.width, height: sp.height, confidence: 'high', checks: ['parameter sets present in stream'] };
  }
  // start at any random-access picture: IDR, or CRA/BLA (x265 uses open GOPs by default)
  const isKeyPic = n => { const t = T(n); return t >= 16 && t <= 21; };
  const first = frames.findIndex(f => f.nals.some(isKeyPic));
  if (first < 0) throw new Error('No keyframe (IDR/CRA) in the sampled HEVC video');
  const seq = frames.slice(first);
  const idrIdx = seq.map((f, i) => (f.nals.some(isKeyPic) ? i : -1)).filter(i => i >= 0);
  const idrs = idrIdx.map(i => seq[i]).sort((a, b) => size(b) - size(a));
  const bigIdr = idrs[0];
  const gopStart = seq.indexOf(bigIdr);
  let gopEnd = idrIdx.find(i => i > gopStart); if (!gopEnd || gopEnd - gopStart > 72) gopEnd = Math.min(seq.length, gopStart + 72);
  const gop = seq.slice(gopStart, gopEnd);
  // timing → reorder depth, frame duration
  let reorder = 0;
  for (let i = 0; i < Math.min(seq.length, 300); i++) { let c = 0; for (let j = 0; j < i; j++) if (seq[j].pts > seq[i].pts) c++; reorder = Math.max(reorder, c); }

  // 2. reference parameter sets
  if (o.reference) {
    const ref = parseHvcC(o.reference);
    if (ref) {
      const r = await rawDecode(ref, gop);
      if (r.clean) {
        log('Reference file\'s VPS/SPS/PPS decode this stream cleanly — using them.');
        const sp = parseSpsBasic(ref.sps);
        return { method: 'reference', codecPrivate: hvcC(ref.vps, ref.sps, ref.pps, L), width: sp.width, height: sp.height, confidence: 'high', checks: ['parameter sets from the reference file', `GOP of ${gop.length} frames decodes cleanly`] };
      }
      log(`Reference parameter sets don't match this stream (${r.first || r.conceal + ' concealed'}) — reconstructing instead.`);
    }
  }

  // 3. x265-style reconstruction
  const slices = [];
  for (const f of seq.slice(0, 300)) for (const n of f.nals) if (T(n) <= 21) slices.push(n);
  const hyps = [];
  for (const pocb of [8, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15, 16]) for (const wpp of [1, 0]) for (const sao of [1, 0]) for (const tmvp of [1, 0]) for (const wp of [1, 0]) for (const wbp of [0, 1]) {
    const P = { pocb, wpp, sao, tmvp, wp, wbp };
    let entries = null, ok = true;
    for (const n of slices) {
      try { const h = parseSlice(n, P); if (wpp) { if (entries === null) entries = h.entries; else if (h.entries !== entries) { ok = false; break; } } }
      catch (_) { ok = false; break; }
    }
    if (ok) hyps.push({ ...P, rows: wpp ? entries + 1 : null });
  }
  if (!hyps.length) throw new Error('Slice headers do not match an x265-style HEVC stream; a reference file from the same encoder is needed');
  const H = hyps[0];
  log(`Slice headers: POC lsb ${H.pocb} bits, SAO ${H.sao ? 'on' : 'off'}, temporal MVP ${H.tmvp ? 'on' : 'off'}, weighted P ${H.wp ? 'on' : 'off'}, WPP ${H.wpp ? `on (${H.rows} CTU rows)` : 'off'} — ${hyps.length} consistent hypotheses.`);
  // no timestamps (e.g. MP4 without its index): derive the reorder depth from the picture order counts
  if (seq.some(f => f.pts == null)) {
    const max = 2 ** H.pocb; let period = 0, prevMsb = 0, prevLsb = 0;
    for (const f of seq) {
      const n = f.nals.find(x => T(x) <= 21); if (!n) { f.pts = period * 1e7; continue; }
      const t = T(n), tid = (n[1] & 7) - 1;
      if (isIdr(t)) { period++; prevMsb = 0; prevLsb = 0; f.pts = period * 1e7; continue; }
      let lsb = 0; try { lsb = parseSlice(n, H).poc; } catch (_) { /* keep 0 */ }
      let msb = prevMsb;
      if (lsb < prevLsb && prevLsb - lsb >= max / 2) msb += max; else if (lsb > prevLsb && lsb - prevLsb > max / 2) msb -= max;
      if (tid === 0 && !(t >= 6 && t <= 9) && !(t <= 14 && t % 2 === 0)) { prevMsb = msb; prevLsb = lsb; }
      f.pts = period * 1e7 + msb + lsb;
    }
    reorder = 0;
    for (let i = 0; i < Math.min(seq.length, 300); i++) { let c = 0; for (let j = 0; j < i; j++) if (seq[j].pts > seq[i].pts) c++; reorder = Math.max(reorder, c); }
    log(`Frame reordering depth from picture order counts: ${reorder}.`);
  }
  progress(0.15);

  // geometry candidates from CTU rows
  const commonH = [1080, 2160, 720, 800, 1040, 816, 1440, 960, 1600, 1608, 1036, 804, 1920, 576, 540, 480, 1200, 1556, 2076, 1744];
  const widthsFor = h => uniq([o.hintW, ...{ 2160: [3840, 4096], 1080: [1920, 1440], 720: [1280, 960], 1440: [2560, 1920], 576: [720, 1024], 480: [720, 640, 854], 540: [960] }[h] || [], 1920, 3840, 1280].filter(Boolean));
  const geos = [];
  for (const ctu of [64, 32, 16]) {
    for (const hh of uniq([o.hintH, ...commonH].filter(Boolean))) {
      if (H.rows && Math.ceil(hh / ctu) !== H.rows) continue;
      for (const minCb of ctu === 32 ? [8, 16] : [8]) {
        const codedH = Math.ceil(hh / minCb) * minCb;
        for (const ww of widthsFor(hh)) geos.push({ ctu, minCb, height: hh, width: ww, codedH, codedW: Math.ceil(ww / minCb) * minCb });
      }
    }
  }
  if (!geos.length) throw new Error(`No common frame size matches ${H.rows} CTU rows`);
  // most likely sizes first (filename hint, then how common the height is), larger CTUs before smaller
  const rank = h => (h === o.hintH ? -1 : commonH.indexOf(h));
  geos.sort((a, b) => rank(a.height) - rank(b.height) || b.ctu - a.ctu);
  const base = { level: 153, dpb: Math.max(6, reorder + 2), reorder, pocb: H.pocb, sao: H.sao, tmvp: H.tmvp, wp: H.wp, wbp: H.wbp, wpp: H.wpp,
    amp: 0, tuInter: 0, tuIntra: 0, signHide: 1, cuQpDepth: 1, tskip: 0, strongIntra: 1, dbOff: 0, dbDisabled: 0, bitDepth: 10 };

  // keyframe search: ordered by how x265 presets/options are usually set
  const cands = [];
  for (const g of geos.slice(0, 12)) for (const bitDepth of [10, 8]) for (const cuQpDepth of uniq([g.ctu === 64 ? 1 : 0, 0, 1, 2, 3]).filter(d => d <= Math.log2(g.ctu / 8))) for (const tuIntra of [0, 1, 2, 3]) for (const signHide of [1, 0]) for (const tskip of [0, 1])
    cands.push({ ...base, ...g, bitDepth, cuQpDepth, tuIntra, signHide, tskip });
  let hit = null; let tried = 0;
  for (let i = 0; i < cands.length && !hit && tried < 1500; i += CONC * 2) {
    const batch = cands.slice(i, i + CONC * 2); tried += batch.length;
    const res = await pool(batch, CONC, c => keyframeOk(c, bigIdr));
    const k = res.findIndex(r => r.ok); if (k >= 0) hit = batch[k];
    progress(0.15 + 0.4 * Math.min(1, i / Math.min(cands.length, 1500)));
  }
  if (!hit) throw new Error('No HEVC configuration decodes the keyframe completely (tried ' + tried + ')');
  // bit depth only changes a few syntax elements; when both decode, keep the one whose motion is coherent
  let chosen = hit;
  const other = { ...hit, bitDepth: hit.bitDepth === 10 ? 8 : 10 };
  if ((await keyframeOk(other, bigIdr)).ok) {
    const span = gop.slice(0, 24);
    const [a, b] = await Promise.all([temporalScore(hit, span), temporalScore(other, span)]);
    if (b < a * 0.97) chosen = other;
  }
  log(`Keyframe decodes completely: ${chosen.width}×${chosen.height}, CTU ${chosen.ctu}, ${chosen.bitDepth}-bit, intra TU depth ${chosen.tuIntra}, sign hiding ${chosen.signHide ? 'on' : 'off'}, QP-delta depth ${chosen.cuQpDepth} (${tried} configurations tried).`);
  progress(0.6);

  // inter-frame syntax: AMP and inter TU depth (plus the other slice-header hypotheses), judged by coherence
  const inter = [];
  for (const h of hyps.slice(0, 2)) for (const amp of [0, 1]) for (const tuInter of [0, 1, 2, 3]) inter.push({ ...chosen, ...h, amp, tuInter });
  const span = gop.slice(0, 24);
  const scores = await pool(inter, CONC, c => temporalScore(c, span));
  let bi = 0; scores.forEach((v, i) => { if (v < scores[bi]) bi = i; });
  const ranked = [...scores].sort((a, b) => a - b);
  const gopOk = ranked[0] < Infinity && (ranked.length < 2 || ranked[1] > ranked[0] * 1.02) ? inter[bi] : null;
  chosen = inter[bi];
  log(`Inter frames: AMP ${chosen.amp ? 'on' : 'off'}, inter TU depth ${chosen.tuInter} — ${gopOk ? 'clearly the most coherent motion' : 'no clear winner'} (score ${ranked[0].toFixed(2)} vs ${ranked[1] ? ranked[1].toFixed(2) : '-'}).`);
  progress(0.8);

  // pixel-only settings: strong intra smoothing + deblocking offsets, judged by drift into the next keyframe
  const nextIdr = idrIdx.find(i => i > gopStart);
  let pixelNote = 'strong intra smoothing / deblocking assumed at x265 defaults';
  if (nextIdr && nextIdr - gopStart <= 300) {
    const spanK = seq.slice(gopStart, nextIdr + 1);
    const variants = [];
    for (const strongIntra of [1, 0]) for (const dbOff of [0, -1, -2, 1]) variants.push({ ...chosen, strongIntra, dbOff });
    const jumps = await pool(variants, CONC, async c => {
      const g = await grayFrames(c, spanK, spanK.length);
      const f = g.frames; if (f.length < 4) return Infinity;
      const d = (a, b) => { let x = 0; for (let i = 0; i < a.length; i += 2) x += Math.abs(a[i] - b[i]); return x / (a.length / 2); };
      let typ = 0; for (let k = 1; k < f.length - 1; k++) typ += d(f[k - 1], f[k]); typ /= Math.max(1, f.length - 2);
      return d(f[f.length - 2], f[f.length - 1]) / Math.max(0.05, typ);
    });
    // strong intra smoothing shows up clearly; deblocking offsets only faintly (and matter little)
    const best = si => Math.min(...variants.map((v, i) => (v.strongIntra === si ? jumps[i] : Infinity)));
    const b1 = best(1), b0 = best(0);
    if (Math.max(b1, b0) > Math.min(b1, b0) * 1.03) {
      const si = b0 < b1 ? 0 : 1;
      let bj = -1, j0 = -1;
      variants.forEach((v, i) => { if (v.strongIntra !== si) return; if (bj < 0 || jumps[i] < jumps[bj]) bj = i; if (v.dbOff === 0) j0 = i; });
      // deblocking offsets barely change the picture statistics: only accept a clear winner
      const db = jumps[bj] < jumps[j0] * 0.99 ? variants[bj].dbOff : 0;
      chosen = { ...variants[j0], dbOff: db };
      pixelNote = `strong intra smoothing ${si ? 'on' : 'off'} (measured)` + (db ? `, deblocking offset ${db} (measured)` : ', deblocking offsets assumed at the x265 default (0)');
    }
  }
  log(pixelNote.charAt(0).toUpperCase() + pixelNote.slice(1) + '.');
  const final = { clean: (await keyframeOk(chosen, bigIdr)).ok };
  progress(1);
  const vps = buildVps(chosen), sps = buildSps(chosen), pps = buildPps(chosen);
  return {
    method: 'inferred', codecPrivate: hvcC(vps, sps, pps, L), width: chosen.width, height: chosen.height,
    confidence: final.clean ? (pixelNote.includes('measured') && !pixelNote.includes('assumed') ? 'high' : 'good') : 'low',
    checks: [`slice headers consistent (${slices.length} slices)`, `keyframe decodes completely at ${chosen.width}×${chosen.height}`, gopOk ? 'inter-frame settings: clearly the most coherent motion' : 'inter-frame settings: no clear winner (errors possible)', pixelNote],
    params: { codec: 'HEVC', width: chosen.width, height: chosen.height, profile: chosen.bitDepth > 8 ? 'Main 10' : 'Main', bitDepth: chosen.bitDepth, ctu: chosen.ctu, minCb: chosen.minCb,
      sao: !!chosen.sao, amp: !!chosen.amp, tmvp: !!chosen.tmvp, wpp: !!chosen.wpp, signHiding: !!chosen.signHide, strongIntraSmoothing: !!chosen.strongIntra,
      tuIntraDepth: chosen.tuIntra, tuInterDepth: chosen.tuInter, qpDeltaDepth: chosen.cuQpDepth, deblockOffset: chosen.dbOff, weightedP: !!chosen.wp, weightedB: !!chosen.wbp, pocLsbBits: chosen.pocb, reorder },
  };
}

function parseHvcC(cfg) {
  try {
    const n = cfg[22]; let p = 23; const s = {};
    for (let i = 0; i < n; i++) { const t = cfg[p] & 0x3F, c = cfg.readUInt16BE(p + 1); p += 3; for (let k = 0; k < c; k++) { const len = cfg.readUInt16BE(p); if (!s[t]) s[t] = cfg.subarray(p + 2, p + 2 + len); p += 2 + len; } }
    return s[32] && s[33] && s[34] ? { vps: Buffer.from(s[32]), sps: Buffer.from(s[33]), pps: Buffer.from(s[34]) } : null;
  } catch (_) { return null; }
}
async function rawDecode(sets, frames) {
  const parts = [SC, sets.vps, SC, sets.sps, SC, sets.pps]; for (const f of frames) for (const n of f.nals) parts.push(SC, n);
  const r = await ff.run(['-v', 'error', '-f', 'hevc', '-i', 'pipe:0', '-f', 'null', '-'], { softTimeout: true, input: Buffer.concat(parts) });
  return classify(r.stderr);
}
/** Mean luma change into the next IDR relative to the change between ordinary neighbours. */
async function idrJump(c, span) {
  const lum = [];
  const n = c.width * c.height;
  await decodeFrames(c, span, [], (k, buf, bpp) => {
    // subsample luma for speed
    const s = []; for (let i = 0; i < n; i += 97) s.push(lumaAt(buf, bpp, i)); lum.push(s);
  });
  if (lum.length < 4) return Infinity;
  const d = (a, b) => { let x = 0; for (let i = 0; i < a.length; i++) x += Math.abs(a[i] - b[i]); return x / a.length; };
  // last decoded frame is the IDR (display order ≈ decode order at GOP end)
  const jump = d(lum[lum.length - 2], lum[lum.length - 1]);
  let typical = 0; for (let i = 1; i < lum.length - 1; i++) typical += d(lum[i - 1], lum[i]); typical /= Math.max(1, lum.length - 2);
  return jump / Math.max(0.01, typical);
}
function roughness(buf, bpp, w, h) {
  let s = 0, n = 0;
  for (let y = 0; y < h - 1; y += 3) for (let x = 0; x < w - 1; x += 3) {
    const i = y * w + x; s += Math.abs(lumaAt(buf, bpp, i) - lumaAt(buf, bpp, i + 1)) + Math.abs(lumaAt(buf, bpp, i) - lumaAt(buf, bpp, i + w)); n++;
  }
  return s / n;
}
const size = f => f.nals.reduce((a, n) => a + n.length, 0);
const uniq = a => [...new Set(a)];

module.exports = { _t: { grayFrames: (...a) => grayFrames(...a), decodeTest: (...a) => decodeTest(...a), decodeFrames: (...a) => decodeFrames(...a), annexB: (...a) => annexB(...a) }, recoverHevc, buildVps, buildSps, buildPps, hvcC, parseSlice, parseHvcC };
