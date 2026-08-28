#!/usr/bin/env node
/**
 * Steering kernel sweep for the 1990–2026 training set (251 storms).
 * Eval: 2019+ storms only (same protocol as v2 backtest), steering LOO.
 * Scores 48h+72h mean track error (the leads the cone depends on most).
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

let best = null;
for (const sLat of [2.5, 3, 4]) {
  for (const sLon of [3, 4.5, 6]) {
    for (const sDoy of [12, 18, 25]) {
      for (const wPrior of [1, 3, 6]) {
        P._setModelParams({ sLat, sLon, sDoy, wPrior });
        const r = score();
        const J = r.e48 + r.e72;   // objective
        const line = `sLat=${sLat} sLon=${sLon} sDoy=${sDoy} wP=${wPrior}: 24h=${r.e24.toFixed(1)} 48h=${r.e48.toFixed(1)} 72h=${r.e72.toFixed(1)}`;
        if (!best || J < best.J) { best = { J, line, p: { sLat, sLon, sDoy, wPrior } }; console.log('* ' + line); }
        else console.log('  ' + line);
      }
    }
  }
}
console.log('\nBEST:', best.line, JSON.stringify(best.p));
