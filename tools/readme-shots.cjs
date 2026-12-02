#!/usr/bin/env node
/*
 * Retakes the README pictures in docs/img/ from the built app (release/win-unpacked), quietly: nothing shows on screen.
 *     npm run dist && node tools/readme-shots.cjs
 *
 * The footage is made up. tools/sample/shot-1.jpg … shot-6.jpg are generated stills of a fictional "harbour interview";
 * they are turned into a two-minute clip (needs a full ffmpeg on PATH), which is then damaged the same way the tests
 * damage theirs: three holes and a cut-off end. While the pictures are taken the clip sits on a temporary drive letter,
 * so the path on screen reads like a real project folder; the letter is removed again at the end.
 */
'use strict';
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const IMG = path.join(ROOT, 'docs', 'img');
process.argv.push('--built', '--shots', IMG);            // tests/ui.js reads these
const ui = require('../tests/ui.js');
const { sleep } = ui;
const WORK = path.join(os.tmpdir(), 'videorescue-tests', 'sample');
const SAMPLE = path.join(__dirname, 'sample');
const M = 1 << 20;

function cleanClip() {
  const out = path.join(WORK, 'harbour-clean.mkv');
  const stills = [1, 2, 3, 4, 5, 6].map(n => path.join(SAMPLE, `shot-${n}.jpg`));
  for (const s of stills) if (!fs.existsSync(s)) throw new Error('missing ' + s);
  if (fs.existsSync(out) && stills.every(s => fs.statSync(s).mtimeMs < fs.statSync(out).mtimeMs)) return out;
  fs.mkdirSync(WORK, { recursive: true });
  console.log('  making the sample clip (about a minute)…');
  // each still becomes a 20 s shot with a slow push-in and a little grain, like footage from one camera
  const inputs = stills.flatMap(s => ['-loop', '1', '-framerate', '25', '-t', '20', '-i', s]);
  const shots = stills.map((_, i) => `[${i}:v]scale=2560:1440:force_original_aspect_ratio=increase,crop=2560:1440,zoompan=z='1+0.0003*on':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1280x720:fps=25,setsar=1[v${i}]`).join(';');
  const graph = `${shots};${stills.map((_, i) => `[v${i}]`).join('')}concat=n=6:v=1:a=0,noise=alls=9:allf=t,format=yuv420p[v]`;
  execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', ...inputs, '-f', 'lavfi', '-i', 'anoisesrc=color=brown:amplitude=0.08:sample_rate=48000',
    '-filter_complex', graph, '-map', '[v]', '-map', '6:a', '-t', '120', '-c:v', 'libx264', '-preset', 'veryfast', '-g', '50',
    '-b:v', '4M', '-minrate', '4M', '-maxrate', '4M', '-bufsize', '8M', '-x264-params', 'nal-hrd=cbr', '-c:a', 'aac', '-b:a', '128k', out], { stdio: 'inherit' });
  return out;
}
function zero(f, at, n) { const fd = fs.openSync(f, 'r+'); fs.writeSync(fd, Buffer.alloc(n), 0, n, at); fs.closeSync(fd); }
/** A fresh damaged copy in <base>\Harbour shoot\Day 2. */
function damaged(base, clean) {
  const dir = path.join(base, 'Harbour shoot', 'Day 2');
  fs.rmSync(path.join(base, 'Harbour shoot'), { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'Harbour interview - camera A.mkv');
  fs.copyFileSync(clean, f);
  const size = fs.statSync(f).size;
  for (const q of [0.26, 0.52, 0.78]) zero(f, Math.floor(size * q), 2 * M);
  fs.truncateSync(f, size - 5 * M);
  return f;
}
/** A spare drive letter pointing at our work folder, or null if none could be made. */
function mountDrive(dir) {
  for (const l of ['V', 'R', 'Q', 'K']) {
    if (fs.existsSync(l + ':\\')) continue;
    if (spawnSync('subst', [l + ':', dir], { windowsHide: true }).status === 0 && fs.existsSync(l + ':\\')) return l + ':';
  }
  return null;
}

(async () => {
  if (!fs.existsSync(ui.EXE)) { console.error('No built app in release/win-unpacked. Run "npm run dist" first.'); process.exit(2); }
  const clean = cleanClip();
  const stage = path.join(WORK, 'stage'); fs.mkdirSync(stage, { recursive: true });
  const drive = mountDrive(stage);
  const base = drive ? drive + '\\' : stage;
  fs.mkdirSync(IMG, { recursive: true });
  ui.markBuilt(true);
  const apps = [];
  const start = async o => { const a = await ui.launch(o); apps.push(a); return a; };
  try {
    let a = await start();
    await a.shot('first-screen');
    await a.open(damaged(base, clean));
    await a.shot('file-checked');
    await a.repair();
    await a.shot('repaired');
    await a.ev(`document.getElementById('settingsBtn').click()`); await sleep(300);
    await a.shot('settings');
    a.close();

    a = await start({ theme: 'light' });
    await a.open(damaged(base, clean));
    await a.repair();
    await a.shot('repaired-light');
    a.close();

    const feed = path.join(WORK, 'feed.json');
    fs.writeFileSync(feed, JSON.stringify({ tag_name: 'v9.9.9', body: '- Faster checks: big files are checked in half the time.' }));
    a = await start({ env: { VR_REPO: 'https://github.com/alistotleLB/VideoRescue', VR_UPDATE_FEED: feed, VR_UPDATE_KIND: 'installed' } });
    await a.open(damaged(base, clean));
    await a.ev(`document.getElementById('helpBtn').click()`);
    await a.waitFor(`!document.getElementById('updRestart').classList.contains('hidden')`, 12000, 'the update to be ready');
    await sleep(200);
    await a.shot('about-update-ready');
    a.close();
    console.log('  ✓ README pictures saved in docs/img/' + (drive ? '' : ' (no spare drive letter: the path on screen is the temporary folder)'));
  } finally {
    for (const a of apps) a.close();
    ui.markBuilt(false);
    await sleep(800);
    if (drive) spawnSync('subst', [drive, '/D'], { windowsHide: true });
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch (_) { /* */ }
  }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
