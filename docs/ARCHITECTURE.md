# VideoRescue: how the app is put together

Keep this file current in the same commit as the code. PROJECT.md says where the work stands; this says how things fit.

## The pieces

| Where | What it does |
|---|---|
| `resources/app/main.js` | Electron main process: the window, settings file, Windows file pickers, right-click menu, taskbar. |
| `resources/app/updater.js` | Updates: one state object, pushed to the page. An installed copy downloads with electron-updater and offers "Restart to update"; a portable copy only looks at the latest GitHub release. |
| `resources/app/package.json` | The app's manifest. The one place the version number lives; `repository` is the GitHub page the app links to and updates from. |
| `resources/app/preload.js` | The only bridge between the page and the main process (`window.vr`). The page runs sandboxed. |
| `resources/app/engine/*` | The repair engine, run in a separate process (`worker.js`, messages through `dispatch.js`). No interface code. |
| `resources/app/renderer/index.html` | The one window: first screen, file screen, side panel, all dialogs. |
| `resources/app/renderer/app.js` | Page logic: checking a file, the verdict, repair, result, dialogs, menus, shortcuts, drag and drop. |
| `resources/app/renderer/screens.js` | About, What's new, the first-run tour, update status, the "still working" question on close. Loaded before `app.js`; nothing runs until `app.js` calls `initScreens()` and `startScreens()`. |
| `resources/app/renderer/styles.css` | One stylesheet. Tokens at the top (colours, sizes, radius), dark by default, light under `prefers-color-scheme: light`. |
| `resources/app/CHANGELOG.md` | The one source for "What's new" (the newest section is shown in the app). |
| `package.json` (root) | Build settings (electron-builder) and the scripts: `npm start`, `npm run dist`, `npm test`, `npm run release`. No version here. |
| `build/` | Installer look: `installer.nsh` (pages, colours, words), the icon and the artwork. |
| `scripts/build.cjs`, `scripts/publish.cjs` | Build into `release/` and check the result; publish a GitHub release. |
| `tools/` | `installer-art.*` (draws the installer pictures), `installer-check.ps1` (clicks through an installer on a hidden desktop), `readme-shots.cjs` (README screenshots). |
| `tests/run.js` | 46 engine tests (N1-N5: rebuild without a sample clip, on camera-style fixtures from `tests/fixtures.js`). |
| `tests/ui.js` | UI checks against the real app, run quietly. `--built` uses `release/win-unpacked`. |

The app code is plain JavaScript in `resources/app`; there is no bundler. `npm run dist` packs it (as `app.asar`) with Electron 38 and the bundled FFmpeg into `release/`: the installer, the portable exe and `win-unpacked`. How to build, test and release: [DEVELOPING.md](DEVELOPING.md).

## Screen states (app.js)

- `state.busy`: a check, repair or result check is running. The main button is replaced by the progress block with Cancel.
- `state.done`: a repair finished. The result box takes the verdict's place; the main button becomes "Play repaired video".
- `state.repairedInPlace`: the original was patched; a second in-place repair is refused until Undo.
- `setState('error' | 'dead' | 'needsref' | 'healthy')` puts a class on `<body>`; the stylesheet hides the sections that would contradict the verdict in that state.
- Engine text is never changed. It is reworded where it is shown: `plainIssue()` for diagnosis lines, `plainInfo()` for progress lines, `friendly()` for common errors, `rawMsg()` strips Electron's error wrapper. The check for an unfinished download reads the engine's raw text, so do not reword it at the source.

## Rules that break things when missed

- **Cancel is not an error.** Electron wraps engine errors as `Error invoking remote method 'engine': Error: …`. Always test with `isCancel(e)` / `rawMsg(e)`, never `e.message` directly.
- **Dialogs are the app's own.** `ask()` for questions and messages, `openModal()` / `closeModal()` for everything else. They make the rest of the window `inert`, move the keyboard in, and give it back. No `alert`, `confirm`, `dialog.showMessageBox` or new Windows message boxes. Windows file pickers are the only exception. (The finish notification is still a Windows one, with an off switch in Settings.)
- **Closing while busy** goes main → page (`confirm-close`) → `ask()` → main (`close-confirmed`). If the page has crashed or hung, main closes without asking. Undo counts as busy (`state.phase = 'undo'`).
- **Test switches work only in a development copy:** `QUIET` in `main.js` needs `VR_AUTOTEST` *and* a `tests/ui.js` next to the exe (or an unpackaged run). An installer must never ship the `tests` folder. When you search-and-replace in `main.js`, remember `!!process.env.VR_AUTOTEST` contains `!process.env.VR_AUTOTEST`.
- **A broken start must not show an error box during tests:** the first line of `main.js` turns a start-up crash into a quiet exit (code 70) when `VR_AUTOTEST` is set. Run one check (`--only first-screen`) after any change to `main.js` before running the whole suite.
- **Long recordings have hundreds of thousands of frames.** Never spread a per-frame list into a call (`Math.max(...frames)`): beyond about 120,000 items it overflows the stack. Use a loop.
- **ffmpeg's exit code counts.** A run that writes the result must fail on a non-zero exit (`ff.writeError()` turns "No space left on device" into an ENOSPC the page words plainly). The salvage remux expects input errors, so there a non-zero exit fails only on a write error (`ff.writeFailed()`) or when the copy has no length (ffmpeg stopped before finishing it).
- **`StagedWriter` reports a failed background write on the next write/flush/close**, and `close()` always closes the file. Don't await its in-flight writes anywhere else.
- **Text from inside a video file is untrusted.** Codec names, language codes and engine messages go through `esc()` before they reach `innerHTML`.
- **Explanations are tips.** In the side panel an explanation lives in `data-tip` on the row (shown on hover and on keyboard focus, read out through `aria-description`), marked by a small "i". The reason an option can't be used is status, not explanation, and stays visible. Sample clip and Technical log sit under Advanced (`#advancedFold`), which opens by itself when a sample clip is needed.
- **Free space:** `spaceNeeded()` in the engine counts only the data still in the file. The report carries it as `spaceNeeded`; the page uses that figure, never the file size, when it talks about room.
- **The right panel follows Ali's mockup** (`docs/ui-audit/panel-mockup.webp`). Its rules are the last block of `styles.css`. Order: title, Progress with status dot (`setProgLine(text, tone)`), Repair mode + Output file, Recovery options, Advanced, main button pinned to the bottom. After a repair (`body.is-done`) the buttons move up under the status.
- **Colour roles:** accent (teal) only for actions and selection; green, amber, red only for status; red in the damage strip is also striped. Text sizes are 12, 13, 14, 16, 20 and weights 400 and 600. Add nothing outside the tokens.
- **Tour and What's new:** the tour shows only on a fresh install (no settings file), in two halves (`tourDone`, `tourFileDone`). What's new shows once when `lastSeenVersion` differs from the running version, never on a fresh install.
- **Updates:** all of it is in `updater.js`; the page only draws the state it is sent (`setUpdate()` in `screens.js`). The installed copy (it has `resources/app-update.yml` and is not the portable exe) checks on start and every six hours, downloads in the background, and installs on "Restart to update" or when the app is next closed. The portable exe and loose copies only say that a new version exists and open the download page; they say that they don't update themselves. "Restart to update" is refused while a repair runs. Release notes shown before updating are the first list of the GitHub release's notes, so keep "What's new" as the first list there.
- **The portable exe unpacks itself to a temporary folder on every start.** Anything that must outlive the run (right-click menu, Start-menu shortcut) uses `EXE` in `main.js` (`PORTABLE_EXECUTABLE_FILE`), never `process.execPath`.
- **Release file names carry no version** (`VideoRescue-Setup.exe`, `VideoRescue-Portable.exe`), so the README's download button never goes stale. Don't rename them: installed copies look for the installer by that name.
- **Uninstalling** removes the right-click entries only if they point at the installed copy (`customUnInstall` in `build/installer.nsh`), and never during an update.
- **Settings file:** only add fields. Unknown fields from a newer version are kept. `saveSettings()` writes `settings.json.tmp` and swaps it in, so a crash never leaves half a file.
- **The save folder may be gone** (an unplugged drive): `adjust-output` then keeps the copy next to the original and the page says so; `repair()` refuses an output folder that doesn't exist with its own sentence, never "can't find this file".
- **The window only shows the app's page:** `will-navigate` and new windows are refused in `createWindow()`, because any page in that window would get `window.vr`.
- **Rebuild without a sample clip (3.3.0).** A camera MP4/MOV whose index was never written asks for a sample clip (`plan: 'needs-reference'`, `canTryWithoutSample`). "Try without a sample clip" re-analyses with `noSample: true`; `mp4noref.analyze` then runs with `requireTables: false` and walks the media data by NAL structure (`mapVideoOnly`). The result is `plan: 'mp4-noref'` with `noSample` and `nr.pictureOnly`: picture only, frame rate guessed (file name, else 23.976) unless the user picks one (`repair(..., { fps })` → `setFrameRate`, which only rescales the clock because the frames are numbered 0, 1, 2…). Things that break when missed:
  - The walk steps over sound, and sound (or the inside of a picture) can pass for a frame start. Its three guards must stay: the NAL size limit that follows the frames seen (4 MB, or 3× the biggest frame), the stream signature learnt from the first 300 frames (NAL headers, slice headers, picture types, PPS), applied with cheap header reads *before* the deep emulation-byte scan, and the overlap rule (`pickStart`), which runs only once the signature is known. Tests N4 reproduce each case that went wrong.
  - The reference-frame count is tried on the first GOP, then confirmed on up to four more GOPs spread through the 600-frame sample (`5b` in `h264.js`, decoded in parallel): a stream may reach further back only now and then, and a count found on one GOP alone gave a broken copy (test N6).
  - H.264 settings recovery needs timestamps in the normal path; without them (`noTimestamps`) frame numbering and display order come from the slice headers (`layoutWithoutTimestamps` in `h264.js`).
  - Speed (2026-12-07): `nextStart` reads growing blocks and filters every byte position with a table of allowed NAL headers (`headOk`) and the length's top byte before calling the full check (`startsHere`); `guessStart` first tries where a sound gap seen at least twice puts the next frame. The deep check (`nalSane` in `mp4.js`) is cached per position when the reader carries `hr.sane`, and reads in growing pieces (overlapping by 2 bytes) so a fake start claiming megabytes fails after a few kilobytes. Keep the guess limited to repeating gaps and keep the full check on every guessed position: both stop a guess from skipping a real frame.
  - Codec detection without an index (`detectCodecByWalk`) prefers the reading that starts on a keyframe and accounts for the most data; counting frames picks the wrong codec, because the wrong one finds many short fake frames.

## Testing quietly

- `npm test` runs the engine tests and then the interface checks on the built app. By hand: `node tests/run.js` (engine), `node tests/ui.js --built` (interface, on `release/win-unpacked`; without `--built`, on a loose copy next to `tests/`). One check: `--only cancel`. Screenshots: `--shots <folder>`.
- UI checks start the real app with `VR_AUTOTEST=1 VR_HOLD=1`: the window is see-through, click-through, unfocusable and shown without focus (`QUIET` in `main.js`). Each check gets a throw-away profile (`--user-data-dir`), so the real settings, right-click menu and clipboard are untouched. The run ends by confirming no test window ever came to the front.
- Test-only switches, honoured only in quiet runs: `VR_HOLD` (don't run the built-in screenshot script), `VR_THEME=light|dark`, `VR_REPO` (without it a quiet run has no GitHub page and never touches the network), `VR_UPDATE_FEED` (a local file instead of GitHub), `VR_UPDATE_KIND=installed` (play a download through to "ready"), `VR_WIN_W` / `VR_WIN_H`.
- Tests never click "Copy", "Get the update" or "Open the GitHub page". In a quiet run "Restart to update" only closes the app.
