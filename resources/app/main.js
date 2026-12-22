'use strict';
// A test run must never put an error box on screen: if start-up fails, exit quietly with a code the test can report.
if (process.env.VR_AUTOTEST) process.on('uncaughtException', e => { try { console.error(e); } catch (_) { /* */ } process.exit(70); });
const { app, BrowserWindow, ipcMain, dialog, shell, utilityProcess, nativeTheme, Notification, net } = require('electron');
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const { setUpUpdates } = require('./updater');

let win = null;
const APP_ID = 'com.alichehade.videorescue';
const VIDEO_EXTS = ['.mkv', '.mp4', '.mov', '.m4v', '.avi', '.ts', '.m2ts', '.mts', '.webm', '.flv', '.mpg', '.mpeg', '.fdmdownload', '.part', '.crdownload'];
/** This program's own file. The portable exe unpacks itself to a temporary folder on every start, so menus and shortcuts must point at the file the person actually has. */
const EXE = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
let pendingOpen = null;
let busy = false, closing = false, pageGone = false;          // a repair/analysis is running; window close was confirmed
const knownPaths = new Set();               // files the page may open / show (videos it was given, repair outputs)
const remember = p => { if (p) knownPaths.add(path.resolve(p).toLowerCase()); };
const isKnown = p => typeof p === 'string' && knownPaths.has(path.resolve(p).toLowerCase());

// ------------------------------------------------------------------ settings (remembered between runs)
const SETTINGS_FILE = () => path.join(app.getPath('userData'), 'settings.json');
const DEFAULTS = { mode: 'rebuild', trim: true, keepBroken: false, gpu: false, outputFolder: '', contextMenu: false, notify: true, bounds: null, lastDir: '' };
let settings = { ...DEFAULTS };
let firstRun = false;                       // a fresh install (the tour shows once; "What's new" does not)
/** Older versions only wrote settings.json after an option or the window changed, so its absence alone doesn't mean "new here". */
function hadEarlierRun() {
  try {
    const dir = app.getPath('userData'), started = Date.now() - process.uptime() * 1000 - 5000;
    return fs.readdirSync(dir).some(n => { try { return fs.statSync(path.join(dir, n)).birthtimeMs < started; } catch (_) { return false; } });
  } catch (_) { return false; }
}
function loadSettings() {
  const read = f => JSON.parse(fs.readFileSync(f, 'utf8'));
  try { settings = { ...DEFAULTS, ...read(SETTINGS_FILE()) }; }
  catch (_) {
    try { settings = { ...DEFAULTS, ...read(SETTINGS_FILE() + '.tmp') }; }      // a save that was cut short: the complete copy
    catch (__) { settings = { ...DEFAULTS }; firstRun = !hadEarlierRun(); }
  }
  // the tour is for fresh installs only: anyone who already has settings from an older version never gets it on their own
  if (settings.tourDone === undefined) { settings.tourDone = !firstRun; settings.tourFileDone = !firstRun; }
  if (firstRun || !fs.existsSync(SETTINGS_FILE())) saveSettings();
}
/** Written to a temporary file and then swapped in, so a crash or power cut mid-save never leaves a half-written settings file. */
function saveSettings() {
  const file = SETTINGS_FILE(), tmp = file + '.tmp', text = JSON.stringify(settings, null, 1);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, text);
    // swap refused (a virus scanner holding the file): plain write; the complete .tmp stays until that worked, and loadSettings() falls back to it
    try { fs.renameSync(tmp, file); } catch (_) { fs.writeFileSync(file, text); try { fs.unlinkSync(tmp); } catch (__) { /* */ } }
  } catch (_) { /* */ }
}

// ------------------------------------------------------------------ Explorer integration (per-user, no admin rights)
function reg(args) { return new Promise(res => execFile('reg', args, { windowsHide: true }, err => res(!err))); }
async function setContextMenu(on) {
  if (process.platform !== 'win32') return { ok: false, reason: 'Windows only' };
  const exe = EXE;
  let ok = true;
  for (const ext of VIDEO_EXTS) {
    const key = `HKCU\\Software\\Classes\\SystemFileAssociations\\${ext}\\shell\\VideoRescue`;
    if (on) {
      ok = (await reg(['add', key, '/ve', '/d', 'Repair with VideoRescue', '/f'])) && ok;
      ok = (await reg(['add', key, '/v', 'Icon', '/d', `"${exe}",0`, '/f'])) && ok;
      ok = (await reg(['add', key + '\\command', '/ve', '/d', `"${exe}" "%1"`, '/f'])) && ok;
    } else await reg(['delete', key, '/f']);
  }
  const appKey = 'HKCU\\Software\\Classes\\Applications\\VideoRescue.exe';
  if (on) {
    await reg(['add', appKey + '\\shell\\open\\command', '/ve', '/d', `"${exe}" "%1"`, '/f']);
    await reg(['add', appKey, '/v', 'FriendlyAppName', '/d', 'VideoRescue', '/f']);
    for (const ext of VIDEO_EXTS) await reg(['add', appKey + '\\SupportedTypes', '/v', ext, '/d', '', '/f']);
  } else await reg(['delete', appKey, '/f']);
  settings.contextMenu = on && ok; settings.contextMenuExe = on ? exe : ''; saveSettings();
  return { ok };
}
/** Notifications on Windows need a Start-menu shortcut that carries the app's AppUserModelID. */
function ensureShortcut() {
  if (process.platform !== 'win32') return;
  try {
    const lnk = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'VideoRescue.lnk');
    if (fs.existsSync(lnk)) {                            // another copy's shortcut (say, the installed one) is left alone
      let cur = null; try { cur = shell.readShortcutLink(lnk); } catch (_) { /* unreadable: replace it */ }
      if (cur && cur.target && cur.target.toLowerCase() !== EXE.toLowerCase() && fs.existsSync(cur.target)) return;
    }
    const opts = { target: EXE, appUserModelId: APP_ID, description: 'Repair damaged video files', icon: EXE, iconIndex: 0 };
    shell.writeShortcutLink(lnk, fs.existsSync(lnk) ? 'update' : 'create', opts);
  } catch (_) { /* */ }
}
function fileFromArgv(argv) {
  for (const a of argv.slice(1).reverse()) {
    if (!a || a.startsWith('-')) continue;
    try { if (fs.statSync(a).isFile() && path.resolve(a) !== path.resolve(process.execPath) && path.resolve(a) !== path.resolve(EXE)) return path.resolve(a); } catch (_) { /* */ }
  }
  return null;
}
function openInWindow(file) {
  if (!file) return;
  if (win && !win.webContents.isLoading()) { win.webContents.send('open-file', file); if (win.isMinimized()) win.restore(); if (!QUIET) win.focus(); }
  else pendingOpen = file;
}
let worker = null;
const pending = new Map();
let seq = 0;

function ffmpegPath() {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [
    path.join(process.resourcesPath || '', 'ffmpeg', exe),
    path.join(__dirname, 'ffmpeg', exe),
    path.join(__dirname, '..', 'ffmpeg', exe),          // run from source (npm start): resources/ffmpeg next to resources/app
  ];
  return candidates.find(p => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }) || '';
}

function startWorker() {
  const env = { ...process.env };
  const ff = ffmpegPath(); if (ff) env.VIDEORESCUE_FFMPEG = ff;
  worker = utilityProcess.fork(path.join(__dirname, 'engine', 'worker.js'), [], { serviceName: 'VideoRescue engine', env, stdio: 'pipe' });
  worker.on('message', msg => {
    if (msg.type === 'event') { if (win) win.webContents.send('engine-event', msg.event); return; }
    const p = pending.get(msg.id); if (!p) return;
    pending.delete(msg.id);
    if (msg.type === 'result') p.resolve(msg.data); else p.reject(new Error(msg.message));
  });
  worker.on('exit', code => {
    for (const p of pending.values()) p.reject(new Error(`Engine stopped unexpectedly (code ${code})`));
    pending.clear(); worker = null;
  });
}

function call(cmd, payload) {
  if (!worker) startWorker();
  const id = ++seq;
  return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); worker.postMessage({ id, cmd, ...payload }); });
}

/* Quiet test runs (VR_AUTOTEST, the screenshot hook below): the window is real, at its real size, and opens behind every other
   window without taking focus; no notification pops up, so nothing jumps in front of Ali's work. It starts see-through and
   click-through until the script named in VR_SEND_TO_BACK has put it at the back (without that script it stays that way). */
const DEV_COPY = !app.isPackaged || fs.existsSync(path.join(path.dirname(process.execPath), 'tests', 'ui.js'));   // installers never ship tests/
const QUIET = DEV_COPY && !!process.env.VR_AUTOTEST;
if (QUIET) { app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion'); app.commandLine.appendSwitch('disable-renderer-backgrounding'); } /* keeps a window behind others drawing */
function showBehind() {
  win.setIgnoreMouseEvents(true); win.showInactive();
  const script = process.env.VR_SEND_TO_BACK, h = win.getNativeWindowHandle();
  if (!script) return;
  const hwnd = String(h.length >= 8 ? h.readBigUInt64LE(0) : h.readUInt32LE(0));
  execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Hwnd', hwnd], { windowsHide: true }, (err, out) => {
    if (err || !/True/.test(out) || !win || win.isDestroyed()) return;
    win.setIgnoreMouseEvents(false); win.setOpacity(1);
  });
}
/* Light or dark follows Windows. VR_THEME is a test-only override (quiet test runs) so screenshots don't depend on this PC's setting. */
const titleBarColors = () => (nativeTheme.shouldUseDarkColors ? { color: '#0d1014', symbolColor: '#c9d1d9', height: 40 } : { color: '#f3f5f7', symbolColor: '#16202a', height: 40 });
function createWindow() {
  nativeTheme.themeSource = QUIET && /^(light|dark)$/.test(process.env.VR_THEME || '') ? process.env.VR_THEME : 'system';
  nativeTheme.on('updated', () => { if (win) { win.setTitleBarOverlay(titleBarColors()); win.setBackgroundColor(titleBarColors().color); } });
  const b = settings.bounds || {};
  win = new BrowserWindow({
    width: +process.env.VR_WIN_W || b.width || 1280, height: +process.env.VR_WIN_H || b.height || 860, x: b.x, y: b.y, minWidth: 980, minHeight: 600,
    backgroundColor: titleBarColors().color, title: 'VideoRescue',
    ...(QUIET ? { show: false, opacity: 0, focusable: !!process.env.VR_SEND_TO_BACK } : {}),
    titleBarStyle: 'hidden', titleBarOverlay: titleBarColors(),
    icon: path.join(__dirname, 'renderer', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, ...(QUIET ? { backgroundThrottling: false } : {}) },
  });
  win.removeMenu();
  // the window only ever shows the app's own page: no navigating away, no new windows (they would get window.vr)
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  if (QUIET) showBehind();
  else if (b.maximized) win.maximize();
  const remember = () => { if (!win || win.isMinimized()) return; settings.bounds = { ...(win.isMaximized() ? settings.bounds || {} : win.getBounds()), maximized: win.isMaximized() }; saveSettings(); };
  win.on('resized', remember); win.on('moved', remember); win.on('maximize', remember); win.on('unmaximize', remember);
  win.webContents.on('did-finish-load', () => { if (pendingOpen) { win.webContents.send('open-file', pendingOpen); pendingOpen = null; } });
  win.on('focus', () => win.flashFrame(false));
  win.on('close', e => {
    if (!busy || closing || pageGone) return;
    e.preventDefault();
    // the question is asked in the app's own dialog (renderer/screens.js); 'close-confirmed' comes back on "Stop and close"
    if (win.isMinimized()) win.restore();
    if (!QUIET) win.focus();
    win.webContents.send('confirm-close');
  });
  win.webContents.on('render-process-gone', () => { pageGone = true; });      // nobody left to answer the close question
  win.on('unresponsive', () => { pageGone = true; });
  win.on('responsive', () => { pageGone = false; });
  win.on('closed', () => { win = null; });
}

const VIDEO_FILTERS = [{ name: 'Video files', extensions: ['mkv', 'mp4', 'mov', 'm4v', 'avi', 'ts', 'm2ts', 'mts', 'webm', 'flv', 'mpg', 'mpeg', 'fdmdownload', 'part', 'crdownload'] }, { name: 'All files', extensions: ['*'] }];

ipcMain.on('close-confirmed', () => {
  if (!win || closing) return;
  closing = true;
  if (worker) worker.postMessage({ cmd: 'cancel' });
  // give the engine a moment to delete the unfinished copy, then close
  const started = Date.now();
  const tick = () => { if (!busy || Date.now() - started > 5000) { if (win) win.close(); } else setTimeout(tick, 100); };
  tick();
});

ipcMain.handle('pick-file', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose a damaged video', properties: ['openFile'], filters: VIDEO_FILTERS });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('pick-reference', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose a sample clip (a healthy video from the same camera or source)', properties: ['openFile'], filters: VIDEO_FILTERS });
  return r.canceled ? null : r.filePaths[0];
});
const CONTAINER_FILTERS = { '.mkv': { name: 'Matroska video', extensions: ['mkv'] }, '.mp4': { name: 'MP4 video', extensions: ['mp4'] }, '.mov': { name: 'QuickTime movie', extensions: ['mov'] } };
const samePath = (a, b) => !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
ipcMain.handle('pick-output', async (_e, suggested, source) => {
  const ext = (path.extname(suggested || '') || '.mkv').toLowerCase();
  const r = await dialog.showSaveDialog(win, { title: 'Save repaired video as', defaultPath: suggested, filters: [CONTAINER_FILTERS[ext] || CONTAINER_FILTERS['.mkv']] });
  if (r.canceled) return null;
  let out = r.filePath;
  if (path.extname(out).toLowerCase() !== ext) out += ext;     // the result's container decides the extension
  // never over the damaged original: the page says so in its own dialog and asks again
  // Windows asked before replacing a file, but only about the name typed there, not one that got its ending here
  return samePath(out, source) ? { sameAsSource: true } : { path: out, replace: out === r.filePath && fs.existsSync(out) };
});
ipcMain.handle('engine', async (_e, cmd, payload) => {
  payload = payload || {};
  if (cmd === 'analyze') remember(payload.file);
  const r = await call(cmd, payload);
  if (cmd === 'repair' && r) remember(r.output);
  return r;
});
ipcMain.handle('get-settings', () => ({ ...settings, platform: process.platform }));
ipcMain.handle('set-settings', (_e, patch) => { settings = { ...settings, ...patch }; saveSettings(); return { ...settings, platform: process.platform }; });
ipcMain.handle('set-context-menu', (_e, on) => setContextMenu(!!on));
ipcMain.handle('pick-folder', async () => { const r = await dialog.showOpenDialog(win, { title: 'Save repaired videos in…', properties: ['openDirectory', 'createDirectory'] }); return r.canceled ? null : r.filePaths[0]; });
function freeNameIn(folder, file) {
  let out = path.join(folder, path.basename(file)), i = 2;
  const { name, ext } = path.parse(out);
  while (fs.existsSync(out)) out = path.join(folder, `${name} (${i++})${ext}`);
  return out;
}
const isFolder = p => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };
/** The usual save folder, if it is there right now (an external drive may be unplugged); otherwise the copy stays next to the original and the page says so. */
ipcMain.handle('adjust-output', (_e, suggested) => (!settings.outputFolder || !suggested || !isFolder(settings.outputFolder) ? suggested : freeNameIn(settings.outputFolder, suggested)));
/** Another drive: a "Repaired videos" folder on it, never the bare drive root. */
ipcMain.handle('output-on-drive', (_e, root, suggested) => {
  const dir = path.join(root, 'Repaired videos');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { return null; }
  return freeNameIn(dir, suggested);
});
/** "Repair again" must not silently replace the previous result. */
ipcMain.handle('free-output', (_e, p) => (p && fs.existsSync(p) ? freeNameIn(path.dirname(p), p) : p));
ipcMain.on('busy', (_e, b) => { busy = !!b; });
ipcMain.on('taskbar', (_e, v, mode) => { if (!win) return; if (v == null || v < 0) win.setProgressBar(-1); else win.setProgressBar(Math.max(0, Math.min(1, v)), { mode: mode || 'normal' }); });
ipcMain.on('notify', (_e, title, body, isError) => {
  if (!win || QUIET) return;
  if (!win.isFocused()) win.flashFrame(true);
  if (!settings.notify || win.isFocused() || !Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: path.join(__dirname, 'renderer', 'icon.png'), silent: false });
  n.on('click', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  n.show();
  if (isError) win.setProgressBar(1, { mode: 'error' });
});
ipcMain.on('cancel', () => { if (worker) worker.postMessage({ cmd: 'cancel' }); });
ipcMain.handle('show-in-folder', (_e, p) => { if (isKnown(p)) shell.showItemInFolder(p); });
ipcMain.handle('open-path', (_e, p) => (isKnown(p) ? shell.openPath(p) : 'Not a file VideoRescue worked on'));
/** The app's GitHub page, from package.json "repository" ("owner/name" or a github.com URL); '' until the repo exists. */
function repoUrl() {
  if (QUIET) return process.env.VR_REPO || '';        // test runs never look at the real GitHub page
  let r = ''; try { r = require('./package.json').repository || ''; } catch (_) { /* */ }
  if (r && typeof r === 'object') r = r.url || '';
  const m = /(?:github\.com[/:])?([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(String(r).trim());
  return m ? 'https://github.com/' + m[1] : '';
}
ipcMain.handle('app-info', () => {
  let ff = ffmpegPath() ? 'bundled' : null;
  if (!ff) { try { if (require('child_process').spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0) ff = 'from PATH'; } catch (_) { /* */ } }
  let changelog = ''; try { changelog = fs.readFileSync(path.join(__dirname, 'CHANGELOG.md'), 'utf8'); } catch (_) { /* */ }
  return { version: app.getVersion(), ffmpeg: ff, changelog, firstRun, repo: repoUrl(), skipIntro: QUIET && !process.env.VR_HOLD };
});
/** Only the app's own GitHub pages are ever opened in the browser. */
ipcMain.handle('open-external', (_e, url) => { const repo = repoUrl(); if (repo && typeof url === 'string' && (url === repo || url.startsWith(repo + '/'))) shell.openExternal(url); });

const primary = QUIET || app.requestSingleInstanceLock();
if (!primary) app.quit();
app.on('second-instance', (_e, argv) => openInWindow(fileFromArgv(argv)));
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);
if (primary) app.whenReady().then(() => {
  loadSettings();
  pendingOpen = fileFromArgv(process.argv);
  startWorker(); createWindow();
  setUpUpdates({ app, ipcMain, net, getWin: () => win, repoUrl, quiet: QUIET, isBusy: () => busy });
  if (settings.notify && !QUIET) ensureShortcut();
  // portable copy MOVED (old exe gone)? keep the right-click entry pointing at this exe.
  // If the old copy still exists, this is just a second copy (or a test build) — leave the menu alone.
  if (!QUIET && settings.contextMenu && settings.contextMenuExe && settings.contextMenuExe !== EXE && !fs.existsSync(settings.contextMenuExe)) setContextMenu(true);
  // switched on for this very copy, but the entries are gone (it was uninstalled and installed again): put them back
  if (process.platform === 'win32' && !QUIET && settings.contextMenu && settings.contextMenuExe === EXE) {
    execFile('reg', ['query', 'HKCU\\Software\\Classes\\SystemFileAssociations\\.mkv\\shell\\VideoRescue\\command'], { windowsHide: true }, err => { if (err) setContextMenu(true); });
  }
  // installed with the right-click option? reflect it in Settings
  if (process.platform === 'win32' && !settings.contextMenu && !QUIET) {
    execFile('reg', ['query', 'HKCU\\Software\\Classes\\SystemFileAssociations\\.mkv\\shell\\VideoRescue\\command'], { windowsHide: true }, (err, out) => {
      if (!err && out && out.toLowerCase().includes(EXE.toLowerCase())) { settings.contextMenu = true; settings.contextMenuExe = EXE; saveSettings(); }
    });
  }
});
app.on('window-all-closed', () => { if (worker) worker.kill(); app.quit(); });

// ---- automated UI test hook (development only): VR_AUTOTEST=<file> VR_SHOTS=<dir>
if (QUIET) {
  app.whenReady().then(() => {
    const shot = async name => { const img = await win.webContents.capturePage(); fs.writeFileSync(path.join(process.env.VR_SHOTS || '.', name + '.png'), img.toPNG()); };
    const js = c => win.webContents.executeJavaScript(c);
    const wait = ms => new Promise(r => setTimeout(r, ms));
    win.webContents.once('did-finish-load', async () => {
      if (process.env.VR_HOLD) return;          // tests/ui.js drives the window itself
      await wait(800); await shot('0-empty');
      if (process.env.VR_REF) await js(`state.reference = ${JSON.stringify(process.env.VR_REF)}; document.getElementById('refName').textContent = 'reference set'`);
      js(`openFile(${JSON.stringify(process.env.VR_AUTOTEST)})`);
      await wait(6000); await shot('1-analyzing');
      while (await js('state.busy')) await wait(1000);
      await wait(500); await shot('2-analyzed');
      if (process.env.VR_SETTINGS) { await js(`document.getElementById('settingsBtn').click()`); await wait(400); await shot('2s-settings'); await js(`document.getElementById('closeSettings').click()`); }
      if (process.env.VR_STOP_AFTER_ANALYZE) { app.quit(); return; }
      await js(`document.querySelector('.workspace').scrollTop = 99999`); await wait(300); await shot('2b-analyzed-scrolled');
      if (process.env.VR_MODE) await js(`document.querySelector('input[name=mode][value=${process.env.VR_MODE}]').click()`);
      await wait(300); await shot('2c-mode');
      js('runRepair()');
      await wait(4000); await shot('3-repairing');
      while (await js('state.busy')) await wait(1000);
      await wait(800); await shot('4-done');
      await js(`document.querySelector('.panel').scrollTop = 99999`); await wait(400); await shot('5-panel-scrolled');
      app.quit();
    });
  });
}
