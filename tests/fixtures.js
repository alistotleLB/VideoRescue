'use strict';
// Builds the damaged test videos once (needs a full ffmpeg with libx264 on PATH) into %TEMP%\videorescue-tests.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const DIR = path.join(os.tmpdir(), 'videorescue-tests');
const M = 1 << 20;

function zero(f, at, n) { const fd = fs.openSync(f, 'r+'); fs.writeSync(fd, Buffer.alloc(n), 0, n, at); fs.closeSync(fd); }
function ff(args) { execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', ...args], { cwd: DIR, stdio: 'inherit' }); }

function build() {
  fs.mkdirSync(DIR, { recursive: true });
  const p = n => path.join(DIR, n);
  if (!fs.existsSync(p('clean.mkv'))) {
    ff(['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '120',
      '-c:v', 'libx264', '-preset', 'veryfast', '-g', '50', '-b:v', '4M', '-c:a', 'aac', '-b:a', '128k', 'clean.mkv']);
  }
  if (!fs.existsSync(p('clean.mp4'))) ff(['-i', 'clean.mkv', '-c', 'copy', 'clean.mp4']);
  if (!fs.existsSync(p('clean.ts'))) ff(['-i', 'clean.mkv', '-c', 'copy', '-f', 'mpegts', 'clean.ts']);
  return DIR;
}

/** A 45-minute, 60 fps recording (162,000 frames, tiny picture) and a short sample clip from the "same camera". Made once (~20 s). */
function buildLong() {
  const p = n => path.join(DIR, n);
  if (!fs.existsSync(p('long.mp4')) || !fs.existsSync(p('long-sample.mp4'))) {
    const src = ['-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=60', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'];
    const enc = ['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '32k'];
    ff([...src, '-t', '2700', ...enc, 'long.mp4']);
    ff([...src, '-t', '5', ...enc, 'long-sample.mp4']);
  }
  return { full: p('long.mp4'), sample: p('long-sample.mp4') };
}
/** The long recording with its index (moov, at the end) cut off, as when a camera loses power. */
function freshLongCut() {
  const { full } = buildLong();
  const d = path.join(DIR, 'run', 'long-' + Date.now()); fs.mkdirSync(d, { recursive: true });
  const b = fs.readFileSync(full); let at = 0, moov = -1;
  while (at + 8 <= b.length) { let s = b.readUInt32BE(at); if (s === 1) s = Number(b.readBigUInt64BE(at + 8)); if (b.toString('latin1', at + 4, at + 8) === 'moov') { moov = at; break; } if (s < 8) break; at += s; }
  if (moov < 0) throw new Error('long.mp4 has no index at the end');
  const f = path.join(d, 'Long recording.mp4'); fs.writeFileSync(f, b.subarray(0, moov));
  return f;
}

/** Fresh damaged copy in its own folder (so outputs never collide between tests). */
function fresh(kind, sub, name) {
  const d = path.join(DIR, 'run', sub || kind + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6));
  fs.mkdirSync(d, { recursive: true });
  const src = n => path.join(DIR, n);
  let f;
  if (kind === 'hdrlost') { f = path.join(d, 'hdrlost.mkv'); fs.copyFileSync(src('clean.mkv'), f); zero(f, 0, 2 * M); }
  else if (kind === 'holes') { f = path.join(d, 'holes.mkv'); fs.copyFileSync(src('clean.mkv'), f); for (const q of [15, 30, 45]) zero(f, q * M, 2 * M); fs.truncateSync(f, fs.statSync(f).size - 5 * M); }
  else if (kind === 'holes-ts') { f = path.join(d, 'holes.ts'); fs.copyFileSync(src('clean.ts'), f); zero(f, 20 * M, 2 * M); }
  else if (kind === 'mp4-badstart') {
    // MP4 whose start is destroyed, with an accidental Matroska cluster marker inside the media data
    f = path.join(d, 'badstart.mp4'); fs.copyFileSync(src('clean.mp4'), f); zero(f, 0, 40);   // ftyp + free gone, the mdat header survives
    const fd = fs.openSync(f, 'r+'); fs.writeSync(fd, Buffer.from([0x1F, 0x43, 0xB6, 0x75]), 0, 4, 5 * M); fs.closeSync(fd);
  } else if (kind === 'healthy') { f = path.join(d, 'healthy.mkv'); fs.copyFileSync(src('clean.mkv'), f); }
  else if (kind === 'mp4-noindex') { f = path.join(d, 'noindex.mp4'); fs.copyFileSync(src('clean.mp4'), f); fs.truncateSync(f, fs.statSync(f).size - 5 * M); }   // index (at the end) never written
  else if (kind === 'junk') { f = path.join(d, 'junk.mkv'); fs.writeFileSync(f, require('crypto').randomBytes(3 * M)); }
  else throw new Error('unknown fixture ' + kind);
  if (name) { const g = path.join(d, name); fs.renameSync(f, g); f = g; }
  return f;
}

/**
 * Camera-style recordings for the rebuild without a sample clip (made once, ~1 min). Each one reproduces a
 * case that once went wrong: sound bytes passing for a frame start (1080p50 + PCM), a single picture between
 * chunks of sound (25p + 24-bit PCM), rare HEVC picture types after a keyframe (phone HEVC + AAC) and fake
 * starts inside big intra pictures (4K all-intra).
 */
const CAMERA = {
  'h264-pcm-1080p50': ['1920x1080', 50, ['-t', '20', '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '30M', '-g', '25', '-bf', '2', '-c:a', 'pcm_s16le']],
  'h264-pcm24-25p': ['1920x1080', 25, ['-t', '20', '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'main', '-bf', '0', '-g', '12', '-c:a', 'pcm_s24le']],
  'hevc-aac-phone': ['1920x1080', 30, ['-t', '20', '-c:v', 'libx265', '-preset', 'fast', '-x265-params', 'log-level=error', '-tag:v', 'hvc1', '-c:a', 'aac', '-b:a', '192k']],
  // grainy picture: x264 reaches back up to 4 frames now and then, but not in the first 72 frames (a 1-reference guess passed there)
  'h264-pcm-720p50-grain': ['1280x720', 50, ['-t', '12', '-vf', 'noise=alls=12:allf=t', '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '40M', '-g', '25', '-bf', '2', '-c:a', 'pcm_s16le']],
  // x264 "medium": chroma offset -2 and implicit B weighting, both of which change the picture if guessed wrong
  'h264-pcm-720p25-medium': ['1280x720', 25, ['-t', '12', '-c:v', 'libx264', '-preset', 'medium', '-b:v', '12M', '-g', '25', '-c:a', 'pcm_s16le']],
  'h264-intra-4k':['3840x2160', 25, ['-t', '3', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '400M', '-maxrate', '400M', '-bufsize', '40M', '-g', '1', '-c:a', 'pcm_s16le']],
};
function buildCamera(name) {
  const [size, rate, enc] = CAMERA[name];
  const d = path.join(DIR, 'camera'); fs.mkdirSync(d, { recursive: true });
  const full = path.join(d, name + '.mov');
  if (!fs.existsSync(full)) {
    ff(['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${rate}`, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:beep_factor=4', '-ac', '2', ...enc, full]);
  }
  return full;
}
/**
 * A camera recording with its index (at the end) cut off exactly, in a fresh folder.
 * noSettingsText: also remove the encoder's settings text (SEI), as most camera encoders don't write x264's.
 */
function freshCameraCut(name, { noSettingsText } = {}) {
  let full = buildCamera(name);
  if (noSettingsText) {
    const bare = full.replace(/\.mov$/, '-nosei.mov');
    if (!fs.existsSync(bare)) ff(['-i', full, '-map', '0', '-c', 'copy', '-bsf:v', 'filter_units=remove_types=6', bare]);
    full = bare;
  }
  const b = fs.readFileSync(full); let at = 0, moov = -1;
  while (at + 8 <= b.length) { let s = b.readUInt32BE(at); if (s === 1) s = Number(b.readBigUInt64BE(at + 8)); if (b.toString('latin1', at + 4, at + 8) === 'moov') { moov = at; break; } if (s < 8) break; at += s; }
  if (moov < 0) throw new Error(name + ' has no index at the end');
  const d = path.join(DIR, 'run', name + '-' + Date.now()); fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, 'Camera clip.mov'); fs.writeFileSync(f, b.subarray(0, moov));
  return { full, cut: f };
}

/** Recordings that come with a short sample clip from the "same camera" (made once, ~20 s). [picture, sound inputs, encoder] */
const SOUND = hz => ['-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=48000`];
const WITH_SAMPLE = {
  'two-mics-16bit': ['testsrc2=size=1280x720:rate=25', [440, 880], ['-c:v', 'libx264', '-preset', 'veryfast', '-g', '25', '-c:a', 'pcm_s16le']],
  'four-mics-24bit': ['testsrc2=size=1280x720:rate=30000/1001', [300, 440, 650, 880], ['-c:v', 'libx264', '-preset', 'veryfast', '-g', '15', '-bf', '2', '-c:a', 'pcm_s24le']],
  'one-mic-16bit': ['testsrc2=size=1280x720:rate=25', [440], ['-c:v', 'libx264', '-preset', 'veryfast', '-g', '25', '-c:a', 'pcm_s16le']],
  'hevc-aac': ['testsrc2=size=1920x1080:rate=30', [440], ['-c:v', 'libx265', '-preset', 'fast', '-x265-params', 'log-level=error', '-tag:v', 'hvc1', '-c:a', 'aac', '-b:a', '192k', '-ac', '2']],
};
/** { full, sample, cut }: the whole recording, the sample clip, and a fresh copy of the recording without its index. */
function freshWithSample(name) {
  const [picture, mics, enc] = WITH_SAMPLE[name];
  const d = path.join(DIR, 'with-sample'); fs.mkdirSync(d, { recursive: true });
  const make = (file, secs) => {
    const f = path.join(d, file);
    if (!fs.existsSync(f)) ff(['-f', 'lavfi', '-i', picture, ...mics.flatMap(SOUND), '-map', '0:v', ...mics.flatMap((_, i) => ['-map', `${i + 1}:a`]), '-t', String(secs), ...enc, f]);
    return f;
  };
  const full = make(name + '.mov', 20), sample = make(name + '-sample.mov', 5);
  const { buf, moov } = indexOf(full);
  const run = path.join(DIR, 'run', name + '-' + Date.now()); fs.mkdirSync(run, { recursive: true });
  const cut = path.join(run, 'Camera clip.mov'); fs.writeFileSync(cut, buf.subarray(0, moov.at));
  return { full, sample, cut };
}
/** Where a finished MP4/MOV keeps its index: { buf, moov: { at, size } }. */
function indexOf(file) {
  const buf = fs.readFileSync(file); let at = 0;
  while (at + 8 <= buf.length) {
    let s = buf.readUInt32BE(at); if (s === 1) s = Number(buf.readBigUInt64BE(at + 8));
    if (buf.toString('latin1', at + 4, at + 8) === 'moov') return { buf, moov: { at, size: s } };
    if (s < 8) break; at += s;
  }
  throw new Error(file + ' has no index');
}
/**
 * An unfinished MP4 download: the picture's half of the index (it comes first) and 2 MB in the middle never arrived,
 * the sound's half did. `hole` is the missing stretch of the recording itself.
 */
function freshUnfinishedMp4() {
  const full = path.join(DIR, 'clean.mp4'), { buf, moov } = indexOf(full);
  const first = buf.indexOf('trak', moov.at), second = buf.indexOf('trak', first + 1) - 4;
  if (first < 0 || second < first) throw new Error('clean.mp4 does not have two tracks');
  const hole = { start: 20 * M, end: 22 * M };
  buf.fill(0, moov.at, second); buf.fill(0, hole.start, hole.end);
  const d = path.join(DIR, 'run', 'unfinished-' + Date.now()); fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, 'Unfinished download.mp4'); fs.writeFileSync(f, buf);
  return { full, file: f, hole };
}

/** A recording of over 256 MB (only those get the quick scan), with [start, end) byte ranges never written. */
function freshBig(name, missing) {
  const src = path.join(DIR, 'big.mkv');
  if (!fs.existsSync(src)) {
    const tmp = path.join(DIR, 'big.tmp.mkv');
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25', '-t', '2600', '-vf', 'noise=alls=20:allf=t', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25',
      '-b:v', '1M', '-minrate', '1M', '-maxrate', '1M', '-bufsize', '1M', '-x264-params', 'nal-hrd=cbr', tmp]);
    fs.renameSync(tmp, src);
  }
  const d = path.join(DIR, 'run', 'big-' + Date.now()); fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, name || 'big.mkv'); fs.copyFileSync(src, f);
  const fd = fs.openSync(f, 'r+'); for (const [a, b] of missing) fs.writeSync(fd, Buffer.alloc(b - a), 0, b - a, a); fs.closeSync(fd);
  return f;
}

module.exports = { freshBig, build, fresh, freshWithSample, freshUnfinishedMp4, buildLong, freshLongCut, buildCamera, freshCameraCut, CAMERA: Object.keys(CAMERA), DIR };
