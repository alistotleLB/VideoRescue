'use strict';
// Identify each track's codec from raw packets (used when the track header is lost).

const h264 = require('./h264');
const hevc = require('./hevc');
const ff = require('./ffmpeg');
const { splitLaces } = require('./mkv');

function firstFrame(p) { return splitLaces(p.data, p.flags || 0)[0] || p.data; }

function isMostlyText(packets) {
  let ok = 0, n = 0;
  for (const p of packets.slice(0, 40)) {
    n++;
    const s = p.data.toString('utf8');
    if (s.includes('�')) continue;
    const printable = s.replace(/[\x20-\x7E\r\n\t -￿]/g, '').length;
    if (printable === 0 && s.trim().length) ok++;
  }
  return n && ok / n > 0.9;
}

function looksPgs(packets) {
  let ok = 0;
  for (const p of packets.slice(0, 20)) {
    const d = p.data; let k = 0, good = true;
    while (k + 3 <= d.length) {
      if (![0x14, 0x15, 0x16, 0x17, 0x80].includes(d[k])) { good = false; break; }
      k += 3 + d.readUInt16BE(k + 1);
    }
    if (good && k === d.length) ok++;
  }
  return packets.length && ok / Math.min(20, packets.length) > 0.9;
}

function sniffAudio(packets) {
  const votes = {};
  for (const p of packets.slice(0, 30)) {
    const f = firstFrame(p);
    let c = null;
    if (f.length >= 4) {
      const be = f.readUInt32BE(0);
      if (be === 0x7FFE8001 || be === 0xFE7F0180 || be === 0x1FFFE800 || be === 0xFF1F00E8) c = 'dts';
      else if (be === 0x64582025) c = 'dts'; // DTS-HD substream only
      else if (f[0] === 0x0B && f[1] === 0x77 && f.length > 6) c = (f[5] >> 3) > 10 ? 'eac3' : 'ac3';
      else if (f.length > 8 && f.readUInt32BE(4) === 0xF8726FBA) c = 'truehd';
      else if (f[0] === 0xFF && (f[1] & 0xE0) === 0xE0 && ((f[1] >> 1) & 3) !== 0) c = ((f[1] >> 1) & 3) === 1 ? 'mp3' : 'mp2';
      else if (f[0] === 0xFF && (f[1] & 0xFE) === 0xF8) c = 'flac';
    }
    if (c) votes[c] = (votes[c] || 0) + 1;
  }
  const best = Object.entries(votes).sort((a, b) => b[1] - a[1])[0];
  return best && best[1] >= Math.min(5, packets.length * 0.6) ? best[0] : null;
}

const AUDIO_IDS = { dts: 'A_DTS', ac3: 'A_AC3', eac3: 'A_EAC3', truehd: 'A_TRUEHD', mp3: 'A_MPEG/L3', mp2: 'A_MPEG/L2' };
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function adts(frame, sfIdx, ch, objType = 2) {
  const len = frame.length + 7;
  const h = Buffer.from([0xFF, 0xF1, ((objType - 1) << 6) | (sfIdx << 2) | (ch >> 2), ((ch & 3) << 6) | (len >> 11), (len >> 3) & 0xFF, ((len & 7) << 5) | 0x1F, 0xFC]);
  return Buffer.concat([h, frame]);
}

async function recoverAac(packets, tsNs, log) {
  const frames = []; const times = [];
  for (const p of packets.slice(0, 120)) { for (const f of splitLaces(p.data, p.flags || 0)) frames.push(f); times.push(p.pts); }
  const d = []; for (let i = 1; i < times.length; i++) if (times[i] > times[i - 1]) d.push(times[i] - times[i - 1]);
  d.sort((a, b) => a - b);
  const perBlockNs = (d[Math.floor(d.length / 2)] || 21) * tsNs;
  const framesPerBlock = frames.length / Math.max(1, packets.slice(0, 120).length);
  const rate = 1024 * framesPerBlock / (perBlockNs / 1e9);
  const order = AAC_RATES.map((r, i) => ({ r, i })).sort((a, b) => Math.abs(a.r - rate) - Math.abs(b.r - rate)).slice(0, 2);
  for (const { r, i } of order) {
    for (const ch of [2, 6, 1, 8, 3, 4, 5]) {
      const data = Buffer.concat(frames.slice(0, 80).map(f => adts(f, i, ch)));
      const res = await ff.run(['-v', 'error', '-f', 'aac', '-i', 'pipe:0', '-f', 'null', '-'], { softTimeout: true, input: data });
      if (!res.stderr.trim()) {
        log(`AAC-LC, ${r} Hz, ${ch} channel(s) decodes cleanly.`);
        const cfgCh = ch === 8 ? 7 : ch;
        const asc = Buffer.from([(2 << 3) | (i >> 1), ((i & 1) << 7) | (cfgCh << 3)]);
        return { codecId: 'A_AAC', codecPrivate: asc, sampleRate: r, channels: ch };
      }
    }
  }
  return null;
}

function adtsFromAsc(frame, asc) {
  const obj = asc[0] >> 3, sf = ((asc[0] & 7) << 1) | (asc[1] >> 7), ch = (asc[1] >> 3) & 15;
  return adts(frame, sf, ch, obj || 2);
}

const ASS_HEADER = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,60,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,3,1,2,40,40,50,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

/**
 * Turn sampled per-track packets into track definitions.
 * @returns {Promise<{tracks:object[], dropped:object[], video:object|null}>}
 */
async function identifyTracks(sampled, { tsNs = 1e6, hintW, hintH, log = () => {}, progress = () => {}, refConfigs = {} } = {}) {
  const tracks = []; const dropped = [];
  let video = null;
  const entries = [...sampled.entries()].sort((a, b) => a[0] - b[0]);
  for (const [num, s] of entries) {
    const pk = s.packets;
    const t = { number: num, lang: 'und', confidence: 'high', notes: [] };
    // durations / timing
    const sortedPts = pk.map(p => p.pts).sort((a, b) => a - b);
    // video?
    const L = h264.detectLengthSize(pk);
    const nals = L ? pk.slice(0, 50).map(p => h264.splitNals(p.data, L)).filter(Boolean) : [];
    const avcLike = nals.length > 10 && nals.every(n => n.some(x => [1, 5].includes(x[0] & 31)) || n.every(x => [6, 7, 8, 9, 12].includes(x[0] & 31)));
    const hevcL = !avcLike ? h264.detectLengthSize(pk, true) : 0;
    const hevcLike = hevcL && pk.slice(0, 50).every(p => { const n = h264.splitNals(p.data, hevcL, true); return n && n.some(x => ((x[0] >> 1) & 0x3F) <= 21 || ((x[0] >> 1) & 0x3F) >= 32); });
    if (avcLike) {
      log(`Track ${num}: H.264 video (${L}-byte NAL lengths). Recovering decoder configuration…`);
      const runPk = s.run && s.run.length >= 60 ? s.run : pk;
      if (s.gapsCrossed) log(`  sampling crossed ${s.gapsCrossed} hole(s); using an unbroken run of ${runPk.length} frames`);
      const r = await h264.recoverH264(runPk, { timescaleNs: tsNs, hintW, hintH, log: m => log('  ' + m), progress, reference: refConfigs.h264 });
      Object.assign(t, { type: 1, kind: 'video', codec: 'H.264', codecId: 'V_MPEG4/ISO/AVC', codecPrivate: r.codecPrivate, width: r.width, height: r.height,
        defaultDurationNs: r.frameDurNs, confidence: r.confidence, recovery: r });
      if (!video) video = t;
    } else if (hevcLike) {
      log(`Track ${num}: HEVC video (${hevcL}-byte NAL lengths). Recovering decoder configuration…`);
      const runPk = s.run && s.run.length >= 60 ? s.run : pk;
      let r;
      try { r = await hevc.recoverHevc(runPk, { timescaleNs: tsNs, hintW, hintH, log: m => log('  ' + m), progress, reference: refConfigs.hevc }); }
      catch (e) { log('  ' + e.message); dropped.push({ number: num, reason: 'HEVC decoder settings could not be rebuilt — add a reference file encoded the same way' }); continue; }
      const sorted = runPk.map(p => p.pts).sort((a, b) => a - b); const d = []; for (let i = 1; i < sorted.length; i++) if (sorted[i] > sorted[i - 1]) d.push(sorted[i] - sorted[i - 1]);
      d.sort((a, b) => a - b); const med = d[Math.floor(d.length / 2)] || 40; const steps = d.filter(x => x <= med * 1.5);
      Object.assign(t, { type: 1, kind: 'video', codec: 'HEVC', codecId: 'V_MPEGH/ISO/HEVC', codecPrivate: r.codecPrivate, width: r.width, height: r.height,
        defaultDurationNs: (steps.reduce((a, b) => a + b, 0) / Math.max(1, steps.length)) * tsNs, confidence: r.confidence, recovery: r });
      if (!video) video = t;
    } else if (s.blockGroups > s.simpleBlocks && looksPgs(pk)) {
      log(`Track ${num}: PGS (Blu-ray image) subtitles.`);
      Object.assign(t, { type: 17, kind: 'subtitle', codec: 'PGS', codecId: 'S_HDMV/PGS' });
    } else if (isMostlyText(pk)) {
      const ass = pk.slice(0, 10).every(p => /^\d+,-?\d+,[^,]*,/.test(p.data.toString('utf8')));
      log(`Track ${num}: ${ass ? 'ASS/SSA' : 'SRT text'} subtitles.`);
      Object.assign(t, { type: 17, kind: 'subtitle', codec: ass ? 'ASS' : 'SRT', codecId: ass ? 'S_TEXT/ASS' : 'S_TEXT/UTF8' });
      if (ass) { t.codecPrivate = Buffer.from(ASS_HEADER, 'utf8'); t.notes.push('Original styles were lost; a default style was used'); t.confidence = 'good'; }
      const sample = pk.map(p => p.data.toString('utf8')).join(' ');
      if (/\b(the|and|you|this|what)\b/i.test(sample)) { t.lang = 'eng'; t.notes.push('Language guessed as English from the text'); }
    } else if (!sniffAudio(pk) && pk.filter(p => p.data.length > 4 && p.data.readUIntBE(0, 3) === 1).length > pk.length * 0.9 && pk.some(p => p.data.readUInt32BE(0) === 0x1B3)) {
      log(`Track ${num}: MPEG-2 video.`);
      Object.assign(t, { type: 1, kind: 'video', codec: 'MPEG-2', codecId: 'V_MPEG2' });
      if (!video) video = t;
    } else {
      const a = sniffAudio(pk);
      if (a) {
        log(`Track ${num}: ${a.toUpperCase()} audio.`);
        Object.assign(t, { type: 2, kind: 'audio', codec: a.toUpperCase(), codecId: AUDIO_IDS[a] });
      } else if (pk.length > 20 && s.simpleBlocks >= s.blockGroups) {
        log(`Track ${num}: no sync words — testing AAC configurations…`);
        let r = null;
        if (refConfigs.aac) {
          const data = Buffer.concat(pk.slice(0, 80).flatMap(p => splitLaces(p.data, p.flags || 0)).map(f => f).map(f => adtsFromAsc(f, refConfigs.aac)));
          const res = await ff.run(['-v', 'error', '-f', 'aac', '-i', 'pipe:0', '-f', 'null', '-'], { softTimeout: true, input: data });
          if (!res.stderr.trim()) { const sr = AAC_RATES[((refConfigs.aac[0] & 7) << 1) | (refConfigs.aac[1] >> 7)]; const ch = (refConfigs.aac[1] >> 3) & 15;
            r = { codecId: 'A_AAC', codecPrivate: refConfigs.aac, sampleRate: sr, channels: ch === 7 ? 8 : ch }; log('  AAC setup taken from the reference file.'); }
        }
        if (!r) r = await recoverAac(pk, tsNs, m => log('  ' + m));
        if (r) Object.assign(t, { type: 2, kind: 'audio', codec: 'AAC', ...r, confidence: 'good' });
        else { dropped.push({ number: num, reason: 'Unrecognised codec (Vorbis/Opus/FLAC/PCM need their original header)' }); continue; }
      } else { dropped.push({ number: num, reason: 'Unrecognised data' }); continue; }
    }
    t.lacing = pk.some(p => (p.flags & 6) !== 0);
    t.stats = { packets: s.simpleBlocks + s.blockGroups, firstMs: sortedPts[0] * tsNs / 1e6 };
    tracks.push(t);
  }
  return { tracks, dropped, video };
}

/** Parse ffmpeg's stream summary lines to fill in sizes/rates. */
function parseProbe(stderr) {
  const out = [];
  const inputPart = stderr.split(/\nOutput #0/)[0];
  for (const line of inputPart.split(/\r?\n/)) {
    const m = /Stream #0:(\d+)[^:]*: (Video|Audio|Subtitle): (.*)$/.exec(line);
    if (!m) continue;
    const s = { index: +m[1], kind: m[2].toLowerCase(), desc: m[3].trim() };
    const wh = /, (\d{2,5})x(\d{2,5})/.exec(m[3]); if (wh) { s.width = +wh[1]; s.height = +wh[2]; }
    const hz = /(\d+) Hz/.exec(m[3]); if (hz) s.sampleRate = +hz[1];
    const ch = /Hz, ([^,]+)/.exec(m[3]); if (ch) s.layout = ch[1].trim();
    const fps = /([\d.]+) fps/.exec(m[3]); if (fps) s.fps = +fps[1];
    out.push(s);
  }
  return out;
}
const LAYOUT_CH = { mono: 1, stereo: 2, '2.1': 3, '3.0': 3, quad: 4, '4.0': 4, '4.1': 5, '5.0': 5, '5.0(side)': 5, '5.1': 6, '5.1(side)': 6, '6.1': 7, '7.1': 8 };
const layoutChannels = l => LAYOUT_CH[l] || (/(\d+) channels/.exec(l || '') ? +/(\d+) channels/.exec(l)[1] : null);

module.exports = { identifyTracks, parseProbe, layoutChannels };
