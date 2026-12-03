# VideoRescue 3.1 — full assessment (2026-11-22)

Scope: the packaged app in this folder (`resources/app`, ~5,500 lines of JS, Electron 38.8.6, bundled FFmpeg 7.1).
Every item marked **[confirmed]** was reproduced this session on synthetic test copies in the scratchpad
(none of Ali's videos were touched). Items marked **[from code]** were found by reading the code and were not reproduced.

Test files used: a 2-minute 720p H.264 + AAC clip (made with ffmpeg), damaged five ways:
lost MKV header, three 2 MB holes + cut-off end, unfinished MP4 with lost index, MP4 with a hole + cut-off end, TS with a hole.

---

## A. Bugs to fix (ranked by harm)

### A1. Choosing the original file as the save location destroys it — [confirmed]
"Change location…" lets you pick the damaged file itself (Windows asks "replace?"). The repair opens the output
for writing first, which empties the original before it is read. Test: 56.8 MB original → 713 bytes, unrecoverable.
- Where: `renderer/app.js:424`, `main.js:128`, `engine/mkv.js:461` (`StagedWriter` opens with `'w'`), same for the
  remux / MP4 paths (`ffmpeg -y`).
- Fix: in `repair()` refuse when `path.resolve(out)` equals the source (case-insensitive on Windows); also refuse in
  the save dialog handler. Never write to the final name directly: write `name.partial`, rename at the end.

### A2. Cancel reports success and leaves a cut-off file — [confirmed]
`ffmpeg.run()` resolves (does not fail) when it is killed by Cancel or by its timeout. The remux path only checks
"output bigger than 1 KB", so a cancelled salvage is reported as finished. Test: cancelled after 0.15 s →
"success" with 19.6 MB of a ~64 MB file. Same pattern in the camera-recording path: cancelling during the AAC→PCM
step lets the final mux run on a half-written WAV and report success.
- Where: `engine/ffmpeg.js:309-331`, `engine/repair.js:378-382`, `engine/mp4.js:624-647`.
- Fix: `run()` should reject with "Cancelled" when the signal fired, and with "Timed out" on timeout; check
  `signal.aborted` before starting each step; delete partial outputs on any failure.

### A3. A second in-place repair destroys the undo — [confirmed]
After an in-place repair the file has a good header, so analysing it again offers in-place repair again. Doing it
overwrites `<file>.vrundo`, so "Undo" can no longer restore the original download. Test: original ≠ result after undo.
(A single in-place repair + undo restores the file byte-for-byte — confirmed.)
- Where: `engine/repair.js:401`, `engine/mkv.js:650-660`.
- Fix: if a `.vrundo` already exists, refuse in-place (or chain journals: `.vrundo`, `.vrundo2`…). Store the
  repaired file's size + a hash of the patched spots in the journal and refuse Undo if the file changed since.

### A4. Opening a second copy of the app silently moves the right-click menu — [confirmed]
On start-up, if Settings say the menu points at a different .exe, the app re-points Explorer to itself. With several
copies on the Desktop (`My Software`, `My Software - Workspace`, `delete`), whichever ran last wins.
(This happened during today's test; it was put back to the `My Software` copy and checked.)
- Where: `main.js:172`.
- Fix: only re-point if the old .exe no longer exists.

### A5. Undo is lost once the window closes — [from code]
The Undo button only appears right after an in-place repair in the same session. If the app is closed, crashes,
or the repair fails half-way, the journal exists but there is no way to use it from the app.
- Fix: when a file is opened and `<file>.vrundo` exists, show "This file was patched in place — Undo".

### A6. Closing the window during a repair kills it with no warning — [from code]
`window-all-closed` kills the engine immediately; a new copy is left half-written (and looks finished by name).
- Fix: confirm before closing while busy; clean up the partial file.

### A7. Saving an MP4 / MOV result through "Change location…" forces `.mkv` — [from code]
The save dialog only offers "Matroska video", but unfinished-MP4 results are MP4 and camera results are MOV.
- Where: `main.js:129`. Fix: pass the extension of `report.output` to the dialog.

### A8. Output name for MP4/MOV results can overwrite an earlier repair — [from code]
The "is this name free?" check is done for `name.repaired.mkv`, then the extension is swapped to `.mp4`/`.mov`
without checking again; ffmpeg writes with `-y`.
- Where: `engine/repair.js:51-58, 111, 149`. Fix: pick the extension first, then find a free name.
- Related: "Repair again" writes to the same output path and silently overwrites the previous result.

### A9. A reference file chosen for one video is silently used for the next — [from code]
`state.reference` is never cleared when a different file is opened, and there is no way to remove it.
- Where: `renderer/app.js:317-321, 346`. Fix: clear on new file (or ask), add a "Remove" link.

### A10. The unfinished-MP4 writer can hang forever — [from code]
If ffmpeg dies while its input pipe is full, the code waits for a `drain` event that never comes.
- Where: `engine/mp4noref.js:595`. Fix: also settle the wait on the pipe's `error`/`close`, add a watchdog.

### A11. Cancel stops working if a second request arrives mid-repair — [from code]
The engine keeps one shared "cancel controller". The "Save to D:\" button is still clickable during a repair and
sends a request that replaces the controller, so Cancel then does nothing.
- Where: `engine/worker.js:254-279`, `renderer/app.js:313`. Fix: one controller per request; disable the button while busy.

### A12. "Repair failed" is shown when only the check failed — [from code]
`runRepair()` runs repair and verification in one try-block; if verification times out, the user is told the repair
failed even though the repaired file was written. Verification also ignores Cancel.
- Where: `renderer/app.js:376-391`, `engine/repair.js:446`.

### Smaller ones
- "Save to D:\" puts the file in the root of the drive (`D:\name.repaired.mkv`), not in a folder, and without the
  free-name check. (`renderer/app.js:314`)
- `holes.mkv` and `holes.ts` both become `holes.repaired…mkv`; the second gets "(2)" — confusing. Keep the
  original extension in the name when two files share a base name.
- The scan log says "read 49.4 MB of 47.4 MB" — the end checks are counted twice. (`engine/scan.js:261-267`)
- Resolution hints for unfinished MP4s are matched against the whole path, not the file name (a folder called
  "1080" changes the guess). (`engine/repair.js:105`)
- Space check for camera recordings ignores the temporary copy and the PCM audio (24-bit PCM ≈ 1 GB per hour per
  stereo track), so a repair can run out of disk late. (`engine/repair.js:350-351`)
- In-place repair is offered even when a download-manager marker (`.part`, `.fdmdownload`…) sits next to the file.
  Patching a file the download manager still owns can conflict with resuming it. Warn or disable.
- Single-instance: the second launch still runs the ready handler (starts an engine and window briefly) before quitting.
- `sandbox: false` in the window; the preload works sandboxed too, so turn it on. `open-path` / `show-in-folder`
  accept any path from the page; limit them to the last output.

## B. Risks to watch (predicted, not bugs yet)

1. **No version control and no build folder.** This folder is the packaged app only; there is no git, no
   packager/installer script, no tests. Three copies exist on the Desktop. One mistaken copy-over loses work.
2. **Electron 38 is out of support** (Chromium security fixes stopped). Plan an upgrade.
3. **Verification can miss damage.** It decodes 5 × 6 s. For a 2-hour film that is 0.4 % of the timeline; a hole
   between check points passes as "Video repaired". (Today the MP4 test was caught only because a check point
   happened to land on the hole: 1,337 decode errors at 0:48.) Add a check point right after every repaired hole.
4. **Quick scan can miss small holes** in big files: it probes one 16 KB block every `size/16384` bytes
   (≈6 MB for a 100 GB file). The copy step catches most of them later, but the health map and "% intact" may
   under-report.
5. **Silent PCM audio reads as "missing data".** Long runs of zero bytes in uncompressed audio look like download
   holes in the scan, so "% intact" can be wrong for camera files with a silent track.
6. **MKV detection after header loss** relies on a 4-byte marker in the first 64 MB; about 1 in 65 MP4s with a
   destroyed start will contain it by chance and be treated as MKV.
7. **Unsigned .exe** — SmartScreen warnings for anyone else who installs it.
8. **Unfinished MP4 with the whole index lost** (moov at the end, download stopped before it) always asks for a
   sample video, even for x264 files whose settings are inside the stream. Confirmed with the test file.

## C. Enhancements and features

Most useful first:
1. **Safe writing everywhere**: write to `*.partial`, rename on success, delete on failure/cancel (fixes A1, A2, A6).
2. **Batch queue**: drop a folder or several files; repair one after another; summary at the end.
3. **Undo centre**: list `.vrundo` journals found next to opened files; Undo / "Keep repair and delete journal".
4. **Verification that follows the damage**: check points after each hole + a "full check" button (decode the whole file).
5. **Video-only rebuild** for unfinished MP4s with no surviving index (when the codec settings can be rebuilt),
   instead of always asking for a sample.
6. **Health map in time, not bytes**, with the holes, lost start, check points and thumbnails all on one strip.
7. **Repair report** (save as text/HTML next to the output): what was lost, where, settings used.
8. **Automated test suite** from the five damaged test files used today (one command, pass/fail), run before every build.
9. **Auto-update check** (or at least "a new version exists").
10. **Drag-out**: drag the repaired file from the result card straight into DaVinci Resolve / Explorer.

## D. Interface review (frontend-design lens)

What works: the plain-language summary card, the step list, confidence chips, test-decode thumbnails.

Problems:
- **The health map shows fake detail.** Intact columns get a random-looking shade from `sin(i × 0.37)`
  (`renderer/app.js:83`). People read stripes as information; here they mean nothing. Use one flat colour for intact
  data, or encode something real.
- **Three separate timelines** (health map in bytes, check-point line, thumbnail strip) that don't line up — the
  check-point line has 5 points but the strip shows 4 thumbnails at different positions.
- **Empty state is cluttered**: repair mode, output "—", options and reference are shown before any file is chosen.
  Show only the drop zone until there is something to decide.
- **Developer options sit next to everyday ones** ("GPU for verification decoding", engine log). Move them under an
  "Advanced" fold.
- **Long output path** in monospace wraps over three lines. Show folder + file name, full path on hover.
- **No visible keyboard focus** (no `:focus-visible` styles) and smooth scrolling ignores "reduce motion".
- **Small grey text is too faint**: `#6b7787` on `#12161c` is about 4.0:1 for 11–12 px text (needs 4.5:1).
- **Look**: dark navy + one teal accent is the default "developer tool" look; nothing says *video repair*.

Proposed direction (one bold element, everything else quiet):
- Subject: an edit bay / film-repair bench. The signature element is a **repair strip** — one horizontal timeline
  in minutes:seconds that shows the recording as a reel: intact footage as frames, holes as cut-out gaps with
  splice marks, the lost start greyed off, and after repair the verification thumbnails sit *on* the strip at
  their real times with pass/fail marks. It replaces the health map, check-point line and filmstrip.
- Palette (tokens): bench `#14161A`, panel `#1C1F24`, film base `#2A2620` (warm, like acetate), intact `#C9B98F`
  (leader-tape cream for frames on the strip only), hole `#D2453A` (splice red), verified `#5FB58A`, text `#ECE8DF`,
  secondary text `#A9A398` (passes 4.5:1).
- Type: keep Segoe UI Variable for the interface (native, crisp on Windows); use a tabular-figures face for every
  time and size (e.g. Segoe UI Variable with `font-variant-numeric: tabular-nums`) instead of monospace everywhere.
- Layout: left = file + summary + repair strip (the story); right panel = only the decision (mode, where to save,
  Repair button); log and technical details folded away.
