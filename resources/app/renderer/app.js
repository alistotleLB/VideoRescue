'use strict';
/* global vr */
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const STEPS = [
  ['scan', 'Scan for missing data'],
  ['structure', 'Read container structure'],
  ['clusters', 'Locate media clusters'],
  ['tracks', 'Identify & rebuild codecs'],
  ['probe', 'Test-decode a sample'],
  ['repair', 'Rebuild the file'],
  ['verify', 'Verify the result'],
];

const state = { file: null, report: null, output: null, reference: null, busy: false, phase: null };
const mode = () => (document.querySelector('input[name=mode]:checked') || {}).value || 'rebuild';
const baseName = p => p.split(/[\\/]/).pop();

// ------------------------------------------------------------- steps
function renderSteps() {
  $('steps').innerHTML = STEPS.map(([id, label]) =>
    `<li class="step" id="step-${id}"><span class="dot"></span><div><div>${label}</div><div class="sub" id="sub-${id}"></div><div class="bar hidden" id="bar-${id}"><i></i></div></div></li>`).join('');
}
function setPhase(name) {
  const idx = STEPS.findIndex(s => s[0] === name);
  STEPS.forEach(([id], i) => {
    const el = $('step-' + id);
    if (i < idx && !el.classList.contains('done')) { el.classList.remove('active'); el.classList.add('done'); $('bar-' + id).classList.add('hidden'); }
    if (i === idx) { el.classList.remove('done', 'failed'); el.classList.add('active'); }
  });
  state.phase = name;
}
function finishPhase(name) {
  const el = $('step-' + name); if (!el) return;
  el.classList.remove('active'); el.classList.add('done'); $('bar-' + name).classList.add('hidden');
}
function failPhase() { if (state.phase) { const el = $('step-' + state.phase); el.classList.remove('active'); el.classList.add('failed'); } }
function setProgress(name, v, info) {
  const bar = $('bar-' + name); if (!bar) return;
  bar.classList.remove('hidden'); bar.firstElementChild.style.width = Math.round(v * 100) + '%';
  $('sub-' + name).textContent = `${Math.round(v * 100)}%${info ? ' · ' + info : ''}`;
}

// ------------------------------------------------------------- log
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

// ------------------------------------------------------------- health map
function drawMap() {
  const r = state.report; const cv = $('healthMap');
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  const ctx = cv.getContext('2d'); ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);
  if (!r || !r.map) {
    ctx.fillStyle = '#1a2029';
    for (let x = 0; x < w; x += 6) ctx.fillRect(x, 8, 4, h - 16);
    return;
  }
  const n = r.map.length, cw = w / n;
  for (let i = 0; i < n; i++) {
    const miss = r.map[i];
    const x = i * cw;
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    if (miss > 0.001) {
      grad.addColorStop(0, `rgba(248,113,113,${0.55 + 0.45 * miss})`); grad.addColorStop(1, `rgba(185,28,28,${0.55 + 0.45 * miss})`);
      ctx.fillStyle = grad; ctx.fillRect(x, 4, Math.max(cw, 2), h - 8);
    } else {
      ctx.fillStyle = 'rgba(45,212,191,.72)'; ctx.fillRect(x, 10, Math.max(cw, 0.6), h - 20);
    }
  }
  // tiny gaps that would be invisible get a marker
  for (const g of r.gaps || []) {
    const x = (g.start / r.size) * w;
    ctx.fillStyle = '#f87171'; ctx.beginPath(); ctx.moveTo(x - 5, 0); ctx.lineTo(x + 5, 0); ctx.lineTo(x, 7); ctx.fill();
  }
  if (r.firstClusterPos != null) {
    const x = (r.firstClusterPos / r.size) * w;
    ctx.fillStyle = '#e6edf3'; ctx.beginPath(); ctx.moveTo(x - 4, h); ctx.lineTo(x + 4, h); ctx.lineTo(x, h - 6); ctx.fill();
  }
}
window.addEventListener('resize', drawMap);

function fmtBytes(n) { const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return n.toFixed(i ? (n < 10 ? 2 : 1) : 0) + ' ' + u[i]; }
function fmtTime(ms) { if (ms == null) return '—'; const s = Math.round(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); }

function renderStats() {
  const r = state.report;
  const intact = 100 * (1 - r.zeroBytes / r.size);
  const items = [
    ['Data intact', intact >= 99.995 ? '100%' : intact.toFixed(intact > 99.9 ? 3 : 2) + '%', intact > 99 ? 'good' : intact > 90 ? 'warn' : 'bad'],
    ['Missing data', r.zeroBytes ? fmtBytes(r.zeroBytes) : 'none', r.zeroBytes ? 'bad' : 'good'],
    ['Empty regions', String(r.gaps.length), r.gaps.length ? 'warn' : 'good'],
    ['Lost at start', r.lostStartMs > 500 ? fmtTime(r.lostStartMs) : '—', r.lostStartMs > 500 ? 'warn' : ''],
  ];
  $('stats').innerHTML = items.map(([l, v, c]) => `<div class="stat ${c}"><div class="v">${esc(v)}</div><div class="l">${l}</div></div>`).join('');
  $('axisMid').textContent = fmtBytes(r.size / 2);
  $('axisEnd').textContent = fmtBytes(r.size);
}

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

function confChip(c) {
  const map = { high: ['good', 'high confidence'], good: ['info', 'good confidence'], low: ['warn', 'low confidence'], original: ['good', 'original header'], 'n/a': ['', 'via ffmpeg'] };
  const [cls, label] = map[c] || ['', c];
  return `<span class="chip ${cls}">${label}</span>`;
}

// ------------------------------------------------------------- plain-language summary
function plural(n, w) { return `${n} ${w}${n === 1 ? '' : 's'}`; }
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
    else if (t.kind === 'audio') out.push(`audio (${codecName(t.codec)}${t.channels ? ' ' + ({ 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' }[t.channels] || t.channels + ' ch') : ''})`);
    else if (t.kind === 'subtitle') out.push(`subtitles${t.lang && t.lang !== 'und' ? ' (' + ({ eng: 'English' }[t.lang] || t.lang) + ')' : ''}`);
  }
  return out;
}
function renderSummary(r, stage) {
  const card = $('summaryCard'); card.classList.remove('good', 'warn', 'bad');
  const set = (cls, icon, title, sub) => { if (cls) card.classList.add(cls); $('sumIcon').textContent = icon; $('sumTitle').textContent = title; $('sumSub').textContent = sub; };
  const facts = []; const fact = (txt, kind = '') => facts.push(`<li><span class="fi ${kind}">${kind === 'b' ? '✕' : kind === 'w' ? '!' : '✓'}</span><span>${txt}</span></li>`);
  $('sumActions').innerHTML = '';
  if (stage === 'analyzing') { set('', '…', 'Checking the file…', 'Looking for missing data and working out how the video was encoded.'); $('sumFacts').innerHTML = ''; return; }
  if (stage === 'error') { set('bad', '!', 'The check stopped with an error', r); $('sumFacts').innerHTML = ''; return; }
  const intact = 100 * (1 - r.zeroBytes / r.size);
  const unfinished = (r.issues || []).some(i => /unfinished-download marker/.test(i.text));
  const mbps = 150 * 1048576, copyS = r.size / mbps;
  const timeWords = s => (s < 60 ? 'under a minute' : `about ${Math.round(s / 60)} min`);
  if (r.plan === 'needs-reference' && r.referenceReason === 'encoder') {
    set('warn', '!', 'Almost there — VideoRescue needs one sample video',
      'This download is missing its index. VideoRescue rebuilt the frame map, timing and sound from what survived, but the video encoder’s settings were in the missing part.');
    fact(`<b>${esc(r.sizeText)}</b> file · ${(100 * (1 - r.zeroBytes / r.size)).toFixed(1)}% downloaded`);
    fact('Choose <b>any video encoded the same way</b>, for example another release from the same uploader (same resolution and codec)', 'w');
    fact('Or resume the download: once it finishes, the file plays as it is', 'w');
    $('sumActions').innerHTML = '<button class="btn primary" id="sumRef">Choose a sample video…</button>';
    $('sumRef').onclick = pickReference;
  } else if (r.plan === 'needs-reference') {
    set('warn', '!', 'This recording can be rebuilt — VideoRescue needs a sample clip first',
      'The camera, drone or phone stopped before writing the file’s index, so nothing can open it. The picture and sound are still inside.');
    fact(`<b>${esc(r.sizeText)}</b> of recorded data is still in the file`);
    fact('Choose a <b>short healthy clip</b> recorded on the same device with the same settings (resolution, frame rate, codec)', 'w');
    $('sumActions').innerHTML = '<button class="btn primary" id="sumRef">Choose a reference clip…</button>';
    $('sumRef').onclick = pickReference;
  } else if (!r.canRepair) {
    const err = (r.issues || []).find(i => i.level === 'error');
    set('bad', '✕', 'This file can’t be repaired automatically', err ? err.text : 'No usable video data was found.');
  } else if (r.plan === 'mp4-orphan') {
    set('good', '✓', 'This recording can be rebuilt', `Its index was missing; VideoRescue rebuilt it from the reference clip.`);
    fact(`About <b>${approxDuration(r.recoveredMs)}</b> of footage found`);
    if (trackWords(r).length) fact(`Keeps ${trackWords(r).join(', ')}`);
    fact('Saved as <b>MOV</b>, ready for DaVinci Resolve');
    if (r.tracks.some(t => /AAC/.test(t.codec || '') || (t.notes || []).some(n => /PCM/.test(n)))) fact('AAC sound is saved as 24-bit PCM (no quality loss)');
    fact(`Repair takes <b>${timeWords(copyS)}</b>`);
  } else if (r.plan === 'mp4-noref') {
    const intact = 100 * (1 - r.zeroBytes / r.size);
    set(intact >= 80 ? 'good' : 'warn', intact >= 80 ? '✓' : '!', intact >= 99.5 ? 'This video can be rebuilt' : 'This video can be rebuilt — the missing parts are skipped',
      'Its index (the part players need to open it) was missing. VideoRescue rebuilt it from the video data itself and the part of the index that survived.');
    fact(`<b>${intact >= 99.995 ? '100' : intact.toFixed(1)}%</b> downloaded${r.zeroBytes ? ` · ${fmtBytes(r.zeroBytes)} missing` : ''}`, intact < 80 ? 'w' : '');
    fact(`About <b>${approxDuration(r.recoveredMs)}</b> of video, ${r.nr.frames.toLocaleString()} frames at ${r.nr.fps.fps.toFixed(3)} fps`);
    if (r.nr.stretches > 1) fact(`${plural(r.nr.stretches - 1, 'hole')} skipped; sound stays in sync after each one`, 'w');
    if (trackWords(r).length) fact(`Keeps ${trackWords(r).join(', ')}`);
    const v = r.tracks.find(t => t.kind === 'video');
    if (v && v.recovery) fact(v.recovery.method === 'reference' ? 'Picture settings copied from your sample video' : v.recovery.method === 'in-band' ? 'Picture settings found inside the video' :
      `Picture settings rebuilt from the video itself — <b>${v.recovery.confidence} confidence</b>`, v.recovery.confidence === 'low' ? 'w' : '');
    fact('Saved as <b>MP4</b>; video and sound are copied without re-encoding');
    fact(`Repair takes <b>${timeWords(copyS)}</b>`);
  } else if (r.plan === 'remux') {
    set('good', '✓', 'This file can be salvaged', 'VideoRescue will copy everything that’s still readable into a new MKV file.');
    fact(`<b>${intact.toFixed(intact > 99.9 ? 2 : 1)}%</b> of the file is intact`);
  } else {
    const healthy = r.headerStatus === 'intact' && !r.gaps.length;
    if (healthy) set('good', '✓', 'No damage found', 'The file’s structure and data look complete. You can still rebuild it if a player has trouble with it.');
    else {
      const title = intact >= 99.5 ? 'This video can be repaired — almost all of it survived' : intact >= 80 ? 'This video can be repaired — most of it survived' : 'Part of this video can be recovered';
      const cause = unfinished ? 'It looks like an unfinished download.' : r.headerStatus === 'lost' ? 'The beginning of the file, which tells players how to read it, is missing.' : 'Parts of the file are missing.';
      set(intact >= 80 ? 'good' : 'warn', intact >= 80 ? '✓' : '!', title, cause + (r.headerStatus === 'lost' ? ' VideoRescue rebuilds it from the data that survived.' : ''));
    }
    fact(`<b>${intact >= 99.995 ? '100' : intact.toFixed(intact > 99.9 ? 2 : 1)}%</b> intact${r.zeroBytes ? ` · ${fmtBytes(r.zeroBytes)} never written` : ''}`, intact < 80 ? 'w' : '');
    if (r.endMs) fact(`Plays from <b>${fmtTime(r.lostStartMs > 500 ? r.lostStartMs : 0)}</b> to <b>${fmtTime(r.endMs)}</b> after repair`);
    if (r.lostStartMs > 500) fact(`The first <b>${fmtTime(r.lostStartMs)}</b> was in the missing part and can’t be recovered`, 'w');
    const mid = r.gaps.filter(g => g.start > (r.firstClusterPos || 0) && g.end < r.size - 65536).length;
    if (mid) fact(`${plural(mid, 'hole')} in the middle will be skipped`, 'w');
    if (trackWords(r).length) fact(`Keeps ${trackWords(r).join(', ')}`);
    const v = r.tracks.find(t => t.kind === 'video');
    if (v && v.recovery) fact(v.recovery.method === 'reference' ? 'Picture settings copied from your reference file' : v.recovery.method === 'in-band' ? 'Picture settings found inside the video' :
      `Picture settings rebuilt from the video itself — <b>${v.recovery.confidence || v.confidence} confidence</b>`, (v.recovery.confidence || v.confidence) === 'low' ? 'w' : '');
    for (const d of r.dropped || []) fact(`Track ${d.number} can’t be kept: ${esc(d.reason)}`, 'w');
    if (!healthy) fact(r.inPlace && r.inPlace.possible ? `Repair takes <b>seconds</b> in place, or ${timeWords(copyS)} as a new copy` : `Repair takes <b>${timeWords(copyS)}</b>`);
    if (unfinished) fact('Resuming the download in your download manager would restore the missing parts exactly');
  }
  $('sumFacts').innerHTML = facts.join('');
  if (r.undoAvailable) {
    $('sumActions').insertAdjacentHTML('beforeend', '<button class="btn danger" id="sumUndo">Undo the in-place repair</button>');
    $('sumUndo').onclick = e => undoEarlierRepair(e.currentTarget);
  }
}

function renderReport() {
  const r = state.report;
  renderSummary(r);
  const ext = (r.name.match(/\.([a-z0-9]{2,4})$/i) || [])[1];
  $('fileIcon').textContent = ((r.container === 'mp4' || r.container === 'mkv') && ext && !/^(fdm|part|crdo)/i.test(ext) ? ext : (r.container || '?')).toUpperCase().slice(0, 4);
  const badges = [];
  badges.push(`<span class="chip">${esc(r.sizeText)}</span>`);
  if (r.headerStatus === 'lost') badges.push('<span class="chip bad">header destroyed</span>');
  else if (r.headerStatus === 'intact') badges.push('<span class="chip good">header intact</span>');
  if (r.gaps.length) badges.push(`<span class="chip warn">${r.gaps.length} hole${r.gaps.length > 1 ? 's' : ''}</span>`);
  if (r.canRepair) badges.push('<span class="chip strong">repairable</span>'); else badges.push('<span class="chip bad">not repairable</span>');
  $('fileBadges').innerHTML = badges.join('');
  renderStats(); drawMap();

  const issues = (r.issues || []).slice();
  if (!issues.length) issues.push({ level: 'ok', text: 'No structural problems found.' });
  $('issues').innerHTML = issues.map(i => `<li class="${i.level}"><span class="ic">${i.level === 'error' ? '!' : i.level === 'warn' ? '!' : i.level === 'ok' ? '✓' : 'i'}</span><span>${esc(i.text)}</span></li>`).join('');

  $('preview').innerHTML = r.preview ? `<img src="${r.preview}" alt="preview">` : '<div class="ph">no preview available</div>';

  $('tracksHint').textContent = r.tracks.length ? `${r.tracks.length} track${r.tracks.length > 1 ? 's' : ''} will be written` : '';
  $('tracks').innerHTML = r.tracks.map(t => {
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
        <div class="params">${labels.filter(([k]) => p[k] != null).map(([k, l, f]) => `<div class="param"><div class="k">${l}</div><div class="v">${esc(f ? f(p[k]) : p[k])}</div></div>`).join('')}</div>
        <ul class="checks">${(t.recovery.checks || []).map(c => `<li class="${/assumed|errors|no clear/.test(c) ? 'soft' : ''}">${esc(c)}</li>`).join('')}</ul></details></div>`;
    } else if (t.recovery && t.recovery.method === 'in-band') {
      rec = '<div class="recovery"><div class="recovery-title">Picture settings found inside the stream</div></div>';
    } else if (t.recovery && t.recovery.method === 'reference') {
      rec = `<div class="recovery"><div class="recovery-title">Settings copied from the reference file</div><ul class="checks">${(t.recovery.checks || []).map(c => `<li>${esc(c)}</li>`).join('')}</ul></div>`;
    }
    return `<div class="track ${kind}"><div class="track-row"><div class="track-ic">${ICONS[kind] || ICONS.video}</div>
      <div class="track-main"><div class="t1">Track ${t.number} · ${esc(codecName(t.codec || t.codecId) || '?')}</div>
      <div class="t2">${esc(details.join(' · ') || kind)}</div>
      ${t.notes && t.notes.length ? `<div class="t3">${esc(t.notes.join(' · '))}</div>` : ''}</div>
      ${confChip(t.confidence)}</div>${rec}</div>`;
  }).join('') + (r.dropped || []).map(d => `<div class="track"><div class="track-row"><div class="track-ic">?</div><div class="track-main"><div class="t1">Track ${d.number} · left out</div><div class="t2">${esc(d.reason)}</div></div><span class="chip warn">dropped</span></div></div>`).join('');

  setOutput(r.output);
  const ip = r.inPlace && r.inPlace.possible;
  const ipEl = $('modeInplace'), ipInput = ipEl.querySelector('input');
  ipEl.classList.toggle('disabled', !ip); ipInput.disabled = !ip;
  $('inplaceNote').textContent = ip ? 'Patches the original file in seconds. An undo journal (.vrundo) is saved next to it.'
    : (r.plan === 'remux' ? 'Only available for MKV files.' : `Not available for this file: ${r.inPlace ? r.inPlace.reason : 'unknown'}.`);
  if (ip && SET.mode === 'inplace') ipInput.checked = true;
  if (!ip && ipInput.checked) document.querySelector('input[name=mode][value=rebuild]').checked = true;
  applyMode();
  updateDriveTip();
  $('changeOut').disabled = !r.canRepair;
  $('mainBtn').disabled = !r.canRepair;
  $('mainBtn').textContent = mode() === 'inplace' ? 'Repair in place' : 'Repair video';
}

function setOutput(p) {
  state.output = p;
  const el = $('outPath'); el.title = p || '';
  if (!p) { el.textContent = '—'; return; }
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  el.innerHTML = `<span class="out-name">${esc(p.slice(i + 1))}</span><span class="out-dir">${esc(p.slice(0, i + 1))}</span>`;
}

function applyMode() {
  const inplace = mode() === 'inplace';
  $('outBlock').classList.toggle('hidden', inplace);
  const lab = $('step-repair'); if (lab) lab.querySelector('div > div').textContent = inplace ? 'Patch the file in place' : 'Rebuild the file';
  if (state.report && !state.busy) $('mainBtn').textContent = inplace ? 'Repair in place' : 'Repair video';
}
async function updateDriveTip() {
  const tip = $('driveTip');
  if (!state.report) { tip.classList.add('hidden'); return; }
  let d; try { d = await vr.drives(state.file, state.output, state.report.size); } catch (_) { return; }
  tip.classList.remove('bad'); tip.innerHTML = '';
  const alt = d.alternatives[0];
  const altBtn = alt ? `<br><button class="btn ghost small" id="useAlt">Save to ${esc(alt.root)} (${esc(alt.freeText)} free)</button>` : '';
  if (!d.outputFits) {
    tip.classList.add('bad');
    tip.innerHTML = `Not enough free space on ${esc(d.output)} for the repaired copy (~${fmtBytes(state.report.size)} needed).${alt ? '' : ' Free up space or choose in-place repair.'}${altBtn}`;
  } else if (d.sameDrive && alt) {
    tip.innerHTML = `The copy is going to the same drive as the original, so one disk has to read and write at once. Saving to another drive is usually faster.${altBtn}`;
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
  $('refName').textContent = p ? baseName(p) : 'none — codec setup is reconstructed';
  $('refName').title = p || '';
  $('clearRef').classList.toggle('hidden', !p);
}

// ------------------------------------------------------------- taskbar / notifications
function overall(name, v) { const i = STEPS.findIndex(s => s[0] === name); return i < 0 ? null : (i + Math.max(0, Math.min(1, v || 0))) / STEPS.length; }

// ------------------------------------------------------------- flow
function resetView() {
  renderSteps();
  $('log').innerHTML = '';
  $('resultCard').classList.add('hidden');
  $('issues').innerHTML = '<li class="muted">Analysing…</li>';
  $('tracks').innerHTML = '<div class="muted">Waiting for analysis…</div>';
  $('preview').innerHTML = '<div class="ph">test decode pending</div>';
  $('stats').innerHTML = ''; $('fileBadges').innerHTML = '<span class="chip">analysing…</span>';
  state.report = null; drawMap();
}

function setBusy(b) {
  state.busy = b;
  vr.setBusy(b);
  const alt = $('useAlt'); if (alt) alt.disabled = b;
  $('clearRef').disabled = b;
  $('cancelBtn').classList.toggle('hidden', !b);
  $('mainBtn').disabled = b || !(state.report && state.report.canRepair) || !!state.repairedInPlace;
  document.querySelectorAll('input[name=mode]').forEach(r => { r.disabled = b || (r.value === 'inplace' && !(state.report && state.report.inPlace && state.report.inPlace.possible)); });
  $('browse').disabled = b; $('changeFile').disabled = b; $('pickRef').disabled = b; $('changeOut').disabled = b || !(state.report && state.report.canRepair);
}

async function openFile(file, { keepReference = false } = {}) {
  if (!file) return;
  if (state.busy) { log(`Still working — finish or cancel the current job before opening ${baseName(file)}.`, true); return; }
  if (!keepReference && file !== state.file) setReference(null);   // a reference belongs to the video it was chosen for
  state.file = file; state.repairedInPlace = false; state.lastOutput = null;
  document.body.classList.remove('empty');
  $('drop').classList.add('hidden'); $('fileView').classList.remove('hidden');
  $('fileName').textContent = file.split(/[\\/]/).pop();
  $('filePath').textContent = file;
  resetView();
  renderSummary(null, 'analyzing');
  setBusy(true);
  const t0 = Date.now();
  try {
    state.report = await vr.analyze(file, state.reference);
    state.report.output = await vr.adjustOutput(state.report.output);
    ['scan', 'structure', 'clusters', 'tracks', 'probe'].forEach(finishPhase);
    renderReport();
    vr.taskbar(-1);
    if (Date.now() - t0 > 20000) vr.notify('Analysis finished', state.report.canRepair ? `${baseName(file)} can be repaired.` : `${baseName(file)} needs your attention.`);
    log(state.report.canRepair ? 'Ready — press “Repair video”.' : 'This file cannot be repaired automatically.', true);
  } catch (e) {
    failPhase(); log('Error: ' + e.message, true);
    renderSummary(e.message, 'error');
    vr.taskbar(1, 'error');
    $('issues').innerHTML = `<li class="error"><span class="ic">!</span><span>${esc(e.message)}</span></li>`;
  } finally { setBusy(false); }
}

async function runRepair() {
  if (!state.report || state.busy) return;
  if (mode() !== 'inplace' && state.lastOutput && state.output === state.lastOutput) setOutput(await vr.freeOutput(state.output));
  setBusy(true);
  $('mainBtn').textContent = mode() === 'inplace' ? 'Patching…' : 'Repairing…';
  let res;
  try {
    res = await vr.repair(state.output, $('optTrim').checked, mode(), $('optKeep').checked);
    finishPhase('repair');
  } catch (e) {
    setBusy(false);
    failPhase();
    const cancelled = /^Cancelled/.test(e.message);
    log(cancelled ? 'Cancelled — the unfinished copy was deleted. The original file was not changed.' : 'Error: ' + e.message, true);
    $('mainBtn').textContent = 'Repair video';
    vr.taskbar(cancelled ? -1 : 1, 'error');
    if (!cancelled) vr.notify('Repair failed', e.message.slice(0, 180), true);
    return;
  }
  state.repairedInPlace = !!res.inPlace;
  state.lastOutput = res.output;
  $('mainBtn').textContent = res.inPlace ? 'Repaired' : 'Repair again';
  // the repaired file exists from here on, whatever the check says
  const extraTimes = (res.damage || []).filter(d => d.resumeMs != null && d.bytes > 65536).map(d => d.resumeMs / 1000 + 0.5);
  try {
    const v = await vr.verify(res.output, $('optGpu').checked, extraTimes);
    finishPhase('verify');
    showResult(res, v);
    vr.taskbar(-1);
    vr.notify(v.ok ? 'Video repaired' : 'Video repaired with warnings', `${baseName(res.output)} · plays ${v.start} → ${v.duration}`);
  } catch (e) {
    failPhase();
    const cancelled = /^Cancelled/.test(e.message);
    log(cancelled ? 'Check cancelled. The repaired file was kept.' : 'The repaired file was saved, but the check could not finish: ' + e.message, true);
    showResult(res, null, cancelled ? 'The check was cancelled' : 'The check could not finish');
    vr.taskbar(-1);
    if (!cancelled) vr.notify('Video repaired — not checked', `${baseName(res.output)} was saved, but the check could not finish.`);
  } finally { setBusy(false); }
}

function showResult(res, v, unchecked) {
  const card = $('resultCard');
  card.classList.remove('hidden', 'partial');
  $('undoBtn').classList.toggle('hidden', !res.inPlace);
  $('undoBtn').textContent = 'Undo';
  state.lastOutput = res.output;
  if (!v) {
    card.classList.add('partial');
    $('resultIcon').textContent = '!';
    $('resultTitle').textContent = 'Video repaired — not checked';
    $('resultSub').textContent = `${unchecked}. Open the file to make sure it plays.`;
    $('checkline').innerHTML = ''; $('filmstrip').innerHTML = ''; $('damageList').textContent = '';
    card.scrollIntoView({ behavior: smooth(), block: 'start' });
    return;
  }
  const ok = v.ok;
  if (!ok) card.classList.add('partial');
  $('resultIcon').textContent = ok ? '✓' : '!';
  $('resultTitle').textContent = ok ? 'Video repaired' : res.keepBroken ? 'Video repaired — damaged frames kept' : 'Video repaired with remaining glitches';
  const streams = (v.streams || []).map(s => s.kind).join(' + ');
  const took = res.seconds != null ? ` · ${res.inPlace ? 'patched in place' : 'rebuilt'} in ${res.seconds < 10 ? res.seconds.toFixed(1) : Math.round(res.seconds)} s` : '';
  $('resultSub').textContent = `${v.size} · plays ${v.start} → ${v.duration} · ${streams}${took}`;
  const s0 = v.startS || 0, span = Math.max(0.001, (v.endS || 1) - s0);
  const pos = t => Math.max(2, Math.min(98, (100 * (t - s0)) / span));
  $('checkline').innerHTML = v.checks.map(c => `<div class="cp ${c.errors ? 'bad' : ''} ${c.afterHole ? 'hole' : ''}" style="left:${pos(c.at)}%" title="${c.errors ? esc(c.sample.join(' · ')) : 'Decodes cleanly'}${c.afterHole ? ' (right after a repaired hole)' : ''}"><i>${c.errors ? '!' : '✓'}</i><span>${esc(c.label)}</span></div>`).join('');
  const thumbAt = c => (v.thumbs || []).find(t => Math.abs(t.t - c.at) < 0.01);
  $('filmstrip').style.gridTemplateColumns = `repeat(${Math.max(5, v.checks.length)}, 1fr)`;
  $('filmstrip').innerHTML = v.checks.map(c => { const t = thumbAt(c); return `<figure>${t ? `<img src="${t.src}" alt="Frame at ${esc(c.label)}">` : '<div class="nothumb">no picture</div>'}<figcaption>${esc(c.label)}${c.afterHole ? ' · after hole' : ''}</figcaption></figure>`; }).join('');
  const dmg = (res.damage || []).filter(d => d.bytes > 65536);
  const lost = dmg.reduce((a, d) => a + d.bytes, 0);
  $('damageList').textContent = !dmg.length ? 'No mid-file damage had to be skipped.'
    : res.keepBroken ? `Skipped ${dmg.length} missing region${dmg.length > 1 ? 's' : ''} (${fmtBytes(lost)}). Frames right after each hole were kept, so expect smearing there until the next keyframe — the warnings above come from those spots.`
    : `Skipped ${dmg.length} missing region${dmg.length > 1 ? 's' : ''} (${fmtBytes(lost)}); playback jumps cleanly to the next intact keyframe after each one. Tick “Keep damaged frames after holes” to keep more footage.`;
  card.scrollIntoView({ behavior: smooth(), block: 'start' });
}
const smooth = () => (window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');

// ------------------------------------------------------------- wiring
renderSteps(); drawMap();
$('browse').onclick = async () => openFile(await vr.pickFile());
$('changeFile').onclick = async () => openFile(await vr.pickFile());
$('mainBtn').onclick = runRepair;
$('cancelBtn').onclick = () => { vr.cancel(); log('Cancelling…', true); };
$('changeOut').onclick = async () => { const p = await vr.pickOutput(state.output, state.file); if (p) { setOutput(p); updateDriveTip(); } };
$('pickRef').onclick = pickReference;
$('clearRef').onclick = () => { if (state.busy) return; setReference(null); if (state.file) openFile(state.file); };
$('playBtn').onclick = () => state.lastOutput && vr.openPath(state.lastOutput);
$('folderBtn').onclick = () => state.lastOutput && vr.showInFolder(state.lastOutput);
document.querySelectorAll('input[name=mode]').forEach(r => { r.onchange = applyMode; });
$('undoBtn').onclick = async () => {
  const b = $('undoBtn');
  if (b.textContent !== 'Confirm undo') { b.textContent = 'Confirm undo'; setTimeout(() => { if (b.textContent === 'Confirm undo') b.textContent = 'Undo'; }, 4000); return; }
  try { await vr.undo(state.file); b.classList.add('hidden'); $('resultTitle').textContent = 'Repair undone'; $('resultSub').textContent = 'The original file was restored byte-for-byte.'; state.repairedInPlace = false; setBusy(false); applyMode(); }
  catch (e) { log('Undo failed: ' + e.message, true); }
};
async function undoEarlierRepair(btn) {
  if (btn.textContent !== 'Confirm undo') { btn.textContent = 'Confirm undo'; setTimeout(() => { if (btn.textContent === 'Confirm undo') btn.textContent = 'Undo the in-place repair'; }, 4000); return; }
  try { await vr.undo(state.file); log('The original bytes were restored. Checking the file again…', true); openFile(state.file, { keepReference: true }); }
  catch (e) { log('Undo failed: ' + e.message, true); btn.textContent = 'Undo the in-place repair'; }
}
$('copyLog').onclick = e => { e.preventDefault(); navigator.clipboard.writeText($('log').innerText); };

// ------------------------------------------------------------- remembered options + settings
let SET = {};
async function loadSettings() {
  SET = await vr.getSettings();
  $('optTrim').checked = SET.trim !== false; $('optKeep').checked = !!SET.keepBroken; $('optGpu').checked = !!SET.gpu;
  const m = document.querySelector(`input[name=mode][value=${SET.mode === 'inplace' ? 'inplace' : 'rebuild'}]`); if (m) m.checked = true;
  renderSettings();
}
function persist() { vr.setSettings({ trim: $('optTrim').checked, keepBroken: $('optKeep').checked, gpu: $('optGpu').checked, mode: mode() }); }
['optTrim', 'optKeep', 'optGpu'].forEach(id => $(id).addEventListener('change', persist));
document.querySelectorAll('input[name=mode]').forEach(r => r.addEventListener('change', persist));
function renderSettings() {
  document.querySelectorAll('#outPref button').forEach(b => b.classList.toggle('on', (b.dataset.v === 'folder') === !!SET.outputFolder));
  $('outFolderText').textContent = SET.outputFolder ? SET.outputFolder : '';
  $('setContext').checked = !!SET.contextMenu; $('setNotify').checked = SET.notify !== false;
  const win = SET.platform === 'win32';
  $('setContext').disabled = !win; if (!win) $('setStatus').textContent = 'The right-click menu is available on Windows.';
}
$('settingsBtn').onclick = () => { renderSettings(); $('settingsModal').classList.remove('hidden'); };
$('closeSettings').onclick = () => $('settingsModal').classList.add('hidden');
$('settingsModal').addEventListener('click', e => { if (e.target === $('settingsModal')) $('settingsModal').classList.add('hidden'); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') $('settingsModal').classList.add('hidden'); });
document.querySelectorAll('#outPref button').forEach(b => b.onclick = async () => {
  if (b.dataset.v === 'folder') { const f = await vr.pickFolder(); if (!f) return; SET = await vr.setSettings({ outputFolder: f }); }
  else SET = await vr.setSettings({ outputFolder: '' });
  renderSettings();
  if (state.report && !state.busy) { setOutput(await vr.adjustOutput(state.report.output)); updateDriveTip(); }
});
$('setContext').onchange = async e => {
  $('setStatus').textContent = 'Updating File Explorer…';
  const r = await vr.setContextMenu(e.target.checked);
  SET = await vr.getSettings(); renderSettings();
  $('setStatus').textContent = r.ok ? (e.target.checked ? 'Added. Right-click a video file → “Repair with VideoRescue”.' : 'Removed from the right-click menu.') : 'Couldn’t update the right-click menu.';
};
$('setNotify').onchange = async e => { SET = await vr.setSettings({ notify: e.target.checked }); };
$('resetSettings').onclick = async () => { SET = await vr.setSettings({ mode: 'rebuild', trim: true, keepBroken: false, gpu: false, outputFolder: '' }); await loadSettings(); $('setStatus').textContent = 'Options reset.'; };
vr.onOpenFile(f => openFile(f));
loadSettings();

const drop = $('drop');
['dragenter', 'dragover'].forEach(t => document.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(t => document.addEventListener(t, e => { e.preventDefault(); if (t === 'drop' || e.target === drop) drop.classList.remove('over'); }));
document.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) openFile(vr.pathForFile(f)); });

vr.appInfo().then(i => { $('footer').textContent = `v${i.version} · ffmpeg ${i.ffmpeg ? i.ffmpeg : 'not found — install ffmpeg or place ffmpeg.exe next to the app'}`; });
