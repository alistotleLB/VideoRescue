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

module.exports = { build, fresh, DIR };
