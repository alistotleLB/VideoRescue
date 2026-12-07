# VideoRescue
Owner: Ali. Started before 2026-11-20 (v3.1.0 built 2026-11-20). Project file created 2026-11-22.
Read this before doing anything. Claude updates it at the end of every session.

## One sentence
A Windows desktop app that repairs damaged or unfinished video files (MKV rebuild, lost-index MP4/MOV, salvage of other containers) without touching the original unless asked.

## Current state            (rewritten every session, 15 lines max)
Works:   3.4.1 RELEASED 2026-12-07 (https://github.com/alistotleLB/VideoRescue/releases/tag/v3.4.1), commit 3b4018b. "Try without a sample clip" rebuilds the picture exactly (every picture identical to the original on all 5 H.264 camera test files) and, with uncompressed (PCM) camera sound, the sound too, at the speed measured from it; saved as MOV. Without such sound: picture only, speed chosen by the user.
         Checked on the released build, quietly: engine 61/61, interface 27/27.
Broken:  nothing known in 3.4.1. (3.3.0 and 3.4.0 could get colours and B pictures wrong without a sample clip; fixed in 3.4.1.) The HEVC phone test file is not rebuilt without a sample clip at all ("No HEVC configuration decodes the keyframe").
         Limits: no sound without a sample clip for AAC (phones, drones) or 32-bit/float PCM, or when anything else (timecode, Sony metadata) sits between the pictures; tested only on generated footage.
Not done: code signing; AAC sound without a sample clip; built-in camera profiles; dashcam hidden index (MIT code in PsyChonek/video-repair). Not checked: an installed older copy offering 3.3.0.
Next:    Ali tries C4/C5 with a real broken camera file. Later, in fresh sessions: HEVC without a sample clip; AAC sound without a sample clip.
Not yet tried by Ali: everything in 3.1.1 to 3.4.1, the installer, the portable exe, updating.
Waiting on Ali: checklists C3, C4 and C5.

## Ali's goals              (his exact words, dated; never reworded)
"Please go over this project, and asess it from the grounds up. 1- predict any potential problems 2- propose enhancements, features. 3- Propose debugs." - Ali, 2026-11-22
"Execute all the fixes proposed above , use any skills that will help with the implementation of these changes." - Ali, 2026-11-22
"I want to prepare this product for public release via github and as a windows app. Use the below prompt to audit the UI, and use the devibify skill to make the design more original." - Ali, 2026-12-02
"apply all. Use helpers where benefitial." - Ali, 2026-12-02
"Package VideoRescue as a windows app, and add it to github." - Ali, 2026-12-02
Claude's reading (2026-12-02): a build that makes the installer and the portable exe, self-updating, the branded installer, a public GitHub repository with the README; publishing the first release is asked separately (asked the same day: "Publish now").
Claude's reading (2026-12-02): "apply all" = all 22 numbered findings of UI-AUDIT.md, within the current look. The optional redesign (audit section 5) was not a finding and was not started.
Claude's reading (2026-11-22): fix every bug in sections A (A1–A12 + smaller ones) and the interface problems in section D; features (C) and the redesign direction are proposals, not fixes.

"Sometimes the app asks for a sample video to fix a video. otherwise it wont repair it. Is there a way to attempt fixing such videos without using a reference video? Any solutions for this problem?" - Ali, 2026-12-06
"yeah fix it .. and lets turn on the "try without a sample clip" feature" - Ali, 2026-12-06
Claude's reading (2026-12-06): "fix it" = replace the LICENSE file (it was Electron's, not VideoRescue's); the feature = option 1 of Claude's proposal (a "Try without a sample clip" button, picture only, frame rate under Recovery options). Option 2 (remember sample clips) was proposed together but not asked for, so not built.

## What matters most
Never lose or damage the user's original video. (Claude's reading — to confirm with Ali.)

## Scope
In: the Electron app in `resources/app` (main.js, updater.js, preload.js, cli.js, engine/*, renderer/* incl. screens.js, CHANGELOG.md), bundled ffmpeg, the build (root package.json, build/, scripts/, tools/), tests/ (run.js engine, ui.js interface), docs/ (ARCHITECTURE.md, DEVELOPING.md, img/, ui-audit/), README.md.
Out: the old 3.1.0 installer (its script was never in this folder; replaced by the electron-builder one).

## Decisions and why
- Repairs write `<name>.partial.<ext>` and rename on success. Why: a cancelled/failed/crashed repair must never leave a file that looks finished, and the final name is only touched once the result is whole.
- `ffmpeg.run()` rejects on Cancel and on timeout; decode experiments pass `softTimeout: true`. Why: real work must never treat a killed ffmpeg as success, but a stuck decode experiment is just a failed attempt (old behaviour kept there).
- Undo journal v2 (`VRUNDO02`) stores the repaired size + md5 of the patched spots; v1 journals still undo without the check. Why: Undo on a changed file would corrupt it.
- A second in-place repair is refused while `.vrundo` exists (journal opened with `wx`). Why: overwriting the journal made the original unrecoverable.
- Right-click menu is re-pointed only if the old .exe no longer exists; the VR_AUTOTEST hook never touches menu/shortcut. Why: several copies exist on this machine.
- Verify passes `-ss` relative to the file's start time and counts "no picture decoded" as an error. Why: ffmpeg's input -ss counts from start_time; files with a lost start were checked at the wrong times (and past the end) and reported clean.
- Engine messages go through `engine/dispatch.js` (one AbortController per job). Why: a quick request mid-repair replaced the shared controller and broke Cancel; also makes it testable without Electron.
- Window runs with `sandbox: true`; open/show only files the app analysed or wrote.
- (3.2.0) Engine wording is never changed at the source; it is reworded where shown (app.js plainIssue/plainInfo/friendly). Why: the page detects an unfinished download from the engine's own sentence, and the CLI shares the engine.
- (3.2.0) Cancel is recognised with isCancel()/rawMsg(), never e.message. Why: Electron wraps engine errors ("Error invoking remote method…"), so a cancel used to be shown as a failure.
- (3.2.0) One word for damage: "hole". One name for the helper file: "sample clip". Percentages have one decimal.
- (3.2.0) After a repair the result replaces the verdict at the top, the side panel shows only Play / Show in folder / Repair again, and the repair choices return with "Repair again with other options". Why: audit finding 5 and the outside review.
- (3.2.0) All questions and messages are the app's own dialogs (ask/openModal). The Windows finish notification stays, with its off switch — Ali's call, not yet made.
- (3.2.0, replaced 2026-12-02) Updates: the installed copy updates itself with electron-updater from GitHub Releases (checks on start and every 6 h, downloads in the background, "Restart to update" or the next close installs). The portable exe and loose copies only look at the latest release and open the download page, and say they don't update themselves. All of it is in `updater.js`.
- (2026-12-02) Build: electron-builder 26 with the app left where it was (`directories.app = resources/app`), Electron pinned to 38.8.6 (the version every test so far ran on). Why: no restructuring and no runtime change at release time. The root package.json has the build settings only; the version stays in resources/app/package.json.
- (2026-12-02) Release files have no version in their names (VideoRescue-Setup.exe, VideoRescue-Portable.exe). Why: the README download button links to releases/latest/download/<name> and must never go stale. Never rename them: installed copies fetch the installer by that name.
- (2026-12-02) Publishing uses `gh release create` after a `--publish never` build (scripts/publish.cjs). Why: electron-builder's own upload lost the big files in LifeLine.
- (2026-12-02) The portable exe unpacks to a temp folder each start, so the right-click menu and Start-menu shortcut use `EXE` (PORTABLE_EXECUTABLE_FILE), never process.execPath.
- (2026-12-02) Uninstall removes the right-click entries only when they point at the installed copy, never during an update. Why: a portable copy elsewhere may own them (Ali's 3.1.0 copy does).
- (2026-12-02) Version stays 3.2.0 for the first GitHub release (3.2.0 was never published); the fifth What's-new line became "Updates that install themselves". Claude's call, shown to Ali with the release question.
- (2026-12-02) README screenshots use made-up footage: six generated stills in tools/sample (Codex/Astra), turned into a clip by tools/readme-shots.cjs. Why: colour bars look like a test, and Ali's own videos are private.
- (2026-12-02) Installer look follows the app (near-black, icon, damage strip before/after). Not put through three mockup directions: Claude's guess that it is the existing look applied, not a new design.
- (3.2.1, 2026-12-04) ffmpeg's exit code decides: a write that fails (or a salvage copy with no length, i.e. unfinished) is never given the finished name. Salvage remux keeps a non-zero exit only when the copy is complete, because damaged input often makes ffmpeg complain. Why: audit finding 2.
- (3.2.1) A missing usual save folder (unplugged drive) is not an error: the copy goes next to the original and the page says so. Why: the old error said "can't find this file", which sounds like the original is gone.
- (3.2.1) settings.json is written to .tmp and swapped in; the loader falls back to the .tmp. Why: a crash mid-save reset everything.
- (3.2.1) Old audit notes moved to docs/history/; the two unused README.txt files deleted; _backup/ kept on this PC but not in the public repo. Claude's call under Ali's "Fix all".
- (3.2.0) Test switches need a development copy (tests/ui.js next to the exe). Why: so an installed app can't be made invisible or pointed at another URL by an environment variable. Installers must not ship tests/.
- (3.2.0) Version 3.2.0, CHANGELOG.md inside resources/app (the one source for "What's new").
- (3.2.0, Ali 2026-12-02) Space needed for a new copy = the data still in the file (size minus the missing amount) + 5%, plus the usual 256 MB margin; the camera-rebuild plan is unchanged. Why: a 28 GB file with most of it missing repaired to 700 MB but was refused on a drive with 15 GB free. If the estimate ever runs short, the write stops, the partial copy is deleted and the page says the drive ran out of space.
- (3.2.0, Ali 2026-12-02) Side-panel explanations are hover/focus tips (`data-tip`, small "i" mark); the reason an option is unavailable stays visible. Sample clip and Technical log live under Advanced, which opens by itself when a sample clip is needed. Settings keeps its explanations and the earlier teal two-way button.
- (3.2.0, Ali 2026-12-02) The right panel follows Ali's mockup (docs/ui-audit/panel-mockup.webp): title "Repair settings", status with a coloured dot, 16 px headings, inset dividers, the two repair modes as one joined box, "Output file" with a shortened folder beside "Change…", "Recovery options", Advanced, and the main button pinned to the bottom. Kept from before, on purpose: the words "holes" and "graphics card" (the mockup says "gaps" and "GPU"), the "i" on Sample clip, Advanced closed by default. After a repair the buttons move up under the status, next to the result.

- (3.3.0, 2026-12-06) Without a sample clip the rebuild is picture only, offered as a button, never automatic. Why: what Ali agreed to; the normal check stays as fast as before, and the person decides whether a soundless copy is worth having.
- (3.3.0) The no-index walk has three guards against sound bytes posing as frames: a size limit that follows the frames seen, the stream's own signature learnt from its first 300 frames (checked before the costly deep scan), and the overlap rule only after learning. Why: each guard alone failed on one test file (56 MB fake frame; 33 fake starts in 1080p50 PCM; 423 fake frames inside 4K intra pictures). Details in ARCHITECTURE.md.
- (3.3.0, 2026-12-07) Speed of the walk: a block search filters byte positions with a header table before any real check; the next frame is first tried where a repeating sound gap (seen at least twice) puts it; the deep check is cached per position and reads in growing pieces. Why: profiling showed one function call per byte and the deep check re-reading frames and fake megabyte "frames". Rejected for now: several cores, rewriting in a faster language (not needed after these).
- (3.3.0) Frame rate without sound: the user's choice, else a number in the file name ("25fps"), else 23.976. Changing it at repair time only rescales the clock (no new check). Why: picture-only frames are numbered 0, 1, 2…
- (3.4.0, 2026-12-07) Sound without a sample clip: only uncompressed PCM, found by reading the stretches between the pictures every plausible way and keeping the smoothest reading; refused (picture only) when no reading is clearly smooth or the stretches don't hold whole samples. Why: a wrong guess would put noise in the copy; silence is safer. The speed then comes from the sound; a speed in the file name only decides between sample rates that both fit (48 kHz at 25 = 96 kHz at 50), never overrides it. Output MOV (PCM, like the camera's own files).
- (2026-12-07, after 3.4.0) Colour strength (chroma QP offset) and B weighting without a sample clip: x264's settings text when present (exact); otherwise the H.264 default 0 unless another offset is at least 5% less blocky, and the B weighting whose pictures fit best between their neighbours. Why: the old "sharpest dip" rule picked 7 and 9 where the truth was 0 (colours far off), and blockiness can't see a B weighting error. Tests now compare every picture with the original (N10, and N11 with the settings text removed, as on most cameras).
- (3.3.0) New LICENSE: MIT, "Copyright (c) 2026 Ali Chehade Farhat", plus one line naming FFmpeg (LGPL) and Electron (MIT), whose licence texts ship in the build (checked in release/win-unpacked).

## Design direction
Current look kept (no redesign agreed): dark neutral surfaces with a light twin that follows Windows; teal only for actions and selection, green/amber/red only for status; Segoe UI Variable (system font, Windows-only app) with Cascadia Mono for paths; sizes 12/13/14/16/20, weights 400/600, one 8 px radius; only the verdict/result is boxed. Signature element: the damage strip (grey band, red striped holes) and the row of checked pictures after repair. Live response: pointing at a hole says where it is; progress block with time left while working.

## How to build and run
Build: `npm install` once, then `npm run dist` -> release/VideoRescue-Setup.exe (+ .blockmap, latest.yml), release/VideoRescue-Portable.exe, release/win-unpacked. About 3 minutes.
Run:   `npm start` (from source), or `VideoRescue.exe` in this folder (the old loose copy: Electron 38 + resources/app, still handy while editing), or release/win-unpacked/VideoRescue.exe (what ships).
Release: `npm run release` (builds, checks latest.yml against the installer, creates the GitHub release with all four files; `-- --draft` for a draft; needs docs/RELEASE-NOTES-<v>.md and everything pushed).
Test:  `npm test` = engine tests + UI checks on the BUILT app (`node tests/ui.js --built`). Without --built the UI checks run on the loose copy.
       `node tools/update-e2e.cjs` (about 5 min): installs an old test copy on a hidden desktop, lets it download and install the new one from a local server, removes it. Run it before a release that touches updater.js, main.js start-up, the installer or the build settings.
       `node tools/readme-shots.cjs` retakes docs/img (after `npm run dist`).
       `node tests/run.js` (27 engine tests, ~35 s; first run builds test videos in %TEMP%\videorescue-tests with the WinGet ffmpeg). Filter: `node tests/run.js A3`.
       `node tests/ui.js` (23 interface checks on the real exe, ~1 min, quiet: nothing comes to the front; throw-away profiles). One check: `--only cancel`. Screenshots: `--shots <folder>`.
       After any change to main.js run `node tests/ui.js --only first-screen` first.
       Older screenshot script still works: env VR_AUTOTEST=<file> VR_SHOTS=<dir> [VR_SETTINGS=1] [VR_MODE=inplace] [VR_STOP_AFTER_ANALYZE=1] plus `--user-data-dir=<temp folder>`, then run VideoRescue.exe.
How it fits together: docs/ARCHITECTURE.md.
Save points: git repo since 2026-12-02 (first commit b297a8e = 3.1.1 before the UI work). GitHub: https://github.com/alistotleLB/VideoRescue (public).
Backup of the original 3.1.0 code: `_backup/app-3.1.0-original` (on this PC only; taken out of the public repo on 2026-12-04, still in git history before that).

## Machine and tool quirks  (add the moment a trap is found)
- Three copies of the app exist (Desktop\My Software = 3.1.0 and owns the right-click menu, Desktop\My Software - Workspace = 3.1.1, Desktop\delete = older).
- Bundled ffmpeg has no lavfi/test inputs and can't encode H.264; use the WinGet ffmpeg on PATH to make test clips.
- Bash cwd resets to the project root after each call; use absolute paths. Heredoc JS with `\\.` regexes failed to match — write patch scripts to a file instead.
- PowerShell `Remove-Item` on scratchpad wildcards is blocked; use new random sub-folders instead.
- Bash heredocs in this tool halve backslashes ("\\b" arrives as a backspace character): write patch scripts with the Write tool into the scratchpad and run them with node.
- A start-up error in main.js shows Electron's error box in front of Ali (happened once on 2026-12-02, about 19 s per test copy) -> main.js line 2 now exits quietly under VR_AUTOTEST; still run one UI check before the full suite after touching main.js.
- window.close() called from the page drops the debugging connection; tests/ui.js sends a real WM_CLOSE instead (pressWindowClose).
- git here has no global name/email; this repo has a local one. Since 2026-12-02 the email is the GitHub no-reply one ShotRef uses; the first four commits still carry videorescue@localhost.
- Headless Edge `--screenshot` silently saves nothing on this PC (2026-12-02) -> draw with Electron off screen instead (tools/installer-art.cjs).
- `sed -i` with backslashes and `&&` chains that start with a failing grep both bit this session -> patch files with a small node script written by the Write tool, and never hang the important command after a grep.
- The built app only honours test switches with tests/ui.js next to its exe; tests/ui.js --built adds that marker to release/win-unpacked and removes it at the end. If a run is killed half-way, delete release/win-unpacked/tests before using that folder for anything (a rebuild also clears it).
- An old "VideoRescue.lnk" exists in Ali's Start menu (from 3.1.0). Quiet test runs never touch it; a real install replaces it.
- The VR_AUTOTEST screenshot run used to show the window in front of Ali's work -> since 2026-11-28 `main.js` (QUIET) makes it see-through, click-through, unfocusable, shown without focus, with no notification or taskbar flash; screenshots (capturePage) still work. Old main.js in `_backup/2026-11-28-before-quiet-tests/`.

## Ground rules
Never: write tests into Ali's video folders; run in-place repair on his real files; commit or publish without asking.
Storage: test files in %TEMP%\videorescue-tests and the session scratchpad.

## Tests and targets         (targets set before the work; change only under Target changes)
| Test | How to run | Target | Set by | Status |
|------|------------|--------|--------|--------|
| Automatic suite (26 tests: regressions, A1–A12, small fixes) | node tests/run.js | 26/26 pass | Claude | PASS 26/26 (2026-11-22) |
| Real app: analyse + repair holes.mkv | VR_AUTOTEST | 8 check points incl. 3 after holes, all pass, no .partial left | Claude | PASS (2026-11-22) |
| Real app: in-place, reopen | VR_AUTOTEST VR_MODE=inplace, then VR_STOP_AFTER_ANALYZE | Undo offered, 2nd in-place disabled | Claude | PASS (2026-11-22) |
| Real app run leaves right-click menu alone | registry before/after | unchanged | Claude | PASS (2026-11-22) |
| Unfinished MP4, index fully lost | cli.js on test file | rebuild without sample | Claude | PASS on request (3.3.0, "Try without a sample clip"): picture only — tests N1-N5 |
| MP4 hole remux decode errors | full decode | 0 | Claude | not re-run; remux keeps corrupt AAC frames (known, unchanged) |
| UI checks (23: states, wording, cancel, keyboard, sizes, scaling, tour, What's new, About, light/dark contrast, close question) | node tests/ui.js | 21/21 pass, no test window in front | Claude | PASS 23/23 (2026-12-02) |
| Automatic suite after 3.2.0 | node tests/run.js | 27/27 pass | Claude | PASS 27/27 (2026-12-02, again on the packaged build) |
| UI checks on the built app (24: the 23 + self-update) | node tests/ui.js --built | 24/24 pass, no test window in front | Claude | PASS 24/24 (2026-12-02) |
| Portable exe as shipped | node tools/portable-check.cjs | 9/9: starts, own FFmpeg, says it doesn't update itself, survives a second start | Claude | PASS 9/9 (2026-12-02) |
| Install + self-update, end to end | node tools/update-e2e.cjs | 14/14: branded installer pages, old copy downloads and installs the new one, nothing in front, right-click menu unchanged | Claude | PASS 14/14 (2026-12-02) |
| A real installed copy updates from GitHub | Ali: checklist C3 (needs a second release) | offers the new version, installs, shows What's new | Claude | not run — only possible once 3.2.1 or later exists |
| Technical audit fixes (T1-T9: 45-min lost-index MP4, ffmpeg write failures, disk full, in-place cut between blocks, damaged time scale, Undo when already original, missing save folder) | node tests/run.js T | all pass | Claude | PASS 9/9 (2026-12-04) |
| Automatic suite after 3.2.1 | npm test | 36/36 engine, 25/25 UI on the built app | Claude | PASS (2026-12-04) |
| Rebuild without a sample clip (N1-N5: offer, picture-only rebuild + chosen speed + verify, speed from file name, frame-exact walk on 4 camera-style files, 1080p50 PCM end to end) | node tests/run.js N | all pass | Claude | PASS (2026-12-06) |
| Automatic suite after 3.3.0 | npm test | 44/44 engine, 26/26 UI on the built app | Claude | PASS (2026-12-06) |
| Reference count holds for the whole recording without a sample clip (N6, grainy 720p50 fixture) | node tests/run.js N6 | 0 decode errors | Claude | FAIL before the fix (14 error lines), PASS after (2026-12-07) |
| 4.2 GB 1080p50 camera-style file, no sample clip | scratchpad time-run.js (not in the suite: too big) | verify 5/5, full decode 0 errors | Claude | PASS 2026-12-07 (18.1 s total) |
| Automatic suite after the speed and reference fixes | npm test | 46/46 engine, 26/26 UI on the built app | Claude | PASS (2026-12-07) |
| Sound without a sample clip: layout from the sound (N7, synthetic: 16/24-bit, both byte orders, 1-4 channels, mono mic on 2 channels, noise refused, silence) | node tests/run.js N7 | all found | Claude | PASS (2026-12-07) |
| Sound without a sample clip on the 3 PCM camera files (N8) + file-name speed can't override it (N9) | node tests/run.js N8 | sound byte-identical, every picture at its original time, starts equal, 0 decode errors | Claude | FAIL before (picture only), PASS after (2026-12-07) |
| Automatic suite after the PCM sound | npm test | 51/51 engine, 27/27 UI on the built app | Claude | PASS (2026-12-07) |
| Pictures without a sample clip match the original (N10: 5 H.264 camera files; N11: 4 of them with the settings text removed) | node tests/run.js N1 | every picture identical | Claude | FAIL before: 1080p50 376/1000, grain 0/600 (chroma PSNR 17 dB), 4K 0/75 (chroma PSNR 6-7 dB); PASS after (2026-12-07) |
| Automatic suite after the picture fix | npm test | 61/61 engine, 27/27 UI on the built app | Claude | PASS (2026-12-07) |
| Ali: checklist C1 | below | all OK | Ali | not run (superseded by C2) |
| Ali: checklist C2 | below | all OK | Ali | not run |

### Known failures
- (fixed 2026-12-07, test N6) Try without a sample clip, 4.2 GB 1080p50 x264 test recording (noise, 100 Mbit/s, ref list reordering): repaired copy 0/5 verify points clean, target 5/5, since 2026-12-07. Cause: the reference-frame count is taken from a 72-frame decode trial at the start; it chose 1, the stream needs 4 ("reference picture missing during reorder" every ~50 frames, none in the first 72). All other settings matched the original. The 20 s test files did not show it.
- (fixed 2026-12-06, 3.3.0) Unfinished MP4 with the whole index lost asked for a sample video. It still does by default; "Try without a sample clip" now rebuilds the picture.

### Target changes          (old target stays written here)
- (none)

### Ali's checklists
- C1: build 3.1.1, `Desktop\My Software - Workspace\VideoRescue\VideoRescue.exe`. Steps in the 2026-11-22 report. Result: pending (superseded by C2).
- C2 (2026-12-02): build 3.2.0, same exe. Use a copy of a damaged video, never the only copy.
  1. Start the app: first screen shows one drop area and "Your original file is never changed…". (If Windows is in light mode, the app is light.)
  2. Drop a damaged video: verdict, first picture and damage strip fit one screen; point at a striped hole.
  3. Press "Repair video", then Cancel quickly on a big file: a sentence says the original is safe.
  4. Repair again and let it finish: result at the top with pictures; "Play repaired video" plays it; "Show in folder" opens the folder.
  5. "Repair again with other options" brings the choices back.
  6. Press F1: About shows version 3.2.0, "See what's new", "Show the tour", "Created by Ali Chehade Farhat".
  7. Press Ctrl+, : Settings opens; Escape closes it.
  8. Start a repair on a big file and click the window's X: the app's own question appears; "Keep working" keeps it open.
  9. Right-click the file name: "Copy path" and "Show in folder".
  10. Drag a real file from File Explorer onto the window (not tested automatically).
  11. Open the 28 GB file again on the drive with 15 GB free: the repair now starts.
  12. Point at "New repaired copy" and at the small "i" marks: the explanation appears. Open Advanced: sample clip and Technical log are there.
  Result: pending.
- C3 (2026-12-02): the packaged 3.2.0. Files are in `release\` (and on GitHub once released).
  1. Run VideoRescue-Setup.exe: a dark VideoRescue page, one "Install" button, no "for me / all users" question; "Open VideoRescue" at the end starts the app.
  2. The app opens with the short tour (first install only). Start menu and desktop have a VideoRescue shortcut.
  3. Press F1: About says version 3.2.0 and "VideoRescue is up to date." "Open the GitHub page" opens the repository.
  4. Settings: switch the right-click menu on; right-click a video in File Explorer: "Repair with VideoRescue" opens it in the installed app.
  5. Repair a copy of a damaged video as usual.
  6. Run VideoRescue-Portable.exe from the Desktop (it takes some seconds to open): About says this portable copy doesn't update itself.
  7. Later, when a newer version is released: the installed app shows "Update ready" at the top; "See what's new" lists the changes; "Restart to update" reopens the new version, which shows "What's new" once.
  Result: pending.
- C4 (2026-12-06): build 3.3.0, `release\win-unpacked\VideoRescue.exe` (not installed). Use a COPY of a camera, phone or drone recording that won't open (one that asks for a sample clip).
  1. Open it: the yellow box offers "Choose a sample clip…" and "Try without a sample clip".
  2. Press "Try without a sample clip": after the check, the box says "The picture can be rebuilt — without sound", the label says "picture only".
  3. Under Recovery options, set Playback speed to the frame rate your camera used (25, 30, 50…), then press Repair video.
  4. Play the repaired copy: the picture plays at normal speed, with no sound, and without glitches.
  5. Optional: choose a sample clip instead: the copy then has sound too.
  Result: pending.
- C5 (2026-12-07): build 3.4.0. Use a COPY of a recording from a professional camera (Sony, Canon, Panasonic…) that won't open and asks for a sample clip.
  1. Press "Try without a sample clip": the box turns green, "The picture and sound can be rebuilt", and says "Plays at … frames per second, measured from the sound".
  2. The speed is your camera's frame rate (25, 50…); no "picture only" label and no Playback speed to set.
  3. Press Repair video: the copy is a .mov.
  4. Play it: sound and picture together, in step, at normal speed.
  5. A phone or drone recording stays "picture only" (its sound is compressed): that is expected.
  Result: pending.

## Ali's notes               (every request/feedback, word for word)
| Id | Date | Ali's words | Status |
|----|------|-------------|--------|
| N-001 | 2026-11-22 | "Please go over this project, and asess it from the grounds up. 1- predict any potential problems 2- propose enhancements, features. 3- Propose debugs. Use Project keeper and frontend design skills." | done 2026-11-22 (docs/history/ASSESSMENT-2026-11-22.md) |
| N-002 | 2026-11-22 | "Execute all the fixes proposed above , use any skills that will help with the implementation of these changes." | done 2026-11-22 (3.1.1) — guessed: "fixes" = sections A + D problems, not the C features / redesign |

| N-003 | 2026-12-02 | "I want to prepare this product for public release via github and as a windows app. Use the below prompt to audit the UI, and use the devibify skill to make the design more original. … Use helpers where benefitial." (with a pasted 6-step audit prompt) | audit done 2026-12-02 (docs/history/UI-AUDIT.md); release work not started |
| N-004 | 2026-12-02 | "apply all. Use helpers where benefitial." | done 2026-12-02 (3.2.0) — guessed: "all" = the 22 findings, not the optional redesign |

| N-005 | 2026-12-02 | "Save it .. but first I noticed some stuff .. 1- I got a not enough disk space error to repar. … the final repaied file was only 700mb .. which could have fit on the drive. Is there a way to avoid this? 2 - Hide the sample clip option under advanced. Also place the technical log under that. 3 - Hide explanations into tool tips on hover. 4 - In the settings page, I prefer the old Next to Original and In a folder button design." | done 2026-12-02 — guessed: "explanations" = the side-panel option explanations (Settings keeps its own); committed as the second save point |

| N-006 | 2026-12-02 | "I still need to improve the right panel .. it's too messy and disorienting.. Use the attached mockup for design reference .." (mockup image of the panel) | done 2026-12-02, saved as 4b0ee7e — guessed: the mockup is a design reference, so the app's agreed words ("holes", "graphics card") stay |

| N-007 | 2026-12-02 | "Package VideoRescue as a windows app, and add it to github." Answers to two questions: repository name "VideoRescue (Recommended)", visibility "Public (Recommended)". | done 2026-12-02: build, installer, self-update, portable, README, public repo, release v3.2.0 published on his "Publish now" — guessed: version stays 3.2.0; installer look without three mockups; made-up footage for screenshots |

| N-008 | 2026-12-04 | "run the technical-audit skill on this project. Use Astra for second opinions." | done 2026-12-04: 7 findings + small ones, report in chat |
| N-009 | 2026-12-04 | "Fix all" | done 2026-12-04 (3.2.1, commit 9f222b3) — guessed: "all" = the 7 findings and the small cleanups list |
| N-010 | 2026-12-04 | "Commit the working tree changes with a sensible message." then "Yes, publish" | done 2026-12-04: pushed, release v3.2.1 published with the tested files |
| N-011 | 2026-12-06 | "Sometimes the app asks for a sample video to fix a video. otherwise it wont repair it. Is there a way to attempt fixing such videos without using a reference video? Any solutions for this problem?" then "are there any open source toold or libraries that can help with this issue ?" | answered in chat (4 options; open-source tools checked: djifix, untrunc, basinski, PsyChonek/video-repair, FFmpeg) |
| N-012 | 2026-12-06 | "yeah fix it .. and lets turn on the "try without a sample clip" feature" | done 2026-12-06 (3.3.0, not committed) — guessed: "fix it" = the LICENSE file; only option 1 built |
| N-013 | 2026-12-07 | "Is there a way to improve the speed? What are the options. Whether hardware or software speed improvements." | answered in chat (4 software options, hardware notes) |
| N-014 | 2026-12-07 | "Yes, build 1 and 2" | done 2026-12-07 (in 3.3.0, not committed): plus a third fix found while measuring (deep check) |
| N-015 | 2026-12-07 | "should we explore the multi threadded performance?" then "Yes, time it" | done 2026-12-07: timed a 4.2 GB file (see log); found the reference-frame bug |
| N-016 | 2026-12-07 | "Yes, fix it" | done 2026-12-07 (in 3.3.0, not committed): reference count checked at up to 5 places in the sample |
| N-017 | 2026-12-07 | "commit and release all the changes" | done 2026-12-07: commit dab207c, release v3.3.0 |
| N-018 | 2026-12-07 | "Yes, release 3.4.0" (after the sound-without-a-sample-clip session) | done 2026-12-07: commit be033d0, release v3.4.0 |
| N-019 | 2026-12-07 | "Yes, fix it here" (the wrong-looking B pictures) | done 2026-12-07: B weighting and, found on the way, chroma QP offset |
| N-020 | 2026-12-07 | "Yes, release 3.4.1" | done 2026-12-07: commit 3b4018b, release v3.4.1 |

### Approved and locked     (changing these needs Ali's yes)
- (none)

## Lessons
- Launching a second copy of the app for testing changed Ali's right-click menu / cause: start-up re-pointed the menu to whichever exe ran / rule: fixed in 3.1.1; still check `HKCU\Software\Classes\SystemFileAssociations\.mkv\shell\VideoRescue\command` after UI tests.
- A "missing thumbnail" looked cosmetic but was the verify check landing past the end of the file / cause: ffmpeg -ss counts from start_time / rule: chase every small test mismatch to its cause before calling it cosmetic.
- A global search-and-replace in main.js turned the test switch into a start-up crash, and Electron's error boxes appeared in front of Ali / cause: "!!process.env.VR_AUTOTEST" contains the string being replaced, and the whole suite was run before a single check / rule: after touching main.js run one check first; start-up errors under VR_AUTOTEST now exit quietly.
- The audit's worst finding (cancel shown as failure) was a one-line cause hidden by Electron's error wrapper / rule: when the screen says nothing, read the hidden log before assuming a design gap.
- README screenshots showed the same picture eight times / cause: the sample clip's first shot never ended (zoompan d=500 on a looped still), and only one screenshot had been looked at / rule: look at every screenshot before it goes into a README; with looped stills use zoompan d=1.
- The portable exe could wipe its own files when started twice (right-click menu) / cause: electron-builder's default unpack folder is shared by every start / rule: `portable.unpackDirName: true`, and try shipped artefacts the way users start them (tools/portable-check.cjs), not only win-unpacked. Found by the Codex review.
- Two first-run test failures were test mistakes (bundled ffmpeg has no lavfi; fixture wiped the mdat marker) / rule: check a RED failure fails for the intended reason before writing the fix.

- Long recordings broke a rebuild that every test passed / cause: `Math.max(...frames)` overflows past ~120,000 items and the test videos were 2 minutes long / rule: keep one long (45 min, tiny picture) fixture in the engine tests; never spread per-frame lists.
- "Turn on" a dormant feature was estimated as small, but the switched-off code failed on the first test file (264 of 3,000 frames) / cause: the estimate came from reading the code, not running it / rule: before calling switched-off or untested code "mostly done", run it on one realistic test file.
- A before/after timing script ran `git stash` and set aside the day's uncommitted engine changes (restored at once with `git stash pop`, checked) / cause: a loop meant to time the old code used git to swap files / rule: never use git stash, checkout or reset in measuring scripts; compare against a copy of the old file in the scratchpad.

## Handoff                   (replaced each session)
STATE     3.4.1 released on GitHub 2026-12-07 (commit 3b4018b), the latest release; update feed checked (latest.yml version 3.4.1, sha512 matches the installer).
CHANGED   engine/h264.js: x264Options (reads x264's settings text), step 6 keeps 0 unless another offset is 5% less blocky (findDip removed), step 7 fits B pictures between neighbours. tests/fixtures.js: h264-pcm-720p25-medium, freshCameraCut(name, { noSettingsText }). tests/run.js: N10, N11. docs/ARCHITECTURE.md.
TESTS     engine 61/61, UI 27/27 on the rebuilt build, quiet.
OPEN      B-weighting fallback margins are slim on test footage (0.4-0.8%, one exact tie that falls to implicit); fine on these files, not proven on real cameras. Intra-only 4K without settings text: the colour check takes ~40 s (no clear winner, so the wider sweep runs). The SPS written without a sample clip says 23.976 fps in its timing info even when the speed is measured from the sound (players use the container's rate; harmless so far). HEVC phone file still fails without a sample clip. AAC without an index: not tried.
TRIED     "Sharpest local dip" of chroma blockiness (picked 7 and 9, truth 0). An edge-excess measure (rises steadily with the offset: useless). Blockiness for B weighting (picked default where the stream uses implicit).
FINDINGS  Earlier hand checks used the WinGet ffmpeg, which made the colour step fail and fall back to 0, so 3.3.0's colour bug only shows with the bundled ffmpeg (what the app ships). x264's settings text holds the final PPS values (checked on preset medium: chroma_qp_offset=-2, weightb=1 = PPS -2 and 2).
NEXT      Ali: C4/C5 with real footage. Fresh sessions: HEVC without a sample clip; AAC sound without a sample clip.
## Log                       (append only, dated, real numbers; always last)
- 2026-11-22 project file created. Found: Electron 38.8.6, app 3.1.0, bundled FFmpeg n7.1 (LGPL slim), Node 24.21 on PATH, WinGet ffmpeg on PATH. No git, no build scripts in folder. Full assessment written; 9 tests run (4 pass, 5 fail as listed).
- 2026-11-22 3.1.1: fixed A1–A12 + small issues + interface problems (flat health map, check points by time with after-hole points, empty-state panel, Advanced fold, collapsible log, output name/folder, focus outlines, reduced motion, text contrast 4.0→5.0:1+, codec names). Also found and fixed: verify check points shifted by the file's start time. Tests 4/26 → 26/26. Backup at _backup/app-3.1.0-original.
- 2026-12-02 UI audit (UI-AUDIT.md, 22 findings, 23 screenshots; real app run 14 times quietly). Save point b297a8e. 3.2.0: all findings applied in three groups, each re-run on the real exe. New tests/ui.js: 21/21. Engine 26/26. Helpers: Codex fresh-eyes x2, Opus code review x1 (12 bugs fixed). One incident: start-up crash showed error boxes during a test run (fixed, guarded).
- 2026-12-02 (later) Ali's four follow-ups applied (space check, Advanced, hover tips, Settings button). Engine 27/27, UI 22/22. Committed as the second save point.
- 2026-12-02 (evening) Right panel rebuilt to Ali's mockup. UI 23/23, engine 27/27. Saved as 4b0ee7e.
- 2026-12-02 (night) Packaging and GitHub (N-007). electron-builder 26.18 + electron-updater 6, Electron 38.8.6, app left in resources/app. Installer 100.6 MB, portable 92.9 MB. Engine 27/27, UI 24/24 on the built app, portable 9/9, install + self-update 14/14, all quiet. Codex: stills for the README footage (Astra) and a code review (Sol, 5 of 8 findings fixed). Public repo created and pushed. Not checked: a real GitHub-to-installed update between two releases, uninstaller pages, SmartScreen.
- 2026-12-02 (night) 3.2.0 published on Ali's "Publish now" with `npm run release -- --built` (the tested files, commit 31ad1dd). Checked after publishing: 4 assets (installer 105,528,956 bytes, portable 97,363,294), releases/latest/download/latest.yml says 3.2.0 and its sha512 matches the local installer, both README download links answer with the right sizes.
- 2026-12-04 Technical audit (N-008), Astra second opinions on engine and app (24 claims, checked one by one). Reproduced: 45-min 60 fps lost-index MP4 analysed as ready then failed ("Maximum call stack size exceeded" at mp4.js:527; limit 120k-150k frames in Node and Electron); disk-full crash of the CLI writer (app's engine process catches it). Engine 27/27, UI 24/24 before changes.
- 2026-12-04 3.2.1 (N-009 "Fix all"): all 7 findings + small cleanups. Astra review of the diff: 7 points, 5 fixed (time scale upper bound, close() error on Windows, I/O error from a failing source, settings fallback, save folder = original's folder). New tests T1-T9 + UI save-folder-missing. Engine 36/36, UI 25/25 built, portable 9/9, install + update 14/14. Not committed.
- 2026-12-04 3.2.1 committed (9f222b3), pushed, and published with `npm run release -- --built`. Checked after publishing: 4 assets (installer 105,529,536 bytes, portable 97,363,847, both equal to the local files), releases/latest/download/latest.yml says 3.2.1 and its sha512 matches the local installer, both README download links answer 200 with the right sizes.
- 2026-12-06 N-011/N-012. Researched no-sample repair (Codex for the open-source survey, repos checked with gh). LICENSE replaced (was Electron's). Built "Try without a sample clip" (3.3.0): first run of the dormant no-index code found 264 of 3,000 frames and could not rebuild the settings; fixed the walk (size limit, learnt signature, overlap rule), H.264 settings without timestamps, codec detection. Generated test files: clean 720p25 3,000/3,000 frames, 1080p50 PCM 1,000/1,000, 1080p25 24-bit PCM 500/500, HEVC+AAC phone 600/600, 4K intra 75/75, all 0 decode errors; walk 7.5-41 MB/s. Engine 44/44, UI 26/26 on the built 3.3.0, quiet. Not committed.
- 2026-12-07 N-013/N-014. Sped up the frame walk behind "Try without a sample clip" (still 3.3.0, not committed). Fix 2: block search with a header table instead of one call per byte. Fix 1: next frame tried where the repeating sound gap says it is. Found by profiling: the deep check read each frame ~3 times and read fake megabyte-long "frames" in full; now cached per position and read in growing pieces, stopping at the first bad pattern (3.8 GB read for a 20 MB file -> 20 MB). Walk, best of 3, file in memory: 1080p50 PCM 5.69 -> 0.13 s (45x), 1080p25 24-bit PCM 2.67 -> 0.06 s (46x), HEVC+AAC phone 0.31 -> 0.07 s (4.7x), 4K intra 1.79 -> 0.30 s (6x); frame lists identical before and after on all four. Whole check of the cut 1080p50 file: 4.3 s, of which ~4 s is the fixed H.264 settings recovery (trial decodes), not the walk. Engine 44/44, UI 26/26 on the rebuilt 3.3.0, quiet.
- 2026-12-07 N-015. Timed a 4.2 GB 1080p50 camera-style test file (5:30, 16,500 frames, PCM, index cut off; file in memory, 64 GB RAM, NVMe). Without a sample clip: total 20.4 s = zero scan 0.3, frame walk 6.6 (all 16,500 found), settings recovery 4.5, test decode 0.6, rebuild 6.4, verify 1.8; verify FAILED 0/5 (1 reference frame chosen, stream needs 4). With a sample clip: total 10.7 s = index from the sample 2.9, test decode 0.8, rebuild 4.9, verify 1.8; verify 5/5. Conclusion: multi-core work not worth it now (a few seconds at most); a real first read is limited by the drive.
- 2026-12-07 N-016. Fixed the reference count without a sample clip: after the first-GOP trial, up to 4 more GOPs spread through the 600-frame sample (or the whole sample when keyframes are rare) are decoded side by side; the smallest count clean in all wins. New fixture h264-pcm-720p50-grain (12 s, reproduces it: 3 refs chosen, 0/5 verify) and test N6 (FAIL 14 error lines before, PASS after). 4.2 GB file: 2 refs chosen, verify 5/5, full decode of 16,500 frames 0 errors, 18.1 s total. Engine 46/46, UI 26/26 on the rebuilt 3.3.0, quiet. Not committed.
- 2026-12-07 N-017. Released 3.3.0: CHANGELOG dated 2026-12-07, docs/RELEASE-NOTES-3.3.0.md; rebuilt and re-ran npm test on the shipped build (engine 46/46, UI 26/26, quiet, no Electron left); package checked (no tests folder, no media, no personal email); commit dab207c pushed; npm run release -- --built. On GitHub: Setup 105.5 MB, blockmap, Portable 97.4 MB, latest.yml (version 3.3.0, sha512 matches the local installer); README download links resolve. Not checked: an installed older copy offering the update. No claude.ai page for this app.
- 2026-12-07 Sound without a sample clip (session started from the 3.3.0 session). The walk now keeps the stretches it skips; uncompressed sound in them is recognised by smoothness (16/24-bit, byte order, 1-8 channels), placed on a sample clock and used to measure the speed. 3 PCM camera test files: sound byte-identical to the original, every picture at its original time, both streams start at 0, 0 decode errors, speed 50/25/50 measured. HEVC+AAC phone file: AAC refused as sound (stays as before). Found two older problems while comparing pictures with the original (B weighting on 1080p50: PSNR 23 dB; HEVC phone file not rebuildable without a sample clip), both also in 3.3.0, not fixed. Engine 51/51, UI 27/27 on the rebuilt build, quiet. Not committed.
- 2026-12-07 N-018. Released 3.4.0: version bump, CHANGELOG 3.4.0, docs/RELEASE-NOTES-3.4.0.md, README wording (four places said "without sound"). Rebuilt and ran npm test on the shipped build (engine 51/51, UI 27/27, quiet, no Electron left); package checked (no tests folder, no media, no personal email); commit be033d0 pushed; npm run release -- --built. On GitHub: Setup 105,538,508 bytes, blockmap, Portable 97,373,630, latest.yml (version 3.4.0, sha512 matches the local installer); README download links resolve to the new files. Not checked: an installed older copy offering 3.4.0. No claude.ai page for this app.
- 2026-12-07 N-019. Fixed pictures without a sample clip. A new test comparing every rebuilt picture with the original (bundled ffmpeg, like the app) failed on 3 of 4 H.264 camera files: B weighting wrong on 1080p50 (376/1000 identical), chroma QP offset guessed 7 (grain, chroma PSNR 17 dB) and 9 (4K intra, 6-7 dB) instead of 0. Now: x264 settings text when present, else default 0 unless another offset is 5% less blocky, and B weighting by fit between neighbouring pictures. 5 files with the text and 4 without (incl. new x264 "medium" file, offset -2): all pictures identical. Engine 61/61, UI 27/27 on the rebuilt build, quiet. Not committed.
- 2026-12-07 N-020. Released 3.4.1 (fix only: "General performance and stability improvements."). Rebuilt and ran npm test on the shipped build (engine 61/61, UI 27/27, quiet, no Electron left); package checked (no tests, no media, no personal email); commit 3b4018b pushed; npm run release -- --built. On GitHub: Setup 105,538,967 bytes, blockmap, Portable 97,368,264, latest.yml (version 3.4.1, sha512 matches the local installer); download links resolve to the new files. Not checked: an installed older copy offering 3.4.1.
