# VideoRescue: how the app is put together

Keep this file current in the same commit as the code. PROJECT.md says where the work stands; this says how things fit.

## The pieces

| Where | What it does |
|---|---|
| `resources/app/main.js` | Electron main process: the window, settings file, Windows file pickers, right-click menu, taskbar, update check. |
| `resources/app/preload.js` | The only bridge between the page and the main process (`window.vr`). The page runs sandboxed. |
| `resources/app/engine/*` | The repair engine, run in a separate process (`worker.js`, messages through `dispatch.js`). No interface code. |
| `resources/app/renderer/index.html` | The one window: first screen, file screen, side panel, all dialogs. |
| `resources/app/renderer/app.js` | Page logic: checking a file, the verdict, repair, result, dialogs, menus, shortcuts, drag and drop. |
| `resources/app/renderer/screens.js` | About, What's new, the first-run tour, update status, the "still working" question on close. Loaded before `app.js`; nothing runs until `app.js` calls `initScreens()` and `startScreens()`. |
| `resources/app/renderer/styles.css` | One stylesheet. Tokens at the top (colours, sizes, radius), dark by default, light under `prefers-color-scheme: light`. |
| `resources/app/CHANGELOG.md` | The one source for "What's new" (the newest section is shown in the app). |
| `tests/run.js` | 27 engine tests. |
| `tests/ui.js` | UI checks against the real `VideoRescue.exe`, run quietly. |

The app code is loose files inside the packaged Electron folder, so editing `resources/app` changes this build directly. There is no build step in this folder yet.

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
- **Text from inside a video file is untrusted.** Codec names, language codes and engine messages go through `esc()` before they reach `innerHTML`.
- **Explanations are tips.** In the side panel an explanation lives in `data-tip` on the row (shown on hover and on keyboard focus, read out through `aria-description`), marked by a small "i". The reason an option can't be used is status, not explanation, and stays visible. Sample clip and Technical log sit under Advanced (`#advancedFold`), which opens by itself when a sample clip is needed.
- **Free space:** `spaceNeeded()` in the engine counts only the data still in the file. The report carries it as `spaceNeeded`; the page uses that figure, never the file size, when it talks about room.
- **The right panel follows Ali's mockup** (`docs/ui-audit/panel-mockup.webp`). Its rules are the last block of `styles.css`. Order: title, Progress with status dot (`setProgLine(text, tone)`), Repair mode + Output file, Recovery options, Advanced, main button pinned to the bottom. After a repair (`body.is-done`) the buttons move up under the status.
- **Colour roles:** accent (teal) only for actions and selection; green, amber, red only for status; red in the damage strip is also striped. Text sizes are 12, 13, 14, 16, 20 and weights 400 and 600. Add nothing outside the tokens.
- **Tour and What's new:** the tour shows only on a fresh install (no settings file), in two halves (`tourDone`, `tourFileDone`). What's new shows once when `lastSeenVersion` differs from the running version, never on a fresh install.
- **Updates:** `repository` in `package.json` turns the update check on. Until it is set, About says so and shows no GitHub link. The check only reads the latest GitHub release; nothing is downloaded or installed by the app yet.
- **Settings file:** only add fields. Unknown fields from a newer version are kept.

## Testing quietly

- `node tests/run.js` (engine), `node tests/ui.js` (interface). One check: `node tests/ui.js --only cancel`. Screenshots: `--shots <folder>`.
- UI checks start the real app with `VR_AUTOTEST=1 VR_HOLD=1`: the window is see-through, click-through, unfocusable and shown without focus (`QUIET` in `main.js`). Each check gets a throw-away profile (`--user-data-dir`), so the real settings, right-click menu and clipboard are untouched. The run ends by confirming no test window ever came to the front.
- Test-only switches, honoured only in quiet runs: `VR_HOLD` (don't run the built-in screenshot script), `VR_THEME=light|dark`, `VR_REPO`, `VR_UPDATE_FEED` (a local file instead of GitHub), `VR_WIN_W` / `VR_WIN_H`.
- Tests never click "Copy", "Get the update" or "Open the GitHub page".
