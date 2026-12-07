'use strict';
// High-throughput file I/O for multi-GB rewrites:
//  • PrefetchReader – reads the next window in the background while the current one is parsed
//  • HeaderReader   – tiny cached reads for walking element headers without touching payloads
//  • StagedWriter   – double-buffered asynchronous writer (parse/copy overlaps disk writes)

const fs = require('fs');

class PrefetchReader {
  constructor(path, { window = 32 << 20, reserve = 64 << 20 } = {}) {
    this.fd = fs.openSync(path, 'r');
    this.size = fs.fstatSync(this.fd).size;
    this.W = window; this.R = reserve;               // R = room to carry a straddling element into the next window
    this.bufs = [Buffer.allocUnsafe(this.W + this.R), Buffer.allocUnsafe(this.W + this.R)];
    this.cur = 0;                                    // index of the buffer holding the current window
    this.view = Buffer.alloc(0); this.pos = 0;       // current window view and its file offset
    this.pf = null;                                  // {pos, promise}
    this.bytesRead = 0;
  }
  get end() { return this.pos + this.view.length; }
  covers(pos, len) { return pos >= this.pos && pos + Math.min(len, this.size - pos) <= this.end; }

  _readInto(buf, off, pos, len) {
    return new Promise((resolve, reject) => {
      let done = 0;
      const step = () => fs.read(this.fd, buf, off + done, len - done, pos + done, (err, n) => {
        if (err) return reject(err);
        done += n; this.bytesRead += n;
        if (n === 0 || done >= len) resolve(done); else step();
      });
      step();
    });
  }
  _prefetch() {
    const at = this.end;
    if (at >= this.size) { this.pf = null; return; }
    const len = Math.min(this.W, this.size - at);
    const spare = this.bufs[1 - this.cur];
    this.pf = { pos: at, len, promise: this._readInto(spare, this.R, at, len) };
  }

  /** Make [pos, pos+len) available for synchronous access via get(). */
  async ensure(pos, len) {
    len = Math.min(len, this.size - pos);
    if (len <= 0 || this.covers(pos, len)) return;
    const spareIdx = 1 - this.cur, spare = this.bufs[spareIdx];
    const tail = this.end - pos;
    if (this.pf && this.pf.pos === this.end && pos >= this.pos && tail >= 0 && tail <= this.R && len <= tail + this.pf.len) {
      // sequential case: carry the unread tail over and append the prefetched window
      const n = await this.pf.promise;
      this.view.copy(spare, this.R - tail, pos - this.pos);
      this.view = spare.subarray(this.R - tail, this.R + n);
    } else {
      if (this.pf) { try { await this.pf.promise; } catch (_) { /* discard */ } }
      const want = Math.min(Math.max(len, this.W), this.size - pos);
      let target = spare;
      if (want > target.length - this.R) { target = Buffer.allocUnsafe(this.R + want); this.bufs[spareIdx] = target; }
      const n = await this._readInto(target, this.R, pos, want);
      this.view = target.subarray(this.R, this.R + n);
    }
    this.pos = pos; this.cur = spareIdx;
    this._prefetch();
  }
  /** Synchronous view; falls back to a blocking read when the range isn't loaded. */
  get(pos, len) {
    if (pos >= this.size) return Buffer.alloc(0);
    len = Math.min(len, this.size - pos);
    if (this.covers(pos, len)) return this.view.subarray(pos - this.pos, pos - this.pos + len);
    const b = Buffer.allocUnsafe(len);
    const n = fs.readSync(this.fd, b, 0, len, pos); this.bytesRead += n;
    return b.subarray(0, n);
  }
  async close() { if (this.pf) { try { await this.pf.promise; } catch (_) { /* */ } } try { fs.closeSync(this.fd); } catch (_) { /* */ } }
}

/** Small cached reads (for header walking). Same get() contract as FileReader. */
class HeaderReader {
  constructor(path, { block = 8192, flags = 'r' } = {}) {
    this.fd = fs.openSync(path, flags);
    this.size = fs.fstatSync(this.fd).size;
    this.block = block; this.buf = Buffer.allocUnsafe(block); this.bpos = -1; this.blen = 0; this.reads = 0; this.bytesRead = 0;
  }
  get(pos, len) {
    if (pos >= this.size) return Buffer.alloc(0);
    len = Math.min(len, this.size - pos);
    if (this.bpos >= 0 && pos >= this.bpos && pos + len <= this.bpos + this.blen) return this.buf.subarray(pos - this.bpos, pos - this.bpos + len);
    if (len > this.block) { const b = Buffer.allocUnsafe(len); const n = fs.readSync(this.fd, b, 0, len, pos); this.reads++; this.bytesRead += n; return b.subarray(0, n); }
    const n = fs.readSync(this.fd, this.buf, 0, this.block, pos); this.reads++; this.bytesRead += n;
    this.bpos = pos; this.blen = n;
    return this.buf.subarray(0, Math.min(len, n));
  }
  /** Read into a reused buffer: no new memory per call, but the bytes are valid only until the next peek. */
  peek(pos, len) {
    if (pos >= this.size) return Buffer.alloc(0);
    len = Math.min(len, this.size - pos);
    if (!this.scratch || this.scratch.length < len) this.scratch = Buffer.allocUnsafe(Math.max(len, 1 << 20));
    const n = fs.readSync(this.fd, this.scratch, 0, len, pos); this.reads++; this.bytesRead += n;
    return this.scratch.subarray(0, n);
  }
  invalidate() { this.bpos = -1; }
  close() { try { fs.closeSync(this.fd); } catch (_) { /* */ } }
}

/** Double-buffered async writer with positional patching. */
class StagedWriter {
  constructor(path, { stage = 16 << 20, resumeAt = 0 } = {}) {
    this.fd = fs.openSync(path, resumeAt ? 'r+' : 'w');
    this.pos = resumeAt;                       // logical end of written data
    this.stages = [Buffer.allocUnsafe(stage), Buffer.allocUnsafe(stage)];
    this.cur = 0; this.fill = 0; this.inflight = [null, null];
    this.flushedTo = resumeAt; this.err = null;
  }
  _write(buf, len, at) {
    return new Promise((resolve, reject) => {
      let done = 0;
      const step = () => fs.write(this.fd, buf, done, len - done, at + done, (err, n) => {
        if (err) { this.err = err; return reject(err); }
        done += n; if (done >= len) resolve(); else step();
      });
      step();
    });
  }
  async _rotate() {
    if (!this.fill) return;
    const idx = this.cur, len = this.fill, at = this.flushedTo;
    const w = this._write(this.stages[idx], len, at);
    // A failed background write (drive full) is reported by the next write()/flush(), never as an
    // "unhandled rejection", which would crash the command-line engine before it can clean up.
    w.catch(() => {});
    this.inflight[idx] = w;
    this.flushedTo += len;
    this.cur = 1 - this.cur; this.fill = 0;
    if (this.inflight[this.cur]) { await this.inflight[this.cur]; this.inflight[this.cur] = null; }
  }
  /** Copy `buf` into the stage (one memcpy); awaits only when both stages are busy. */
  async write(buf) {
    if (this.err) throw this.err;
    let off = 0;
    while (off < buf.length) {
      const stage = this.stages[this.cur];
      const n = Math.min(stage.length - this.fill, buf.length - off);
      buf.copy(stage, this.fill, off, off + n);
      this.fill += n; off += n; this.pos += n;
      if (this.fill === stage.length) await this._rotate();
    }
  }
  async flush() {
    await this._rotate();
    for (let i = 0; i < 2; i++) if (this.inflight[i]) { await this.inflight[i]; this.inflight[i] = null; }
  }
  async patch(at, buf) { await this.flush(); fs.writeSync(this.fd, buf, 0, buf.length, at); }
  /** Flushes and closes. The file is closed even when a write failed (the error is still thrown); closing twice is harmless. */
  async close() {
    if (this.fd == null) return;
    let closeErr = null;
    try { await this.flush(); } finally {
      await Promise.allSettled(this.inflight.filter(Boolean));   // never close under a write still in flight
      const fd = this.fd; this.fd = null;
      try { fs.closeSync(fd); } catch (e) { closeErr = e; }
    }
    if (closeErr) throw closeErr;           // Windows can report a failed write only now (network drives): never call the copy finished
  }
}

module.exports = { PrefetchReader, HeaderReader, StagedWriter };
