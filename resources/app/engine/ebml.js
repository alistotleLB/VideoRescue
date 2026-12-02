'use strict';
// Minimal EBML / Matroska primitives: variable-length integers, element builders,
// and a windowed random-access file reader that copes with multi-GB files.

const fs = require('fs');

const ID = {
  EBML: 0x1A45DFA3, Segment: 0x18538067, SeekHead: 0x114D9B74, Seek: 0x4DBB,
  SeekID: 0x53AB, SeekPosition: 0x53AC, Info: 0x1549A966, TimecodeScale: 0x2AD7B1,
  Duration: 0x4489, MuxingApp: 0x4D80, WritingApp: 0x5741, SegmentUID: 0x73A4, Title: 0x7BA9,
  Tracks: 0x1654AE6B, TrackEntry: 0xAE, TrackNumber: 0xD7, TrackUID: 0x73C5, TrackType: 0x83,
  FlagLacing: 0x9C, FlagDefault: 0x88, FlagForced: 0x55AA, Language: 0x22B59C, CodecID: 0x86,
  CodecPrivate: 0x63A2, DefaultDuration: 0x23E383, Name: 0x536E, Video: 0xE0, PixelWidth: 0xB0,
  PixelHeight: 0xBA, DisplayWidth: 0x54B0, DisplayHeight: 0x54BA, Audio: 0xE1,
  SamplingFrequency: 0xB5, Channels: 0x9F, BitDepth: 0x6264,
  Cluster: 0x1F43B675, Timecode: 0xE7, Position: 0xA7, PrevSize: 0xAB, SimpleBlock: 0xA3,
  BlockGroup: 0xA0, Block: 0xA1, BlockDuration: 0x9B, ReferenceBlock: 0xFB, Void: 0xEC,
  CRC32: 0xBF, SilentTracks: 0x5854, EncryptedBlock: 0xAF, BlockAdditions: 0x75A1,
  DiscardPadding: 0x75A2, ReferencePriority: 0xFA, CodecState: 0xA4,
  Cues: 0x1C53BB6B, CuePoint: 0xBB, CueTime: 0xB3, CueTrackPositions: 0xB7, CueTrack: 0xF7,
  CueClusterPosition: 0xF1, Chapters: 0x1043A770, Tags: 0x1254C367, Attachments: 0x1941A469,
};

const CLUSTER_MAGIC = Buffer.from([0x1F, 0x43, 0xB6, 0x75]);
const UNKNOWN = -1;

/** Read an EBML element ID (keeps marker bits). Returns [id, len] or null. */
function readId(buf, i) {
  if (i >= buf.length) return null;
  const b = buf[i];
  let len;
  if (b & 0x80) len = 1; else if (b & 0x40) len = 2; else if (b & 0x20) len = 3; else if (b & 0x10) len = 4; else return null;
  if (i + len > buf.length) return null;
  let v = 0;
  for (let k = 0; k < len; k++) v = v * 256 + buf[i + k];
  return [v, len];
}

/** Read an EBML data size vint. Returns [value, len] (value UNKNOWN for all-ones) or null. */
function readSize(buf, i) {
  if (i >= buf.length) return null;
  const b = buf[i];
  if (b === 0) return null;
  let len = 1, mask = 0x80;
  while (!(b & mask)) { mask >>= 1; len++; }
  if (i + len > buf.length) return null;
  let v = b & (mask - 1);
  let allOnes = v === mask - 1;
  for (let k = 1; k < len; k++) { const x = buf[i + k]; v = v * 256 + x; if (x !== 0xFF) allOnes = false; }
  return [allOnes ? UNKNOWN : v, len];
}

/** Read a vint the way block headers use it (track number). */
function readVint(buf, i) { const r = readSize(buf, i); return r && r[0] !== UNKNOWN ? r : null; }

function encId(id) {
  const out = [];
  let v = id;
  while (v > 0) { out.unshift(v & 0xFF); v = Math.floor(v / 256); }
  return Buffer.from(out);
}

function encSize(n, width) {
  let len = width || 1;
  if (!width) while (n >= Math.pow(2, 7 * len) - 1) len++;
  const b = Buffer.alloc(len);
  let v = n;
  for (let k = len - 1; k >= 0; k--) { b[k] = v % 256; v = Math.floor(v / 256); }
  b[0] |= 0x80 >> (len - 1);
  return b;
}

function el(id, payload) {
  const p = Buffer.isBuffer(payload) ? payload : Buffer.concat(payload);
  return Buffer.concat([encId(id), encSize(p.length), p]);
}
function uintBytes(v, minLen = 1) {
  const out = [];
  let x = v;
  while (x > 0) { out.unshift(x % 256); x = Math.floor(x / 256); }
  while (out.length < minLen) out.unshift(0);
  return Buffer.from(out);
}
const elUint = (id, v, minLen) => el(id, uintBytes(v, minLen));
const elStr = (id, s) => el(id, Buffer.from(s, 'utf8'));
function elFloat(id, f) { const b = Buffer.alloc(8); b.writeDoubleBE(f); return el(id, b); }
function readUint(buf, i, len) { let v = 0; for (let k = 0; k < len; k++) v = v * 256 + buf[i + k]; return v; }

/** Iterate child elements in buf[start,end). Stops on malformed data. */
function* children(buf, start, end) {
  let p = start;
  while (p < end) {
    const idr = readId(buf, p); if (!idr) return;
    const szr = readSize(buf, p + idr[1]); if (!szr) return;
    const dataStart = p + idr[1] + szr[1];
    const size = szr[0] === UNKNOWN ? end - dataStart : szr[0];
    if (dataStart + size > end) return;
    yield { id: idr[0], start: p, dataStart, size, end: dataStart + size };
    p = dataStart + size;
  }
}

/** Windowed random-access reader. */
class FileReader {
  constructor(path, windowSize = 64 * 1024 * 1024) {
    this.path = path;
    this.fd = fs.openSync(path, 'r');
    this.size = fs.fstatSync(this.fd).size;
    this.win = windowSize;
    this.buf = Buffer.alloc(0);
    this.bufPos = 0;
  }
  /** Returns a Buffer view of [pos, pos+len) (may be shorter at EOF). */
  get(pos, len) {
    if (pos < 0) pos = 0;
    if (pos >= this.size) return Buffer.alloc(0);
    len = Math.min(len, this.size - pos);
    if (pos < this.bufPos || pos + len > this.bufPos + this.buf.length) {
      const want = Math.min(Math.max(this.win, len), this.size - pos);
      if (!this.backing || this.backing.length < want) this.backing = Buffer.allocUnsafe(Math.max(want, this.win));
      let n = 0;
      while (n < want) {
        const r = fs.readSync(this.fd, this.backing, n, want - n, pos + n);
        if (r <= 0) break;
        n += r;
      }
      this.buf = this.backing.subarray(0, n);
      this.bufPos = pos;
    }
    return this.buf.subarray(pos - this.bufPos, pos - this.bufPos + len);
  }
  close() { try { fs.closeSync(this.fd); } catch (_) { /* ignore */ } }
}

module.exports = { ID, CLUSTER_MAGIC, UNKNOWN, readId, readSize, readVint, encId, encSize, el, elUint, elStr, elFloat, uintBytes, readUint, children, FileReader };
