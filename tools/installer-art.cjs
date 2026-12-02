#!/usr/bin/env node
/*
 * Draws the installer artwork from tools/installer-art.html and saves the 24-bit BMPs NSIS needs:
 *   build/installerSidebar.bmp, build/uninstallerSidebar.bmp (328 x 628, shown at 164 x 314)
 *   build/installerHeader.bmp (300 x 114, shown at 150 x 57)
 *   node tools/installer-art.cjs
 * The page is drawn by Electron off screen: no window is ever shown.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const electron = require('electron');

if (typeof electron === 'string') {                      // started by node: run this same file inside Electron
  const r = require('child_process').spawnSync(electron, [__filename], { stdio: 'inherit', windowsHide: true });
  process.exit(r.status == null ? 1 : r.status);
}

const { app, BrowserWindow } = electron;
const ROOT = path.join(__dirname, '..');
const W = 328, H = 762;                                  // the sidebar, a 20 px gap, then the header
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: W, height: H, useContentSize: true, show: false, frame: false, webPreferences: { offscreen: true } });
  await win.loadFile(path.join(__dirname, 'installer-art.html'));
  await new Promise(r => setTimeout(r, 400));
  const img = await win.webContents.capturePage();
  const { width, height } = img.getSize();
  if (width !== W || height !== H) { console.error(`  ✗ drew ${width} x ${height}, expected ${W} x ${H}`); app.exit(1); return; }
  const px = { width, data: img.toBitmap() };            // BGRA, top row first
  writeBmp(path.join(ROOT, 'build', 'installerSidebar.bmp'), px, 0, 0, 328, 628);
  writeBmp(path.join(ROOT, 'build', 'uninstallerSidebar.bmp'), px, 0, 0, 328, 628);
  writeBmp(path.join(ROOT, 'build', 'installerHeader.bmp'), px, 0, 648, 300, 114);
  fs.writeFileSync(path.join(ROOT, 'build', 'installer-art-preview.png'), img.toPNG());
  console.log('  ✓ installer artwork saved in build/');
  app.exit(0);
});

function writeBmp(file, src, x0, y0, w, h) {
  const row = Math.ceil((w * 3) / 4) * 4;
  const size = 54 + row * h;
  const b = Buffer.alloc(size);
  b.write('BM', 0);
  b.writeUInt32LE(size, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(w, 18);
  b.writeInt32LE(h, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(24, 28);
  b.writeUInt32LE(row * h, 34);
  for (let y = 0; y < h; y++) {
    const dst = 54 + (h - 1 - y) * row;                  // BMP rows go bottom-up; pixels are BGR, like the source
    for (let x = 0; x < w; x++) src.data.copy(b, dst + x * 3, ((y0 + y) * src.width + x0 + x) * 4, ((y0 + y) * src.width + x0 + x) * 4 + 3);
  }
  fs.writeFileSync(file, b);
}
