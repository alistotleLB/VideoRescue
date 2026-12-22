'use strict';
// Detect zero-filled regions (unfinished downloads, pre-allocated files, some disk failures).
//
// Quick mode (default):
//   1. read the first and last 64 MB completely (headers and tails matter most);
//   2. probe one 16 KB block every `stride` bytes in between (≈0.5–1 MB, many reads in flight);
//   3. wherever a probe is empty, read everything from the last probe with data to the next one: pieces that did
//      arrive may lie between two empty probes, and what is called a hole here is skipped by the repair;
//   4. edges are tightened to the exact byte.
// So it skips through data and reads holes in full (as fast as closely spaced probes, and exact): a reported hole never
// holds data. A hole smaller than the stride can go unnoticed; the repair finds those itself while copying.
// Full mode reads everything sequentially.

const fs = require('fs');

const BLOCK = 16 * 1024;
const ZERO = Buffer.alloc(BLOCK);
const isZero = (b, n) => n > 0 && (n === BLOCK ? b.equals(ZERO) : b.subarray(0, n).equals(ZERO.subarray(0, n)));
const fmtMB = n => (n >= 1 << 30 ? (n / (1 << 30)).toFixed(2) + ' GB' : (n / (1 << 20)).toFixed(0) + ' MB');

async function scanZeroGaps(path, { cells = 600, onProgress, signal, mode = 'quick', edge = 64 << 20, stride } = {}) {
  const fh = await fs.promises.open(path, 'r');
  try {
    const { size } = await fh.stat();
    let bytesRead = 0, reads = 0;
    const blockBuf = Buffer.allocUnsafe(BLOCK);
    /** Reads exactly `len` bytes. A read may return less (network drives): what was not read must never pass for a hole. */
    const readFull = async (buf, len, pos) => {
      let n = 0;
      while (n < len) {
        const r = await fh.read(buf, n, len - n, pos + n); reads++;
        if (!r.bytesRead) throw new Error('This file got shorter while it was being checked. Open it again when nothing else is using it.');
        n += r.bytesRead;
      }
      return n;
    };
    const probe = async (pos, buf) => {
      const n = await readFull(buf, Math.min(BLOCK, size - pos), pos); bytesRead += n;
      return isZero(buf, n);
    };
    const check = () => { if (signal && signal.aborted) throw new Error('Cancelled'); };
    const quick = mode !== 'full' && size > 4 * edge;
    const probes = [];                        // {pos, zero}, 16 KB-aligned, sorted
    let missingSoFar = 0;
    const report = (v, extra) => onProgress && onProgress(Math.min(1, v), extra);

    // ---- 1. dense regions
    const dense = quick ? [[0, edge], [Math.floor((size - edge) / BLOCK) * BLOCK, size]] : [[0, size]];
    const CH = 16 << 20; const big = Buffer.allocUnsafe(CH);
    /** Reads [a, b) completely. Keeps only the blocks at data/empty transitions, plus the region's ends: enough to find edges. */
    const readAll = async (a, b, onRead) => {
      let prevZ = null;
      for (let pos = a; pos < b; pos += CH) {
        check();
        const n = await readFull(big, Math.min(CH, b - pos), pos); bytesRead += n;
        for (let off = 0; off < n; off += BLOCK) {
          const m = Math.min(BLOCK, n - off), z = isZero(big.subarray(off, off + m), m), at = pos + off;
          if (z) missingSoFar += m;
          const last = probes[probes.length - 1];
          const regionEdge = at === a || at + m >= b;
          if (regionEdge || !last || prevZ !== z) {
            if (prevZ !== null && prevZ !== z && last && last.pos !== at - BLOCK) probes.push({ pos: at - BLOCK, zero: prevZ });
            probes.push({ pos: at, zero: z });
          }
          prevZ = z;
        }
        onRead(n);
      }
    };
    const denseTotal = dense.reduce((a, [x, y]) => a + y - x, 0);
    let denseDone = 0;
    for (const [a, b] of dense) await readAll(a, b, n => { denseDone += n; report((quick ? 0.3 : 1) * denseDone / denseTotal, `${fmtMB(missingSoFar)} missing so far`); });

    // ---- 2. sparse probes in the middle (many reads in flight)
    if (quick) {
      const st = stride || Math.max(512 << 10, Math.ceil(size / 16384 / BLOCK) * BLOCK);
      const positions = [];
      for (let p = edge; p < dense[1][0]; p += st) positions.push(p);
      const IN_FLIGHT = 32;
      const bufs = Array.from({ length: IN_FLIGHT }, () => Buffer.allocUnsafe(BLOCK));
      const mid = new Array(positions.length);
      let next = 0, done = 0, zeros = 0;
      await Promise.all(bufs.map(async buf => {
        while (next < positions.length) {
          check();
          const k = next++;
          mid[k] = { pos: positions[k], zero: await probe(positions[k], buf) };
          if (mid[k].zero) zeros++;
          if (++done % 256 === 0) report(0.3 + 0.2 * done / positions.length, `≈${fmtMB(missingSoFar + zeros * st)} missing so far`);
        }
      }));
      // ---- 3. read every stretch next to an empty probe completely
      const last = probes.findIndex(p => p.pos === dense[1][0]);         // the last 64 MB start here
      const line = [probes[last - 1], ...mid, probes[last]], unsure = [];
      for (let k = 1; k < line.length; k++) {
        const a = line[k - 1].pos + BLOCK, b = line[k].pos;
        if (b <= a || !(line[k - 1].zero || line[k].zero)) continue;
        const u = unsure[unsure.length - 1];
        if (u && u[1] + BLOCK >= a) u[1] = b; else unsure.push([a, b]);  // one long read: the probe between them is read again
      }
      const total = unsure.reduce((n, [a, b]) => n + b - a, 0); let read = 0, u = 0;
      for (const p of mid) { while (u < unsure.length && unsure[u][1] <= p.pos) u++; if (!(u < unsure.length && p.pos >= unsure[u][0])) probes.push(p); }
      for (const [a, b] of unsure) await readAll(a, b, n => { read += n; report(0.5 + 0.5 * read / total, `looking for footage inside the holes · ${fmtMB(read)} of ${fmtMB(total)}`); });
      probes.sort((a, b) => a.pos - b.pos);
    }

    // ---- 4. runs of empty probes -> gaps. The block before and the block after each run hold data: tighten to the byte there
    const gaps = [];
    let i = 0;
    while (i < probes.length) {
      if (!probes[i].zero) { i++; continue; }
      check();
      let j = i; while (j + 1 < probes.length && probes[j + 1].zero) j++;
      let start = 0, end = size;
      if (i > 0) {
        const at = probes[i].pos - BLOCK;
        const n = await readFull(blockBuf, BLOCK, at); if (quick) bytesRead += n;   // full mode: already counted
        let k = n; while (k > 0 && blockBuf[k - 1] === 0) k--; start = at + k;
      }
      if (j + 1 < probes.length) {
        const at = probes[j + 1].pos;
        const n = await readFull(blockBuf, Math.min(BLOCK, size - at), at); if (quick) bytesRead += n;
        let k = 0; while (k < n && blockBuf[k] === 0) k++; end = at + k;
      }
      gaps.push({ start, end });
      i = j + 1;
    }

    // ---- 5. partly written first/last block (sub-16 KB zero runs at the very ends)
    {
      // these bytes were already counted by the dense pass, so they are not added to bytesRead again
      const n = Math.min(size, 1 << 20); const tb = Buffer.allocUnsafe(n);
      await readFull(tb, n, size - n);
      let k = n; while (k > 0 && tb[k - 1] === 0) k--;
      if (n - k >= 4096) gaps.push({ start: size - (n - k), end: size });
      await readFull(tb, n, 0);
      k = 0; while (k < n && tb[k] === 0) k++;
      if (k >= 4096) gaps.push({ start: 0, end: k });
    }
    gaps.sort((a, b) => a.start - b.start);
    const merged = [];
    for (const g of gaps) { const l = merged[merged.length - 1]; if (l && l.end >= g.start) l.end = Math.max(l.end, g.end); else merged.push({ ...g }); }

    const zeroBytes = merged.reduce((a, g) => a + g.end - g.start, 0);
    const cellSize = size / cells;
    const map = new Array(cells).fill(0);
    for (const g of merged) {
      for (let c = Math.floor(g.start / cellSize); c <= Math.min(cells - 1, Math.floor((g.end - 1) / cellSize)); c++) {
        const a = Math.max(g.start, c * cellSize), b = Math.min(g.end, (c + 1) * cellSize);
        map[c] += Math.max(0, b - a) / cellSize;
      }
    }
    report(1, `${merged.length} gap${merged.length === 1 ? '' : 's'} · ${fmtMB(zeroBytes)} missing`);
    return { size, gaps: merged, zeroBytes, map: map.map(v => Math.min(1, v)), bytesRead, reads, mode: quick ? 'quick' : 'full' };
  } finally { await fh.close(); }
}

/** A quick test for "is this stretch in a hole?": a badly broken file has thousands of holes and millions of blocks. */
function makeGapTest(gaps) {
  const g = (gaps || []).slice().sort((a, b) => a.start - b.start);
  return (a, b) => {           // does [a,b) touch a zero-filled hole?
    let lo = 0, hi = g.length - 1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (g[m].end <= a) lo = m + 1; else hi = m - 1; }
    return lo < g.length && g[lo].start < b;
  };
}
/** The first hole that ends after `pos` (it may hold `pos`), or undefined. `gaps`: sorted, as the scan returns them. */
function gapAfter(gaps, pos) {
  let lo = 0, hi = gaps.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (gaps[m].end <= pos) lo = m + 1; else hi = m; }
  return gaps[lo];
}

module.exports = { scanZeroGaps, makeGapTest, gapAfter };
