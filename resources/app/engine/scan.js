'use strict';
// Detect zero-filled regions (unfinished downloads, pre-allocated files, some disk failures).
//
// Quick mode (default):
//   1. read the first and last 64 MB completely (headers and tails matter most);
//   2. probe one 16 KB block every `stride` bytes in between (≈0.5–1 MB, many reads in flight);
//   3. every run of empty probes becomes one gap; its two edges are located by binary search
//      between the last non-empty probe and the first empty one — ~6 reads per edge, so a
//      gap costs the same whether it is 1 MB or 100 GB;
//   4. edges are tightened to the exact byte.
// Download gaps are whole pieces (≥ 16 KB, typically ≥ 1 MB in large files), so this finds them
// while reading well under 1% of the file. Full mode reads everything sequentially.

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
    const probe = async (pos, buf = blockBuf) => {
      const { bytesRead: n } = await fh.read(buf, 0, Math.min(BLOCK, size - pos), pos);
      bytesRead += n; reads++;
      return isZero(buf, n);
    };
    const check = () => { if (signal && signal.aborted) throw new Error('Cancelled'); };
    const quick = mode !== 'full' && size > 4 * edge;
    const probes = [];                        // {pos, zero}, 16 KB-aligned, sorted
    let missingSoFar = 0;
    const report = (v, extra) => onProgress && onProgress(Math.min(1, v), extra);

    // ---- 1. dense regions
    const dense = quick ? [[0, edge], [Math.floor((size - edge) / BLOCK) * BLOCK, size]] : [[0, size]];
    const denseTotal = dense.reduce((a, [x, y]) => a + y - x, 0);
    const CH = 16 << 20; const big = Buffer.allocUnsafe(CH);
    let denseDone = 0;
    for (const [a, b] of dense) {
      let prevZ = null;
      for (let pos = a; pos < b; pos += CH) {
        check();
        const { bytesRead: n } = await fh.read(big, 0, Math.min(CH, b - pos), pos);
        bytesRead += n; reads++;
        // keep only blocks at data/empty transitions (plus region ends) — enough for edge finding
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
        denseDone += n;
        report((quick ? 0.3 : 1) * denseDone / denseTotal, `${fmtMB(missingSoFar)} missing so far`);
      }
    }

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
          if (++done % 256 === 0) report(0.3 + 0.6 * done / positions.length, `≈${fmtMB(missingSoFar + zeros * st)} missing so far`);
        }
      }));
      probes.push(...mid);
      probes.sort((a, b) => a.pos - b.pos);
    }

    // ---- 3. runs of empty probes -> gaps; binary-search the edges
    const gaps = [];
    let i = 0;
    while (i < probes.length) {
      if (!probes[i].zero) { i++; continue; }
      let j = i; while (j + 1 < probes.length && probes[j + 1].zero) j++;
      // left edge: between probes[i-1] (data) and probes[i] (empty)
      let start = probes[i].pos;
      if (i > 0) {
        let lo = probes[i - 1].pos, hi = probes[i].pos;
        while (hi - lo > BLOCK) { const m = lo + Math.floor((hi - lo) / 2 / BLOCK) * BLOCK; check(); if (await probe(m)) hi = m; else lo = m; }
        start = hi;
        // tighten to the byte: trailing zeros of the last data block
        const { bytesRead: n } = await fh.read(blockBuf, 0, Math.min(BLOCK, size - lo), lo); if (quick) bytesRead += n; reads++;   // full mode: already counted
        let k = n; while (k > 0 && blockBuf[k - 1] === 0) k--; start = lo + k;
      } else start = 0;
      // right edge: between probes[j] (empty) and probes[j+1] (data)
      let end;
      if (j + 1 < probes.length) {
        let lo = probes[j].pos, hi = probes[j + 1].pos;
        while (hi - lo > BLOCK) { const m = lo + Math.floor((hi - lo) / 2 / BLOCK) * BLOCK; check(); if (await probe(m)) lo = m; else hi = m; }
        const { bytesRead: n } = await fh.read(blockBuf, 0, Math.min(BLOCK, size - hi), hi); if (quick) bytesRead += n; reads++;
        let k = 0; while (k < n && blockBuf[k] === 0) k++; end = hi + k;
      } else end = size;
      gaps.push({ start, end });
      i = j + 1;
    }

    // ---- 4. partly written first/last block (sub-16 KB zero runs at the very ends)
    {
      // these bytes were already counted by the dense pass, so they are not added to bytesRead again
      const n = Math.min(size, 1 << 20); const tb = Buffer.allocUnsafe(n);
      let r = await fh.read(tb, 0, n, size - n); reads++;
      let k = r.bytesRead; while (k > 0 && tb[k - 1] === 0) k--;
      if (r.bytesRead - k >= 4096) gaps.push({ start: size - (r.bytesRead - k), end: size });
      r = await fh.read(tb, 0, n, 0); reads++;
      k = 0; while (k < r.bytesRead && tb[k] === 0) k++;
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

module.exports = { scanZeroGaps };
