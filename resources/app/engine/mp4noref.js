'use strict';
// MP4 / MOV rebuild WITHOUT a reference clip.
//
// Typical case: an unfinished download. The media data (mdat) is mostly there, but the index
// (moov) at the end of the file is missing or only partly downloaded. Without the index we lose
// where every frame starts, the timing and the codec settings. This module gets them back:
//
//   1. Salvage whatever index tables survived (sample sizes / chunk offsets / samples-per-chunk).
//      Download managers fetch in pieces, so the end of the moov (usually the audio track's
//      tables) is often present even when the start (video settings) is not.
//   2. With the audio map, everything between two audio chunks is video: each gap is tiled
//      exactly by length-prefixed NAL units, which also proves the audio sample count of every
//      chunk. Without any tables the media data is walked by NAL structure alone.
//   3. The video decoder settings are reconstructed (HEVC: hevc.recoverHevc).
//   4. Timing: picture order counts give display order; the audio clock (sample counts) gives the
//      frame rate and re-anchors the video after every hole, so sound stays in sync.
//   5. Audio format: identified by test-decoding (AAC / AC-3 / E-AC-3); the sample rate is the
//      one that makes the video frame rate a standard one.
//   6. A Matroska stream is generated and remuxed by ffmpeg (stream copy) into the final file.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { makeGapTest } = require('./scan');
const E = require('./ebml');
const { ID } = E;
const { HeaderReader } = require('./io');
const { buildHeader } = require('./mkv');
const mp4 = require('./mp4');
const ff = require('./ffmpeg');
const hevc = require('./hevc');
const { BitReader, unescapeRbsp } = require('./h264');

const STD_FPS = [23.976, 24, 25, 29.97, 30, 47.952, 48, 50, 59.94, 60, 119.88, 120];
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const EOS_HEVC = Buffer.from([0, 0, 0, 2, 0x48, 0x01]);   // end-of-sequence NAL unit
const sleep0 = () => new Promise(r => setImmediate(r));

// ------------------------------------------------------------------ 1. salvage index tables
const TABLES = {
  stsz: (b, p, size) => { const ss = b.readUInt32BE(p + 12), c = b.readUInt32BE(p + 16); return (ss === 0 ? size === 20 + 4 * c : size === 20) && { sampleSize: ss, count: c }; },
  stco: (b, p, size) => { const c = b.readUInt32BE(p + 12); return size === 16 + 4 * c && { count: c }; },
  co64: (b, p, size) => { const c = b.readUInt32BE(p + 12); return size === 16 + 8 * c && { count: c }; },
  stsc: (b, p, size) => { const c = b.readUInt32BE(p + 12); return size === 16 + 12 * c && { count: c }; },
  stts: (b, p, size) => { const c = b.readUInt32BE(p + 12); return size === 16 + 8 * c && { count: c }; },
  ctts: (b, p, size) => { const c = b.readUInt32BE(p + 12); return size === 16 + 8 * c && { count: c }; },
  stss: (b, p, size) => { const c = b.readUInt32BE(p + 12); return size === 16 + 4 * c && { count: c }; },
};

/** Find complete stbl tables in buf (file offset base). */
function findTables(buf, base) {
  const found = [];
  for (const type of Object.keys(TABLES)) {
    const tag = Buffer.from(type, 'latin1');
    let i = buf.indexOf(tag, 4);
    while (i >= 0) {
      const p = i - 4;
      if (p + 16 <= buf.length) {
        const size = buf.readUInt32BE(p);
        if (size >= 16 && p + size <= buf.length && buf.readUInt32BE(p + 8) === 0) {
          const ok = TABLES[type](buf, p, size);
          if (ok) found.push({ type, pos: p, end: p + size, filePos: base + p, ...ok });
        }
      }
      i = buf.indexOf(tag, i + 1);
    }
  }
  return found.sort((a, b) => a.pos - b.pos);
}

/** The tail of a samples-per-chunk table whose start was lost: 12-byte entries ending exactly at `end`. */
function partialStsc(buf, end) {
  const ents = []; let p = end, prev = Infinity;
  while (p - 12 >= 0) {
    const first = buf.readUInt32BE(p - 12), spc = buf.readUInt32BE(p - 8), id = buf.readUInt32BE(p - 4);
    if (first < 1 || first >= prev || spc < 1 || spc > 100000 || id < 1 || id > 16) break;
    ents.unshift({ first, spc }); prev = first; p -= 12;
  }
  return ents.length >= 2 ? ents : null;
}

function salvageTables(file, from, to, log) {
  const len = Math.min(to - from, 768 << 20);
  if (len < 64) return [];
  const start = to - len;
  const buf = Buffer.allocUnsafe(len);
  const fd = fs.openSync(file, 'r');
  let fileSize;
  try { fs.readSync(fd, buf, 0, len, start); fileSize = fs.fstatSync(fd).size; } finally { fs.closeSync(fd); }
  const t = findTables(buf, start);
  const tracks = [];
  for (const sz of t.filter(x => x.type === 'stsz')) {
    // stbl order: stts, ctts, stss, stsc, stsz, stco/co64
    const co = t.find(x => (x.type === 'stco' || x.type === 'co64') && x.pos >= sz.end && x.pos - sz.end < 64);
    if (!co) continue;
    if (sz.sampleSize && sz.sampleSize * sz.count > fileSize) continue;   // a damaged count: more samples than the file can hold
    const sizes = new Uint32Array(sz.count);
    if (sz.sampleSize) sizes.fill(sz.sampleSize); else for (let i = 0; i < sz.count; i++) sizes[i] = buf.readUInt32BE(sz.pos + 20 + 4 * i);
    const offsets = new Array(co.count);
    for (let i = 0; i < co.count; i++) offsets[i] = co.type === 'co64' ? Number(buf.readBigUInt64BE(co.pos + 16 + 8 * i)) : buf.readUInt32BE(co.pos + 16 + 4 * i);
    let stsc = null, stscPartial = false;
    const full = t.find(x => x.type === 'stsc' && x.end === sz.pos);
    if (full) { stsc = []; for (let i = 0; i < full.count; i++) stsc.push({ first: buf.readUInt32BE(full.pos + 16 + 12 * i), spc: buf.readUInt32BE(full.pos + 20 + 12 * i) }); }
    else { stsc = partialStsc(buf, sz.pos); stscPartial = !!stsc; }
    const stscPos = full ? full.pos : null;
    const stts = stscPos != null ? t.find(x => x.type === 'stts' && x.end <= stscPos && stscPos - x.end < 4 << 20) : null;
    let deltas = null;
    if (stts) { deltas = []; for (let i = 0; i < stts.count; i++) deltas.push({ n: buf.readUInt32BE(stts.pos + 16 + 8 * i), d: buf.readUInt32BE(stts.pos + 20 + 8 * i) }); }
    tracks.push({ sizes, offsets, stsc, stscPartial, deltas, tablesAt: sz.filePos });
    log(`Surviving index tables: ${sz.count.toLocaleString()} sample sizes, ${co.count.toLocaleString()} chunk offsets` +
      (stsc ? `, samples-per-chunk table ${stscPartial ? `(partial: from chunk ${stsc[0].first.toLocaleString()})` : '(complete)'}` : ', no samples-per-chunk table') + '.');
  }
  return tracks;
}

// ------------------------------------------------------------------ video codecs without a configuration
const hT = n => (n[0] >> 1) & 0x3F;
function genericVc(codec) {
  if (codec === 'hevc') {
    return {
      codec: 'hevc', L: 4, hdrLen: 2,
      plausibleFirstSlice: n => {
        try {
          const t = hT(n); const r = new BitReader(unescapeRbsp(n, 2, 24));
          if (!r.u(1)) return false; if (t >= 16 && t <= 23) r.u(1);
          if (r.ue() > 63) return false; const st = r.ue(); if (st > 2) return false;
          return !(t >= 16 && t <= 21 && st !== 2);
        } catch (_) { return false; }
      },
      validType: (h, h2) => (h & 0x80) === 0 && (((h & 1) << 5) | (h2 >> 3)) === 0 && (h2 & 7) !== 0 && ((hT([h]) <= 21 && (hT([h]) < 10 || hT([h]) >= 16)) || (hT([h]) >= 32 && hT([h]) <= 40)),
      isSlice: n => hT(n) <= 21,
      startsAU: (n, has) => { const t = hT(n); if (t === 35) return true; if (!has) return false; if ([32, 33, 34, 39].includes(t)) return true; return t <= 21 && (n[2] & 0x80) !== 0; },
      isKey: types => types.some(t => t >= 16 && t <= 21),
    };
  }
  return {
    codec: 'h264', L: 4, hdrLen: 1,
    plausibleFirstSlice: n => {
      try { const t = n[0] & 31; if (t === 5 && (n[0] >> 5) === 0) return false; const r = new BitReader(unescapeRbsp(n, 1, 24)); if (r.ue() !== 0) return false; const st = r.ue(); if (st > 9) return false; if (t === 5 && st % 5 !== 2 && st % 5 !== 4) return false; return r.ue() < 256; } catch (_) { return false; }
    },
    validType: h => (h & 0x80) === 0 && [1, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 19, 20].includes(h & 31),
    isSlice: n => { const t = n[0] & 31; return t === 1 || t === 5; },
    startsAU: (n, has) => { const t = n[0] & 31; if (t === 9) return true; if (!has) return false; if ([6, 7, 8].includes(t)) return true; return (t === 1 || t === 5) && (n[1] & 0x80) !== 0; },
    isKey: types => types.includes(5),
  };
}

/**
 * Split [a,b) into access units. ok = the region is tiled exactly by NAL units.
 * Returns complete AUs before any failure.
 */
function tileRegion(hr, a, b, vc, inGap, maxNal = 256 << 20) {
  const aus = []; let cur = null; let p = a; const L = vc.L;
  let ok = true;
  while (p < b) {
    if (p + L + vc.hdrLen > b) { ok = false; break; }
    const h = hr.get(p, L + 2);
    let len = 0; for (let i = 0; i < L; i++) len = len * 256 + h[i];
    if (len < vc.hdrLen + 1 || len > maxNal || p + L + len > b || !vc.validType(h[L], h[L + 1])) { ok = false; break; }
    if (inGap(p, p + L + len)) { ok = false; break; }
    if (hr.get(p + L + len - 1, 1)[0] === 0) { ok = false; break; }
    const nal = Buffer.from(hr.get(p + L, Math.min(len, 64)));
    if (!cur || vc.startsAU(nal, cur.hasSlice)) { if (cur) { if (!cur.hasSlice) { ok = false; break; } aus.push(cur); } cur = { pos: p, size: 0, types: [], hasSlice: false, fsp: -1 }; }
    if (vc.isSlice(nal) && !cur.hasSlice) {
      if (!vc.plausibleFirstSlice(nal)) { ok = false; cur = null; break; }
      cur.hasSlice = true; cur.fsp = p + L;
    }
    cur.size += L + len; cur.types.push(vc.codec === 'h264' ? nal[0] & 31 : hT(nal));
    p += L + len;
  }
  if (ok && cur && cur.hasSlice) aus.push(cur);
  if (ok && cur && !cur.hasSlice) ok = false;
  return { aus, ok, end: p };
}

function detectCodec(hr, a, b, inGap) {
  let best = null;
  for (const c of ['hevc', 'h264']) {
    const vc = genericVc(c);
    const r = tileRegion(hr, a, Math.min(b, a + (8 << 20)), vc, inGap);
    const n = r.aus.length + (r.ok ? 1 : 0);
    if (!best || n > best.n) best = { codec: c, n };
  }
  return best && best.n > 0 ? best.codec : null;
}

// ------------------------------------------------------------------ 2. map audio chunks + tile the video between them
async function mapWithAudio(file, tr, mdat, vc, inGap, { log, onProgress, signal }) {
  const hr = new HeaderReader(file, { block: 4096 });
  try {
    const nC = tr.offsets.length, nS = tr.sizes.length;
    const spcKnown = new Int32Array(nC).fill(-1);
    let K0 = nC;
    if (tr.stsc && tr.stsc.length) {
      K0 = tr.stsc[0].first - 1;
      for (let e = 0; e < tr.stsc.length; e++) {
        const a = tr.stsc[e].first - 1, b = e + 1 < tr.stsc.length ? tr.stsc[e + 1].first - 1 : nC;
        for (let k = a; k < Math.min(b, nC); k++) spcKnown[k] = tr.stsc[e].spc;
      }
    }
    // sample index at chunk K0, from the end of the table
    let known = 0; for (let k = K0; k < nC; k++) known += Math.max(0, spcKnown[k]);
    const S0 = nS - known;
    const spcVals = [...new Set([...spcKnown].filter(v => v > 0))];
    const maxSpc = Math.max(4, ...spcVals) + 2;
    const chunks = new Array(nC);
    const video = [];
    let lossNext = false, unresolvedRun = 0;
    const pushRegion = (a, b, anchor) => {
      if (b <= a) return true;
      const r = tileRegion(hr, a, b, vc, inGap);
      r.aus.forEach((au, i) => { au.anchor = anchor; au.regionFirst = i === 0; au.loss = i === 0 && lossNext; video.push(au); });
      if (r.aus.length) lossNext = false;
      if (!r.ok) lossNext = true;
      return r.ok;
    };
    // video before the first audio chunk
    pushRegion(mdat.start, Math.min(mdat.end, tr.offsets[0]), 0);
    let s = 0, sOk = true, lastT = Date.now();
    const sum = (from, m) => { let a = 0; for (let i = 0; i < m; i++) a += tr.sizes[from + i]; return a; };
    // can chunk k at sample index s0 hold m samples, followed by a cleanly tiled video gap?
    const fits = (k, s0, m) => {
      if (s0 < 0 || s0 + m > nS) return false;
      const off = tr.offsets[k], next = k + 1 < nC ? tr.offsets[k + 1] : mdat.end;
      const e = off + sum(s0, m);
      if (e === next) return true;
      if (e > next || inGap(off, e)) return false;
      return tileRegion(hr, e, next, vc, inGap).ok;
    };
    let resolved = 0, unresolved = 0, mismatch = 0;
    for (let k = 0; k < nC; k++) {
      if (signal && signal.aborted) throw new Error('Cancelled');
      if (Date.now() - lastT > 100) { await sleep0(); lastT = Date.now(); if (onProgress) onProgress(k / nC, { frames: video.length }); }
      if (k === K0) { if (sOk && s !== S0) { mismatch = s - S0; log(`Audio map check: forward count ${s} vs table ${S0} at chunk ${K0} — using the table.`); } s = S0; sOk = true; }
      const off = tr.offsets[k], next = k + 1 < nC ? tr.offsets[k + 1] : mdat.end;
      let m = -1;
      if (spcKnown[k] > 0 && sOk) m = spcKnown[k];
      else if (sOk) {
        for (let c = 1; c <= maxSpc && m < 0; c++) if (fits(k, s, c)) m = c;
      } else if (!inGap(off, off + 1024)) {
        // re-synchronise the sample index after a hole: the right index makes this chunk and the next one fit
        const W = 64 + 4 * unresolvedRun;
        for (let d = 0; d <= W && m < 0; d++) for (const s1 of d ? [s + d, s - d] : [s]) {
          for (let c = 1; c <= maxSpc && m < 0; c++) {
            if (!fits(k, s1, c)) continue;
            const off2 = tr.offsets[k + 1];
            let chain = k + 1 >= nC || k + 1 === K0;
            for (let c2 = 1; c2 <= maxSpc && !chain; c2++) if (off2 !== undefined && fits(k + 1, s1 + c, c2)) chain = true;
            if (chain) { m = c; s = s1; }
          }
          if (m >= 0) break;
        }
      }
      if (m > 0) {
        chunks[k] = { pos: off, first: s, n: m, size: sum(s, m) };
        resolved++; unresolvedRun = 0;
        const e = off + chunks[k].size;
        pushRegion(e, next, s + m);
        s += m; sOk = true;
      } else {
        chunks[k] = null; unresolved++; unresolvedRun++;
        // guess how many samples the lost chunk had, to keep the re-sync window small
        s += spcVals.length ? Math.round(spcVals.reduce((a, b) => a + b, 0) / spcVals.length) : 1;
        sOk = false; lossNext = true;
      }
    }
    if (onProgress) onProgress(1, { frames: video.length });
    return { chunks, video, resolved, unresolved, mismatch, readBytes: hr.bytesRead };
  } finally { hr.close(); }
}
async function detectCodecByWalk(file, mdat, inGap) {
  // A recording starts with a keyframe and the right codec accounts for nearly all of the data;
  // reading it as the wrong codec finds many short made-up frames, so frame counts would mislead.
  let best = null;
  for (const c of ['hevc', 'h264']) {
    const vc = genericVc(c);
    const w = await mapVideoOnly(file, { start: mdat.start, end: Math.min(mdat.end, mdat.start + (16 << 20)) }, vc, inGap, { quick: true });
    if (w.video.length < 3) continue;
    const score = (vc.isKey(w.video[0].types) ? 1e12 : 0) + w.video.reduce((a, v) => a + v.size, 0);
    if (!best || score > best.score) best = { codec: c, score };
  }
  return best ? best.codec : null;
}

/**
 * No tables at all: walk the media data by NAL structure; anything that isn't video is skipped.
 *
 * Without an index the walk has to step over the sound, and a few bytes of sound (or of the inside of
 * a picture) can pass for the start of a frame. Three guards keep those out:
 *   - a size limit that follows the frames actually seen (no "56 MB frame" made of sound),
 *   - the video's own signature, learnt from its first few hundred frames: which NAL headers start a
 *     frame, which slice headers and picture types occur and which settings number (PPS) is used,
 *   - when two starts still overlap, the one that leaves the fewest unexplained bytes wins.
 */
async function mapVideoOnly(file, mdat, vc, inGap, { onProgress, signal, quick } = {}) {
  const hr = new HeaderReader(file, { block: 64 * 1024 });
  hr.sane = new Map();   // each frame's deep check is done once, however often the walk looks at it
  const H = vc.hdrLen;
  const keyAt = p => { const h = hr.get(p, H); return H === 2 ? h[0] * 256 + h[1] : h[0]; };
  const sliceInfo = p => {
    const n = Buffer.from(hr.get(p, 24)); const key = H === 2 ? n[0] * 256 + n[1] : n[0];
    let pps = -1, st = -1;
    try {
      if (vc.codec === 'h264') { const r = new BitReader(unescapeRbsp(n, 1, 24)); r.ue(); st = r.ue() % 5; pps = r.ue(); }
      else { const t = (n[0] >> 1) & 0x3F; const r = new BitReader(unescapeRbsp(n, 2, 24)); r.u(1); if (t >= 16 && t <= 23) r.u(1); pps = r.ue(); }
    } catch (_) { /* unreadable: matches nothing */ }
    return { key, pps, st };
  };
  // headers a real stream may show at any time, even if its first frames did not (keyframes, parameter sets, delimiters)
  const always = vc.codec === 'h264'
    ? { lead: [0x25, 0x45, 0x65, 0x27, 0x47, 0x67, 0x28, 0x48, 0x68, 0x06, 0x09], slice: [0x25, 0x45, 0x65], st: [2] }
    // HEVC: keyframes (16-21), the pictures that may follow one (RADL/RASL, 6-9), parameter sets, delimiter, SEI
    : { lead: [6, 7, 8, 9, 16, 17, 18, 19, 20, 21, 32, 33, 34, 35, 39].map(t => (t << 1) * 256 + 1), slice: [6, 7, 8, 9, 16, 17, 18, 19, 20, 21].map(t => (t << 1) * 256 + 1), st: [] };
  const signature = aus => {
    const count = () => new Map(), add = (m, k) => m.set(k, (m.get(k) || 0) + 1);
    const lead = count(), slice = count(), pps = count(), st = count();
    for (const au of aus) { add(lead, keyAt(au.pos + 4)); const si = sliceInfo(au.fsp); add(slice, si.key); add(pps, si.pps); if (si.st >= 0) add(st, si.st); }
    const min = Math.max(2, Math.ceil(aus.length / 100));
    const keep = (m, extra = []) => new Set([...[...m].filter(([, n]) => n >= min).map(([k]) => k), ...extra]);
    return { lead: keep(lead, always.lead), slice: keep(slice, always.slice), pps: keep(pps), st: keep(st, always.st) };
  };
  const fits = (sig, au) => {
    if (!sig) return true;
    if (!sig.lead.has(keyAt(au.pos + 4))) return false;
    const si = sliceInfo(au.fsp || au.firstSlicePos);
    return sig.slice.has(si.key) && sig.pps.has(si.pps) && (vc.codec !== 'h264' || sig.st.has(si.st));
  };

  const walk = async (sig, maxAus) => {
    // skips: every stretch the walk steps over (normally one chunk of sound each), in file order
    const video = [], skips = []; let pos = mdat.start, lossNext = false, lastT = Date.now();
    let biggest = 0, widestGap = 0; const recentGaps = [];
    const maxNal = () => Math.max(4 << 20, 3 * biggest);
    // NAL headers that may start a frame, as a table (one entry per header byte, or byte pair for HEVC)
    const headOk = new Uint8Array(H === 2 ? 65536 : 256);
    for (let k = 0; k < headOk.length; k++) headOk[k] = vc.validType(H === 2 ? k >> 8 : k, k & 255) && (!sig || sig.lead.has(k)) ? 1 : 0;
    // does a believable run of video start exactly at c?
    const startsHere = (c, lim) => {
      const h = hr.get(c, 6); if (h.length < 6) return false;
      // cheap tests first; the full check below scans the whole NAL unit for impossible byte patterns
      if (!headOk[H === 2 ? h[4] * 256 + h[5] : h[4]]) return false;
      const len = h.readUInt32BE(0);
      if (len < H + 1 || len > lim || c + 4 + len > mdat.end) return false;
      if (vc.isSlice(h.subarray(4))) {
        if (!vc.plausibleFirstSlice(Buffer.from(hr.get(c + 4, Math.min(len, 24))))) return false;
        if (sig) { const si = sliceInfo(c + 4); if (!sig.slice.has(si.key) || !sig.pps.has(si.pps) || (vc.codec === 'h264' && !sig.st.has(si.st))) return false; }
      }
      // the frame must look like this video's frames (a shallow read: headers only) before the deep check
      if (sig) { const r = mp4.readVideoRun(hr, c, mdat.end, vc, lim, 1, 0); if (!r || !fits(sig, r.aus[0])) return false; }
      return mp4.videoStartsAt(hr, c, mdat.end, vc, lim);
    };
    // first position from "from" where a believable run of video starts (-1: none within "span").
    // Reads growing blocks and filters every byte position with the header table and the length's top
    // byte in a tight loop; only the few positions that pass get the full check.
    const nextStart = (from, span) => {
      const lim = maxNal(), stop = Math.min(mdat.end, from + span), wide = lim >= 1 << 24;
      for (let base = from, step = 64 << 10; base < stop; base += step, step = Math.min(step * 2, 4 << 20)) {
        const n = Math.min(step, stop - base), want = Math.min(n + 6, mdat.end - base);
        const b = want > hr.block ? hr.get(base, want) : Buffer.from(hr.get(base, want));   // a copy: the checks reuse the reader's buffer
        const top = Math.min(n, b.length - 5);
        if (H === 2) {
          for (let i = 0; i < top; i++) if (headOk[b[i + 4] * 256 + b[i + 5]] && (wide || b[i] === 0) && startsHere(base + i, lim)) return base + i;
        } else {
          for (let i = 0; i < top; i++) if (headOk[b[i + 4]] && (wide || b[i] === 0) && startsHere(base + i, lim)) return base + i;
        }
        if (b.length < want) break;
      }
      return -1;
    };
    // Cameras usually write the same amount of sound between pictures: try where that pattern says the
    // next frame is before searching for it. Only a gap seen at least twice recently counts as a pattern.
    const guessStart = pos => {
      const seen = new Map(); for (const g of recentGaps) seen.set(g, (seen.get(g) || 0) + 1);
      const lim = maxNal();
      for (const [g] of [...seen].filter(([, n]) => n >= 2).sort((x, y) => y[1] - x[1]).slice(0, 3)) {
        if (pos + g < mdat.end && startsHere(pos + g, lim)) return pos + g;
      }
      return -1;
    };
    // overlapping starts: keep the one that leaves the fewest unexplained bytes before the next frame
    const pickStart = (pos, q) => {
      const r = mp4.readVideoRun(hr, q, mdat.end, vc, maxNal(), 1, 0);
      if (!r) return q;
      const window = Math.min(r.aus[0].size, Math.max(64 << 10, 2 * widestGap));
      const cands = [q];
      for (let c = q + 1; c < q + window && cands.length < 6;) { const n = nextStart(c, q + window - c); if (n < 0) break; cands.push(n); c = n + 1; }
      if (cands.length === 1) return q;
      const look = Math.max(256 << 10, 4 * widestGap);
      let best = q, bestCost = Infinity;
      for (const c of cands) {
        const rr = mp4.readVideoRun(hr, c, mdat.end, vc, maxNal(), Infinity, 1); if (!rr) continue;
        const after = rr.end >= mdat.end ? rr.end : nextStart(rr.end, look);
        const cost = (c - pos) + (after < 0 ? look : after - rr.end);
        if (cost < bestCost) { bestCost = cost; best = c; }
      }
      return best;
    };
    let more = false;                                                       // in the middle of a run that is read in parts
    while (pos < mdat.end && (video.length < maxAus || more)) {
      if (signal && signal.aborted) throw new Error('Cancelled');
      if (Date.now() - lastT > 100) { await sleep0(); lastT = Date.now(); if (onProgress && sig) onProgress((pos - mdat.start) / (mdat.end - mdat.start), { frames: video.length }); }
      let r = mp4.readVideoRun(hr, pos, mdat.end, vc, maxNal(), Infinity, more ? 0 : 1, 64);
      more = !!(r && r.more);
      // the first picture may be very big (high-bitrate intra cameras): allowed for the first frame only
      if (!r && !video.length) r = mp4.readVideoRun(hr, pos, mdat.end, vc, 64 << 20, 1, 1);
      if (r) {
        r.aus.forEach(au => { au.fsp = au.firstSlicePos; });
        let k = 0; while (k < r.aus.length && fits(sig, r.aus[k])) k++;     // a run ends where the frames stop looking like this video
        if (k < r.aus.length) more = false;
        if (k > 0) {
          r.aus.slice(0, k).forEach((au, i) => { au.anchor = null; au.loss = i === 0 && lossNext; video.push(au); if (au.size > biggest) biggest = au.size; });
          const last = r.aus[k - 1]; pos = more ? r.end : last.pos + last.size; lossNext = false; continue;
        }
      }
      let q = sig && recentGaps.length >= 3 ? guessStart(pos) : -1;
      if (q < 0) {
        q = nextStart(pos + 1, 64 << 20);
        if (q < 0) { if (pos < mdat.end) skips.push({ start: pos, end: mdat.end, before: video.length, tail: true, loss: inGap(pos, mdat.end) }); break; }
        if (sig) q = pickStart(pos, q);        // only once the signature is known: before that it can prefer a fake start inside a picture
      }
      const skip = { start: pos, end: q, before: video.length, loss: inGap(pos, q) };
      if (video.length) {
        // the stretch skipped is normally one chunk of sound (cameras write up to about a second of it at
        // once); only a zero-filled hole or a stretch far longer than the usual chunk means lost pictures
        const g = q - pos;
        const usual = recentGaps.length ? recentGaps.slice().sort((x, y) => x - y)[recentGaps.length >> 1] : 0;
        if (inGap(pos, q) || g > (recentGaps.length >= 3 ? Math.max(65536, 4 * usual) : 8 << 20)) { lossNext = true; skip.long = true; }
        else { recentGaps.push(g); if (recentGaps.length > 32) recentGaps.shift(); if (g > widestGap) widestGap = g; }
      }
      skips.push(skip);
      pos = q;
    }
    video.skips = skips;
    return video;
  };

  try {
    const first = await walk(null, 300);
    if (quick) return { chunks: [], video: first };
    const sig = first.length >= 10 ? signature(first) : null;
    const video = sig ? await walk(sig, Infinity) : await walk(null, Infinity);
    return { chunks: [], video, skips: video.skips, signature: sig };
  } finally { hr.close(); }
}

// ------------------------------------------------------------------ 2b. uncompressed sound without an index
// The walk without tables steps over everything that is not video. In a camera file that is the sound,
// one chunk per stretch. Uncompressed (PCM) sound has no headers, so its layout is found by reading
// the stretches every plausible way and keeping the reading that sounds like a signal: real sound
// changes little from one sample to the next, a wrong reading looks like noise.
const PCM_SHAPES = [];
for (const bytes of [2, 3]) for (const bigEndian of [false, true]) for (const channels of [1, 2, 4, 6, 8]) PCM_SHAPES.push({ bytes, bigEndian, channels });
const PCM_RATES = [48000, 44100, 32000, 96000];   // the order is the preference when two rates both give a standard frame rate

function pcmValue(b, i, bytes, be) {
  if (bytes === 2) return be ? b.readInt16BE(i) : b.readInt16LE(i);
  return be ? b.readIntBE(i, 3) : b.readIntLE(i, 3);
}
/**
 * Roughness of the bufs read as one PCM shape: squared step between neighbouring samples of a channel
 * over the channel's spread (about 0.003 for a 440 Hz tone, 0.05-0.5 for speech or music, 2 for noise).
 * Also says whether neighbouring sample frames come in near-identical pairs (a mono microphone
 * written to two channels reads that way at half the channel count).
 */
function pcmRoughness(bufs, { bytes, bigEndian, channels }) {
  const fb = bytes * channels;
  let num = 0, den = 0, within = 0, between = 0;
  for (const b of bufs) {
    const n = Math.floor(b.length / fb); if (n < 4) continue;
    for (let c = 0; c < channels; c++) {
      let sum = 0; for (let t = 0; t < n; t++) sum += pcmValue(b, t * fb + c * bytes, bytes, bigEndian);
      const mean = sum / n;
      let prev = pcmValue(b, c * bytes, bytes, bigEndian);
      den += (prev - mean) ** 2;
      for (let t = 1; t < n; t++) {
        const v = pcmValue(b, t * fb + c * bytes, bytes, bigEndian), d = v - prev;
        num += d * d; den += (v - mean) ** 2;
        if (t & 1) within += Math.abs(d); else between += Math.abs(d);
        prev = v;
      }
    }
  }
  return { rough: den > 0 ? num / den : NaN, silent: den === 0, paired: between > 0 && within < 0.5 * between };
}

/**
 * Find the PCM layout of the skipped stretches. Returns null when they don't read as PCM (compressed
 * sound, metadata, or something else in between the pictures): the rebuild then stays picture only.
 */
function detectPcm(file, skips, log) {
  const clean = skips.filter(s => !s.loss && !s.long && s.end > s.start);
  if (clean.length < 10) return null;
  // a sample of the stretches, spread through the recording (at most 64 KB from each of 64)
  const pick = [], step = Math.max(1, Math.floor(clean.length / 64));
  for (let i = 0; i < clean.length && pick.length < 64; i += step) pick.push(clean[i]);
  const bufs = [];
  const fd = fs.openSync(file, 'r');
  try { for (const s of pick) { const n = Math.min(s.end - s.start, 64 << 10); const b = Buffer.allocUnsafe(n); fs.readSync(fd, b, 0, n, s.start); bufs.push(b); } }
  finally { fs.closeSync(fd); }
  // every whole stretch must hold whole sample frames (the last one may be cut short)
  const body = clean.filter(s => !s.tail);
  const shapes = PCM_SHAPES.filter(sh => body.every(s => (s.end - s.start) % (sh.bytes * sh.channels) === 0));
  if (!shapes.length) { log('Sound: the stretches between the pictures don\'t hold whole PCM samples — left out.'); return null; }
  const scored = shapes.map(sh => ({ ...sh, ...pcmRoughness(bufs, sh) }));
  if (scored.every(s => s.silent)) {
    // nothing to listen to: the most common camera layout that fits
    const sh = scored.find(s => s.bytes === 2 && s.channels === 2 && !s.bigEndian) || scored.find(s => !s.bigEndian) || scored[0];
    log(`Sound: silent PCM; layout assumed (${sh.channels} channel(s), ${sh.bytes * 8}-bit).`);
    return { ...sh, guessed: true };
  }
  // per sample size and byte order: the channel count with the smoothest reading, doubled while the
  // channels come in identical pairs (a mono microphone written to both channels)
  const per = [];
  for (const bytes of [2, 3]) for (const bigEndian of [false, true]) {
    const set = scored.filter(s => s.bytes === bytes && s.bigEndian === bigEndian && !s.silent && s.rough >= 0);
    if (!set.length) continue;
    let best = set.reduce((a, b) => (b.rough < a.rough ? b : a));
    for (let twice; best.paired && (twice = set.find(s => s.channels === best.channels * 2));) best = twice;
    per.push(best);
  }
  per.sort((a, b) => a.rough - b.rough);
  const best = per[0], next = per[1];
  const fmt = s => `${s.bytes * 8}-bit ${s.bigEndian ? 'big' : 'little'}-endian, ${s.channels} ch: ${s.rough.toFixed(3)}`;
  log(`Sound layout trials (roughness, lower is smoother): ${per.map(fmt).join('; ')}.`);
  // a real signal is far smoother than noise (2) and clearly smoother than the next best reading
  if (!best || !(best.rough < 1) || (next && !(best.rough < 0.5 * next.rough))) { log('Sound: the stretches between the pictures don\'t read as uncompressed sound — left out.'); return null; }
  return { bytes: best.bytes, bigEndian: best.bigEndian, channels: best.channels, rough: best.rough };
}

/**
 * Turn the skipped stretches into PCM chunks with their sample positions, and give every video frame
 * the sound clock (anchor, in samples) of the sound written just before it, as the index would have.
 * A stretch that holds a hole or lost pictures has an unknown number of samples: the clock steps over
 * it by its share of the stream's bytes, and its bytes are left out.
 */
function placePcm(video, skips, shape) {
  const fb = shape.bytes * shape.channels;
  let cleanBytes = 0, cleanSamples = 0;
  for (const s of skips) if (!s.loss && !s.long) cleanSamples += Math.floor((s.end - s.start) / fb);
  for (let i = 0; i < video.length; i++) if (!video[i].loss) cleanBytes += video[i].size;
  cleanBytes += cleanSamples * fb;
  const bytesPerSample = cleanSamples ? cleanBytes / cleanSamples : Infinity;
  const chunks = []; let s = 0, si = 0;
  for (let i = 0; i <= video.length; i++) {
    while (si < skips.length && skips[si].before === i) {
      const k = skips[si++], len = k.end - k.start;
      if (k.loss || k.long) { s += Math.round(len / bytesPerSample); continue; }
      const n = Math.floor(len / fb);
      if (n) chunks.push({ pos: k.start, size: n * fb, first: s, n });
      s += n;
      if (i < video.length) video[i].regionFirst = true;
    }
    if (i < video.length) { video[i].anchor = s; if (i === 0) video[i].regionFirst = true; }
  }
  return { chunks, samples: s };
}

// ------------------------------------------------------------------ 3. audio format
function adts(frame, sfIdx, ch, obj = 2) {
  const len = frame.length + 7;
  return Buffer.concat([Buffer.from([0xFF, 0xF1, ((obj - 1) << 6) | (sfIdx << 2) | (ch >> 2), ((ch & 3) << 6) | (len >> 11), (len >> 3) & 0xFF, ((len & 7) << 5) | 0x1F, 0xFC]), frame]);
}
async function identifyAudio(frames, log) {
  if (!frames.length) return null;
  const f0 = frames[0];
  if (f0[0] === 0x0B && f0[1] === 0x77) {
    const bsid = f0[5] >> 3;
    if (bsid <= 10) {
      const fscod = f0[4] >> 6; const sr = [48000, 44100, 32000][fscod] || 48000;
      const acmod = f0[6] >> 5; const chans = [2, 1, 2, 3, 3, 4, 4, 5][acmod];
      log(`Audio: AC-3, ${sr} Hz.`);
      return { codec: 'ac3', codecId: 'A_AC3', sampleRates: [sr], spf: 1536, channels: chans };
    }
    const fscod = f0[4] >> 6; const sr = fscod === 3 ? [24000, 22050, 16000][(f0[4] >> 4) & 3] : [48000, 44100, 32000][fscod];
    const nb = fscod === 3 ? 6 : [1, 2, 3, 6][(f0[4] >> 4) & 3];
    log(`Audio: E-AC-3, ${sr} Hz.`);
    return { codec: 'eac3', codecId: 'A_EAC3', sampleRates: [sr], spf: nb * 256, channels: 6 };
  }
  // raw AAC (the usual case in MP4): find the channel layout that decodes without errors
  const test = frames.slice(0, 150);
  for (const obj of [2, 5]) for (const ch of [2, 6, 1, 8]) {
    const data = Buffer.concat(test.map(f => adts(f, obj === 5 ? 6 : 3, ch === 8 ? 7 : ch, 2)));
    const r = await ff.run(['-v', 'error', '-f', 'aac', '-i', 'pipe:0', '-f', 'null', '-'], { softTimeout: true, input: data });
    if (!r.stderr.trim()) {
      log(`Audio: AAC-LC, ${ch} channel(s) — decodes cleanly.`);
      return { codec: 'aac', codecId: 'A_AAC', sampleRates: obj === 5 ? [24000, 22050] : [48000, 44100, 32000, 96000], spf: 1024, channels: ch, sbr: obj === 5 };
    }
  }
  return null;
}
function ascFor(sr, ch) {
  const i = AAC_RATES.indexOf(sr); const cfg = ch === 8 ? 7 : ch;
  return Buffer.from([(2 << 3) | (i >> 1), ((i & 1) << 7) | (cfg << 3)]);
}

// ------------------------------------------------------------------ 4. timing
function snapFps(f) {
  let best = null;
  for (const s of STD_FPS) { const e = Math.abs(f - s) / s; if (!best || e < best.e) best = { fps: s === 23.976 ? 24000 / 1001 : s === 29.97 ? 30000 / 1001 : s === 59.94 ? 60000 / 1001 : s === 47.952 ? 48000 / 1001 : s === 119.88 ? 120000 / 1001 : s, e }; }
  return best;
}

/** Decode index → frame rate, against the audio clock (anchors are audio sample indexes). */
function estimateFps(video, secsPerSample) {
  // longest run without loss
  let bestRun = null, runStart = 0;
  for (let i = 0; i <= video.length; i++) {
    if (i === video.length || (i > runStart && video[i].loss)) {
      if (!bestRun || i - runStart > bestRun[1] - bestRun[0]) bestRun = [runStart, i];
      runStart = i;
    }
  }
  if (!bestRun) return null;
  const pts = [];
  for (let i = bestRun[0]; i < bestRun[1]; i++) if (video[i].regionFirst && video[i].anchor != null) pts.push([i, video[i].anchor * secsPerSample]);
  if (pts.length < 10) return null;
  // least squares slope of index vs time
  const n = pts.length; let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const [y, x] of pts) { sx += x; sy += y; sxx += x * x; sxy += x * y; }
  const fps = (n * sxy - sx * sy) / (n * sxx - sx * sx);
  return { fps, run: bestRun, points: pts };
}

function computeTiming(file, video, vc, fps, secsPerSample, log) {
  const hr = new HeaderReader(file, { block: 4096 });
  try {
    // offset between the video decode clock and the audio clock, measured in the first clean stretch
    let d = 0, tol = 3;
    if (secsPerSample) {
      const ds = [];
      let lossSeen = false;
      for (let i = 0; i < video.length && ds.length < 4000; i++) {
        if (video[i].loss && i > 0) lossSeen = true;
        if (lossSeen) break;
        if (video[i].regionFirst && video[i].anchor != null) ds.push(i / fps - video[i].anchor * secsPerSample);
      }
      ds.sort((a, b) => a - b);
      if (ds.length) {
        d = ds[Math.floor(ds.length / 2)];
        const spread = (ds[Math.floor(ds.length * 0.98)] - ds[Math.floor(ds.length * 0.02)]) * fps;
        tol = Math.max(3, Math.ceil(spread) + 2);
      }
    }
    const expectIdx = au => Math.round((au.anchor * secsPerSample + d) * fps);
    // segments: decodable runs that start at a random-access picture
    let seg = null, wait = true, skipLeading = false, dropped = 0, segments = 0, idx = 0, maxPts = -1, resyncs = 0;
    let st = null, period = 0, lastKept = null;
    const finish = () => {
      if (!seg || !seg.aus.length) return;
      const order = seg.aus.slice().sort((a, b) => a.period - b.period || a.poc - b.poc || a.dec - b.dec);
      let base = seg.base + seg.lead;
      if (base <= maxPts) base = maxPts + 1;
      order.forEach((au, r) => { au.pts = base + r; });
      maxPts = Math.max(maxPts, base + order.length - 1);
    };
    for (let i = 0; i < video.length; i++) {
      const au = video[i];
      // undetected loss: the running decode index drifted away from the audio clock
      if (!wait && secsPerSample && au.regionFirst && au.anchor != null && Math.abs(idx - expectIdx(au)) > tol) { au.loss = true; resyncs++; }
      if (au.loss) { wait = true; }
      if (wait) {
        if (!vc.isKey(au.types)) { au.drop = true; dropped++; idx++; continue; }
        finish();
        // tell the decoder the previous sequence ended, so the restart's picture numbering is fresh
        if (lastKept && vc.codec === 'hevc') lastKept.eos = true;
        wait = false; skipLeading = true; segments++;
        const startIdx = secsPerSample && au.anchor != null && (i > 0) ? expectIdx(au) : idx;
        idx = startIdx;
        seg = { base: startIdx, lead: 0, aus: [] };
        st = { prevMsb: 0, prevLsb: 0, n: 0, started: false }; period = 0;
      }
      const nal = Buffer.from(hr.get(au.fsp, 64));
      if (skipLeading) {
        if (au.types.some(t => t === 8 || t === 9)) { au.drop = true; dropped++; seg.lead++; idx++; continue; }   // RASL: references are gone
        if (!vc.isKey(au.types) && !au.types.some(t => t === 6 || t === 7)) skipLeading = false;
      }
      let r = null; try { r = vc.poc(nal, st); } catch (_) { r = null; }
      if (vc.codec === 'hevc' && au.types.some(t => t === 19 || t === 20)) period++;
      if (vc.codec === 'h264' && au.types.includes(5)) period++;
      au.period = period; au.poc = r ? r.poc : 0; au.dec = idx; au.key = vc.isKey(au.types);
      seg.aus.push(au); idx++; lastKept = au;
    }
    finish();
    log(`Timing: ${segments} continuous stretch(es); ${dropped} frame(s) dropped (unplayable after holes)${resyncs ? `; ${resyncs} re-synchronisation(s) to the audio clock` : ''}.`);
    return { dropped, segments, d, frames: video.length - dropped };
  } finally { hr.close(); }
}

// ------------------------------------------------------------------ analysis
async function analyze(file, { gaps = [], hintW, hintH, log = () => {}, onProgress, signal, rec: knownRec, onRec, reference, requireTables, fps: chosenFps } = {}) {
  // frame rate when there is no sound to measure it against: the user's choice, else one written in the file name
  const nameFps = /(\d{2}(?:\.\d+)?)\s*fps/i.exec(path.basename(file));
  const fpsHint = chosenFps || (nameFps ? parseFloat(nameFps[1]) : null);
  const size = fs.statSync(file).size;
  const r = new E.FileReader(file, 1 << 20);
  let top; try { top = mp4.topLevel(r); } finally { r.close(); }
  const md = top.find(b => b.type === 'mdat');
  if (!md) throw new Error('No media data (mdat) found');
  const mdat = { start: md.dataStart, end: Math.min(size, md.end > md.dataStart ? md.end : size) };
  log(`Media data: ${(mdat.end - mdat.start).toLocaleString()} bytes; ${(size - mdat.end).toLocaleString()} bytes after it (where the index belongs).`);
  const inGap = makeGapTest(gaps);
  const progress = (a, b) => (v, info) => onProgress && onProgress(a + (b - a) * v, info);

  // tables that survived
  const tables = mdat.end < size ? salvageTables(file, mdat.end, size, log) : [];
  const hr = new HeaderReader(file, { block: 65536 });
  let codec;
  try {
    const firstEnd = tables.length ? Math.min(...tables.map(t => t.offsets[0] || mdat.end)) : mdat.end;
    codec = detectCodec(hr, mdat.start, firstEnd > mdat.start + 16 ? firstEnd : mdat.start + (8 << 20), inGap);
    // classify the salvaged tracks: a track whose first sample is tiled by NAL units is video
    for (const t of tables) {
      const vc = genericVc(codec || 'hevc');
      const o = t.offsets[0], s0 = t.sizes[0];
      t.kind = s0 && tileRegion(hr, o, o + s0, vc, inGap).ok ? 'video' : 'audio';
    }
  } finally { hr.close(); }
  // Cameras may write sound first, or a single picture between chunks of sound: then look for the
  // first pictures further in, with each codec, and keep the one that finds a steady run of frames.
  if (!codec && !tables.length) codec = await detectCodecByWalk(file, mdat, inGap);
  if (!codec) throw new Error('The media data does not start with H.264/HEVC video');
  log(`Video codec: ${codec === 'hevc' ? 'H.265/HEVC' : 'H.264/AVC'} (length-prefixed NAL units).`);
  const gvc = genericVc(codec);
  const aTrack = tables.find(t => t.kind === 'audio' && t.offsets.length > 1);

  // walk
  let walk;
  if (aTrack) {
    log(`Using the surviving audio map (${aTrack.offsets.length.toLocaleString()} chunks) to cut out the video frames between them.`);
    walk = await mapWithAudio(file, aTrack, mdat, gvc, inGap, { log, onProgress: progress(0, 0.45), signal });
    log(`Audio chunks: ${walk.resolved.toLocaleString()} placed exactly, ${walk.unresolved.toLocaleString()} lost in holes.`);
  } else if (requireTables) {
    const e = new Error('No part of the index survived'); e.stage = 'tables'; throw e;
  } else {
    log('No usable index tables survived — walking the media data by its structure (the stretches between the pictures are checked for uncompressed sound afterwards).');
    walk = await mapVideoOnly(file, mdat, gvc, inGap, { onProgress: progress(0, 0.45), signal });
  }
  log(`Video frames found: ${walk.video.length.toLocaleString()}.`);
  if (walk.video.length < 30) throw new Error('Too little video could be separated from the media data');

  // decoder configuration from the first clean stretch
  const sample = [];
  {
    const fd = fs.openSync(file, 'r');
    try {
      let start = 0;
      for (let i = 0; i < walk.video.length && sample.length < 600; i++) {
        const au = walk.video[i];
        if (au.loss) { sample.length = 0; start = i; }
        const b = Buffer.allocUnsafe(au.size); fs.readSync(fd, b, 0, au.size, au.pos);
        sample.push({ data: b, key: gvc.isKey(au.types) });
      }
      void start;
    } finally { fs.closeSync(fd); }
  }
  let rec = knownRec || null;
  if (rec) log('Decoder settings: reusing the earlier reconstruction.');
  else if (codec === 'hevc') {
    try { rec = await hevc.recoverHevc(sample, { hintW, hintH, log, reference, progress: progress(0.45, 0.85) }); }
    catch (e) { e.stage = 'video'; throw e; }
    if (reference && rec.method !== 'reference' && rec.confidence === 'low') { const e = new Error('The reference video\'s settings do not fit this video'); e.stage = 'video'; throw e; }
  } else {
    const h264 = require('./h264');
    try { rec = await h264.recoverH264(sample.map((p, i) => ({ ...p, pts: i })), { log, reference, noTimestamps: true, fps: fpsHint, progress: progress(0.45, 0.85) }); }
    catch (e) { e.stage = 'video'; throw e; }
  }
  if (!knownRec && onRec) onRec(rec);
  const vc = mp4.makeVideoCodec({ codec, config: rec.codecPrivate });

  // audio format + clock
  let audio = null, secsPerSample = null, fpsInfo = null;
  if (aTrack) {
    const fd = fs.openSync(file, 'r');
    const frames = [];
    try {
      for (const c of walk.chunks) {
        if (!c || inGap(c.pos, c.pos + c.size)) continue;
        let p = c.pos;
        for (let j = 0; j < c.n && frames.length < 200; j++) { const n = aTrack.sizes[c.first + j]; const b = Buffer.allocUnsafe(n); fs.readSync(fd, b, 0, n, p); frames.push(b); p += n; }
        if (frames.length >= 200) break;
      }
    } finally { fs.closeSync(fd); }
    audio = await identifyAudio(frames, log);
    if (audio) {
      let best = null;
      for (const sr of audio.sampleRates) {
        const est = estimateFps(walk.video, audio.spf / sr);
        if (!est) continue;
        const sn = snapFps(est.fps);
        log(`  at ${sr} Hz the video would run at ${est.fps.toFixed(3)} fps${sn.e < 0.003 ? ` (≈ ${sn.fps.toFixed(3)})` : ''}`);
        if (!best || sn.e < best.e) best = { ...sn, sr, raw: est.fps };
      }
      if (best) {
        audio.sampleRate = best.sr; secsPerSample = audio.spf / best.sr;
        fpsInfo = { fps: best.e < 0.003 ? best.fps : best.raw, measured: best.raw, snapped: best.e < 0.003 };
        if (audio.codec === 'aac') audio.asc = ascFor(best.sr, audio.channels);
        log(`Audio sample rate: ${best.sr} Hz; video frame rate ${fpsInfo.fps.toFixed(3)} fps (measured against the audio clock: ${best.raw.toFixed(4)}).`);
      } else audio = null;
    } else log('Audio format could not be identified — the audio is left out.');
  } else if (walk.skips && walk.skips.length) {
    // no index at all: the stretches between the pictures may be uncompressed sound
    const shape = detectPcm(file, walk.skips, log);
    if (shape) {
      const placed = placePcm(walk.video, walk.skips, shape);
      // the sample rate is the one that makes the picture run at a standard speed (the user's choice
      // or a speed in the file name decides between rates that both do, e.g. 48 kHz at 25 and 96 kHz at 50)
      const tries = [];
      for (const sr of PCM_RATES) {
        const est = estimateFps(walk.video, 1 / sr);
        if (!est) continue;
        const sn = snapFps(est.fps);
        tries.push({ sr, raw: est.fps, ...sn });
        log(`  at ${sr} Hz the video would run at ${est.fps.toFixed(3)} fps${sn.e < 0.003 ? ` (≈ ${sn.fps.toFixed(3)})` : ''}`);
      }
      const std = tries.filter(t => t.e < 0.003);
      const best = (fpsHint && std.find(t => Math.abs(t.fps - fpsHint) / fpsHint < 0.01)) || std[0];
      if (best) {
        secsPerSample = 1 / best.sr;
        audio = { codec: 'pcm', codecId: shape.bigEndian ? 'A_PCM/INT/BIG' : 'A_PCM/INT/LIT', sampleRate: best.sr, channels: shape.channels, bits: shape.bytes * 8,
          bigEndian: shape.bigEndian, spf: 1, layoutGuessed: !!shape.guessed, chunks: placed.chunks, samples: placed.samples };
        fpsInfo = { fps: best.fps, measured: best.raw, snapped: true, fromSound: true };
        log(`Sound: PCM ${audio.bits}-bit ${shape.bigEndian ? 'big' : 'little'}-endian, ${audio.channels} channel(s), ${best.sr} Hz, ${placed.chunks.length.toLocaleString()} chunks; video frame rate ${best.fps.toFixed(3)} fps (measured against the sound: ${best.raw.toFixed(4)}).`);
      } else {
        for (const v of walk.video) { v.anchor = null; v.regionFirst = false; }
        log('Sound: no sample rate gives a standard frame rate — the sound is left out.');
      }
    }
  }
  if (!fpsInfo) {
    const fps = fpsHint || 24000 / 1001;
    fpsInfo = { fps, measured: null, snapped: false, assumed: true, chosen: !!chosenFps };
    log(`Frame rate assumed: ${fps.toFixed(3)} fps (no audio clock to measure it).`);
  }
  const timing = computeTiming(file, walk.video, vc, fpsInfo.fps, secsPerSample, log);
  if (onProgress) onProgress(1, {});
  const kept = walk.video.filter(a => !a.drop);
  // a loop, not Math.max(...list): spreading a long recording's frames (≈130,000+) overflows the stack
  let lastPts = 0; for (const a of kept) if (a.pts > lastPts) lastPts = a.pts;
  const durationMs = (lastPts + 1) / fpsInfo.fps * 1000;
  const audioSamples = aTrack ? walk.chunks.reduce((a, c) => a + (c && !inGap(c.pos, c.pos + c.size) ? c.n : 0), 0)
    : audio ? audio.chunks.reduce((a, c) => a + c.n, 0) : 0;
  return {
    file, size, mdat, codec, rec, vc: null, fps: fpsInfo, audio, aTrack: aTrack ? { sizes: aTrack.sizes, offsets: null } : null,
    walk, timing, frames: kept.length, keys: kept.filter(a => a.key).length, durationMs, gaps,
    audioSeconds: audio ? audioSamples * audio.spf / audio.sampleRate : 0,
    lostAudioChunks: walk.unresolved || 0,
  };
}

// ------------------------------------------------------------------ 5. writing
/**
 * Build the Matroska stream and pipe it into ffmpeg, which writes the final MP4/MOV/MKV by stream copy.
 * maxBytes limits the source range (for previews and tests).
 */
async function write(a, outPath, { onProgress, signal, maxBytes = Infinity, maxSeconds = Infinity, log = () => {} } = {}) {
  const inGap = makeGapTest(a.gaps);
  const fps = a.fps.fps, frameNs = 1e9 / fps;
  const tracks = [{ number: 1, type: 1, codecId: a.codec === 'h264' ? 'V_MPEG4/ISO/AVC' : 'V_MPEGH/ISO/HEVC', codecPrivate: a.rec.codecPrivate,
    width: a.rec.width, height: a.rec.height, defaultDurationNs: frameNs, lang: 'und' }];
  const au = a.audio;
  if (au && au.codec === 'pcm') tracks.push({ number: 2, type: 2, lang: 'und', sampleRate: au.sampleRate, channels: au.channels, codecId: au.codecId, bitDepth: au.bits });
  else if (au) tracks.push({ number: 2, type: 2, lang: 'und', sampleRate: au.sampleRate, channels: au.channels, codecId: au.codecId, codecPrivate: au.asc, defaultDurationNs: 1e9 * au.spf / au.sampleRate });
  const limitPos = a.mdat.start + maxBytes;
  const maxNs = maxSeconds * 1e9;
  const ev = [];
  for (const v of a.walk.video) {
    if (v.drop || v.pos + v.size > limitPos) continue;
    const ts = v.pts * frameNs;
    if (ts > maxNs && v.key) break;           // cut at a keyframe so every kept frame still has its references
    ev.push({ pos: v.pos, size: v.size, track: 1, ts, key: v.key, eos: v.eos });
  }
  if (au && au.codec === 'pcm') {
    // found without an index: each chunk of sound is one block, placed by its first sample
    for (const c of au.chunks) {
      const ts = c.first * 1e9 / au.sampleRate;
      if (c.pos + c.size <= limitPos && ts <= maxNs && !inGap(c.pos, c.pos + c.size)) ev.push({ pos: c.pos, size: c.size, track: 2, ts, key: true });
    }
  } else if (au) {
    const spfNs = 1e9 * au.spf / au.sampleRate;
    const prime = au.codec === 'aac' ? 1 : 0;   // AAC encoders put one frame of start-up delay first (the lost edit list used to hide it)
    for (const c of a.walk.chunks) {
      if (!c || c.pos + c.size > limitPos) continue;
      let p = c.pos;
      for (let j = 0; j < c.n; j++) {
        const n = a.aTrack.sizes[c.first + j];
        const ts = (c.first + j - prime) * spfNs;
        if (!inGap(p, p + n) && ts <= maxNs) ev.push({ pos: p, size: n, track: 2, ts, key: true });
        p += n;
      }
    }
  }
  ev.sort((x, y) => x.pos - y.pos);
  const maxTs = ev.reduce((m, e) => Math.max(m, e.ts), 0);
  const hdr = buildHeader({ tracks, timescale: 1e6, title: 'Recovered by VideoRescue', segmentSize: null, durationTs: (maxTs + frameNs) / 1e6 });

  const exe = ff.findFfmpeg(); if (!exe) throw new Error('ffmpeg not found');
  // open the source BEFORE starting ffmpeg: if it has gone missing, no ffmpeg is left waiting for input
  const fd = fs.openSync(a.file, 'r');
  const ext = require('path').extname(outPath).toLowerCase();
  const args = ['-y', '-v', 'error', '-f', 'matroska', '-i', 'pipe:0', '-map', '0', '-c', 'copy'];
  if (ext !== '.mkv' && a.codec === 'hevc') args.push('-tag:v', 'hvc1');
  args.push(outPath);
  let proc;
  try { proc = spawn(exe, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true }); } catch (e) { fs.closeSync(fd); throw e; }
  let stderr = ''; proc.stderr.on('data', d => { stderr += d; if (stderr.length > 20000) stderr = stderr.slice(-10000); });
  const done = new Promise(res => proc.on('close', code => res(code)));
  const put = makePipeWriter(proc, () => stderr);
  const onAbort = () => { try { proc.kill(); } catch (_) { /* */ } };
  if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }

  // read-ahead in big sequential slices
  const SL = 64 << 20; let slPos = -1, slBuf = Buffer.allocUnsafe(SL + (16 << 20)), slLen = 0;
  const readAt = (pos, len) => {
    if (len > SL) { const b = Buffer.allocUnsafe(len); fs.readSync(fd, b, 0, len, pos); return b; }
    if (slPos < 0 || pos < slPos || pos + len > slPos + slLen) { slLen = fs.readSync(fd, slBuf, 0, SL, pos); slPos = pos; }
    return slBuf.subarray(pos - slPos, pos - slPos + len);
  };
  let written = 0, n = 0;
  try {
    await put(hdr.buf);
    let cl = null;
    const flush = async () => {
      if (!cl || !cl.parts.length) return;
      const tcEl = E.elUint(ID.Timecode, cl.tc);
      const body = Buffer.concat([tcEl, ...cl.parts]);
      await put(Buffer.concat([E.encId(ID.Cluster), E.encSize(body.length, 8), body]));
      written += body.length; cl = null;
    };
    let lastT = Date.now();
    for (const e of ev) {
      if (signal && signal.aborted) throw new Error('Cancelled');
      const tsMs = Math.round(e.ts / 1e6);
      if (cl && (tsMs - cl.tc > 30000 || tsMs - cl.tc < -30000 || cl.bytes > (8 << 20) || (e.track === 1 && e.key && cl.bytes > (1 << 20)))) await flush();
      if (!cl) cl = { tc: Math.max(0, tsMs - 2000), parts: [], bytes: 0 };
      const payload = e.eos ? Buffer.concat([readAt(e.pos, e.size), EOS_HEVC]) : readAt(e.pos, e.size);
      const head = Buffer.alloc(4); head[0] = 0x80 | e.track; head.writeInt16BE(tsMs - cl.tc, 1); head[3] = e.key ? 0x80 : 0;
      const block = Buffer.concat([E.encId(ID.SimpleBlock), E.encSize(4 + payload.length), head, payload]);
      cl.parts.push(block); cl.bytes += block.length; n++;
      if (Date.now() - lastT > 250) { lastT = Date.now(); if (onProgress) onProgress(Math.min(1, (e.pos - a.mdat.start) / Math.min(a.mdat.end - a.mdat.start, maxBytes)), { frames: n }); }
    }
    await flush();
  } catch (e) {
    onAbort();                                  // let ffmpeg close the output first, or it can't be deleted
    await Promise.race([done, new Promise(r => setTimeout(r, 5000).unref())]);
    if (signal) signal.removeEventListener('abort', onAbort);
    throw e;
  } finally {
    fs.closeSync(fd);
    try { proc.stdin.end(); } catch (_) { /* */ }
  }
  const code = await done;
  if (signal) signal.removeEventListener('abort', onAbort);
  if (signal && signal.aborted) throw ff.cancelled();
  if (code !== 0 || !fs.existsSync(outPath)) throw ff.writeError(stderr, 'ffmpeg could not write the output');
  if (stderr.trim()) log('ffmpeg: ' + stderr.trim().split(/\r?\n/).slice(-3).join(' | '));
  return { output: outPath, blocks: n, durationMs: (maxTs + frameNs) / 1e6, bytes: fs.statSync(outPath).size };
}

/**
 * put(buf) for a child's stdin that respects back-pressure and FAILS (instead of waiting forever for 'drain')
 * when the process dies or its pipe breaks.
 */
function makePipeWriter(proc, stderrTail = () => '') {
  let dead = null;
  const waiters = new Set();
  const die = why => { if (dead) return; dead = new Error('ffmpeg stopped: ' + (why || stderrTail().slice(-400) || 'it exited early')); for (const w of waiters) w.rej(dead); waiters.clear(); };
  proc.stdin.on('error', e => die(e && e.code === 'EPIPE' ? '' : e && e.message));
  proc.stdin.on('close', () => die());
  proc.on('exit', () => die());
  proc.on('error', e => die(e && e.message));
  return buf => new Promise((res, rej) => {
    if (dead) return rej(dead);
    let ok;
    try { ok = proc.stdin.write(buf); } catch (e) { die(e.message); return rej(dead); }
    if (ok) return res();
    const w = { rej };
    waiters.add(w);
    proc.stdin.once('drain', () => { waiters.delete(w); dead ? rej(dead) : res(); });
  });
}

/** Picture-only rebuild: its frames are numbered 0, 1, 2…, so a new frame rate only rescales the clock. */
function setFrameRate(a, fps) {
  if (!(fps > 0) || a.audio) return a;
  a.durationMs = a.durationMs * a.fps.fps / fps;
  a.fps = { ...a.fps, fps, chosen: true };
  return a;
}

module.exports = { detectPcm, placePcm, pcmRoughness, mapVideoOnly, setFrameRate, makePipeWriter, mapWithAudio, makeGapTest, analyze, write, salvageTables, findTables, partialStsc, tileRegion, genericVc, snapFps };
