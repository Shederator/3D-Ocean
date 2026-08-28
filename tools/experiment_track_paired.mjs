#!/usr/bin/env node
/**
 * PAIRED comparison of steering configs — scores only the (analysis, lead)
 * points where BOTH configs produced a forecast, so integrator attrition
 * (tracks leaving the domain) cannot masquerade as skill.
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
const all = tr.storms.filter(s => s.track.length > 6);
const taus = [24, 48, 72];

function collect(train, params) {
  P.initPredict(train, gn);
  P._setModelParams(params);
  const out = new Map();  // key sid:a:tau -> err
  for (const s of P.stormsIndexed().filter(s => s.season >= 2019)) {
    for (let a = 2; a < s.track.length - 2; a += 2) {
      const fc = P.forecastFrom(s, a);
      for (const v of fc.verify) {
        if (!taus.includes(v.tau_h)) continue;
        const m = fc.track.find(q => q.tau_h === v.tau_h);
        if (m) out.set(`${s.sid}:${a}:${v.tau_h}`, P.haversineKm(m.lon, m.lat, v.lon, v.lat));
      }
    }
  }
  return out;
}

const configs = [
  ['v2: 49 storms, sDoy25 wP3 T36', all.filter(s => s.season >= 2019), { sLat: 4, sLon: 6, sDoy: 25, wPrior: 3, tPersist: 36 }],
  ['v3: 251 storms, sDoy18 wP1 T30', all, { sLat: 4, sLon: 6, sDoy: 18, wPrior: 1, tPersist: 30 }],
  ['v3alt: 251 storms, sDoy25 wP3 T36', all, { sLat: 4, sLon: 6, sDoy: 25, wPrior: 3, tPersist: 36 }]
];
const results = configs.map(([name, train, prm]) => [name, collect(train, prm)]);

// paired keys present in ALL configs
const keys = [...results[0][1].keys()].filter(k => results.every(([, m]) => m.has(k)));
console.log(`paired points: ${keys.length}`);
for (const t of taus) {
  const ks = keys.filter(k => k.endsWith(':' + t));
  console.log(`\n+${t}h (n=${ks.length}):`);
  for (const [name, m] of results) {
    const mean = ks.reduce((s, k) => s + m.get(k), 0) / ks.length;
    console.log(`  ${name}: ${mean.toFixed(1)} km`);
  }
}
