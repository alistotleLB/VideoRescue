'use strict';
// Matroska analysis, cluster salvage and rewriting.

const fs = require('fs');
const crypto = require('crypto');
const { makeGapTest, gapAfter } = require('./scan');
const { makePause } = require('./ffmpeg');
const E = require('./ebml');
const { HeaderReader, StagedWriter } = require('./io');
const { ID } = E;

const CLUSTER_CHILDREN = new Set([ID.Timecode, ID.Position, ID.PrevSize, ID.SimpleBlock, ID.BlockGroup, ID.Void,
  ID.CRC32, ID.SilentTracks, ID.EncryptedBlock]);
const TOP_LEVEL = new Set([ID.SeekHead, ID.Info, ID.Tracks, ID.Cues, ID.Chapters, ID.Tags, ID.Attachments, ID.Void, ID.Cluster, ID.CRC32]);

// ------------------------------------------------------------------ blocks
function parseBlockHeader(buf, start, end) {
  const tn = E.readVint(buf, start); if (!tn || tn[0] < 1 || tn[0] > 127) return null;
  const p = start + tn[1]; if (p + 3 > end) return null;
  return { track: tn[0], rel: buf.readInt16BE(p), flags: buf[p + 2], payloadStart: p + 3 };
}

/** Split a (possibly laced) block payload into frames. */
function splitLaces(payload, flags) {
  const lacing = (flags >> 1) & 3;
  if (!lacing) return [payload];
  const count = payload[0] + 1; let p = 1; const sizes = [];
  if (lacing === 1) { // Xiph
    for (let i = 0; i < count - 1; i++) { let s = 0, b; do { b = payload[p++]; s += b; } while (b === 255 && p < payload.length); sizes.push(s); }
  } else if (lacing === 3) { // EBML
    const f = E.readSize(payload, p); if (!f) return [payload]; sizes.push(f[0]); p += f[1];
    for (let i = 1; i < count - 1; i++) {
      const r = E.readSize(payload, p); if (!r) return [payload];
      const bias = Math.pow(2, 7 * r[1] - 1) - 1; sizes.push(sizes[i - 1] + (r[0] - bias)); p += r[1];
    }
  } else { // fixed
    const each = (payload.length - 1) / count; for (let i = 0; i < count - 1; i++) sizes.push(each);
  }
  const frames = [];
  for (const s of sizes) { frames.push(payload.subarray(p, p + s)); p += s; }
  frames.push(payload.subarray(p));
  return frames;
}

// ------------------------------------------------------------------ header
function parseTracks(buf, start, end) {
  const tracks = [];
  for (const te of E.children(buf, start, end)) {
    if (te.id !== ID.TrackEntry) continue;
    const t = {};
    for (const c of E.children(buf, te.dataStart, te.end)) {
      const v = () => E.readUint(buf, c.dataStart, c.size);
      const s = () => buf.toString('utf8', c.dataStart, c.end);
      switch (c.id) {
        case ID.TrackNumber: t.number = v(); break;
        case ID.TrackType: t.type = v(); break;
        case ID.CodecID: t.codecId = s(); break;
        case ID.CodecPrivate: t.codecPrivate = Buffer.from(buf.subarray(c.dataStart, c.end)); break;
        case ID.DefaultDuration: t.defaultDurationNs = v(); break;
        case ID.Name: t.name = s(); break;
        case ID.Language: t.lang = s(); break;
        case ID.Video:
          for (const g of E.children(buf, c.dataStart, c.end)) {
            if (g.id === ID.PixelWidth) t.width = E.readUint(buf, g.dataStart, g.size);
            if (g.id === ID.PixelHeight) t.height = E.readUint(buf, g.dataStart, g.size);
          }
          break;
        case ID.Audio:
          for (const g of E.children(buf, c.dataStart, c.end)) {
            if (g.id === ID.SamplingFrequency) t.sampleRate = g.size === 4 ? buf.readFloatBE(g.dataStart) : buf.readDoubleBE(g.dataStart);
            if (g.id === ID.Channels) t.channels = E.readUint(buf, g.dataStart, g.size);
          }
          break;
        default:
      }
    }
    if (t.number && t.codecId) tracks.push(t);
  }
  return tracks;
}

/** Try to read the original header. Returns what survives. */
function readHeader(reader) {
  const res = { ebml: false, segmentDataStart: -1, info: null, tracks: null, tracksRaw: null, timescale: 1e6, extras: [], issues: [] };
  const head = reader.get(0, 64);
  if (head.readUInt32BE(0) !== ID.EBML) { res.issues.push('EBML header missing (start of file is ' + (head.every(b => b === 0) ? 'zero-filled' : 'not Matroska') + ')'); return res; }
  const e = E.readSize(head, 4); if (!e) { res.issues.push('EBML header corrupt'); return res; }
  const segPos = 4 + e[1] + e[0];
  const sh = reader.get(segPos, 16);
  if (sh.length < 12 || sh.readUInt32BE(0) !== ID.Segment) { res.ebml = true; res.issues.push('Segment element missing'); return res; }
  res.ebml = true;
  const ss = E.readSize(sh, 4);
  res.segmentDataStart = segPos + 4 + ss[1];
  // walk top-level elements until the first cluster (bounded)
  let p = res.segmentDataStart; let guard = 0;
  while (p < reader.size && guard++ < 64) {
    const b = reader.get(p, 16);
    const idr = E.readId(b, 0); if (!idr) { res.issues.push(`Damaged data at ${p} inside header`); break; }
    const sz = E.readSize(b, idr[1]); if (!sz || sz[0] === E.UNKNOWN) { res.issues.push(`Damaged element size at ${p}`); break; }
    const id = idr[0], dataStart = p + idr[1] + sz[1], size = sz[0];
    if (id === ID.Cluster) break;
    if (!TOP_LEVEL.has(id)) { res.issues.push(`Unexpected element 0x${id.toString(16)} at ${p}`); break; }
    if (size > 512 * 1024 * 1024 || dataStart + size > reader.size) { res.issues.push(`Element 0x${id.toString(16)} overruns the file`); break; }
    if (id === ID.Info || id === ID.Tracks || id === ID.Chapters || id === ID.Attachments || id === ID.Tags) {
      const raw = Buffer.from(reader.get(p, dataStart - p + size));
      const off = dataStart - p;
      if (id === ID.Info) {
        res.info = raw;
        for (const c of E.children(raw, off, raw.length)) {
          if (c.id !== ID.TimecodeScale) continue;
          const v = c.size >= 1 && c.size <= 8 ? E.readUint(raw, c.dataStart, c.size) : NaN;
          // a damaged value (0, or a size that isn't 1-8 bytes) would scramble every time in the file or hang the writer: keep the standard 1 ms.
          // Large values are legal (a time-lapse may tick in seconds), so only these are refused.
          if (Number.isFinite(v) && v >= 1) res.timescale = v;
          else res.issues.push(`Damaged timestamp scale (${c.size} bytes) — the standard 1 ms is used`);
        }
      } else if (id === ID.Tracks) {
        const t = parseTracks(raw, off, raw.length);
        if (t.length) { res.tracks = t; res.tracksRaw = raw; } else res.issues.push('Tracks element unreadable');
      } else res.extras.push({ id, raw });
    }
    p = dataStart + size;
  }
  if (!res.tracks) res.issues.push('Track definitions (codec setup) missing');
  return res;
}

// ------------------------------------------------------------------ clusters
/** Validate & parse a cluster at pos. Returns null if pos isn't a plausible cluster. */
function readCluster(reader, pos, knownTracks) {
  const h = reader.get(pos, 32);
  if (h.length < 8 || h.readUInt32BE(0) !== ID.Cluster) return null;
  const sz = E.readSize(h, 4); if (!sz) return null;
  const dataStart = pos + 4 + sz[1];
  let size = sz[0];
  const unknown = size === E.UNKNOWN;
  if (unknown) size = Math.min(64 * 1024 * 1024, reader.size - dataStart);
  if (size > 256 * 1024 * 1024) return null;
  const truncated = dataStart + size > reader.size;
  if (truncated) size = reader.size - dataStart;
  const buf = reader.get(dataStart, size);
  const c = { pos, dataStart, end: dataStart + size, tc: -1, items: [], damagedAt: -1, unknown, truncated };
  let p = 0;
  while (p < buf.length) {
    const idr = E.readId(buf, p);
    if (!idr) { c.damagedAt = dataStart + p; break; }
    if (unknown && (idr[0] === ID.Cluster || (TOP_LEVEL.has(idr[0]) && idr[0] !== ID.Void && idr[0] !== ID.CRC32))) { c.end = dataStart + p; break; }
    if (!CLUSTER_CHILDREN.has(idr[0])) { c.damagedAt = dataStart + p; break; }
    const s = E.readSize(buf, p + idr[1]);
    if (!s || s[0] === E.UNKNOWN) { c.damagedAt = dataStart + p; break; }
    const ds = p + idr[1] + s[1], de = ds + s[0];
    if (de > buf.length) { c.damagedAt = dataStart + p; break; }
    const id = idr[0];
    if (id === ID.Timecode) { if (s[0] > 8) { c.damagedAt = dataStart + p; break; } c.tc = E.readUint(buf, ds, s[0]); }
    else if (id === ID.SimpleBlock || id === ID.BlockGroup) {
      let bh, dur = null, hasRef = false, bStart = ds, bEnd = de;
      if (id === ID.BlockGroup) {
        let blk = null;
        for (const g of E.children(buf, ds, de)) {
          if (g.id === ID.Block) blk = g;
          else if (g.id === ID.BlockDuration) dur = E.readUint(buf, g.dataStart, g.size);
          else if (g.id === ID.ReferenceBlock) hasRef = true;
        }
        if (!blk) { c.damagedAt = dataStart + p; break; }
        bStart = blk.dataStart; bEnd = blk.end;
      }
      bh = parseBlockHeader(buf, bStart, bEnd);
      if (!bh || (knownTracks && !knownTracks.has(bh.track)) || c.tc < 0) { c.damagedAt = dataStart + p; break; }
      const key = id === ID.SimpleBlock ? (bh.flags & 0x80) !== 0 : !hasRef;
      c.items.push({ id, start: p, end: de, track: bh.track, rel: bh.rel, key, dur, flags: bh.flags, payloadStart: bh.payloadStart, payloadEnd: bEnd });
    }
    p = de;
  }
  if (c.tc < 0) return null;
  c.buf = buf; // view, valid until next reader.get()
  if (!unknown && c.damagedAt < 0) c.end = dataStart + size;
  if (c.damagedAt >= 0) c.end = c.damagedAt;
  return c;
}

/** Find the next valid cluster at or after `from`. Skips zero-filled gaps quickly. */
function findCluster(reader, from, { gaps = [], knownTracks, minTc = -Infinity, maxTc = Infinity, limit = Infinity, chain = true } = {}) {
  // Header-only readers validate candidates by walking element headers instead of reading whole clusters.
  const light = typeof reader.block === 'number';
  const validate = at => {
    const c = light ? scanClusterLight(reader, at) : readCluster(reader, at, knownTracks);
    if (!c || c.unknownSize) return c && c.unknownSize ? { tc: minTc, items: [1], damagedAt: -1, end: reader.size } : null;
    if (light && knownTracks && c.items.some(it => !knownTracks.has(it.track))) return null;
    return c;
  };
  let pos = from;
  const stop = Math.min(reader.size, limit);
  let win = 256 * 1024;                       // grow the search window: the next cluster is usually close
  while (pos < stop) {
    const g = gapAfter(gaps, pos);
    if (g && g.start <= pos) { pos = g.end; win = 256 * 1024; continue; }
    const nextGap = g ? g.start : Infinity;
    const winLen = Math.max(4, Math.min(win, stop - pos, nextGap + 3 - pos));
    const w = Buffer.from(reader.get(pos, winLen));
    let k = w.indexOf(E.CLUSTER_MAGIC);
    while (k >= 0) {
      const at = pos + k;
      const c = validate(at);
      if (c && c.tc >= minTc && c.tc <= maxTc && (c.items.length || c.damagedAt < 0)) {
        if (!chain || c.damagedAt >= 0 || c.end >= reader.size - 16) return at;
        const nxt = reader.get(c.end, 4);
        if (nxt.length < 4 || TOP_LEVEL.has(nxt.readUInt32BE(0)) || validate(c.end)) return at;
      }
      k = w.indexOf(E.CLUSTER_MAGIC, k + 1);
    }
    if (winLen <= 4 && pos + winLen >= stop) break;
    pos += Math.max(1, winLen - 3);
    win = Math.min(win * 4, 32 * 1024 * 1024);
  }
  return -1;
}


// ------------------------------------------------------------------ track entries
function trackEntry(t) {
  const kids = [E.elUint(ID.TrackNumber, t.number), E.elUint(ID.TrackUID, t.uid || crypto.randomInt(1, 2 ** 31)),
    E.elUint(ID.TrackType, t.type), E.elUint(ID.FlagLacing, t.lacing ? 1 : 0), E.elStr(ID.Language, t.lang || 'und'),
    E.elStr(ID.CodecID, t.codecId)];
  if (t.name) kids.push(E.elStr(ID.Name, t.name));
  if (t.codecPrivate) kids.push(E.el(ID.CodecPrivate, t.codecPrivate));
  if (t.defaultDurationNs) kids.push(E.elUint(ID.DefaultDuration, Math.round(t.defaultDurationNs)));
  if (t.type === 1) {
    const v = [E.elUint(ID.PixelWidth, t.width || 0), E.elUint(ID.PixelHeight, t.height || 0)];
    if (t.width && t.height) v.push(E.elUint(ID.DisplayWidth, t.width), E.elUint(ID.DisplayHeight, t.height));
    kids.push(E.el(ID.Video, v));
  } else if (t.type === 2) {
    const a = [E.elFloat(ID.SamplingFrequency, t.sampleRate || 48000), E.elUint(ID.Channels, t.channels || 2)];
    if (t.bitDepth) a.push(E.elUint(ID.BitDepth, t.bitDepth));
    kids.push(E.el(ID.Audio, a));
  }
  return E.el(ID.TrackEntry, kids);
}
const buildTracks = tracks => E.el(ID.Tracks, tracks.map(trackEntry));


// ------------------------------------------------------------------ header-only cluster walk
/**
 * Walk a cluster's children by reading only element headers (payloads are never read).
 * Same result shape as readCluster(), minus `buf`. Returns null if pos isn't a plausible cluster,
 * or {unknownSize:true} for live-stream style clusters that need a full read.
 */
function scanClusterLight(hr, pos) {
  const h = hr.get(pos, 16);
  if (h.length < 8 || h.readUInt32BE(0) !== ID.Cluster) return null;
  const sz = E.readSize(h, 4); if (!sz) return null;
  if (sz[0] === E.UNKNOWN) return { unknownSize: true };
  const dataStart = pos + 4 + sz[1];
  let size = sz[0];
  if (size > 256 * 1024 * 1024) return null;
  const truncated = dataStart + size > hr.size;
  if (truncated) size = hr.size - dataStart;
  const c = { pos, sizeAt: pos + 4, sizeWidth: sz[1], dataStart, end: dataStart + size, tc: -1, items: [], crc: [], damagedAt: -1, truncated };
  let p = dataStart;
  const end = dataStart + size;
  while (p < end) {
    const b = hr.get(p, 24);
    const idr = E.readId(b, 0);
    if (!idr || !CLUSTER_CHILDREN.has(idr[0])) { c.damagedAt = p; break; }
    const s = E.readSize(b, idr[1]);
    if (!s || s[0] === E.UNKNOWN) { c.damagedAt = p; break; }
    const ds = p + idr[1] + s[1], de = ds + s[0];
    if (de > end) { c.damagedAt = p; break; }
    const id = idr[0];
    if (id === ID.Timecode) { if (s[0] > 8) { c.damagedAt = p; break; } c.tc = E.readUint(hr.get(ds, s[0]), 0, s[0]); }
    else if (id === ID.CRC32) c.crc.push(p);
    else if (id === ID.SimpleBlock || id === ID.BlockGroup) {
      let bStart = ds, bEnd = de, dur = null, hasRef = false;
      if (id === ID.BlockGroup) {
        let q = ds, blk = null;
        while (q < de) {
          const gb = hr.get(q, 16);
          const gi = E.readId(gb, 0); const gs = gi && E.readSize(gb, gi[1]);
          if (!gi || !gs || gs[0] === E.UNKNOWN) break;
          const gds = q + gi[1] + gs[1], gde = gds + gs[0];
          if (gde > de) break;
          if (gi[0] === ID.Block) blk = [gds, gde];
          else if (gi[0] === ID.BlockDuration) dur = E.readUint(hr.get(gds, gs[0]), 0, gs[0]);
          else if (gi[0] === ID.ReferenceBlock) hasRef = true;
          q = gde;
        }
        if (!blk) { c.damagedAt = p; break; }
        [bStart, bEnd] = blk;
      }
      const bb = hr.get(bStart, 12);
      const bh = parseBlockHeader(bb, 0, Math.min(bb.length, bEnd - bStart));
      if (!bh || c.tc < 0) { c.damagedAt = p; break; }
      const key = id === ID.SimpleBlock ? (bh.flags & 0x80) !== 0 : !hasRef;
      c.items.push({ id, start: p - dataStart, end: de - dataStart, track: bh.track, rel: bh.rel, key, dur, flags: bh.flags,
        payloadStart: bStart + bh.payloadStart - dataStart, payloadEnd: bEnd - dataStart });
    }
    p = de;
  }
  if (c.tc < 0) return null;
  if (c.damagedAt >= 0) c.end = c.damagedAt;
  return c;
}

/**
 * Sample packets per track (used to identify codecs).
 * Phase A reads the first ~64 MB fully; phase B walks only element headers and fetches payloads
 * just for tracks that still need samples — so sparse subtitle tracks are found minutes in
 * without reading gigabytes of video.
 * Returns Map(track -> {packets:[{pts,key,data,flags,dur,group}], blockGroups, simpleBlocks, bytes})
 */
async function sampleTracks(reader, firstPos, { signal, gaps = [], hr, maxPos = Infinity, limit = 900, minSpan = 900000, fullBytes = 64 << 20, minRun = 120 } = {}) {
  // Besides the first `limit` packets of every track (for codec sniffing), keep the longest
  // *unbroken* run of packets that starts at a keyframe. Files with many holes break the
  // sample into pieces; decoder-configuration recovery needs consecutive frames.
  const tracks = new Map();
  const pause = makePause(signal);
  let pos = firstPos, lastTc = -Infinity, firstTc = null;
  const track = n => {
    let t = tracks.get(n);
    if (!t) { t = { packets: [], blockGroups: 0, simpleBlocks: 0, bytes: 0, seg: [], best: [], allKey: true, pendingGap: false, gapsCrossed: 0 }; tracks.set(n, t); }
    return t;
  };
  const markJump = () => { for (const t of tracks.values()) t.pendingGap = true; };
  const runLen = t => Math.max(t.best.length, t.seg.length);
  const satisfied = t => (t.blockGroups > t.simpleBlocks && t.packets.length >= 30) || (t.packets.length >= limit && (t.allKey || runLen(t) >= minRun));
  const done = () => tracks.size > 0 && [...tracks.values()].every(satisfied) && lastTc - firstTc >= minSpan;
  const inGap = makeGapTest(gaps);
  const add = (t, pkt) => {
    if (t.packets.length < limit) t.packets.push(pkt);
    if (!pkt.key) t.allKey = false;
    if (t.pendingGap) { if (t.seg.length > t.best.length) t.best = t.seg; t.seg = []; t.pendingGap = false; t.gapsCrossed++; }
    if (!t.seg.length && !pkt.key) return;       // a run must start at a keyframe
    if (t.seg.length < limit) t.seg.push(pkt);
  };
  const wants = (t, len) => len < (8 << 20) && (t.packets.length < limit || (!t.allKey && runLen(t) < minRun));
  const next = async c => {
    let n;
    if (c.damagedAt >= 0) { n = await searchCluster(reader, c.damagedAt + 1, { gaps, minTc: lastTc - 30000 }, pause); markJump(); }
    else n = c.end;
    if (n >= 0 && n < reader.size) {
      const b = reader.get(n, 4);
      if (b.length === 4 && b.readUInt32BE(0) !== ID.Cluster) {
        const m = await searchCluster(reader, n, { gaps, minTc: lastTc - 30000 }, pause);
        if (m !== n) markJump();
        n = m;
      }
    }
    return n;
  };
  const take = (c, payloadOf) => {
    lastTc = Math.max(lastTc, c.tc); if (firstTc === null) firstTc = c.tc;
    for (const it of c.items) {
      const t = track(it.track);
      if (it.id === ID.BlockGroup) t.blockGroups++; else t.simpleBlocks++;
      const len = it.payloadEnd - it.payloadStart; t.bytes += len;
      if (inGap(c.dataStart + it.start, c.dataStart + it.end)) { t.pendingGap = true; continue; }   // block partly lost
      if (!wants(t, len)) { if (t.seg.length) t.pendingGap = true; continue; }                     // run continuity broken
      const data = payloadOf(it, len);
      if (len >= ZERO_RUN.length && data.indexOf(ZERO_RUN) >= 0) { t.pendingGap = true; continue; }
      add(t, { pts: c.tc + it.rel, key: it.key, flags: it.flags, dur: it.dur, group: it.id === ID.BlockGroup, data });
    }
  };
  // Phase A: full reads of the first ~64 MB
  while (pos >= 0 && pos < reader.size && pos - firstPos < fullBytes) {
    await pause();
    const c = readCluster(reader, pos, null);
    if (!c) { pos = await searchCluster(reader, pos + 1, { gaps, minTc: lastTc - 30000 }, pause); markJump(); continue; }
    take(c, (it) => Buffer.from(c.buf.subarray(it.payloadStart, it.payloadEnd)));
    pos = await next(c);
  }
  // Phase B: header walk; payloads fetched only for tracks that still need samples
  if (hr) {
    while (pos >= 0 && pos < reader.size && pos < maxPos && !done()) {
      await pause();
      const c = scanClusterLight(hr, pos);
      if (!c || c.unknownSize) {
        const f = readCluster(reader, pos, null);
        if (!f) { pos = await searchCluster(reader, pos + 1, { gaps, minTc: lastTc - 30000 }, pause); markJump(); continue; }
        take(f, (it) => Buffer.from(f.buf.subarray(it.payloadStart, it.payloadEnd)));
        pos = await next(f); continue;
      }
      take(c, (it, len) => Buffer.from(hr.get(c.dataStart + it.payloadStart, len)));
      pos = await next(c);
    }
  }
  for (const t of tracks.values()) { if (t.seg.length > t.best.length) t.best = t.seg; t.run = t.best; delete t.seg; delete t.best; }
  return tracks;
}

/** findCluster in stretches of 64 MB, so Cancel is heard during a long search. Same answer as one long search. */
const SEARCH_STEP = 64 << 20;
async function searchCluster(reader, from, opts, pause) {
  const stop = Math.min(reader.size, opts.limit === undefined ? Infinity : opts.limit);
  for (let p = from; ; p += SEARCH_STEP - 3) {                       // 3 bytes of overlap: a cluster mark can lie across the edge
    const at = findCluster(reader, p, { ...opts, limit: Math.min(stop, p + SEARCH_STEP) });
    if (at >= 0 || p + SEARCH_STEP >= stop) return at;
    await pause();
  }
}

// ------------------------------------------------------------------ shared header builder
/**
 * Build EBML header + Segment start + SeekHead + Info + Tracks.
 * Offsets in the result are relative to the start of the returned buffer.
 */
function buildHeader({ tracks, tracksRaw, timescale = 1e6, title, extras = [], segmentSize = null, durationTs = 0, posOf = {}, uid }) {
  const parts = [];
  let len = 0;
  const push = b => { parts.push(b); len += b.length; return len - b.length; };
  push(E.el(ID.EBML, [E.elUint(0x4286, 1), E.elUint(0x42F7, 1), E.elUint(0x42F2, 4), E.elUint(0x42F3, 8),
    E.elStr(0x4282, 'matroska'), E.elUint(0x4287, 4), E.elUint(0x4285, 2)]));
  push(E.encId(ID.Segment));
  const segSizeAt = push(segmentSize == null ? Buffer.from([0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]) : E.encSize(segmentSize, 8));
  const segStart = len;
  const seekIds = [ID.Info, ID.Tracks, ID.Cues];
  const seekHead = E.el(ID.SeekHead, seekIds.map(id => E.el(ID.Seek, [E.el(ID.SeekID, E.encId(id)), E.el(ID.SeekPosition, E.uintBytes(posOf[id] || 0, 8))])));
  push(seekHead);
  push(E.el(ID.Void, Buffer.alloc(32)));
  const infoKids = [E.elUint(ID.TimecodeScale, timescale), E.elStr(ID.MuxingApp, 'VideoRescue'), E.elStr(ID.WritingApp, 'VideoRescue 3.1'),
    E.el(ID.SegmentUID, uid || crypto.randomBytes(16))];
  if (title) infoKids.push(E.elStr(ID.Title, title));
  const dur = Buffer.alloc(8); dur.writeDoubleBE(durationTs);
  const info = E.el(ID.Info, [Buffer.concat(infoKids), E.el(ID.Duration, dur)]);
  const infoAt = push(info);
  const durAt = infoAt + info.length - 8;
  const tracksAt = push(tracksRaw || buildTracks(tracks));
  for (const x of extras) if (x.id !== ID.Tags && x.id !== ID.Cues && x.id !== ID.SeekHead) push(x.raw);
  return { buf: Buffer.concat(parts, len), segSizeAt, segStart, durAt, seekHeadAt: segStart, seekHeadHdr: 4 + E.readSize(seekHead, 4)[1],
    rel: { [ID.Info]: infoAt - segStart, [ID.Tracks]: tracksAt - segStart }, seekIds };
}

function buildCues(cues) {
  cues.sort((a, b) => a.t - b.t || a.pos - b.pos);
  return E.el(ID.Cues, cues.map(q => E.el(ID.CuePoint, [E.elUint(ID.CueTime, q.t),
    E.el(ID.CueTrackPositions, [E.elUint(ID.CueTrack, q.track), E.elUint(ID.CueClusterPosition, q.pos)])])));
}

/** Bytes of a Void element header that turns [.. len) into padding (payload left as-is). */
function voidHeader(len) {
  if (len < 2) return null;
  if (len >= 9) return Buffer.concat([Buffer.from([ID.Void]), E.encSize(len - 9, 8)]);
  return Buffer.from([ID.Void, 0x80 | (len - 2)]);
}

// ------------------------------------------------------------------ selection logic (shared)
/** Decides which blocks of a cluster to keep. Mutates S (needKey, keyTs, maxTs). */
function selectItems(c, S, opts, buf) {
  const keep = [], drop = [];
  let cueRel = null;
  const { videoTrack } = opts;
  const inGap = opts.inGap || (opts.inGap = makeGapTest(opts.gaps));
  // zero-run detection inside the payloads we have in memory (rebuild mode only)
  let zeroAt = -1;
  if (buf && buf.length >= ZERO_RUN.length) zeroAt = buf.indexOf(ZERO_RUN);
  for (const it of c.items) {
    if (opts.keepTracks && !opts.keepTracks.has(it.track)) { drop.push(it); continue; }
    const a = c.dataStart + it.start, b = c.dataStart + it.end;
    let holed = inGap(a, b);
    if (!holed && zeroAt >= 0 && !(opts.pcmTracks && opts.pcmTracks.has(it.track)) && it.payloadEnd - it.payloadStart >= ZERO_RUN.length) {
      const z = buf.subarray(it.payloadStart, it.payloadEnd).indexOf(ZERO_RUN);
      if (z >= 0) { holed = true; S.holesFound = (S.holesFound || 0) + 1; }
    }
    if (holed) { S.needKey = true; S.holedBytes = (S.holedBytes || 0) + b - a; drop.push(it); continue; }
    if (videoTrack && it.track === videoTrack && S.needKey && !opts.keepBroken) { if (!it.key) { drop.push(it); continue; } S.needKey = false; }
    const abs = c.tc + it.rel;
    if (opts.trimToKeyframe && videoTrack) {
      if (S.keyTs === null) { if (it.track === videoTrack && it.key) S.keyTs = abs; else { drop.push(it); continue; } }
      else if (abs < S.keyTs) { drop.push(it); continue; }
    }
    keep.push(it);
    if (it.track === videoTrack && it.key && cueRel === null) cueRel = it.rel;
    S.maxTs = Math.max(S.maxTs, abs + (it.dur || 0));
  }
  return { keep, drop, cueRel };
}
const ZERO_RUN = Buffer.alloc(16384);
/** A hole inside a picture or sound block leaves the cluster readable, but what was skipped must still be reported.
 *  When the cluster also breaks off there, the stretch after it is reported with its size, so this one counts for nothing. */
function holeInBlock(damage, c, bytes) {
  if (bytes) damage.push({ at: c.pos, bytes: c.damagedAt >= 0 ? 0 : bytes, tcFrom: c.tc, tcTo: c.tc, kind: 'hole-in-block' });
}

// ------------------------------------------------------------------ rebuild (new file)
/**
 * Rewrite a Matroska file from salvaged clusters, with read-ahead and double-buffered writes.
 * opts: {tracks | tracksRaw, timescale, title, extras, gaps, firstClusterPos, knownTracks, keepTracks, pcmTracks,
 *        trimToKeyframe, videoTrack, onProgress(frac, info), signal, maxClusters, timeBudgetMs, resume}
 */
async function writeSalvaged(reader, outPath, opts) {
  const R = opts.resume;
  const out = new StagedWriter(outPath, { resumeAt: R ? R.outPos : 0 });
  const ts = opts.timescale || 1e6;
  const known = opts.knownTracks || null;
  const t0 = Date.now();
  let S;
  try {
    if (R) { S = R; if (S.lastTc === null) S.lastTc = -Infinity; }
    else {
      const hdr = buildHeader({ tracks: opts.tracks, tracksRaw: opts.tracksRaw, timescale: ts, title: opts.title, extras: opts.extras, segmentSize: 0 });
      S = { cues: [], damage: [], pos: opts.firstClusterPos, lastTc: -Infinity, maxTs: 0, nClusters: 0, nBlocks: 0, keyTs: null, needKey: false,
        hdr: { segSizeAt: hdr.segSizeAt, segStart: hdr.segStart, durAt: hdr.durAt, seekHeadAt: hdr.seekHeadAt, seekHeadHdr: hdr.seekHeadHdr, rel: hdr.rel } };
      await out.write(hdr.buf);
    }
    const { cues, damage } = S; const segStart = S.hdr.segStart;
    const gaps = opts.gaps || [];
    const maxTcJump = 600e9 / ts, maxTcBack = 30e9 / ts;
    let lastReport = 0; const pause = makePause(opts.signal);
    while (S.pos >= 0 && S.pos < reader.size) {
      await pause();
      if (opts.timeBudgetMs && Date.now() - t0 > opts.timeBudgetMs) {
        await out.close(); S.outPos = out.pos;
        return { paused: true, state: S, progress: S.pos / reader.size };
      }
      const pos = S.pos;
      if (reader.ensure) {
        await reader.ensure(pos, 16);
        const h = reader.get(pos, 16);
        const sz = h.length >= 8 && h.readUInt32BE(0) === ID.Cluster ? E.readSize(h, 4) : null;
        if (sz && sz[0] !== E.UNKNOWN && sz[0] < (256 << 20)) await reader.ensure(pos, 4 + sz[1] + sz[0]);
        else if (sz && sz[0] === E.UNKNOWN) await reader.ensure(pos, 64 << 20);
      }
      const c = readCluster(reader, pos, null);
      if (!c || c.tc < S.lastTc - maxTcBack || (S.lastTc > -Infinity && c.tc > S.lastTc + maxTcJump)) {
        const top = reader.get(pos, 16);
        const idr = E.readId(top, 0), sz = idr && E.readSize(top, idr[1]);
        if (idr && sz && sz[0] !== E.UNKNOWN && TOP_LEVEL.has(idr[0]) && idr[0] !== ID.Cluster && pos + idr[1] + sz[1] + sz[0] <= reader.size) {
          S.pos = pos + idr[1] + sz[1] + sz[0]; continue;
        }
        const nxt = await searchCluster(reader, pos + 1, { gaps, knownTracks: known, minTc: S.lastTc === -Infinity ? -Infinity : S.lastTc - maxTcBack, maxTc: S.lastTc === -Infinity ? Infinity : S.lastTc + maxTcJump }, pause);
        if (nxt < 0) { if (reader.size - pos > 64 * 1024) damage.push({ at: pos, bytes: reader.size - pos, tcFrom: S.lastTc, tcTo: null }); break; }
        if (nxt - pos > 4096) { damage.push({ at: pos, bytes: nxt - pos, tcFrom: S.lastTc, tcTo: null }); S.needKey = true; }
        S.pos = nxt; continue;
      }
      if (damage.length && damage[damage.length - 1].tcTo === null) damage[damage.length - 1].tcTo = c.tc;
      const holedBefore = S.holedBytes || 0;
      const { keep, cueRel } = selectItems(c, S, opts, c.buf);
      holeInBlock(damage, c, (S.holedBytes || 0) - holedBefore);
      if (keep.length) {
        const tcEl = E.elUint(ID.Timecode, c.tc);
        let bodyLen = tcEl.length; for (const it of keep) bodyLen += it.end - it.start;
        const clusterPos = out.pos - segStart;
        await out.write(Buffer.concat([E.encId(ID.Cluster), E.encSize(bodyLen, 8), tcEl]));
        // contiguous kept items are written as one slice
        let runStart = keep[0].start, runEnd = keep[0].end;
        for (let i = 1; i < keep.length; i++) {
          if (keep[i].start === runEnd) runEnd = keep[i].end;
          else { await out.write(c.buf.subarray(runStart, runEnd)); runStart = keep[i].start; runEnd = keep[i].end; }
        }
        await out.write(c.buf.subarray(runStart, runEnd));
        S.nClusters++; S.nBlocks += keep.length;
        if (!opts.videoTrack) cues.push({ t: Math.max(0, c.tc + keep[0].rel), track: keep[0].track, pos: clusterPos });
        else if (cueRel !== null) cues.push({ t: c.tc + cueRel, track: opts.videoTrack, pos: clusterPos });
      }
      S.lastTc = Math.max(S.lastTc, c.tc);
      if (c.damagedAt >= 0) {
        const nxt = await searchCluster(reader, c.damagedAt, { gaps, knownTracks: known, minTc: c.tc - maxTcBack, maxTc: c.tc + maxTcJump }, pause);
        damage.push({ at: c.damagedAt, bytes: (nxt < 0 ? reader.size : nxt) - c.damagedAt, tcFrom: c.tc, tcTo: null });
        S.needKey = true;
        if (nxt < 0) break;
        S.pos = nxt;
      } else S.pos = c.end;
      if (opts.onProgress && S.pos - lastReport > 32 * 1024 * 1024) { lastReport = S.pos; opts.onProgress(S.pos / reader.size, { clusters: S.nClusters, timeMs: S.lastTc * ts / 1e6 }); }
      if (opts.maxClusters && S.nClusters >= opts.maxClusters) break;
    }
    const cuesAt = out.pos - segStart;
    await out.write(buildCues(cues));
    for (const x of opts.extras || []) if (x.id === ID.Tags) await out.write(x.raw);
    // patch sizes and pointers
    await out.patch(S.hdr.segSizeAt, E.encSize(out.pos - segStart, 8));
    const d = Buffer.alloc(8); d.writeDoubleBE(S.maxTs); await out.patch(S.hdr.durAt, d);
    let sp = S.hdr.seekHeadAt + S.hdr.seekHeadHdr;
    for (const [id, p] of [[ID.Info, S.hdr.rel[ID.Info]], [ID.Tracks, S.hdr.rel[ID.Tracks]], [ID.Cues, cuesAt]]) {
      const entry = E.el(ID.Seek, [E.el(ID.SeekID, E.encId(id)), E.el(ID.SeekPosition, E.uintBytes(p, 8))]);
      await out.patch(sp, entry); sp += entry.length;
    }
    const total = out.pos;
    await out.close();
    try { fs.truncateSync(outPath, total); } catch (_) { /* */ }
    if (opts.onProgress) opts.onProgress(1, { clusters: S.nClusters, timeMs: S.lastTc * ts / 1e6 });
    return { clusters: S.nClusters, blocks: S.nBlocks, durationMs: S.maxTs * ts / 1e6, startMs: (S.keyTs || 0) * ts / 1e6, cues: cues.length, damage, bytes: total, holesFound: S.holesFound || 0 };
  } catch (e) { try { await out.close(); } catch (_) { /* */ } throw e; }
}

// ------------------------------------------------------------------ in-place repair
/**
 * Plan an in-place repair by walking element headers only (read-only).
 * Returns {ok, reason, edits, cues, ...}. Nothing is written.
 */
async function planInPlace(path, opts) {
  const hr = new HeaderReader(path);
  const ts = opts.timescale || 1e6;
  const gaps = opts.gaps || [];
  const S = { lastTc: -Infinity, maxTs: 0, keyTs: null, needKey: false };
  const edits = { ids: [], sizes: [], voids: [] };
  const clusters = []; const damage = [];
  const maxTcJump = 600e9 / ts, maxTcBack = 30e9 / ts;
  let pos = opts.firstClusterPos, tailStart = opts.firstClusterPos, nBlocks = 0, nDropped = 0, lastReport = 0; const pause = makePause(opts.signal);
  try {
    while (pos >= 0 && pos < hr.size) {
      await pause();
      const c = scanClusterLight(hr, pos);
      if (c && c.unknownSize) return { ok: false, reason: 'the file uses unknown-size (live-stream) clusters' };
      if (!c || c.tc < S.lastTc - maxTcBack || (S.lastTc > -Infinity && c.tc > S.lastTc + maxTcJump)) {
        const top = hr.get(pos, 16);
        const idr = E.readId(top, 0), sz = idr && E.readSize(top, idr[1]);
        let nxt;
        if (idr && sz && sz[0] !== E.UNKNOWN && TOP_LEVEL.has(idr[0]) && idr[0] !== ID.Cluster && pos + idr[1] + sz[1] + sz[0] <= hr.size) {
          nxt = pos + idr[1] + sz[1] + sz[0];
          if (idr[0] !== ID.Void) edits.voids.push([pos, nxt - pos]); // stale Cues/SeekHead/Tags would point at old offsets
        } else {
          nxt = await searchCluster(hr, pos + 1, { gaps, minTc: S.lastTc === -Infinity ? -Infinity : S.lastTc - maxTcBack, maxTc: S.lastTc === -Infinity ? Infinity : S.lastTc + maxTcJump }, pause);
          if (nxt < 0) break; // everything from here on is the tail
          edits.voids.push([pos, nxt - pos]);
          if (nxt - pos > 4096) { damage.push({ at: pos, bytes: nxt - pos, tcFrom: S.lastTc, tcTo: null }); S.needKey = true; }
        }
        pos = nxt; continue;
      }
      if (damage.length && damage[damage.length - 1].tcTo === null) damage[damage.length - 1].tcTo = c.tc;
      const holedBefore = S.holedBytes || 0;
      const { keep, drop, cueRel } = selectItems(c, S, opts, null);
      holeInBlock(damage, c, (S.holedBytes || 0) - holedBefore);
      for (const it of drop) edits.ids.push(c.dataStart + it.start);
      if (drop.length) for (const crc of c.crc) edits.ids.push(crc);
      nBlocks += keep.length; nDropped += drop.length;
      if (keep.length) {
        if (!opts.videoTrack) clusters.push({ t: Math.max(0, c.tc + keep[0].rel), track: keep[0].track, abs: c.pos });
        else if (cueRel !== null) clusters.push({ t: c.tc + cueRel, track: opts.videoTrack, abs: c.pos });
      }
      S.lastTc = Math.max(S.lastTc, c.tc);
      if (c.damagedAt >= 0) {
        edits.sizes.push({ at: c.sizeAt, width: c.sizeWidth, value: c.damagedAt - c.dataStart });
        if (c.crc.length) for (const crc of c.crc) edits.ids.push(crc);
        const nxt = await searchCluster(hr, c.damagedAt, { gaps, minTc: c.tc - maxTcBack, maxTc: c.tc + maxTcJump }, pause);
        damage.push({ at: c.damagedAt, bytes: (nxt < 0 ? hr.size : nxt) - c.damagedAt, tcFrom: c.tc, tcTo: null });
        S.needKey = true;
        tailStart = c.damagedAt;
        if (nxt < 0) break;
        edits.voids.push([c.damagedAt, nxt - c.damagedAt]);
        pos = nxt;
      } else {
        // cut off exactly between two blocks: the cluster still claims bytes past the end, where the new Cues go
        if (c.truncated) {
          edits.sizes.push({ at: c.sizeAt, width: c.sizeWidth, value: c.end - c.dataStart });
          for (const crc of c.crc) edits.ids.push(crc);
        }
        pos = c.end; tailStart = c.end;
      }
      if (opts.onProgress && pos - lastReport > 64 * 1024 * 1024) { lastReport = pos; opts.onProgress(pos / hr.size, { blocks: nBlocks, timeMs: S.lastTc * ts / 1e6 }); }
    }
    // voids must be at least 2 bytes; a 1-byte sliver is folded into the previous element when possible
    edits.voids = edits.voids.filter(([, l]) => l >= 2);
    return { ok: true, edits, clusters, damage, tailStart, fileSize: hr.size, maxTs: S.maxTs, keyTs: S.keyTs, blocks: nBlocks, dropped: nDropped,
      headerReads: hr.reads, bytesRead: hr.bytesRead };
  } finally { hr.close(); }
}

/**
 * Apply a plan to `path` (the original file, or a copy). Writes an undo journal first.
 * Header goes into the dead region before the first cluster; Cues replace the broken tail.
 */
async function applyInPlace(path, plan, opts) {
  const ts = opts.timescale || 1e6;
  const first = opts.firstClusterPos;
  // header size is independent of the values we patch in later (fixed-width fields)
  const probe = buildHeader({ ...opts, segmentSize: 0, durationTs: 0, uid: Buffer.alloc(16) });
  const segStart = probe.segStart;
  const room = first - probe.buf.length;
  if (room < 0 || room === 1) return { ok: false, reason: `the damaged area before the first cluster is too small for a new header (${first} bytes, need ${probe.buf.length})` };
  const cues = buildCues(plan.clusters.map(c => ({ t: c.t, track: c.track, pos: c.abs - segStart })));
  const cuesAt = plan.tailStart;
  const cuesEnd = cuesAt + cues.length;
  let newEnd = Math.max(plan.fileSize, cuesEnd);
  if (newEnd - cuesEnd === 1) newEnd += 1;        // a Void needs at least 2 bytes
  const tailVoidLen = newEnd - cuesEnd;
  const hdr = buildHeader({ ...opts, segmentSize: newEnd - segStart, durationTs: plan.maxTs, posOf: { [ID.Info]: probe.rel[ID.Info], [ID.Tracks]: probe.rel[ID.Tracks], [ID.Cues]: cuesAt - segStart } });
  const writes = [[0, hdr.buf]];
  if (room >= 2) writes.push([hdr.buf.length, voidHeader(room)]);
  const before = at => at >= first && at < cuesAt;   // edits in the tail are superseded by the new Cues
  for (const at of plan.edits.ids) if (before(at)) writes.push([at, Buffer.from([ID.Void])]);
  for (const s of plan.edits.sizes) if (before(s.at)) writes.push([s.at, E.encSize(s.value, s.width)]);
  for (const [at, len] of plan.edits.voids) { const vh = before(at) && voidHeader(Math.min(len, cuesAt - at)); if (vh) writes.push([at, vh]); }
  writes.push([cuesAt, cues]);
  if (tailVoidLen >= 2) writes.push([cuesAt + cues.length, voidHeader(tailVoidLen)]);

  const fd = fs.openSync(path, 'r+');
  try {
    // ---- undo journal: original bytes of everything we overwrite + original size
    if (opts.journal) {
      const chunks = [];
      const head = Buffer.alloc(JOURNAL_HEAD); head.write('VRUNDO02'); head.writeDoubleBE(plan.fileSize, 8); head.writeDoubleBE(newEnd, 16); chunks.push(head);
      for (const [at, buf] of writes) {
        const n = Math.max(0, Math.min(buf.length, plan.fileSize - at));
        const orig = Buffer.alloc(n); if (n) fs.readSync(fd, orig, 0, n, at);
        const rec = Buffer.alloc(12); rec.writeDoubleBE(at, 0); rec.writeUInt32BE(n, 8);
        chunks.push(rec, orig);
      }
      const jfd = fs.openSync(opts.journal, 'wx');   // never overwrite an existing journal
      try { writeFully(jfd, Buffer.concat(chunks), 0); fs.fsyncSync(jfd); } finally { fs.closeSync(jfd); }
    }
    if (newEnd > plan.fileSize) fs.ftruncateSync(fd, newEnd);
    writes.sort((a, b) => a[0] - b[0]);
    for (const [at, buf] of writes) writeFully(fd, buf, at);
    fs.fsyncSync(fd);
    // fingerprint of the patched spots, so Undo can tell if the file was changed afterwards
    if (opts.journal) {
      const jfd = fs.openSync(opts.journal, 'r+');
      try { fs.writeSync(jfd, patchedHash(fd, writes.map(([at, b]) => [at, { length: Math.max(0, Math.min(b.length, plan.fileSize - at)) }])), 0, 16, 24); fs.fsyncSync(jfd); } finally { fs.closeSync(jfd); }
    }
  } finally { fs.closeSync(fd); }
  return { ok: true, writes: writes.length, bytesWritten: writes.reduce((a, [, b]) => a + b.length, 0), durationMs: plan.maxTs * ts / 1e6,
    startMs: (plan.keyTs || 0) * ts / 1e6, cues: plan.clusters.length, newSize: newEnd };
}

/** Restore a file from an undo journal written by applyInPlace. */
function undoInPlace(path, journal) {
  const j = fs.readFileSync(journal);
  const magic = j.toString('latin1', 0, 8);
  if (magic !== 'VRUNDO01' && magic !== 'VRUNDO02') throw new Error('Not a VideoRescue undo journal');
  const v2 = magic === 'VRUNDO02';
  const size = j.readDoubleBE(8);
  // read and validate every record before touching the file
  const recs = []; let p = v2 ? JOURNAL_HEAD : 16;
  while (p < j.length) {
    if (p + 12 > j.length) throw new Error('The undo journal is damaged (cut short) — the file was not changed');
    const at = j.readDoubleBE(p), n = j.readUInt32BE(p + 8); p += 12;
    if (p + n > j.length) throw new Error('The undo journal is damaged (cut short) — the file was not changed');
    recs.push([at, j.subarray(p, p + n)]); p += n;
  }
  const fd = fs.openSync(path, 'r+');
  try {
    // Already the original (the repair stopped before patching anything, or an earlier Undo finished but its
    // journal was not renamed): nothing to write, and Undo must not refuse.
    const same = (at, b) => { const cur = Buffer.alloc(b.length); return fs.readSync(fd, cur, 0, b.length, at) === b.length && cur.equals(b); };
    if (fs.fstatSync(fd).size === size && recs.every(([at, b]) => same(at, b))) return;
    if (v2) {
      const newSize = j.readDoubleBE(16), want = j.subarray(24, 40);
      const changed = fs.fstatSync(fd).size !== newSize || (!want.equals(Buffer.alloc(16)) && !patchedHash(fd, recs).equals(want) && !untouchedHash(fd, recs, size).equals(want));
      if (changed) throw new Error('The file was changed after the in-place repair, so Undo would damage it. The file was not changed.');
    }
    // From the first write until the last the patched spots match neither the original nor the repaired version. Swap their
    // fingerprint for one of the rest of the file first, so an Undo that is interrupted here can be done again, on this file only.
    // If the journal can't be written (a read-only copy of it), putting the file back still matters more.
    if (v2) try { const jfd = fs.openSync(journal, 'r+'); try { fs.writeSync(jfd, untouchedHash(fd, recs, size), 0, 16, 24); fs.fsyncSync(jfd); } finally { fs.closeSync(jfd); } } catch (_) { /* */ }
    for (const [at, b] of recs) if (b.length) writeFully(fd, b, at);
    fs.fsyncSync(fd);
    fs.ftruncateSync(fd, size); fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

const JOURNAL_HEAD = 40;
function writeFully(fd, buf, at) { let off = 0; while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off, at + off); }
/** md5 over the file's current bytes at each patched range (in position order). */
function patchedHash(fd, writes) {
  const h = crypto.createHash('md5');
  const ranges = writes.map(([at, b]) => [at, b.length]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (const [at, len] of ranges) { const b = Buffer.alloc(len); const n = fs.readSync(fd, b, 0, len, at); h.update(b.subarray(0, n)); }
  return h.digest();
}

/** md5 of samples spread over the file, outside the patched ranges: the same before, during and after a repair or its Undo. */
function untouchedHash(fd, recs, size) {
  const h = crypto.createHash('md5').update(String(size)); const W = 4096, N = 256, b = Buffer.alloc(W);
  for (let i = 0; i < N; i++) {
    const at = Math.max(0, Math.floor((size - W) * i / (N - 1)));
    if (recs.some(([a, r]) => r.length && a < at + W && a + r.length > at)) continue;
    const n = fs.readSync(fd, b, 0, W, at); h.update(b.subarray(0, n));
  }
  return h.digest();
}

module.exports = { readHeader, readCluster, scanClusterLight, findCluster, searchCluster, sampleTracks, writeSalvaged, planInPlace, applyInPlace, undoInPlace,
  buildHeader, buildCues, splitLaces, parseTracks, buildTracks };
