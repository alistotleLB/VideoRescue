'use strict';
// Runs the repair engine in an Electron utility process so the UI never blocks.
const { analyze, repair, verify, undo, driveInfo } = require('./repair');

const port = process.parentPort;
let current = null;      // last analysis report (kept here: it holds Buffers)
let controller = null;

const send = msg => port.postMessage(msg);
const emit = event => send({ type: 'event', event });

function publicReport(r) {
  const { _state, ...pub } = r;
  return pub;
}

port.on('message', async ({ data }) => {
  const { id, cmd } = data;
  if (cmd === 'cancel') { if (controller) controller.abort(); return; }
  controller = new AbortController();
  const { signal } = controller;
  try {
    let result;
    if (cmd === 'analyze') {
      current = await analyze(data.file, { emit, signal, referenceFile: data.reference || undefined });
      result = publicReport(current);
    } else if (cmd === 'repair') {
      if (!current) throw new Error('Analyze a file first');
      const r = await repair(current, { output: data.output, mode: data.mode || 'rebuild', trimToKeyframe: data.trim !== false, keepBroken: !!data.keepBroken, emit, signal });
      r.keepBroken = !!data.keepBroken;
      current.lastRepair = r;
      result = { keepBroken: r.keepBroken, output: r.output, inPlace: !!r.inPlace, journal: r.journal, seconds: r.seconds, clusters: r.clusters, durationMs: r.durationMs, startMs: r.startMs, cues: r.cues, damage: r.damage, bytes: r.bytes, holesFound: r.holesFound };
    } else if (cmd === 'verify') {
      result = await verify(data.output, { emit, gpu: !!data.gpu, durationMs: current && current.lastRepair && current.lastRepair.durationMs });
    } else if (cmd === 'undo') {
      result = undo(data.file);
      emit({ type: 'log', msg: 'In-place repair undone — the original bytes were restored from the journal.' });
    } else if (cmd === 'drives') {
      result = driveInfo(data.file, data.output, data.size);
    } else throw new Error('Unknown command ' + cmd);
    send({ id, type: 'result', data: result });
  } catch (e) {
    send({ id, type: 'error', message: e.message || String(e) });
  } finally { controller = null; }
});
