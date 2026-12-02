# VideoRescue
Owner: Ali. Started before 2026-11-20 (v3.1.0 built 2026-11-20). Project file created 2026-11-22.
Read this before doing anything. Claude updates it at the end of every session.

## One sentence
A Windows desktop app that repairs damaged or unfinished video files (MKV rebuild, lost-index MP4/MOV, salvage of other containers) without touching the original unless asked.

## Current state            (rewritten every session, 15 lines max)
Works:   v3.1.1 in this folder (Workspace copy). All bugs A1–A12 + the small ones from ASSESSMENT-2026-11-22.md fixed; 26/26 automatic tests pass; real app checked with screenshots.
Broken:  nothing known. Not done (features / redesign, need Ali's choice): batch queue, undo centre, full-file check, video-only MP4 rebuild, time-based "repair strip" redesign, report export, auto-update, Electron upgrade.
Next:    Ali runs checklist C1 on this copy; then decide whether to copy 3.1.1 over "My Software\VideoRescue" (still 3.1.0) and rebuild the installer.
Not yet tried by Ali: everything in 3.1.1.
Waiting on Ali: checklist C1 (2026-11-22); where are the build/installer scripts?

## Ali's goals              (his exact words, dated; never reworded)
"Please go over this project, and asess it from the grounds up. 1- predict any potential problems 2- propose enhancements, features. 3- Propose debugs." - Ali, 2026-11-22
"Execute all the fixes proposed above , use any skills that will help with the implementation of these changes." - Ali, 2026-11-22
Claude's reading: fix every bug in sections A (A1–A12 + smaller ones) and the interface problems in section D; features (C) and the redesign direction are proposals, not fixes.

## What matters most
Never lose or damage the user's original video. (Claude's reading — to confirm with Ali.)

## Scope
In: the Electron app in `resources/app` (main.js, preload.js, cli.js, engine/*, renderer/*), bundled ffmpeg, tests/.
Out (for now): the installer (VideoRescue-Setup-3.1.0.exe) — its script is not in this folder.

## Decisions and why
- Repairs write `<name>.partial.<ext>` and rename on success. Why: a cancelled/failed/crashed repair must never leave a file that looks finished, and the final name is only touched once the result is whole.
- `ffmpeg.run()` rejects on Cancel and on timeout; decode experiments pass `softTimeout: true`. Why: real work must never treat a killed ffmpeg as success, but a stuck decode experiment is just a failed attempt (old behaviour kept there).
- Undo journal v2 (`VRUNDO02`) stores the repaired size + md5 of the patched spots; v1 journals still undo without the check. Why: Undo on a changed file would corrupt it.
- A second in-place repair is refused while `.vrundo` exists (journal opened with `wx`). Why: overwriting the journal made the original unrecoverable.
- Right-click menu is re-pointed only if the old .exe no longer exists; the VR_AUTOTEST hook never touches menu/shortcut. Why: several copies exist on this machine.
- Verify passes `-ss` relative to the file's start time and counts "no picture decoded" as an error. Why: ffmpeg's input -ss counts from start_time; files with a lost start were checked at the wrong times (and past the end) and reported clean.
- Engine messages go through `engine/dispatch.js` (one AbortController per job). Why: a quick request mid-repair replaced the shared controller and broke Cancel; also makes it testable without Electron.
- Window runs with `sandbox: true`; open/show only files the app analysed or wrote.

## How to build and run
Build: unknown — package.json lists @electron/packager and resedit but no build script; not in this folder. Ask Ali. (App code is loose JS in resources/app, so edits there change this build directly.)
Run:   `VideoRescue.exe` in this folder.
Test:  `node tests/run.js` (26 tests, ~35 s; first run builds test videos in %TEMP%\videorescue-tests with the WinGet ffmpeg). Filter: `node tests/run.js A3`.
       UI screenshots: env VR_AUTOTEST=<file> VR_SHOTS=<dir> [VR_SETTINGS=1] [VR_MODE=inplace] [VR_STOP_AFTER_ANALYZE=1], then run VideoRescue.exe.
Backup of the original 3.1.0 code: `_backup/app-3.1.0-original`.

## Machine and tool quirks  (add the moment a trap is found)
- Three copies of the app exist (Desktop\My Software = 3.1.0 and owns the right-click menu, Desktop\My Software - Workspace = 3.1.1, Desktop\delete = older).
- Bundled ffmpeg has no lavfi/test inputs and can't encode H.264; use the WinGet ffmpeg on PATH to make test clips.
- Bash cwd resets to the project root after each call; use absolute paths. Heredoc JS with `\\.` regexes failed to match — write patch scripts to a file instead.
- PowerShell `Remove-Item` on scratchpad wildcards is blocked; use new random sub-folders instead.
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
| Ali: checklist C1 | below | all OK | Ali | not run |

### Known failures
- Unfinished MP4 with the whole index lost asks for a sample video (since 2026-11-22). Needs feature C5.

### Target changes          (old target stays written here)
- (none)

### Ali's checklists
- C1: build 3.1.1, `Desktop\My Software - Workspace\VideoRescue\VideoRescue.exe`. Steps in the 2026-11-22 report. Result: pending.

## Ali's notes               (every request/feedback, word for word)
| Id | Date | Ali's words | Status |
|----|------|-------------|--------|
| N-001 | 2026-11-22 | "Please go over this project, and asess it from the grounds up. 1- predict any potential problems 2- propose enhancements, features. 3- Propose debugs. Use Project keeper and frontend design skills." | done 2026-11-22 (ASSESSMENT-2026-11-22.md) |
| N-002 | 2026-11-22 | "Execute all the fixes proposed above , use any skills that will help with the implementation of these changes." | done 2026-11-22 (3.1.1) — guessed: "fixes" = sections A + D problems, not the C features / redesign |

### Approved and locked     (changing these needs Ali's yes)
- (none)

## Lessons
- Launching a second copy of the app for testing changed Ali's right-click menu / cause: start-up re-pointed the menu to whichever exe ran / rule: fixed in 3.1.1; still check `HKCU\Software\Classes\SystemFileAssociations\.mkv\shell\VideoRescue\command` after UI tests.
- A "missing thumbnail" looked cosmetic but was the verify check landing past the end of the file / cause: ffmpeg -ss counts from start_time / rule: chase every small test mismatch to its cause before calling it cosmetic.
- Two first-run test failures were test mistakes (bundled ffmpeg has no lavfi; fixture wiped the mdat marker) / rule: check a RED failure fails for the intended reason before writing the fix.

## Handoff                   (replaced each session)
STATE     3.1.1 in the Workspace copy: all assessed bugs fixed, 26/26 tests, real app screenshots fine. "My Software" copy still 3.1.0.
CHANGED   engine/ffmpeg.js, repair.js, mkv.js, mp4.js, mp4noref.js, scan.js, worker.js, new dispatch.js; main.js, preload.js; renderer app.js, index.html, styles.css; package.json 3.1.1; READMEs; new tests/ (run.js, fixtures.js).
TESTS     node tests/run.js: 26 passed, 0 failed. Real app: hole repair 8/8 check points, in-place + reopen shows Undo, menu unchanged.
OPEN      Not tested automatically: close-during-repair dialog, save dialog (.mp4/.mov filter, refusing the original), drag-and-drop under the sandbox, Windows notification — on Ali's checklist C1.
TRIED     —
FINDINGS  ffmpeg input -ss is relative to start_time (verify bug, now fixed). The old journal format VRUNDO01 is still accepted by undo.
NEXT      Ali runs C1; then decide on copying 3.1.1 to "My Software" + installer, git, and which features (C list) to build.

## Log                       (append only, dated, real numbers; always last)
- 2026-11-22 project file created. Found: Electron 38.8.6, app 3.1.0, bundled FFmpeg n7.1 (LGPL slim), Node 24.21 on PATH, WinGet ffmpeg on PATH. No git, no build scripts in folder. Full assessment written; 9 tests run (4 pass, 5 fail as listed).
- 2026-11-22 3.1.1: fixed A1–A12 + small issues + interface problems (flat health map, check points by time with after-hole points, empty-state panel, Advanced fold, collapsible log, output name/folder, focus outlines, reduced motion, text contrast 4.0→5.0:1+, codec names). Also found and fixed: verify check points shifted by the file's start time. Tests 4/26 → 26/26. Backup at _backup/app-3.1.0-original.
