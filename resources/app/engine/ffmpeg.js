'use strict';
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

let FFMPEG = null;

function exeName() { return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'; }

/** Locate ffmpeg: explicit path > bundled copy > PATH. */
function findFfmpeg(extraDirs = []) {
  if (FFMPEG) return FFMPEG;
  const candidates = [];
  if (process.env.VIDEORESCUE_FFMPEG) candidates.push(process.env.VIDEORESCUE_FFMPEG);
  for (const d of extraDirs) candidates.push(path.join(d, exeName()));
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'ffmpeg', exeName()));
  candidates.push(path.join(__dirname, '..', 'ffmpeg', exeName()));
  for (const c of candidates) { try { if (fs.statSync(c).isFile()) { FFMPEG = c; return c; } } catch (_) { /* next */ } }
  const r = spawnSync(exeName(), ['-version'], { windowsHide: true });
  if (r.status === 0) { FFMPEG = exeName(); return FFMPEG; }
  return null;
}
function setFfmpeg(p) { FFMPEG = p; }

/**
 * Run ffmpeg. `input` (Buffer) is piped to stdin. Returns {code, stderr, stdout(Buffer|null)}.
 * onStdout(chunk) lets callers stream large raw output instead of buffering it.
 * Rejects with 'Cancelled' when `signal` fires and on timeout — unless `softTimeout` (decode
 * experiments, where a stuck decoder simply counts as a failed attempt; result has timedOut: true).
 */
function run(args, { input, wantStdout = false, onStdout, timeoutMs = 120000, signal, softTimeout = false } = {}) {
  const exe = findFfmpeg();
  if (!exe) return Promise.reject(new Error('ffmpeg not found'));
  if (signal && signal.aborted) return Promise.reject(cancelled());
  return new Promise((resolve, reject) => {
    const p = spawn(exe, ['-hide_banner', '-nostdin', ...args], { windowsHide: true });
    const errChunks = []; const outChunks = [];
    let errLen = 0, stopped = null;   // why we killed it: 'cancel' | 'timeout'
    p.stderr.on('data', d => { if (errLen < 4 * 1024 * 1024) { errChunks.push(d); errLen += d.length; } });
    p.stdout.on('data', d => { if (onStdout) onStdout(d); else if (wantStdout) outChunks.push(d); });
    const kill = why => { stopped = stopped || why; try { p.kill('SIGKILL'); } catch (_) { /* */ } };
    const timer = setTimeout(() => kill('timeout'), timeoutMs);
    const onAbort = () => kill('cancel');
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    p.on('error', e => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); reject(e); });
    p.on('close', code => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      // a killed ffmpeg must never look like a finished one
      if (stopped === 'cancel') return reject(cancelled());
      if (stopped === 'timeout' && !softTimeout) return reject(new Error(`ffmpeg timed out after ${Math.round(timeoutMs / 1000)} s`));
      resolve({ code, timedOut: stopped === 'timeout', stderr: Buffer.concat(errChunks).toString('utf8'), stdout: wantStdout ? Buffer.concat(outChunks) : null });
    });
    if (input) {
      p.stdin.on('error', () => { /* decoder may exit early */ });
      p.stdin.end(input);
    }
  });
}

function cancelled() { const e = new Error('Cancelled'); e.cancelled = true; return e; }

module.exports = { findFfmpeg, setFfmpeg, run, cancelled };
