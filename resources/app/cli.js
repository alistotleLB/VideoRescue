#!/usr/bin/env node
'use strict';
// Command-line front end (also used for testing):
//   node cli.js <damaged file> [--out repaired.mkv] [--ref reference.mkv] [--no-sample] [--fps 25] [--analyze-only] [--no-verify]
//        [--budget seconds --state job.json]   (pause/resume long rewrites across runs)
const fs = require('fs');
const { analyze, repair, verify } = require('./engine/repair');

const reviver = (k, v) => (v && v.type === 'Buffer' && Array.isArray(v.data) ? Buffer.from(v.data) : v);

(async () => {
  const args = process.argv.slice(2);
  const opt = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const valued = ['--out', '--ref', '--budget', '--state', '--mode', '--scan', '--fps'];
  const file = args.find((a, i) => !a.startsWith('--') && !valued.includes(args[i - 1]));
  if (!file) { console.log('usage: node cli.js <file> [--out out.mkv] [--ref reference.mkv] [--analyze-only] [--no-verify] [--budget s --state job.json]'); process.exit(1); }
  const t0 = Date.now();
  const lastPct = {};
  const emit = e => {
    if (e.type === 'log') console.log(`  [${((Date.now() - t0) / 1000).toFixed(1)}s] ` + e.msg);
    else if (e.type === 'phase') console.log(`\n== ${e.label}`);
    else if (e.type === 'progress') { const p = Math.floor(e.value * 10); if (lastPct[e.name] !== p) { lastPct[e.name] = p; console.log(`  [${e.name} ${p * 10}%${e.info ? ' ' + e.info : ''}]`); } }
  };
  const stateFile = opt('--state');
  let job = stateFile && fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8'), reviver) : null;
  let report;
  if (job) { report = job.report; console.log('Resuming saved job at', ((job.resume && job.resume.progress) || 0) * 100 | 0, '%'); }
  else {
    report = await analyze(file, { emit, referenceFile: opt('--ref'), scanMode: opt('--scan') || 'quick', noSample: args.includes('--no-sample') });
    const { _state, map, preview, ...pub } = report;
    console.log('\nREPORT', JSON.stringify(pub, null, 1).slice(0, 6000));
    console.log(`TIMING analysis ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    if (args.includes('--analyze-only') || !report.canRepair) return;
  }
  if (!job || !job.done) {
    const budget = opt('--budget') ? Math.max(5, +opt('--budget') * 1000 - (Date.now() - t0)) : undefined;
    const tr = Date.now();
    const overwrite = !!opt('--out') || !!(job && job.overwrite);      // a name the user typed may be replaced; a suggested one never
    const res = await repair(report, { output: opt('--out') || (job && job.output), overwrite, mode: opt('--mode') || 'rebuild', fps: opt('--fps') ? +opt('--fps') : undefined, keepBroken: args.includes('--keep-broken'), emit, timeBudgetMs: budget, resume: job && job.resume && job.resume.state });
    console.log(`TIMING repair ${((Date.now() - tr) / 1000).toFixed(1)} s`);
    if (res.paused) {
      fs.writeFileSync(stateFile, JSON.stringify({ report, output: res.output, overwrite, resume: { state: res.state, progress: res.progress } }));
      console.log(`PAUSED at ${(res.progress * 100).toFixed(1)}% — run again with the same --state to continue.`);
      return;
    }
    console.log(`repair done in ${((Date.now() - t0) / 1000).toFixed(1)} s ->`, res.output);
    job = { report, output: res.output, done: true, durationMs: res.durationMs };
    if (stateFile) fs.writeFileSync(stateFile, JSON.stringify(job));
  }
  if (args.includes('--no-verify')) return;
  const tv = Date.now();
  const v = await verify(job.output, { emit, durationMs: job.durationMs, gpu: args.includes('--gpu') });
  console.log(`TIMING verify ${((Date.now() - tv) / 1000).toFixed(1)} s`);
  const { thumbs, ...vp } = v;
  console.log('VERIFY', JSON.stringify(vp, null, 1));
  if (args.includes('--thumbs')) thumbs.forEach((t, i) => fs.writeFileSync(`${job.output}.thumb${i}.jpg`, Buffer.from(t.src.split(',')[1], 'base64')));
})().catch(e => { console.error('FAILED:', e.stack || e.message); process.exit(2); });
