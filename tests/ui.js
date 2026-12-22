'use strict';
/* UI checks against the real app, run quietly: the window is real and visible, but opens behind all other windows and
   never takes focus (main.js QUIET), and it is driven through Chrome's debugging port. Each check starts its own copy of the
   app with a throw-away profile, so your settings, right-click menu and clipboard are never touched.

     node tests/ui.js --built            all checks, on the freshly built app (release/win-unpacked; `npm run dist` first)
     node tests/ui.js                    all checks, on the loose working copy (VideoRescue.exe in this folder)
     node tests/ui.js --only cancel      checks whose name contains "cancel"
     node tests/ui.js --shots <folder>   where screenshots go (default: %TEMP%\videorescue-tests\ui-shots)   */
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const fx = require('./fixtures');

const ROOT = path.join(__dirname, '..');
const BUILT = process.argv.includes('--built');
const EXE = BUILT ? path.join(ROOT, 'release', 'win-unpacked', 'VideoRescue.exe') : path.join(ROOT, 'VideoRescue.exe');
/* The app honours its test switches only in a development copy: one with tests/ui.js next to the exe. The built folder gets that
   marker for the length of the run and loses it afterwards, so it can never end up inside an installer. */
const MARKER = path.join(path.dirname(EXE), 'tests', 'ui.js');
const markBuilt = on => { if (!BUILT) return; try { if (on) { fs.mkdirSync(path.dirname(MARKER), { recursive: true }); fs.writeFileSync(MARKER, '// test marker, see tests/ui.js\n'); } else fs.rmSync(path.dirname(MARKER), { recursive: true, force: true }); } catch (_) { /* */ } };
const VERSION = require(path.join(ROOT, 'resources', 'app', 'package.json')).version;
const arg = n => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : null; };
const ONLY = arg('only');
const SHOTS = path.resolve(arg('shots') || path.join(fx.DIR, 'ui-shots'));
/* Puts a window at the back without giving it focus. On a PC without this script the test windows stay see-through instead. */
const TO_BACK = path.join(os.homedir(), '.claude', 'bin', 'send-to-back.ps1');
const PROFILES = path.join(fx.DIR, 'ui-profiles', String(Date.now()));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const pids = [];

/** Starts the app quietly and returns helpers to look at and drive its page. */
async function launch(o = {}) {
  const id = 'p' + Math.random().toString(36).slice(2, 8);
  const ud = path.join(PROFILES, id); fs.mkdirSync(ud, { recursive: true });
  // a profile that has already seen the tour and this version's "What's new", unless the check wants a first run
  if (o.settings !== null) fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ tourDone: true, tourFileDone: true, lastSeenVersion: VERSION, ...(o.settings || {}) }));
  const port = await freePort();
  const args = [`--user-data-dir=${ud}`, `--remote-debugging-port=${port}`];
  if (o.scale) args.push(`--force-device-scale-factor=${o.scale}`);
  const env = { ...process.env, VR_AUTOTEST: '1', VR_HOLD: '1', VR_THEME: o.theme || 'dark', VR_WIN_W: String(o.w || 1280), VR_WIN_H: String(o.h || 860), ...(fs.existsSync(TO_BACK) ? { VR_SEND_TO_BACK: TO_BACK } : {}), ...(o.env || {}) };
  const proc = spawn(o.exe || EXE, args, { env, stdio: 'ignore', windowsHide: true });
  pids.push(proc.pid);
  let ws;
  for (let i = 0; i < 120 && !ws; i++) {
    try { const l = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); const t = l.find(x => x.type === 'page'); if (t) ws = new WebSocket(t.webSocketDebuggerUrl); } catch (_) { /* not up yet */ }
    if (!ws && proc.exitCode !== null) throw new Error('the app stopped while starting (exit code ' + proc.exitCode + ')');
    if (!ws) await sleep(150);
  }
  if (!ws) { proc.kill(); throw new Error('the app did not open its debugging port'); }
  await new Promise(r => { ws.onopen = r; });
  let n = 0; const waiting = new Map();
  ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id && waiting.has(d.id)) { const r = waiting.get(d.id); waiting.delete(d.id); r(d); } };
  const gone = { error: { message: 'the app closed' } };
  ws.onclose = () => { for (const r of waiting.values()) r(gone); waiting.clear(); };
  const send = (method, params = {}) => new Promise(resolve => {
    const i = ++n;
    const timer = setTimeout(() => { waiting.delete(i); resolve({ error: { message: 'no answer from the app within 30 s (' + method + ')' } }); }, 30000);
    waiting.set(i, d => { clearTimeout(timer); resolve(d); });
    try { ws.send(JSON.stringify({ id: i, method, params })); } catch (_) { clearTimeout(timer); waiting.delete(i); resolve(gone); }
  });
  const ev = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.error) throw new Error(r.error.message);
    if (r.result && r.result.exceptionDetails) throw new Error('page error in: ' + expr.slice(0, 90) + ' → ' + ((r.result.exceptionDetails.exception || {}).description || r.result.exceptionDetails.text));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const app = {
    proc, ud, ev, send,
    async waitFor(expr, ms = 60000, what) { const t0 = Date.now(); for (;;) { if (await ev(expr)) return; if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + (what || expr)); await sleep(120); } },
    async shot(name) { fs.mkdirSync(SHOTS, { recursive: true }); const r = await send('Page.captureScreenshot', { format: 'png' }); if (!r.result) throw new Error('no screenshot: ' + (r.error || {}).message); fs.writeFileSync(path.join(SHOTS, name + '.png'), Buffer.from(r.result.data, 'base64')); },
    async key(k, vk, mods = 0, text) { await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k, code: k.length === 1 ? 'Key' + k.toUpperCase() : k, windowsVirtualKeyCode: vk, modifiers: mods, ...(text ? { text } : {}) }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, windowsVirtualKeyCode: vk, modifiers: mods }); await sleep(60); },
    move: (x, y) => send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }),
    /** Text a person can see right now (closed folds and hidden parts are left out). */
    text: () => ev('document.body.innerText'),
    async open(file) { await ev(`void openFile(${JSON.stringify(file)})`); await app.waitFor('!state.busy', 90000, 'the file check to finish'); await sleep(350); },
    async repair() { await ev('void runRepair()'); await app.waitFor('!state.busy', 120000, 'the repair to finish'); await sleep(500); },
    close() { try { ws.close(); } catch (_) { /* */ } try { proc.kill(); } catch (_) { /* */ } },
  };
  await app.waitFor(`typeof state === 'object' && typeof SET === 'object' && 'platform' in SET`, 20000, 'the page to load');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await sleep(300);
  return app;
}

// ---------------------------------------------------------------- checks
const checks = [];
const check = (name, fn) => checks.push({ name, fn });
const JARGON = /\b(pipeline|gaps?|empty regions?|keyframe|clusters?|codecs?|container|test-decode|ffmpeg|matroska|ebml|moov|vrundo|journal|reference (file|clip)|remote method|ENOENT|analysing)\b/i;
const visible = sel => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && e.getClientRects().length > 0; })()`;

check('first-screen', async t => {
  const a = await launch(); t.app = a;
  const text = await a.text();
  t.ok(/Drop a damaged video here/.test(text), 'headline is shown');
  t.ok(/original file is never changed/i.test(text), 'says the original is safe');
  t.ok(/Works with MKV, MP4, MOV, AVI and TS/.test(text), 'lists the file types in plain words');
  t.ok(!JARGON.test(text), 'no technical words on the first screen: ' + (JARGON.exec(text) || [''])[0]);
  await a.shot('01-first-screen');
});

check('holes-repair', async t => {
  const a = await launch(); t.app = a;
  await a.open(fx.fresh('holes', null, 'Harbour interview - camera A.mkv'));
  let text = await a.text();
  t.ok(/can be repaired/.test(await a.ev(`document.getElementById('sumTitle').textContent`)), 'verdict says it can be repaired');
  t.ok(/3 holes/.test(text), 'calls the damage "holes"');
  t.ok(!JARGON.test(text), 'no technical words after the check: ' + (JARGON.exec(text) || [''])[0]);
  t.ok(!/\d\.\d\d%/.test(text), 'percentages use one decimal place');
  await a.shot('02-file-checked');
  await a.repair();
  text = await a.text();
  t.ok(await a.ev(visible('#resultCard')), 'result is shown');
  t.ok(/Video repaired/.test(await a.ev(`document.getElementById('resultTitle').textContent`)), 'result says "Video repaired"');
  t.ok(/Skipped 3 holes: .* was missing, plus .* of damaged picture/.test(text), 'explains why more was skipped than was missing');
  t.ok(!JARGON.test(text), 'no technical words after the repair: ' + (JARGON.exec(text) || [''])[0]);
  t.ok(!fs.readdirSync(path.dirname(await a.ev('state.file'))).some(f => /\.partial\./.test(f)), 'no unfinished copy left behind');
  await a.shot('04-repaired');
});

check('cancel', async t => {
  const a = await launch(); t.app = a;
  // a big file: a small one is repaired within 60 ms, before the click arrives on a busy PC
  await a.open(fx.freshBig('Harbour interview - camera A.mkv', [[100 << 20, 101 << 20], [180 << 20, 182 << 20], [240 << 20, 241 << 20]]));
  await a.repair();                                   // a finished repair first, so a stale result could be left over
  await a.ev(`document.getElementById('againBtn').click()`); await sleep(150);
  await a.ev(`void runRepair(); setTimeout(() => document.getElementById('cancelBtn').click(), 5)`);
  await sleep(300); await a.waitFor('!state.busy', 60000); await sleep(400);
  const text = await a.text();
  t.ok(await a.ev(visible('#notice')), 'a message is shown after Cancel');
  t.ok(/Repair cancelled\. The unfinished copy was deleted\. Your original file was not changed\./.test(text), 'the message says the original is safe');
  t.ok(!(await a.ev(`!!document.querySelector('.step.failed')`)), 'no step is marked as failed');
  t.ok(!/Video repaired/.test(text), 'the earlier "Video repaired" result is gone');
  t.ok(!/remote method|Error:/.test(await a.ev(`document.getElementById('log').innerText`)), 'the log has no error for a cancel');
  await a.ev(`document.querySelector('.workspace').scrollTop = 0`); await sleep(150);
  await a.shot('12-after-cancel');
});

check('cancel-last-moment', async t => {
  const a = await launch(); t.app = a;
  await a.open(fx.fresh('holes', null, 'Harbour interview - camera A.mkv'));
  // Cancel is pressed the moment the page hears that everything is written: before the final name, or between the repair and the check
  await a.ev(`new MutationObserver((m, o) => { if (/Recovered timeline/.test(document.getElementById('log').textContent)) { o.disconnect(); document.getElementById('cancelBtn').click(); } }).observe(document.getElementById('log'), { childList: true, subtree: true }); void runRepair()`);
  await sleep(300); await a.waitFor('!state.busy', 60000); await sleep(300);
  const text = await a.text(), log = await a.ev(`document.getElementById('log').textContent`);
  t.ok(/Cancelling/.test(log), 'Cancel was pressed');
  t.ok(/Repair cancelled\./.test(text) || /The check was cancelled/.test(text), 'the page says that it was cancelled: ' + await a.ev(`document.getElementById('progLine').textContent`));
  t.ok(!/points decode without errors/.test(log), 'the check does not run to its end');
});

check('error-missing-file', async t => {
  const a = await launch(); t.app = a;
  await a.open(path.join(fx.DIR, 'run', 'nowhere', 'Deleted clip.mkv'));
  const text = await a.text();
  t.ok(/can’t find this file/.test(text), 'plain message for a missing file');
  t.ok(!/remote method|ENOENT|checking…/i.test(text), 'no programmer text and nothing left "checking"');
  t.ok(await a.ev(visible('#sumRetry')) && await a.ev(visible('#sumOther')), '"Try again" and "Choose another file…" are offered');
  t.ok(!(await a.ev(visible('#healthMap'))) && !(await a.ev(visible('#mainBtn'))), 'damage strip and Repair button are hidden');
  await a.shot('10-error-file-missing');
});

check('needs-sample-clip', async t => {
  const a = await launch(); t.app = a;
  await a.open(fx.fresh('mp4-noindex', null, 'Drone flight over the coast.mp4'));
  const text = await a.text();
  t.ok(/needs a sample clip/.test(await a.ev(`document.getElementById('fileBadges').innerText`)), 'label says "needs a sample clip"');
  t.ok(!/not repairable|100%|\.repaired\./.test(text), 'nothing contradicts the verdict');
  t.ok(/Choose a sample clip first/.test(text), 'the greyed Repair button gives its reason');
  t.ok(!(await a.ev(visible('#healthMap'))) && !/No holes found/.test(text), 'no empty damage strip saying "No holes found"');
  t.ok(/needed for this file/.test(text), 'sample clip is marked as needed');
  t.ok(!JARGON.test(text), 'no technical words: ' + (JARGON.exec(text) || [''])[0]);
  await a.shot('08-needs-sample-clip');
});

check('try-without-sample', async t => {
  const a = await launch(); t.app = a;
  await a.open(fx.fresh('mp4-noindex', null, 'Drone flight over the coast.mp4'));
  t.ok(await a.ev(visible('#sumTry')), '"Try without a sample clip" is offered next to the sample clip');
  await a.ev(`document.getElementById('sumTry').click()`);
  await sleep(300); await a.waitFor('!state.busy', 120000, 'the picture-only check to finish'); await sleep(400);
  const text = await a.text();
  t.ok(/without sound/.test(text) && /No sound in the repaired copy/.test(text), 'the verdict says plainly that there is no sound');
  t.ok(/picture only/.test(await a.ev(`document.getElementById('fileBadges').innerText`)), 'label says "picture only"');
  t.ok(await a.ev(visible('#speedRow')) && await a.ev(`document.getElementById('optFps').value`) === '23.976', 'playback speed is shown, starting at the guess');
  t.ok(!(await a.ev(`document.getElementById('mainBtn').disabled`)), 'Repair video can be pressed');
  t.ok(!JARGON.test(text), 'no technical words: ' + (JARGON.exec(text) || [''])[0]);
  await a.shot('08b-picture-only');
  await a.ev(`document.getElementById('optFps').value = '25'`);
  await a.repair();
  t.ok(await a.ev('state.done && !!state.lastOutput'), 'the picture-only copy is written');
  t.ok(!(await a.ev(visible('#speedRow'))), 'the speed choice goes away with the other options after the repair');
  await a.shot('08c-picture-only-repaired');
});

check('try-without-sample-sound', async t => {
  const a = await launch(); t.app = a;
  const { cut } = fx.freshCameraCut('h264-pcm24-25p');
  const f = path.join(path.dirname(cut), 'Harbour interview - camera B.mov'); fs.renameSync(cut, f);
  await a.open(f);
  t.ok(await a.ev(visible('#sumTry')), '"Try without a sample clip" is offered');
  await a.ev(`document.getElementById('sumTry').click()`);
  await sleep(300); await a.waitFor('!state.busy', 120000, 'the check without a sample clip to finish'); await sleep(400);
  const text = await a.text();
  t.ok(/picture and sound can be rebuilt/.test(text) && /measured from the sound/.test(text), 'the verdict says the sound is back and the speed was measured');
  t.ok(!/No sound in the repaired copy|without sound/.test(text), 'nothing says the copy has no sound');
  t.ok(!/picture only/.test(await a.ev(`document.getElementById('fileBadges').innerText`)), 'no "picture only" label');
  t.ok(!(await a.ev(visible('#speedRow'))), 'no playback speed to choose: it was measured');
  t.ok(/Saved as MOV/.test(text), 'saved as MOV, like the camera’s own files');
  t.ok(!JARGON.test(text), 'no technical words: ' + (JARGON.exec(text) || [''])[0]);
  await a.shot('08d-picture-and-sound');
  await a.repair();
  t.ok(await a.ev('state.done && /\\.mov$/i.test(state.lastOutput || "")'), 'the copy with sound is written');
});

check('cannot-repair', async t => {
  const a = await launch(); t.app = a;
  await a.open(fx.fresh('junk', null, 'Holiday clip.mkv'));
  const text = await a.text();
  t.ok(/can’t be repaired automatically/.test(text), 'verdict is shown');
  t.ok(/another copy/.test(text) && await a.ev(visible('#sumOther')), 'says what to try next');
  t.ok(!/100%|will be salvaged|UNKN/.test(text), 'nothing green contradicts it: ' + (/100%|will be salvaged|UNKN/.exec(text) || [''])[0]);
  t.ok(!JARGON.test(text), 'no technical words: ' + (JARGON.exec(text) || [''])[0]);
  t.ok(!(await a.ev(visible('#healthMap'))) && !(await a.ev(visible('#mainBtn'))), 'damage strip and Repair button are hidden');
  await a.shot('09-cannot-repair');
});

check('healthy-file', async t => {
  const a = await launch(); t.app = a;
  await a.open(fx.fresh('healthy', null, 'Finished episode 12.mkv'));
  const text = await a.text();
  t.ok(/No damage found/.test(text) && /no damage found/.test(await a.ev(`document.getElementById('fileBadges').innerText`)), 'says no damage was found');
  t.ok(/Rebuild anyway/.test(await a.ev(`document.getElementById('mainBtn').textContent`)), 'button reads "Rebuild anyway"');
  t.ok(!(await a.ev(`document.getElementById('mainBtn').classList.contains('primary')`)), 'button is not the loud style');
  t.ok(!/after repair|repairable/.test(text), 'does not push towards repair');
  await a.shot('11-healthy-file');
});

check('in-place-and-undo', async t => {
  const a = await launch(); t.app = a;
  await a.open(fx.fresh('holes', null, 'Harbour interview - camera A.mkv'));
  await a.ev(`document.querySelector('input[name=mode][value=inplace]').click()`);
  await a.repair();
  t.ok(await a.ev(visible('#undoBtn')), 'Undo is offered after an in-place repair');
  t.ok(!(await a.ev(visible('#againBtn'))), 'a second in-place repair is not offered');
  await a.shot('07-repaired-in-place');
  await a.ev(`document.getElementById('undoBtn').click()`); await sleep(200);
  t.ok(await a.ev(visible('#askModal')) && /Undo the repair\?/.test(await a.text()), 'Undo asks first, in the app’s own dialog');
  t.ok(await a.ev(`document.activeElement.id === 'askCancel'`), 'the safe answer has the keyboard');
  await a.shot('07b-undo-question');
  await a.ev(`document.getElementById('askOk').click()`);
  await a.waitFor(visible('#notice'), 20000, 'the undo to finish');
  t.ok(/Repair undone/.test(await a.text()), 'says the repair was undone');
  t.ok(/Repair in place/.test(await a.ev(`document.getElementById('mainBtn').textContent`)) && !(await a.ev(`document.getElementById('mainBtn').disabled`)), 'the file can be repaired again');
});

check('result-on-top', async t => {
  const a = await launch(); t.app = a;
  await a.open(fx.fresh('holes', null, 'Harbour interview - camera A.mkv'));
  const before = await a.ev(`document.querySelector('.workspace').scrollHeight <= document.querySelector('.workspace').clientHeight + 2`);
  t.ok(before, 'file, verdict and damage strip fit one screen at 1280×860 without scrolling');
  t.ok(/Ready to repair/.test(await a.ev(`document.getElementById('progLine').textContent`)) && !(await a.ev(`document.getElementById('progressFold').open`)), 'progress is one quiet line when idle');
  await a.repair();
  t.ok(await a.ev(`document.getElementById('resultCard').getBoundingClientRect().top < document.getElementById('healthCard').getBoundingClientRect().top`), 'the result sits above the damage strip');
  t.ok(!(await a.ev(visible('#summaryCard'))), 'the old verdict is folded away');
  t.ok(/Play repaired video/.test(await a.ev(`document.getElementById('mainBtn').textContent`)), 'the main button plays the repaired video');
  t.ok(await a.ev(visible('#folderBtn')) && await a.ev(visible('#againBtn')), '"Show in folder" and "Repair again" sit under it');
  t.ok(!(await a.ev(visible('#modes'))), 'the repair choices step aside once the video is repaired');
  t.ok(await a.ev(`document.querySelectorAll('#filmstrip figure').length >= 5 && [...document.querySelectorAll('#filmstrip figcaption')].every(c => /[✓!] \\d+:\\d\\d/.test(c.textContent))`), 'each checked picture carries its own mark and time');
  t.ok(await a.ev(`document.querySelector('.workspace').scrollTop === 0`), 'the screen is at the top');
  await a.ev(`document.getElementById('againBtn').click()`); await sleep(200);
  t.ok(await a.ev(visible('#summaryCard')) && await a.ev(visible('#modes')) && /Repair video/.test(await a.ev(`document.getElementById('mainBtn').textContent`)), '"Repair again" brings the choices back');
});

check('small-window', async t => {
  const a = await launch({ w: 980, h: 600 }); t.app = a;
  await a.open(fx.fresh('hdrlost', null, '2026-10-14 Documentary shoot - harbour interview with the fishermen - camera B - take 03 - backup copy from card 2.mkv'));
  t.ok(await a.ev(`document.getElementById('fileName').getBoundingClientRect().width >= 240`), 'the file name keeps at least 240 pixels');
  t.ok(await a.ev(`document.getElementById('fileName').title.length > 60 && document.getElementById('filePath').title.length > 60`), 'full name and path are shown on hover');
  t.ok(await a.ev(`document.documentElement.scrollWidth <= innerWidth`), 'nothing is cut off sideways');
  t.ok(await a.ev(visible('#mainBtn')), 'the Repair button is in view');
  await a.shot('17-small-window-long-name');
  await a.repair();
  await a.shot('16-small-window-repaired');
});

check('wide-window', async t => {
  const a = await launch({ w: 2560, h: 1080 }); t.app = a;
  t.ok(await a.ev(`document.querySelector('.drop-inner').getBoundingClientRect().width <= 720`), 'the drop area is capped at 720 pixels');
  t.ok(!(await a.ev(visible('#panel'))), 'no side panel before a file is opened');
  await a.shot('20-ultrawide-first-screen');
  await a.open(fx.fresh('holes', null, 'Harbour interview - camera A.mkv'));
  await a.repair();
  t.ok(await a.ev(`document.getElementById('fileView').getBoundingClientRect().width <= 1040`), 'the working column is capped at 1040 pixels');
  await a.shot('21-ultrawide-repaired');
});

check('remembers-and-guards', async t => {
  const a = await launch({ settings: { mode: 'inplace' } }); t.app = a;
  await a.open(fx.fresh('holes', null, 'Harbour interview - camera A.mkv'));
  t.ok(await a.ev(`document.querySelector('input[name=mode][value=inplace]').checked`), 'the remembered choice (in place) is preselected');
  await a.ev(`document.querySelector('input[name=mode][value=rebuild]').click()`); await sleep(150);
  await a.open(fx.fresh('holes', null, 'Harbour interview - camera B.mkv'));
  t.ok(await a.ev(`document.querySelector('input[name=mode][value=rebuild]').checked`), 'choosing "New repaired copy" sticks for the next file (the original is not patched by surprise)');
  await a.repair();
  await a.ev(`document.getElementById('againBtn').click()`); await sleep(150);
  await a.ev(`void runRepair(); void runRepair()`);              // a double press
  await sleep(300); await a.waitFor('!state.busy', 60000); await sleep(400);
  const dir = path.dirname(await a.ev('state.file'));
  const made = fs.readdirSync(dir).filter(f => /repaired/.test(f));
  t.ok(made.length === 2 && !made.some(f => /partial/.test(f)) && await a.ev(visible('#resultCard')) && !(await a.ev(visible('#notice'))), 'a double press makes one repair, not two (' + made.join(', ') + ')');
  await a.ev(`document.getElementById('settingsBtn').click()`); await sleep(100);
  await a.ev(`document.getElementById('setNotify').click()`); await sleep(300);
  t.ok(!(await a.ev(`document.getElementById('setContext').disabled`)) && !/available on Windows/.test(await a.text()), 'changing one setting does not grey out the right-click switch');
});

check('very-many-holes', async t => {
  const M = 1 << 20, missing = []; for (let i = 0; i < 45; i++) missing.push([(72 + 4 * i) * M, (73 + 4 * i + (i % 2)) * M]);
  const a = await launch(); t.app = a;
  await a.open(fx.freshBig('Festival recording - main stage.mkv', missing)); await a.shot('43-very-many-holes');
  t.ok(await a.ev('state.report.gaps.length') === 45, 'every hole is found: ' + await a.ev('state.report.gaps.length'));
  await a.repair(); await a.shot('44-very-many-holes-repaired');
  const film = JSON.parse(await a.ev(`JSON.stringify([...document.querySelectorAll('#filmstrip figure')].map(f => f.getBoundingClientRect().width))`));
  t.ok(film.length === 24 && Math.min(...film) > 80, `the pictures stay big enough to see: ${film.length}, ${Math.round(Math.min(...film))} px wide`);
  t.ok(await a.ev(`(e => e.scrollWidth <= e.clientWidth && /24 moments/.test(e.textContent))(document.getElementById('progLine'))`), 'the status line fits: ' + await a.ev(`document.getElementById('progLine').textContent`));
  t.ok((await a.ev(`document.getElementById('damageList').textContent`)).includes('45 holes'), 'the result still names every hole');
});

check('output-name-taken', async t => {
  const a = await launch(); t.app = a;
  await a.open(fx.fresh('holes', null, 'Harbour interview - camera A.mkv'));
  const taken = await a.ev('state.output'); fs.writeFileSync(taken, 'arrived while the video was open');
  await a.repair();
  t.ok(fs.readFileSync(taken, 'utf8') === 'arrived while the video was open', 'the file that took the name is kept');
  const made = await a.ev('state.lastOutput');
  t.ok(/\.repaired \(2\)\.mkv$/.test(made) && fs.existsSync(made) && made === await a.ev('state.output'), 'the copy has the next free name: ' + made);
  t.ok((await a.ev(`document.getElementById('resultSub').textContent`)).includes(path.basename(made)), 'the result shows the name it really has');
  await a.shot('42-output-name-taken');
  // a name the user agreed to replace in the save window is replaced
  await a.ev(`document.getElementById('againBtn').click(); setOutput(${JSON.stringify(taken)}, true)`);
  await a.repair();
  t.ok(await a.ev('state.lastOutput') === taken && fs.statSync(taken).size > 1 << 20, 'a replacement the user agreed to is made');
});

check('cancel-before-the-check', async t => {
  const a = await launch(); t.app = a;
  const f = fx.fresh('holes', null, 'Harbour interview - camera A.mkv'); await a.open(f);
  await a.ev('void runRepair(); state.cancelAsked = true');            // Cancel that reached the engine only after the copy was finished
  await sleep(300); await a.waitFor('!state.busy', 60000); await sleep(300);
  const cls = id => a.ev(`document.getElementById('step-${id}').className`);
  t.ok(/done/.test(await cls('repair')), 'the repair step keeps its tick: ' + await cls('repair'));
  t.ok(/cancelled/.test(await cls('verify')), 'the check step says cancelled: ' + await cls('verify'));
  t.ok(fs.existsSync(await a.ev('state.lastOutput')) && /The check was cancelled/.test(await a.text()), 'the copy is kept and the page says it was not checked');
  t.ok(!/points decode without errors/.test(await a.ev(`document.getElementById('log').textContent`)), 'the check never started');
  await a.shot('43-cancel-before-the-check');
});

check('save-folder-while-busy', async t => {
  const folder = path.join(fx.DIR, 'run', 'Repaired videos ' + Date.now()); fs.mkdirSync(folder, { recursive: true });
  const a = await launch({ settings: { outputFolder: folder } }); t.app = a;
  const f = fx.freshBig('Harbour interview - camera A.mkv', [[100 << 20, 101 << 20], [180 << 20, 182 << 20]]); await a.open(f);
  t.ok(path.dirname(await a.ev('state.output')) === folder, 'the usual folder is used');
  await a.ev(`void runRepair(); document.querySelector('#outPref [data-v=same]').click(); setTimeout(() => document.getElementById('cancelBtn').click(), 5)`);
  await sleep(300); await a.waitFor('!state.busy', 60000); await sleep(400);
  t.ok(path.dirname(await a.ev('state.output')) === path.dirname(f), 'a change made during a repair counts for the next copy: ' + await a.ev('state.output'));
});

check('save-folder-switch-back', async t => {
  const folder = path.join(fx.DIR, 'run', 'Repaired videos ' + Date.now()); fs.mkdirSync(folder, { recursive: true });
  const a = await launch({ settings: { outputFolder: folder } }); t.app = a;
  const f = fx.fresh('holes', null, 'Harbour interview - camera A.mkv'), beside = path.join(path.dirname(f), 'Harbour interview - camera A.repaired.mkv');
  fs.writeFileSync(path.join(folder, path.basename(beside)), 'an earlier repair');
  await a.open(f); const inFolder = path.join(folder, 'Harbour interview - camera A.repaired (2).mkv');
  t.ok(await a.ev('state.output') === inFolder, 'the usual folder is used, with a free name: ' + await a.ev('state.output'));
  await a.ev(`document.getElementById('settingsBtn').click(); document.querySelector('#outPref [data-v=same]').click()`); await sleep(300);
  t.ok(await a.ev('state.output') === beside, '"Next to the original" goes back to the original’s folder: ' + await a.ev('state.output'));
  await a.ev(`document.getElementById('closeSettings').click()`); await sleep(150);
  t.ok((await a.ev(`document.querySelector('.out-dir').title || document.querySelector('.out-dir').textContent`)).includes(path.basename(path.dirname(f))), 'the page shows that folder');
  await a.repair();
  t.ok(fs.existsSync(beside) && !fs.existsSync(inFolder), 'the copy is saved next to the original');
});

check('save-folder-reset', async t => {
  const folder = path.join(fx.DIR, 'run', 'Repaired videos ' + Date.now()); fs.mkdirSync(folder, { recursive: true });
  const a = await launch({ settings: { outputFolder: folder } }); t.app = a;
  const f = fx.fresh('holes', null, 'Harbour interview - camera A.mkv'); await a.open(f);
  await a.ev(`document.getElementById('settingsBtn').click(); document.getElementById('resetSettings').click()`); await sleep(200);
  await a.ev(`[...document.querySelectorAll('.modal-back:not(.hidden) button')].filter(b => b.textContent.trim() === 'Reset').pop().click()`); await sleep(400);
  t.ok(path.dirname(await a.ev('state.output')) === path.dirname(f), 'Reset goes back to the original’s folder: ' + await a.ev('state.output'));
  // the same after a finished repair
  await a.ev(`document.getElementById('closeSettings').click()`);
  await a.ev(`vr.setSettings({ outputFolder: ${JSON.stringify(folder)} }).then(s => { SET = s; return applySaveFolder(); })`); await sleep(200);
  await a.repair(); t.ok(path.dirname(await a.ev('state.lastOutput')) === folder, 'the first copy is in the usual folder');
  await a.ev(`document.getElementById('settingsBtn').click(); document.getElementById('resetSettings').click()`); await sleep(200);
  await a.ev(`[...document.querySelectorAll('.modal-back:not(.hidden) button')].filter(b => b.textContent.trim() === 'Reset').pop().click()`); await sleep(400);
  await a.ev(`document.getElementById('closeSettings').click(); document.getElementById('againBtn').click()`); await sleep(150);
  await a.repair(); t.ok(path.dirname(await a.ev('state.lastOutput')) === path.dirname(f), 'after Reset, the next copy is next to the original: ' + await a.ev('state.lastOutput'));
});

check('save-folder-missing', async t => {
  const gone = path.join(fx.DIR, 'run', 'unplugged-' + Date.now(), 'Repaired videos');
  const a = await launch({ settings: { outputFolder: gone } }); t.app = a;
  const f = fx.fresh('holes', null, 'Ferry crossing.mkv');
  await a.open(f);
  const notice = await a.ev(`document.getElementById('notice').classList.contains('hidden') ? '' : document.getElementById('noticeText').textContent`);
  t.ok(/usual save folder .* isn’t available right now/.test(notice) && notice.includes(gone), 'says the usual save folder is not there: "' + notice + '"');
  t.ok(path.dirname(await a.ev('state.output')) === path.dirname(f), 'the copy goes next to the original instead');
  await a.shot('41-save-folder-missing');
  await a.repair();
  t.ok(await a.ev(visible('#resultCard')) && fs.existsSync(await a.ev('state.output')), 'the repair works');
  await a.ev(`document.getElementById('optTrim').click()`); await sleep(400);   // saves the settings file
  t.ok(!fs.existsSync(path.join(a.ud, 'settings.json.tmp')) && (s => s.outputFolder === gone && s.trim === false)(JSON.parse(fs.readFileSync(path.join(a.ud, 'settings.json'), 'utf8'))),
    'settings are saved whole, with no temporary file left, and the usual folder is kept for next time');
});

check('tips-and-advanced', async t => {
  const a = await launch(); t.app = a;
  await a.open(fx.fresh('holes', null, 'Harbour interview - camera A.mkv'));
  const text = await a.text();
  t.ok(!/Safe: the original is not touched|More footage survives|Sample clip|Technical log/.test(text), 'explanations, the sample clip and the log are out of the way');
  t.ok(!(await a.ev(`document.getElementById('advancedFold').open`)) && await a.ev(`!!document.querySelector('#advancedFold #refLabel') && !!document.querySelector('#advancedFold #log')`), 'Advanced is closed and holds the sample clip and the technical log');
  const p = await a.ev(`(() => { const r = document.querySelector('label.mode').getBoundingClientRect(); return { x: r.left + 60, y: r.top + r.height / 2 }; })()`);
  await a.move(p.x, p.y); await sleep(700);
  t.ok(/Safe: the original is not touched/.test(await a.ev(`document.getElementById('tip').classList.contains('hidden') ? '' : document.getElementById('tip').textContent`)), 'pointing at a choice shows its explanation');
  await a.shot('36-explanation-on-hover');
  await a.move(5, 300); await sleep(200);
  t.ok(await a.ev(`document.getElementById('tip').classList.contains('hidden')`), 'the explanation goes away again');
  await a.ev(`document.getElementById('advancedFold').open = true`); await sleep(150);
  await a.shot('37-advanced-open');
  t.ok(await a.ev(`state.report.spaceNeeded < state.report.size`), 'the space needed is less than the damaged file when parts are missing');
  const b = await launch(); t.app2 = b;
  await b.open(fx.fresh('mp4-noindex', null, 'Drone flight over the coast.mp4'));
  t.ok(await b.ev(`document.getElementById('advancedFold').open`) && /needed for this file/.test(await b.text()), 'when a sample clip is needed, Advanced opens by itself');
});

check('side-panel', async t => {
  const a = await launch(); t.app = a;
  await a.open(fx.fresh('holes', null, 'Harbour interview - camera A.mkv'));
  const panel = await a.ev(`document.getElementById('panel').innerText`);
  t.ok(/^Repair settings/.test(panel.trim()), 'the panel has its title');
  t.ok(['Repair mode', 'Create repaired copy', 'Repair in place', 'Output file', 'Change…', 'Recovery options', 'Advanced'].every(w => panel.includes(w)), 'headings and choices as in the agreed design');
  t.ok(await a.ev(`document.querySelector('#progLine .sdot.good') && /Ready to repair/.test(document.getElementById('progLine').textContent)`), 'status says "Ready to repair" with a green dot');
  t.ok(await a.ev(`(() => { const m = document.querySelectorAll('label.mode'); return m[1].getBoundingClientRect().top - m[0].getBoundingClientRect().bottom <= 0; })()`), 'the two repair modes are one joined box');
  t.ok(await a.ev(`(() => { const d = document.querySelector('.out-dir').getBoundingClientRect(), b = document.getElementById('changeOut').getBoundingClientRect(); return Math.abs((d.top + d.bottom) / 2 - (b.top + b.bottom) / 2) < 8 && /…/.test(document.querySelector('.out-dir').textContent); })()`), 'the shortened folder sits beside "Change…"');
  t.ok(await a.ev(`innerHeight - document.getElementById('mainBtn').getBoundingClientRect().bottom < 24`), 'the Repair button is pinned to the bottom of the panel');
  await a.shot('38-side-panel');
  await a.ev(`document.getElementById('advancedFold').open = true`); await sleep(200);
  await a.shot('39-side-panel-advanced');
  await a.repair();
  t.ok(/^Repaired video/.test((await a.ev(`document.getElementById('panel').innerText`)).trim()), 'after a repair the panel is titled "Repaired video"');
  await a.shot('40-side-panel-repaired');
});

check('scaling-and-maximized', async t => {
  // a 1080p laptop at 150% Windows scaling has 1280×672 of usable room
  const a = await launch({ w: 1280, h: 672, scale: 1.5 }); t.app = a;
  await a.open(fx.fresh('holes', null, 'Harbour interview - camera A.mkv'));
  t.ok(await a.ev(`devicePixelRatio === 1.5`), 'running at 150% scaling');
  t.ok(await a.ev(`document.documentElement.scrollWidth <= innerWidth`) && await a.ev(visible('#mainBtn')), 'nothing cut off; Repair button in view');
  t.ok(await a.ev(`document.getElementById('modes').getBoundingClientRect().top < innerHeight - 120`), 'the repair choices start on the first screen of the side panel');
  await a.shot('22-scaling-150-percent-laptop');
  const b = await launch({ w: 1920, h: 1040 }); t.app2 = b;
  await b.open(fx.fresh('hdrlost', null, 'Harbour interview - camera B.mkv'));
  t.ok(await b.ev(`document.querySelector('.workspace').scrollHeight <= document.querySelector('.workspace').clientHeight + 2`), 'maximized: everything fits without scrolling');
  await b.shot('19-maximized-1920x1040');
});

check('keyboard-and-dialogs', async t => {
  const a = await launch(); t.app = a;
  await a.open(fx.fresh('holes', null, 'Harbour interview - camera A.mkv'));
  await a.key(',', 188, 2);                                   // Ctrl+,
  t.ok(await a.ev(visible('#settingsModal')), 'Ctrl+, opens Settings');
  t.ok(await a.ev(`!!document.activeElement.closest('#settingsModal')`), 'the keyboard moves into the dialog');
  let inside = true;
  for (let i = 0; i < 9; i++) { await a.key('Tab', 9); inside = inside && await a.ev(`!!document.activeElement.closest('#settingsModal')`); }
  t.ok(inside, 'Tab stays inside the dialog');
  await a.shot('13-settings-keyboard');
  await a.key('Escape', 27);
  t.ok(!(await a.ev(visible('#settingsModal'))), 'Escape closes it');
  await a.ev(`document.getElementById('settingsBtn').focus(); document.getElementById('settingsBtn').click()`); await sleep(100); await a.key('Escape', 27);
  t.ok(await a.ev(`document.activeElement.id === 'settingsBtn'`), 'the keyboard returns to the button that opened it');
  const small = await a.ev(`[...document.querySelectorAll('button, summary, label.check, label.mode')].filter(e => e.getClientRects().length && e.getBoundingClientRect().height < 28).map(e => (e.id || e.textContent.trim().slice(0, 20)) + ' ' + Math.round(e.getBoundingClientRect().height))`);
  t.ok(!small.length, 'every clickable thing is at least 28 pixels high: ' + small.join(', '));
  t.ok(await a.ev(`document.querySelectorAll('[role=status]').length >= 1`), 'results are announced to screen readers');
});

check('mouse', async t => {
  const a = await launch(); t.app = a;
  await a.open(fx.fresh('holes', null, 'Harbour interview - camera A.mkv'));
  const p = await a.ev(`(() => { const c = document.getElementById('healthMap').getBoundingClientRect(); const g = state.report.gaps[0]; return { x: c.left + c.width * (g.start + g.end) / 2 / state.report.size, y: c.top + c.height / 2 }; })()`);
  await a.move(p.x, p.y); await sleep(200);
  t.ok(/Hole about \d+% into the file · .* missing/.test(await a.ev(`document.getElementById('mapTip').classList.contains('hidden') ? '' : document.getElementById('mapTip').textContent`)), 'pointing at a hole says where it is');
  await a.shot('24-pointing-at-a-hole');
  await a.move(5, 300);
  await a.ev(`document.getElementById('fileName').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 100 }))`); await sleep(150);
  t.ok(await a.ev(visible('#ctxMenu')) && /Copy path/.test(await a.ev(`document.getElementById('ctxMenu').innerText`)), 'right-click on the file name offers "Copy path"');
  await a.key('Escape', 27);
  t.ok(!(await a.ev(visible('#ctxMenu'))), 'Escape closes the menu');
  await a.ev(`document.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true }))`); await sleep(150);
  t.ok(await a.ev(visible('#dropOver')) && /Drop to open this video/.test(await a.text()), 'dragging a file over an open video shows where to drop');
  await a.shot('14-dragging-a-file-over');
  await a.ev(`document.dispatchEvent(new DragEvent('dragleave', { bubbles: true, cancelable: true }))`);
  const sizes = await a.ev(`(() => { const s = new Set(); const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode())) { if (!n.textContent.trim() || !n.parentElement.getClientRects().length) continue; s.add(parseFloat(getComputedStyle(n.parentElement).fontSize)); } return [...s].sort((x, y) => x - y); })()`);
  t.ok(sizes.every(x => [11, 12, 13, 14, 16, 17, 20].includes(x)) && sizes[0] >= 11, 'text sizes come from the small defined set: ' + sizes.join(', '));
});

/** Asks the app's window to close the way the X button does (a WM_CLOSE message), without touching focus. */
function pressWindowClose(pid) {
  const ps1 = path.join(fx.DIR, 'ui-close-window.ps1');
  fs.writeFileSync(ps1, [
    'param([uint32]$ProcId)',
    'Add-Type @"',
    'using System; using System.Text; using System.Runtime.InteropServices;',
    'public class VRClose { public delegate bool EP(IntPtr h, IntPtr l);',
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EP cb, IntPtr l);',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
    '  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);',
    '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);',
    '  public static int For(uint pid) { int n = 0; EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p);',
    '    if (p == pid && IsWindowVisible(h)) { var sb = new StringBuilder(64); GetClassName(h, sb, 64); if (sb.ToString() == "Chrome_WidgetWin_1") { PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero); n++; } }',
    '    return true; }, IntPtr.Zero); return n; } }',
    '"@',
    '[VRClose]::For($ProcId)',
  ].join('\r\n'));
  const r = require('child_process').spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, String(pid)], { windowsHide: true, encoding: 'utf8' });
  return parseInt(r.stdout, 10) || 0;
}

const savedSettings = a => { try { return JSON.parse(fs.readFileSync(path.join(a.ud, 'settings.json'), 'utf8')); } catch (_) { return {}; } };

check('first-run-tour', async t => {
  const a = await launch({ settings: null }); t.app = a;         // no settings file: a fresh install
  await a.waitFor(visible('#tourCard'), 8000, 'the tour to appear');
  t.ok(/Start here/.test(await a.ev(`document.getElementById('tourText').textContent`)) && /1 of 3/.test(await a.text()), 'the tour starts at the drop area, step 1 of 3');
  t.ok(!(await a.ev(visible('#newsModal'))), '"What’s new" does not show on a fresh install');
  t.ok(await a.ev(visible('#tourSkip')) && await a.ev(`document.getElementById('tourBack').disabled`), 'Skip is there; Back is off on the first step');
  await a.shot('25-tour-step-1');
  await a.ev(`document.getElementById('tourNext').click()`); await sleep(300);
  t.ok(/Settings/.test(await a.ev(`document.getElementById('tourText').textContent`)), 'step 2 points at Settings');
  await a.shot('26-tour-step-2');
  await a.ev(`document.getElementById('tourNext').click()`); await sleep(250);
  t.ok(/Done/.test(await a.ev(`document.getElementById('tourNext').textContent`)), 'the last step says Done');
  await a.ev(`document.getElementById('tourNext').click()`); await sleep(400);
  t.ok(!(await a.ev(visible('#tourCard'))), 'the tour closes');
  t.ok(savedSettings(a).tourDone === true && savedSettings(a).lastSeenVersion === VERSION, 'it is remembered as seen');
  await a.open(fx.fresh('holes', null, 'Harbour interview - camera A.mkv'));
  await a.waitFor(visible('#tourCard'), 8000, 'the second half of the tour');
  t.ok(/verdict/.test(await a.ev(`document.getElementById('tourText').textContent`)), 'the first checked file gets the second half (verdict, strip, mode, Repair)');
  await sleep(350);
  t.ok(await a.ev(`(() => { const r = document.getElementById('tourRing').getBoundingClientRect(), s = document.getElementById('summaryCard').getBoundingClientRect(); return Math.abs(r.left - (s.left - 6)) < 3 && Math.abs(r.top - (s.top - 6)) < 3; })()`), 'the highlight sits on the verdict');
  await a.shot('27-tour-on-a-file');
  await a.key('Escape', 27); await sleep(400);
  t.ok(!(await a.ev(visible('#tourCard'))) && savedSettings(a).tourFileDone === true, 'Escape closes it for good');
  t.ok(await a.ev(`!document.getElementById('main').inert`), 'the app is usable again after the tour');
});

check('whats-new-after-update', async t => {
  const a = await launch({ settings: { lastSeenVersion: '3.1.1' } }); t.app = a;
  await a.waitFor(visible('#newsModal'), 8000, '"What’s new" to appear');
  t.ok((await a.ev(`document.getElementById('newsTitle').textContent`)).includes('What’s new in VideoRescue ' + VERSION), 'titled with the new version');
  const n = await a.ev(`document.querySelectorAll('#newsList li').length`);
  t.ok(n >= 1 && n <= 5, 'one to five items (' + n + ')');
  t.ok(!(await a.ev(visible('#tourCard'))), 'no tour after an update');
  await a.shot('28-whats-new');
  await a.ev(`document.getElementById('newsOk').click()`); await sleep(300);
  t.ok(savedSettings(a).lastSeenVersion === VERSION, 'shown once per version');
});

check('about-and-updates', async t => {
  const feed = path.join(fx.DIR, 'ui-update-feed.json');
  fs.writeFileSync(feed, JSON.stringify({ tag_name: 'v9.9.9', body: '- Faster checks: big files are checked in half the time.\n- Batch repair: drop several videos at once.' }));
  const a = await launch({ env: { VR_REPO: 'https://github.com/example/videorescue', VR_UPDATE_FEED: feed } }); t.app = a;
  await a.waitFor(visible('#updPill'), 9000, 'the update notice in the title bar');
  await a.ev(`document.getElementById('helpBtn').click()`); await sleep(250);
  const text = await a.text();
  t.ok(/About VideoRescue/.test(text) && text.includes('Version ' + VERSION), 'About shows the name and version');
  t.ok(/Created by Ali Chehade Farhat/.test(text), 'credit line is there');
  t.ok(/Version 9\.9\.9 is available/.test(text) && await a.ev(visible('#updGet')) && await a.ev(visible('#updNotes')), 'an available update is offered with "See what’s new" and "Get the update"');
  t.ok(await a.ev(visible('#aboutRepo')) && await a.ev(visible('#aboutTour')) && await a.ev(visible('#aboutNews')), 'GitHub page, tour and what’s new are reachable');
  t.ok(/This portable copy doesn’t update itself/.test(text) && !(await a.ev(visible('#updRestart'))), 'the portable copy says it doesn’t update itself and offers no restart');
  await a.shot('29-about-update-available');
  await a.ev(`document.getElementById('updNotes').click()`); await sleep(250);
  t.ok(/What’s new in VideoRescue 9\.9\.9/.test(await a.text()) && /Batch repair/.test(await a.text()), 'the update’s notes are shown before updating');
  await a.key('Escape', 27); await a.key('Escape', 27);
  // without a GitHub page yet: honest status, no dead link
  const b = await launch(); t.app2 = b;
  await b.key('F1', 112); await sleep(250);
  t.ok(await b.ev(visible('#aboutModal')), 'F1 opens About');
  t.ok(/Update checks start with the first public release/.test(await b.text()) && !(await b.ev(visible('#aboutRepoRow'))) && await b.ev(`document.getElementById('updCheck').disabled`), 'before the first release it says so, and shows no dead link');
  await b.shot('30-about');
  b.close();
  // nothing newer: says so, and still says this copy doesn't update itself
  fs.writeFileSync(feed, JSON.stringify({ tag_name: 'v' + VERSION, body: '' }));
  const c = await launch({ env: { VR_REPO: 'https://github.com/example/videorescue', VR_UPDATE_FEED: feed } }); t.app2 = c;
  await c.ev(`document.getElementById('helpBtn').click()`);
  await c.waitFor(`/up to date/.test(document.getElementById('updStatus').textContent)`, 9000, '"up to date"');
  t.ok(/VideoRescue is up to date\. This portable copy doesn’t update itself/.test(await c.text()) && !(await c.ev(visible('#updPill'))), 'up to date: says so, with no update notice');
});

check('self-update', async t => {
  const feed = path.join(fx.DIR, 'ui-update-feed-installed.json');
  fs.writeFileSync(feed, JSON.stringify({ tag_name: 'v9.9.9', body: '## What’s new\n\n- **Faster checks:** big files are checked in half the time.\n- Batch repair: drop several videos at once.\n\n## Download\n\n- VideoRescue-Setup.exe' }));
  const a = await launch({ env: { VR_REPO: 'https://github.com/example/videorescue', VR_UPDATE_FEED: feed, VR_UPDATE_KIND: 'installed' } }); t.app = a;
  await a.ev(`document.getElementById('helpBtn').click()`);
  await a.waitFor(`/Downloading version 9\\.9\\.9… \\d+%/.test(document.getElementById('updStatus').textContent)`, 9000, 'the download to show its progress');
  t.ok(await a.ev(`document.getElementById('updCheck').disabled`) && !(await a.ev(visible('#updRestart'))), 'while downloading: no second check, no restart yet');
  await a.waitFor(visible('#updRestart'), 6000, '"Restart to update"');
  const text = await a.text();
  t.ok(/Version 9\.9\.9 is ready\. Restart VideoRescue to finish updating\./.test(text), 'says the update is ready');
  t.ok(await a.ev(visible('#updNotes')) && !(await a.ev(visible('#updGet'))) && !(await a.ev(visible('#updCheck'))), '"See what’s new" sits next to "Restart to update"');
  t.ok(await a.ev(visible('#updPill')) && /Update ready/.test(await a.ev(`document.getElementById('updPill').textContent`)), 'the title bar says an update is ready');
  t.ok(!/portable/.test(text), 'an installed copy never calls itself portable');
  await a.shot('36-about-update-ready');
  await a.ev(`document.getElementById('updNotes').click()`); await sleep(250);
  const news = await a.ev(`[...document.querySelectorAll('#newsList li')].map(li => li.textContent).join(' | ')`);
  t.ok(/What’s new in VideoRescue 9\.9\.9/.test(await a.text()) && news === 'Faster checks: big files are checked in half the time. | Batch repair: drop several videos at once.', 'the update’s notes are shown before updating, without the download list: ' + news);
  await a.ev(`document.getElementById('newsOk').click()`); await sleep(200);
  // a repair is running: restarting waits
  await a.ev(`state.busy = true; vr.setBusy(true); document.getElementById('updRestart').click()`); await sleep(300);
  t.ok(await a.ev(visible('#askModal')) && /still working/.test(await a.text()) && a.proc.exitCode === null, 'while a repair runs, "Restart to update" explains and does not close the app');
  await a.ev(`document.getElementById('askOk').click(); state.busy = false; vr.setBusy(false)`); await sleep(300);
  const exited = new Promise(r => a.proc.once('exit', () => r(true)));
  await a.ev(`document.getElementById('updRestart').click()`).catch(() => {});
  t.ok(await Promise.race([exited, sleep(9000).then(() => false)]), '"Restart to update" closes the app to install');
});

// Contrast of every visible piece of text against what is behind it (WCAG AA: 4.5, or 3 for large text).
const CONTRAST = `(() => {
  const parse = c => { let m = /rgba?\\(([^)]+)\\)/.exec(c); if (m) { const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p[3] == null ? 1 : p[3]]; }
    m = /color\\(srgb ([^)]+)\\)/.exec(c); if (m) { const p = m[1].split(/[ /]+/).filter(Boolean).map(Number); return [p[0] * 255, p[1] * 255, p[2] * 255, p[3] == null ? 1 : p[3]]; } return [0, 0, 0, 0]; };
  const over = (f, b) => [0, 1, 2].map(i => f[i] * f[3] + b[i] * (1 - f[3])).concat(1);
  const bgOf = el => { const stack = []; for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c[3] > 0) stack.push(c); if (c[3] >= 1) break; } let b = parse(getComputedStyle(document.body).backgroundColor); for (const c of stack.reverse()) b = over(c, b); return b; };
  const lum = c => { const [r, g, b] = c.slice(0, 3).map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b; };
  const bad = []; const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n;
  while ((n = w.nextNode())) { const el = n.parentElement, txt = n.textContent.trim(); if (!txt || !el.getClientRects().length) continue;
    if (el.closest(':disabled, .disabled, .preview, .filmstrip, [inert]') || el.closest('.sr-only')) continue;
    const cs = getComputedStyle(el); const bg = bgOf(el); const fg = over(parse(cs.color), bg); const a = lum(fg), b = lum(bg);
    const ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05); const size = parseFloat(cs.fontSize); const need = size >= 24 || (size >= 18.66 && +cs.fontWeight >= 600) ? 3 : 4.5;
    if (ratio < need - 0.05) bad.push(txt.slice(0, 24) + ' ' + ratio.toFixed(2)); }
  return [...new Set(bad)]; })()`;

for (const theme of ['dark', 'light']) check('contrast-' + theme, async t => {
  const a = await launch({ theme }); t.app = a;
  t.ok(await a.ev(`matchMedia('(prefers-color-scheme: ${theme})').matches`), 'the app is in ' + theme + ' mode');
  let bad = await a.ev(CONTRAST); t.ok(!bad.length, 'first screen text is readable: ' + bad.join(' | '));
  if (theme === 'light') await a.shot('31-light-first-screen');
  await a.open(fx.fresh('holes', null, 'Harbour interview - camera A.mkv'));
  await a.ev(`document.querySelectorAll('details').forEach(d => d.open = true)`); await sleep(150);
  bad = await a.ev(CONTRAST); t.ok(!bad.length, 'checked-file text is readable: ' + bad.join(' | '));
  await a.ev(`document.querySelectorAll('details').forEach(d => d.open = false)`);
  if (theme === 'light') await a.shot('32-light-file-checked');
  await a.repair();
  bad = await a.ev(CONTRAST); t.ok(!bad.length, 'result text is readable: ' + bad.join(' | '));
  if (theme === 'light') await a.shot('33-light-repaired');
  await a.ev(`document.getElementById('settingsBtn').click()`); await sleep(150);
  bad = await a.ev(CONTRAST); t.ok(!bad.length, 'Settings text is readable: ' + bad.join(' | '));
  if (theme === 'light') await a.shot('34-light-settings');
});

check('close-while-working', async t => {
  const a = await launch(); t.app = a;
  await a.open(fx.fresh('holes', null, 'Harbour interview - camera A.mkv'));
  await a.ev(`state.phase = 'repair'; vr.setBusy(true)`); await sleep(250);
  t.ok(pressWindowClose(a.proc.pid) >= 1, 'the window received the close request');   // as if the X were pressed mid-repair
  await a.waitFor(visible('#askModal'), 6000, 'the app’s own question');
  const text = await a.text();
  t.ok(/A repair is still running/.test(text) && /Keep working/.test(text) && /Stop and close/.test(text), 'asks in the app’s own dialog');
  t.ok(await a.ev(`document.activeElement.id === 'askCancel'`), '"Keep working" has the keyboard');
  await a.shot('35-close-while-working');
  await a.ev(`document.getElementById('askCancel').click()`); await sleep(400);
  t.ok(a.proc.exitCode === null, '"Keep working" keeps the window open');
  pressWindowClose(a.proc.pid); await a.waitFor(visible('#askModal'), 6000);
  const exited = new Promise(r => a.proc.once('exit', () => r(true)));
  await a.ev(`vr.setBusy(false); document.getElementById('askOk').click()`).catch(() => {});
  t.ok(await Promise.race([exited, sleep(9000).then(() => false)]), '"Stop and close" closes the app');
});

// ---------------------------------------------------------------- runner
async function main() {
  if (!fs.existsSync(EXE)) { console.error(BUILT ? 'No built app in release/win-unpacked. Run "npm run dist" first.' : 'VideoRescue.exe not found next to tests/'); process.exit(2); }
  markBuilt(true);
  fx.build();
  const fgLog = path.join(fx.DIR, 'ui-foreground.log'); fs.writeFileSync(fgLog, '');
  const ps = `Add-Type 'using System;using System.Runtime.InteropServices;public class FG{[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);}';while($true){$p=0;[void][FG]::GetWindowThreadProcessId([FG]::GetForegroundWindow(),[ref]$p);Add-Content -Path '${fgLog}' -Value $p;Start-Sleep -Milliseconds 200}`;
  const watcher = spawn('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { stdio: 'ignore', windowsHide: true });
  const todo = checks.filter(c => !ONLY || c.name.includes(ONLY));
  let failed = 0;
  const runOne = async c => {
    const t = { fails: [], ok(cond, msg) { if (!cond) t.fails.push(msg); } };
    const t0 = Date.now();
    try { await Promise.race([c.fn(t), sleep(150000).then(() => { throw new Error('took longer than 150 s'); })]); } catch (e) { t.fails.push('stopped: ' + e.message); }
    if (t.app) t.app.close(); if (t.app2) t.app2.close();
    if (t.fails.length) failed++;
    console.log(`${t.fails.length ? 'FAIL' : 'ok  '}  ${c.name}  (${((Date.now() - t0) / 1000).toFixed(0)} s)${t.fails.map(f => '\n        ✗ ' + f).join('')}`);
  };
  const queue = todo.slice();
  const worker = async () => { while (queue.length) await runOne(queue.shift()); };
  await Promise.all([worker(), worker(), worker()]);
  await sleep(300); const gone = new Promise(r => { watcher.once('exit', r); setTimeout(r, 3000); }); watcher.kill(); await gone; markBuilt(false);   // its log stays locked until it has ended
  const seen = new Set(fs.readFileSync(fgLog, 'utf8').split(/\r?\n/).filter(Boolean).map(Number));
  const front = pids.filter(p => seen.has(p));
  if (front.length) { failed++; console.log('FAIL  quiet: a test window came to the front (' + front.join(', ') + ')'); } else console.log(`ok    quiet: no test window came to the front (${seen.size ? 'watched' : 'not watched'})`);
  try { fs.rmSync(path.join(fx.DIR, 'ui-profiles'), { recursive: true, force: true }); fs.rmSync(path.join(fx.DIR, 'run'), { recursive: true, force: true }); } catch (_) { /* in use; next run clears it */ }
  console.log(`\n${todo.length - Math.min(failed, todo.length)} of ${todo.length} UI checks passed${failed ? ', ' + failed + ' failed' : ''} on ${BUILT ? 'the built app' : 'the loose working copy'}. Screenshots: ${SHOTS}`);
  process.exit(failed ? 1 : 0);
}
// tools/readme-shots.cjs borrows launch() to drive the app the same quiet way
if (require.main === module) main(); else module.exports = { launch, markBuilt, EXE, BUILT, sleep, pids };
