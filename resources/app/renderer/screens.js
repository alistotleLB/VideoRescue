'use strict';
/* global vr, $, esc, ask, openModal, closeModal, topModal, state, SET:writable, showNotice */
/* About, What's new, the first-run tour, update checks and the "still working" question on close.
   Loaded before app.js; nothing here runs until app.js calls initScreens(). */

// ------------------------------------------------------------- What's new (from CHANGELOG.md, shipped inside the app)
/** "- Name: what it does" lines of one version's section. */
function changelogItems(text, version) {
  const out = []; let on = false;
  for (const line of String(text || '').split(/\r?\n/)) {
    const h = /^##\s+v?(\d+\.\d+\.\d+)/.exec(line);
    if (h) { if (on) break; on = h[1] === version; continue; }
    const m = on && /^\s*[-*]\s+(.*)$/.exec(line);
    if (m) out.push(m[1].trim());
  }
  return out;
}
function showNews(title, items, link) {
  $('newsTitle').textContent = title;
  $('newsList').innerHTML = items.length
    ? items.map(t => { const m = /^([^:]{2,40}):\s+(.*)$/.exec(t); return `<li>${m ? `<b>${esc(m[1])}:</b> ${esc(m[2])}` : esc(t)}</li>`; }).join('')
    : '<li>General performance and stability improvements.</li>';
  $('newsLink').classList.toggle('hidden', !link);
  $('newsLink').onclick = () => vr.openExternal(link);
  openModal('newsModal', { focus: '#newsOk' });
}
const showWhatsNew = () => showNews(`What’s new in VideoRescue ${state.app.version}`, changelogItems(state.app.changelog, state.app.version));

// ------------------------------------------------------------- updates (visible: status, check button, what's new, restart or get it)
/* The state comes from updater.js in the main process. An installed copy downloads by itself and offers "Restart to update";
   the portable copy only says a new version exists and opens the download page. */
let upd = { state: 'idle', kind: 'portable' };
function renderUpdate() {
  const s = upd.state, self = upd.kind === 'installed', v = upd.version;
  const noSelf = ' This portable copy doesn’t update itself';
  $('updStatus').textContent = s === 'unset' ? 'Update checks start with the first public release.'
    : s === 'checking' ? 'Checking for updates…'
    : s === 'latest' ? 'VideoRescue is up to date.' + (self ? '' : noSelf + ': new versions are announced here.')
    : s === 'available' ? `Version ${v} is available.${noSelf}: “Get the update” opens the download page.`
    : s === 'downloading' ? `Downloading version ${v}… ${upd.percent || 0}%`
    : s === 'ready' ? `Version ${v} is ready. Restart VideoRescue to finish updating.`
    : s === 'error' ? (v ? `Couldn’t download version ${v}.` : 'Couldn’t check for updates.') + ' Check your internet connection and try again.'
    : 'Not checked yet.' + (self ? '' : noSelf + '.');
  const found = s === 'available' || s === 'ready';
  $('updCheck').disabled = s === 'unset' || s === 'checking' || s === 'downloading';
  $('updCheck').classList.toggle('hidden', s === 'ready');
  $('updNotes').classList.toggle('hidden', !found);
  $('updGet').classList.toggle('hidden', s !== 'available');
  $('updRestart').classList.toggle('hidden', s !== 'ready');
  $('updPill').classList.toggle('hidden', !found);
  $('updPill').textContent = s === 'ready' ? 'Update ready' : 'Update available';
  $('updPill').title = s === 'ready' ? `Version ${v} is ready to install` : found ? `Version ${v} is available` : '';
}
function setUpdate(s) { if (s && s.state) { upd = s; renderUpdate(); } }
async function checkUpdates() {
  if (upd.state === 'unset') return;
  try { setUpdate(await vr.checkUpdates()); } catch (_) { setUpdate({ ...upd, state: 'error' }); }
}
/** Restarting stops whatever is running, so it waits for the person to finish first. */
async function restartToUpdate() {
  if (state.busy) { await ask({ title: 'VideoRescue is still working', text: 'Let it finish, or cancel it, then press “Restart to update” again. The update also installs by itself the next time you close VideoRescue.', ok: 'OK' }); return; }
  vr.restartToUpdate();
}

// ------------------------------------------------------------- About
function showAbout() {
  const a = state.app;
  $('aboutVersion').textContent = `Version ${a.version}`;
  $('aboutNewsText').textContent = `The changes in version ${a.version}.`;
  $('aboutRepoRow').classList.toggle('hidden', !a.repo);
  renderUpdate();
  openModal('aboutModal', { focus: '#closeAbout' });
}

// ------------------------------------------------------------- tour: 3–4 steps pointing at the real controls
const TOUR_START = [
  ['.drop-inner', 'Start here: drop a damaged video on this area, or press “Choose file…”.'],
  ['#settingsBtn', 'Settings: choose where repaired videos are saved, and add VideoRescue to the right-click menu.'],
  ['#helpBtn', 'Help and about: this tour, what’s new, and updates.'],
];
const TOUR_FILE = [
  ['#summaryCard', 'This is the verdict: what happened to the video and how much of it can be saved.'],
  ['#healthCard', 'This strip shows where the damage sits, from the start of the file to the end.'],
  ['#modes', 'Choose how to repair. A new copy is the safe choice: your original is not touched.'],
  ['#mainBtn', 'Press this to repair. Afterwards you get pictures from the repaired video as proof.'],
];
const tour = { steps: null, i: 0, flag: null };
function placeTour() {
  if (!tour.steps) return;
  const [sel, text] = tour.steps[tour.i];
  const el = document.querySelector(sel);
  if (!el || !el.getClientRects().length) { tour.i < tour.steps.length - 1 ? (tour.i++, placeTour()) : endTour(); return; }
  el.scrollIntoView({ block: 'nearest' });
  const r = el.getBoundingClientRect(), ring = $('tourRing'), card = $('tourCard');
  Object.assign(ring.style, { left: r.left - 6 + 'px', top: r.top - 6 + 'px', width: r.width + 12 + 'px', height: r.height + 12 + 'px' });
  $('tourText').textContent = text;
  $('tourCount').textContent = `${tour.i + 1} of ${tour.steps.length}`;
  $('tourBack').disabled = tour.i === 0;
  $('tourNext').textContent = tour.i === tour.steps.length - 1 ? 'Done' : 'Next';
  const cw = card.offsetWidth, ch = card.offsetHeight, W = window.innerWidth, H = window.innerHeight;
  let top = r.bottom + 16;
  if (top + ch > H - 12) top = r.top - 16 - ch;                           // no room below: go above
  if (top < 48) top = Math.max(48, Math.min(H - ch - 16, r.bottom - ch - 20));   // target fills the window: sit inside its lower edge
  card.style.top = top + 'px';
  card.style.left = Math.max(16, Math.min(W - cw - 16, r.left + r.width / 2 - cw / 2)) + 'px';
}
function startTour(steps, flag) {
  if (tour.steps || topModal()) return;
  const shown = steps.filter(([sel]) => { const el = document.querySelector(sel); return el && el.getClientRects().length; });
  if (!shown.length) return;
  tour.steps = shown; tour.i = 0; tour.flag = flag;
  $('tourLayer').classList.add('jump');
  openModal('tourLayer', { focus: '#tourNext', onClose: () => endTour() });
  placeTour();
  requestAnimationFrame(() => requestAnimationFrame(() => $('tourLayer').classList.remove('jump')));
}
/** Finished, skipped or closed early: either way it never comes back on its own.
    interrupted = true: something else needed the screen (a file arrived, the window is closing); the file half may show again later. */
function endTour(interrupted) {
  if (!tour.steps) return;
  const flag = interrupted === true && tour.flag === 'tourFileDone' ? null : tour.flag; tour.steps = null;
  closeModal('tourLayer');
  if (flag && !SET[flag]) vr.setSettings({ [flag]: true }).then(s => { SET = { ...SET, ...s }; });
}
const fileTourFits = () => !!state.report && state.report.canRepair && !state.done && !state.busy && !document.body.className.includes('st-');
/** Called by app.js after every finished check; shows the second half of the tour the first time a repairable file is on screen. */
function afterFirstCheck() {
  if (SET.tourFileDone !== false || !fileTourFits() || topModal()) return;
  setTimeout(() => { if (fileTourFits() && !topModal()) startTour(TOUR_FILE, 'tourFileDone'); }, 400);
}
const replayTour = () => { closeModal('aboutModal'); setTimeout(() => startTour(fileTourFits() ? TOUR_FILE : TOUR_START, null), 60); };

// ------------------------------------------------------------- start-up
function initScreens() {
  $('helpBtn').onclick = showAbout;
  $('closeAbout').onclick = () => closeModal('aboutModal');
  $('aboutNews').onclick = showWhatsNew;
  $('aboutTour').onclick = replayTour;
  $('aboutRepo').onclick = () => vr.openExternal(state.app.repo);
  $('updCheck').onclick = checkUpdates;
  $('updNotes').onclick = () => showNews(`What’s new in VideoRescue ${upd.version}`, upd.notes || [], upd.url);
  $('updGet').onclick = () => vr.openExternal(upd.url);
  $('updRestart').onclick = restartToUpdate;
  vr.onUpdate(setUpdate);
  $('updPill').onclick = showAbout;
  $('newsOk').onclick = () => closeModal('newsModal');
  $('tourNext').onclick = () => { if (tour.i >= tour.steps.length - 1) endTour(); else { tour.i++; placeTour(); } };
  $('tourBack').onclick = () => { if (tour.i > 0) { tour.i--; placeTour(); } };
  $('tourSkip').onclick = () => endTour();
  $('tourLayer').addEventListener('mousedown', e => { if (e.target === $('tourLayer') || e.target === $('tourRing')) endTour(); });
  window.addEventListener('resize', placeTour);

  // closing the window while something is running: the app's own question, never a Windows message box
  let closeAsking = false;
  vr.onConfirmClose(async () => {
    if (closeAsking) return;                                   // the close question itself is already on screen
    endTour(true);
    if (!$('askModal').classList.contains('hidden')) closeModal('askModal');   // another question was open: it counts as "no"
    const repairing = state.phase === 'repair' || state.phase === 'verify';
    const inplace = repairing && (document.querySelector('input[name=mode]:checked') || {}).value === 'inplace';
    closeAsking = true;
    let yes = false;
    try {
      yes = await ask(state.phase === 'undo'
        ? { title: 'VideoRescue is still putting the file back', text: 'It only takes a moment. Closing now could leave the file half restored.', ok: 'Close anyway', cancel: 'Keep working', danger: true }
        : repairing
          ? { title: 'A repair is still running', text: inplace ? 'If you close now, the repair stops.' : 'If you close now, it stops and the unfinished copy is deleted. Your original file is not changed.', ok: 'Stop and close', cancel: 'Keep working', danger: true }
          : { title: 'VideoRescue is still checking a file', text: 'If you close now, the check stops. The file is not changed.', ok: 'Stop and close', cancel: 'Keep working', danger: true });
    } finally { closeAsking = false; }
    if (yes) vr.closeConfirmed();
  });
}
/** Once the app's details are known: tour on a fresh install, What's new the first time a new version opens — never both. */
function startScreens() {
  const a = state.app;
  vr.updateState().then(setUpdate, () => {});                 // main checks by itself shortly after start, and tells us
  if (a.skipIntro) return;
  if (a.firstRun) {
    vr.setSettings({ lastSeenVersion: a.version });
    if (SET.tourDone === false) {
      if (document.body.classList.contains('empty')) startTour(TOUR_START, 'tourDone');
      else vr.setSettings({ tourDone: true });                 // opened straight onto a file (right-click menu): the first half would point at nothing
    }
  } else if (SET.lastSeenVersion !== a.version) {
    vr.setSettings({ lastSeenVersion: a.version });
    if (!topModal()) showWhatsNew();
  }
}
