'use strict';
/* global vr */
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// step id, what the list says, what the progress block says while it runs
const STEPS = [
  ['scan', 'Look for missing parts', 'Looking for missing parts'],
  ['structure', 'Read the file’s layout', 'Reading the file’s layout'],
  ['clusters', 'Find the picture and sound', 'Finding the picture and sound'],
  ['tracks', 'Work out how it was recorded', 'Working out how it was recorded'],
  ['probe', 'Test that it plays', 'Testing that it plays'],
  ['repair', 'Write the repaired copy', 'Writing the repaired copy'],
  ['verify', 'Check the result', 'Checking the result'],
];

const state = { file: null, report: null, output: null, reference: null, busy: false, phase: null, done: false, lastOutput: null, repairedInPlace: false };
const mode = () => (document.querySelector('input[name=mode]:checked') || {}).value || 'rebuild';
const baseName = p => p.split(/[\\/]/).pop();
const smooth = () => (window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');

// ------------------------------------------------------------- plain words for what the engine reports
/** Electron wraps engine errors as "Error invoking remote method 'engine': Error: …"; this is the message itself. */
const rawMsg = e => String((e && e.message) || e || '').replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '');
const isCancel = e => /^Cancelled/.test(rawMsg(e));
/** Common failures in words a non-technical person can act on; null when there is no better wording. */
function friendly(e) {
  const m = rawMsg(e);
  if (/ENOENT/.test(m)) return 'VideoRescue can’t find this file. It may have been moved, renamed or deleted, or its drive was unplugged.';
  if (/EACCES|EPERM|EBUSY/.test(m)) return 'Windows won’t let VideoRescue read this file. It may be open in another app.';
  if (/ENOSPC/.test(m)) return 'The drive ran out of free space.';
  return null;
}
const reasonOf = e => (friendly(e) || rawMsg(e)).replace(/\.$/, '');
function plural(n, w) { return `${n} ${w}${n === 1 ? '' : 's'}`; }
/** One decimal place everywhere; never rounds a damaged file up to 100%. */
function pct1(intact, damaged) { const t = intact.toFixed(1); return (t === '100.0' ? (damaged ? '99.9' : '100') : t) + '%'; }
function fmtBytes(n) { const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return n.toFixed(i ? (n < 10 ? 2 : 1) : 0) + ' ' + u[i]; }
function fmtTime(ms) { if (ms == null) return '—'; const s = Math.round(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); }
/** The small line under a progress step. */
function plainInfo(name, info) {
  if (!info) return '';
  let m;
  if ((m = /^(\d+) gaps? · (.+) missing$/.exec(info))) return +m[1] ? `${plural(+m[1], 'hole')} · ${m[2]} missing` : 'nothing missing';
  if (name === 'repair') {
    if ((m = /· (\d+(?::\d+)+) ·/.exec(info))) return `${m[1]} of video written`;
    if (/finalising/.test(info)) return 'finishing';
    if (/^done$|patches$|walking headers/.test(info)) return '';
  }
  return info;
}
/** The engine's diagnosis sentences, reworded where they are shown (the engine's own text is left alone). */
const ISSUE_WORDS = [
  [/^(\d+) empty region\(s\) — (.+?) of data was never written \(typical of (.+)\)\.$/, (_m, n, mb, why) => `${plural(+n, 'hole')}: ${mb} was never written. This is typical of ${why}.`],
  [/^The Matroska header .*$/, () => 'The start of the file, which tells players how to read it, is missing, so players can’t open it.'],
  [/^The first (\S+) of the video lived in the missing region and cannot be recovered\.$/, (_m, t) => `The first ${t} of the video was in the missing part and can’t be recovered.`],
  [/^This container will be salvaged with an error-tolerant ffmpeg remux into MKV\.$/, () => 'VideoRescue will copy everything that is still readable into a new MKV file.'],
  [/^ffmpeg cannot open this file at all \(no readable index\)\.$/, () => 'No readable video was found in this file.'],
  [/^No intact Matroska clusters were found\.$/, () => 'No intact video data was found in this file.'],
  [/^MP4\/MOV index \(moov\) is missing at the start; salvage will be attempted, but files whose moov was never written need a reference clip from the same camera\.$/,
    () => 'The file’s index is missing at the start. VideoRescue will try to salvage it; a recording whose index was never written needs a sample clip from the same camera.'],
  [/^An unfinished-download marker sits next to this file\. /, () => 'This looks like an unfinished download. '],
  [/ \(moov\)/g, () => ''],
  [/reference clip/g, () => 'sample clip'],
  [/\bcodec\b/g, () => 'format'],
  [/original bytes/g, () => 'original file'],
];
function plainIssue(text) { let t = String(text || ''); for (const [re, fn] of ISSUE_WORDS) t = t.replace(re, fn); return t; }

/** Which kind of screen this is; the stylesheet hides what makes no sense in each. */
function setState(name) {
  document.body.classList.remove('st-error', 'st-dead', 'st-needsref', 'st-healthy');
  if (name) document.body.classList.add('st-' + name);
}
/** Read out by screen readers; sighted users see the same words on screen. */
function announce(text) { $('announce').textContent = ''; setTimeout(() => { $('announce').textContent = text; }, 30); }
function showNotice(kind, text) {
  const n = $('notice');
  n.classList.remove('bad', 'hidden');
  if (kind === 'bad') n.classList.add('bad');
  $('noticeText').textContent = text;
  announce(text);
}
function hideNotice() { $('notice').classList.add('hidden'); }

// ------------------------------------------------------------- progress: the step list and the block above the main button
let phaseT0 = 0;
function renderSteps() {
  $('steps').innerHTML = STEPS.map(([id, label]) =>
    `<li class="step" id="step-${id}"><span class="dot"></span><div><div>${label}</div><div class="sub" id="sub-${id}"></div><div class="bar hidden" id="bar-${id}"><i></i></div></div></li>`).join('');
}
const workingWords = name => (name === 'repair' && mode() === 'inplace' ? 'Repairing the file in place' : (STEPS.find(s => s[0] === name) || [])[2] || 'Working');
function setPhase(name) {
  const idx = STEPS.findIndex(s => s[0] === name);
  STEPS.forEach(([id], i) => {
    const el = $('step-' + id);
    if (i < idx && !el.classList.contains('done') && !el.classList.contains('skipped')) { el.classList.remove('active'); el.classList.add('done'); $('bar-' + id).classList.add('hidden'); }
    if (i === idx) { el.classList.remove('done', 'failed', 'cancelled', 'skipped'); el.classList.add('active'); $('sub-' + id).textContent = ''; }
  });
  state.phase = name; phaseT0 = Date.now();
  $('workLabel').textContent = workingWords(name) + '…';
  $('workBar').style.width = '0%'; $('workInfo').textContent = '';
}
function finishPhase(name) {
  const el = $('step-' + name); if (!el) return;
  el.classList.remove('active'); el.classList.add('done'); $('bar-' + name).classList.add('hidden');
}
/** The step that was running ends as failed, or as cancelled (grey, with the word, no leftover numbers). */
function failPhase(cancelled) {
  if (!state.phase) return;
  const el = $('step-' + state.phase); if (!el) return;
  el.classList.remove('active', 'done'); el.classList.add(cancelled ? 'cancelled' : 'failed');
  $('bar-' + state.phase).classList.add('hidden');
  $('sub-' + state.phase).textContent = cancelled ? 'Cancelled' : 'Stopped';
}
/** A step that had nothing to do for this file shows a dash instead of a tick. */
function skipPhase(name) { const el = $('step-' + name); if (el) { el.classList.remove('active', 'done'); el.classList.add('skipped'); } }
function timeLeft(v) {
  const el = (Date.now() - phaseT0) / 1000;
  if (!(v > 0.05 && v < 1 && el > 4)) return '';
  const left = el * (1 - v) / v;
  return left < 50 ? 'less than a minute left' : `about ${Math.max(1, Math.round(left / 60))} min left`;
}
function setProgress(name, v, info) {
  const bar = $('bar-' + name); if (!bar) return;
  const pct = Math.round(v * 100);
  bar.classList.remove('hidden'); bar.firstElementChild.style.width = pct + '%';
  const words = plainInfo(name, info);
  $('sub-' + name).textContent = v >= 1 ? words : `${pct}%${words ? ' · ' + words : ''}`;
  if (name === state.phase) {          // precise readout: changes at once, no animation of the numbers
    $('workBar').style.width = pct + '%';
    const left = timeLeft(v);
    $('workInfo').textContent = `${pct}%${left ? ' · ' + left : ''}`;
  }
}
/** The short status beside "Progress": words, plus a dot whose colour repeats them (good / warn / bad / none). */
function setProgLine(text, tone) { $('progLine').innerHTML = (tone ? '<i class="sdot ' + tone + '"></i>' : '') + esc(text); }

// ------------------------------------------------------------- technical log
function log(msg, hl) {
  const el = $('log');
  const line = document.createElement('div');
  if (hl) line.className = 'hl';
  line.textContent = msg;
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
}

vr.onEvent(ev => {
  if (ev.type === 'phase') { setPhase(ev.name); log('▸ ' + ev.label, true); }
  else if (ev.type === 'progress') { setProgress(ev.name, ev.value, ev.info); const o = overall(ev.name, ev.value); if (o != null) vr.taskbar(o); }
  else if (ev.type === 'log') log(ev.msg);
});

// ------------------------------------------------------------- damage strip
const cssVar = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
/** Holes as fractions of the file's length. */
const holes = r => (r && r.gaps ? r.gaps.map(g => ({ a: g.start / r.size, b: g.end / r.size, bytes: g.end - g.start })) : []);
const holeWhere = h => (h.a < 0.005 ? 'at the start of the file' : h.b > 0.995 ? 'at the end of the file' : `about ${Math.round(50 * (h.a + h.b))}% into the file`);
function drawMap() {
  const r = state.report, cv = $('healthMap');
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (!w) return;
  cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  const ctx = cv.getContext('2d'); ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);
  if (!r) return;
  // what survived: a quiet band. Holes: full height, red and striped, so damage is the only colour and also a pattern.
  ctx.fillStyle = cssVar('--map-ok'); ctx.fillRect(0, 12, w, h - 24);
  for (const g of holes(r)) {
    const x = Math.min(g.a * w, w - 4), gw = Math.max(4, (g.b - g.a) * w);
    ctx.clearRect(x, 0, gw, h);
    ctx.fillStyle = cssVar('--map-hole'); ctx.fillRect(x, 0, gw, h);
    ctx.save(); ctx.beginPath(); ctx.rect(x, 0, gw, h); ctx.clip();
    ctx.strokeStyle = cssVar('--map-stripe'); ctx.lineWidth = 2;
    for (let s = x - h; s < x + gw; s += 7) { ctx.beginPath(); ctx.moveTo(s, h); ctx.lineTo(s + h, 0); ctx.stroke(); }
    ctx.restore();
  }
}
window.addEventListener('resize', () => { drawMap(); hideMenu(); });
window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', drawMap);
$('healthMap').addEventListener('mousemove', e => {
  const cv = $('healthMap'), tip = $('mapTip'), w = cv.clientWidth;
  const f = e.offsetX / w, pad = 5 / w;
  const g = holes(state.report).find(x => f >= x.a - pad && f <= Math.max(x.b, x.a + 4 / w) + pad);
  if (!g) { tip.classList.add('hidden'); return; }
  tip.textContent = `Hole ${holeWhere(g)} · ${fmtBytes(g.bytes)} missing`;
  tip.classList.remove('hidden');
  const half = tip.offsetWidth / 2;
  tip.style.left = Math.max(half, Math.min(w - half, (g.a + g.b) / 2 * w)) + 'px';
});
$('healthMap').addEventListener('mouseleave', () => $('mapTip').classList.add('hidden'));

// ------------------------------------------------------------- report rendering
const ICONS = {
  video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="5" width="14" height="14" rx="2"/><path d="M16 10l6-3v10l-6-3z"/></svg>',
  audio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 10v4M7 7v10M11 4v16M15 8v8M19 11v2"/></svg>',
  subtitle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 13h5M13 13h5M6 16h8"/></svg>',
};
const HEVC_LABELS = [['width', 'Width', v => v + ' px'], ['height', 'Height', v => v + ' px'], ['profile', 'Profile'], ['bitDepth', 'Bit depth', v => v + '-bit'], ['ctu', 'CTU size', v => v + '×' + v],
  ['sao', 'SAO', b => (b ? 'on' : 'off')], ['amp', 'AMP', b => (b ? 'on' : 'off')], ['wpp', 'WPP', b => (b ? 'on' : 'off')], ['signHiding', 'Sign hiding', b => (b ? 'on' : 'off')],
  ['strongIntraSmoothing', 'Strong intra smoothing', b => (b ? 'on' : 'off')], ['tuIntraDepth', 'Intra TU depth'], ['tuInterDepth', 'Inter TU depth'], ['qpDeltaDepth', 'QP-delta depth'],
  ['deblockOffset', 'Deblock offset'], ['weightedP', 'Weighted P', b => (b ? 'on' : 'off')], ['pocLsbBits', 'POC lsb bits']];
const PARAM_LABELS = [['width', 'Width', v => v + ' px'], ['height', 'Height', v => v + ' px'], ['fps', 'Frame rate', v => v + ' fps'], ['profile', 'Profile'], ['level', 'Level'],
  ['entropy', 'Entropy coding'], ['transform8x8', '8×8 transform', b => (b ? 'on' : 'off')], ['initQp', 'Initial QP'], ['chromaQpOffset', 'Chroma QP offset'], ['refFrames', 'Reference frames'],
  ['weightedP', 'Weighted P', b => (b ? 'on' : 'off')], ['weightedB', 'B weighting'], ['bFramesReorder', 'Reorder depth'], ['frameNumBits', 'frame_num bits'], ['pocLsbBits', 'POC lsb bits']];

/** How sure the app is about a track's settings, as plain text (amber only when it matters). */
function confText(c) {
  const map = { high: ['', 'high confidence'], good: ['', 'good confidence'], low: ['low', 'low confidence'], original: ['', 'read from the file'], 'n/a': ['', ''] };
  const [cls, label] = map[c] || ['', c || ''];
  return label ? `<span class="conf ${cls}">${esc(label)}</span>` : '<span></span>';
}

function approxDuration(ms) {
  if (!ms) return null; if (ms < 90000) return `${Math.round(ms / 1000)} s`; const m = Math.round(ms / 60000);
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : m >= 1 ? `${m} min` : `${Math.round(ms / 1000)} s`;
}
// Matroska codec IDs (shown when the original header survived) in the words people know
const CODEC_NAMES = { 'V_MPEG4/ISO/AVC': 'H.264', 'V_MPEGH/ISO/HEVC': 'HEVC', V_AV1: 'AV1', V_VP9: 'VP9', V_VP8: 'VP8', V_MPEG2: 'MPEG-2', 'V_MPEG4/ISO/ASP': 'MPEG-4',
  A_AAC: 'AAC', A_AC3: 'AC-3', A_EAC3: 'E-AC-3', A_DTS: 'DTS', A_TRUEHD: 'TrueHD', A_OPUS: 'Opus', A_VORBIS: 'Vorbis', A_FLAC: 'FLAC', 'A_MPEG/L3': 'MP3', 'A_MPEG/L2': 'MP2',
  'A_PCM/INT/LIT': 'PCM', 'A_PCM/INT/BIG': 'PCM', 'S_TEXT/UTF8': 'SRT', 'S_TEXT/ASS': 'ASS', 'S_TEXT/SSA': 'SSA', 'S_HDMV/PGS': 'PGS', S_VOBSUB: 'VobSub' };
const codecName = c => (c && (CODEC_NAMES[c] || (/^A_AAC/.test(c) ? 'AAC' : c))) || '';
function trackWords(r) {
  const out = [];
  for (const t of r.tracks) {
    if (t.kind === 'video') out.push(`video (${t.height ? (t.height >= 2000 ? '4K' : t.height + 'p') + ' ' : ''}${codecName(t.codec)})`);
    else if (t.kind === 'audio') out.push(`sound (${codecName(t.codec)}${t.channels ? ' ' + ({ 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' }[t.channels] || t.channels + ' ch') : ''})`);
    else if (t.kind === 'subtitle') out.push(`subtitles${t.lang && t.lang !== 'und' ? ' (' + ({ eng: 'English' }[t.lang] || t.lang) + ')' : ''}`);
  }
  return out.map(esc);            // codec and language names come from the file itself
}
const outExt = r => ((r.output || '').match(/\.([a-z0-9]{2,4})$/i) || ['', 'MP4'])[1].toUpperCase();
const isHealthy = r => !!r && r.canRepair && r.plan !== 'remux' && r.plan !== 'mp4-noref' && r.plan !== 'mp4-orphan' && r.plan !== 'needs-reference' && r.headerStatus === 'intact' && !r.gaps.length;
const needsSample = r => !!r && r.plan === 'needs-reference';

// ------------------------------------------------------------- the verdict
function renderSummary(r, stage) {
  const card = $('summaryCard'); card.classList.remove('good', 'warn', 'bad');
  const set = (cls, icon, title, sub) => { if (cls) card.classList.add(cls); $('sumIcon').textContent = icon; $('sumTitle').textContent = title; $('sumSub').textContent = sub; if (stage !== 'analyzing') announce(`${title}. ${sub}`); };
  const facts = []; const fact = (txt, kind = '') => facts.push(`<li><span class="fi ${kind}">${kind === 'b' ? '✕' : kind === 'w' ? '!' : '✓'}</span><span>${txt}</span></li>`);
  $('sumActions').innerHTML = ''; $('sumExtra').innerHTML = '';
  const otherFileBtn = () => { $('sumActions').insertAdjacentHTML('beforeend', '<button class="btn ghost" id="sumOther">Choose another file…</button>'); $('sumOther').onclick = () => $('changeFile').click(); };
  const techFold = text => { if (text) $('sumExtra').innerHTML = `<details class="tech"><summary>Technical details</summary><pre class="tech-text">${esc(text)}</pre></details>`; };
  if (stage === 'analyzing') { setState(null); set('', '…', 'Checking the file…', 'Looking for missing parts and working out how the video was recorded.'); $('sumFacts').innerHTML = ''; return; }
  if (stage === 'error') {
    setState('error'); card.classList.add('nopreview');
    const plain = friendly(r);
    set('bad', '!', plain ? 'This file couldn’t be checked' : 'Something went wrong while checking this file', plain || 'VideoRescue stopped before it could finish. You can try again, or choose another file.');
    $('sumFacts').innerHTML = '';
    $('sumActions').innerHTML = '<button class="btn primary" id="sumRetry">Try again</button>';
    $('sumRetry').onclick = () => openFile(state.file, { keepReference: true });
    otherFileBtn(); techFold(rawMsg(r));
    return;
  }
  setState(null);
  const intact = 100 * (1 - r.zeroBytes / r.size);
  const unfinished = (r.issues || []).some(i => /unfinished-download marker/.test(i.text));
  const mbps = 150 * 1048576, copyS = (r.spaceNeeded || r.size) / mbps;
  const timeWords = s => (s < 60 ? 'under a minute' : `about ${Math.round(s / 60)} min`);
  if (r.plan === 'needs-reference' && r.referenceReason === 'encoder' && !r.triedWithoutSample) {
    setState('needsref');
    set('warn', '!', 'Almost there — VideoRescue needs one sample clip',
      'This download is missing its index. VideoRescue rebuilt the frame map, timing and sound from what survived, but the settings the video was encoded with were in the missing part.');
    fact(`<b>${esc(r.sizeText)}</b> file · ${pct1(intact, r.zeroBytes)} downloaded`);
    fact('Choose <b>any video encoded the same way</b> as a sample clip, for example another video from the same source (same resolution and format)', 'w');
    fact('Or resume the download: once it finishes, the file plays as it is', 'w');
    $('sumActions').innerHTML = '<button class="btn primary" id="sumRef">Choose a sample clip…</button>';
    $('sumRef').onclick = pickReference;
  } else if (r.plan === 'needs-reference') {
    setState('needsref');
    set('warn', '!', 'This recording can be rebuilt — VideoRescue needs a sample clip first',
      'The camera, drone or phone stopped before writing the file’s index, so nothing can open it. The picture and sound are still inside.');
    fact(`<b>${esc(r.sizeText)}</b> of recorded data is still in the file`);
    fact('Choose a <b>short healthy clip</b> recorded on the same device with the same settings (resolution, frame rate, format) as a sample clip', 'w');
    if (r.canTryWithoutSample) fact('No sample clip? VideoRescue can try without one: it rebuilds <b>the picture</b>, and the sound too if the camera recorded it uncompressed (most professional cameras do)', 'w');
    if (r.triedWithoutSample) fact('Rebuilding without a sample clip didn’t work for this recording', 'b');
    $('sumActions').innerHTML = '<button class="btn primary" id="sumRef">Choose a sample clip…</button>' +
      (r.canTryWithoutSample ? '<button class="btn ghost" id="sumTry">Try without a sample clip</button>' : '');
    $('sumRef').onclick = pickReference;
    if (r.canTryWithoutSample) $('sumTry').onclick = () => openFile(state.file, { keepReference: true, noSample: true });
  } else if (!r.canRepair) {
    setState('dead');
    set('bad', '✕', 'This file can’t be repaired automatically', 'VideoRescue couldn’t find any video it recognises in this file.');
    fact('If this is an unfinished download, resume it in your download manager', 'w');
    fact('If you have another copy of the video, try that one', 'w');
    otherFileBtn();
    techFold((r.issues || []).filter(i => i.level === 'error').map(i => i.text).join('\n'));
  } else if (r.plan === 'mp4-orphan') {
    set('good', '✓', 'This recording can be rebuilt', 'Its index was missing; VideoRescue rebuilt it from the sample clip.');
    fact(`About <b>${approxDuration(r.recoveredMs)}</b> of footage found`);
    if (trackWords(r).length) fact(`Keeps ${trackWords(r).join(', ')}`);
    fact('Saved as <b>MOV</b>, ready for DaVinci Resolve');
    if (r.tracks.some(t => /AAC/.test(t.codec || '') || (t.notes || []).some(n => /PCM/.test(n)))) fact('AAC sound is saved as 24-bit PCM (no quality loss)');
    fact(`Repair takes <b>${timeWords(copyS)}</b>`);
  } else if (r.plan === 'mp4-noref' && r.noSample && !r.nr.pictureOnly) {
    // no sample clip, but the camera's uncompressed sound was found between the pictures: it also gives the speed
    set('good', '✓', 'The picture and sound can be rebuilt',
      'No sample clip was needed: VideoRescue found the picture and the camera’s uncompressed sound in the recorded data, and measured the playback speed from the sound.');
    fact(`About <b>${approxDuration(r.recoveredMs)}</b> of video, ${r.nr.frames.toLocaleString()} frames`);
    if (trackWords(r).length) fact(`Keeps ${trackWords(r).join(', ')}`);
    fact(`Plays at <b>${+r.nr.fps.fps.toFixed(3)} frames per second</b>, measured from the sound`);
    if (r.nr.sound && r.nr.sound.guessed) fact('The sound is silent, so the playback speed may be off: check the repaired copy', 'w');
    const pv = r.tracks.find(t => t.kind === 'video');
    if (pv && pv.recovery) fact(pv.recovery.method === 'in-band' ? 'Picture settings found inside the video' : `Picture settings rebuilt from the video itself — <b>${pv.recovery.confidence} confidence</b>`, pv.recovery.confidence === 'low' ? 'w' : '');
    fact(`Saved as <b>${esc(outExt(r))}</b> · repair takes <b>${timeWords(copyS)}</b>`);
    $('sumActions').innerHTML = '<button class="btn ghost" id="sumRef">Choose a sample clip…</button>';
    $('sumRef').onclick = pickReference;
  } else if (r.plan === 'mp4-noref' && r.noSample) {
    set('warn', '!', 'The picture can be rebuilt — without sound',
      'No sample clip was used, so VideoRescue rebuilt the picture from the video data alone. Without the file’s index the sound can’t be told apart from the picture.');
    fact(`About <b>${approxDuration(r.recoveredMs)}</b> of video, ${r.nr.frames.toLocaleString()} frames`);
    fact('No sound in the repaired copy: a sample clip from the same camera brings it back, with the exact speed', 'w');
    if (r.nr.fpsGuessed) fact('Playback speed is a guess: set your camera’s frame rate under <b>Recovery options</b>', 'w');
    const pv = r.tracks.find(t => t.kind === 'video');
    if (pv && pv.recovery) fact(pv.recovery.method === 'in-band' ? 'Picture settings found inside the video' : `Picture settings rebuilt from the video itself — <b>${pv.recovery.confidence} confidence</b>`, pv.recovery.confidence === 'low' ? 'w' : '');
    fact(`Saved as <b>MP4</b> · repair takes <b>${timeWords(copyS)}</b>`);
    $('sumActions').innerHTML = '<button class="btn ghost" id="sumRef">Choose a sample clip…</button>';
    $('sumRef').onclick = pickReference;
  } else if (r.plan === 'mp4-noref') {
    set(intact >= 80 ? 'good' : 'warn', intact >= 80 ? '✓' : '!', intact >= 99.5 ? 'This video can be rebuilt' : 'This video can be rebuilt — the missing parts are skipped',
      'Its index (the part players need to open it) was missing. VideoRescue rebuilt it from the video data itself and the part of the index that survived.');
    fact(`<b>${pct1(intact, r.zeroBytes)}</b> downloaded${r.zeroBytes ? ` · ${fmtBytes(r.zeroBytes)} missing` : ''}`, intact < 80 ? 'w' : '');
    fact(`About <b>${approxDuration(r.recoveredMs)}</b> of video, ${r.nr.frames.toLocaleString()} frames at ${r.nr.fps.fps.toFixed(3)} fps`);
    if (r.nr.stretches > 1) fact(`${plural(r.nr.stretches - 1, 'hole')} skipped; sound stays in sync after each one`, 'w');
    if (trackWords(r).length) fact(`Keeps ${trackWords(r).join(', ')}`);
    const v = r.tracks.find(t => t.kind === 'video');
    if (v && v.recovery) fact(v.recovery.method === 'reference' ? 'Picture settings copied from your sample clip' : v.recovery.method === 'in-band' ? 'Picture settings found inside the video' :
      `Picture settings rebuilt from the video itself — <b>${v.recovery.confidence} confidence</b>`, v.recovery.confidence === 'low' ? 'w' : '');
    fact('Saved as <b>MP4</b>; video and sound are copied without re-encoding');
    fact(`Repair takes <b>${timeWords(copyS)}</b>`);
  } else if (r.plan === 'remux') {
    set('good', '✓', 'This file can be salvaged', 'VideoRescue will copy everything that’s still readable into a new MKV file.');
    fact(`<b>${pct1(intact, r.zeroBytes)}</b> of the file is intact`);
  } else {
    const healthy = isHealthy(r);
    if (healthy) { setState('healthy'); set('good', '✓', 'No damage found', 'The file looks complete. You can still rebuild it if a player has trouble with it.'); }
    else {
      const title = intact >= 99.5 ? 'This video can be repaired — almost all of it survived' : intact >= 80 ? 'This video can be repaired — most of it survived' : 'Part of this video can be recovered';
      const cause = unfinished ? 'It looks like an unfinished download.' : r.headerStatus === 'lost' ? 'The beginning of the file, which tells players how to read it, is missing.' : 'Parts of the file are missing.';
      set(intact >= 80 ? 'good' : 'warn', intact >= 80 ? '✓' : '!', title, cause + (r.headerStatus === 'lost' ? ' VideoRescue rebuilds it from the data that survived.' : ''));
    }
    fact(`<b>${pct1(intact, r.zeroBytes)}</b> intact${r.zeroBytes ? ` · ${fmtBytes(r.zeroBytes)} missing` : ''}`, intact < 80 ? 'w' : '');
    if (r.endMs) fact(`Plays from <b>${fmtTime(r.lostStartMs > 500 ? r.lostStartMs : 0)}</b> to <b>${fmtTime(r.endMs)}</b>${healthy ? '' : ' after repair'}`);
    if (r.lostStartMs > 500) fact(`The first <b>${fmtTime(r.lostStartMs)}</b> was in the missing part and can’t be recovered`, 'w');
    const mid = r.gaps.filter(g => g.start > (r.firstClusterPos || 0) && g.end < r.size - 65536).length;
    if (mid) fact(`${plural(mid, 'hole')} in the middle will be skipped`, 'w');
    if (trackWords(r).length) fact(`Keeps ${trackWords(r).join(', ')}`);
    const v = r.tracks.find(t => t.kind === 'video');
    if (v && v.recovery) fact(v.recovery.method === 'reference' ? 'Picture settings copied from your sample clip' : v.recovery.method === 'in-band' ? 'Picture settings found inside the video' :
      `Picture settings rebuilt from the video itself — <b>${v.recovery.confidence || v.confidence} confidence</b>`, (v.recovery.confidence || v.confidence) === 'low' ? 'w' : '');
    for (const d of r.dropped || []) fact(`Track ${d.number} can’t be kept: ${esc(d.reason)}`, 'w');
    if (!healthy) fact(r.inPlace && r.inPlace.possible ? `Repair takes <b>seconds</b> in place, or ${timeWords(copyS)} as a new copy` : `Repair takes <b>${timeWords(copyS)}</b>`);
    if (unfinished) fact('Resuming the download in your download manager would restore the missing parts exactly');
  }
  $('sumFacts').innerHTML = facts.join('');
  if (r.undoAvailable) {
    $('sumActions').insertAdjacentHTML('beforeend', '<button class="btn danger" id="sumUndo">Undo the earlier repair…</button>');
    $('sumUndo').onclick = undoEarlierRepair;
  }
}

function renderReport() {
  const r = state.report;
  renderSummary(r);
  const ext = (r.name.match(/\.([a-z0-9]{2,4})$/i) || [])[1];
  const kind = ((r.container === 'mp4' || r.container === 'mkv') && ext && !/^(fdm|part|crdo)/i.test(ext) ? ext : (r.container || '')).toUpperCase().slice(0, 4);
  $('fileIcon').textContent = !kind || /^UNKN/.test(kind) ? 'FILE' : kind;
  // one status label at most: the verdict below says the rest
  const badges = [`<span class="file-size">${esc(r.sizeText)}</span>`];
  if (needsSample(r)) badges.push('<span class="chip warn">needs a sample clip</span>');
  else if (r.noSample && r.nr && r.nr.pictureOnly) badges.push('<span class="chip warn">picture only</span>');
  else if (!r.canRepair) badges.push('<span class="chip bad">can’t be repaired</span>');
  else if (isHealthy(r)) badges.push('<span class="chip good">no damage found</span>');
  $('fileBadges').innerHTML = badges.join('');

  // damage strip
  const hs = holes(r);
  $('axisEnd').textContent = `End of the file · ${fmtBytes(r.size)}`;
  $('mapHint').textContent = hs.length ? 'Point at a striped hole to see where it is' : 'No holes found';
  $('healthMap').setAttribute('aria-label', hs.length ? `Damage map. ${plural(hs.length, 'hole')}: ${hs.map(h => `${holeWhere(h)}, ${fmtBytes(h.bytes)} missing`).join('; ')}.` : 'Damage map. No holes found.');
  $('healthCard').classList.toggle('hidden', !hs.length && !isHealthy(r));
  drawMap();
  if (!r.preview) skipPhase('probe');

  const issues = (r.issues || []).slice();
  if (!issues.length) issues.push({ level: 'ok', text: 'No problems found in the file’s layout.' });
  $('issues').innerHTML = issues.map(i => `<li class="${i.level}"><span class="ic">${i.level === 'error' ? '!' : i.level === 'warn' ? '!' : i.level === 'ok' ? '✓' : 'i'}</span><span>${esc(plainIssue(i.text))}</span></li>`).join('');

  $('summaryCard').classList.toggle('nopreview', !r.preview);
  $('preview').innerHTML = r.preview ? `<img src="${r.preview}" alt="First picture that could be read from the video">` : '';

  $('tracksHint').textContent = r.tracks.length ? `${plural(r.tracks.length, 'track')} will be written` : '';
  $('tracks').innerHTML = (r.tracks.map(t => {
    const kind = t.kind || 'other';
    const details = [];
    if (t.width) details.push(`${t.width}×${t.height}`);
    if (t.fps) details.push(`${t.fps} fps`);
    if (t.sampleRate) details.push(`${(t.sampleRate / 1000).toFixed(1)} kHz`);
    if (t.layout) details.push(t.layout); else if (t.channels) details.push(`${t.channels} ch`);
    if (t.lang && t.lang !== 'und') details.push(t.lang);
    let rec = '';
    if (t.recovery && t.recovery.params) {
      const p = t.recovery.params;
      const labels = p.codec === 'HEVC' ? HEVC_LABELS : PARAM_LABELS;
      rec = `<div class="recovery"><div class="recovery-title">Picture settings rebuilt from the video itself</div>
        <details class="tech"><summary>Technical details</summary>
        <div class="params">${labels.filter(([k]) => p[k] != null).map(([k, l, f]) => `<div class="param"><span class="k">${l}</span><span class="v">${esc(f ? f(p[k]) : p[k])}</span></div>`).join('')}</div>
        <ul class="checks">${(t.recovery.checks || []).map(c => `<li class="${/assumed|errors|no clear/.test(c) ? 'soft' : ''}">${esc(c)}</li>`).join('')}</ul></details></div>`;
    } else if (t.recovery && t.recovery.method === 'in-band') {
      rec = '<div class="recovery"><div class="recovery-title">Picture settings found inside the video</div></div>';
    } else if (t.recovery && t.recovery.method === 'reference') {
      rec = `<div class="recovery"><div class="recovery-title">Settings copied from the sample clip</div><ul class="checks">${(t.recovery.checks || []).map(c => `<li>${esc(c)}</li>`).join('')}</ul></div>`;
    }
    return `<div class="track ${kind}"><div class="track-row"><div class="track-ic">${ICONS[kind] || ICONS.video}</div>
      <div class="track-main"><div class="t1">Track ${t.number} · ${esc(codecName(t.codec || t.codecId) || '?')}</div>
      <div class="t2">${esc(details.join(' · ') || kind)}</div>
      ${t.notes && t.notes.length ? `<div class="t3">${esc(t.notes.join(' · '))}</div>` : ''}</div>
      ${confText(t.confidence)}</div>${rec}</div>`;
  }).join('') + (r.dropped || []).map(d => `<div class="track"><div class="track-row"><div class="track-ic">?</div><div class="track-main"><div class="t1">Track ${d.number} · left out</div><div class="t2">${esc(d.reason)}</div></div><span class="conf low">left out</span></div></div>`).join(''))
    || '<div class="muted">No tracks were found.</div>';

  setOutput(r.output);
  const ip = r.inPlace && r.inPlace.possible;
  const ipEl = $('modeInplace'), ipInput = ipEl.querySelector('input');
  ipEl.classList.toggle('disabled', !ip); ipInput.disabled = !ip;
  // the explanation is a hover tip; the reason an option can't be used stays in view
  $('inplaceNote').textContent = ip ? '' : (r.plan === 'remux' ? 'Only available for MKV files.' : `Not available for this file: ${r.inPlace ? r.inPlace.reason : 'unknown'}.`);
  $('inplaceNote').classList.toggle('hidden', !!ip);
  ipEl.dataset.tip = ip ? 'Fastest: patches the original file in seconds. An undo file is saved next to it, so you can go back.' : '';
  if (ip && SET.mode === 'inplace') ipInput.checked = true;
  if (!ip && ipInput.checked) document.querySelector('input[name=mode][value=rebuild]').checked = true;
  $('refLabel').innerHTML = `Sample clip <span class="muted">(${needsSample(r) ? 'needed for this file' : 'optional'})</span><i class="info" aria-hidden="true"></i>`;
  if (needsSample(r)) $('advancedFold').open = true;            // the sample clip lives under Advanced; show it when it is needed
  const speed = !!(r.nr && r.nr.pictureOnly);
  $('speedRow').classList.toggle('hidden', !speed);
  if (speed) {
    const opts = [...$('optFps').options].map(o => +o.value);
    $('optFps').value = String(opts.reduce((a, b) => (Math.abs(b - r.nr.fps.fps) < Math.abs(a - r.nr.fps.fps) ? b : a)));
  }
  applyMode();
  updateDriveTip();
  $('changeOut').disabled = !r.canRepair;
  refreshMain();
}

/** The main button's words, look and (when it can't be pressed) the reason, from what is on screen now. */
function refreshMain() {
  const r = state.report, b = $('mainBtn'), why = $('mainWhy');
  let reason = '';
  if (state.done) {
    b.textContent = 'Play repaired video'; b.classList.add('primary'); b.disabled = !state.lastOutput;
  } else {
    const healthy = isHealthy(r);
    b.textContent = healthy ? 'Rebuild anyway' : mode() === 'inplace' ? 'Repair in place' : 'Repair video';
    b.classList.toggle('primary', !healthy);
    b.disabled = state.busy || !(r && r.canRepair) || !!state.repairedInPlace;
    if (needsSample(r)) reason = 'Choose a sample clip first.';
    else if (state.repairedInPlace) reason = 'This file was repaired in place. Undo that repair to repair it again.';
  }
  document.body.classList.toggle('is-done', state.done);
  $('panelTitle').textContent = state.done ? 'Repaired video' : 'Repair settings';
  why.textContent = reason; why.classList.toggle('hidden', !reason || state.busy);
  $('afterActions').classList.toggle('hidden', !state.done || state.busy);
  $('againBtn').classList.toggle('hidden', !!state.repairedInPlace);
}

/** "C:\Users\…\Videos\Trip" style: drive, then the last two folders. The full path is in the hover tip. */
function shortDir(dir) {
  const parts = dir.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts.length > 3 ? parts[0] + '\\…\\' + parts.slice(-2).join('\\') : parts.join('\\');
}
/** `replace`: the user agreed in the save window to replace the file that has this name. */
function setOutput(p, replace = false) {
  state.output = p; state.overwrite = replace;
  const el = $('outPath');
  if (!p) { el.textContent = '—'; return; }
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  el.innerHTML = '<span class="out-name" title="' + esc(p) + '">' + esc(p.slice(i + 1)) + '</span><span class="out-dir" title="' + esc(p) + '">' + esc(shortDir(p.slice(0, i + 1))) + '</span>';
}

/** The save folder was changed in Settings: the next copy goes there. During a job it waits until the job has ended. */
async function applySaveFolder() {
  const r = state.report;
  if (state.busy) { state.folderChanged = true; return; }
  state.folderChanged = false;
  if (!r) return;
  const p = await vr.adjustOutput(r.besideOriginal);
  if (state.busy) { state.folderChanged = true; return; }           // a job started meanwhile
  if (r === state.report) { setOutput(p); updateDriveTip(); }
}

function applyMode() {
  const inplace = mode() === 'inplace';
  $('outBlock').classList.toggle('hidden', inplace);
  const lab = $('step-repair'); if (lab) lab.querySelector('div > div').textContent = inplace ? 'Repair the file in place' : 'Write the repaired copy';
  if (state.report && !state.busy) refreshMain();
}
async function updateDriveTip() {
  const tip = $('driveTip');
  if (!state.report) { tip.classList.add('hidden'); return; }
  const need = state.report.spaceNeeded || state.report.size;       // only what is still in the file has to fit
  let d; try { d = await vr.drives(state.file, state.output, need); } catch (_) { return; }
  tip.classList.remove('bad'); tip.innerHTML = '';
  const alt = d.alternatives[0];
  if (!d.outputFits) {
    tip.classList.add('bad');
    tip.innerHTML = `Not enough free space on ${esc(d.output)} for the repaired copy (about ${fmtBytes(need)} needed). `
      + (alt ? `<button class="link under" id="useAlt">Use ${esc(alt.root)} instead</button> <span class="muted">${esc(alt.freeText)} free</span>` : 'Free up space, or choose “Repair in place”.');
  } else if (d.sameDrive && alt) {
    tip.innerHTML = `<button class="link under" id="useAlt" data-tip="The copy is going to the same drive as the original, so one disk has to read and write at once. Another drive is usually faster.">Use faster drive ${esc(alt.root)}</button> <span class="muted">${esc(alt.freeText)} free</span>`;
  } else { tip.classList.add('hidden'); return; }
  tip.classList.remove('hidden');
  const b = $('useAlt');
  if (b) {
    b.disabled = state.busy;
    b.onclick = async () => { if (state.busy) return; const p = await vr.outputOnDrive(alt.root, state.output); if (p) { setOutput(p); updateDriveTip(); } };
  }
}

async function pickReference() {
  const p = await vr.pickReference(); if (!p) return;
  setReference(p);
  if (state.file) openFile(state.file, { keepReference: true });
}
function setReference(p) {
  state.reference = p || null;
  $('refName').textContent = p ? baseName(p) : 'None selected';
  $('refName').title = p || '';
  $('clearRef').classList.toggle('hidden', !p);
}

// ------------------------------------------------------------- taskbar / notifications
function overall(name, v) { const i = STEPS.findIndex(s => s[0] === name); return i < 0 ? null : (i + Math.max(0, Math.min(1, v || 0))) / STEPS.length; }

// ------------------------------------------------------------- flow
function showVerdict() { state.done = false; $('resultCard').classList.add('hidden'); $('summaryCard').classList.remove('hidden'); }
function resetView() {
  renderSteps();
  $('log').innerHTML = '';
  showVerdict(); hideNotice();
  $('issues').innerHTML = '<li class="muted">Checking…</li>';
  $('tracks').innerHTML = '<div class="muted">Checking…</div>';
  $('preview').innerHTML = '<div class="ph">checking…</div>';
  $('summaryCard').classList.remove('nopreview');
  $('fileBadges').innerHTML = '<span class="file-size">checking…</span>';
  $('mapHint').textContent = ''; $('axisEnd').textContent = ''; $('mapTip').classList.add('hidden'); $('healthCard').classList.remove('hidden');
  $('detailsFold').open = false;
  state.report = null; drawMap();
}

function setBusy(b) {
  state.busy = b; if (b) state.cancelAsked = false;
  vr.setBusy(b);
  const alt = $('useAlt'); if (alt) alt.disabled = b;
  $('clearRef').disabled = b;
  $('workBlock').classList.toggle('hidden', !b);
  $('mainBtn').classList.toggle('hidden', b);
  if (b) { $('workLabel').textContent = 'Working…'; $('workBar').style.width = '0%'; $('workInfo').textContent = ''; $('progressFold').open = true; }
  else $('progressFold').open = !!document.querySelector('.step.failed');
  document.querySelectorAll('input[name=mode]').forEach(r => { r.disabled = b || (r.value === 'inplace' && !(state.report && state.report.inPlace && state.report.inPlace.possible)); });
  ['optTrim', 'optKeep', 'optGpu', 'optFps'].forEach(id => { $(id).disabled = b; });
  $('browse').disabled = b; $('changeFile').disabled = b; $('pickRef').disabled = b; $('changeOut').disabled = b || !(state.report && state.report.canRepair);
  refreshMain();
  if (!b && state.folderChanged) applySaveFolder();
}

async function openFile(file, { keepReference = false, noSample = false } = {}) {
  if (!file) return;
  if (state.busy) { const t = `Still working. Finish or cancel the current job before opening ${baseName(file)}.`; log(t, true); showNotice('info', t); return; }
  endTour(true);                                                   // a file arriving (right-click menu, drop) ends a running tour
  state.phase = null;
  if (!keepReference && file !== state.file) setReference(null);   // a sample clip belongs to the video it was chosen for
  state.file = file; state.repairedInPlace = false; state.lastOutput = null;
  document.body.classList.remove('empty');
  $('drop').classList.add('hidden'); $('fileView').classList.remove('hidden');
  $('fileName').textContent = baseName(file); $('fileName').title = baseName(file);
  $('filePath').textContent = file; $('filePath').title = file;
  resetView();
  renderSummary(null, 'analyzing');
  setProgLine('Checking…');
  setBusy(true);
  const t0 = Date.now();
  try {
    state.report = await vr.analyze(file, state.reference, noSample && !state.reference);
    const besideOriginal = state.report.besideOriginal = state.report.output;   // kept: the save folder can be changed in Settings
    state.report.output = await vr.adjustOutput(besideOriginal);
    // the usual folder is missing when the copy did not land in it (it may also be the original's own folder: that is fine)
    const dirKey = p => p.replace(/[\\/]+$/, '').toLowerCase();
    const outDir = state.report.output.slice(0, Math.max(state.report.output.lastIndexOf('\\'), state.report.output.lastIndexOf('/')));
    const folderGone = !!SET.outputFolder && dirKey(outDir) !== dirKey(SET.outputFolder);
    ['scan', 'structure', 'clusters', 'tracks', 'probe'].forEach(finishPhase);
    renderReport();
    vr.taskbar(-1);
    if (Date.now() - t0 > 20000) vr.notify('Check finished', state.report.canRepair ? `${baseName(file)} can be repaired.` : `${baseName(file)} needs your attention.`);
    if (isHealthy(state.report)) setProgLine('No damage found', 'good');
    else if (state.report.canRepair) setProgLine('Ready to repair', 'good');
    else if (needsSample(state.report)) setProgLine('Needs a sample clip', 'warn');
    else setProgLine('Can’t be repaired', 'bad');
    log(state.report.canRepair ? 'Ready — press “Repair video”.' : needsSample(state.report) ? 'Waiting for a sample clip.' : 'This file cannot be repaired automatically.', true);
    if (folderGone && state.report.canRepair) {
      const t = `Your usual save folder (${SET.outputFolder}) isn’t available right now, so the repaired copy will be saved next to the original.`;
      log(t, true); showNotice('info', t);
    }
  } catch (e) {
    const cancelled = isCancel(e);
    failPhase(cancelled); log(cancelled ? 'The check was cancelled.' : 'Error: ' + rawMsg(e), true);
    $('fileBadges').innerHTML = '';
    renderSummary(e, 'error');
    if (cancelled) { $('sumTitle').textContent = 'The check was cancelled'; $('sumSub').textContent = 'The file was not changed.'; $('sumExtra').innerHTML = ''; }
    setProgLine(cancelled ? 'Cancelled' : 'Stopped', cancelled ? '' : 'bad');
    vr.taskbar(cancelled ? -1 : 1, 'error');
  } finally { setBusy(false); }
  if (state.report && typeof afterFirstCheck === 'function') afterFirstCheck();
}

async function runRepair() {
  if (!state.report || state.busy || state.done || state.starting) return;
  state.starting = true;                                           // a double press must not start two repairs
  try { if (mode() !== 'inplace' && state.lastOutput && state.output === state.lastOutput) setOutput(await vr.freeOutput(state.output)); }
  finally { state.starting = false; }
  const inplace = mode() === 'inplace';
  // a new attempt starts clean: no message or result left over from the last one
  hideNotice(); showVerdict();
  ['repair', 'verify'].forEach(id => { const el = $('step-' + id); el.classList.remove('done', 'failed', 'cancelled', 'active'); $('sub-' + id).textContent = ''; });
  setProgLine('Repairing…');
  setBusy(true);
  setPhase('repair');
  let res;
  try {
    res = await vr.repair(state.output, $('optTrim').checked, mode(), $('optKeep').checked, $('speedRow').classList.contains('hidden') ? undefined : +$('optFps').value, !!state.overwrite);
    finishPhase('repair');
  } catch (e) {
    const cancelled = isCancel(e);
    failPhase(cancelled);
    setProgLine(cancelled ? 'Cancelled' : 'Stopped', cancelled ? '' : 'bad');
    setBusy(false);
    if (cancelled) {
      const text = inplace ? 'Repair cancelled.' : 'Repair cancelled. The unfinished copy was deleted. Your original file was not changed.';
      log(text, true); showNotice('info', text);
    } else {
      log('Error: ' + rawMsg(e), true);
      showNotice('bad', `The repair stopped: ${reasonOf(e)}.${inplace ? '' : ' Your original file was not changed.'}`);
    }
    $('workspace').scrollTo({ top: 0, behavior: smooth() });
    vr.taskbar(cancelled ? -1 : 1, 'error');
    if (!cancelled) vr.notify('Repair failed', reasonOf(e).slice(0, 180), true);
    return;
  }
  state.repairedInPlace = !!res.inPlace;
  if (!res.inPlace && res.output !== state.output) setOutput(res.output);   // the name was taken meanwhile: the copy has the next free one
  state.lastOutput = res.output;
  // the repaired file exists from here on, whatever the check says
  const extraTimes = (res.damage || []).filter(d => d.resumeMs != null && d.bytes > 65536).map(d => d.resumeMs / 1000 + 0.5);
  setPhase('verify');
  try {
    if (state.cancelAsked) throw new Error('Cancelled');            // pressed after the repair had ended, before the check began
    const v = await vr.verify(res.output, $('optGpu').checked, extraTimes);
    finishPhase('verify');
    setProgLine(`Repaired · ${plural(v.checks.length, 'moment')} checked`, v.ok ? 'good' : 'warn');
    showResult(res, v);
    vr.taskbar(-1);
    vr.notify(v.ok ? 'Video repaired' : 'Video repaired with warnings', `${baseName(res.output)} · plays ${v.start} → ${v.duration}`);
  } catch (e) {
    const cancelled = isCancel(e);
    failPhase(cancelled);
    setProgLine('Repaired · not checked', 'warn');
    log(cancelled ? 'Check cancelled. The repaired file was kept.' : 'The repaired file was saved, but the check could not finish: ' + rawMsg(e), true);
    showResult(res, null, cancelled ? 'The check was cancelled' : 'The check could not finish');
    vr.taskbar(-1);
    if (!cancelled) vr.notify('Video repaired — not checked', `${baseName(res.output)} was saved, but the check could not finish.`);
  } finally { setBusy(false); }
}

/** The result takes the verdict's place at the top; the verdict folds into "What was wrong". */
function showResult(res, v, unchecked) {
  const card = $('resultCard');
  $('wasWrongBody').innerHTML = `<div><b>${esc($('sumTitle').textContent)}</b> ${esc($('sumSub').textContent)}</div><ul class="facts">${$('sumFacts').innerHTML}</ul>`;
  $('wasWrong').open = false;
  $('summaryCard').classList.add('hidden');
  card.classList.remove('hidden', 'partial');
  $('undoBtn').classList.toggle('hidden', !res.inPlace);
  state.lastOutput = res.output; state.done = true;
  const outName = baseName(res.output);
  if (!v) {
    card.classList.add('partial');
    $('resultIcon').textContent = '!';
    $('resultTitle').textContent = 'Video repaired — not checked';
    $('resultSub').textContent = `${unchecked}. Play ${outName} to make sure it works.`;
    $('checksBlock').classList.add('none'); $('filmstrip').innerHTML = ''; $('damageList').textContent = '';
  } else {
    const ok = v.ok;
    if (!ok) card.classList.add('partial');
    $('resultIcon').textContent = ok ? '✓' : '!';
    $('resultTitle').textContent = ok ? 'Video repaired' : res.keepBroken ? 'Video repaired — damaged frames kept' : 'Video repaired with remaining glitches';
    const took = res.seconds != null ? ` · ${res.inPlace ? 'repaired in place' : 'written'} in ${res.seconds < 1 ? 'under a second' : res.seconds < 10 ? res.seconds.toFixed(1) + ' s' : Math.round(res.seconds) + ' s'}` : '';
    $('resultSub').textContent = `${outName} · ${v.size} · plays ${v.start} to ${v.duration}${took}`;
    $('checksBlock').classList.remove('none');
    const thumbAt = c => (v.thumbs || []).find(t => Math.abs(t.t - c.at) < 0.01);
    $('filmstrip').style.gridTemplateColumns = `repeat(${Math.min(8, Math.max(5, v.checks.length))}, 1fr)`;
    $('filmstrip').innerHTML = v.checks.map(c => {
      const t = thumbAt(c);
      const tip = (c.errors ? c.sample.join(' · ') : 'Plays cleanly here') + (c.afterHole ? ' (right after a repaired hole)' : '');
      return `<figure class="${c.errors ? 'bad' : ''}" title="${esc(tip)}">${t ? `<img src="${t.src}" alt="Picture at ${esc(c.label)}">` : '<div class="nothumb">no picture</div>'}`
        + `<figcaption><b class="tick">${c.errors ? '!' : '✓'}</b> ${esc(c.label)}${c.errors ? ' · glitch' : ''}${c.afterHole ? '<br>after a hole' : ''}</figcaption></figure>`;
    }).join('');
    const dmg = (res.damage || []).filter(d => d.bytes > 65536);
    const lost = dmg.reduce((a, d) => a + d.bytes, 0);
    // why the amount skipped is more than the amount that was missing: the broken picture around each hole goes too
    const missing = state.report ? state.report.zeroBytes : 0;
    const amount = missing && lost > missing * 1.02 ? `${fmtBytes(missing)} was missing, plus ${fmtBytes(lost - missing)} of damaged picture and sound around ${dmg.length > 1 ? 'them' : 'it'}` : fmtBytes(lost);
    $('damageList').textContent = !dmg.length ? 'Nothing in the middle of the video had to be skipped.'
      : res.keepBroken ? `Skipped ${plural(dmg.length, 'hole')}: ${amount}. The pictures right after each hole were kept, so expect smearing there for a moment — the warnings above come from those spots.`
      : `Skipped ${plural(dmg.length, 'hole')}: ${amount}. Playback jumps cleanly past each one. Tick “Keep damaged frames after holes” to keep more footage.`;
  }
  announce(`${$('resultTitle').textContent}. ${$('resultSub').textContent}`);
  $('workspace').scrollTo({ top: 0, behavior: smooth() });
}

// ------------------------------------------------------------- dialogs (the app's own; no Windows message boxes)
const modalStack = [];
const topModal = () => modalStack[modalStack.length - 1];
/** Opens a dialog: the keyboard moves into it and everything behind it can't be reached until it closes. */
function openModal(id, { onClose, focus } = {}) {
  const back = $(id);
  if (modalStack.some(m => m.back === back)) return;
  hideMenu();
  modalStack.forEach(m => { m.back.inert = true; });
  $('main').inert = true; $('titlebar').inert = true;
  modalStack.push({ back, prev: document.activeElement, onClose });
  back.inert = false; back.classList.remove('hidden');
  const target = (focus && back.querySelector(focus)) || back.querySelector('button:not(.hidden):not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex="-1"])');
  if (target) target.focus();
}
function closeModal(id) {
  const i = modalStack.findIndex(m => m.back.id === id); if (i < 0) return;
  const [entry] = modalStack.splice(i, 1);
  entry.back.classList.add('hidden');
  const top = topModal();
  if (top) top.back.inert = false; else { $('main').inert = false; $('titlebar').inert = false; }
  if (entry.prev && entry.prev.isConnected && entry.prev.focus) entry.prev.focus();
  if (entry.onClose) entry.onClose();
}
document.querySelectorAll('.modal-back').forEach(back => back.addEventListener('mousedown', e => { if (e.target === back) closeModal(back.id); }));
/** A question or a message in the app's own dialog. Resolves true for the main button, false for Cancel, Escape or a click outside. */
function ask({ title, text, ok, cancel, danger }) {
  return new Promise(resolve => {
    let answered = false;
    const done = v => { if (answered) return; answered = true; resolve(v); closeModal('askModal'); };
    $('askTitle').textContent = title; $('askText').textContent = text;
    const okB = $('askOk'), cB = $('askCancel');
    okB.textContent = ok || 'OK'; okB.className = 'btn ' + (danger ? 'danger' : 'primary');
    cB.textContent = cancel || ''; cB.classList.toggle('hidden', !cancel);
    okB.onclick = () => done(true); cB.onclick = () => done(false);
    // the safe choice gets the keyboard for anything that undoes or stops work
    openModal('askModal', { focus: danger && cancel ? '#askCancel' : '#askOk', onClose: () => { if (!answered) { answered = true; resolve(false); } } });
  });
}

// ------------------------------------------------------------- right-click menu (the app's own)
let menuPrev = null;
function hideMenu() { const m = $('ctxMenu'); if (m.classList.contains('hidden')) return; m.classList.add('hidden'); if (menuPrev && menuPrev.isConnected) menuPrev.focus(); menuPrev = null; }
function showMenu(e, items) {
  e.preventDefault();
  const m = $('ctxMenu');
  m.innerHTML = items.map((it, i) => `<button role="menuitem" data-i="${i}">${esc(it.label)}</button>`).join('');
  m.classList.remove('hidden');
  m.style.left = Math.min(e.clientX, window.innerWidth - m.offsetWidth - 8) + 'px';
  m.style.top = Math.min(e.clientY, window.innerHeight - m.offsetHeight - 8) + 'px';
  m.querySelectorAll('button').forEach(b => { b.onclick = () => { hideMenu(); items[+b.dataset.i].run(); }; });
  menuPrev = document.activeElement; m.querySelector('button').focus();
}
$('ctxMenu').addEventListener('keydown', e => {
  const bs = [...$('ctxMenu').querySelectorAll('button')], i = bs.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') { e.preventDefault(); bs[(i + 1) % bs.length].focus(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); bs[(i - 1 + bs.length) % bs.length].focus(); }
});
document.addEventListener('mousedown', e => { if (!e.target.closest('#ctxMenu')) hideMenu(); });
window.addEventListener('blur', hideMenu);
document.addEventListener('scroll', hideMenu, true);
const copyText = t => navigator.clipboard.writeText(t).catch(() => {});
$('fileHead').addEventListener('contextmenu', e => { if (!state.file || e.target.closest('button')) return; showMenu(e, [
  { label: 'Copy path', run: () => copyText(state.file) },
  { label: 'Show in folder', run: () => vr.showInFolder(state.file) }]); });
$('outPath').addEventListener('contextmenu', e => { if (!state.output) return; showMenu(e, [
  { label: 'Copy path', run: () => copyText(state.output) },
  ...(state.lastOutput && state.lastOutput === state.output ? [{ label: 'Show in folder', run: () => vr.showInFolder(state.lastOutput) }] : [])]); });

// ------------------------------------------------------------- explanations as tips (hover, or keyboard focus)
let tipFor = null, tipWait = null, tipTimer = 0;
function hideTip() { clearTimeout(tipTimer); tipFor = tipWait = null; $('tip').classList.add('hidden'); }
function showTip(el) {
  const text = el.dataset.tip, tip = $('tip'); if (!text || !el.isConnected) return;
  tipFor = el; tipWait = null;
  tip.textContent = text; tip.classList.remove('hidden');
  const r = el.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
  let top = r.top - h - 8; if (top < 48) top = r.bottom + 8;                       // above the control; below it when there is no room
  tip.style.top = top + 'px';
  tip.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + 'px';
}
document.addEventListener('mouseover', e => {
  const el = e.target.closest ? e.target.closest('[data-tip]') : null;
  if (el === tipFor || (el && el === tipWait)) return;
  hideTip();
  if (el && el.dataset.tip) { tipWait = el; tipTimer = setTimeout(() => showTip(el), 350); }
});
document.documentElement.addEventListener('mouseleave', hideTip);
document.addEventListener('focusin', e => { const el = e.target.closest('[data-tip]'); hideTip(); if (el && e.target.matches(':focus-visible')) showTip(el); });
document.addEventListener('focusout', hideTip);
document.addEventListener('mousedown', hideTip);
document.addEventListener('scroll', hideTip, true);
// screen readers get the same explanation on the control itself
document.querySelectorAll('[data-tip]').forEach(el => { const c = el.matches('input, button, select') ? el : el.querySelector('input, button, select'); if (c) c.setAttribute('aria-description', el.dataset.tip); });

// ------------------------------------------------------------- wiring
renderSteps(); drawMap();
const chooseFile = async () => { if (!state.busy) openFile(await vr.pickFile()); };
$('browse').onclick = chooseFile;
$('changeFile').onclick = chooseFile;
$('mainBtn').onclick = () => { if (state.done) { if (state.lastOutput) vr.openPath(state.lastOutput); } else runRepair(); };
$('cancelBtn').onclick = () => { state.cancelAsked = true; vr.cancel(); $('workLabel').textContent = 'Cancelling…'; log('Cancelling…', true); };
$('changeOut').onclick = async () => {
  for (;;) {
    const p = await vr.pickOutput(state.output, state.file);
    if (!p) return;
    if (!p.sameAsSource) { setOutput(p.path, p.replace); updateDriveTip(); return; }
    if (!(await ask({ title: 'That is the damaged original', text: 'The repaired copy can’t replace the file it is made from. Choose a different name or folder.', ok: 'Choose again', cancel: 'Cancel' }))) return;
  }
};
$('pickRef').onclick = pickReference;
$('clearRef').onclick = () => { if (state.busy) return; setReference(null); if (state.file) openFile(state.file); };
$('folderBtn').onclick = () => state.lastOutput && vr.showInFolder(state.lastOutput);
$('againBtn').onclick = () => { showVerdict(); setProgLine('Ready to repair', 'good'); refreshMain(); $('optionsSection').scrollIntoView({ behavior: smooth(), block: 'start' }); };
$('noticeClose').onclick = hideNotice;
document.querySelectorAll('input[name=mode]').forEach(r => { r.onchange = applyMode; });
const UNDO_Q = { title: 'Undo the repair?', text: 'The file goes back to exactly how it was before the repair.', ok: 'Undo the repair', cancel: 'Keep the repair', danger: true };
const UNDONE = 'Repair undone. The file is back to exactly how it was before the repair.';
/** Asks, then puts a file repaired in place back as it was. Resolves to the file's path when it worked, else null. */
async function undoRepair() {
  const f = state.file;
  if (state.busy || !(await ask(UNDO_Q)) || state.busy || f !== state.file) return null;
  state.phase = 'undo'; setBusy(true);
  $('workLabel').textContent = 'Putting the file back…'; $('cancelBtn').classList.add('hidden');
  try { await vr.undo(f); return f; }
  catch (e) { log('Undo failed: ' + rawMsg(e), true); showNotice('bad', `Undo didn’t work: ${reasonOf(e)}.`); return null; }
  finally { state.phase = null; $('cancelBtn').classList.remove('hidden'); setBusy(false); }
}
$('undoBtn').onclick = async () => {
  if (!(await undoRepair())) return;
  state.repairedInPlace = false; state.lastOutput = null;
  showVerdict();
  ['repair', 'verify'].forEach(id => { $('step-' + id).classList.remove('done'); $('sub-' + id).textContent = ''; });
  setProgLine('Ready to repair', 'good'); applyMode(); refreshMain();
  showNotice('info', UNDONE);
};
async function undoEarlierRepair() {
  const f = await undoRepair(); if (!f) return;
  await openFile(f, { keepReference: true });
  showNotice('info', UNDONE);
}
$('copyLog').onclick = async e => { const b = e.currentTarget; await copyText($('log').innerText); b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy the log'; }, 1500); };

// ------------------------------------------------------------- remembered options + settings
let SET = {};
async function loadSettings() {
  SET = await vr.getSettings();
  $('optTrim').checked = SET.trim !== false; $('optKeep').checked = !!SET.keepBroken; $('optGpu').checked = !!SET.gpu;
  const m = document.querySelector(`input[name=mode][value=${SET.mode === 'inplace' ? 'inplace' : 'rebuild'}]`); if (m) m.checked = true;
  renderSettings();
}
function persist() { const patch = { trim: $('optTrim').checked, keepBroken: $('optKeep').checked, gpu: $('optGpu').checked, mode: mode() }; SET = { ...SET, ...patch }; vr.setSettings(patch); }
['optTrim', 'optKeep', 'optGpu'].forEach(id => $(id).addEventListener('change', persist));
document.querySelectorAll('input[name=mode]').forEach(r => r.addEventListener('change', persist));
function renderSettings() {
  document.querySelectorAll('#outPref button').forEach(b => { const on = (b.dataset.v === 'folder') === !!SET.outputFolder; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
  $('outFolderText').textContent = SET.outputFolder ? SET.outputFolder : '';
  $('setContext').checked = !!SET.contextMenu; $('setNotify').checked = SET.notify !== false;
  const win = SET.platform === 'win32';
  $('setContext').disabled = !win; if (!win) $('setStatus').textContent = 'The right-click menu is available on Windows.';
}
const openSettings = () => { $('setStatus').textContent = ''; renderSettings(); openModal('settingsModal'); };
$('settingsBtn').onclick = openSettings;
$('closeSettings').onclick = () => closeModal('settingsModal');
document.querySelectorAll('#outPref button').forEach(b => b.onclick = async () => {
  if (b.dataset.v === 'folder') { const f = await vr.pickFolder(); if (!f) return; SET = await vr.setSettings({ outputFolder: f }); }
  else SET = await vr.setSettings({ outputFolder: '' });
  renderSettings();
  applySaveFolder();
});
$('setContext').onchange = async e => {
  $('setStatus').textContent = 'Updating File Explorer…';
  const r = await vr.setContextMenu(e.target.checked);
  SET = await vr.getSettings(); renderSettings();
  $('setStatus').textContent = r.ok ? (e.target.checked ? 'Added. Right-click a video file, then choose “Repair with VideoRescue”.' : 'Removed from the right-click menu.') : 'Couldn’t update the right-click menu.';
};
$('setNotify').onchange = async e => { SET = await vr.setSettings({ notify: e.target.checked }); };
$('resetSettings').onclick = async () => {
  if (state.busy) { $('setStatus').textContent = 'Wait until the current job has finished, then reset.'; return; }
  if (!(await ask({ title: 'Reset repair options?', text: 'Repair mode, the repair choices and the save folder go back to how they started.', ok: 'Reset', cancel: 'Cancel' })) || state.busy) return;
  await vr.setSettings({ mode: 'rebuild', trim: true, keepBroken: false, gpu: false, outputFolder: '' });
  await loadSettings(); applyMode();
  await applySaveFolder();
  $('setStatus').textContent = 'Repair options were reset.';
};
vr.onOpenFile(f => openFile(f));

// ------------------------------------------------------------- keyboard
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    hideTip();
    if (!$('ctxMenu').classList.contains('hidden')) { hideMenu(); return; }
    const top = topModal(); if (top) { e.preventDefault(); closeModal(top.back.id); }
    return;
  }
  if (topModal()) return;                                     // shortcuts belong to the main window, not to dialogs
  const ctrl = e.ctrlKey && !e.altKey && !e.shiftKey;
  if (ctrl && e.key.toLowerCase() === 'o') { e.preventDefault(); chooseFile(); }
  else if (ctrl && e.key === 'Enter') { e.preventDefault(); const b = $('mainBtn'); if (!b.disabled && !state.busy && b.getClientRects().length) b.click(); }
  else if (ctrl && e.key === ',') { e.preventDefault(); openSettings(); }
  else if (e.key === 'F1') { e.preventDefault(); if (!$('helpBtn').classList.contains('hidden')) $('helpBtn').click(); }
});

// ------------------------------------------------------------- dragging a file in
let dragDepth = 0;
function showDrag(on) {
  if (document.body.classList.contains('empty')) { $('drop').classList.toggle('over', on); return; }
  $('dropOverText').textContent = state.busy ? 'Finish or cancel the current job before opening another video' : 'Drop to open this video';
  $('dropOver').classList.toggle('hidden', !on);
}
document.addEventListener('dragenter', e => { e.preventDefault(); if (topModal()) return; dragDepth++; showDrag(true); });
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('dragleave', e => { e.preventDefault(); dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) showDrag(false); });
document.addEventListener('drop', e => {
  e.preventDefault(); dragDepth = 0; showDrag(false);
  if (topModal()) return;
  const f = e.dataTransfer.files[0]; if (f) openFile(vr.pathForFile(f));
});

initScreens();                                               // About, What's new and the tour live in screens.js
Promise.all([vr.appInfo(), loadSettings()]).then(async ([i]) => {
  state.app = i;
  if (!i.ffmpeg) await ask({ title: 'Part of VideoRescue is missing', text: 'The video engine that VideoRescue needs was not found. Install VideoRescue again to restore it.', ok: 'OK' });
  startScreens();
});
