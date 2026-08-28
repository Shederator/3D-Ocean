#!/usr/bin/env node
/**
 * VARUNA prediction-engine offline harness.
 *
 * Runs the REAL browser modules (ocean-model.js, bathy.js, predict.js) in
 * Node with a filesystem-backed fetch polyfill, so the full backtest suite
 * can be executed and iterated on without a browser. Prints the same
 * verification numbers the UI shows:
 *
 *   node tools/predict_harness.mjs            # summary metrics
 *   node tools/predict_harness.mjs --json     # machine-readable metrics
 *   node tools/predict_harness.mjs --deep     # extra diagnostics
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(ROOT, 'public');

// --- fetch polyfill: serve /static/* from public/ ---------------------------
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('/')) {
    try {
      const buf = await readFile(path.join(PUB, u));
      return new Response(buf, { status: 200 });
    } catch (e) {
      return new Response('not found', { status: 404 });
    }
  }
  return realFetch(url, opts);
};

const om = await import(path.join(ROOT, 'public/static/js/ocean-model.js'));
const { Bathy } = await import(path.join(ROOT, 'public/static/js/bathy.js'));
await Promise.all([Bathy.load(), om.loadRealData()]);
const P = await import(path.join(ROOT, 'public/static/js/predict.js'));

const optJson = f => readFile(path.join(PUB, 'static/data/samples/' + f), 'utf8').then(JSON.parse).catch(() => null);
const [tr, gn, climate, yearOgp] = await Promise.all([
  readFile(path.join(PUB, 'static/data/samples/ibtracs_ni_real_tracks.json'), 'utf8').then(JSON.parse),
  readFile(path.join(PUB, 'static/data/samples/ibtracs_ni_genesis.json'), 'utf8').then(JSON.parse),
  optJson('climate_indices.json'),
  optJson('year_ogp.json')
]);
P.initPredict(tr.storms.filter(s => s.track.length > 6), gn, { climate, yearOgp });

const args = new Set(process.argv.slice(2));
const out = {};

// --- track/intensity backtest ------------------------------------------------
let t0 = performance.now();
const bt = P.runBacktest();
out.backtestMs = Math.round(performance.now() - t0);
out.track = {};
for (const t of bt.taus) {
  const r = bt.table[t];
  if (r.trackKm == null) continue;
  out.track[t] = {
    n: r.n,
    modelKm: +r.trackKm.toFixed(1),
    persistKm: +r.persistKm.toFixed(1),
    imdKm: bt.imd[t],
    skillVsPersist: +((1 - r.trackKm / r.persistKm) * 100).toFixed(1),
    vmaxMAE: +r.intMAE.toFixed(2),
    persistMAE: +r.persistMAE.toFixed(2)
  };
}
out.points = bt.points;
out.storms = bt.storms;

// --- genesis backtest ----------------------------------------------------------
t0 = performance.now();
const gbt = P.genesisBacktest();
out.genesisMs = Math.round(performance.now() - t0);
out.genesis = {
  bss: +(gbt.bss * 100).toFixed(2),
  bssSeasonal: +(gbt.bssSeasonal * 100).toFixed(2),
  capture: +(gbt.captureTopQuartile * 100).toFixed(1),
  perBasin: Object.fromEntries(Object.entries(gbt.perBasin).map(([k, v]) => [k, +(v.bss * 100).toFixed(2)])),
  reliability: gbt.reliability.map(r => ({
    bin: r.bin, n: r.n, f: +(r.forecast * 100).toFixed(2), o: +(r.observed * 100).toFixed(2)
  }))
};

// --- prognostic sanity ---------------------------------------------------------
const cone = P.backtestConeRadii();
out.coneKm = cone;
let hiP = 0, hiPent = 0, sysPentads = 0;
for (let p = 0; p < 73; p++) {
  const bs = P.basinOutlook(p);
  const m = Math.max(...bs.map(b => b.prob));
  if (m > hiP) { hiP = m; hiPent = p; }
  if (P.prognosticSystemsAt(p, cone).length) sysPentads++;
}
out.maxP = +(hiP * 100).toFixed(1);
out.maxPentad = hiPent;
out.sysPentads = sysPentads;

if (args.has('--deep')) {
  // per-storm mean 48h error to find worst-modelled storms
  const per = [];
  for (const s of P.stormsIndexed()) {
    const errs = [];
    for (let a = 2; a < s.track.length - 2; a += 2) {
      const fc = P.forecastFrom(s, a);
      const v = fc.verify.find(q => q.tau_h === 48);
      const m = fc.track.find(q => q.tau_h === 48);
      if (v && m) errs.push(P.haversineKm(m.lon, m.lat, v.lon, v.lat));
    }
    if (errs.length) per.push({ name: s.name, season: s.season, n: errs.length,
      mean48: Math.round(errs.reduce((a, b) => a + b) / errs.length) });
  }
  per.sort((a, b) => b.mean48 - a.mean48);
  out.worstStorms48h = per.slice(0, 12);
  out.bestStorms48h = per.slice(-6);
}

if (args.has('--json')) {
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log(`storms=${out.storms} points=${out.points} backtest=${out.backtestMs}ms genesis=${out.genesisMs}ms`);
  console.log('\nTRACK / INTENSITY (mean km | Vmax MAE kt):');
  console.log('lead   model   persist  IMD-MME  skill%   vMAE   persMAE');
  for (const [t, r] of Object.entries(out.track))
    console.log(`+${t}h`.padEnd(6) + String(r.modelKm).padEnd(8) + String(r.persistKm).padEnd(9) +
      String(r.imdKm).padEnd(9) + String(r.skillVsPersist).padEnd(9) + String(r.vmaxMAE).padEnd(7) + r.persistMAE);
  console.log(`\nGENESIS: BSS(flat)=${out.genesis.bss}%  BSS(seasonal)=${out.genesis.bssSeasonal}%  capture=${out.genesis.capture}%  perBasin=${JSON.stringify(out.genesis.perBasin)}`);
  console.log('reliability:');
  for (const r of out.genesis.reliability)
    console.log(`  ${r.bin.padEnd(8)} n=${String(r.n).padEnd(6)} fcst=${r.f}%  obs=${r.o}%`);
  console.log(`\ncone(km)=${JSON.stringify(out.coneKm)}  maxP=${out.maxP}% @pentad ${out.maxPentad}  sysPentads=${out.sysPentads}/73`);
  if (out.worstStorms48h) {
    console.log('\nworst storms @48h:');
    for (const s of out.worstStorms48h) console.log(`  ${s.season} ${s.name.padEnd(12)} n=${String(s.n).padEnd(4)} ${s.mean48} km`);
  }
}
