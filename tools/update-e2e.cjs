#!/usr/bin/env node
/*
 * The real thing, end to end, with nothing on screen: installs an OLD test copy, lets it find, download and
 * install a NEW one from a local server, then removes it again.
 *     node tools/update-e2e.cjs [--keep] [--shots <folder>]
 *
 * It builds two renamed copies ("VideoRescue Install Test", its own app id, so it never touches a real
 * VideoRescue), clicks through the old one's installer on a hidden Windows desktop (saving a picture of each
 * page), starts the installed copy quietly with the real updater (VR_UPDATE_KIND=real), watches About go from
 * "Downloading…" to "ready", presses "Restart to update", and checks that the new version is what ends up
 * installed. Takes about five minutes. It really installs and uninstalls the test copy.
 */
'use strict';
const { spawn, spawnSync, execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const NAME = 'VideoRescue Install Test';
const OLD = '0.0.1', NEW = require('../resources/app/package.json').version;
const PORT = 47615;
const OUT = path.join(ROOT, 'release-test');
const arg = n => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : null; };
const SHOTS = path.resolve(arg('shots') || path.join(os.tmpdir(), 'videorescue-tests', 'installer-shots'));
const INSTALL = path.join(process.env.LOCALAPPDATA, 'Programs', NAME);
const APP_EXE = path.join(INSTALL, NAME + '.exe');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ps = cmd => spawnSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8', windowsHide: true }).stdout.trim();
const installedVersion = () => (fs.existsSync(APP_EXE) ? ps(`(Get-Item '${APP_EXE}').VersionInfo.ProductVersion`) : '');
const running = () => /Install ?Test/i.test(spawnSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true }).stdout);
const menuKey = () => spawnSync('reg', ['query', 'HKCU\\Software\\Classes\\SystemFileAssociations\\.mkv\\shell\\VideoRescue\\command', '/ve'], { encoding: 'utf8', windowsHide: true }).stdout.trim();
const results = [];
const ok = (cond, msg) => { results.push([!!cond, msg]); console.log(`${cond ? 'ok  ' : 'FAIL'}  ${msg}`); };

function build(version) {
  const base = require('../package.json').build;
  const cfg = {
    ...base, productName: NAME, appId: base.appId + '.installtest',
    extraMetadata: { name: 'videorescue-installtest', version },
    directories: { ...base.directories, output: `release-test/${version}` },
    win: { ...base.win, target: [{ target: 'nsis', arch: ['x64'] }] },
    nsis: { ...base.nsis, shortcutName: NAME, artifactName: 'VideoRescue-InstallTest.exe', createDesktopShortcut: false },
    publish: [{ provider: 'generic', url: `http://127.0.0.1:${PORT}/` }],
  };
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, `builder-${version}.json`);
  fs.writeFileSync(file, JSON.stringify(cfg, null, 1));
  console.log(`      building test copy ${version}…`);
  const r = spawnSync('npx', ['electron-builder', '--win', '--publish', 'never', '--config', `release-test/builder-${version}.json`], { cwd: ROOT, encoding: 'utf8', shell: true, windowsHide: true });
  if (r.status !== 0) throw new Error('the test build failed: ' + (r.stdout || '').slice(-1500) + (r.stderr || '').slice(-1500));
}

async function uninstall() {
  const un = path.join(INSTALL, `Uninstall ${NAME}.exe`);
  if (fs.existsSync(un)) { spawnSync(un, ['/S'], { windowsHide: true }); for (let i = 0; i < 150 && fs.existsSync(APP_EXE); i++) await sleep(200); await sleep(1500); }
  for (const d of [INSTALL, path.join(process.env.LOCALAPPDATA, 'videorescue-installtest-updater'), path.join(process.env.APPDATA, NAME)]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* */ } }
}

(async () => {
  const menuBefore = menuKey();
  if (running()) { console.error('A test copy is still running. Close it first.'); process.exit(2); }
  await uninstall();                                     // leftovers of an interrupted run
  fs.rmSync(OUT, { recursive: true, force: true });
  build(OLD); build(NEW);

  // watch what is in front for the whole run
  const fgLog = path.join(os.tmpdir(), 'videorescue-tests', 'e2e-foreground.log'); fs.mkdirSync(path.dirname(fgLog), { recursive: true }); fs.writeFileSync(fgLog, '');
  const watch = spawn('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', `Add-Type 'using System;using System.Runtime.InteropServices;public class FG{[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);}';while($true){$p=0;[void][FG]::GetWindowThreadProcessId([FG]::GetForegroundWindow(),[ref]$p);$n=(Get-Process -Id $p -ErrorAction SilentlyContinue).ProcessName;Add-Content -Path '${fgLog}' -Value $n;Start-Sleep -Milliseconds 200}`], { stdio: 'ignore', windowsHide: true });

  let server, app;
  try {
    // 1. the old copy's installer, clicked through on a hidden desktop
    fs.mkdirSync(SHOTS, { recursive: true });
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'installer-check.ps1'), '-Installer', path.join(OUT, OLD, 'VideoRescue-InstallTest.exe'), '-Out', SHOTS], { encoding: 'utf8', windowsHide: true });
    const seen = r.stdout || '';
    ok(/welcome: .*Welcome to VideoRescue/.test(seen) && /Install/.test(seen), 'installer: welcome page with VideoRescue’s own words and an Install button');
    ok(!/all users|Only for me|Anyone who uses/i.test(seen), 'installer: no "for me / all users" question');
    ok(/finish: .*VideoRescue is ready/.test(seen) && /Open VideoRescue/.test(seen), 'installer: finish page offers "Open VideoRescue"');
    ok(/closed/.test(seen) && installedVersion().startsWith(OLD), `installer: installed version ${OLD} (found "${installedVersion()}")`);
    if (!fs.existsSync(APP_EXE)) throw new Error('the test copy was not installed:\n' + seen + (r.stderr || ''));

    // 2. a local "GitHub" with the new version
    const dir = path.join(OUT, NEW);
    server = http.createServer((req, res) => {
      const f = path.join(dir, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, ''));
      if (!f.startsWith(dir) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); res.end(); return; }
      const size = fs.statSync(f).size, m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      if (m) { const a = +m[1], b = m[2] ? +m[2] : size - 1; res.writeHead(206, { 'Content-Range': `bytes ${a}-${b}/${size}`, 'Content-Length': b - a + 1, 'Accept-Ranges': 'bytes' }); fs.createReadStream(f, { start: a, end: b }).pipe(res); }
      else { res.writeHead(200, { 'Content-Length': size, 'Accept-Ranges': 'bytes' }); fs.createReadStream(f).pipe(res); }
    }).listen(PORT, '127.0.0.1');

    // 3. the installed old copy, started quietly, with the real updater
    fs.mkdirSync(path.join(INSTALL, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(INSTALL, 'tests', 'ui.js'), '// test marker, see tools/update-e2e.cjs\n');
    const ui = require('../tests/ui.js');
    app = await ui.launch({ exe: APP_EXE, settings: { lastSeenVersion: OLD }, env: { VR_UPDATE_KIND: 'real', VR_REPO: 'https://github.com/example/videorescue' } });
    await app.ev(`document.getElementById('helpBtn').click()`);
    ok((await app.text()).includes('Version ' + OLD), `the installed copy runs and says it is version ${OLD}`);
    const states = [];
    for (const t0 = Date.now(); Date.now() - t0 < 240000;) {
      const s = await app.ev(`document.getElementById('updStatus').textContent`);
      if (states[states.length - 1] !== s) states.push(s);
      if (/is ready|Couldn’t/.test(s)) break;
      await sleep(150);
    }
    console.log('      About said: ' + states.map(s => s.replace(/(\d+)%/, 'n%')).filter((s, i, a) => a.indexOf(s) === i).join('  →  '));
    ok(states.some(s => /Downloading version/.test(s)) || states.some(s => /is ready/.test(s)), 'the update was found and downloaded by itself');
    ok(states.some(s => new RegExp(`Version ${NEW.replace(/\./g, '\\.')} is ready`).test(s)), `About says version ${NEW} is ready`);
    ok(await app.ev(`!document.getElementById('updRestart').classList.contains('hidden')`), '"Restart to update" is offered');
    await app.shot('update-e2e-ready');

    // 4. press it: the app closes, the new version installs without any window
    const exited = new Promise(res => app.proc.once('exit', () => res(true)));
    await app.ev(`document.getElementById('updRestart').click()`).catch(() => {});
    ok(await Promise.race([exited, sleep(15000).then(() => false)]), '"Restart to update" closes the app');
    let v = '';
    for (let i = 0; i < 180; i++) { v = installedVersion(); if (v.startsWith(NEW) && !running()) break; await sleep(1000); }
    ok(v.startsWith(NEW), `the new version is installed (found "${v}")`);
    ok(!running(), 'nothing of the test copy is left running');
  } catch (e) { ok(false, 'stopped: ' + e.message); } finally {
    if (app) app.close();
    if (server) server.close();
    watch.kill();
    if (!process.argv.includes('--keep')) { await uninstall(); ok(!fs.existsSync(INSTALL), 'the test copy is removed again'); fs.rmSync(OUT, { recursive: true, force: true }); }
  }
  let front = [];
  try { front = [...new Set(fs.readFileSync(fgLog, 'utf8').split(/\r?\n/))].filter(n => /Install ?Test/i.test(n)); } catch (_) { /* */ }
  ok(!front.length, 'no window of the test copy or its installer came to the front' + (front.length ? ' (' + front.join(', ') + ')' : ''));
  ok(menuKey() === menuBefore, 'the right-click menu entry is unchanged');
  const failed = results.filter(r => !r[0]).length;
  console.log(`\n${results.length - failed} of ${results.length} install-and-update checks passed. Installer pictures: ${SHOTS}`);
  process.exit(failed ? 1 : 0);
})();
