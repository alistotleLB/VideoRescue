'use strict';
// Message handling for the engine process, kept free of Electron so it can be tested with plain Node.
// Each long job gets its OWN AbortController: a quick request arriving mid-repair (e.g. "drives")
// must not replace the running job's controller, or Cancel would stop working.

/**
 * @param api  { analyze, repair, verify, undo, driveInfo }
 * @param send (msg) => void
 * @returns handle(data) → Promise (resolves when that request has answered)
 */
function makeDispatcher(api, send) {
  let current = null;            // last analysis report (kept here: it holds Buffers)
  const running = new Map();     // id -> AbortController, for cancellable jobs
  const emit = event => send({ type: 'event', event });
  const publicReport = r => { const { _state, ...pub } = r; return pub; };

  return async function handle(data) {
    const { id, cmd } = data;
    if (cmd === 'cancel') { for (const c of running.values()) c.abort(); return; }
    const cancellable = cmd === 'analyze' || cmd === 'repair' || cmd === 'verify';
    const controller = cancellable ? new AbortController() : null;
    if (controller) running.set(id, controller);
    const signal = controller ? controller.signal : undefined;
    try {
      let result;
      if (cmd === 'analyze') {
        const report = await api.analyze(data.file, { emit, signal, referenceFile: data.reference || undefined, noSample: !!data.noSample });
        current = report;
        result = publicReport(report);
      } else if (cmd === 'repair') {
        if (!current) throw new Error('Analyze a file first');
        const r = await api.repair(current, { output: data.output, overwrite: !!data.overwrite, mode: data.mode || 'rebuild', trimToKeyframe: data.trim !== false, keepBroken: !!data.keepBroken, fps: +data.fps || undefined, emit, signal });
        r.keepBroken = !!data.keepBroken;
        current.lastRepair = r;
        result = { keepBroken: r.keepBroken, output: r.output, inPlace: !!r.inPlace, journal: r.journal, seconds: r.seconds, clusters: r.clusters, durationMs: r.durationMs,
          startMs: r.startMs, cues: r.cues, damage: r.damage, bytes: r.bytes, holesFound: r.holesFound };
      } else if (cmd === 'verify') {
        result = await api.verify(data.output, { emit, gpu: !!data.gpu, signal, extraTimes: data.extraTimes || [],
          durationMs: current && current.lastRepair && current.lastRepair.durationMs });
      } else if (cmd === 'undo') {
        result = api.undo(data.file, current);
        emit({ type: 'log', msg: 'In-place repair undone — the original bytes were restored from the journal.' });
      } else if (cmd === 'drives') {
        result = api.driveInfo(data.file, data.output, data.size);
      } else throw new Error('Unknown command ' + cmd);
      send({ id, type: 'result', data: result });
    } catch (e) {
      send({ id, type: 'error', message: (e && e.message) || String(e) });
    } finally { if (controller) running.delete(id); }
  };
}

module.exports = { makeDispatcher };
