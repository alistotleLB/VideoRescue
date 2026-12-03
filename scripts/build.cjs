#!/usr/bin/env node
/*
 * Builds VideoRescue for Windows into release/:
 *   VideoRescue-Setup.exe (+ .blockmap, latest.yml)   the installer, which updates itself
 *   VideoRescue-Portable.exe                          one file, no installation
 *   win-unpacked/                                     the app as a folder; the tests run on this
 *     npm run dist
 * Nothing is uploaded. It stops with a plain message if a file is missing or does not match.
 */
'use strict';
const { execSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'release');
const stop = msg => { console.error(`\n  Build stopped: ${msg}\n`); process.exit(1); };
const version = require('../resources/app/package.json').version;

if (!fs.existsSync(path.join(ROOT, 'resources', 'ffmpeg', 'ffmpeg.exe'))) stop('resources/ffmpeg/ffmpeg.exe is missing (see docs/DEVELOPING.md).');
if (!fs.existsSync(path.join(ROOT, 'resources', 'app', 'node_modules', 'electron-updater'))) stop('the app\'s packages are missing. Run "npm install" first.');
if (!new RegExp(`^## ${version.replace(/\./g, '\\.')}\\b`, 'm').test(fs.readFileSync(path.join(ROOT, 'resources', 'app', 'CHANGELOG.md'), 'utf8'))) stop(`CHANGELOG.md has no section for ${version} (the app shows it as "What's new").`);

const checkOnly = process.argv.includes('--check-only');   // only look at what is already in release/
if (!checkOnly) {
  console.log(`\n  Building VideoRescue ${version}…\n`);
  fs.rmSync(OUT, { recursive: true, force: true });
  execSync('npx electron-builder --win --publish never', { cwd: ROOT, stdio: 'inherit' });
}

const rel = f => path.join(OUT, f);
const files = ['VideoRescue-Setup.exe', 'VideoRescue-Setup.exe.blockmap', 'VideoRescue-Portable.exe', 'latest.yml'];
for (const f of files) if (!fs.existsSync(rel(f))) stop(`the build did not make ${f}.`);
const yml = fs.readFileSync(rel('latest.yml'), 'utf8');
const sha = crypto.createHash('sha512').update(fs.readFileSync(rel(files[0]))).digest('base64');
if (!yml.includes(`version: ${version}`) || !yml.includes(`sha512: ${sha}`)) stop('latest.yml does not match the installer.');
// the portable exe and the blockmap must come from the same build as the installer (`npm run release -- --built` uploads what is here)
const exeVersion = f => { try { return execSync(`powershell -NoProfile -Command "(Get-Item -LiteralPath '${rel(f)}').VersionInfo.ProductVersion"`, { encoding: 'utf8' }).trim(); } catch (_) { return '?'; } };
const pv = exeVersion('VideoRescue-Portable.exe');
if (pv !== version) stop(`VideoRescue-Portable.exe is version ${pv}, not ${version}. Build again.`);
// the blockmap lists the installer's blocks: together they must be exactly the installer's size
let mapped = -1; try { const m = JSON.parse(require('zlib').gunzipSync(fs.readFileSync(rel(files[1])))).files[0]; mapped = m.offset + m.sizes.reduce((a, b) => a + b, 0); } catch (_) { /* unreadable */ }
if (mapped !== fs.statSync(rel(files[0])).size) stop('the blockmap does not belong to this installer. Build again.');
const unpacked = rel('win-unpacked');
if (fs.existsSync(path.join(unpacked, 'tests'))) stop('the built app contains a tests folder; it must never ship.');
for (const f of ['VideoRescue.exe', 'resources/app.asar', 'resources/app-update.yml', 'resources/ffmpeg/ffmpeg.exe', 'resources/ffmpeg/COPYING.LGPLv2.1']) if (!fs.existsSync(path.join(unpacked, f))) stop(`the built app is missing ${f}.`);

const mb = f => (fs.statSync(rel(f)).size / 1048576).toFixed(1) + ' MB';
console.log(`\n  ${checkOnly ? 'Checked' : 'Built'} ${version} in release/:  installer ${mb(files[0])}, portable ${mb(files[2])}\n`);
