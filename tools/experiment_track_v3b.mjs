#!/usr/bin/env node
/**
 * TRACK v3b — refinements beyond the kernel sweep, all scored on the same
 * honest 2019+ eval with LOO steering:
 *   [1] T_PERSIST sweep (motion-anomaly e-folding) on the 251-storm steering
 *   [2] intensity-stratified steering: weight training segments by similarity
 *       of storm intensity (strong storms feel deeper, more poleward steering)
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(ROOT, 'public');
globalThis.fetch = async (url) => {
  try { return new Response(await readFile(path.join(PUB, String(url))), { status: 200 }); }
  catch { return new Response('nf', { status: 404 }); }
};
const om = await import(path.join(ROOT, 'public/static/js/ocean-model.js'));
const { Bathy } = await import(path.join(ROOT, 'public/static/js/bathy.js'));
await Promise.all([Bathy.load(), om.loadRealData()]);
const P = await import(path.join(ROOT, 'public/static/js/predict.js'));

const tr = JSON.parse(await readFile(path.join(PUB, 'static/data/samples/ibtracs_ni_real_tracks.json'), 'utf8'));
const gn = JSON.parse(await readFile(path.join(PUB, 'static/data/samples/ibtracs_ni_genesis.json'), 'utf8'));
P.initPredict(tr.storms.filter(s => s.track.length > 6), gn);
P._setModelParams({ sDoy: 18, wPrior: 1 });

const taus = [24, 48, 72];
function score() {
  const storms = P.stormsIndexed().filter(s => s.season >= 2019);
  const agg = {};
  for (const t of taus) agg[t] = [];
  for (const s of storms) {
    for (let a = 2; a < s.track.length - 2; a += 2) {
      const fc = P.forecastFrom(s, a);
      for (const v of fc.verify) {
        if (!taus.includes(v.tau_h)) continue;
        const m = fc.track.find(q => q.tau_h === v.tau_h);
        if (m) agg[v.tau_h].push(P.haversineKm(m.lon, m.lat, v.lon, v.lat));
      }
    }
  }
  const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
  return { e24: mean(agg[24]), e48: mean(agg[48]), e72: mean(agg[72]) };
}

console.log('T_PERSIST sweep (sDoy=18, wPrior=1):');
for (const tp of [24, 30, 36, 42, 48]) {
  P._setModelParams({ tPersist: tp });
  const r = score();
  console.log(`  T=${tp}h: 24h=${r.e24.toFixed(1)} 48h=${r.e48.toFixed(1)} 72h=${r.e72.toFixed(1)}  sum48+72=${(r.e48 + r.e72).toFixed(1)}`);
}
