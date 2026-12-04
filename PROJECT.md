# VideoRescue
Owner: Ali. Started before 2026-11-20 (v3.1.0 built 2026-11-20). Project file created 2026-11-22.
Read this before doing anything. Claude updates it at the end of every session.

## One sentence
A Windows desktop app that repairs damaged or unfinished video files (MKV rebuild, lost-index MP4/MOV, salvage of other containers) without touching the original unless asked.

## Current state            (rewritten every session, 15 lines max)
Works:   3.2.1 RELEASED 2026-12-04 (https://github.com/alistotleLB/VideoRescue/releases/tag/v3.2.1, commit 9f222b3): fixes from the technical audit (7 findings + small ones), see Log. Branded installer that updates itself, portable exe, README.
         Checked on the 3.2.1 build, all quietly: engine 36/36, interface 25/25 on the built app, portable exe 9/9, install + self-update 14/14 (an installed 0.0.1 test copy updated itself to 3.2.1).
Broken:  nothing known.
Not done: code signing (Windows shows "Windows protected your PC"); the time-based "repair strip" redesign; older feature list (batch queue, full-file check, video-only MP4 rebuild, report export, Electron upgrade from 38).
Next:    Watch the first real update from GitHub (3.2.0 -> 3.2.1) on an installed 3.2.0 copy: checklist C3 step 7. Start the next piece in a fresh session.
Not yet tried by Ali: everything in 3.1.1, 3.2.0 and 3.2.1, the installer, the portable exe, updating.
Waiting on Ali: checklist C3 (now including the 3.2.0 -> 3.2.1 update); whether he wants the redesign.

## Ali's goals              (his exact words, dated; never reworded)
"Please go over this project, and asess it from the grounds up. 1- predict any potential problems 2- propose enhancements, features. 3- Propose debugs." - Ali, 2026-11-22
"Execute all the fixes proposed above , use any skills that will help with the implementation of these changes." - Ali, 2026-11-22
"I want to prepare this product for public release via github and as a windows app. Use the below prompt to audit the UI, and use the devibify skill to make the design more original." - Ali, 2026-12-02
"apply all. Use helpers where benefitial." - Ali, 2026-12-02
"Package VideoRescue as a windows app, and add it to github." - Ali, 2026-12-02
Claude's reading (2026-12-02): a build that makes the installer and the portable exe, self-updating, the branded installer, a public GitHub repository with the README; publishing the first release is asked separately (asked the same day: "Publish now").
Claude's reading (2026-12-02): "apply all" = all 22 numbered findings of UI-AUDIT.md, within the current look. The optional redesign (audit section 5) was not a finding and was not started.
Claude's reading (2026-11-22): fix every bug in sections A (A1–A12 + smaller ones) and the interface problems in section D; features (C) and the redesign direction are proposals, not fixes.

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
| Unfinished MP4, index fully lost | cli.js on test file | rebuild without sample | Claude | FAIL — still asks for a sample (feature C5, not done) |
| MP4 hole remux decode errors | full decode | 0 | Claude | not re-run; remux keeps corrupt AAC frames (known, unchanged) |
| UI checks (23: states, wording, cancel, keyboard, sizes, scaling, tour, What's new, About, light/dark contrast, close question) | node tests/ui.js | 21/21 pass, no test window in front | Claude | PASS 23/23 (2026-12-02) |
| Automatic suite after 3.2.0 | node tests/run.js | 27/27 pass | Claude | PASS 27/27 (2026-12-02, again on the packaged build) |
| UI checks on the built app (24: the 23 + self-update) | node tests/ui.js --built | 24/24 pass, no test window in front | Claude | PASS 24/24 (2026-12-02) |
| Portable exe as shipped | node tools/portable-check.cjs | 9/9: starts, own FFmpeg, says it doesn't update itself, survives a second start | Claude | PASS 9/9 (2026-12-02) |
| Install + self-update, end to end | node tools/update-e2e.cjs | 14/14: branded installer pages, old copy downloads and installs the new one, nothing in front, right-click menu unchanged | Claude | PASS 14/14 (2026-12-02) |
| A real installed copy updates from GitHub | Ali: checklist C3 (needs a second release) | offers the new version, installs, shows What's new | Claude | not run — only possible once 3.2.1 or later exists |
| Technical audit fixes (T1-T9: 45-min lost-index MP4, ffmpeg write failures, disk full, in-place cut between blocks, damaged time scale, Undo when already original, missing save folder) | node tests/run.js T | all pass | Claude | PASS 9/9 (2026-12-04) |
| Automatic suite after 3.2.1 | npm test | 36/36 engine, 25/25 UI on the built app | Claude | PASS (2026-12-04) |
| Ali: checklist C1 | below | all OK | Ali | not run (superseded by C2) |
| Ali: checklist C2 | below | all OK | Ali | not run |

### Known failures
- Unfinished MP4 with the whole index lost asks for a sample video (since 2026-11-22). Needs feature C5.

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

## Handoff                   (replaced each session)
STATE     3.2.1 is released (tag v3.2.1 = commit 9f222b3, pushed); release\ holds the same files the tests ran on. Nothing installed on this PC (the e2e test copy was removed).
CHANGED   Engine: mp4.js + mp4noref.js (no Math.max spread; index sanity; writer always closed; ffmpeg exit code), ffmpeg.js (writeFailed/writeError), repair.js (remux exit code + unfinished-copy check, missing output folder), io.js (StagedWriter errors and close), mkv.js (cut between blocks in place, time scale check, Undo when already original), h264.js (debug line out). App: main.js (save folder fallback, settings .tmp swap + fallback load, no navigation), updater.js (no fake download when electron-updater is missing), renderer/app.js (save-folder notice). scripts/build.cjs (portable version + blockmap checks). tests: run.js T1-T9, fixtures.js (45-min fixture), ui.js save-folder-missing. Version 3.2.1, CHANGELOG, docs/RELEASE-NOTES-3.2.1.md, ARCHITECTURE.md rules, DEVELOPING.md. Repo: docs/history/, README.txt x2 deleted, _backup untracked.
TESTS     engine 36/36; UI 25/25 on the built app; portable 9/9; install + update 14/14 (0.0.1 -> 3.2.1). Nothing came to the front.
OPEN      Not seen by a machine: a real GitHub update 3.2.0 -> 3.2.1 (C3 step 7), uninstaller pages, SmartScreen. The no-sample MP4 route with partly surviving tables (mp4noref.js:546) was fixed by inspection; no long fixture for it.
TRIED     Checking the blockmap by BLAKE2b checksum: Node can't make the 18-byte digest; the build checks its total size instead.
FINDINGS  Electron's utility process does not crash on unhandled rejections (plain Node does), so the disk-full crash only hit the CLI. A killed ffmpeg MKV shows "Duration: N/A"; a finished one shows its length.
NEXT      Ali runs C3 with a 3.2.0 install: it should offer 3.2.1, install it, then show What's new once. Then fresh session for the next piece.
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
