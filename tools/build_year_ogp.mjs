#!/usr/bin/env node
/**
 * Precompute the per-year Ocean Genesis Potential (OGP) basin profiles from
 * the staged per-year GODAS field packs (the "time machine" data).
 *
 * For every staged year (1998–2025) and both basins this evaluates the same
 * ogpAt() the engine uses — but against THAT year's genuine temperature
 * fields — and stores the 73-pentad basin peak. The genesis model v3 uses the
 * departure of a year's OGP from the multi-year mean as its ocean-state
 * covariate, which is what makes the formation probability differ between
 * years for physical (not just index-based) reasons.
 *
 * Two statistics per basin-pentad: the OGP basin PEAK (used to seed systems)
 * saturates near 1 in peak season, so the year-covariate uses the basin MEAN,
 * which keeps its interannual spread (warm vs cool years) even mid-season.
 *
 * Output: public/static/data/samples/year_ogp.json
 *   { years: { "1998": { bob: {pk:[73],mu:[73]}, as: {...} }, ... },
 *     mean:  { bob: {pk:[73],mu:[73]}, as: {...} } }
 */
import { readFile, writeFile } from 'node:fs/promises';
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
// engine constants must match predict.js BASINS exactly
const BASINS = P.BASINS;

const idx = JSON.parse(await readFile(path.join(PUB, 'static/data/real/years/index.json'), 'utf8'));
const years = (idx.years || []).map(e => e.year ?? e).sort((a, b) => a - b);

/** 73-pentad basin OGP stats against the CURRENTLY LOADED field pack. */
function basinStats() {
  const out = {};
  for (const b of BASINS) {
    const pk = new Array(73), mu = new Array(73);
    for (let p = 0; p < 73; p++) {
      const doy = p * 5 + 2.5;
      let hi = 0, s = 0, c = 0;
      const N = 7;
      for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) {
        const lon = b.lon0 + (b.lon1 - b.lon0) * i / N;
        const lat = b.lat0 + (b.lat1 - b.lat0) * j / N;
        const v = P.ogpAt(lon, lat, doy);
        s += v; c++;
        if (v > hi) hi = v;
      }
      pk[p] = +hi.toFixed(4);
      mu[p] = +(s / c).toFixed(4);
    }
    out[b.id] = { pk, mu };
  }
  return out;
}

const perYear = {};
for (const y of years) {
  await om.loadYearData(y);
  P.invalidateFieldCaches();
  perYear[y] = basinStats();
  const s = BASINS.map(b => {
    const a = perYear[y][b.id].mu;
    return `${b.id} mu-max=${Math.max(...a).toFixed(3)}`;
  }).join('  ');
  console.log(`${y}: ${s}`);
}

// multi-year mean profiles (the reference the anomaly is measured against)
const mean = {};
for (const b of BASINS) {
  const mp = new Array(73).fill(0), mm = new Array(73).fill(0);
  for (const y of years) for (let p = 0; p < 73; p++) {
    mp[p] += perYear[y][b.id].pk[p];
    mm[p] += perYear[y][b.id].mu[p];
  }
  mean[b.id] = { pk: mp.map(v => +(v / years.length).toFixed(4)),
                 mu: mm.map(v => +(v / years.length).toFixed(4)) };
}

const OUT = path.join(PUB, 'static/data/samples/year_ogp.json');
await writeFile(OUT, JSON.stringify({
  source: 'ogpAt() evaluated on per-year NCEP GODAS field packs (time machine data)',
  years: perYear, mean
}, null, 0));
console.log(`-> ${OUT} (${years.length} years)`);
