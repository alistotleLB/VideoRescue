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

// ---------------------------------------------------------------- G: gaps found by the test review of 2026-12-22
const run = (exe, args) => require('child_process').execFileSync(exe, ['-v', 'error', ...args], { maxBuffer: 1 << 29 });
const streamsOf = f => run('ffprobe', ['-show_entries', 'stream=codec_type', '-of', 'csv=p=0', f]).toString().trim().split(/\r?\n/);
const soundOf = (f, i, fmt) => run('ffmpeg', ['-i', f, '-map', `0:a:${i}`, '-f', fmt, '-']);
const picturesOf = f => run('ffmpeg', ['-i', f, '-map', '0:v', '-f', 'framemd5', '-']).toString().split(/\r?\n/).filter(l => l && l[0] !== '#').map(l => l.split(',').pop().trim());

for (const [name, mics, bytes] of [['two-mics-16bit', 2, 2], ['four-mics-24bit', 4, 3], ['one-mic-16bit', 1, 2]]) {
  test(`G1: every microphone track comes back as its own track, with its own sound (${name})`, async () => {
    const { full, sample, cut } = fx.freshWithSample(name);
    const rep = await R.analyze(cut, { referenceFile: sample });
    assert(rep.plan === 'mp4-orphan', 'plan ' + rep.plan);
    const res = await R.repair(rep, {});
    const got = streamsOf(res.output);
    assert(got.filter(s => s === 'audio').length === mics, 'tracks in the copy: ' + got.join(', '));
    const a = picturesOf(full), b = picturesOf(res.output);
    assert(a.length === b.length && a.every((h, i) => h === b[i]), `${b.length} of ${a.length} pictures, or some differ`);
    for (let i = 0; i < mics; i++) {
      const want = soundOf(full, i, bytes === 3 ? 's24le' : 's16le'), have = soundOf(res.output, i, bytes === 3 ? 's24le' : 's16le');
      // after the last picture nothing says where one track ends: the final 0.05 s may be off, nothing before it
      const end = 0.05 * 48000 * bytes;
      assert(Math.abs(want.length - have.length) < end, `track ${i + 1}: ${have.length} of ${want.length} bytes`);
      assert(want.subarray(0, want.length - end).equals(have.subarray(0, want.length - end)), `track ${i + 1} is not the original sound`);
    }
    assert((await R.verify(res.output, {})).ok, 'verify not ok');
  });
}
test('G1: the byte order and size of uncompressed sound are read from the sample clip', async () => {
  const mp4 = require(path.join(APP, 'engine', 'mp4'));
  const d = path.join(fx.DIR, 'run', 'pcm-kinds-' + Date.now()); fs.mkdirSync(d, { recursive: true });
  for (const [codec, ext, bits, bigEndian] of [['pcm_s16le', 'mov', 16, false], ['pcm_s16be', 'mov', 16, true], ['pcm_s24le', 'mov', 24, false], ['pcm_s24be', 'mov', 24, true],
    ['pcm_s32le', 'mov', 32, false], ['pcm_s16le', 'mp4', 16, false], ['pcm_s16be', 'mp4', 16, true], ['pcm_s24le', 'mp4', 24, false], ['pcm_s24be', 'mp4', 24, true]]) {
    const f = path.join(d, codec + '.' + ext);
    run('ffmpeg', ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '0.2', '-ac', '2', '-c:a', codec, f]);
    const e = mp4.readReference(f).tracks[0].entry;
    assert(e.codec === 'pcm' && e.bits === bits && !!e.bigEndian === bigEndian && e.blockAlign === bits / 4, `${codec} in ${ext}: ${JSON.stringify({ ...e, raw: undefined })}`);
  }
});
test('G1: a stretch of sound of a size the sample clip never had is still divided between the right tracks', async () => {
  const { splitSound } = require(path.join(APP, 'engine', 'mp4'));
  const track = (id, blockAlign) => ({ id, kind: 'audio', codec: 'pcm', entry: { blockAlign, sampleRate: 48000 } });
  const pattern = (...chunks) => ({ chunks: chunks.map(([t, bytes]) => ({ track: t, bytes })), total: chunks.reduce((a, c) => a + c[1], 0), n: 1 });
  const show = parts => parts && parts.map(c => `${c.track}@${c.at}+${c.size}`).join(' ');
  // a mono and a stereo track; the clip only had 1601 samples per picture, the recording also has 1602 (as at 29.97 fps)
  const tracks = [track(2, 2), track(3, 4)];
  const got = show(splitSound(1602 * 6, { list: [pattern([2, 1601 * 2], [3, 1601 * 4])], ending: null }, tracks, { 2: 0, 3: 0 }, false));
  assert(got === '2@0+3204 3@3204+6408', 'divided as ' + got);
  // a clip with a single stretch of pictures: what follows it is the only example there is
  const { soundPatterns } = require(path.join(APP, 'engine', 'mp4'));
  const short = soundPatterns({ tracks }, [{ track: 1, bytes: 9000 }, { track: 2, bytes: 3200 }, { track: 3, bytes: 6400 }], { id: 1 });
  assert(short && show(splitSound(9600, short, tracks, { 2: 0, 3: 0 }, false)) === '2@0+3200 3@3200+6400', 'a very short clip is not used');
  // two divisions of the same size: the one that keeps the tracks in step is right
  const list = [pattern([2, 4000], [3, 4000]), pattern([2, 2000], [3, 6000])];
  assert(show(splitSound(8000, { list, ending: null }, tracks, { 2: 1, 3: 1 - 500 / 48000 }, false)) === '2@0+2000 3@2000+6000', 'the tracks drift apart');
});
test('G2: an Undo that was interrupted at any point can be done again', async () => {
  for (const stopAt of [1, 2, 3, 5, 'truncate']) {
    const f = fx.fresh('holes'); const before = md5(f);
    await R.repair(await R.analyze(f, {}), { mode: 'inplace' });
    const real = { writeSync: fs.writeSync, ftruncateSync: fs.ftruncateSync }; let n = 0;
    const fail = () => { const e = new Error('EIO: i/o error, write'); e.code = 'EIO'; throw e; };
    fs.writeSync = (...a) => (++n === stopAt ? fail() : real.writeSync.apply(fs, a));
    fs.ftruncateSync = (...a) => (stopAt === 'truncate' ? fail() : real.ftruncateSync.apply(fs, a));
    let failed = false; try { R.undo(f); } catch (e) { failed = /EIO/.test(e.message); } finally { Object.assign(fs, real); }
    assert(failed || stopAt === 1, `the write error at ${stopAt} was not reported`);     // 1 = the note in the undo file, which may fail
    if (failed) { assert(exists(f + '.vrundo'), 'the undo file is gone'); R.undo(f); }
    assert(md5(f) === before, `stopped at ${stopAt}: the original did not come back`);
  }
});
test('G2: after an interrupted Undo, another file of the same size is refused and not touched', async () => {
  const f = fx.fresh('holes');
  await R.repair(await R.analyze(f, {}), { mode: 'inplace' });
  const real = fs.writeSync; let n = 0;
  fs.writeSync = (...a) => { if (++n === 3) throw new Error('EIO: i/o error, write'); return real.apply(fs, a); };
  try { R.undo(f); } catch (e) { assert(/EIO/.test(e.message), e.message); } finally { fs.writeSync = real; }
  assert(n >= 3, 'the Undo was not interrupted');
  fs.writeFileSync(f, Buffer.alloc(fs.statSync(f).size, 'another recording ')); const other = md5(f);
  await rejects((async () => R.undo(f))(), /changed after the in-place repair/, 'Undo on another file');
  assert(md5(f) === other, 'the other file was touched');
});
test('G3: files with the names once used for temporary picture and sound are kept', async () => {
  const { sample, cut } = fx.freshWithSample('hevc-aac'); const rep = await R.analyze(cut, { referenceFile: sample });
  const mine = ['.vrtmp.mkv', '.vrtmp0.wav'].map(x => R.partialOf(rep.output) + x); for (const m of mine) fs.writeFileSync(m, 'my own file');
  const res = await R.repair(rep, {});
  assert(mine.every(m => exists(m) && fs.readFileSync(m, 'utf8') === 'my own file'), 'a file was overwritten or deleted');
  assert((await R.verify(res.output, {})).ok && leftovers(path.dirname(cut)).length === 2, 'files left: ' + leftovers(path.dirname(cut)));
});
test('G3: a paused repair never continues in a file that is not its unfinished copy', async () => {
  const f = fx.fresh('holes'); const rep = await R.analyze(f, {});
  const res = await R.repair(rep, { timeBudgetMs: 1 }); assert(res.paused, 'not paused');
  const state = () => JSON.parse(JSON.stringify(res.state));
  fs.writeFileSync(state().part, 'my own file');
  await rejects(R.repair(rep, { resume: state() }), /has changed since the pause/, 'continuing');
  assert(fs.readFileSync(state().part, 'utf8') === 'my own file', 'the file was overwritten or deleted');
  const before = md5(f);                                              // a job saved by an older version, pointing at the original
  await rejects(R.repair(rep, { resume: { ...state(), part: f, partStamp: undefined } }), /has changed since the pause/, 'continuing in the original');
  assert(exists(f) && md5(f) === before, 'the original was touched');
});
test('G3: a repair never writes over a file that has the temporary name', async () => {
  const f = fx.fresh('holes'); const rep = await R.analyze(f, {});
  const mine = R.partialOf(rep.output); fs.writeFileSync(mine, 'my own file');
  const res = await R.repair(rep, {});
  assert(fs.readFileSync(mine, 'utf8') === 'my own file', 'the file was overwritten');
  assert(res.output === rep.output && (await R.verify(res.output, {})).ok, 'the repair did not work');
  assert(leftovers(path.dirname(f)).length === 1, 'files left: ' + leftovers(path.dirname(f)));
  const ac = new AbortController(); ac.abort();
  await rejects(R.repair(rep, { signal: ac.signal }), /cancel/i, 'cancelled repair');
  assert(fs.readFileSync(mine, 'utf8') === 'my own file', 'Cancel deleted the file');
});
test('G3: a file that took the output name after the check is kept, unless the user chose to replace it', async () => {
  const f = fx.fresh('holes'); const rep = await R.analyze(f, {});
  fs.writeFileSync(rep.output, 'arrived later');
  const res = await R.repair(rep, {});
  assert(fs.readFileSync(rep.output, 'utf8') === 'arrived later', 'the file was overwritten');
  assert(path.basename(res.output) === 'holes.repaired (2).mkv' && (await R.verify(res.output, {})).ok, 'saved as ' + res.output);
  const res2 = await R.repair(rep, { output: rep.output, overwrite: true });
  assert(res2.output === rep.output && (await R.verify(rep.output, {})).ok, 'a confirmed replacement was not made');
  assert(!leftovers(path.dirname(f)).length, 'files left: ' + leftovers(path.dirname(f)));
});
test('G3: a paused command-line repair continues in its own unfinished copy', async () => {
  const f = fx.fresh('holes'); const rep = await R.analyze(f, {});
  const mine = R.partialOf(rep.output); fs.writeFileSync(mine, 'my own file');
  let res = await R.repair(rep, { timeBudgetMs: 1 }), rounds = 0;
  while (res.paused && rounds++ < 500) res = await R.repair(rep, { timeBudgetMs: 5, resume: JSON.parse(JSON.stringify(res.state)) });
  assert(rounds > 0 && !res.paused, `paused ${rounds} times`);
  assert(fs.readFileSync(mine, 'utf8') === 'my own file', 'the file was overwritten');
  assert((await R.verify(res.output, {})).ok, 'verify not ok');
});
test('G4: in-place repair refuses a file that was replaced or changed after the check', async () => {
  const f = fx.fresh('holes'); const rep = await R.analyze(f, {});
  fs.copyFileSync(fx.fresh('hdrlost'), f); const before = md5(f);
  await rejects(R.repair(rep, { mode: 'inplace' }), /changed since it was checked/, 'in-place on another file');
  assert(md5(f) === before && !exists(f + '.vrundo'), 'the replacement was touched');
  // same size, other bytes: only the date tells
  const g = fx.fresh('holes'); const rep2 = await R.analyze(g, {});
  const fd = fs.openSync(g, 'r+'); fs.writeSync(fd, Buffer.from('x'), 0, 1, 5 << 20); fs.closeSync(fd); const before2 = md5(g);
  await rejects(R.repair(rep2, { mode: 'inplace' }), /changed since it was checked/, 'in-place on a changed file');
  assert(md5(g) === before2, 'the changed file was touched');
  // another file with the same size and date
  const h = fx.fresh('holes'), when = new Date('2026-01-02T03:04:05Z'); fs.utimesSync(h, when, when); const rep3 = await R.analyze(h, {});
  const other = h + '.new'; fs.writeFileSync(other, Buffer.alloc(fs.statSync(h).size, 7)); fs.utimesSync(other, when, when); fs.renameSync(other, h); const before3 = md5(h);
  await rejects(R.repair(rep3, { mode: 'inplace' }), /changed since it was checked/, 'in-place on another file with the same size and date');
  assert(md5(h) === before3, 'the other file was touched');
});
test('G4: in-place repair refuses a file that changes while the repair is being planned', async () => {
  const f = fx.fresh('holes'); const rep = await R.analyze(f, {});
  const other = fx.fresh('hdrlost'), before = md5(other), real = MKV.planInPlace;
  MKV.planInPlace = async (...a) => { const p = await real(...a); fs.copyFileSync(other, f); return p; };
  try { await rejects(R.repair(rep, { mode: 'inplace' }), /changed since it was checked/, 'in-place'); } finally { MKV.planInPlace = real; }
  assert(md5(f) === before, 'the replacement was touched');
});
test('G4: repair in place, undo, and repair in place again works without a new check, as the page does it', async () => {
  const { makeDispatcher } = require(path.join(APP, 'engine', 'dispatch'));
  const f = fx.fresh('holes'); const before = md5(f); const sent = [];
  const handle = makeDispatcher(R, m => m.type !== 'event' && sent.push(m)); let id = 0;
  for (const m of [{ cmd: 'analyze', file: f }, { cmd: 'repair', mode: 'inplace' }, { cmd: 'undo', file: f }, { cmd: 'repair', mode: 'inplace' }, { cmd: 'undo', file: f }]) await handle({ id: ++id, ...m });
  assert(sent.length === 5 && sent.every(m => m.type === 'result'), 'answers: ' + JSON.stringify(sent.filter(m => m.type === 'error')));
  assert(md5(f) === before, 'the original did not come back');
});
test('G5: a checker that crashes is never reported as a clean video', async () => {
  const f = fx.fresh('healthy');
  // an access violation, a plain failure, killed from outside, a failure that only left a message we normally skip
  for (const [code, stderr] of [[3221225477, ''], [1, ''], [null, ''], [1, 'Error while filtering: Invalid data']]) {
    const v = await withFakeRun(async (real, args, opts) => { const r = await real(args, opts); return args.includes('mjpeg') ? { ...r, code, stderr } : r; }, () => R.verify(f, {}));
    assert(!v.ok && v.checks.every(c => c.errors > 0), `exit code ${code}: reported as clean`);
  }
});
test('G6: an unfinished MP4 download keeps picture and sound in step on both sides of a hole', async () => {
  const { full, file } = fx.freshUnfinishedMp4();
  const rep = await R.analyze(file, {});
  assert(rep.plan === 'mp4-noref' && rep.canRepair && !rep.noSample && rep.tracks.some(t => t.kind === 'audio' && t.codec === 'AAC'), `plan ${rep.plan}, tracks ${rep.tracks.map(t => t.codec)}`);
  const res = await R.repair(rep, {});
  const packets = (f, sel) => run('ffprobe', ['-select_streams', sel, '-show_packets', '-show_data_hash', 'md5', '-show_entries', 'packet=pts_time,data_hash', '-of', 'csv=p=0', f]).toString().trim().split(/\r?\n/).map(l => l.split(',')).map(([t, h]) => ({ t: +t, h }));
  const shift = {};
  for (const [sel, least] of [['v', 0.93], ['a', 0.95]]) {
    const a = packets(full, sel), b = packets(res.output, sel);
    const at = new Map(a.map(p => [p.t.toFixed(3), p.h]));
    // the copy may start a moment later as a whole; every packet must be the original one from that very moment
    const offsets = a.slice(0, 5).map(p => b[0].t - p.t);
    const found = offsets.map(d => ({ d, off: b.filter(p => ![0, 0.001, -0.001].some(e => at.get((p.t - d + e).toFixed(3)) === p.h)) })).sort((x, y) => x.off.length - y.off.length)[0];
    // (a picture right at the edge of the hole may be one place off: the pictures it is counted against are gone)
    const times = b.map(p => p.t).sort((x, y) => x - y); let gap = 1; times.forEach((t, i) => { if (i && t - times[i - 1] > times[gap] - times[gap - 1]) gap = i; });
    const stray = found.off.filter(p => p.t < times[gap - 1] - 0.5 || p.t > times[gap] + 0.5);
    assert(!stray.length && found.off.length <= 2 && b.length >= least * a.length, `${sel}: ${found.off.length} of ${b.length} not at their original time, first at ${found.off.length && found.off[0].t} s (the original has ${a.length})`);
    assert(b.some(p => p.t < 30) && b.some(p => p.t > 60), sel + ': one side of the hole is missing');
    shift[sel] = found.d;
  }
  assert(Math.abs(shift.v - shift.a) < 0.03, `sound and picture are ${(shift.a - shift.v).toFixed(3)} s apart`);
  assert((await R.verify(res.output, {})).ok, 'verify not ok');
});
test('G7: a phone recording (HEVC with AAC sound) is rebuilt exactly with a sample clip', async () => {
  const { full, sample, cut } = fx.freshWithSample('hevc-aac');
  const rep = await R.analyze(cut, { referenceFile: sample });
  assert(rep.plan === 'mp4-orphan' && rep.sampleErrors === 0, `plan ${rep.plan}, ${rep.sampleErrors} errors in the sample`);
  const res = await R.repair(rep, {});
  const a = picturesOf(full), b = picturesOf(res.output), same = a.filter((h, i) => h === b[i]).length;
  assert(a.length === b.length && same === a.length, `${same} of ${a.length} pictures identical (repaired has ${b.length})`);
  const want = soundOf(full, 0, 's16le'), have = soundOf(res.output, 0, 's16le'), n = Math.min(want.length, have.length) >> 1;
  assert(Math.abs(want.length - have.length) < 0.05 * 48000 * 4, `sound: ${have.length} of ${want.length} bytes`);
  let worst = 0; for (let i = 0; i < n; i++) worst = Math.max(worst, Math.abs(want.readInt16LE(i * 2) - have.readInt16LE(i * 2)));
  assert(worst <= 2, 'the sound differs from the original by up to ' + worst);
});
test('G8: the quick scan never calls anything empty that is not, whatever pieces arrived', async () => {
  const { scanZeroGaps } = require(path.join(APP, 'engine', 'scan')); const K = 1024, M = K * K, SIZE = 24 * M + 12345;
  const d = path.join(fx.DIR, 'run', 'pieces-' + Date.now()); fs.mkdirSync(d, { recursive: true }); const f = path.join(d, 'pieces.bin');
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (const [piece, have] of [[16 * K, 0.5], [64 * K, 0.3], [256 * K, 0.5], [256 * K, 0.1], [300001, 0.4], [M, 0.5], [5 * M, 0.5], [SIZE, 1], [SIZE, 0], [0, 0]]) {
    const b = Buffer.alloc(SIZE, 0xA5);
    if (piece) { for (let p = 0; p < SIZE; p += piece) if (rnd() >= have) b.fill(0, p, Math.min(SIZE, p + piece)); }
    else for (let p = M; p < SIZE - M; p += 512 * K) if (p === M || p + 512 * K >= SIZE - M || rnd() < 0.5) b.fill(0, p, p + 16 * K);   // single blocks, each on a spot the scan looks at
    fs.writeFileSync(f, b);
    const quick = await scanZeroGaps(f, { edge: M }), full = await scanZeroGaps(f, { mode: 'full' }), what = `pieces of ${piece} bytes, ${100 * have}% there`;
    assert(quick.mode === 'quick' && full.mode === 'full', what + ': wrong mode');
    const wrong = quick.gaps.filter(g => !b.subarray(g.start, g.end).equals(Buffer.alloc(g.end - g.start)));
    assert(!wrong.length, `${what}: ${wrong.length} of ${quick.gaps.length} holes contain data, first ${JSON.stringify(wrong[0])}`);
    const real = new Set(full.gaps.map(g => g.start + '-' + g.end)), odd = quick.gaps.filter(g => !real.has(g.start + '-' + g.end));
    assert(!odd.length, `${what}: ${odd.length} holes have other edges than in the full scan, first ${JSON.stringify(odd[0])}`);
    // every hole that covers a spot the scan looks at must be found
    const looksAt = g => { for (let p = M; p < SIZE - M; p += 512 * K) if (g.start <= p && g.end >= p + 16 * K) return true; return g.start < M || g.end > SIZE - M; };
    const found = new Set(quick.gaps.map(g => g.start + '-' + g.end)), lost = full.gaps.filter(g => looksAt(g) && !found.has(g.start + '-' + g.end));
    assert(!lost.length, `${what}: ${lost.length} holes were missed, first ${JSON.stringify(lost[0])}`);
    assert(quick.bytesRead <= 2 * M + SIZE / 32 + quick.zeroBytes + (quick.gaps.length + 1) * 1.1 * M, `${what}: read ${quick.bytesRead} bytes`);
  }
});
test('G8: a drive that returns less than asked for never turns footage into a hole', async () => {
  const { scanZeroGaps } = require(path.join(APP, 'engine', 'scan')); const M = 1 << 20, SIZE = 24 * M + 777;
  const d = path.join(fx.DIR, 'run', 'short-' + Date.now()); fs.mkdirSync(d, { recursive: true }); const f = path.join(d, 'short.bin');
  const b = Buffer.alloc(SIZE); for (const [x, y] of [[0, 3 * M], [9 * M + 5000, 9 * M + 300000], [15 * M, 19 * M], [23 * M, SIZE]]) b.fill(0xA5, x, y);
  fs.writeFileSync(f, b); const right = await scanZeroGaps(f, { mode: 'full' }); assert(right.gaps.length === 3, 'holes: ' + right.gaps.length);
  const open = fs.promises.open;
  fs.promises.open = async (...a) => { const fh = await open(...a); return { stat: () => fh.stat(), close: () => fh.close(), read: (buf, off, len, pos) => fh.read(buf, off, Math.max(1, Math.ceil(len * 0.6)), pos) }; };
  try { for (const mode of ['quick', 'full']) { const s = await scanZeroGaps(f, { mode, edge: M }); assert(JSON.stringify(s.gaps) === JSON.stringify(right.gaps), `${mode}: ${JSON.stringify(s.gaps)}`); } } finally { fs.promises.open = open; }
});
test('G8: a hole inside one big picture is reported as skipped, in a copy and in place', async () => {
  const f = fx.fresh('healthy'); const MKVE = MKV, hr = await R.analyze(f, {});
  const buf = fs.readFileSync(f); let best = null;                    // the biggest block in the file
  const reader = { size: buf.length, get: (p, n) => buf.subarray(p, p + n) };
  for (let p = hr.firstClusterPos; p >= 0 && p < buf.length;) { const c = MKVE.readCluster(reader, p, null); if (!c) break; for (const it of c.items) { const n = it.end - it.start; if (!best || n > best.n) best = { n, at: c.dataStart + it.start }; } if (c.end <= p) break; p = c.end; }
  assert(best && best.n > 36000, 'no big block: ' + JSON.stringify(best));
  const fd = fs.openSync(f, 'r+'); fs.writeSync(fd, Buffer.alloc(best.n - 4000), 0, best.n - 4000, best.at + 3000); fs.closeSync(fd);
  for (const mode of ['rebuild', 'inplace']) {
    const res = await R.repair(await R.analyze(f, {}), { mode });
    assert(res.damage.some(d => d.bytes >= best.n - 100 && d.bytes < best.n + 100), `${mode}: the block of ${best.n} bytes is not reported: ${JSON.stringify(res.damage)}`);
  }
});
test('G8: a video with very many holes is checked at a limited number of moments, spread over all of it', async () => {
  const f = fx.fresh('healthy'); const whole = await R.verify(f, {}); const times = [];
  for (let t = whole.startS + 1; t < whole.endS; t += 0.7) times.push(t);
  const v = await R.verify(f, { extraTimes: times }); const after = v.checks.filter(c => c.afterHole).map(c => c.at);
  assert(v.checks.length <= 24 && v.checks.length >= Math.min(24, whole.endS / 4 | 0), `${v.checks.length} moments`);
  assert(new Set(v.checks.map(c => c.at)).size === v.checks.length, 'a moment is checked twice');
  assert(v.ok && Math.max(...after) > whole.endS * 0.8 && Math.min(...after) < whole.endS * 0.2, 'not spread: ' + after);
});
test('G8: footage that survived between two holes is kept in a big file', async () => {
  const K = 1024, M = K * K; const missing = [];
  for (let p = 100 * M; p < 110 * M; p += 512 * K) missing.push([p, p + 256 * K]);              // every second piece; each hole lies on a spot the scan looks at
  missing.push([200 * M, 200 * M + 256 * K], [200 * M + 300 * K, 201 * M]);                       // a small piece next to a hole's edge
  const f = fx.freshBig('islands.mkv', missing); const kept = {};
  for (const scanMode of ['quick', 'full']) {
    const rep = await R.analyze(f, { scanMode }); assert(rep.scanMode === scanMode, 'scan mode ' + rep.scanMode);
    const res = await R.repair(rep, { output: path.join(path.dirname(f), scanMode + '.mkv') });
    kept[scanMode] = run('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', res.output]).toString().trim().split(/\r?\n/).length;
  }
  assert(kept.quick === kept.full, `${kept.full - kept.quick} pictures lost: ${kept.quick} kept, ${kept.full} survived`);
});
const recoveries = [['MKV that lost its start (H.264)', () => fx.fresh('hdrlost'), {}], ['MP4 without an index, no sample clip (H.264)', () => fx.fresh('mp4-noindex'), { noSample: true }],
  ['phone MOV, no sample clip (HEVC)', () => fx.freshCameraCut('hevc-aac-phone').cut, { noSample: true }]];
for (const [name, file, opts] of recoveries) test(`G9: Cancel stops the search for picture settings at once: ${name}`, async () => {
  for (const wait of [0, 300, 900]) {                                  // early, in the middle, late
    const f = file(), ac = new AbortController(); let at = 0, armed = false, more = 0; const real = ff.run;
    ff.run = (a, o) => { if (at) more++; else if (!armed && a.includes('-f') && a.some(x => /^(h264|hevc)$/.test(x))) { armed = true; setTimeout(() => { at = Date.now(); ac.abort(); }, wait); } return real(a, o); };
    let err = null, took; try { await R.analyze(f, { ...opts, signal: ac.signal }); } catch (e) { err = e; } finally { took = Date.now() - at; ff.run = real; }
    if (!at) continue;                                                 // finished before Cancel
    assert(err && err.message === 'Cancelled', `after ${wait} ms: ${err ? 'ended with "' + err.message.slice(0, 120) + '"' : 'Cancel was ignored'}`);
    assert(took < 1000, `after ${wait} ms: took ${took} ms and ${more} more ffmpeg starts`);
    assert(!leftovers(path.dirname(f)).length, 'files left: ' + leftovers(path.dirname(f)));
  }
});
test('G9: Cancel in the last moment of a repair still counts, and leaves no file behind', async () => {
  const f = fx.fresh('holes'); const rep = await R.analyze(f, {});
  const ac = new AbortController(); let hit = false;
  const emit = e => { if (e.type === 'log' && /^Recovered timeline/.test(e.msg)) { hit = true; setImmediate(() => ac.abort()); } };   // everything is written, only the final name is missing
  await rejects(R.repair(rep, { emit, signal: ac.signal }), /^Cancelled$/, 'cancelled in the last moment');
  assert(hit && !exists(rep.output) && !leftovers(path.dirname(f)).length, 'files left: ' + fs.readdirSync(path.dirname(f)));
});
test('G9: Cancel while an in-place repair is being planned leaves the file as it was', async () => {
  const f = fx.fresh('holes'), before = md5(f), rep = await R.analyze(f, {});
  const ac = new AbortController(); let hit = false;
  const emit = e => { if (e.type === 'phase' && e.label === 'Repairing in place') { hit = true; setTimeout(() => ac.abort(), 0); } };
  await rejects(R.repair(rep, { mode: 'inplace', emit, signal: ac.signal }), /^Cancelled$/, 'cancelled while planning');
  assert(hit && md5(f) === before && !exists(f + '.vrundo'), 'the file or its folder changed');
  const res = await R.repair(rep, { mode: 'inplace' });                 // and the same check still works for a new attempt
  assert(res.inPlace && exists(f + '.vrundo'), 'a new attempt did not work');
});
test('G9: Cancel is heard during a long search through damaged data', async () => {
  const junk = Buffer.alloc(32 << 20, 0x55), ac = new AbortController(); let at = 0;
  setTimeout(() => { at = Date.now(); ac.abort(); }, 50);
  await rejects(MKV.searchCluster({ size: 200 * 2 ** 30, get: (p, n) => junk.subarray(0, n) }, 0, {}, ff.makePause(ac.signal)), /^Cancelled$/, 'long search');
  assert(at && Date.now() - at < 1000, `took ${Date.now() - at} ms`);
});
test('G9: a search in stretches finds the same cluster, also across the edge of two stretches', async () => {
  const data = fs.readFileSync(path.join(fx.DIR, 'clean.mkv')), real = new E.FileReader(path.join(fx.DIR, 'clean.mkv'));
  const c0 = MKV.findCluster(real, 0, {}); real.close(); const tail = data.subarray(c0);
  for (const shift of [-5, -4, -3, -2, -1, 0, 1]) {
    const start = (64 << 20) + shift;                                   // the cluster begins this many bytes from the edge
    const reader = { size: start + tail.length, get: (p, n) => { n = Math.max(0, Math.min(n, start + tail.length - p)); const b = Buffer.alloc(n, 0x55); if (p + n > start) tail.copy(b, Math.max(0, start - p), Math.max(0, p - start), p + n - start); return b; } };
    const got = await MKV.searchCluster(reader, 0, {}, async () => {}), want = MKV.findCluster(reader, 0, {});
    assert(got === start && want === start, `shift ${shift}: ${got} and ${want}, expected ${start}`);
  }
});
test('G9: a long run of pictures read in parts is the same as read in one go', async () => {
  const mp4 = require(path.join(APP, 'engine', 'mp4')), nr = require(path.join(APP, 'engine', 'mp4noref')), { HeaderReader } = require(path.join(APP, 'engine', 'io'));
  const f = path.join(path.dirname(fx.fresh('holes')), 'picture only.mp4');   // no sound: every picture follows the one before
  await ff.run(['-v', 'error', '-i', path.join(fx.DIR, 'clean.mkv'), '-map', '0:v:0', '-c', 'copy', f]);
  let r = new E.FileReader(f), md; try { md = mp4.topLevel(r).find(b => b.type === 'mdat'); } finally { r.close(); }
  const hr = new HeaderReader(f), vc = nr.genericVc('h264'), end = Math.min(md.end, r.size);
  try {
    const whole = mp4.readVideoRun(hr, md.dataStart, end, vc, 4 << 20, Infinity, 1); assert(whole && whole.aus.length > 60, 'the sample has no long run');
    for (const batch of [1, 7, 64]) {
      const aus = []; let pos = md.dataStart, more = false, parts = 0;
      do { const p = mp4.readVideoRun(hr, pos, end, vc, 4 << 20, Infinity, more ? 0 : 1, batch); parts++; aus.push(...p.aus); pos = p.end; more = p.more; } while (more);
      assert(parts > (batch < 64 ? 5 : 0) && pos === whole.end && JSON.stringify(aus) === JSON.stringify(whole.aus), `parts of ${batch}: ${aus.length} of ${whole.aus.length} pictures`);
    }
  } finally { hr.close(); }
});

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
