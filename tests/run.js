'use strict';
// VideoRescue automated tests:  node tests/run.js [name-filter]
// Uses the shipped engine (resources/app/engine) and the bundled ffmpeg, like the real app.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'resources', 'app');
process.env.VIDEORESCUE_FFMPEG = path.join(ROOT, 'resources', 'ffmpeg', 'ffmpeg.exe');
const fx = require('./fixtures');
const R = require(path.join(APP, 'engine', 'repair'));
const ff = require(path.join(APP, 'engine', 'ffmpeg'));
const E = require(path.join(APP, 'engine', 'ebml'));

const md5 = f => crypto.createHash('md5').update(fs.readFileSync(f)).digest('hex');
const exists = f => fs.existsSync(f);
const leftovers = dir => fs.readdirSync(dir).filter(n => /\.partial|\.vrtmp/.test(n));
function assert(c, msg) { if (!c) throw new Error(msg); }
async function rejects(p, re, msg) {
  try { await p; } catch (e) { assert(!re || re.test(e.message), `${msg}: wrong error "${e.message}"`); return e; }
  throw new Error(msg + ': did not fail');
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---------------------------------------------------------------- repairs that already worked (regression)
test('lost MKV header is rebuilt and verifies 5/5', async () => {
  const f = fx.fresh('hdrlost');
  const rep = await R.analyze(f, {});
  const res = await R.repair(rep, {});
  const v = await R.verify(res.output, {});
  assert(v.ok, 'verify not ok'); assert(v.duration === '2:00', 'duration ' + v.duration);
  assert(!leftovers(path.dirname(f)).length, 'temp files left: ' + leftovers(path.dirname(f)));
});
test('MKV with holes and cut end verifies', async () => {
  const f = fx.fresh('holes');
  const rep = await R.analyze(f, {}); const res = await R.repair(rep, {}); const v = await R.verify(res.output, {});
  assert(v.ok, 'verify not ok');
});
test('TS with a hole is salvaged', async () => {
  const f = fx.fresh('holes-ts');
  const rep = await R.analyze(f, {}); assert(rep.plan === 'remux', 'plan ' + rep.plan);
  const res = await R.repair(rep, {}); const v = await R.verify(res.output, {});
  assert(v.ok, 'verify not ok');
});
test('in-place repair once, then undo, gives back the exact original', async () => {
  const f = fx.fresh('holes'); const before = md5(f);
  const rep = await R.analyze(f, {}); assert(rep.inPlace.possible, 'in-place not possible');
  await R.repair(rep, { mode: 'inplace' });
  assert((await R.verify(f, {})).ok, 'verify after in-place not ok');
  R.undo(f);
  assert(md5(f) === before, 'undo did not restore the original');
});

// ---------------------------------------------------------------- A1 output = input
test('A1: saving over the original is refused and the original stays intact', async () => {
  const f = fx.fresh('holes'); const before = md5(f);
  const rep = await R.analyze(f, {});
  await rejects(R.repair(rep, { output: f }), /original/i, 'repair onto the source');
  await rejects(R.repair(rep, { output: f.toUpperCase() }), /original/i, 'repair onto the source (other case)');
  assert(md5(f) === before, 'original changed');
});
test('A1: a remux onto the original is refused too', async () => {
  const f = fx.fresh('holes-ts'); const before = md5(f);
  const rep = await R.analyze(f, {});
  await rejects(R.repair(rep, { output: f }), /original/i, 'remux onto the source');
  assert(md5(f) === before, 'original changed');
});

// ---------------------------------------------------------------- A2 cancel
test('A2: ffmpeg.run rejects with "Cancelled" when aborted', async () => {
  const ac = new AbortController(); setTimeout(() => ac.abort(), 100);
  await rejects(ff.run(['-re', '-i', path.join(fx.DIR, 'clean.mkv'), '-f', 'null', '-'], { signal: ac.signal }), /cancel/i, 'aborted run');
});
test('A2: ffmpeg.run rejects when it times out', async () => {
  await rejects(ff.run(['-re', '-i', path.join(fx.DIR, 'clean.mkv'), '-f', 'null', '-'], { timeoutMs: 300 }), /time/i, 'timed-out run');
});
test('A2: ffmpeg.run refuses to start when already cancelled', async () => {
  const ac = new AbortController(); ac.abort();
  await rejects(ff.run(['-version'], { signal: ac.signal }), /cancel/i, 'pre-aborted run');
});
test('A2: cancelling a salvage fails with "Cancelled" and leaves no file behind', async () => {
  const f = fx.fresh('holes-ts'); const rep = await R.analyze(f, {});
  const ac = new AbortController(); setTimeout(() => ac.abort(), 120);
  await rejects(R.repair(rep, { signal: ac.signal }), /cancel/i, 'cancelled remux');
  assert(!exists(rep.output), 'output left behind'); assert(!leftovers(path.dirname(f)).length, 'partial left behind');
});
test('A2: cancelling an MKV rebuild leaves no file behind', async () => {
  const f = fx.fresh('holes'); const rep = await R.analyze(f, {});
  const ac = new AbortController(); ac.abort();
  await rejects(R.repair(rep, { signal: ac.signal }), /cancel/i, 'cancelled rebuild');
  assert(!exists(rep.output), 'output left behind'); assert(!leftovers(path.dirname(f)).length, 'partial left behind');
});

// ---------------------------------------------------------------- A3 / A5 undo safety
test('A3: a second in-place repair is refused while an undo journal exists', async () => {
  const f = fx.fresh('hdrlost');
  await R.repair(await R.analyze(f, {}), { mode: 'inplace' });
  const rep2 = await R.analyze(f, {});
  assert(!rep2.inPlace.possible, 'in-place offered again');
  await rejects(R.repair(rep2, { mode: 'inplace' }), /undo|journal|in place/i, 'second in-place');
});
test('A5: analysing a file that was patched in place reports that undo is available', async () => {
  const f = fx.fresh('hdrlost');
  await R.repair(await R.analyze(f, {}), { mode: 'inplace' });
  const rep2 = await R.analyze(f, {});
  assert(rep2.undoAvailable === true, 'undoAvailable not reported');
});
test('A3: undo is refused if the file changed after the in-place repair', async () => {
  const f = fx.fresh('holes');
  await R.repair(await R.analyze(f, {}), { mode: 'inplace' });
  fs.appendFileSync(f, Buffer.from('changed later'));
  let threw = false; try { R.undo(f); } catch (e) { threw = /changed/i.test(e.message); }
  assert(threw, 'undo ran on a changed file');
});
test('in-place repair is not offered when a download-manager marker sits next to the file', async () => {
  const f = fx.fresh('holes'); fs.writeFileSync(path.join(path.dirname(f), 'holes.mkv.part'), '');
  const rep = await R.analyze(f, {});
  assert(!rep.inPlace.possible && /download/i.test(rep.inPlace.reason), 'in-place still offered: ' + JSON.stringify(rep.inPlace));
});

// ---------------------------------------------------------------- A8 / naming
test('A8: MP4 output names are checked for collisions after the extension is chosen', async () => {
  const d = path.dirname(fx.fresh('holes')); const src = path.join(d, 'movie.mp4');
  fs.writeFileSync(path.join(d, 'movie.repaired.mp4'), 'earlier repair');
  const out = R.defaultOutput(src, '.mp4');
  assert(path.extname(out) === '.mp4' && !exists(out), 'got ' + out);
});
test('two sources with the same name get readable, different output names', async () => {
  const f = fx.fresh('holes'); const d = path.dirname(f);
  fs.writeFileSync(path.join(d, 'holes.repaired.mkv'), 'from the mkv');
  const out = R.defaultOutput(path.join(d, 'holes.ts'));
  assert(path.basename(out) === 'holes.ts.repaired.mkv', 'got ' + path.basename(out));
});
test('resolution hints come from the file name, not the folder', async () => {
  assert(!R.hintsFromName('C:\\1080\\clip.mp4').hintH, 'folder name used');
  assert(R.hintsFromName('C:\\x\\clip.1080p.mp4').hintH === 1080, 'file name ignored');
});

// ---------------------------------------------------------------- A10 pipe hang
test('A10: writing into an ffmpeg that died fails instead of hanging', async () => {
  const noref = require(path.join(APP, 'engine', 'mp4noref'));
  const proc = spawn(process.execPath, ['-e', 'setTimeout(()=>process.exit(1),50)'], { stdio: ['pipe', 'ignore', 'pipe'] });
  const put = noref.makePipeWriter(proc);
  const big = Buffer.alloc(8 << 20);
  const t = setTimeout(() => {}, 0);
  const race = Promise.race([(async () => { for (let i = 0; i < 20; i++) await put(big); })(), new Promise((_, rej) => setTimeout(() => rej(new Error('HUNG')), 8000))]);
  const e = await rejects(race, null, 'write into dead process');
  clearTimeout(t);
  assert(e.message !== 'HUNG', 'writer hung');
});

// ---------------------------------------------------------------- A11 cancel with concurrent requests
test('A11: Cancel still stops a running job after another request arrives', async () => {
  const { makeDispatcher } = require(path.join(APP, 'engine', 'dispatch'));
  const sent = [];
  const api = {
    analyze: (_f, { signal }) => new Promise((res, rej) => { const t = setTimeout(() => res({ ok: 1 }), 5000); signal.addEventListener('abort', () => { clearTimeout(t); rej(new Error('Cancelled')); }); }),
    driveInfo: () => ({ drives: [] }),
  };
  const handle = makeDispatcher(api, m => sent.push(m));
  const job = handle({ id: 1, cmd: 'analyze', file: 'x' });
  await handle({ id: 2, cmd: 'drives', file: 'x', output: 'y', size: 1 });
  handle({ cmd: 'cancel' });
  await job;
  const r = sent.find(m => m.id === 1);
  assert(r && r.type === 'error' && /cancel/i.test(r.message), 'job not cancelled: ' + JSON.stringify(r));
});

// ---------------------------------------------------------------- A12 / verify
test('A12: verify honours Cancel', async () => {
  const f = fx.fresh('holes'); const res = await R.repair(await R.analyze(f, {}), {});
  const ac = new AbortController(); ac.abort();
  await rejects(R.verify(res.output, { signal: ac.signal }), /cancel/i, 'verify after cancel');
});
test('verify adds a check point right after each repaired hole', async () => {
  const f = fx.fresh('holes'); const res = await R.repair(await R.analyze(f, {}), {});
  const v = await R.verify(res.output, { extraTimes: [40, 70] });
  assert(v.checks.length === 7, 'checks ' + v.checks.length);
  assert(v.checks.some(c => Math.abs(c.at - 40) < 0.01), 'no check at 40 s');
});
test('every verify check point that decodes has its own thumbnail', async () => {
  const f = fx.fresh('hdrlost'); const res = await R.repair(await R.analyze(f, {}), {});
  const v = await R.verify(res.output, {});
  assert(v.thumbs.length === v.checks.length, `${v.thumbs.length} thumbs for ${v.checks.length} checks`);
});

// ---------------------------------------------------------------- small ones
test('scan never reports reading more than the file size in full mode', async () => {
  const { scanZeroGaps } = require(path.join(APP, 'engine', 'scan'));
  const f = fx.fresh('holes'); const s = await scanZeroGaps(f, { mode: 'full' });
  assert(s.bytesRead <= s.size, `${s.bytesRead} > ${s.size}`);
});
test('an MP4 with a destroyed start is not mistaken for MKV because of a stray marker', async () => {
  const f = fx.fresh('mp4-badstart'); const r = new E.FileReader(f);
  try { const c = R.detectContainer(r); assert(c.type === 'mp4', 'detected ' + c.type); } finally { r.close(); }
});
test('space needed for a camera rebuild counts the temporary copy and PCM audio', async () => {
  const need = R.spaceNeeded({ plan: 'mp4-orphan', size: 1e9, recoveredMs: 3600e3, tracks: [{ kind: 'audio', codec: 'AAC', channels: 2, sampleRate: 48000 }] });
  assert(need >= 2e9 + 1e9, 'need ' + need);
});

test('space needed for a new copy counts only the data that is still in the file', async () => {
  const mostlyMissing = R.spaceNeeded({ plan: 'mkv', size: 28e9, zeroBytes: 27.3e9 });
  assert(mostlyMissing < 1e9 && mostlyMissing >= 0.7e9, 'mostly-missing file needs ' + mostlyMissing);
  assert(R.spaceNeeded({ plan: 'mkv', size: 5e9, zeroBytes: 0 }) === 5e9, 'a complete file needs its own size, never more');
  assert(R.spaceNeeded({ plan: 'remux', size: 5e9 }) === 5e9, 'no scan figure: fall back to the whole size');
  const f = fx.fresh('holes'); const r = await R.analyze(f);
  assert(r.spaceNeeded > 0 && r.spaceNeeded < r.size, 'the report carries the figure: ' + r.spaceNeeded + ' of ' + r.size);
});

// ---------------------------------------------------------------- technical audit 2026-12-04
const MKV = require(path.join(APP, 'engine', 'mkv'));
/** Runs `fn` with ff.run replaced by `fake(realRun, args, opts)`. */
async function withFakeRun(fake, fn) {
  const real = ff.run; ff.run = (args, opts) => fake(real, args, opts);
  try { return await fn(); } finally { ff.run = real; }
}
const finals = dir => fs.readdirSync(dir).filter(n => /repaired/.test(n));

test('T1: a 45-minute camera recording with a lost index is rebuilt with a sample clip', async () => {
  const f = fx.freshLongCut(); const { sample } = fx.buildLong();
  const rep = await R.analyze(f, { referenceFile: sample });
  assert(rep.plan === 'mp4-orphan' && rep.canRepair, 'plan ' + rep.plan);
  const res = await R.repair(rep, {});
  const v = await R.verify(res.output, {});
  assert(v.ok, 'verify not ok'); assert(/^4[45]:/.test(v.duration), 'duration ' + v.duration);
  assert(!leftovers(path.dirname(f)).length, 'temp files left');
});
test('T2: a camera rebuild that ffmpeg cannot finish fails as "drive full" and leaves nothing behind', async () => {
  const f = fx.freshLongCut(); const { sample } = fx.buildLong();
  const rep = await R.analyze(f, { referenceFile: sample });
  const e = await withFakeRun(async (real, args, opts) => {
    const r = await real(args, opts);
    return /\.partial\.mov$/.test(args[args.length - 1]) ? { ...r, code: 1, stderr: 'av_interleaved_write_frame(): No space left on device' } : r;
  }, () => rejects(R.repair(rep, {}), /ENOSPC/, 'repair'));
  assert(/ran out of free space/.test(e.message), e.message);
  assert(!leftovers(path.dirname(f)).length && !finals(path.dirname(f)).length, 'files left: ' + fs.readdirSync(path.dirname(f)));
});
test('T3: a salvage that ffmpeg cannot write fails as "drive full" and leaves nothing behind', async () => {
  const f = fx.fresh('holes-ts'); const rep = await R.analyze(f, {});
  await withFakeRun(async (real, args, opts) => {
    const r = await real(args, opts);
    return args.includes('matroska') ? { ...r, code: 1, stderr: 'Error writing trailer: No space left on device' } : r;
  }, () => rejects(R.repair(rep, {}), /ENOSPC/, 'repair'));
  assert(!leftovers(path.dirname(f)).length && !finals(path.dirname(f)).length, 'files left: ' + fs.readdirSync(path.dirname(f)));
});
test('T4: a salvage that ffmpeg stopped half-way never gets the finished name', async () => {
  const { full } = fx.buildLong();
  const d = path.join(fx.DIR, 'run', 't4-' + Date.now()); fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, 'Long recording.mp4'); fs.copyFileSync(full, f);
  const rep = await R.analyze(f, {}); assert(rep.plan === 'remux', 'plan ' + rep.plan);
  let stopped = false;
  await withFakeRun(async (real, args, opts) => {
    if (!args.includes('matroska')) return real(args, opts);
    const out = args[args.length - 1], ac = new AbortController();
    const poll = setInterval(() => { try { if (fs.statSync(out).size > 4 << 20) { stopped = true; ac.abort(); } } catch (_) { /* not yet */ } }, 5);
    try { return await real(args, { ...opts, signal: ac.signal }); }
    catch (_) { return { code: 1, stderr: 'Error while decoding stream #0:0', stdout: null }; }   // ffmpeg died half-way
    finally { clearInterval(poll); }
  }, () => rejects(R.repair(rep, {}), /stopped before/, 'repair'));
  assert(stopped, 'the fake did not manage to stop ffmpeg half-way');
  assert(!leftovers(d).length && !finals(d).length, 'files left: ' + fs.readdirSync(d));
});
test('T5: the writer reports a full drive instead of crashing the engine', async () => {
  const { StagedWriter } = require(path.join(APP, 'engine', 'io'));
  const d = path.join(fx.DIR, 'run', 't5-' + Date.now()); fs.mkdirSync(d, { recursive: true });
  const realWrite = fs.write; let calls = 0;
  fs.write = function (fd, buf, off, len, pos, cb) {
    if (++calls === 1) { const e = new Error('ENOSPC: no space left on device, write'); e.code = 'ENOSPC'; return setImmediate(() => cb(e)); }
    return realWrite.apply(fs, arguments);
  };
  const w = new StagedWriter(path.join(d, 'x.partial.mkv'), { stage: 1024 });
  let caught = null;
  try {
    await w.write(Buffer.alloc(1024));
    await new Promise(r => setTimeout(r, 50));        // the engine is busy reading while the write fails
    await w.write(Buffer.alloc(1024)); await w.close();
  } catch (e) { caught = e; } finally { fs.write = realWrite; }
  assert(caught && caught.code === 'ENOSPC', 'error not reported: ' + caught);
  const again = await w.close().then(() => null, e => e);   // closing still reports the failure, but closes the file
  assert(again && again.code === 'ENOSPC', 'close did not report the failure');
  await w.close();                                     // closing a closed writer is harmless
  assert(w.fd == null, 'file still open');
  fs.rmSync(d, { recursive: true, force: true });
});
test('T6: in-place repair of a file cut exactly between two blocks shortens the last cluster', async () => {
  const f = fx.fresh('healthy');
  let r = new E.FileReader(f), last = -1, cut;
  try {
    const first = MKV.findCluster(r, 0, {});
    for (let at = Math.max(first, r.size - (8 << 20)); (at = MKV.findCluster(r, at, { chain: false, limit: r.size })) >= 0; at += 4) last = at;
    const c = MKV.readCluster(r, last, null);
    cut = c.dataStart + c.items[Math.floor(c.items.length / 2)].end;
  } finally { r.close(); }
  fs.truncateSync(f, cut); const before = md5(f);
  const rep = await R.analyze(f, {}); assert(rep.inPlace.possible, 'in-place not possible: ' + (rep.inPlace.reason || ''));
  await R.repair(rep, { mode: 'inplace' });
  r = new E.FileReader(f);
  try { const c = MKV.readCluster(r, last, null); assert(c && !c.truncated && c.end === cut, `last cluster ends at ${c && c.end}, cut at ${cut}`); } finally { r.close(); }
  assert((await R.verify(f, {})).ok, 'verify after in-place not ok');
  R.undo(f); assert(md5(f) === before, 'undo did not restore the original');
});
test('T7: a damaged timestamp scale in the header falls back to 1 ms', async () => {
  const f = fx.fresh('healthy');
  const head = fs.readFileSync(f).subarray(0, 8192);
  const at = head.indexOf(Buffer.from([0x2A, 0xD7, 0xB1])); assert(at > 0, 'no TimecodeScale in the header');
  const n = head[at + 3] & 0x7F;                              // a one-byte size, as ffmpeg writes it
  const fd = fs.openSync(f, 'r+'); fs.writeSync(fd, Buffer.alloc(n), 0, n, at + 4); fs.closeSync(fd);   // the value becomes 0
  const logs = []; const rep = await R.analyze(f, { emit: e => e.type === 'log' && logs.push(e.msg) });
  assert(rep.timescale === 1e6, 'timescale ' + rep.timescale);
  assert(logs.some(l => /Damaged timestamp scale/.test(l)), 'not mentioned in the log');
  const res = await R.repair(rep, {}); assert((await R.verify(res.output, {})).ok, 'verify not ok');
});
test('T8: Undo still works when the file already holds the original bytes', async () => {
  const f = fx.fresh('holes'); const before = md5(f);
  await R.repair(await R.analyze(f, {}), { mode: 'inplace' });
  R.undo(f);
  fs.renameSync(f + '.vrundo.used', f + '.vrundo');            // as if the app stopped before the journal was put away
  R.undo(f);
  assert(md5(f) === before && !exists(f + '.vrundo'), 'second undo changed the file or kept the journal');
});
test('T9: a save folder that is not there gives a clear message and leaves nothing behind', async () => {
  const f = fx.fresh('holes'); const rep = await R.analyze(f, {});
  const out = path.join(path.dirname(f), 'unplugged drive', 'holes.repaired.mkv');
  await rejects(R.repair(rep, { output: out }), /isn’t available/, 'repair');
  assert(!leftovers(path.dirname(f)).length && !finals(path.dirname(f)).length, 'files left');
});

// ---------------------------------------------------------------- N: rebuild without a sample clip (3.3.0)
test('N1: a recording with no index at all offers the try without a sample clip', async () => {
  const rep = await R.analyze(fx.fresh('mp4-noindex'), {});
  assert(rep.plan === 'needs-reference' && rep.canTryWithoutSample && !rep.canRepair, `plan ${rep.plan}, canTry ${rep.canTryWithoutSample}`);
});
test('N2: without a sample clip the picture is rebuilt, plays at the chosen speed and checks clean', async () => {
  const f = fx.fresh('mp4-noindex');
  const rep = await R.analyze(f, { noSample: true });
  assert(rep.plan === 'mp4-noref' && rep.canRepair && rep.noSample && rep.nr.pictureOnly && rep.nr.fpsGuessed, 'plan ' + rep.plan);
  assert(rep.nr.frames > 2600 && rep.sampleErrors === 0, `${rep.nr.frames} frames, ${rep.sampleErrors} decode errors in the sample`);
  const res = await R.repair(rep, { fps: 25 });
  assert(Math.abs(res.durationMs - rep.nr.frames / 25 * 1000) < 100, `length ${res.durationMs} ms for ${rep.nr.frames} frames at 25 fps`);
  const v = await R.verify(res.output, {});
  assert(v.ok, 'verify not ok');
});
test('N3: the frame rate written in the file name is used when there is no sound to measure it', async () => {
  const rep = await R.analyze(fx.fresh('mp4-noindex', null, 'Drone 25fps.mp4'), { noSample: true });
  assert(rep.plan === 'mp4-noref' && rep.nr.fps.fps === 25, 'fps ' + (rep.nr && rep.nr.fps.fps));
});
for (const name of fx.CAMERA) {
  test(`N4: every frame of a camera recording is found exactly without its index (${name})`, async () => {
    const { full, cut } = fx.freshCameraCut(name);
    const truth = new Map(require('child_process').execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pos,size', '-of', 'csv=p=0', full], { maxBuffer: 1 << 28 })
      .toString().trim().split(/\r?\n/).map(l => l.split(',').map(Number)).map(([size, pos]) => [pos, size]));
    const mp4 = require(path.join(APP, 'engine', 'mp4')), nr = require(path.join(APP, 'engine', 'mp4noref'));
    const r = new E.FileReader(cut); let md; try { md = mp4.topLevel(r).find(b => b.type === 'mdat'); } finally { r.close(); }
    const w = await nr.mapVideoOnly(cut, { start: md.dataStart, end: md.end }, nr.genericVc(/hevc/.test(name) ? 'hevc' : 'h264'), () => false, {});
    const exact = w.video.filter(a => truth.get(a.pos) === a.size).length;
    assert(exact === truth.size && w.video.length === truth.size, `${truth.size} frames, found ${w.video.length}, ${exact} exactly`);
  });
}
test('N5: a camera recording with sound in 1080p50 is rebuilt without a sample clip with no decode errors', async () => {
  const { cut } = fx.freshCameraCut('h264-pcm-1080p50');
  const rep = await R.analyze(cut, { noSample: true });
  assert(rep.plan === 'mp4-noref' && rep.nr.frames === 1000 && rep.sampleErrors === 0, `plan ${rep.plan}, ${rep.nr && rep.nr.frames} frames, ${rep.sampleErrors} errors`);
  const res = await R.repair(rep, { fps: 50 });
  const pr = await ff.run(['-v', 'error', '-i', res.output, '-f', 'null', '-'], { timeoutMs: 300000 });
  assert(!pr.stderr.trim() && Math.abs(res.durationMs - 20000) < 50, `decode errors: ${pr.stderr.split('\n')[0]}; length ${res.durationMs} ms`);
});

test('N6: the reference count found without a sample clip holds for the whole recording, not just its first frames', async () => {
  const { cut } = fx.freshCameraCut('h264-pcm-720p50-grain');
  const rep = await R.analyze(cut, { noSample: true });
  assert(rep.plan === 'mp4-noref' && rep.nr.frames === 600, `plan ${rep.plan}, ${rep.nr && rep.nr.frames} frames`);
  const res = await R.repair(rep, { fps: 50 });
  const pr = await ff.run(['-v', 'error', '-i', res.output, '-f', 'null', '-'], { timeoutMs: 300000 });
  const errs = pr.stderr.split(/\r?\n/).filter(Boolean);
  assert(!errs.length, `${errs.length} decode error lines, first: ${errs[0]}`);
});

// ---------------------------------------------------------------- N7-N9: sound without a sample clip (uncompressed PCM)
test('N7: the layout of uncompressed sound is found from the sound itself (sample size, byte order, channels)', async () => {
  const nr = require(path.join(APP, 'engine', 'mp4noref'));
  const d = path.join(fx.DIR, 'run', 'pcm-' + Date.now()); fs.mkdirSync(d, { recursive: true });
  // 20 stretches of sound with "pictures" (random bytes) between them; 5760 bytes hold whole frames of every layout tried
  const make = (name, sampleAt) => {
    const f = path.join(d, name + '.bin'), parts = [], skips = []; let pos = 0, t = 0;
    for (let k = 0; k < 20; k++) {
      const pic = require('crypto').randomBytes(3000 + k * 17); parts.push(pic); pos += pic.length;
      const s = Buffer.alloc(5760); for (let i = 0; i < 5760;) i = sampleAt(s, i, t++);
      parts.push(s); skips.push({ start: pos, end: pos + 5760, before: k + 1 }); pos += 5760;
    }
    fs.writeFileSync(f, Buffer.concat(parts));
    return nr.detectPcm(f, skips, () => {});
  };
  const tone = (t, hz, rate = 48000) => 0.3 * Math.sin(2 * Math.PI * hz * t / rate) + 0.1 * Math.sin(2 * Math.PI * 97 * t / rate) + 0.002 * (Math.random() - 0.5);
  const w16 = (le, b, i, v) => { const x = Math.round(v * 32767); if (le) b.writeInt16LE(x, i); else b.writeInt16BE(x, i); return i + 2; };
  const w24 = (le, b, i, v) => { const x = Math.round(v * 8388607); if (le) b.writeIntLE(x, i, 3); else b.writeIntBE(x, i, 3); return i + 3; };
  const cases = [
    ['16-bit stereo, little-endian', (b, i, t) => w16(true, b, w16(true, b, i, tone(t, 440)), tone(t, 650)), { bytes: 2, bigEndian: false, channels: 2 }],
    ['24-bit 4 channels, big-endian', (b, i, t) => [440, 523, 659, 784].reduce((j, hz) => w24(false, b, j, tone(t, hz)), i), { bytes: 3, bigEndian: true, channels: 4 }],
    ['one microphone on both channels', (b, i, t) => { const v = tone(t, 440); return w16(true, b, w16(true, b, i, v), v); }, { bytes: 2, bigEndian: false, channels: 2 }],
    ['16-bit mono, big-endian', (b, i, t) => w16(false, b, i, tone(t, 300)), { bytes: 2, bigEndian: true, channels: 1 }],
    ['24-bit stereo, little-endian', (b, i, t) => w24(true, b, w24(true, b, i, tone(t, 440)), tone(t, 880)), { bytes: 3, bigEndian: false, channels: 2 }],
  ];
  for (const [name, fn, want] of cases) {
    const got = make(name.replace(/\W+/g, '-'), fn);
    assert(got && got.bytes === want.bytes && got.bigEndian === want.bigEndian && got.channels === want.channels, `${name}: found ${JSON.stringify(got)}`);
  }
  // compressed sound (here: random bytes) is not taken for PCM; silence is, with the usual layout assumed
  assert(make('noise', (b, i) => { require('crypto').randomFillSync(b, i, 2); return i + 2; }) === null, 'random bytes were read as sound');
  const silent = make('silence', (b, i) => i + 2);
  assert(silent && silent.guessed && silent.bytes === 2 && silent.channels === 2, 'silence: ' + JSON.stringify(silent));
});
for (const [name, fps, bits] of [['h264-pcm-1080p50', 50, 16], ['h264-pcm24-25p', 25, 24], ['h264-pcm-720p50-grain', 50, 16]]) {
  test(`N8: without a sample clip a camera recording gets its sound back, in sync and at the measured speed (${name})`, async () => {
    const { full, cut } = fx.freshCameraCut(name);
    const rep = await R.analyze(cut, { noSample: true });
    assert(rep.plan === 'mp4-noref' && !rep.nr.pictureOnly && rep.nr.fpsFromSound && !rep.nr.fpsGuessed && rep.nr.fps.fps === fps, `plan ${rep.plan}, pictureOnly ${rep.nr && rep.nr.pictureOnly}, fps ${rep.nr && rep.nr.fps.fps}`);
    assert(rep.nr.sound && rep.nr.sound.bits === bits && rep.nr.sound.channels === 2 && rep.nr.sound.sampleRate === 48000 && /\.mov$/.test(rep.output), `sound ${JSON.stringify(rep.nr.sound)}, output ${rep.output}`);
    const res = await R.repair(rep, {});
    const run = args => require('child_process').execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
    const md5 = f => run(['-i', f, '-map', '0:a', '-f', 'md5', '-']).trim();
    assert(md5(full) === md5(res.output), 'the sound is not the original sound, byte for byte');
    // sync: every picture at exactly its original time, and both streams start where the original's do
    const pk = (f, sel) => require('child_process').execFileSync('ffprobe', ['-v', 'error', '-select_streams', sel, '-show_entries', 'packet=pts_time,size', '-of', 'csv=p=0', f], { encoding: 'utf8', maxBuffer: 1 << 28 })
      .trim().split(/\r?\n/).map(l => l.split(',')).map(([t, s]) => `${(+t).toFixed(4)}/${s}`).sort();
    const a = pk(full, 'v'), b = pk(res.output, 'v');
    const same = a.filter((x, i) => x === b[i]).length;
    assert(a.length === b.length && same === a.length, `${same} of ${a.length} pictures at their original time (repaired has ${b.length})`);
    const start = (f, sel) => +require('child_process').execFileSync('ffprobe', ['-v', 'error', '-select_streams', sel, '-show_entries', 'stream=start_time', '-of', 'csv=p=0', f], { encoding: 'utf8' }).trim();
    assert(start(res.output, 'a') === start(full, 'a') && start(res.output, 'v') === start(full, 'v'), 'the sound or the picture starts at another time than in the original');
    const errs = run(['-i', res.output, '-f', 'null', '-']).trim();
    assert(!errs, 'decode errors: ' + errs.split('\n')[0]);
  });
}
test('N9: a speed written in the file name does not override the speed measured from the sound', async () => {
  const { cut } = fx.freshCameraCut('h264-pcm-1080p50');
  const named = path.join(path.dirname(cut), 'Interview 30fps.mov'); fs.renameSync(cut, named);
  const rep = await R.analyze(named, { noSample: true });
  assert(rep.plan === 'mp4-noref' && !rep.nr.pictureOnly && rep.nr.fps.fps === 50, `fps ${rep.nr && rep.nr.fps.fps}, pictureOnly ${rep.nr && rep.nr.pictureOnly}`);
});

// N10/N11: decode errors alone miss wrong colours (chroma QP offset) and wrong B pictures (B weighting):
// every picture must equal the original's, with x264's settings text (N10) and without it (N11, the camera case)
const samePictures = async (name, opt) => {
  const { full, cut } = fx.freshCameraCut(name, opt);
  const rep = await R.analyze(cut, { noSample: true });
  assert(rep.plan === 'mp4-noref', 'plan ' + rep.plan);
  const res = await R.repair(rep, {});
  const md = f => require('child_process').execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-i', f, '-map', '0:v', '-f', 'framemd5', '-'], { encoding: 'utf8', maxBuffer: 1 << 28 })
    .split(/\r?\n/).filter(l => l && l[0] !== '#').map(l => l.split(',').pop().trim());
  const a = md(full), b = md(res.output);
  const same = a.filter((h, i) => h === b[i]).length;
  assert(a.length === b.length && same === a.length, `${same} of ${a.length} pictures identical (repaired has ${b.length})`);
};
for (const name of ['h264-pcm-1080p50', 'h264-pcm24-25p', 'h264-pcm-720p50-grain', 'h264-pcm-720p25-medium', 'h264-intra-4k']) {
  test(`N10: without a sample clip every rebuilt picture is identical to the original one (${name})`, () => samePictures(name));
}
for (const name of ['h264-pcm-1080p50', 'h264-pcm-720p50-grain', 'h264-pcm-720p25-medium', 'h264-intra-4k']) {
  test(`N11: the same without the encoder's settings text in the stream (${name})`, () => samePictures(name, { noSettingsText: true }));
}

// ---------------------------------------------------------------- runner
(async () => {
  const filter = process.argv[2];
  fx.build();
  let pass = 0, fail = 0;
  for (const t of tests) {
    if (filter && !t.name.toLowerCase().includes(filter.toLowerCase())) continue;
    const t0 = Date.now();
    try { await t.fn(); pass++; console.log(`PASS  ${t.name}  (${((Date.now() - t0) / 1000).toFixed(1)} s)`); }
    catch (e) { fail++; console.log(`FAIL  ${t.name}\n      ${e.message.split('\n')[0]}`); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  try { fs.rmSync(path.join(fx.DIR, 'run'), { recursive: true, force: true }); } catch (_) { /* */ }
  process.exit(fail ? 1 : 0);
})();
