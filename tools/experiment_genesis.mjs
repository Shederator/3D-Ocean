#!/usr/bin/env node
/**
 * Genesis probability experimentation: catalog cleaning, blend weight,
 * smoothing sigma — scored leave-one-year-out exactly like predict.js.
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

const gn = JSON.parse(await readFile(path.join(PUB, 'static/data/samples/ibtracs_ni_genesis_1995_2024.json'), 'utf8'));
const tr = JSON.parse(await readFile(path.join(PUB, 'static/data/samples/ibtracs_ni_real_tracks.json'), 'utf8'));
P.initPredict(tr.storms.filter(s => s.track.length > 6), gn);

const clamp = (x, a, b) => x < a ? a : x > b ? b : x;
const { exp, min, max } = Math;

const parseT = s => new Date(s.replace(' ', 'T') + 'Z').getTime();
const doyOf = ms => { const d = new Date(ms); return (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000 + d.getUTCHours() / 24; };

const BASINS = [
  { id: 'bob', name: 'Bay of Bengal', lon0: 80, lon1: 98, lat0: 5, lat1: 21 },
  { id: 'as', name: 'Arabian Sea', lon0: 56, lon1: 75, lat0: 5, lat1: 22 }
];
const [y0, y1] = gn.years; const years = y1 - y0 + 1;

function prepEvents(filterNIO) {
  return gn.events
    .filter(e => !filterNIO || (e.lon >= 40 && e.lon <= 100))
    .map(e => {
      const ms = parseT(e.time), doy = doyOf(ms);
      return { ...e, doy, pentad: clamp(Math.floor(doy / 5), 0, 72), basin: e.lon >= 77.5 ? 'bob' : 'as' };
    });
}

function smoothCounts(counts, sigma) {
  const out = new Float64Array(73);
  const K = Math.ceil(3 * sigma);
  for (let p = 0; p < 73; p++) {
    let s = 0, w = 0;
    for (let k = -K; k <= K; k++) {
      const q = (p + k + 73) % 73;
      const g = exp(-(k * k) / (2 * sigma * sigma));
      s += g * counts[q]; w += g;
    }
    out[p] = s / w;
  }
  return out;
}

function fitCurve(samples) {
  const sorted = [...samples].sort((a, b) => a[0] - b[0]);
  const NB = 8, per = Math.ceil(sorted.length / NB);
  const bins = [];
  for (let b = 0; b < NB; b++) {
    const sl = sorted.slice(b * per, (b + 1) * per);
    if (!sl.length) continue;
    bins.push([sl.reduce((s, x) => s + x[0], 0) / sl.length, sl.reduce((s, x) => s + x[1], 0) / sl.length]);
  }
  for (let i = 1; i < bins.length; i++) bins[i][1] = max(bins[i][1], bins[i - 1][1]);
  return x => {
    if (!bins.length) return 0;
    if (x <= bins[0][0]) return bins[0][1] * clamp(x / max(bins[0][0], 1e-6), 0, 1);
    if (x >= bins[bins.length - 1][0]) return bins[bins.length - 1][1];
    for (let i = 1; i < bins.length; i++) {
      if (x <= bins[i][0]) {
        const f = (x - bins[i - 1][0]) / (bins[i][0] - bins[i - 1][0] || 1);
        return bins[i - 1][1] + (bins[i][1] - bins[i - 1][1]) * f;
      }
    }
    return bins[bins.length - 1][1];
  };
}

// pre-compute OGP peaks per basin/pentad (year-independent climatology)
const peaks = {};
for (const b of BASINS) {
  peaks[b.id] = [];
  for (let p = 0; p < 73; p++) peaks[b.id].push(P.ogpBasinPeak(b, p).peak);
}

function loo(events, { blend, sigma }) {
  const occ = {};
  for (const b of BASINS) { occ[b.id] = []; for (let y = 0; y < years; y++) occ[b.id].push(new Uint8Array(73)); }
  for (const e of events) {
    const y = e.season - y0;
    if (y >= 0 && y < years) occ[e.basin][y][e.pentad] = 1;
  }
  let bs = 0, bsRef = 0, evTot = 0, evTopQ = 0;
  const perBasin = {};
  for (const b of BASINS) {
    let bBS = 0, bRef = 0;
    for (let y = 0; y < years; y++) {
      const cLoo = new Float64Array(73);
      for (const e of events) if (e.basin === b.id && e.season - y0 !== y) cLoo[e.pentad]++;
      const rateLoo = smoothCounts(cLoo, sigma).map(v => v / (years - 1));
      const curve = fitCurve(peaks[b.id].map((pk, p) => [pk, rateLoo[p]]));
      const base = rateLoo.reduce((s, v) => s + v, 0) / 73;
      const Ps = peaks[b.id].map((pk, p) => clamp(blend * curve(pk) + (1 - blend) * rateLoo[p], 0, 0.95));
      for (let p = 0; p < 73; p++) {
        const o = occ[b.id][y][p];
        bBS += (Ps[p] - o) ** 2; bRef += (base - o) ** 2;
        if (o) evTot++;
      }
      const thr = [...Ps].sort((a, b2) => b2 - a)[Math.floor(73 * 0.25)];
      for (let p = 0; p < 73; p++) if (occ[b.id][y][p] && Ps[p] >= thr) evTopQ++;
    }
    bs += bBS; bsRef += bRef;
    perBasin[b.id] = +(100 * (1 - bBS / bRef)).toFixed(2);
  }
  return { bss: +(100 * (1 - bs / bsRef)).toFixed(2), capture: +(100 * evTopQ / evTot).toFixed(1), perBasin };
}

console.log('events all:', gn.events.length, ' NIO-only:', prepEvents(true).length);
for (const filterNIO of [false, true]) {
  const ev = prepEvents(filterNIO);
  for (const sigma of [1.5, 2.0, 2.5, 3.0]) {
    for (const blend of [0.3, 0.5, 0.7]) {
      const r = loo(ev, { blend, sigma });
      console.log(`NIO=${filterNIO} sigma=${sigma} blend=${blend}: BSS=${r.bss}% capture=${r.capture}% perBasin=${JSON.stringify(r.perBasin)}`);
    }
  }
}

// ---- exp2: per-basin sigma + shrinkage + capture-oriented sharpening ---------
function loo2(events, cfg) {
  const { blend, sigmaB, sigmaA, shrink } = cfg;
  const occ = {};
  for (const b of BASINS) { occ[b.id] = []; for (let y = 0; y < years; y++) occ[b.id].push(new Uint8Array(73)); }
  for (const e of events) {
    const y = e.season - y0;
    if (y >= 0 && y < years) occ[e.basin][y][e.pentad] = 1;
  }
  let bs = 0, bsRef = 0, evTot = 0, evTopQ = 0;
  const perBasin = {};
  const relBins = Array.from({ length: 10 }, () => ({ n: 0, p: 0, o: 0 }));
  for (const b of BASINS) {
    const sigma = b.id === 'bob' ? sigmaB : sigmaA;
    let bBS = 0, bRef = 0;
    for (let y = 0; y < years; y++) {
      const cLoo = new Float64Array(73);
      for (const e of events) if (e.basin === b.id && e.season - y0 !== y) cLoo[e.pentad]++;
      const rateRaw = smoothCounts(cLoo, sigma).map(v => v / (years - 1));
      const base = rateRaw.reduce((s, v) => s + v, 0) / 73;
      const rateLoo = rateRaw.map(v => base + (v - base) * shrink);
      const curve = fitCurve(peaks[b.id].map((pk, p) => [pk, rateLoo[p]]));
      const Ps = peaks[b.id].map((pk, p) => clamp(blend * curve(pk) + (1 - blend) * rateLoo[p], 0, 0.95));
      for (let p = 0; p < 73; p++) {
        const o = occ[b.id][y][p];
        bBS += (Ps[p] - o) ** 2; bRef += (base - o) ** 2;
        if (o) evTot++;
        const bin = min(9, Math.floor(Ps[p] / 0.05));
        relBins[bin].n++; relBins[bin].p += Ps[p]; relBins[bin].o += o;
      }
      const thr = [...Ps].sort((a, b2) => b2 - a)[Math.floor(73 * 0.25)];
      for (let p = 0; p < 73; p++) if (occ[b.id][y][p] && Ps[p] >= thr) evTopQ++;
    }
    bs += bBS; bsRef += bRef;
    perBasin[b.id] = +(100 * (1 - bBS / bRef)).toFixed(2);
  }
  return { bss: +(100 * (1 - bs / bsRef)).toFixed(2), capture: +(100 * evTopQ / evTot).toFixed(1), perBasin, relBins };
}

console.log('\n--- exp2: per-basin sigma + shrinkage (crossover-aware catalog lon<=105) ---');
const evX = gn.events.filter(e => e.lon <= 105).map(e => {
  const ms = parseT(e.time), doy = doyOf(ms);
  return { ...e, doy, pentad: clamp(Math.floor(doy / 5), 0, 72), basin: e.lon >= 77.5 ? 'bob' : 'as' };
});
console.log('catalog size lon<=105:', evX.length);
for (const sigmaB of [1.5, 2, 2.5]) for (const sigmaA of [1.0, 1.5, 2]) for (const shrink of [0.85, 1.0]) {
  const r = loo2(evX, { blend: 0.3, sigmaB, sigmaA, shrink });
  console.log(`sB=${sigmaB} sA=${sigmaA} shr=${shrink}: BSS=${r.bss}% cap=${r.capture}% ${JSON.stringify(r.perBasin)}`);
}
console.log('\n--- blend sweep at best sigma ---');
for (const blend of [0.15, 0.25, 0.35, 0.45]) {
  const r = loo2(evX, { blend, sigmaB: 2, sigmaA: 1.5, shrink: 1.0 });
  console.log(`blend=${blend}: BSS=${r.bss}% cap=${r.capture}% ${JSON.stringify(r.perBasin)}`);
}

// ---- exp3: recency-weighted climatology (AS trend) + capture tuning ----------
function loo3(events, cfg) {
  const { blend, sigma, halflife } = cfg;   // halflife in years for recency weight
  const occ = {};
  for (const b of BASINS) { occ[b.id] = []; for (let y = 0; y < years; y++) occ[b.id].push(new Uint8Array(73)); }
  for (const e of events) {
    const y = e.season - y0;
    if (y >= 0 && y < years) occ[e.basin][y][e.pentad] = 1;
  }
  let bs = 0, bsRef = 0, evTot = 0, evTopQ = 0;
  const perBasin = {};
  for (const b of BASINS) {
    let bBS = 0, bRef = 0;
    for (let y = 0; y < years; y++) {
      const cLoo = new Float64Array(73);
      let wSum = 0;
      for (let yy = 0; yy < years; yy++) {
        if (yy === y) continue;
        const w = halflife ? Math.pow(0.5, Math.abs(years - 1 - yy) / halflife) : 1;
        wSum += w;
        for (const e of events) if (e.basin === b.id && e.season - y0 === yy) cLoo[e.pentad] += w;
      }
      const rateLoo = smoothCounts(cLoo, sigma).map(v => v / wSum);
      const curve = fitCurve(peaks[b.id].map((pk, p) => [pk, rateLoo[p]]));
      const base = rateLoo.reduce((s, v) => s + v, 0) / 73;
      const Ps = peaks[b.id].map((pk, p) => clamp(blend * curve(pk) + (1 - blend) * rateLoo[p], 0, 0.95));
      for (let p = 0; p < 73; p++) {
        const o = occ[b.id][y][p];
        bBS += (Ps[p] - o) ** 2; bRef += (base - o) ** 2;
        if (o) evTot++;
      }
      const thr = [...Ps].sort((a, b2) => b2 - a)[Math.floor(73 * 0.25)];
      for (let p = 0; p < 73; p++) if (occ[b.id][y][p] && Ps[p] >= thr) evTopQ++;
    }
    bs += bBS; bsRef += bRef;
    perBasin[b.id] = +(100 * (1 - bBS / bRef)).toFixed(2);
  }
  return { bss: +(100 * (1 - bs / bsRef)).toFixed(2), capture: +(100 * evTopQ / evTot).toFixed(1), perBasin };
}
console.log('\n--- exp3: recency halflife (all events, blend=0.3, sigma=2) ---');
const evAll = prepEvents(false);
for (const halflife of [0, 10, 15, 20, 30]) {
  const r = loo3(evAll, { blend: 0.3, sigma: 2, halflife });
  console.log(`halflife=${halflife || 'none'}: BSS=${r.bss}% cap=${r.capture}% ${JSON.stringify(r.perBasin)}`);
}
console.log('\n--- exp3b: blend fine sweep sigma 2/2.5 with best halflife ---');
for (const sigma of [2, 2.5]) for (const blend of [0.2, 0.3, 0.4]) {
  const r = loo3(evAll, { blend, sigma, halflife: 0 });
  console.log(`sigma=${sigma} blend=${blend}: BSS=${r.bss}% cap=${r.capture}% ${JSON.stringify(r.perBasin)}`);
}

// ---- exp4: final config check on the CLEANED catalog (as shipped) ------------
console.log('\n--- exp4: cleaned catalog (40-100E, 0-28N) blend/sigma matrix ---');
const evClean = gn.events.filter(e => e.lon >= 40 && e.lon <= 100 && e.lat >= 0 && e.lat <= 28).map(e => {
  const ms = parseT(e.time), doy = doyOf(ms);
  return { ...e, doy, pentad: clamp(Math.floor(doy / 5), 0, 72), basin: e.lon >= 77.5 ? 'bob' : 'as' };
});
console.log('cleaned catalog size:', evClean.length);
for (const sigma of [2, 2.5, 3]) for (const blend of [0.15, 0.2, 0.25, 0.3]) {
  const r = loo3(evClean, { blend, sigma, halflife: 0 });
  console.log(`sigma=${sigma} blend=${blend}: BSS=${r.bss}% cap=${r.capture}% ${JSON.stringify(r.perBasin)}`);
}
