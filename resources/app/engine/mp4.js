'use strict';
// MP4 / MOV reconstruction from a reference clip ("moov atom not found" repair).
//
// Cameras, drones and phones write media data (mdat) first and the index (moov) last. If
// recording stops abruptly the index is never written and nothing can open the file. A healthy
// clip recorded with the same device and settings tells us the codecs, codec configuration
// (avcC/hvcC, esds, PCM format) and how the device interleaves its tracks. With that we walk the
// orphaned media data, separate video access units from audio and metadata chunks, rebuild the
// timing from the video bitstream itself (picture order counts), and write a playable file.

const fs = require('fs');
const crypto = require('crypto');
const E = require('./ebml');
const { ID } = E;
const ff = require('./ffmpeg');
const { HeaderReader, PrefetchReader, StagedWriter } = require('./io');
const { buildHeader, buildCues } = require('./mkv');
const { BitReader, unescapeRbsp } = require('./h264');

// ------------------------------------------------------------------ boxes
function boxAt(get, pos, limit) {
  const h = get(pos, 16);
  if (h.length < 8) return null;
  let size = h.readUInt32BE(0); const type = h.toString('latin1', 4, 8); let hdr = 8;
  if (size === 1) { if (h.length < 16) return null; size = Number(h.readBigUInt64BE(8)); hdr = 16; }
  else if (size === 0) size = limit - pos;
  if (!/^[\x20-\x7e]{4}$/.test(type) || size < hdr) return null;
  return { type, start: pos, hdr, size, dataStart: pos + hdr, end: pos + size };
}
function* boxes(buf, start, end) {
  let p = start;
  while (p + 8 <= end) {
    const b = boxAt((a, l) => buf.subarray(a, a + l), p, end);
    if (!b || b.end > end) return;
    yield b; p = b.end;
  }
}
const child = (buf, parent, type) => { for (const b of boxes(buf, parent.dataStart, parent.end)) if (b.type === type) return b; return null; };
const path_ = (buf, parent, ...types) => { let b = parent; for (const t of types) { b = b && child(buf, b, t); } return b; };

/** List top-level boxes of a (possibly broken) file. */
function topLevel(reader) {
  const out = []; let p = 0;
  while (p < reader.size) {
    const b = boxAt((a, l) => reader.get(a, l), p, reader.size);
    if (!b) break;
    out.push(b);
    if (b.end > reader.size || b.end <= p) { b.truncated = b.end > reader.size; break; }
    p = b.end;
  }
  return out;
}

// ------------------------------------------------------------------ moov parsing
function parseSampleEntry(buf, stsd) {
  // stsd: version/flags(4) + entry_count(4) + entries
  const e = boxAt((a, l) => buf.subarray(a, a + l), stsd.dataStart + 8, stsd.end);
  if (!e) return null;
  const fourcc = e.type, d = e.dataStart;
  const raw = Buffer.from(buf.subarray(e.start, e.end));
  const info = { fourcc, raw };
  if (['avc1', 'avc3', 'hvc1', 'hev1'].includes(fourcc)) {
    info.width = buf.readUInt16BE(d + 24); info.height = buf.readUInt16BE(d + 26);
    for (const c of boxes(buf, d + 78, e.end)) {
      if (c.type === 'avcC' || c.type === 'hvcC') info.config = Buffer.from(buf.subarray(c.dataStart, c.end));
    }
    info.kind = 'video'; info.codec = fourcc.startsWith('avc') ? 'h264' : 'hevc';
  } else if (['mp4a', 'twos', 'sowt', 'lpcm', 'ipcm', 'in24', 'in32', 'fl32', 'fl64', 'raw ', 'alaw', 'ulaw', 'ac-3', 'ec-3'].includes(fourcc)) {
    info.kind = 'audio';
    const ver = buf.readUInt16BE(d + 8);
    info.channels = buf.readUInt16BE(d + 16); info.bits = buf.readUInt16BE(d + 18);
    info.sampleRate = buf.readUInt32BE(d + 24) / 65536;
    let childStart = d + 28;
    if (ver === 1) childStart += 16;
    if (ver === 2) {
      info.sampleRate = buf.readDoubleBE(d + 32); info.channels = buf.readUInt32BE(d + 40);
      info.bits = buf.readUInt32BE(d + 48); info.lpcmFlags = buf.readUInt32BE(d + 52); info.bytesPerFrame = buf.readUInt32BE(d + 56);
      childStart = d + 64;
    }
    const find = (type, s, e2) => {
      for (const c of boxes(buf, s, e2)) {
        if (c.type === type) return c;
        if (c.type === 'wave') { const r = find(type, c.dataStart, c.end); if (r) return r; }
      }
      return null;
    };
    const esds = find('esds', childStart, e.end);
    if (esds) info.asc = parseEsds(buf.subarray(esds.dataStart + 4, esds.end));
    if (fourcc === 'mp4a') info.codec = 'aac';
    else if (fourcc === 'ac-3' || fourcc === 'ec-3') info.codec = fourcc === 'ac-3' ? 'ac3' : 'eac3';
    else {
      info.codec = 'pcm';
      if (fourcc === 'in24') info.bits = 24; if (fourcc === 'in32' || fourcc === 'fl32') info.bits = 32; if (fourcc === 'fl64') info.bits = 64;
      info.bigEndian = ['twos', 'in24', 'in32', 'fl32', 'fl64'].includes(fourcc) || (fourcc === 'lpcm' && !!(info.lpcmFlags & 2));
      info.float = fourcc.startsWith('fl') || (fourcc === 'lpcm' && !!(info.lpcmFlags & 1));
      if (fourcc === 'raw ') { info.bits = 8; info.unsigned = true; }
      // these formats are big-endian unless a box says otherwise: 'enda' in MOV, 'pcmC' in MP4 (which also has the sample size)
      const enda = ['in24', 'in32', 'fl32', 'fl64'].includes(fourcc) && find('enda', childStart, e.end);
      if (enda && enda.end - enda.dataStart >= 2 && buf.readUInt16BE(enda.dataStart) === 1) info.bigEndian = false;
      if (fourcc === 'ipcm') {
        const c = find('pcmC', childStart, e.end), told = c && c.end - c.dataStart >= 6;
        info.bigEndian = !(told && (buf[c.dataStart + 4] & 1));
        if (told && [16, 24, 32].includes(buf[c.dataStart + 5])) info.bits = buf[c.dataStart + 5];
      }
      info.blockAlign = info.bytesPerFrame || (info.channels * info.bits / 8);
    }
  } else info.kind = 'data';
  return info;
}

function parseEsds(b) {
  // walk descriptors: tag(1) + size(1-4, 7-bit continuation)
  let p = 0;
  const desc = () => { const tag = b[p++]; let size = 0, k = 0, c; do { c = b[p++]; size = (size << 7) | (c & 0x7F); } while ((c & 0x80) && ++k < 4); return { tag, size, start: p }; };
  while (p < b.length) {
    const d = desc();
    if (d.tag === 0x03) { p = d.start + 2; const f = b[p++]; if (f & 0x80) p += 2; if (f & 0x40) p += 1 + b[p]; if (f & 0x20) p += 2; continue; }
    if (d.tag === 0x04) { p = d.start + 13; continue; }
    if (d.tag === 0x05) return Buffer.from(b.subarray(d.start, d.start + d.size));
    p = d.start + d.size;
  }
  return null;
}

function readTable(buf, box, kind) {
  if (!box) return null;
  const d = box.dataStart + 4, n = buf.readUInt32BE(d); const out = [];
  if (kind === 'stts' || kind === 'ctts') for (let i = 0; i < n; i++) out.push([buf.readUInt32BE(d + 4 + i * 8), buf.readInt32BE(d + 8 + i * 8)]);
  if (kind === 'stsc') for (let i = 0; i < n; i++) out.push([buf.readUInt32BE(d + 4 + i * 12), buf.readUInt32BE(d + 8 + i * 12)]);
  if (kind === 'stco') for (let i = 0; i < n; i++) out.push(buf.readUInt32BE(d + 4 + i * 4));
  if (kind === 'co64') for (let i = 0; i < n; i++) out.push(Number(buf.readBigUInt64BE(d + 4 + i * 8)));
  if (kind === 'stss') for (let i = 0; i < n; i++) out.push(buf.readUInt32BE(d + 4 + i * 4));
  return out;
}

/** Parse a moov box into track descriptions with their chunk layout. */
function parseMoov(buf, fileSize = Infinity) {
  const moov = { dataStart: 0, end: buf.length };
  const tracks = [];
  for (const trak of boxes(buf, moov.dataStart, moov.end)) {
    if (trak.type !== 'trak') continue;
    const tkhd = child(buf, trak, 'tkhd'); const mdia = child(buf, trak, 'mdia');
    if (!tkhd || !mdia) continue;
    const tv = buf[tkhd.dataStart];
    const id = buf.readUInt32BE(tkhd.dataStart + (tv === 1 ? 20 : 12));
    const mdhd = child(buf, mdia, 'mdhd'); const hdlr = child(buf, mdia, 'hdlr');
    const mv = buf[mdhd.dataStart];
    const timescale = buf.readUInt32BE(mdhd.dataStart + (mv === 1 ? 20 : 12));
    const handler = buf.toString('latin1', hdlr.dataStart + 8, hdlr.dataStart + 12);
    const stbl = path_(buf, mdia, 'minf', 'stbl'); if (!stbl) continue;
    const stsd = child(buf, stbl, 'stsd');
    const entry = stsd ? parseSampleEntry(buf, stsd) : null;
    const stsz = child(buf, stbl, 'stsz');
    let sizes = [], fixedSize = 0;
    if (stsz) {
      fixedSize = buf.readUInt32BE(stsz.dataStart + 4); const n = buf.readUInt32BE(stsz.dataStart + 8);
      // a damaged count must not make us build a table bigger than the file could ever hold
      if (fixedSize && n * fixedSize > fileSize) throw new Error('The clip\'s index is damaged (more samples than the file can hold)');
      if (!fixedSize) for (let i = 0; i < n; i++) sizes.push(buf.readUInt32BE(stsz.dataStart + 12 + i * 4)); else sizes = new Array(n).fill(fixedSize); }
    const stts = readTable(buf, child(buf, stbl, 'stts'), 'stts') || [];
    const stsc = readTable(buf, child(buf, stbl, 'stsc'), 'stsc') || [];
    const offsets = readTable(buf, child(buf, stbl, 'stco'), 'stco') || readTable(buf, child(buf, stbl, 'co64'), 'co64') || [];
    const stss = readTable(buf, child(buf, stbl, 'stss'), 'stss');
    // edit list: first media_time (priming / B-frame delay)
    let mediaTime = 0;
    const elst = path_(buf, trak, 'edts', 'elst');
    if (elst) {
      const v = buf[elst.dataStart], n = buf.readUInt32BE(elst.dataStart + 4);
      for (let i = 0; i < n; i++) {
        const o = elst.dataStart + 8 + i * (v === 1 ? 20 : 12);
        const mt = v === 1 ? Number(buf.readBigInt64BE(o + 8)) : buf.readInt32BE(o + 4);
        if (mt >= 0) { mediaTime = mt; break; }
      }
    }
    // expand chunks
    const chunks = []; let s = 0;
    for (let c = 0; c < offsets.length; c++) {
      let per = 0; for (const [first, spc] of stsc) if (first - 1 <= c) per = spc;
      let bytes = 0; for (let k = 0; k < per && s + k < sizes.length; k++) bytes += sizes[s + k];
      chunks.push({ track: id, offset: offsets[c], samples: per, bytes, firstSample: s });
      s += per;
    }
    let dominantDelta = 0, best = 0; for (const [cnt, dl] of stts) if (cnt > best) { best = cnt; dominantDelta = dl; }
    tracks.push({ id, handler, timescale, entry, kind: entry ? entry.kind : 'data', codec: entry && entry.codec, sizes, fixedSize, stts, stss, chunks, sampleDelta: dominantDelta, mediaTime });
  }
  return tracks;
}

function readReference(file) {
  const r = new E.FileReader(file, 8 << 20);
  try {
    const top = topLevel(r);
    const moovBox = top.find(b => b.type === 'moov');
    if (!moovBox) throw new Error('The reference clip has no index (moov) either — choose a clip that plays');
    const buf = Buffer.from(r.get(moovBox.dataStart, moovBox.end - moovBox.dataStart));
    const tracks = parseMoov(buf, r.size);
    const ftyp = top.find(b => b.type === 'ftyp');
    return { tracks, ftyp: ftyp ? Buffer.from(r.get(ftyp.start, ftyp.size)) : null, brand: ftyp ? r.get(ftyp.dataStart, 4).toString('latin1') : '' };
  } finally { r.close(); }
}

/** Interleaving model: per track chunk statistics + which non-video chunks sit between video chunks. */
function learnLayout(ref) {
  const all = ref.tracks.flatMap(t => t.chunks.map(c => ({ ...c }))).sort((a, b) => a.offset - b.offset);
  const video = ref.tracks.find(t => t.kind === 'video');
  const stats = {};
  for (const t of ref.tracks) {
    const sizes = new Map(); for (const c of t.chunks) sizes.set(c.bytes, (sizes.get(c.bytes) || 0) + 1);
    const bs = t.chunks.map(c => c.bytes);
    let mn = Infinity, mx = 0, ms = 0;
    for (const b of bs) { if (b < mn) mn = b; if (b > mx) mx = b; }
    for (const z of t.sizes) if (z > ms) ms = z;
    stats[t.id] = { sizes: [...sizes.entries()].sort((a, b) => b[1] - a[1]).map(x => x[0]), min: mn === Infinity ? 0 : mn, max: mx, maxSample: ms };
  }
  // sequences of non-video track ids between two video chunks
  const seqs = new Map(); let cur = [];
  for (const c of all) {
    if (video && c.track === video.id) { if (cur.length) { const k = cur.join(','); seqs.set(k, (seqs.get(k) || 0) + 1); } cur = []; }
    else cur.push(c.track);
  }
  const sequences = [...seqs.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ tracks: k.split(',').map(Number), n }));
  const firstTrack = all.length ? all[0].track : null;
  return { stats, sequences, firstTrack, patterns: soundPatterns(ref, all, video) };
}

/**
 * Several uncompressed sound tracks (one per microphone) lie back to back between the pictures, with nothing in the
 * data to tell where one ends. The clip shows how: every stretch between two pictures, with the size of each chunk in it.
 * `ending` is what follows the clip's last picture: usually more sound than anywhere else.
 * Null when there is nothing to split (one sound track, or compressed sound, whose chunk sizes can't be known).
 */
function soundPatterns(ref, all, video) {
  const audio = ref.tracks.filter(t => t.kind === 'audio');
  if (!video || audio.length < 2 || !audio.every(t => t.codec === 'pcm' && t.entry.blockAlign > 0)) return null;
  const found = new Map(); let cur = [];
  const total = chunks => chunks.reduce((a, x) => a + x.bytes, 0);
  for (const c of all) {
    if (c.track !== video.id) { cur.push({ track: c.track, bytes: c.bytes }); continue; }
    if (cur.length) {
      const k = cur.map(x => x.track + ':' + x.bytes).join(',');
      const p = found.get(k); if (p) p.n++; else found.set(k, { chunks: cur, total: total(cur), n: 1 });
    }
    cur = [];
  }
  const list = [...found.values()].sort((a, b) => b.n - a.n);
  const ending = cur.length ? { chunks: cur, total: total(cur), n: 1 } : null;
  if (!list.length && ending) list.push(ending);            // a clip so short that all its sound follows its only stretch of pictures
  return list.length ? { list, ending, max: Math.max(...list.map(p => p.total), ending ? ending.total : 0) } : null;
}

/**
 * Divides `len` bytes of sound between its tracks. `clock` (track id → seconds so far) is moved on.
 * A stretch of a size seen in the clip is divided as it was there; when two divisions have the same size, the one that keeps
 * the tracks in step wins. Any other size is divided in the proportions of the nearest one. `tail`: the recording stopped
 * inside this stretch, so its chunks keep their sizes and the last ones are cut short or missing.
 */
function splitSound(len, patterns, tracks, clock, tail) {
  const info = id => tracks.find(t => t.id === id);
  const whole = (id, n) => { const t = info(id); return t.kind === 'audio' ? n - n % t.entry.blockAlign : n; };
  const secs = (id, n) => { const t = info(id); return t.kind === 'audio' ? n / t.entry.blockAlign / t.entry.sampleRate : 0; };
  const outOfStep = chunks => {
    const c = { ...clock }; for (const x of chunks) if (x.track in c) c[x.track] += secs(x.track, x.bytes);
    const v = Object.values(c); return Math.max(...v) - Math.min(...v);
  };
  let chunks = null;
  if (tail) {
    const all = patterns.ending ? [...patterns.list, patterns.ending] : patterns.list;
    const big = all.filter(p => p.total >= len).sort((a, b) => a.total - b.total)[0] || all.reduce((a, b) => (b.total > a.total ? b : a));
    let rest = len;
    chunks = big.chunks.map(x => { const n = Math.min(rest, x.bytes); rest -= n; return { track: x.track, bytes: n }; });
  } else {
    let best = Infinity;
    for (const p of patterns.list) if (p.total === len) { const o = outOfStep(p.chunks); if (o < best - 1e-9) { best = o; chunks = p.chunks; } }
    if (!chunks) {
      const near = patterns.list.reduce((a, b) => (Math.abs(b.total - len) < Math.abs(a.total - len) ? b : a));
      const data = near.chunks.reduce((a, x) => a + (info(x.track).kind === 'audio' ? 0 : x.bytes), 0);
      const sound = near.total - data, room = len - data;
      if (sound <= 0 || room <= 0) return null;
      let done = 0, given = 0;
      chunks = near.chunks.map(x => {
        if (info(x.track).kind !== 'audio') return x;
        done += x.bytes; const n = whole(x.track, Math.round(room * done / sound) - given); given += n;
        return { track: x.track, bytes: n };
      });
    }
  }
  const out = []; let at = 0;
  for (const x of chunks) { const n = whole(x.track, x.bytes); if (n > 0) { out.push({ track: x.track, at, size: n }); if (x.track in clock) clock[x.track] += secs(x.track, n); } at += x.bytes; }
  return out;
}

// ------------------------------------------------------------------ bitstream helpers
function avcConfig(cfg) {
  const L = (cfg[4] & 3) + 1; const nsps = cfg[5] & 31; let p = 6; const sps = [], pps = [];
  for (let i = 0; i < nsps; i++) { const n = cfg.readUInt16BE(p); sps.push(cfg.subarray(p + 2, p + 2 + n)); p += 2 + n; }
  const npps = cfg[p++]; for (let i = 0; i < npps; i++) { const n = cfg.readUInt16BE(p); pps.push(cfg.subarray(p + 2, p + 2 + n)); p += 2 + n; }
  return { lengthSize: L, sps, pps };
}
function hevcConfig(cfg) {
  const L = (cfg[21] & 3) + 1; const n = cfg[22]; let p = 23; const sets = { 32: [], 33: [], 34: [] };
  for (let i = 0; i < n; i++) {
    const type = cfg[p] & 0x3F; const cnt = cfg.readUInt16BE(p + 1); p += 3;
    for (let k = 0; k < cnt; k++) { const len = cfg.readUInt16BE(p); if (sets[type]) sets[type].push(cfg.subarray(p + 2, p + 2 + len)); p += 2 + len; }
  }
  return { lengthSize: L, vps: sets[32], sps: sets[33], pps: sets[34] };
}

function parseAvcSps(nal) {
  const r = new BitReader(unescapeRbsp(nal, 1, 256));
  const profile = r.u(8); r.u(8); r.u(8); r.ue();
  let sepColour = 0;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    const cf = r.ue(); if (cf === 3) sepColour = r.u(1);
    r.ue(); r.ue(); r.u(1);
    if (r.u(1)) for (let i = 0; i < (cf !== 3 ? 8 : 12); i++) if (r.u(1)) { let last = 8, next = 8; for (let j = 0; j < (i < 6 ? 16 : 64); j++) { if (next) { next = (last + r.se() + 256) % 256; } last = next || last; } }
  }
  const fnb = r.ue() + 4; const pocType = r.ue(); let pocb = 0;
  if (pocType === 0) pocb = r.ue() + 4;
  else if (pocType === 1) { r.u(1); r.se(); r.se(); const n = r.ue(); for (let i = 0; i < n; i++) r.se(); }
  r.ue(); r.u(1); r.ue(); r.ue();
  const frameMbsOnly = r.u(1);
  return { fnb, pocType, pocb, frameMbsOnly, sepColour };
}
function parseHevcSps(nal) {
  const r = new BitReader(unescapeRbsp(nal, 2, 256));
  r.u(4); const maxSub = r.u(3); r.u(1);
  r.u(8); r.u(32); r.u(32); r.u(16); r.u(8); // general PTL (96 bits)
  const subP = [], subL = [];
  for (let i = 0; i < maxSub; i++) { subP.push(r.u(1)); subL.push(r.u(1)); }
  if (maxSub > 0) for (let i = maxSub; i < 8; i++) r.u(2);
  for (let i = 0; i < maxSub; i++) { if (subP[i]) { r.u(32); r.u(32); r.u(24); } if (subL[i]) r.u(8); }
  r.ue(); const cf = r.ue(); let sep = 0; if (cf === 3) sep = r.u(1);
  const width = r.ue(), height = r.ue();
  if (r.u(1)) { r.ue(); r.ue(); r.ue(); r.ue(); }
  r.ue(); r.ue();
  const pocb = r.ue() + 4;
  return { pocb, sepColour: sep, width, height };
}
function parseHevcPps(nal) {
  const r = new BitReader(unescapeRbsp(nal, 2, 64));
  r.ue(); r.ue();
  return { depSlices: r.u(1), outputFlag: r.u(1), extraBits: r.u(3) };
}

/** Codec-specific helpers: NAL validity, AU boundaries, POC. */
function makeVideoCodec(entry) {
  if (entry.codec === 'h264') {
    const cfg = avcConfig(entry.config); const sps = parseAvcSps(cfg.sps[0]);
    const ppsIds = new Set(cfg.pps.map(p => { const r = new BitReader(unescapeRbsp(p, 1, 16)); return r.ue(); }));
    return {
      codec: 'h264', L: cfg.lengthSize, cfg, hdrLen: 1,
      // first slice of a picture: first_mb_in_slice = 0, valid slice_type, a PPS the stream really has
      plausibleFirstSlice: n => {
        try {
          const t = n[0] & 31; if ((t === 5) && (n[0] >> 5) === 0) return false;
          const r = new BitReader(unescapeRbsp(n, 1, 24));
          if (r.ue() !== 0) return false; const st = r.ue(); if (st > 9) return false;
          if (t === 5 && st % 5 !== 2 && st % 5 !== 4) return false;
          return ppsIds.has(r.ue());
        } catch (_) { return false; }
      },
      validType: h => (h & 0x80) === 0 && [1, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 19, 20].includes(h & 31),
      isSlice: n => { const t = n[0] & 31; return t === 1 || t === 5; },
      startsAU: (n, auHasSlice) => { const t = n[0] & 31; if (t === 9) return true; if (!auHasSlice) return false; if ([6, 7, 8].includes(t)) return true; return (t === 1 || t === 5) && (n[1] & 0x80) !== 0; },
      isKey: types => types.includes(5),
      poc: (n, st) => {
        const t = n[0] & 31; const refIdc = n[0] >> 5;
        const r = new BitReader(unescapeRbsp(n, 1, 48));
        r.ue(); r.ue(); r.ue(); if (sps.sepColour) r.u(2);
        r.u(sps.fnb); if (!sps.frameMbsOnly && r.u(1)) r.u(1);
        if (t === 5) r.ue();
        if (sps.pocType !== 0) { st.n = (t === 5 ? 0 : st.n + 1); return { poc: st.n * 2, reset: t === 5 }; }
        const lsb = r.u(sps.pocb), max = 2 ** sps.pocb;
        if (t === 5) { st.prevMsb = 0; st.prevLsb = 0; }
        let msb = st.prevMsb;
        if (lsb < st.prevLsb && st.prevLsb - lsb >= max / 2) msb += max; else if (lsb > st.prevLsb && lsb - st.prevLsb > max / 2) msb -= max;
        if (refIdc) { st.prevMsb = msb; st.prevLsb = lsb; }
        return { poc: msb + lsb, reset: t === 5 };
      },
    };
  }
  const cfg = hevcConfig(entry.config); const sps = parseHevcSps(cfg.sps[0]); const pps = parseHevcPps(cfg.pps[0]);
  const T = n => (n[0] >> 1) & 0x3F;
  const ppsIds = new Set(cfg.pps.map(p => new BitReader(unescapeRbsp(p, 2, 16)).ue()));
  return {
    codec: 'hevc', L: cfg.lengthSize, cfg, hdrLen: 2,
    plausibleFirstSlice: n => {
      try {
        const t = T(n);
        const r = new BitReader(unescapeRbsp(n, 2, 24));
        if (!r.u(1)) return false; if (t >= 16 && t <= 23) r.u(1);
        if (!ppsIds.has(r.ue())) return false;
        r.u(pps.extraBits); const st = r.ue(); if (st > 2) return false;
        if (t >= 16 && t <= 21 && st !== 2) return false;
        return true;
      } catch (_) { return false; }
    },
    validType: (h, h2) => (h & 0x80) === 0 && (((h & 1) << 5) | (h2 >> 3)) === 0 && (h2 & 7) !== 0 && ((T([h]) <= 21 && (T([h]) < 10 || T([h]) >= 16)) || (T([h]) >= 32 && T([h]) <= 40)),
    isSlice: n => T(n) <= 21,
    startsAU: (n, auHasSlice) => { const t = T(n); if (t === 35) return true; if (!auHasSlice) return false; if ([32, 33, 34, 39].includes(t)) return true; return t <= 21 && (n[2] & 0x80) !== 0; },
    isKey: types => types.some(t => t >= 16 && t <= 21),
    poc: (n, st) => {
      const t = T(n), tid = (n[1] & 7) - 1;
      const r = new BitReader(unescapeRbsp(n, 2, 48));
      const first = r.u(1); if (t >= 16 && t <= 23) r.u(1);
      r.ue(); if (!first) return null;
      r.u(pps.extraBits); r.ue(); if (pps.outputFlag) r.u(1); if (sps.sepColour) r.u(2);
      if (t === 19 || t === 20) { st.prevMsb = 0; st.prevLsb = 0; st.started = true; return { poc: 0, reset: true }; }
      const lsb = r.u(sps.pocb), max = 2 ** sps.pocb;
      let msb;
      if (t >= 16 && t <= 21 && !st.started) { msb = 0; st.started = true; }
      else { msb = st.prevMsb; if (lsb < st.prevLsb && st.prevLsb - lsb >= max / 2) msb += max; else if (lsb > st.prevLsb && lsb - st.prevLsb > max / 2) msb -= max; }
      const nonRefSub = t <= 14 && t % 2 === 0;
      if (tid === 0 && !(t >= 6 && t <= 9) && !nonRefSub) { st.prevMsb = msb; st.prevLsb = lsb; }
      return { poc: msb + lsb, reset: t >= 16 && t <= 18 && false };
    },
  };
}

// ------------------------------------------------------------------ walking the orphaned mdat
/**
 * Try to read a run of video access units starting at pos.
 * Returns {aus:[{pos,size,types,firstSlicePos}], end} or null if pos isn't video.
 */
const EP = [Buffer.from([0, 0, 0]), Buffer.from([0, 0, 1]), Buffer.from([0, 0, 2])];
/**
 * NAL units never contain 00 00 00/01/02 (emulation prevention) and never end in a zero byte.
 * A reader may carry a cache (hr.sane, a Map) so a walk that checks the same frame several times
 * scans its bytes once.
 */
function nalSane(hr, pos, len, deep) {
  if (hr.get(pos + len - 1, 1)[0] === 0) return false;
  if (!deep) return true;
  const seen = hr.sane ? hr.sane.get(pos) : undefined;
  if (seen !== undefined) return seen;
  // read in growing pieces and stop at the first impossible pattern: a fake start that claims megabytes
  // usually fails within its first few kilobytes. Pieces overlap by 2 bytes so no pattern is missed.
  const n = Math.min(len, 4 << 20);
  let ok = true;
  for (let off = 0, step = 16 << 10; off < n && ok; off += step, step = Math.min(step * 4, 4 << 20)) {
    const s = off ? off - 2 : 0, m = Math.min(off + step, n) - s;
    const b = m <= hr.block ? hr.get(pos + s, m) : hr.peek(pos + s, m);
    for (const pat of EP) if (b.indexOf(pat) >= 0) { ok = false; break; }
  }
  if (hr.sane) { if (hr.sane.size >= 8192) hr.sane.clear(); hr.sane.set(pos, ok); }
  return ok;
}

/** `batch`: hand a long run back in parts (`more` is set, `end` is where the next part starts), so a caller can hear Cancel in between. */
function readVideoRun(hr, pos, end, vc, maxNal, maxAus = Infinity, deepAus = 0, batch = Infinity) {
  const aus = []; let cur = null; let p = pos;
  const L = vc.L;
  while (p + L + vc.hdrLen <= end && aus.length < maxAus) {
    const h = hr.get(p, L + 3);
    let len = 0; for (let i = 0; i < L; i++) len = len * 256 + h[i];
    if (len < vc.hdrLen + 1 || len > maxNal || p + L + len > end || !vc.validType(h[L], h[L + 1])) break;
    if (!nalSane(hr, p + L, len, aus.length < deepAus)) break;
    const nal = Buffer.from(hr.get(p + L, Math.min(len, 64)));
    if (vc.isSlice(nal) && nal.length > vc.hdrLen && vc.codec === 'h264') {
      // slice sanity: slice_type ue must be 0..9 and pps_id small
      try { const r = new BitReader(unescapeRbsp(nal, 1, 16)); r.ue(); if (r.ue() > 9 || r.ue() > 255) break; } catch (_) { break; }
    }
    if (!cur || vc.startsAU(nal, cur.hasSlice)) {
      if (cur) aus.push(cur);
      if (aus.length >= batch && aus.some(a => a.hasSlice)) return { aus: aus.filter(a => a.hasSlice), end: p, more: true };
      cur = { pos: p, size: 0, types: [], hasSlice: false, firstSlicePos: -1 };
    }
    if (vc.isSlice(nal) && !cur.hasSlice) {
      if (!vc.plausibleFirstSlice(nal)) { cur = null; break; }   // not a real picture start: the run ends here
      cur.hasSlice = true; cur.firstSlicePos = p + L;
    }
    cur.size += L + len; cur.types.push(vc.codec === 'h264' ? nal[0] & 31 : (nal[0] >> 1) & 0x3F);
    p += L + len;
  }
  if (cur && cur.hasSlice) aus.push(cur);
  const good = aus.filter(a => a.hasSlice);
  if (!good.length) return null;
  const last = good[good.length - 1];
  return { aus: good, end: last.pos + last.size };
}

/** Is there a convincing video run at q? (at least one complete AU followed by plausible data) */
function videoStartsAt(hr, q, end, vc, maxNal) {
  const r = readVideoRun(hr, q, end, vc, maxNal, 2, 2);
  return !!(r && r.aus.length);
}

/**
 * Walk the media data. Returns {video:[au], audio:{trackId:[chunk]}, skipped:[...], end}.
 */
async function walkMdat(file, start, end, model, { onProgress, signal } = {}) {
  const hr = new HeaderReader(file, { block: 64 * 1024 });
  try {
    const vt = model.video; const vc = model.vc;
    const maxNal = Math.max(2 << 20, (model.layout.stats[vt.id].maxSample || 0) * 8);
    const others = model.ref.tracks.filter(t => t.id !== vt.id);
    const video = []; const chunks = {}; for (const t of others) chunks[t.id] = [];
    const skipped = [];
    let pos = start, lastReport = 0, more = false; const pause = ff.makePause(signal);
    const seqs = model.layout.sequences.length ? model.layout.sequences : [{ tracks: others.filter(t => t.kind === 'audio').map(t => t.id), n: 1 }];
    const patterns = model.layout.patterns, clock = {};
    if (patterns) for (const t of others) if (t.kind === 'audio') clock[t.id] = 0;
    // non-video chunk(s) between video runs
    const assignRegion = (a, b, tail) => {
      if (b <= a) return;
      const len = b - a;
      if (patterns) {
        const parts = splitSound(len, patterns, model.ref.tracks, clock, tail);
        if (parts) for (const c of parts) chunks[c.track].push({ pos: a + c.at, size: c.size });
        else skipped.push({ pos: a, size: len, reason: 'unassigned' });
        return;
      }
      // choose the interleave sequence whose fixed-size members fit
      for (const s of seqs) {
        let rest = len; const fixed = [];
        for (const tid of s.tracks) {
          const t = model.ref.tracks.find(x => x.id === tid); const st = model.layout.stats[tid];
          if (t.kind === 'audio' && t.codec !== 'pcm') continue;                 // variable size: takes the remainder
          if (t.kind === 'audio' && t.codec === 'pcm') continue;                 // pcm: remainder (size depends on timing)
          const sz = st.sizes.find(x => x <= rest) || null;                      // metadata: fixed chunk size
          if (sz == null) { rest = -1; break; }
          fixed.push([tid, sz]); rest -= sz;
        }
        if (rest < 0) continue;
        const flex = s.tracks.filter(tid => { const t = model.ref.tracks.find(x => x.id === tid); return t.kind === 'audio'; });
        let p = a, given = false;
        for (const tid of s.tracks) {
          const f = fixed.find(x => x[0] === tid);
          if (f) { chunks[tid].push({ pos: p, size: f[1] }); p += f[1]; continue; }
          if (flex[0] === tid && !given) {       // once: two chunks of one track in a row are one stretch of sound
            given = true;
            const t = model.ref.tracks.find(x => x.id === tid);
            let size = rest; if (t.codec === 'pcm') size -= size % t.entry.blockAlign;
            if (size > 0) chunks[tid].push({ pos: p, size });
            p += rest;
          }
        }
        return;
      }
      skipped.push({ pos: a, size: len, reason: 'unassigned' });
    };
    while (pos < end) {
      await pause();
      if (onProgress && pos - lastReport > 16 << 20) { lastReport = pos; onProgress((pos - start) / (end - start), { frames: video.length }); }
      const run = readVideoRun(hr, pos, end, vc, maxNal, Infinity, more ? 0 : 1, 64);
      more = !!(run && run.more);
      if (run) {
        for (const au of run.aus) video.push(au);
        pos = run.end;
        continue;
      }
      // not video: find where the next video run starts
      const st0 = Math.max(1, Math.min(...others.filter(t => t.kind === 'audio' && t.codec === 'pcm').map(t => t.entry.blockAlign), 1));
      let q = -1;
      const maxGap = Math.max(64 << 20, ...others.map(t => model.layout.stats[t.id].max * 8));
      const stop = Math.min(end, pos + maxGap);
      // try expected chunk sizes first, then scan
      for (const s of seqs.slice(0, 3)) {
        const fixedOnly = s.tracks.every(tid => { const t = model.ref.tracks.find(x => x.id === tid); return t.kind === 'data' || (t.codec === 'pcm' && model.layout.stats[tid].sizes.length <= 3); });
        if (!fixedOnly) continue;
        for (const tid of s.tracks) {
          for (const sz of model.layout.stats[tid].sizes.slice(0, 8)) {
            const cand = pos + sz;
            if (cand < end && videoStartsAt(hr, cand, end, vc, maxNal)) { q = cand; break; }
          }
          if (q >= 0) break;
        }
        if (q >= 0) break;
      }
      if (q < 0) {
        const step = st0;
        for (let c = pos + step, i = 1; c < stop; c += step, i++) {
          if (!(i & 0xFFFF)) await pause();
          const h = hr.get(c, vc.L + 2);
          if (h.length < vc.L + 2) break;
          let len = 0; for (let i = 0; i < vc.L; i++) len = len * 256 + h[i];
          if (len < 2 || len > maxNal || c + vc.L + len > end || !vc.validType(h[vc.L], h[vc.L + 1])) continue;
          if (videoStartsAt(hr, c, end, vc, maxNal)) { q = c; break; }
        }
      }
      if (q < 0) { if (end - pos > 1024) skipped.push({ pos, size: end - pos, reason: 'tail' }); assignRegion(pos, Math.min(end, pos + (patterns ? patterns.max : (model.layout.stats[seqs[0].tracks[0]] || {}).max || 0)), true); break; }
      assignRegion(pos, q);
      pos = q;
    }
    if (onProgress) onProgress(1, { frames: video.length });
    return { video, chunks, skipped, readBytes: hr.bytesRead };
  } finally { hr.close(); }
}

/** Display order + keyframes from the bitstream itself. */
function computeTiming(file, video, vc) {
  const hr = new HeaderReader(file, { block: 4096 });
  try {
    const st = { prevMsb: 0, prevLsb: 0, n: 0, started: false };
    let period = 0;
    for (const au of video) {
      au.key = vc.isKey(au.types);
      const nal = hr.get(au.firstSlicePos, 64);
      let r = null; try { r = vc.poc(Buffer.from(nal), st); } catch (_) { r = null; }
      if (au.key && vc.codec === 'h264' && au.types.includes(5)) period++;
      if (au.key && vc.codec === 'hevc' && au.types.some(t => t === 19 || t === 20)) period++;
      au.period = period; au.poc = r ? r.poc : (au.poc || 0);
    }
    // display index: sort within each POC period, then concatenate
    const order = video.map((au, i) => i).sort((a, b) => video[a].period - video[b].period || video[a].poc - video[b].poc || a - b);
    order.forEach((idx, d) => { video[idx].display = d; });
    let reorder = 0; video.forEach((au, i) => { reorder = Math.max(reorder, i - au.display); });
    return { reorder };
  } finally { hr.close(); }
}

// ------------------------------------------------------------------ output
const PCM_IDS = info => (info.float ? 'A_PCM/FLOAT/IEEE' : info.bigEndian ? 'A_PCM/INT/BIG' : 'A_PCM/INT/LIT');

/**
 * Write an MKV with the recovered samples (video AUs + audio chunks), in file order.
 * AAC chunks become multi-frame blocks (decoded later); PCM chunks are copied as-is.
 */
async function writeRecovered(file, outPath, model, walk, { onProgress, signal, maxSeconds } = {}) {
  const vt = model.video; const vEntry = vt.entry;
  const frameNs = 1e9 * vt.sampleDelta / vt.timescale;
  const audioTracks = model.ref.tracks.filter(t => t.kind === 'audio' && walk.chunks[t.id] && walk.chunks[t.id].length && ['pcm', 'aac', 'ac3', 'eac3'].includes(t.codec));
  const tracks = [{ number: 1, type: 1, codecId: vt.codec === 'h264' ? 'V_MPEG4/ISO/AVC' : 'V_MPEGH/ISO/HEVC', codecPrivate: vEntry.config,
    width: vEntry.width, height: vEntry.height, defaultDurationNs: frameNs, lang: 'und' }];
  audioTracks.forEach((t, i) => {
    const e = t.entry;
    tracks.push({ number: 2 + i, type: 2, lang: 'und', sampleRate: e.sampleRate, channels: e.channels, bitDepth: e.codec === 'pcm' ? e.bits : undefined,
      codecId: e.codec === 'pcm' ? PCM_IDS(e) : e.codec === 'aac' ? 'A_AAC' : e.codec === 'ac3' ? 'A_AC3' : 'A_EAC3', codecPrivate: e.codec === 'aac' ? e.asc : undefined, srcTrack: t.id });
  });
  // events in file order
  const ev = [];
  const maxPts = maxSeconds ? maxSeconds * 1e9 : Infinity;
  // a loop, not Math.max(...list): spreading a long recording's frames (≈130,000+) overflows the stack
  let shift = 0; walk.video.forEach((au, i) => { if (i - au.display > shift) shift = i - au.display; });
  walk.video.forEach((au, i) => { const ptsNs = (au.display) * frameNs; if (ptsNs <= maxPts) ev.push({ pos: au.pos, size: au.size, track: 1, tsNs: ptsNs, key: au.key, dtsIdx: i }); });
  audioTracks.forEach((t, i) => {
    const e = t.entry; let samples = 0;
    for (const c of walk.chunks[t.id]) {
      const tsNs = samples / e.sampleRate * 1e9;
      if (tsNs <= maxPts) ev.push({ pos: c.pos, size: c.size, track: 2 + i, tsNs, key: true });
      samples += e.codec === 'pcm' ? c.size / e.blockAlign : (t.sizes.length && t.chunks.length ? 0 : 0);
      if (e.codec !== 'pcm') samples += estimateFrames(t, c.size) * (t.sampleDelta || 1024);
    }
  });
  ev.sort((a, b) => a.pos - b.pos);
  const reader = new PrefetchReader(file);
  const out = new StagedWriter(outPath);
  try {
    const hdr = buildHeader({ tracks, timescale: 1e6, title: 'Recovered by VideoRescue', segmentSize: 0 });
    await out.write(hdr.buf);
    const segStart = hdr.segStart; const cues = [];
    let cluster = null, maxTs = 0, n = 0, lastReport = 0;
    const flush = async () => {
      if (!cluster || !cluster.parts.length) return;
      const tcEl = E.elUint(ID.Timecode, cluster.tc);
      const bodyLen = tcEl.length + cluster.parts.reduce((a, b) => a + b.length, 0);
      if (cluster.cue !== null) cues.push({ t: cluster.cue, track: 1, pos: out.pos - segStart });
      await out.write(Buffer.concat([E.encId(ID.Cluster), E.encSize(bodyLen, 8), tcEl]));
      for (const p of cluster.parts) await out.write(p);
      cluster = null;
    };
    for (const e of ev) {
      if (signal && signal.aborted) throw new Error('Cancelled');
      const tsMs = Math.round(e.tsNs / 1e6);
      if (cluster && (tsMs - cluster.tc > 30000 || tsMs - cluster.tc < -30000 || cluster.bytes > (8 << 20) || (e.track === 1 && e.key && cluster.bytes > (1 << 20)))) await flush();
      if (!cluster) cluster = { tc: Math.max(0, tsMs - 2000), parts: [], bytes: 0, cue: null };
      await reader.ensure(e.pos, e.size);
      const payload = reader.get(e.pos, e.size);
      const head = Buffer.alloc(4); head[0] = 0x80 | e.track; head.writeInt16BE(tsMs - cluster.tc, 1); head[3] = e.key ? 0x80 : 0;
      const block = Buffer.concat([E.encId(ID.SimpleBlock), E.encSize(4 + payload.length), head, payload]);
      cluster.parts.push(block); cluster.bytes += block.length;
      if (e.track === 1 && e.key && cluster.cue === null) cluster.cue = tsMs;
      maxTs = Math.max(maxTs, tsMs); n++;
      if (onProgress && e.pos - lastReport > 32 << 20) { lastReport = e.pos; onProgress(e.pos / reader.size, { frames: n }); }
    }
    await flush();
    const cuesAt = out.pos - segStart;
    await out.write(buildCues(cues));
    await out.patch(hdr.segSizeAt, E.encSize(out.pos - segStart, 8));
    const d = Buffer.alloc(8); d.writeDoubleBE(maxTs + frameNs / 1e6); await out.patch(hdr.durAt, d);
    let sp = hdr.seekHeadAt + hdr.seekHeadHdr;
    for (const [id, p] of [[ID.Info, hdr.rel[ID.Info]], [ID.Tracks, hdr.rel[ID.Tracks]], [ID.Cues, cuesAt]]) {
      const entry = E.el(ID.Seek, [E.el(ID.SeekID, E.encId(id)), E.el(ID.SeekPosition, E.uintBytes(p, 8))]);
      await out.patch(sp, entry); sp += entry.length;
    }
    const total = out.pos;
    await out.close();
    fs.truncateSync(outPath, total);
    return { tracks, durationMs: maxTs + frameNs / 1e6, blocks: n, bytes: total, shift };
  } finally {
    await reader.close();
    await out.close().catch(() => {});      // on Cancel or an error the output file must not stay open (closing twice is harmless)
  }
}

function estimateFrames(t, bytes) {
  // average compressed frame size from the reference (AAC/AC-3 chunk timing)
  const avg = t.sizes.length ? t.sizes.reduce((a, b) => a + b, 0) / t.sizes.length : 0;
  return avg ? Math.max(1, Math.round(bytes / avg)) : 1;
}

/** Analyse a moov-less file against a reference. */
async function analyzeOrphan(file, refFile, { onProgress, signal, log = () => {} } = {}) {
  const ref = readReference(refFile);
  const video = ref.tracks.find(t => t.kind === 'video' && t.entry && t.entry.config);
  if (!video) throw new Error('The reference clip has no H.264/HEVC video track');
  const layout = learnLayout(ref);
  const vc = makeVideoCodec(video.entry);
  const r = new E.FileReader(file, 1 << 20);
  let top; try { top = topLevel(r); } finally { r.close(); }
  const mdat = top.find(b => b.type === 'mdat');
  const size = fs.statSync(file).size;
  if (!mdat) throw new Error('No media data (mdat) found in the damaged file');
  const start = mdat.dataStart, end = Math.min(size, mdat.end > mdat.dataStart && mdat.end <= size ? mdat.end : size);
  log(`Reference: ${ref.tracks.map(t => `${t.handler}/${t.entry ? t.entry.fourcc : '?'}`).join(', ')}; ${video.entry.width}×${video.entry.height}, ${(video.timescale / video.sampleDelta).toFixed(3)} fps.`);
  log(`Media data: ${(end - start).toLocaleString()} bytes from offset ${start}${mdat.size === size - mdat.start ? '' : ' (size field ignored)'}.`);
  const model = { ref, layout, video, vc };
  const walk = await walkMdat(file, start, end, model, { onProgress, signal });
  const timing = computeTiming(file, walk.video, vc);
  const fps = video.timescale / video.sampleDelta;
  const keys = walk.video.filter(a => a.key).length;
  const audioInfo = ref.tracks.filter(t => t.kind === 'audio').map(t => ({ id: t.id, codec: t.codec, fourcc: t.entry.fourcc, chunks: (walk.chunks[t.id] || []).length,
    bytes: (walk.chunks[t.id] || []).reduce((a, c) => a + c.size, 0), sampleRate: t.entry.sampleRate, channels: t.entry.channels, bits: t.entry.bits }));
  const dropped = ref.tracks.filter(t => t.kind === 'data' || (t.kind === 'audio' && !['pcm', 'aac', 'ac3', 'eac3'].includes(t.codec)))
    .map(t => ({ number: t.id, reason: `${t.handler} track (${t.entry ? t.entry.fourcc : '?'}) is not rebuilt` }));
  return { model, walk, timing, fps, frames: walk.video.length, keys, durationMs: walk.video.length / fps * 1000, audioInfo, dropped, start, end };
}

/**
 * Turn the intermediate MKV into the final file. AAC can't be copied without per-frame sizes,
 * (in the intermediate's own temporary folder) so it is decoded to 24-bit PCM (bit-exact to what the AAC would play), with the encoder
 * priming removed using the reference clip's edit list. PCM/AC-3 are copied untouched.
 */
async function finalizeOrphan(ff, interPath, outPath, recTracks, model, { signal } = {}) {
  const path = require('path');
  const audio = recTracks.filter(t => t.type === 2);
  const temps = []; const inputs = ['-i', interPath]; const maps = ['-map', '0:v:0'];
  let ai = 0;
  try {   // temporary WAVs are removed whatever happens (cancel, error, success)
  for (const t of audio) {
    const src = model.ref.tracks.find(x => x.id === t.srcTrack);
    if (t.codecId === 'A_AAC') {
      const wav = path.join(path.dirname(interPath), `audio${ai}.wav`); temps.push(wav);
      const prime = Math.round((src.mediaTime || 0) * (src.entry.sampleRate / (src.timescale || src.entry.sampleRate)));
      const r = await ff.run(['-y', '-v', 'error', '-i', interPath, '-map', `0:a:${ai}`, ...(prime > 0 ? ['-af', `atrim=start_sample=${prime},asetpts=N/SR/TB`] : []),
        '-c:a', 'pcm_s24le', '-f', 'wav', wav], { timeoutMs: 6 * 3600e3, signal });
      if (r.code !== 0 || !fs.existsSync(wav)) throw ff.writeError(r.stderr, 'Could not decode the AAC audio');
      inputs.push('-i', wav); maps.push('-map', `${inputs.length / 2 - 1}:a:0`);
    } else maps.push('-map', `0:a:${ai}`);
    ai++;
  }
  const ext = path.extname(outPath).toLowerCase();
  const tag = model.vc.codec === 'hevc' && ext !== '.mkv' ? ['-tag:v', 'hvc1'] : [];
  const fmt = ext === '.mov' ? ['-f', 'mov'] : ext === '.mp4' ? ['-f', 'mp4'] : [];
  const r = await ff.run(['-y', '-v', 'error', ...inputs, ...maps, '-c', 'copy', ...tag, ...fmt, outPath], { timeoutMs: 6 * 3600e3, signal });
  // ffmpeg stopping half-way (drive full, drive gone) leaves a file that looks finished: its exit code is what counts
  if (r.code !== 0 || !fs.existsSync(outPath) || fs.statSync(outPath).size < 1024) throw ff.writeError(r.stderr, 'Could not write the final file');
  return { output: outPath, decodedAac: temps.length };
  } finally { for (const f of temps) { try { fs.unlinkSync(f); } catch (_) { /* */ } } }
}

module.exports = { makeVideoCodec, readVideoRun, videoStartsAt, finalizeOrphan, soundPatterns, splitSound, readReference, parseMoov, topLevel, analyzeOrphan, writeRecovered, avcConfig, hevcConfig, parseHevcSps };
