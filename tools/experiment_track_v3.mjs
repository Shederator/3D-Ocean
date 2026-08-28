#!/usr/bin/env node
/**
 * TRACK v3 — does training the steering climatology on 251 storms (1990–2026)
 * improve the forecast on the SAME evaluation set v2 used (2019–25 storms)?
 * Steering stays leave-one-out per storm, so nothing leaks.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(ROOT, 'public');
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('/')) {
    try { return new Response(await readFile(path.join(PUB, u)), { status: 200 }); }
    catch { return new Response('nf', { status: 404 }); }
  }
  return realFetch(url, opts);
};
const om = await import(path.join(ROOT, 'public/static/js/ocean-model.js'));
const { Bathy } = await import(path.join(ROOT, 'public/static/js/bathy.js'));
await Promise.all([Bathy.load(), om.loadRealData()]);
const P = await import(path.join(ROOT, 'public/static/js/predict.js'));

const tr = JSON.parse(await readFile(path.join(PUB, 'static/data/samples/ibtracs_ni_real_tracks.json'), 'utf8'));
const gn = JSON.parse(await readFile(path.join(PUB, 'static/data/samples/ibtracs_ni_genesis.json'), 'utf8'));
const all = tr.storms.filter(s => s.track.length > 6);

const taus = [24, 48, 72];
function scoreEval(trainStorms, evalSeason0) {
  P.initPredict(trainStorms, gn);
  const storms = P.stormsIndexed().filter(s => s.season >= evalSeason0);
  const agg = {};
  for (const t of taus) agg[t] = { m: [], p: [], v: [] };
  for (const s of storms) {
    for (let a = 2; a < s.track.length - 2; a += 2) {
      const fc = P.forecastFrom(s, a);
      if (!fc.verify.length) continue;
      const A = s.track[a], Pv = s.track[Math.max(0, a - 2)];
      const dth = (A.ms - Pv.ms) / 3600e3 || 6;
      const puH = (A.lon - Pv.lon) / dth, pvH = (A.lat - Pv.lat) / dth;
      for (const v of fc.verify) {
        if (!taus.includes(v.tau_h)) continue;
        const m = fc.track.find(q => q.tau_h === v.tau_h);
        if (!m) continue;
        agg[v.tau_h].m.push(P.haversineKm(m.lon, m.lat, v.lon, v.lat));
        agg[v.tau_h].p.push(P.haversineKm(A.lon + puH * v.tau_h, A.lat + pvH * v.tau_h, v.lon, v.lat));
        agg[v.tau_h].v.push(Math.abs(m.wind_kt - v.wind_kt));
      }
    }
  }
  const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
  const out = {};
  for (const t of taus) out[t] = {
    n: agg[t].m.length, model: mean(agg[t].m), persist: mean(agg[t].p),
    skill: (1 - mean(agg[t].m) / mean(agg[t].p)) * 100, vmae: mean(agg[t].v)
  };
  return out;
}

console.log('eval = 2019+ storms in both cases; steering LOO per storm\n');
console.log('[A] steering trained on 2019+ only (v2 config):');
const A = scoreEval(all.filter(s => s.season >= 2019), 2019);
for (const t of taus) console.log(`  +${t}h n=${A[t].n} model=${A[t].model.toFixed(1)}km persist=${A[t].persist.toFixed(1)}km skill=${A[t].skill.toFixed(1)}% vMAE=${A[t].vmae.toFixed(2)}`);

console.log('\n[B] steering trained on ALL 1990–2026 storms (v3):');
const B = scoreEval(all, 2019);
for (const t of taus) console.log(`  +${t}h n=${B[t].n} model=${B[t].model.toFixed(1)}km persist=${B[t].persist.toFixed(1)}km skill=${B[t].skill.toFixed(1)}% vMAE=${B[t].vmae.toFixed(2)}`);
