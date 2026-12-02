# VideoRescue 3.1.1: interface audit

Date: 2 December 2026. Nothing in the app was changed for this audit.

> **Status, later the same day:** you approved all findings ("apply all"). They were applied in version 3.2.0, in three groups, with the real app re-run after each. Before and after pictures side by side: [docs/ui-audit/compare.html](docs/ui-audit/compare.html).
>
> What is different from the plan below, or still open:
> - **Finding 8, updates:** the app now checks for a new version, shows "Update available" in the title bar, lets you read what's new first, and "Get the update" opens the download page. Installing the update automatically ("Restart to update") is not built: it needs the build and installer scripts, which are not in this folder. The update check and the GitHub link switch on once the GitHub page's name is set.
> - **Finding 14:** the two Windows message boxes are replaced. The Windows notification when a repair finishes is unchanged (it has an off switch in Settings); say if you want it replaced by something inside the window.
> - **Finding 15:** the time-remaining readout is built but was not seen on a long repair, because the test videos finish in under a second.
> - **Finding 20:** "Copy path" in the right-click menu was not clicked by the tests, to leave your clipboard alone.
> - **Section 5 (the redesign)** was not part of the findings and was not done.
> - A second outside review of the new screens led to four more small changes: the row of check marks was merged into the pictures (one mark and one time each), the repair choices step aside once the video is repaired, the damage strip hides when there are no holes to show on a damaged file, and long file names get two lines.

## How to read this

- **Seen running** means I watched it happen in the real app (the build in this folder), run invisibly in the background so nothing came to the front of your screen.
- **Measured** means I read the number from the running app (sizes, colours, contrast).
- **Judged from code** means I could not safely trigger it without a window popping up in front of you (Windows message boxes, file pickers, notifications) or it needs a long repair, so I read the code instead. I am less sure of these.
- Screenshots are in [docs/ui-audit/before](docs/ui-audit/before). They are also the "before" pictures for any changes you approve.

## My understanding of the project

VideoRescue is a Windows desktop app with one window and no web version. It is built with Electron, which is a way of making a desktop app out of web-page technology. Its users are people holding one video that will not play: an unfinished download, a recording cut off when a camera, drone or phone lost power, or a file damaged while copying. They are worried about losing footage, most are not technical, and they will use the app once per broken file. The main task is: drop the file in, find out whether it can be saved, press Repair, and confirm the result plays.

## What I looked at

I ran the real app 14 times with damaged sample videos I made for the purpose (never your own files):

- Window sizes: 980×600 (the smallest the app allows), 1280×860 (its normal size), 1920×1040 (maximized on a full-HD screen), 2560×1080 (ultrawide).
- Windows display scaling of 125% and 150%, sized as they would fit on a 1080p laptop.
- States: first screen, file with holes, file with its start missing and a very long name, healthy file, file that needs a sample clip, file that cannot be repaired, file that has gone missing, repair as a new copy, repair in place, cancelled repair, Settings.
- Keyboard (Tab order, focus outline, Escape), hover on every clickable thing, click-target sizes, every text size on screen, contrast of text and outlines.
- One outside reviewer (a second AI model that saw only six screenshots and knew nothing about the app) answered "what is this, what looks templated, what is confusing". Its answers matched findings 3, 5, 6, 9, 11 and 12 below.

Not seen, judged from code: the two Windows message boxes, the file pickers, the Windows notification, dragging a real file in from File Explorer, the right-click menu in File Explorer, the installer, and a repair that runs for minutes (my samples finish in under a second).

---

## 1. Verdict

The app is careful with the user's video and its plain-language summary is good, and the main task works at every window size I tried. But the screen is assembled from the stock parts of AI-built dark dashboards, it says the same fact four or five times in different words, and it is laid out as a technical report when the user came for a yes-or-no answer and one button.

**The single most damaging problem:** the screen stops telling the truth exactly when something is not straightforward. A cancelled repair shows nothing but a red "!", with an old "Video repaired" box still on screen. A missing file shows raw programmer text and a badge stuck on "analysing…" forever. A file that needs a sample clip is called "can be rebuilt" and "not repairable" at once, next to a green "100% intact". People use this app when they are afraid of losing footage, and these are the moments they decide whether to trust it.

I found no Critical problem (nothing blocks the main task).

## 2. What already works and should be kept

1. **The plain-language verdict** ("This video can be repaired — most of it survived") with short facts under it. This is the best thing on the screen.
2. **The proof after repair:** check points along the video with a real picture at each one, including one right after every hole. Nothing else in the app is as convincing, and no other app's screen looks like it.
3. **The idea of the health map:** one strip showing where the damage sits.
4. **Safe by default:** "New repaired copy" is preselected, the risky option explains itself, GPU is behind Advanced, the log is folded away.
5. **The Repair button is always visible,** pinned to the bottom of the side panel at every size, and nothing overlaps or gets cut off from 980×600 to 2560×1080. Text stays sharp at 125% and 150%.
6. **Keyboard basics:** every control can be reached with Tab in a sensible order, the focus outline is clearly visible, Escape closes Settings, and animation switches off for people who ask Windows to reduce motion.
7. **Text contrast passes.** The faintest help text is 5.4:1 against its background (4.5:1 is the accepted minimum).
8. **The drawing on the first screen** (a film strip with a break through it) says "damaged video" before you read a word. The outside reviewer picked it as the one detail with character.

---

## 3. Findings, most serious first

Severity: **Critical** blocks the task, **Major** slows or confuses, **Minor** is cosmetic.

### Group A: the screen must tell the truth (worth fixing whatever the app ends up looking like)

**1. A cancelled repair is treated as a failure, and the screen says nothing** — Seen running · [picture](docs/ui-audit/before/12-after-cancel.png)
- Where: side panel, after pressing Cancel during a repair.
- What is wrong: the only visible change is a red "!" beside "Rebuild the file", still showing the old "100% · 49 clusters". There is no message. The folded-away log says `Error: Error invoking remote method 'engine': Error: Cancelled`, the taskbar button turns red, and a "Repair failed" notification can appear. The app has a friendly sentence written for this moment, but it never shows, because the app does not recognise its own cancel signal. If an earlier repair succeeded, its "Video repaired" box is still at the bottom of the page. The user cannot tell whether their file is safe.
- Severity: Major.
- Fix: (a) make the app recognise a cancel; (b) show a message bar at the top of the file area: "Repair cancelled. The unfinished copy was deleted. Your original file was not changed."; (c) show the step as grey "Cancelled" instead of a red "!", and clear its old numbers; (d) hide the previous result box as soon as a new repair starts; (e) no red taskbar and no "failed" notification for a cancel.
- Effort: Small.
- Risk: Low. Note that (a) is a small bug fix in how the app behaves, not only design, so it needs your explicit yes.

**2. Errors are shown as raw programmer text and the screen stays stuck in "working"** — Seen running · [picture](docs/ui-audit/before/10-error-file-missing.png)
- Where: whole file screen, when the file cannot be read (moved, deleted, drive unplugged). Judged from code: a repair that fails behaves like finding 1, with the reason only in the folded log.
- What is wrong: the headline is fine ("The check stopped with an error") but under it, twice, is `Error invoking remote method 'engine': Error: ENOENT: no such file or directory, open 'C:\…'`. The file badge says "analysing…" forever, the preview says "test decode pending", Tracks says "Waiting for analysis…", and all the repair options are shown above a dead Repair button. There is no next step.
- Severity: Major.
- Fix: plain messages for the common cases, with the raw text behind a "Technical details" fold:
  - file not found → "VideoRescue can't find this file. It may have been moved, renamed or deleted, or its drive was unplugged."
  - Windows refuses access → "Windows won't let VideoRescue read this file. It may be open in another app."
  - anything else → "Something went wrong while checking this file."
  - a failed repair → message bar: "The repair stopped: (reason). Your original file was not changed."
  Add two buttons, "Try again" and "Choose another file…". In this state hide the health map, Diagnosis, First recovered frame, Tracks and all repair options. Remove the prefix "Error invoking remote method 'engine': Error:" everywhere.
- Effort: Small to Medium.
- Risk: Low.

**3. "Needs a sample clip" contradicts itself in five places** — Seen running · [picture](docs/ui-audit/before/08-needs-sample-clip.png)
- Where: file screen for a recording whose index was never written (the index is the part of a video file that tells players where each frame is).
- What is wrong: the headline says "This recording can be rebuilt — VideoRescue needs a sample clip first". Beside the file name a red label says "not repairable". Below, three green numbers say "100% Data intact", "none", "0". The Repair button is greyed out with no reason given. The side panel calls the same thing "Reference file (optional)" although here it is required. The output name ends in `.repaired.mkv` although the result will be a MOV file. "Test-decode a sample" has a green tick while the preview says "no preview available". The thing the user must supply has five names across the app: sample clip, sample video, reference clip, reference file, healthy file.
- Severity: Major.
- Fix: label becomes amber "needs a sample clip". Hide the four number tiles and the output block until a sample is chosen. Under the greyed button add "Choose a sample clip first". Side-panel heading becomes "Sample clip (needed for this file)". Use the single name "sample clip" everywhere. The step that produced no preview shows a dash, not a tick.
- Effort: Small.
- Risk: Low.

**4. The "can't be repaired" screen looks healthy and is a dead end** — Seen running · [picture](docs/ui-audit/before/09-cannot-repair.png)
- Where: file screen for a file with no recognisable video in it.
- What is wrong: red headline "This file can't be repaired automatically", then the reason "ffmpeg cannot open this file at all (no readable index)" (ffmpeg is the video engine inside the app; the user has never heard of it). Directly below is a fully green health map with "100% Data intact · none · 0". Diagnosis then says "This container will be salvaged with an error-tolerant ffmpeg remux into MKV", the opposite of the headline. The file type icon reads "UNKN". All repair options remain. Nothing says what to try next.
- Severity: Major.
- Fix: sub-line becomes "VideoRescue couldn't find any video it recognises in this file." Add: "If this is an unfinished download, resume it. If you have another copy of the video, try that one." and a "Choose another file…" button. Hide the health map, number tiles, the contradicting Diagnosis line, Tracks and the repair options. Icon text "UNKN" becomes "FILE".
- Effort: Small.
- Risk: Low.

**5. After a repair, the top of the screen still says the old thing and the main button invites doing it again** — Seen running · [picture](docs/ui-audit/before/04-repaired.png), [small window](docs/ui-audit/before/16-small-window-repaired.png)
- Where: file screen and side panel after "Repair video" finishes.
- What is wrong: the result ("Video repaired", Play, the check points) is added at the very bottom of the page, under Tracks. The app scrolls down to it, but the verdict at the top still reads "This video can be repaired". The big teal button now says "Repair again", while "Play", the thing the user wants, is a small button. While the result is still being checked, the button already says "Repair again" with Cancel showing beside it. In the result, the bright test picture in "First recovered frame" pulls the eye before "Video repaired" does.
- Severity: Major.
- Fix: when the repair finishes, the result box takes the place of the verdict box at the top, directly under the file name (the old verdict folds into a "What was wrong" line). The big button becomes "Play repaired video". "Show in folder" and "Repair again with other options" sit under it as quiet buttons. While checking, the button reads "Checking the result…" and is not clickable.
- Effort: Medium.
- Risk: Low to medium. Elements move but their wiring stays. Repair in place and Undo must be re-tested.

**6. Five names for one thing, numbers that disagree, and engineer's words in the main view** — Seen running · [picture](docs/ui-audit/before/02-file-checked.png)
- Where: everywhere.
- What is wrong: the same damage is called "holes" (labels, verdict, check points), "gaps" (progress list), "empty regions" (number tile, Diagnosis), "missing regions" (result) and "missing data" / "never written". The same percentage is 88.9% in one box and 88.93% in the next. "6.00 MB missing" before the repair becomes "Skipped 3 missing regions (7.74 MB)" after it, with no explanation of the extra 1.74 MB. Lazy plural: "3 empty region(s)".
- Severity: Major.
- Fix: one word, "hole", and one decimal place for percentages everywhere. Result line becomes "Skipped 3 holes: 6.00 MB was missing, plus 1.74 MB of damaged picture around them." Replace the technical words:

| Now | Replace with |
|---|---|
| Pipeline | Progress |
| Scan for missing data | Look for missing parts |
| Read container structure | Read the file's layout |
| Locate media clusters | Find the picture and sound |
| Identify & rebuild codecs | Work out how it was recorded |
| Test-decode a sample | Test that it plays |
| Rebuild the file | Write the repaired copy |
| Verify the result | Check the result |
| 100% · 3 gaps · 6 MB missing | 3 holes · 6 MB missing |
| 100% · 49 clusters · 1:48 · 1086 MB/s | 1:48 of video written |
| File health map · "each column = 1/600 of the file" | Where the damage is · "from the start of the file to the end" |
| Data intact / Missing data / Empty regions | Intact / Missing / Holes |
| header intact · header destroyed | (remove; the verdict already says "the beginning of the file is missing") |
| 3 empty region(s) — 6.00 MB of data was never written (typical of an unfinished download or copy). | 3 holes: 6.00 MB was never written. This is typical of an unfinished download or copy. |
| The Matroska header (EBML, segment info and track/codec definitions) is missing — players cannot open the file. | The start of the file, which tells players how to read it, is missing, so players can't open it. |
| Start at the first clean keyframe | Start at the first clean picture |
| "More footage survives, with smearing until the next keyframe. Off = playback skips cleanly to the next intact keyframe." | "More footage survives, but the picture smears for a moment after each hole. Off: playback jumps cleanly past each hole." |
| Use the GPU for verification decoding | Use the graphics card to check the result |
| An undo journal (.vrundo) is saved next to it. | An undo file is saved next to it, so you can go back. |
| none — codec setup is reconstructed | None chosen |
| Change (beside the file name) | Choose another file… |
| Change location… | Save somewhere else… |
| Engine log · copy | Technical log · Copy |
| Decodes cleanly (check-point tooltip) | Plays cleanly here |
| MKV · deep rebuild / H.264 decoder-config recovery / MP4 · MOV · AVI · TS salvage | Works with MKV, MP4, MOV, AVI and TS files. |
| "corrupted video repair" beside the name | (remove) |
| v3.1.1 · ffmpeg bundled (bottom of the side panel) | (move to an About window, finding 8) |

- Effort: Small to Medium.
- Risk: Low. Words only. One caution: the app spots an unfinished download by looking for a phrase in the engine's own message, so I would change words where they are shown, not where the engine writes them.

**7. The screen is a report that repeats itself, when the user came for a decision** — Seen running · [picture](docs/ui-audit/before/02-file-checked.png), [maximized](docs/ui-audit/before/19-maximized-1920x1040.png)
- Where: file screen.
- What is wrong: "3 holes" appears six times on one screen: file label, verdict fact, the map, a number tile, Diagnosis, and the progress list. After the verdict come four more boxes (map with tiles, Diagnosis, First recovered frame, Tracks) that mostly restate it. At 1280×860 the user scrolls two screens for nothing new. When maximized, Diagnosis is one line of text in an empty box about 830×415 pixels.
- Severity: Major.
- Fix (within the current look): remove the four number tiles (the verdict facts already carry them). Remove the "header intact / 3 holes / repairable" labels, keeping the file size as plain text. Put the first recovered frame beside the verdict as a 240-pixel-wide picture. Fold Diagnosis and Tracks into one closed section called "Details". Result: file, verdict, damage strip and first frame fit one screen at 1280×860 with no scrolling.
- Effort: Medium.
- Risk: Low.

**8. Screens a public release needs do not exist yet** — Judged from code
- Where: whole app.
- What is wrong: there is no About window; the version is one grey line at the very bottom of a scrolling side panel. There is no first-run tour, no "What's new", no update status or "Check for updates" (the app cannot update itself at all), and no Help. The app forces dark mode even when Windows is set to light. All of these are in your standing rules for every app, and a GitHub visitor will look for the first three.
- Severity: Major for a public release.
- Fix: About window (icon, name, version, update status, "Check for updates", "See what's new", GitHub link, "Created by Ali Chehade Farhat"); a four-step first-run tour (drop area → verdict → repair mode → check points); a "What's new" dialog; visible updates; a light theme that follows Windows.
- Effort: Large. These are new screens and an updater, which is new function, not design polish.
- Risk: Medium (new code). They should be designed once, in the app's final look, which is the main argument for deciding on the redesign (section 5) before building them.

### Group B: layout and interaction

**9. The look is the generic AI-built dark dashboard** — Seen running, confirmed by the outside reviewer
- Where: everywhere.
- What is wrong: near-black background with a teal accent, using a popular web toolkit's stock colours unchanged (the teal, sky blue, green, amber and red are all that toolkit's defaults). Every section sits in the same rounded, outlined box, eight of them on one screen, with boxes inside boxes inside boxes. Eleven rounded "pill" labels. Colour fades (gradients) on the main button, the verdict box, the result box, the progress bar, the logo and behind the drop drawing. Tinted circles with a tick. UPPERCASE, spaced-out section titles. A two-colour name ("Video**Rescue**") with a tagline. A "fastest" badge that looks like a price-list sticker on a choice about modifying your original file. If you swapped the words, this screen would pass for a server monitor or a crypto wallet. It does not look like it was made for video, or by anyone in particular.
- Severity: Major for your stated goal (an original design); Minor for the task itself.
- Fix within the current look: flat main button (`#2dd4bf`, no fade); remove the fades from the verdict and result boxes; keep pill labels only for a real status; drop the outline boxes around the map, Diagnosis and Tracks and separate them with 28 px of space and a heading; sentence-case section titles; remove the tagline. This removes the tell-tale signs but does not give the app a character of its own. That needs the redesign in section 5.
- Effort: Medium.
- Risk: Low.

**10. The side panel gives its best space to a finished checklist, and hides a tip behind the Repair button** — Seen running · [picture](docs/ui-audit/before/02-file-checked.png), [150% laptop](docs/ui-audit/before/22-scaling-150-percent-laptop.png)
- Where: right-hand panel.
- What is wrong: "Pipeline" permanently fills the top 290 to 340 pixels with seven steps; once the file is checked that is five green ticks nobody needs. The actual choices start below it. At the normal window size the blue tip "The copy is going to the same drive…" is cut off behind the pinned Repair button and its "Save to E:\" button is hidden. On a 1080p laptop at 150% scaling the panel shows only Pipeline and Repair mode; the options are two scrolls away.
- Severity: Major.
- Fix: when idle, Progress shrinks to one line ("Checked · ready to repair") and opens only while the app is working. Order from the top: Repair mode, Save as, options, Repair button. The tip becomes one line under the save location: "Faster: save to E:\ (189.9 GB free)", clickable.
- Effort: Medium.
- Risk: Low.

**11. In a small window the file name disappears** — Seen running · [picture](docs/ui-audit/before/15-small-window-980x600.png), [long name](docs/ui-audit/before/17-small-window-long-name.png)
- Where: file header at 980×600.
- What is wrong: the name shrinks to "Harbour i…" or "2026-10…" because the labels and the Change button keep their full width, while the side panel keeps 360 pixels. Hovering does not reveal the full name or path (no tooltip). In the side panel, a long output name breaks in the middle of a word ("backup c / opy").
- Severity: Major at small sizes, otherwise Minor.
- Fix: below 1100 pixels wide, labels drop to a second line under the name; the name always keeps at least 240 pixels; full name and full path appear as a tooltip on hover; output name breaks at spaces and hyphens, not mid-word.
- Effort: Small.
- Risk: None.

**12. Big windows are filled by stretching** — Seen running · [maximized](docs/ui-audit/before/19-maximized-1920x1040.png), [ultrawide](docs/ui-audit/before/21-ultrawide-repaired.png), [ultrawide first screen](docs/ui-audit/before/20-ultrawide-first-screen.png)
- Where: file screen and first screen above about 1400 pixels wide.
- What is wrong: boxes stretch to any width. Maximized, the first-frame picture is 620 pixels wide and Diagnosis beside it is mostly empty. On an ultrawide screen the picture is 900 pixels wide, and the first screen is a dashed rectangle about 2150×1000 with a small block of content in the middle.
- Severity: Minor at 1920, Major on ultrawide.
- Fix: cap the working column at 1040 pixels and centre it; cap the first-frame picture at 420 pixels wide; cap the drop area at 720×480, centred; let the side panel grow from 360 to 400 pixels above 1600.
- Effort: Small.
- Risk: Low.

**13. Settings does not take the keyboard, and the app has no keyboard shortcuts** — Seen running (dialog) · [picture](docs/ui-audit/before/13-settings-keyboard-focus-behind.png); judged from code (shortcuts)
- Where: Settings dialog; whole app.
- What is wrong: when Settings opens, the keyboard stays on the gear button behind it. Nine out of nine presses of Tab landed on controls behind the dimmed dialog, so a keyboard user can start a repair they cannot see. After Escape the keyboard position is lost. There are no shortcuts at all, and no screen-reader announcements when the verdict or the result appears.
- Severity: Major for keyboard and screen-reader users, Minor for others.
- Fix: on open, move the keyboard to the dialog; keep Tab inside it; return to the gear on close. Shortcuts, shown in tooltips: Ctrl+O "Choose file…", Ctrl+Enter "Repair video", Ctrl+, "Settings", F1 "Help". Announce the verdict, result and error messages to screen readers.
- Effort: Small.
- Risk: Low.

**14. Two Windows system pop-ups instead of the app's own** — Judged from code
- Where: closing the window during a repair ("A repair is still running."); choosing the damaged original as the save name ("That is the damaged original.").
- What is wrong: both are grey Windows message boxes with the Windows alert sound. They break your standing rule (branded pop-ups only) and look like they belong to another program. The finish notification is also a Windows one; your rule excludes those too, though this one is useful for long repairs and has an off switch, so that is your call.
- Severity: Minor to Major.
- Fix: the app's own dialog with the same words and the buttons "Keep working" (default) and "Stop and close".
- Effort: Medium.
- Risk: Medium. The close warning protects a running repair and currently lives in the part of the app that owns the window; moving it needs a careful test of closing mid-repair.

**15. Progress during a long repair is thin** — Partly seen (my samples finish in 0.1 s), mostly judged from code
- Where: side panel while repairing.
- What is wrong: the progress bar is 4 pixels high inside the step list, with 11.5-pixel text. The main button only says "Repairing…". There is no time remaining. Cancel is a small red-outlined button that appears under the main button and shifts the layout. Dragging a second file onto the window while one is open gives no visual response (the highlight belongs to the hidden first screen).
- Severity: Major on big files, where a repair runs for minutes.
- Fix: while working, the button area becomes a progress block: an 8-pixel bar, "Writing the repaired copy · 42% · about 3 min left", and a Cancel button of normal size beside it. Add a whole-window "Drop to open this video" overlay when dragging over a loaded file.
- Effort: Medium.
- Risk: Low. Time remaining needs a small calculation from numbers the app already has.

### Group C: details

**16. A healthy file is still pushed towards repair** — Seen running · [picture](docs/ui-audit/before/11-healthy-file.png)
- What is wrong: "No damage found", yet the label says "repairable", the big teal button says "Repair video", and a fact reads "Plays from 0:00 to 2:00 after repair".
- Severity: Minor.
- Fix: label "no damage found"; button in the quiet style reading "Rebuild anyway"; fact "Plays from 0:00 to 2:00".
- Effort: Small. Risk: None.

**17. Thirteen text sizes, most of the side panel below comfortable reading size** — Measured
- What is wrong: sizes in use are 10.5, 11, 11.5, 12, 12.5, 13, 13.5, 14, 15, 17, 18, 19 and 22 pixels, in five weights. About 70 pieces of text are under 13 pixels, including text needed to decide: the repair-mode explanations (11.5), option help (12), the save folder (11.5), check-point times (11).
- Severity: Minor.
- Fix: five sizes: 12 (captions only: axis labels, times under pictures), 13 (help text), 14 (normal text and buttons), 16 (section headings, file name), 20 (verdict, result). Two weights: regular and semibold.
- Effort: Small to Medium. Risk: Low; text will wrap differently, so the small window must be re-checked.

**18. One colour, several meanings** — Seen running
- What is wrong: teal means brand, main button, "selected", "good", links, progress, and the healthy part of the map; a second, almost identical green also means "good". The tile "88.93% Data intact" is red while the verdict above it is green ("most of it survived"). Amber means "warning" in the verdict but "right after a hole" as a ring on check points. In the map, the red and teal are close in brightness (1.5:1), so colour-blind users must rely on a 7-pixel triangle.
- Severity: Minor; Major for the map.
- Fix: teal only for actions and selection, green only for good, amber only for caution, red only for lost or failed. Number colours follow the verdict (red only below 80%). In the map draw the healthy part in neutral grey-blue (`#3d4a5c`) and holes full-height in red (`#f87171`, 3.3:1 against the grey) with diagonal stripes, so damage is the only colour. Mark "after a hole" check points with the words, not an amber ring.
- Effort: Small to Medium. Risk: Low.

**19. Control outlines and the disabled main button are too faint** — Measured
- What is wrong: outlines of buttons, checkboxes, the "off" switch, the unfinished step circles and the dashed drop border are `#344052`, only 1.7:1 against their background (3:1 is the minimum for seeing a control's edge). The greyed-out main button's text is 2.9:1, and that button is on screen in findings 2, 3 and 4.
- Severity: Minor.
- Fix: outline colour `#617187` (3.5:1 on boxes, 3.7:1 on the side panel). Greyed-out main button: flat `#232a35` with `#9aa7b6` text (5.9:1) and always a one-line reason under it.
- Effort: Small. Risk: None.

**20. Small click targets and missing hover response** — Measured
- What is wrong: "Advanced" is 16 pixels high, "Engine log" 17, "copy" 36×17, checkbox rows 21. Nothing changes on hover for the checkbox rows, "Advanced", "Engine log" or "copy". The health map gives nothing on hover, so there is no way to learn where a hole is. There is no right-click menu on the file name or save location.
- Severity: Minor.
- Fix: at least 28 pixels high for every clickable row; "Copy" becomes a normal small button; on hover, rows brighten (text `#e6edf3`, background `#1a2029`); hovering a hole in the map shows "Hole about 28% into the file · 2.0 MB missing"; right-click on the file name and save location offers "Copy path" and "Show in folder".
- Effort: Small to Medium. Risk: Low.

**21. The first screen shows machinery before the user has done anything** — Seen running · [picture](docs/ui-audit/before/01-first-screen.png)
- What is wrong: the headline and button are clear within five seconds. But a third of the window is a "Pipeline" of seven technical steps and an "Engine log"; three jargon labels sit under the button; and nothing addresses the user's first fear, which is making things worse.
- Severity: Minor.
- Fix: hide the side panel until a file is opened; content in a centred 560-pixel column; under the button add "Your original file is never changed unless you choose that." and "Works with MKV, MP4, MOV, AVI and TS files."
- Effort: Small. Risk: None.

**22. Smaller things** — Seen running or judged from code
- Settings row "Your repair options are remembered" is a statement dressed as a setting. Make it "Reset repair options" with a "Reset…" button.
- Undo is confirmed by clicking the same button twice within 4 seconds ("Confirm undo"), which silently times out. Use the app's own dialog: "Undo the repair? The file goes back to exactly how it was."
- Every box slides up and fades in each time a file opens. It is decoration, not information. Remove it.
- Interface text can be selected by dragging the mouse across buttons and labels, which makes the app feel like a web page. Allow selection only on file names, paths and the log.
- Severity: Minor. Effort: Small. Risk: None.

---

## 4. Top 5: biggest improvement for the least work, in order

1. **Findings 1 and 2:** honest, plain messages for cancel and errors, with a next step. Small. This removes the most damaging problem.
2. **Findings 3, 4 and 16:** stop the screen contradicting itself for "needs a sample clip", "can't be repaired" and healthy files. Small.
3. **Finding 6:** one word per thing and the wording table. Small to Medium.
4. **Finding 5:** result at the top, "Play repaired video" as the main button. Medium.
5. **Findings 21, 11 and 12:** a calm first screen, a file name that never disappears, and a width cap on big screens. Small.

Items 1 to 3 are words and status logic. They survive any redesign, so they are safe to do now. Items 4 and 5, and findings 7, 9, 10 and 17 to 20, change layout and looks; if you choose the redesign below they would be done as part of it rather than twice.

## 5. One bolder idea: rebuild the screen around the video's own timeline

**Is a redesign worth it? Yes.** Two reasons. First, the app fails the swap test: with other labels the screen would pass for an unrelated app (finding 9), and you asked for an original design. Second, the release needs four new screens anyway (finding 8); designing them once in the final look is cheaper than building them now and restyling them later.

**The idea.** The one thing only this app has is the video itself, laid out in time. Today that appears twice, in two different forms that never meet: a strip measured in megabytes before the repair, and check points with pictures measured in minutes after it. Make them one object, a **repair strip** across the full width of the window:

- Before repair: the video from start to end, showing what survived and where the holes are, with real pictures wherever a frame can be read.
- After repair: the same strip, now with the check points and a picture at each one, so "before" and "after" can be compared in place.
- Above it, one sentence (the verdict). Below it, one action (Repair, then Play). Options sit behind an "Options" button, technical facts behind "Details". The side panel goes away.

Your project notes already list a time-based "repair strip" as a proposal; this audit supports it.

**How it would go, following your design rules:** I draw three clearly different directions as mockup pictures of the main screen, you choose one (or mix), I build one small sample of it in the real app for your approval, then the screens.

**What it would cost.** Large: roughly three to four working sessions. One for the three directions and your choice; one for the sample and the main screen; one or two for About, the tour, What's new, the update screens, tests and new screenshots. Risk is medium: the screen code is rewritten, the repair engine is not touched, and its 26 automatic tests stay as the safety net. One honest caveat: before a repair the app knows where holes are by position in the file, not by time, so placing them precisely in time needs a small addition to the engine. That is more than design and would need your separate yes.

---

## Before I change anything

- The project has no save-point system yet. With your approval I would first create one (a local "git" history, which is a tool that records snapshots of the files) and take a snapshot named "before UI changes". To go back you would only need to tell me "go back to the save point".
- I would change only what you approve, one group at a time, rebuild and re-run the real app after each group, and show you before and after pictures.
