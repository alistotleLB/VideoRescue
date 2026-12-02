#!/usr/bin/env node
/*
 * Publishes the Windows downloads to GitHub Releases.
 *   npm run release              build, then create release v<version> with every file at once
 *   npm run release -- --draft   the same, as a draft (nothing public until you publish it)
 * Refuses to run with uncommitted or unpushed work, so a release always matches GitHub.
 *
 * It builds with --publish never and uploads with `gh release create`, because electron-builder's
 * own upload has created a release and then lost the big files (HTTP 422 race) in Ali's other apps.
 */
'use strict';
const { execSync, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const run = (cmd, opts = {}) => execSync(cmd, { cwd: ROOT, encoding: 'utf8', ...opts });
const stop = msg => { console.error(`\n  Not published: ${msg}\n`); process.exit(1); };

if (run('git status --porcelain').trim()) stop('there are uncommitted changes. Commit them first.');
run('git fetch -q origin');
const head = run('git rev-parse HEAD').trim();
if (!run('git branch -r --contains HEAD').includes('origin/')) stop('this commit is not pushed yet.');

const version = require('../resources/app/package.json').version;
const draft = process.argv.includes('--draft');
const notes = path.join(ROOT, 'docs', `RELEASE-NOTES-${version}.md`);
if (!fs.existsSync(notes)) stop(`docs/RELEASE-NOTES-${version}.md is missing.`);
let exists = false;
try { run(`gh release view v${version}`, { stdio: 'pipe' }); exists = true; } catch (_) { /* good: not there yet */ }
if (exists) stop(`release v${version} already exists on GitHub.`);
if (run(`git ls-remote --tags origin v${version}`).trim()) stop(`a tag v${version} already exists on GitHub. Raise the version, or delete that tag first.`);

// --built: don't build again, upload the files already in release/ (the ones the tests ran on)
const built = process.argv.includes('--built');
execSync('node scripts/build.cjs' + (built ? ' --check-only' : ''), { cwd: ROOT, stdio: 'inherit' });   // checks the files and that latest.yml matches the installer

const files = ['VideoRescue-Setup.exe', 'VideoRescue-Setup.exe.blockmap', 'VideoRescue-Portable.exe', 'latest.yml'].map(f => path.join(ROOT, 'release', f));
console.log(`\n  Uploading v${version}${draft ? ' as a draft' : ''}…\n`);
execFileSync('gh', ['release', 'create', `v${version}`, '--target', head, '--title', `VideoRescue ${version}`, '--notes-file', notes, ...(draft ? ['--draft'] : []), ...files], { cwd: ROOT, stdio: 'inherit' });
console.log(`\n  Done: https://github.com/alistotleLB/VideoRescue/releases/tag/v${version}\n`);
