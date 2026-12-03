'use strict';
/* Updates the user can see. One state object is kept here, pushed to the page ('update-state') and shown in About.

   kind 'installed'  the copy the installer put on this PC (it has the update address and its uninstaller next to it): electron-updater checks on start, downloads in the
                     background, and "Restart to update" installs.
   kind 'portable'   the portable exe, or a loose copy of the app folder: it only looks at the latest GitHub release
                     and offers the download page. It says that it doesn't update itself.

   state: 'unset' (no GitHub page known) | 'idle' | 'checking' | 'latest' | 'available' (portable only)
        | 'downloading' (+ percent) | 'ready' | 'error'.   version, notes (up to five plain lines) and url ride along.

   Quiet test runs never touch the network: VR_UPDATE_FEED is a local file standing in for the latest GitHub release,
   and VR_UPDATE_KIND=installed plays the download through to "ready". VR_UPDATE_KIND=real (tools/update-e2e.cjs) runs the
   real updater in a quiet copy: it downloads and installs for real, but does not open the app again afterwards. */
const fs = require('fs');
const path = require('path');

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', mdash: '—', ndash: '–' };
const decode = s => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] !== '#') return e.toLowerCase() in ENTITIES ? ENTITIES[e.toLowerCase()] : m;
  const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
});
/** The first list of a release's notes as plain lines ("Name: what it does"), at most five.
    GitHub hands electron-updater HTML; its own API hands back the Markdown as written. */
function noteItems(notes) {
  const s = Array.isArray(notes) ? notes.map(n => (n && n.note) || '').join('\n') : String(notes || '');
  let items = [];
  const ul = /<ul[^>]*>([\s\S]*?)<\/ul>/i.exec(s);
  if (ul) items = [...ul[1].matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map(m => m[1]);
  else {
    for (const line of s.split(/\r?\n/)) {
      const m = /^\s*[-*]\s+(.*)$/.exec(line);
      if (m) items.push(m[1]); else if (items.length && line.trim()) break;      // the first list only
    }
  }
  return items.map(t => decode(t.replace(/<[^>]+>/g, '')).replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 5);
}
const newer = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };

/** o: { app, ipcMain, net, getWin, repoUrl, quiet, isBusy } */
function setUpUpdates(o) {
  const { app, ipcMain, net, getWin, repoUrl, quiet, isBusy } = o;
  const portable = !!process.env.PORTABLE_EXECUTABLE_FILE;
  const hasFeed = (() => { try { return fs.statSync(path.join(process.resourcesPath || '', 'app-update.yml')).isFile(); } catch (_) { return false; } })();
  const real = quiet && process.env.VR_UPDATE_KIND === 'real';
  const installed = hasFeed && !portable && (() => { try { return fs.readdirSync(path.dirname(process.execPath)).some(n => /^Uninstall .+\.exe$/i.test(n)); } catch (_) { return false; } })();
  let kind = quiet ? (real || process.env.VR_UPDATE_KIND === 'installed' ? 'installed' : 'portable') : (app.isPackaged && installed ? 'installed' : 'portable');
  let update = { state: repoUrl() ? 'idle' : 'unset', kind };
  let autoUpdater = null, playing = false;

  const set = next => { update = { kind, ...next }; const w = getWin(); if (w && !w.isDestroyed()) w.webContents.send('update-state', update); return update; };
  const fromWindow = e => { const w = getWin(); return !!w && e.sender === w.webContents; };

  /** What the latest GitHub release is (no download). */
  async function latestRelease() {
    if (quiet) return process.env.VR_UPDATE_FEED ? JSON.parse(fs.readFileSync(process.env.VR_UPDATE_FEED, 'utf8')) : null;
    const res = await net.fetch('https://api.github.com/repos/' + repoUrl().replace('https://github.com/', '') + '/releases/latest', { headers: { 'User-Agent': 'VideoRescue', Accept: 'application/vnd.github+json' } });
    if (res.status === 404) return null;                 // no release published yet
    if (!res.ok) throw new Error('GitHub answered ' + res.status);
    return res.json();
  }
  async function lookOnly() {
    set({ state: 'checking' });
    try {
      const rel = await latestRelease();
      if (!rel) return set({ state: 'latest' });
      const version = String(rel.tag_name || '').replace(/^v/, '');
      if (!/^\d+\.\d+\.\d+/.test(version)) return set({ state: 'error' });
      if (!newer(version, app.getVersion())) return set({ state: 'latest' });
      const found = { version, notes: noteItems(rel.body), url: repoUrl() + '/releases/latest' };
      if (kind !== 'installed' || !quiet) return set({ state: 'available', ...found });
      // quiet test run of an installed copy: play the download through, with no network and nothing installed
      playing = true;
      for (const percent of [0, 42, 100]) { set({ state: 'downloading', ...found, percent }); await new Promise(r => setTimeout(r, 350)); }
      playing = false;
      return set({ state: 'ready', ...found });
    } catch (_) { playing = false; return set({ state: 'error' }); }
  }
  function check() {
    if (update.state === 'unset' || update.state === 'checking' || update.state === 'downloading' || update.state === 'ready' || playing) return update;
    if (!autoUpdater) { lookOnly(); return update; }
    set({ state: 'checking' });
    autoUpdater.checkForUpdates().then(r => r && r.downloadPromise && r.downloadPromise.catch(() => {})).catch(() => {});
    return update;
  }

  ipcMain.handle('update-state', e => (fromWindow(e) ? update : null));
  ipcMain.handle('check-updates', e => (fromWindow(e) ? check() : null));
  ipcMain.on('restart-to-update', e => {
    if (!fromWindow(e) || update.state !== 'ready' || isBusy()) return;
    if (!autoUpdater) { app.quit(); return; }            // quiet test run: just close, nothing to install
    autoUpdater.quitAndInstall(true, !real);             // no installer pages, and the app opens again afterwards
  });

  if (kind === 'installed' && (!quiet || real)) {
    try { ({ autoUpdater } = require('electron-updater')); } catch (_) { autoUpdater = null; }
    // the update component is missing (a broken build): say what a portable copy says, never pretend to download
    if (!autoUpdater) { kind = 'portable'; update = { ...update, kind }; }
    if (autoUpdater) {
      const about = info => ({ version: info.version, notes: noteItems(info.releaseNotes), url: repoUrl() + '/releases/tag/v' + info.version });
      autoUpdater.autoDownload = true;
      autoUpdater.autoInstallOnAppQuit = true;           // closing the app normally also finishes a downloaded update
      autoUpdater.on('update-not-available', () => set({ state: 'latest' }));
      autoUpdater.on('update-available', info => set({ state: 'downloading', ...about(info), percent: 0 }));
      autoUpdater.on('download-progress', p => { if (update.state === 'downloading') set({ ...update, percent: Math.max(0, Math.min(100, Math.round(p.percent || 0))) }); });
      autoUpdater.on('update-downloaded', info => set({ state: 'ready', ...about(info) }));
      autoUpdater.on('error', () => { if (update.state !== 'ready') set({ state: 'error', version: update.state === 'downloading' ? update.version : undefined }); });
    }
  }
  if (update.state !== 'unset') {
    setTimeout(check, 2500);                             // once the window is up
    if (!quiet) setInterval(check, 6 * 60 * 60 * 1000).unref();   // and every six hours while the app stays open
  }
  return { kind, state: () => update };
}

module.exports = { setUpUpdates, noteItems, newer };
