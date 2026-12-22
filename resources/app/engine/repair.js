'use strict';
// Orchestrates analysis → repair → verification. Emits events for the UI.

const fs = require('fs');
const os = require('os');
const path = require('path');
const E = require('./ebml');
const mkv = require('./mkv');
const ff = require('./ffmpeg');
const { scanZeroGaps } = require('./scan');
const { PrefetchReader, HeaderReader } = require('./io');
const { identifyTracks, parseProbe, layoutChannels } = require('./tracks');
const mp4 = require('./mp4');
const noref = require('./mp4noref');

function fmtTime(ms) {
  if (ms == null || !isFinite(ms)) return '?';
  const s = Math.max(0, Math.round(ms / 1000)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
}
function fmtBytes(n) { const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return n.toFixed(i ? (n < 10 ? 2 : 1) : 0) + ' ' + u[i]; }

function detectContainer(reader) {
  const h = reader.get(0, 4096);
  const nonZero = h.findIndex(b => b !== 0);
  if (h.length >= 4 && h.readUInt32BE(0) === 0x1A45DFA3) return { type: 'mkv', headerIntact: true };
  if (h.length >= 12 && ['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(h.toString('latin1', 4, 8))) return { type: 'mp4' };
  if (h.toString('latin1', 0, 4) === 'RIFF' && h.toString('latin1', 8, 11) === 'AVI') return { type: 'avi' };
  if (h[0] === 0x47 && h[188] === 0x47 && h[376] === 0x47) return { type: 'ts' };
  if (h[0] === 0 && h[4] === 0x47 && h[196] === 0x47) return { type: 'm2ts' };
  if (h.toString('latin1', 0, 3) === 'FLV') return { type: 'flv' };
  if (h.length >= 4 && h.readUInt32BE(0) === 0x000001BA) return { type: 'mpg' };
  // header destroyed: look for Matroska clusters / MP4 boxes further in
  const big = reader.get(0, 64 * 1024 * 1024);
  // a 4-byte cluster marker turns up by chance in ~1 of 65 damaged MP4s: only trust one that parses as a real cluster
  if (big.indexOf(E.CLUSTER_MAGIC) >= 0 && mkv.findCluster(reader, 0, { limit: big.length }) >= 0) return { type: 'mkv', headerIntact: false, startsZero: nonZero < 0 };
  const mdat = big.indexOf(Buffer.from('mdat'));
  if (mdat >= 4) return { type: 'mp4', headerIntact: false };
  return { type: 'unknown', startsZero: nonZero < 0 };
}

function hintsFromName(file) {
  const n = path.basename(file).toLowerCase();
  if (/2160p|\b4k\b|uhd/.test(n)) return { hintW: 3840, hintH: 2160 };
  if (/1080[pi]/.test(n)) return { hintW: 1920, hintH: 1080 };
  if (/720p/.test(n)) return { hintW: 1280, hintH: 720 };
  if (/576[pi]/.test(n)) return { hintW: 720, hintH: 576 };
  if (/480[pi]/.test(n)) return { hintW: 720, hintH: 480 };
  return {};
}

/** Free name for the repaired copy. `ext` is the final container (.mkv / .mp4 / .mov), chosen BEFORE the free-name check. */
function defaultOutput(file, ext = '.mkv') {
  const dir = path.dirname(file);
  const m = /\.(mkv|mp4|mov|m4v|avi|ts|m2ts|mts|webm|flv|mpg|mpeg)( - Copy)?(\.(mkv|mp4|mov|avi|ts|webm|fdmdownload|part|crdownload))?$/i.exec(path.basename(file));
  let base = m ? path.basename(file).slice(0, m.index) : path.basename(file).replace(/\.[^.]+$/, '');
  base = base.replace(/\s+-\s+Copy$/i, '');
  const srcExt = m ? m[1].toLowerCase() : '';
  const candidates = [`${base}.repaired${ext}`];
  if (srcExt) candidates.push(`${base}.${srcExt}.repaired${ext}`);   // holes.mkv and holes.ts → holes.repaired.mkv, holes.ts.repaired.mkv
  for (const c of candidates) if (!fs.existsSync(path.join(dir, c))) return path.join(dir, c);
  let i = 2, out;
  do out = path.join(dir, `${base}.repaired (${i++})${ext}`); while (fs.existsSync(out));
  return out;
}

/** The temporary name a repair writes to; renamed to `out` only when everything succeeded. Keeps the extension (ffmpeg picks the muxer from it). */
function partialOf(out) { const ext = path.extname(out); return out.slice(0, out.length - ext.length) + '.partial' + ext; }
function samePath(a, b) {
  const n = p => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
  return n(a) === n(b);
}
/** "movie.mkv" → "movie.mkv", "movie (2).mkv", "movie (3).mkv"… */
function numbered(p, i) { const ext = path.extname(p); return i < 2 ? p : `${p.slice(0, p.length - ext.length)} (${i})${ext}`; }
/** Takes the first free name by creating it empty, so nothing that already exists (or arrives now) is ever written over. */
function takeFreeName(p) {
  for (let i = 1; ; i++) {
    const name = numbered(p, i);
    try { fs.closeSync(fs.openSync(name, 'wx')); return name; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
}
/** What the file looked like when it was checked: a repair in place must only ever touch that same file. */
function stampOf(file) { const s = fs.statSync(file); return { size: s.size, mtimeMs: s.mtimeMs, ino: s.ino }; }
const sameStamp = (a, b) => a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;
function checkUnchanged(report) {
  if (!report.stamp) return;                              // a job saved by an older version
  if (!sameStamp(stampOf(report.file), report.stamp)) throw new Error('This file has changed since it was checked, so nothing was written to it. Open it again, then repair it.');
}
/** A paused repair may only go on in the unfinished copy it left behind: any other file there is not ours to write to or delete. */
function checkPausedCopy(part, resume, original) {
  let now = null; try { now = stampOf(part); } catch (_) { /* gone */ }
  if (!now || samePath(part, original) || (resume.partStamp ? !sameStamp(now, resume.partStamp) : now.size < resume.outPos)) {
    throw new Error(`The unfinished copy (${path.basename(part)}) is missing or has changed since the pause, so this repair can’t continue. Nothing was written. Start the repair again.`);
  }
}
function removeQuietly(f) { try { fs.unlinkSync(f); } catch (_) { /* */ } }

/** Bytes of free space a repair needs on the output drive (plus the 256 MB margin driveInfo adds). */
function spaceNeeded(r) {
  if (r.plan === 'mp4-orphan') {
    // intermediate copy + final file, and AAC is turned into 24-bit PCM (temporary WAV + inside the final file)
    let pcm = 0;
    for (const t of r.tracks || []) if (t.kind === 'audio' && /AAC/i.test(t.codec || '')) pcm += (t.sampleRate || 48000) * 3 * (t.channels || 2) * ((r.recoveredMs || 0) / 1000);
    return 2 * r.size + 2 * pcm;
  }
  // Data that was never written can't end up in the repaired copy, so only what is still in the file counts.
  // 5% on top: a quick scan estimates the missing amount. (If it still runs short, the write stops and the partial copy is deleted.)
  const present = Math.max(0, r.size - (r.zeroBytes || 0));
  return Math.min(r.size, Math.ceil(present * 1.05));
}
/** analyze(), plus how much room the repaired copy needs, so the page can say so before Repair is pressed. */
async function analyzeWithNeed(file, opts = {}) {
  const { signal } = opts; let r;
  try { r = await ff.withSignal(signal, () => analyze(file, opts)); } catch (e) { if (signal && signal.aborted) throw ff.cancelled(); throw e; }
  if (signal && signal.aborted) throw ff.cancelled();      // what a cancelled search came up with is not a result
  r.spaceNeeded = spaceNeeded(r);
  return r;
}

const DOWNLOAD_MARKER = /\.(fdmdownload|part|crdownload|!ut|!qb|bc!|aria2|download)$/i;

/**
 * Analyze a damaged file. `emit(event)` receives {type:'phase'|'progress'|'log', ...}.
 */
async function analyze(file, { emit = () => {}, signal, referenceFile, hints, scanMode = 'quick', noSample = false, fps } = {}) {
  const log = msg => emit({ type: 'log', msg });
  const phase = (name, label) => emit({ type: 'phase', name, label });
  const progress = (name, value) => emit({ type: 'progress', name, value });
  if (!ff.findFfmpeg()) log('Warning: ffmpeg was not found — codec recovery and verification are disabled.');

  phase('scan', 'Scanning for empty (zero-filled) regions');
  const tScan = Date.now();
  const stamp = stampOf(file);                            // before the first read: a change during the check counts too
  const scan = await scanZeroGaps(file, { onProgress: (v, info) => emit({ type: 'progress', name: 'scan', value: v, info }), signal, mode: scanMode });
  log(`${scan.mode === 'quick' ? 'Quick' : 'Full'} scan read ${fmtBytes(scan.bytesRead)} of ${fmtBytes(scan.size)} in ${((Date.now() - tScan) / 1000).toFixed(1)} s.`);
  const report = { file, stamp, name: path.basename(file), size: scan.size, sizeText: fmtBytes(scan.size), gaps: scan.gaps, zeroBytes: scan.zeroBytes,
    map: scan.map, issues: [], tracks: [], dropped: [], plan: null, canRepair: false, output: defaultOutput(file), scanMode: scan.mode };
  report.drives = driveInfo(file, report.output, scan.size);
  if (scan.gaps.length) {
    log(`${scan.gaps.length} zero-filled region(s), ${fmtBytes(scan.zeroBytes)} total (${(100 * scan.zeroBytes / scan.size).toFixed(2)}% of the file).`);
    for (const g of scan.gaps.slice(0, 8)) log(`  empty: ${fmtBytes(g.start)} → ${fmtBytes(g.end)} (${fmtBytes(g.end - g.start)})`);
    report.issues.push({ level: 'warn', text: `${scan.gaps.length} empty region(s) — ${fmtBytes(scan.zeroBytes)} of data was never written (typical of an unfinished download or copy).` });
  } else log('No zero-filled regions found.');
  const dirFiles = (() => { try { return fs.readdirSync(path.dirname(file)); } catch (_) { return []; } })();
  report.downloadMarker = dirFiles.some(f => DOWNLOAD_MARKER.test(f)) || DOWNLOAD_MARKER.test(file);
  if (report.downloadMarker) {
    report.issues.push({ level: 'info', text: 'An unfinished-download marker sits next to this file. Resuming the download in your download manager would restore the missing pieces exactly.' });
  }
  report.undoAvailable = fs.existsSync(file + '.vrundo');
  if (report.undoAvailable) report.issues.push({ level: 'info', text: 'This file was already repaired in place by VideoRescue. You can undo that repair to get the original bytes back.' });

  const reader = new E.FileReader(file);
  try {
    phase('structure', 'Reading container structure');
    const cont = detectContainer(reader);
    report.container = cont.type;
    log(`Container: ${cont.type.toUpperCase()}${cont.headerIntact === false ? ' (header destroyed)' : ''}.`);

    if (cont.type === 'mp4') {
      const top = mp4.topLevel(reader);
      const hasMoov = top.some(b => b.type === 'moov'), mdat = top.find(b => b.type === 'mdat');
      if (!hasMoov && mdat) {
        report.inPlace = { possible: false, reason: 'in-place repair is for MKV files' };
        report.issues.push({ level: 'error', text: 'The recording\'s index (moov) was never written — typical when a camera, drone or phone loses power or the card is pulled mid-recording. The video and audio data are still in the file.' });
        // 1) rebuild without a reference: works when part of the index survived (typical for unfinished downloads)
        {
          const refCfg = referenceFile ? referenceConfigs(referenceFile) : {};
          phase('tracks', referenceFile ? 'Rebuilding the index (picture settings from the reference)' : 'Rebuilding the index from what survived');
          let a = null, why = null;
          try {
            const hint = hintsFromName(file).hintH;   // file name only — a folder called "1080" must not change the guess
            a = await noref.analyze(file, { gaps: scan.gaps, hintH: hint, log, signal, reference: refCfg.hevc || refCfg.h264, requireTables: !(noSample && !referenceFile), fps,
              onProgress: (v, info) => emit({ type: 'progress', name: 'tracks', value: v, info: info && info.frames ? `${info.frames} frames found` : undefined }) });
          } catch (e) { if (signal && signal.aborted) throw e; why = e; log(`Rebuild without a reference stopped: ${e.message}`); }
          if (a) {
            report.plan = 'mp4-noref'; report.timescale = 1e6;
            // PCM sound (camera recordings) goes in MOV, like the camera's own files
            report.output = defaultOutput(file, a.audio && a.audio.codec === 'pcm' ? '.mov' : '.mp4');
            report.drives = driveInfo(file, report.output, scan.size);
            const r = a.rec;
            report.tracks = [{ number: 1, kind: 'video', codec: a.codec === 'h264' ? 'H.264' : 'HEVC', width: r.width, height: r.height, fps: +a.fps.fps.toFixed(3),
              confidence: r.confidence || 'good', notes: [`${a.frames.toLocaleString()} frames · ${a.keys} keyframes`], params: r.params,
              recovery: { method: r.method, confidence: r.confidence, checks: r.checks || [] } }];
            if (a.audio) report.tracks.push({ number: 2, kind: 'audio', codec: a.audio.codec === 'pcm' ? `PCM ${a.audio.bits}-bit` : a.audio.codec.toUpperCase().replace('EAC3', 'E-AC-3').replace('AC3', 'AC-3'),
              sampleRate: a.audio.sampleRate, channels: a.audio.channels, confidence: a.audio.layoutGuessed ? 'low' : 'high', notes: ['copied untouched'] });
            report.lostStartMs = 0; report.recoveredMs = a.durationMs; report.endMs = a.durationMs;
            report.nr = { frames: a.frames, dropped: a.timing.dropped, stretches: a.timing.segments, audioSeconds: a.audioSeconds, fps: a.fps,
              pictureOnly: !a.audio, fpsGuessed: !!a.fps.assumed && !a.fps.chosen, fromStructure: !a.aTrack, fpsFromSound: !!a.fps.fromSound,
              sound: a.audio && !a.aTrack ? { codec: a.audio.codec, bits: a.audio.bits, channels: a.audio.channels, sampleRate: a.audio.sampleRate, guessed: !!a.audio.layoutGuessed } : null };
            if (!a.aTrack) {
              report.noSample = true;
              report.issues.push({ level: 'info', text: a.audio
                ? `Rebuilt without a sample clip: picture and sound (PCM ${a.audio.bits}-bit, ${a.audio.channels} channel(s), ${a.audio.sampleRate} Hz). The speed was measured against the sound: ${a.fps.fps.toFixed(3)} frames per second.`
                : 'Rebuilt without a sample clip: the picture only. The sound could not be separated from the picture without the index.' });
              if (a.fps.assumed) report.issues.push({ level: 'info', text: `Playback speed guessed: ${a.fps.fps.toFixed(3)} frames per second.` });
            }
            log(`Ready: ${a.frames.toLocaleString()} frames (${fmtTime(a.durationMs)})${a.audio ? `, ${a.audio.codec.toUpperCase()} audio` : ''}.`);
            phase('probe', 'Test-decoding the rebuilt video');
            const tmp = path.join(os.tmpdir(), `videorescue-nr-${process.pid}-${Date.now()}.mkv`);
            try {
              await noref.write(a, tmp, { maxSeconds: 6, signal });
              const pr = await ff.run(['-v', 'error', '-i', tmp, '-map', '0:v?', '-map', '0:a?', '-f', 'null', '-',
                '-map', '0:v:0', '-ss', '3', '-frames:v', '1', '-vf', 'scale=640:-2', '-strict', '-1', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'], { wantStdout: true, timeoutMs: 180000, signal });
              report.sampleErrors = pr.stderr.split(/\r?\n/).filter(Boolean).length;
              if (pr.stdout && pr.stdout.length) report.preview = 'data:image/jpeg;base64,' + pr.stdout.toString('base64');
              log(`Sample test-decode: ${report.sampleErrors} error line(s).`);
            } catch (e) { if (signal && signal.aborted) throw e; log('Sample test-decode failed: ' + e.message); } finally { removeQuietly(tmp); }
            report._state = { noref: a };
            report.canRepair = a.frames > 0;
            return report;
          }
          if (why && why.stage === 'video' && !referenceFile) {
            report.plan = 'needs-reference'; report.canRepair = false; report.needsReference = true; report.referenceReason = 'encoder';
            if (noSample) report.triedWithoutSample = true;
            report.issues.push({ level: 'info', text: 'Everything else was rebuilt (frame map, timing, sound), but the video encoder\'s settings were in the missing part. Choose any video encoded the same way, for example another release from the same uploader.' });
            return report;
          }
        }
        if (!referenceFile) {
          report.plan = 'needs-reference'; report.canRepair = false; report.needsReference = true;
          // nothing of the index survived: a picture-only rebuild can still be tried (or failed already)
          if (noSample) report.triedWithoutSample = true; else report.canTryWithoutSample = true;
          report.issues.push({ level: 'info', text: 'Choose a reference clip: any short, healthy recording made with the same camera and the same settings (resolution, frame rate, codec, audio).' });
          return report;
        }
        phase('tracks', 'Reading the reference clip and rebuilding the index');
        const a = await mp4.analyzeOrphan(file, referenceFile, { log, signal, onProgress: (v, info) => emit({ type: 'progress', name: 'tracks', value: v, info: info && `${info.frames} frames found` }) });
        report.plan = 'mp4-orphan'; report.timescale = 1e6;
        report.output = defaultOutput(file, '.mov');
        report.drives = driveInfo(file, report.output, scan.size);
        const v = a.model.video;
        report.tracks = [{ number: 1, kind: 'video', codec: v.codec === 'h264' ? 'H.264' : 'HEVC', width: v.entry.width, height: v.entry.height, fps: +a.fps.toFixed(3),
          confidence: 'high', notes: [`${a.frames.toLocaleString()} frames · ${a.keys} keyframes recovered`], recovery: { method: 'reference', checks: [`codec setup copied from ${path.basename(referenceFile)}`, `${a.frames} frames rebuilt in display order from the bitstream`] } }];
        a.audioInfo.forEach((t, i) => report.tracks.push({ number: 2 + i, kind: 'audio', codec: t.codec === 'pcm' ? `PCM ${t.bits}-bit` : t.codec.toUpperCase(), sampleRate: t.sampleRate, channels: t.channels,
          confidence: t.chunks ? 'high' : 'low', notes: t.codec === 'aac' ? ['saved as 24-bit PCM (AAC frame sizes were in the lost index)'] : [] }));
        report.dropped = a.dropped;
        report.lostStartMs = 0; report.recoveredMs = a.durationMs;
        log(`Recovered ${a.frames} video frames (${fmtTime(a.durationMs)}) and ${a.audioInfo.map(t => `${t.chunks} ${t.codec} chunks`).join(', ') || 'no audio'}.`);
        if (a.walk.skipped.length) log(`${a.walk.skipped.length} region(s) could not be assigned to a track (usually the cut-off end of the recording).`);
        // test-decode the first seconds
        phase('probe', 'Test-decoding the rebuilt recording');
        const tmp = path.join(os.tmpdir(), `videorescue-orphan-${process.pid}-${Date.now()}.mkv`);
        try {
          await mp4.writeRecovered(file, tmp, a.model, a.walk, { maxSeconds: 6, signal });
          const pr = await ff.run(['-v', 'error', '-i', tmp, '-map', '0:v?', '-map', '0:a?', '-f', 'null', '-',
            '-map', '0:v:0', '-ss', '1', '-frames:v', '1', '-vf', 'scale=640:-2', '-strict', '-1', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'], { wantStdout: true, timeoutMs: 120000, signal });
          report.sampleErrors = pr.stderr.split(/\r?\n/).filter(Boolean).length;
          if (pr.stdout && pr.stdout.length) report.preview = 'data:image/jpeg;base64,' + pr.stdout.toString('base64');
          log(`Sample test-decode: ${report.sampleErrors} error line(s).`);
        } catch (e) { if (signal && signal.aborted) throw e; log('Sample test-decode failed: ' + e.message); } finally { removeQuietly(tmp); }
        report._state = { orphan: a, referenceFile };
        report.canRepair = a.frames > 0;
        return report;
      }
    }
    if (cont.type !== 'mkv') {
      report.plan = 'remux';
      report.canRepair = !!ff.findFfmpeg();
      if (cont.type === 'mp4' && cont.headerIntact === false) {
        report.issues.push({ level: 'error', text: 'MP4/MOV index (moov) is missing at the start; salvage will be attempted, but files whose moov was never written need a reference clip from the same camera.' });
      }
      report.issues.push({ level: 'info', text: 'This container will be salvaged with an error-tolerant ffmpeg remux into MKV.' });
      if (ff.findFfmpeg()) {
        let pr; try { pr = await ff.run(['-v', 'info', '-err_detect', 'ignore_err', '-i', file], { timeoutMs: 60000, signal }); } catch (e) { if (signal && signal.aborted) throw e; pr = { stderr: '' }; log('Probe failed: ' + e.message); }
        const streams = parseProbe(pr.stderr);
        report.tracks = streams.map(s => ({ number: s.index + 1, kind: s.kind, codec: s.desc.split(/[ ,(]/)[0], width: s.width, height: s.height, sampleRate: s.sampleRate, channels: layoutChannels(s.layout), confidence: 'n/a', notes: [] }));
        if (/moov atom not found|Invalid data found/.test(pr.stderr)) { report.canRepair = false; report.issues.push({ level: 'error', text: 'ffmpeg cannot open this file at all (no readable index).' }); }
      }
      return report;
    }

    report.plan = 'mkv-rebuild';
    const hdr = mkv.readHeader(reader);
    for (const i of hdr.issues) log('Header: ' + i);
    report.timescale = hdr.timescale;
    let trackDefs = null, tracksRaw = null, knownTracks = null, refConfigs = {};
    if (hdr.tracks) {
      log(`Original track definitions are intact (${hdr.tracks.length} tracks).`);
      trackDefs = hdr.tracks; tracksRaw = hdr.tracksRaw;
      report.headerStatus = 'intact';
    } else {
      report.headerStatus = 'lost';
      report.issues.push({ level: 'error', text: 'The Matroska header (EBML, segment info and track/codec definitions) is missing — players cannot open the file.' });
      if (referenceFile) {
        refConfigs = referenceConfigs(referenceFile);
        log(`Reference file ${path.basename(referenceFile)}: ${Object.keys(refConfigs).map(k => k.toUpperCase()).join(', ') || 'no usable codec setup'}.`);
      }
    }

    phase('clusters', 'Locating media clusters');
    const segStart = hdr.segmentDataStart > 0 ? hdr.segmentDataStart : 0;
    const pause = ff.makePause(signal);
    const first = await mkv.searchCluster(reader, segStart, { gaps: scan.gaps }, pause);
    if (first < 0) { report.issues.push({ level: 'error', text: 'No intact Matroska clusters were found.' }); return report; }
    report.firstClusterPos = first;
    const fc = mkv.readCluster(reader, first, null);
    const lostMs = fc.tc * report.timescale / 1e6;
    log(`First intact cluster at ${fmtBytes(first)} (timestamp ${fmtTime(lostMs)}).`);
    if (lostMs > 500) report.issues.push({ level: 'warn', text: `The first ${fmtTime(lostMs)} of the video lived in the missing region and cannot be recovered.` });
    report.lostStartMs = lostMs;
    // last intact cluster → how far the recovered timeline will reach
    for (let back = 8 << 20; back <= 256 << 20 && report.endMs == null; back *= 2) {
      const from = Math.max(first, reader.size - back);
      let at = from, last = -1;
      while ((at = await mkv.searchCluster(reader, at, { gaps: scan.gaps, chain: false }, pause)) >= 0) { last = at; at += 4; await pause(); }
      if (last >= 0) { const lc = mkv.readCluster(reader, last, null); if (lc) report.endMs = (lc.tc + Math.max(0, ...lc.items.map(i => i.rel))) * report.timescale / 1e6; }
      if (from === first) break;
    }

    phase('tracks', trackDefs ? 'Checking tracks' : 'Identifying codecs from raw packets');
    const hr = new HeaderReader(file);
    let sampled;
    try { sampled = await mkv.sampleTracks(reader, first, { signal, gaps: scan.gaps, hr }); } finally { hr.close(); }
    knownTracks = new Set(sampled.keys());
    if (!trackDefs) {
      const res = await identifyTracks(sampled, { tsNs: report.timescale, ...hintsFromName(file), ...(hints || {}), log, progress: v => progress('tracks', v), refConfigs });
      trackDefs = res.tracks; report.dropped = res.dropped;
      for (const d of res.dropped) report.issues.push({ level: 'warn', text: `Track ${d.number} will be left out: ${d.reason}.` });
    } else for (const t of trackDefs) knownTracks.add(t.number);
    report.tracks = trackDefs.map(t => ({ number: t.number, kind: t.kind || ({ 1: 'video', 2: 'audio', 17: 'subtitle' }[t.type] || 'other'), type: t.type,
      codec: t.codec || t.codecId, codecId: t.codecId, width: t.width, height: t.height, sampleRate: t.sampleRate, channels: t.channels,
      lang: t.lang, name: t.name, confidence: t.confidence || 'original', notes: t.notes || [],
      recovery: t.recovery ? { method: t.recovery.method, confidence: t.recovery.confidence, checks: t.recovery.checks, params: t.recovery.params && pickParams(t.recovery.params, t.recovery) } : null,
      packets: sampled.get(t.number) ? sampled.get(t.number).packets.length : 0 }));
    report._state = { trackDefs, tracksRaw, knownTracks: [...knownTracks], extras: hdr.extras.map(x => ({ id: x.id, raw: x.raw.toString('base64') })) };

    // Probe a short rebuilt sample with ffmpeg to confirm & fill details
    if (ff.findFfmpeg()) {
      phase('probe', 'Test-decoding a rebuilt sample');
      const tmp = path.join(os.tmpdir(), `videorescue-probe-${process.pid}-${Date.now()}.mkv`);
      try {
        const videoTrack = (trackDefs.find(t => t.type === 1) || {}).number;
        await mkv.writeSalvaged(reader, tmp, { tracks: trackDefs, tracksRaw, timescale: report.timescale, gaps: scan.gaps, firstClusterPos: first,
          knownTracks, keepTracks: new Set(trackDefs.map(t => t.number)), trimToKeyframe: true, videoTrack, maxClusters: 12, signal });
        // one ffmpeg launch: decode-test the sample and grab a preview frame at the same time
        const pr = await ff.run(['-v', 'verbose', '-i', tmp, '-map', '0:v?', '-map', '0:a?', '-t', '3', '-f', 'null', '-',
          '-map', '0:v:0?', '-ss', '2', '-frames:v', '1', '-vf', 'scale=640:-2', '-strict', '-1', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'], { timeoutMs: 120000, wantStdout: true, signal });
        const streams = parseProbe(pr.stderr);
        const errs = pr.stderr.split(/\r?\n/).filter(l => /error|concealing|Invalid/i.test(l) && !/Stream #|Error while filtering|Conversion failed|decode errors|packets read/.test(l));
        streams.forEach((s, i) => {
          const t = trackDefs[i], rt = report.tracks[i]; if (!t) return;
          rt.probe = s.desc;
          if (s.width && !t.width) { t.width = s.width; t.height = s.height; }
          if (s.sampleRate) { t.sampleRate = s.sampleRate; const ch = layoutChannels(s.layout); if (ch) t.channels = ch; }
          Object.assign(rt, { width: t.width, height: t.height, sampleRate: t.sampleRate, channels: t.channels, layout: s.layout, fps: s.fps });
        });
        log(`Sample test-decode: ${streams.length} stream(s) recognised, ${errs.length} error line(s).`);
        if (errs.length) errs.slice(0, 3).forEach(l => log('  ' + l.trim()));
        report.sampleErrors = errs.length;
        if (pr.stdout && pr.stdout.length) report.preview = 'data:image/jpeg;base64,' + pr.stdout.toString('base64');
      } catch (e) { if (signal && signal.aborted) throw e; log('Probe failed: ' + e.message); }
      finally { removeQuietly(tmp); }
      report._state.trackDefs = trackDefs;
    }
    report.canRepair = trackDefs.length > 0;
    // Can this be fixed in place? (new header must fit in the dead area before the first cluster)
    const hdrLen = mkv.buildHeader({ tracks: trackDefs, tracksRaw, timescale: report.timescale, title: titleFor(file) }).buf.length;
    const room = first - hdrLen;
    report.inPlace = report.undoAvailable ? { possible: false, reason: 'this file was already repaired in place — undo that repair first, or make a new repaired copy' }
      : report.downloadMarker ? { possible: false, reason: 'the download manager may still be writing this file — make a new repaired copy instead' }
      : room >= 0 && room !== 1 ? { possible: true, room }
      : { possible: false, reason: `the new header (${hdrLen} bytes) does not fit before the first intact cluster (${first} bytes)` };
    log(report.inPlace.possible ? `In-place repair possible (${fmtBytes(room)} of spare room for the new header).` : `In-place repair not possible: ${report.inPlace.reason}.`);
    return report;
  } finally { reader.close(); }
}

/** Codec setups (avcC / hvcC / AAC config) from a healthy MKV or MP4/MOV reference. */
function referenceConfigs(file) {
  const out = {};
  try {
    const r = new E.FileReader(file, 8 << 20);
    try {
      const h = mkv.readHeader(r);
      if (h.tracks) for (const t of h.tracks) {
        if (t.codecId === 'V_MPEG4/ISO/AVC' && t.codecPrivate && !out.h264) out.h264 = t.codecPrivate;
        if (t.codecId === 'V_MPEGH/ISO/HEVC' && t.codecPrivate && !out.hevc) out.hevc = t.codecPrivate;
        if (t.codecId === 'A_AAC' && t.codecPrivate && !out.aac) out.aac = t.codecPrivate;
      }
    } finally { r.close(); }
  } catch (_) { /* not mkv */ }
  if (!Object.keys(out).length) {
    try {
      const ref = mp4.readReference(file);
      for (const t of ref.tracks) {
        const e = t.entry; if (!e) continue;
        if (e.codec === 'h264' && e.config && !out.h264) out.h264 = e.config;
        if (e.codec === 'hevc' && e.config && !out.hevc) out.hevc = e.config;
        if (e.codec === 'aac' && e.asc && !out.aac) out.aac = e.asc;
      }
    } catch (_) { /* not mp4 either */ }
  }
  return out;
}

const titleFor = file => path.basename(file).replace(/\.[^.]+$/, '').replace(/\.mkv( - Copy)?$/i, '');

// ------------------------------------------------------------------ drives
function rootOf(p) { const r = path.parse(path.resolve(p)).root; return process.platform === 'win32' ? r.toUpperCase() : r; }
function freeBytes(dir) { try { const st = fs.statfsSync(dir); return st.bavail * st.bsize; } catch (_) { return null; } }
/** Where can the repaired copy go, and is the output on the same drive as the source? */
function driveInfo(file, output, size) {
  const src = rootOf(file), out = rootOf(output);
  const drives = [];
  if (process.platform === 'win32') {
    for (let c = 67; c <= 90; c++) { // C..Z
      const root = String.fromCharCode(c) + ':\\';
      const free = freeBytes(root);
      if (free != null) drives.push({ root, free, freeText: fmtBytes(free), fits: free > size + (256 << 20) });
    }
  } else drives.push({ root: '/', free: freeBytes(path.dirname(output)), freeText: fmtBytes(freeBytes(path.dirname(output)) || 0), fits: (freeBytes(path.dirname(output)) || 0) > size });
  const outFree = freeBytes(path.dirname(output));
  const alternatives = drives.filter(d => d.root !== src && d.fits).sort((a, b) => b.free - a.free);
  return { source: src, output: out, sameDrive: src === out, outputFree: outFree, outputFits: outFree == null || outFree > size + (256 << 20), alternatives, drives };
}

function pickParams(p, r) {
  if (p.codec === 'HEVC') return p;
  return { width: r.width, height: r.height, fps: (p.fps[0] / p.fps[1]).toFixed(3), profile: p.profile === 100 ? 'High' : p.profile === 110 ? 'High 10' : String(p.profile),
    level: (p.level / 10).toFixed(1), entropy: p.cabac ? 'CABAC' : 'CAVLC', transform8x8: !!p.t8, initQp: p.qp, chromaQpOffset: p.cqp, refFrames: p.refs,
    weightedP: !!p.wp, weightedB: ['default', 'explicit', 'implicit'][p.wb], bFramesReorder: p.reorder, frameNumBits: p.fnb, pocLsbBits: p.pocType === 0 ? p.pocb : null, deblockingControl: !!p.dbf };
}

/**
 * Rebuild the file. Every mode except in-place writes to `<name>.partial.<ext>` and renames it to the
 * final name only when everything succeeded; on failure or Cancel the partial file is deleted.
 * `overwrite`: the user agreed to replace the file at `output`. Otherwise a file that is there by the time the
 * repair ends is kept, and the copy gets the next free name (the result's `output` says which).
 */
async function repair(report, { output, overwrite = false, mode = 'rebuild', trimToKeyframe = true, keepBroken = false, emit = () => {}, signal, timeBudgetMs, resume, fps } = {}) {
  const log = msg => emit({ type: 'log', msg });
  const out = output || report.output;
  const t0 = Date.now();
  const checkCancel = () => { if (signal && signal.aborted) throw ff.cancelled(); };
  checkCancel();
  if (mode === 'inplace') return repairInPlace(report, { trimToKeyframe, keepBroken, emit, signal, t0 });

  // never write onto the damaged original (it would be emptied before it is read)
  if (samePath(out, report.file)) {
    throw new Error('The repaired copy can’t be saved over the original damaged file. Choose a different name or folder.');
  }
  // a save folder on an unplugged drive must not end in "can't find this file", which sounds like the original is gone
  let outDirOk = false; try { outDirOk = fs.statSync(path.dirname(out)).isDirectory(); } catch (_) { /* missing */ }
  if (!outDirOk) throw new Error(`The folder for the repaired copy (${path.dirname(out)}) isn’t available — its drive may be unplugged. Choose another place to save it.`);
  const need = spaceNeeded(report);
  const di = driveInfo(report.file, out, need);
  if (!di.outputFits) {
    throw new Error(`Not enough free space on ${di.output} for the repaired copy (${fmtBytes(di.outputFree || 0)} free, ~${fmtBytes(need + (256 << 20))} needed).` +
      (di.alternatives.length ? ` Try ${di.alternatives[0].root} (${di.alternatives[0].freeText} free).` : ''));
  }
  const part = resume ? resume.part || partialOf(out) : takeFreeName(partialOf(out));
  if (resume) checkPausedCopy(part, resume, report.file);
  let res;
  try {
    res = await ff.withSignal(signal, () => writeRepair(report, part, { out, trimToKeyframe, keepBroken, emit, signal, timeBudgetMs, resume, t0, log, di, fps }));
    await ff.makePause(signal)(true);                      // Cancel: last point where the copy has no final name yet
  } catch (e) {
    removeQuietly(part);
    if (signal && signal.aborted) throw ff.cancelled();
    throw e;
  }
  if (res.paused) { res.state.part = part; res.state.partStamp = stampOf(part); return { ...res, output: out }; }   // CLI pause: the partial file is kept for --state resume
  const final = overwrite ? out : takeFreeName(out);
  try { fs.renameSync(part, final); } catch (e) { if (!overwrite) removeQuietly(final); throw e; }   // the empty file that held the name
  if (final !== out) log(`${path.basename(out)} already exists, so the copy was saved as ${path.basename(final)}.`);
  return { ...res, output: final };
}

async function writeRepair(report, part, { out, trimToKeyframe, keepBroken, emit, signal, timeBudgetMs, resume, t0, log, di, fps }) {
  if (report.plan === 'mp4-orphan') {
    emit({ type: 'phase', name: 'repair', label: 'Rebuilding the recording' });
    const a = report._state.orphan;
    const tmp = fs.mkdtempSync(part + '.vrtmp-');           // a new folder of our own, so no temporary file can hit an existing one
    const inter = path.join(tmp, 'video.mkv');
    try {
      const w = await mp4.writeRecovered(report.file, inter, a.model, a.walk, { signal,
        onProgress: (v, info) => emit({ type: 'progress', name: 'repair', value: v * 0.7, info: info && `${info.frames} blocks written` }) });
      if (signal && signal.aborted) throw ff.cancelled();
      emit({ type: 'progress', name: 'repair', value: 0.75, info: 'finalising container' });
      const f = await mp4.finalizeOrphan(ff, inter, part, w.tracks, a.model, { signal });
      emit({ type: 'progress', name: 'repair', value: 1, info: 'done' });
      const secs = (Date.now() - t0) / 1000;
      log(`Rebuilt ${a.frames} frames${f.decodedAac ? `, AAC audio decoded to 24-bit PCM` : ''} in ${secs.toFixed(1)} s → ${path.basename(out)}.`);
      return { durationMs: w.durationMs, startMs: 0, cues: 0, damage: [], bytes: fs.statSync(part).size, seconds: secs, orphan: true };
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch (_) { /* */ } }
  }
  if (report.plan === 'mp4-noref') {
    emit({ type: 'phase', name: 'repair', label: 'Rebuilding the video' });
    const a = report._state.noref;
    if (fps && report.nr && report.nr.pictureOnly && fps !== a.fps.fps) { noref.setFrameRate(a, fps); log(`Frame rate set to ${fps} frames per second.`); }
    const w = await noref.write(a, part, { signal, log,
      onProgress: (v, info) => emit({ type: 'progress', name: 'repair', value: v, info: info && `${info.frames.toLocaleString()} frames and sound blocks written` }) });
    emit({ type: 'progress', name: 'repair', value: 1, info: 'done' });
    const secs = (Date.now() - t0) / 1000;
    log(`Rebuilt ${a.frames.toLocaleString()} frames in ${secs.toFixed(1)} s → ${path.basename(out)}.`);
    return { durationMs: w.durationMs, startMs: 0, cues: 0, damage: [], bytes: w.bytes, seconds: secs, orphan: true };
  }
  if (report.plan === 'remux') {
    emit({ type: 'phase', name: 'repair', label: 'Salvaging with ffmpeg remux' });
    const r = await ff.run(['-y', '-v', 'error', '-err_detect', 'ignore_err', '-fflags', '+genpts+discardcorrupt+igndts', '-i', report.file,
      '-map', '0', '-c', 'copy', '-ignore_unknown', '-max_muxing_queue_size', '4096', '-f', 'matroska', part], { timeoutMs: 6 * 3600 * 1000, signal });
    if (!fs.existsSync(part) || fs.statSync(part).size < 1024) throw new Error('ffmpeg could not salvage this file:\n' + r.stderr.slice(-800));
    if (r.code !== 0) {
      // Damage in the input is expected here; a failure to WRITE the copy (drive full, drive gone) is not.
      if (ff.writeFailed(r.stderr)) throw ff.writeError(r.stderr, 'The salvaged copy could not be written');
      // A copy ffmpeg did not finish has no length in its header: it must never get the finished name.
      const pr = await ff.run(['-v', 'info', '-i', part], { timeoutMs: 60000, signal, softTimeout: true });
      if (!/Duration: \d/.test(pr.stderr)) throw new Error('ffmpeg stopped before the salvaged copy was finished:\n' + r.stderr.slice(-600));
      log(`ffmpeg reported problems (exit code ${r.code}) but the salvaged copy is complete.`);
    }
    log('Remux finished.');
    return { bytes: fs.statSync(part).size, seconds: (Date.now() - t0) / 1000 };
  }
  // ---- MKV: rebuild into a new file
  const common = mkvCommon(report, { trimToKeyframe, keepBroken, signal });
  emit({ type: 'phase', name: 'repair', label: 'Writing repaired file' });
  if (di.sameDrive && di.alternatives.length) log(`Tip: saving to another drive (e.g. ${di.alternatives[0].root}) lets one disk read while the other writes.`);
  const reader = new PrefetchReader(report.file);
  try {
    const res = await mkv.writeSalvaged(reader, part, {
      ...common, timeBudgetMs, resume,
      onProgress: (v, info) => {
        const secs = (Date.now() - t0) / 1000, mbps = reader.bytesRead / 1048576 / Math.max(0.001, secs);
        emit({ type: 'progress', name: 'repair', value: v, info: info && `${info.clusters} clusters · ${fmtTime(info.timeMs)} · ${mbps.toFixed(0)} MB/s` });
      },
    });
    if (res.paused) return res;
    const secs = (Date.now() - t0) / 1000;
    log(`Wrote ${res.clusters} clusters (${res.blocks} blocks), ${res.cues} seek points, ${fmtBytes(res.bytes)} in ${secs.toFixed(1)} s (${(report.size / 1048576 / Math.max(0.001, secs)).toFixed(0)} MB/s).`);
    log(`Recovered timeline: ${fmtTime(res.startMs)} → ${fmtTime(res.durationMs)}.`);
    if (res.holesFound) log(`Found ${res.holesFound} extra damaged block(s) during the copy and skipped them.`);
    for (const d of res.damage) if (d.bytes) log(`Skipped damaged region at ${fmtBytes(d.at)} (${fmtBytes(d.bytes)}) ` + (d.tcTo == null ? `at the end (after ${fmtTime(d.tcFrom * report.timescale / 1e6)}).` : `between ${fmtTime(d.tcFrom * report.timescale / 1e6)} and ${fmtTime(d.tcTo * report.timescale / 1e6)}.`));
    res.damage = res.damage.map(d => ({ ...d, resumeMs: d.tcTo == null ? null : d.tcTo * report.timescale / 1e6 }));
    return { ...res, seconds: secs };
  } finally { await reader.close(); }
}

function mkvCommon(report, { trimToKeyframe, keepBroken, signal }) {
  const st = report._state;
  const trackDefs = st.trackDefs;
  return {
    tracks: trackDefs, tracksRaw: st.tracksRaw && Buffer.isBuffer(st.tracksRaw) ? st.tracksRaw : null,
    timescale: report.timescale, gaps: report.gaps, firstClusterPos: report.firstClusterPos,
    knownTracks: new Set(st.knownTracks), keepTracks: new Set(trackDefs.map(t => t.number)),
    pcmTracks: new Set(trackDefs.filter(t => /^A_PCM/.test(t.codecId || '')).map(t => t.number)),
    extras: (st.extras || []).map(x => ({ id: x.id, raw: Buffer.from(x.raw, 'base64') })),
    title: titleFor(report.file), trimToKeyframe, keepBroken, videoTrack: (trackDefs.find(t => t.type === 1) || {}).number, signal,
  };
}

async function repairInPlace(report, { trimToKeyframe, keepBroken, emit, signal, t0 }) {
  const log = msg => emit({ type: 'log', msg });
  if (!report.inPlace || !report.inPlace.possible) throw new Error('In-place repair is not possible for this file: ' + ((report.inPlace && report.inPlace.reason) || 'unknown reason'));
  const journal = report.file + '.vrundo';
  // a second in-place repair would overwrite the journal and make the original unrecoverable
  if (fs.existsSync(journal)) throw new Error('This file was already repaired in place and its undo journal (.vrundo) is still there. Undo that repair first, or make a new repaired copy.');
  checkUnchanged(report);
  const common = mkvCommon(report, { trimToKeyframe, keepBroken, signal });
  emit({ type: 'phase', name: 'repair', label: 'Repairing in place' });
  const plan = await mkv.planInPlace(report.file, { ...common, onProgress: (v, info) => emit({ type: 'progress', name: 'repair', value: v * 0.98, info: info && `walking headers · ${fmtTime(info.timeMs)}` }) });
  if (!plan.ok) throw new Error('In-place repair not possible: ' + plan.reason);
  await ff.makePause(signal)(true);                    // Cancel: last point where nothing has been written yet
  checkUnchanged(report);                              // planning reads the whole file, which can take minutes
  report.patched = true;                               // from here on Undo is what makes this check true again
  const res = await mkv.applyInPlace(report.file, plan, { ...common, journal });
  if (!res.ok) throw new Error('In-place repair not possible: ' + res.reason);
  emit({ type: 'progress', name: 'repair', value: 1, info: `${res.writes} patches` });
  const secs = (Date.now() - t0) / 1000;
  log(`Patched ${res.writes} spots (${fmtBytes(res.bytesWritten)} written) after reading ${fmtBytes(plan.bytesRead)} of headers — ${secs.toFixed(1)} s.`);
  log(`${plan.dropped} damaged/orphan blocks neutralised, ${res.cues} seek points. Undo journal: ${path.basename(journal)}.`);
  const damage = plan.damage.map(d => ({ ...d, resumeMs: d.tcTo == null ? null : d.tcTo * report.timescale / 1e6 }));
  return { output: report.file, inPlace: true, journal, durationMs: res.durationMs, startMs: res.startMs, cues: res.cues, damage, bytes: res.newSize, seconds: secs };
}

/**
 * Reverse an in-place repair using its undo journal. Refuses if the file was changed after the repair.
 * `report`: the check that repair was made from. It is true again afterwards, so the file can be repaired once more.
 */
function undo(file, report) {
  const journal = file + '.vrundo';
  if (!fs.existsSync(journal)) throw new Error('No undo journal found for this file');
  mkv.undoInPlace(file, journal);
  fs.renameSync(journal, journal + '.used');
  if (report && report.patched && samePath(report.file, file)) { report.stamp = stampOf(file); report.patched = false; }
  return { restored: file };
}

/**
 * Decode-test the output at several points (in parallel) and grab a thumbnail at each in the same pass.
 * `extraTimes` (seconds) adds check points, e.g. right after each repaired hole; of a long list, MAX_EXTRA spread evenly.
 */
const MAX_EXTRA = 19;            // with the 5 fixed points: 24, three rows on the page
async function verify(file, { emit = () => {}, durationMs, gpu = false, signal, extraTimes = [] } = {}) {
  if (signal && signal.aborted) throw ff.cancelled();
  emit({ type: 'phase', name: 'verify', label: 'Verifying the repaired file' });
  const t0 = Date.now();
  const info = await ff.run(['-v', 'info', '-i', file], { timeoutMs: 60000, signal, softTimeout: true });
  const streams = parseProbe(info.stderr);
  const hasVideo = streams.some(s => s.kind === 'video');
  const dm = /Duration: (\d+):(\d+):([\d.]+)/.exec(info.stderr);
  const dur = dm ? ((+dm[1]) * 3600 + (+dm[2]) * 60 + parseFloat(dm[3])) : (durationMs || 0) / 1000;
  const sm = /start: ([\d.]+)/.exec(info.stderr); const start = sm ? parseFloat(sm[1]) : 0;
  const end = Math.max(start, dur);
  // the last point leaves room for a few frames: seeking into the final second can return no picture at all
  const base = [0.02, 0.25, 0.5, 0.75, 0.97].map(f => start + (end - start) * f).map(t => Math.min(t, Math.max(start, end - 3)));
  const points = base.slice();
  const extra = [];
  for (const t of extraTimes) if (t > start && t < end - 0.5 && !points.some(p => Math.abs(p - t) < 3) && !extra.some(p => Math.abs(p - t) < 3)) extra.push(t);
  extra.sort((a, b) => a - b);
  const few = Math.min(MAX_EXTRA, extra.length);
  for (let i = 0; i < few; i++) points.push(extra[few < 2 ? 0 : Math.round(i * (extra.length - 1) / (few - 1))]);
  points.sort((a, b) => a - b);
  let done = 0;
  const conc = Math.max(2, Math.min(5, os.cpus().length - 1));
  const results = await pool(points, conc, async t => {
    if (signal && signal.aborted) throw ff.cancelled();
    let r;
    try {
      // one launch per point: CPU decode for error checking + a thumbnail from the same decode
      // ffmpeg's input -ss counts from the file's start time, so the absolute time t is passed relative to `start`
      // enc_time_base: keep the file's own clock. Counting in whole pictures made a healthy 29.97 recording, whose times are rounded to 1 ms, look faulty
      r = await ff.run(['-v', 'error', ...(gpu ? ['-hwaccel', 'auto'] : []), '-ss', Math.max(0, t - start).toFixed(2), '-i', file,
        '-t', '6', '-map', '0:v?', '-map', '0:a?', ...(hasVideo ? ['-enc_time_base:v', 'demux'] : []), '-f', 'null', '-',
        '-map', '0:v:0?', '-frames:v', '1', '-vf', 'scale=480:-2', '-strict', '-1', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'], { timeoutMs: 180000, wantStdout: true, signal });
    } catch (e) {
      if (signal && signal.aborted) throw e;
      emit({ type: 'progress', name: 'verify', value: ++done / points.length });
      return { check: { at: t, label: fmtTime(t * 1000), errors: 1, sample: [e.message] }, thumb: null };
    }
    const errs = r.stderr.split(/\r?\n/).filter(l => l && !/hwaccel|Hardware|d3d11|dxva|Failed setup for format|Error while filtering|Could not find ref with POC|Error constructing the frame RPS|Skipping (RASL|invalid undecodable)|Output file is empty/i.test(l));
    // one that ends badly without naming a real problem (or with only the harmless messages left out above) crashed, was killed or gave up
    if (r.code !== 0 && !errs.length) errs.push(`The check stopped unexpectedly at this point (exit code ${r.code})`);
    // a point where not a single picture decodes is a failure, not "no errors"
    if (hasVideo && !(r.stdout && r.stdout.length)) errs.push('No picture could be decoded at this point');
    emit({ type: 'progress', name: 'verify', value: ++done / points.length });
    return { check: { at: t, label: fmtTime(t * 1000), errors: errs.length, sample: errs.slice(0, 2), afterHole: !base.includes(t) },
      thumb: r.stdout && r.stdout.length ? { at: fmtTime(t * 1000), t, src: 'data:image/jpeg;base64,' + r.stdout.toString('base64') } : null };
  });
  const checks = results.map(r => r.check), thumbs = results.map(r => r.thumb).filter(Boolean);
  const ok = checks.every(c => c.errors === 0);
  emit({ type: 'log', msg: `Verification: ${checks.filter(c => !c.errors).length}/${checks.length} test points decode without errors (${((Date.now() - t0) / 1000).toFixed(1)} s${gpu ? ', GPU decoding' : ''}).` });
  return { ok, streams, duration: fmtTime(end * 1000), start: fmtTime(start * 1000), startS: start, endS: end, checks, thumbs, size: fmtBytes(fs.statSync(file).size), gpu };
}

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

module.exports = { analyze: analyzeWithNeed, repair, verify, undo, driveInfo, defaultOutput, partialOf, spaceNeeded, hintsFromName, detectContainer, fmtTime, fmtBytes };
