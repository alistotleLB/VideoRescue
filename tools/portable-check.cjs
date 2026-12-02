#!/usr/bin/env node
/*
 * Tries release/VideoRescue-Portable.exe exactly as shipped, with nothing on screen: it is started on a hidden
 * Windows desktop with a throw-away profile, and looked at through Chrome's debugging port.
 *     npm run dist && node tools/portable-check.cjs
 * It checks that the one-file version unpacks and starts, finds its bundled FFmpeg, says in About that it doesn't
 * update itself, survives a second start (as the right-click menu would do), and cleans up after closing.
 * This run is not a "quiet" test run: it is the real app, so it asks GitHub once whether a newer version exists.
 */
'use strict';
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'release', 'VideoRescue-Portable.exe');
const VERSION = require('../resources/app/package.json').version;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const results = [];
const ok = (cond, msg) => { results.push(!!cond); console.log(`${cond ? 'ok  ' : 'FAIL'}  ${msg}`); };
const hidden = (args, seconds) => spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'hidden-run.ps1'), '-Exe', EXE, '-Arguments', args, '-Seconds', String(seconds)], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });

(async () => {
  if (!fs.existsSync(EXE)) { console.error('No release/VideoRescue-Portable.exe. Run "npm run dist" first.'); process.exit(2); }
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'vr-portable-'));
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ tourDone: true, tourFileDone: true, lastSeenVersion: VERSION, notify: false }));
  const port = await freePort();
  const args = `--user-data-dir=${ud} --remote-debugging-port=${port}`;
  const first = hidden(args, 180);
  let out = ''; first.stdout.on('data', d => { out += d; });
  const done = new Promise(r => first.once('exit', r));
  let ws;
  try {
    for (let i = 0; i < 600 && !ws; i++) {             // unpacking 250 MB takes a while
      try { const l = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); const t = l.find(x => x.type === 'page'); if (t) ws = new WebSocket(t.webSocketDebuggerUrl); } catch (_) { /* not up yet */ }
      if (!ws) await sleep(200);
    }
    ok(!!ws, 'the portable exe unpacks and starts');
    if (!ws) throw new Error('it never opened its window');
    await new Promise(r => { ws.onopen = r; });
    let n = 0; const waiting = new Map();
    ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); } };
    const ev = expr => new Promise((resolve, reject) => { const i = ++n; waiting.set(i, d => (d.result && !d.result.exceptionDetails ? resolve(d.result.result.value) : reject(new Error('page error: ' + expr.slice(0, 60))))); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } })); setTimeout(() => reject(new Error('no answer: ' + expr.slice(0, 60))), 20000); });
    for (let i = 0; i < 100; i++) { if (await ev(`typeof state === 'object' && !!state.app`).catch(() => false)) break; await sleep(150); }
    const info = await ev('vr.appInfo()');
    ok(info.version === VERSION, `it is version ${VERSION} (says ${info.version})`);
    ok(info.ffmpeg === 'bundled', `it finds its own FFmpeg (${info.ffmpeg})`);
    ok(info.repo === 'https://github.com/alistotleLB/VideoRescue', 'About links to the GitHub page');
    await ev(`document.getElementById('helpBtn').click()`);
    let status = '';
    for (let i = 0; i < 100; i++) { status = await ev(`document.getElementById('updStatus').textContent`); if (!/Checking|Not checked/.test(status)) break; await sleep(200); }
    console.log('      About says: ' + status);
    ok(/portable copy doesn’t update itself/.test(status) || /Couldn’t check/.test(status), 'About says this copy doesn’t update itself');
    ok(!(await ev(`!document.getElementById('updRestart').classList.contains('hidden')`)), 'no "Restart to update" in the portable copy');

    // a second start while the first is open, as "Repair with VideoRescue" from the right-click menu does
    const second = hidden(args, 120);
    await new Promise(r => second.once('exit', r));
    await sleep(500);
    ok((await ev('vr.appInfo()')).ffmpeg === 'bundled', 'a second start leaves the running copy whole (its FFmpeg is still there)');
    ok(await ev(`document.title.length > 0 && !!document.getElementById('mainBtn')`), 'the first window is still alive after the second start');

    await ev('window.close()').catch(() => {});
    ok(await Promise.race([done.then(() => true), sleep(30000).then(() => false)]) && /closed/.test(out), 'closing the window ends the portable exe');
  } catch (e) { ok(false, 'stopped: ' + e.message); } finally {
    if (first.exitCode === null) { const m = /started (\d+)/.exec(out); if (m) spawnSync('taskkill', ['/PID', m[1], '/T', '/F'], { windowsHide: true }); }
    await sleep(500);
    try { fs.rmSync(ud, { recursive: true, force: true }); } catch (_) { /* */ }
  }
  const failed = results.filter(r => !r).length;
  console.log(`\n${results.length - failed} of ${results.length} portable checks passed.`);
  process.exit(failed ? 1 : 0);
})();
