'use strict';
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { setMaxListeners } = require('events');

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
 * Runs a whole job so that Cancel reaches every ffmpeg started inside it, however deep, without handing `signal` down
 * through each function: the search for picture settings starts hundreds of them. Code that treats a failed run as "that
 * guess was wrong" also swallows the cancel, so the job itself must check `signal.aborted` when it ends.
 */
const jobSignal = new AsyncLocalStorage();
function withSignal(signal, job) { if (signal) setMaxListeners(0, signal); return jobSignal.run(signal, job); }

/**
 * Run ffmpeg. `input` (Buffer) is piped to stdin. Returns {code, stderr, stdout(Buffer|null)}.
 * onStdout(chunk) lets callers stream large raw output instead of buffering it.
 * Rejects with 'Cancelled' when `signal` fires and on timeout — unless `softTimeout` (decode
 * experiments, where a stuck decoder simply counts as a failed attempt; result has timedOut: true).
 */
function run(args, { input, wantStdout = false, onStdout, timeoutMs = 120000, signal = jobSignal.getStore(), softTimeout = false } = {}) {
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

/**
 * For long loops that read or search without waiting for anything: a Cancel only arrives when the loop lets go. `await pause()`
 * does that about every 100 ms and stops the job when Cancel came in; `pause(true)` always looks (before a step that can't be stopped).
 */
function makePause(signal) {
  let last = Date.now();
  return async now => {
    if (now) await new Promise(r => setTimeout(r, 1));      // a full turn: setImmediate alone can run before waiting messages are read
    if (now || Date.now() - last > 100) { await new Promise(r => setImmediate(r)); last = Date.now(); }
    if (signal && signal.aborted) throw cancelled();
  };
}

function cancelled() { const e = new Error('Cancelled'); e.cancelled = true; return e; }

/** ffmpeg's words for "the output could not be written" (as opposed to damage in the input, which a salvage expects). */
// Only output-side messages: a generic "I/O error" can also come from a failing SOURCE drive, where the salvage is still worth keeping.
const WRITE_FAILED = /No space left on device|Error writing trailer|Error submitting a packet to the muxer|av_interleaved_write_frame\(\)|Error opening output file|Could not write header/i;
const writeFailed = stderr => WRITE_FAILED.test(stderr || '');
/** The error for an ffmpeg run that could not write its output. "ENOSPC" lets the page say the drive is full. */
function writeError(stderr, what) {
  const tail = String(stderr || '').trim().slice(-400);
  if (/No space left on device/i.test(tail)) return new Error(`ENOSPC: ${what}: the drive ran out of free space`);
  return new Error(`${what}${tail ? ': ' + tail : ''}`);
}

module.exports = { findFfmpeg, setFfmpeg, run, withSignal, makePause, cancelled, writeFailed, writeError };
