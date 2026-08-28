#!/usr/bin/env node
/**
 * GENESIS v3c — final spec selection with shrinkage.
 *
 * v3b showed per-season betas (18 params / 184 events) overfit. Here:
 *   - ONE beta per basin (D covariates), fitted on pentad cells (v3a scheme)
 *     with ridge; covariates are season-window means so the multiplier is
 *     smooth in time.
 *   - ridge sweep + covariate subset selection, LOO scored.
 *   - PROPER annual metrics: correlation of predicted vs observed TOTAL
 *     yearly counts (both basins), which is 0 by construction for climo.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(ROOT, 'public');
const clamp = (x, a, b) => x < a ? a : x > b ? b : x;
const { exp, min, max, sqrt } = Math;

const gn = JSON.parse(await readFile(path.join(PUB, 'static/data/samples/ibtracs_ni_genesis.json'), 'utf8'));
const ci = JSON.parse(await readFile(path.join(PUB, 'static/data/samples/climate_indices.json'), 'utf8'));
const yo = JSON.parse(await readFile(path.join(PUB, 'static/data/samples/year_ogp.json'), 'utf8'));

const BASINS = ['bob', 'as'];
const parseT = s => new Date(s.replace(' ', 'T') + 'Z').getTime();
const doyOf = ms => { const d = new Date(ms); return (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000; };

const EV = gn.events
  .filter(e => e.lon >= 40 && e.lon <= 100 && e.lat >= 0 && e.lat <= 28)
  .map(e => ({ ...e, pentad: clamp(Math.floor(doyOf(parseT(e.time)) / 5), 0, 72),
               basin: e.lon >= 77.5 ? 'bob' : 'as' }));
const [Y0, Y1] = gn.years;
const YEARS = []; for (let y = Y0; y <= Y1; y++) YEARS.push(y);
const NY = YEARS.length;
const occ = {};
for (const b of BASINS) occ[b] = YEARS.map(() => new Uint8Array(73));
for (const e of EV) { const yi = e.season - Y0; if (yi >= 0 && yi < NY) occ[e.basin][yi][e.pentad] = 1; }

const SEAS = [
  { id: 'ne',   p0: 0,  p1: 17, m0: 0, m1: 2 },
  { id: 'pre',  p0: 18, p1: 35, m0: 3, m1: 5 },
  { id: 'mon',  p0: 36, p1: 53, m0: 6, m1: 8 },
  { id: 'post', p0: 54, p1: 72, m0: 9, m1: 11 }
];
const seasonOf = p => SEAS.find(s => p >= s.p0 && p <= s.p1);

const seasMean = (arr, s) => {
  if (!arr) return 0;
  let t = 0, n = 0;
  for (let m = s.m0; m <= s.m1; m++) if (arr[m] != null) { t += arr[m]; n++; }
  return n ? t / n : 0;
};
const OGPA = {};
{
  const staged = Object.keys(yo.years).map(Number);
  for (const b of BASINS) {
    const sd = new Float64Array(73);
    for (let p = 0; p < 73; p++) {
      let s = 0, s2 = 0;
      for (const y of staged) { const v = yo.years[y][b].mu[p]; s += v; s2 += v * v; }
      const m = s / staged.length;
      sd[p] = sqrt(max(1e-8, s2 / staged.length - m * m));
    }
    OGPA[b] = {};
    for (const y of staged) {
      const a = new Float64Array(73);
      for (let p = 0; p < 73; p++) a[p] = (yo.years[y][b].mu[p] - yo.mean[b].mu[p]) / sd[p];
      OGPA[b][y] = a;
    }
  }
}
const ogpSeason = (b, y, s) => {
  const a = OGPA[b][y];
  if (!a) return 0;
  let t = 0, n = 0;
  for (let p = s.p0; p <= s.p1; p++) { t += a[p]; n++; }
  return clamp(t / n, -2.5, 2.5);
};

function smoothCounts(counts, sigma = 2.5) {
  const out = new Float64Array(73);
  const K = Math.ceil(3 * sigma);
  for (let p = 0; p < 73; p++) {
    let s = 0, w = 0;
    for (let k = -K; k <= K; k++) {
      const q = (p + k + 73 * 8) % 73;
      const g = exp(-(k * k) / (2 * sigma * sigma));
      s += g * counts[q]; w += g;
    }
    out[p] = s / w;
  }
  return out;
}

function fitBeta(cells, D, ridge, nIter = 800, lr = 0.3) {
  const beta = new Float64Array(D);
  for (let it = 0; it < nIter; it++) {
    const g = new Float64Array(D);
    for (const c of cells) {
      let e = 0; for (let d = 0; d < D; d++) e += beta[d] * c.x[d];
      const lam = c.mu0 * exp(clamp(e, -2, 2));
      for (let d = 0; d < D; d++) g[d] += (c.n - lam) * c.x[d];
    }
    for (let d = 0; d < D; d++) beta[d] += lr * (g[d] / cells.length - ridge * beta[d]);
  }
  return beta;
}

function evaluate({ use = ['oni', 'dmi', 'ogp'], ridge = 0.05, mCap = 1.8, report = false } = {}) {
  const D = use.length;
  let bs = 0, bsFlat = 0, bsSeas = 0;
  const rel = Array.from({ length: 5 }, () => ({ n: 0, p: 0, o: 0 }));
  // annual totals per year (both basins)
  const annP = new Float64Array(NY), annO = new Float64Array(NY);
  let evTot = 0, evTopQ = 0;
  const betasLast = {};

  for (const b of BASINS) {
    for (let yi = 0; yi < NY; yi++) {
      const yr = YEARS[yi];
      const cLoo = new Float64Array(73);
      for (const e of EV) if (e.basin === b && e.season !== yr) cLoo[e.pentad]++;
      const rateLoo = smoothCounts(cLoo).map(v => v / (NY - 1));
      const base = rateLoo.reduce((s, v) => s + v, 0) / 73;

      const covs = (y, s) => use.map(u =>
        u === 'oni' ? seasMean(ci.oni[String(y)], s) :
        u === 'dmi' ? seasMean(ci.dmi[String(y)], s) :
        ogpSeason(b, y, s));

      let beta = null;
      if (D) {
        const cells = [];
        for (let yj = 0; yj < NY; yj++) {
          if (yj === yi) continue;
          const yb = YEARS[yj];
          for (const w of SEAS) {
            let mu0 = 0, n = 0;
            for (let p = w.p0; p <= w.p1; p++) { mu0 += rateLoo[p]; n += occ[b][yj][p]; }
            if (mu0 < 1e-4) continue;
            cells.push({ mu0, x: covs(yb, w), n });
          }
        }
        beta = fitBeta(cells, D, ridge);
      }
      betasLast[b] = beta;

      const Ps = new Float64Array(73);
      for (let p = 0; p < 73; p++) {
        let m = 1;
        if (beta) {
          const x = covs(yr, seasonOf(p));
          let e = 0; for (let d = 0; d < D; d++) e += beta[d] * x[d];
          m = clamp(exp(e), 1 / mCap, mCap);
        }
        const P = clamp(rateLoo[p] * m, 0, 0.95);
        Ps[p] = P;
        const o = occ[b][yi][p];
        bs += (P - o) ** 2; bsFlat += (base - o) ** 2; bsSeas += (rateLoo[p] - o) ** 2;
        const bin = min(4, Math.floor(P / 0.1));
        rel[bin].n++; rel[bin].p += P; rel[bin].o += o;
        annP[yi] += P; annO[yi] += o;
      }
      const thr = [...Ps].sort((a, c) => c - a)[Math.floor(73 * 0.25)];
      for (let p = 0; p < 73; p++) if (occ[b][yi][p]) { evTot++; if (Ps[p] >= thr) evTopQ++; }
    }
  }

  const corr = (a, c) => {
    const n = a.length;
    const ma = [...a].reduce((x, y) => x + y) / n, mc = [...c].reduce((x, y) => x + y) / n;
    let sa = 0, sc = 0, sac = 0;
    for (let i = 0; i < n; i++) { const da = a[i] - ma, dc = c[i] - mc; sa += da * da; sc += dc * dc; sac += da * dc; }
    return sa * sc ? sac / sqrt(sa * sc) : 0;
  };
  const out = {
    bssFlat: 1 - bs / bsFlat, bssSeasonal: 1 - bs / bsSeas,
    capture: evTot ? evTopQ / evTot : 0,
    annCorr: corr(annP, annO),
    betas: betasLast,
    reliability: rel.map((r, i) => ({ bin: `${i * 10}–${i * 10 + 10}%`, n: r.n,
      f: r.n ? r.p / r.n : null, o: r.n ? r.o / r.n : null })).filter(r => r.n > 0)
  };
  if (report) {
    console.log(`  BSS flat ${(out.bssFlat * 100).toFixed(2)}%  seasonal ${(out.bssSeasonal * 100).toFixed(2)}%  capture ${(out.capture * 100).toFixed(1)}%  annCorr ${out.annCorr.toFixed(3)}`);
    for (const r of out.reliability)
      console.log(`    ${r.bin.padEnd(8)} n=${String(r.n).padEnd(6)} fcst=${(r.f * 100).toFixed(2)}%  obs=${(r.o * 100).toFixed(2)}%`);
  }
  return out;
}

console.log(`events=${EV.length} years=${Y0}–${Y1} (annCorr for climo = 0 by construction)`);
const combos = [
  ['dmi'], ['ogp'], ['oni'],
  ['dmi', 'ogp'], ['oni', 'dmi'], ['oni', 'ogp'],
  ['oni', 'dmi', 'ogp']
];
for (const use of combos) {
  console.log(`\n[${use.join('+')}]`);
  for (const ridge of [0.02, 0.05, 0.1, 0.2]) {
    const r = evaluate({ use, ridge });
    console.log(`  ridge=${ridge}: flat ${(r.bssFlat * 100).toFixed(2)}%  seasonal ${(r.bssSeasonal * 100).toFixed(2)}%  annCorr ${r.annCorr.toFixed(3)}  capture ${(r.capture * 100).toFixed(1)}%`);
  }
}
console.log('\nbest candidate detail:');
const best = evaluate({ use: ['dmi', 'ogp'], ridge: 0.05, report: true });
console.log('  final betas [dmi, ogp]:', Object.fromEntries(Object.entries(best.betas).map(([b, v]) => [b, [...v].map(x => +x.toFixed(3))])));
console.log('\nmCap sweep for best:');
for (const c of [1.5, 1.8, 2.2, 2.6]) {
  const r = evaluate({ use: ['dmi', 'ogp'], ridge: 0.05, mCap: c });
  console.log(`  cap=${c}: flat ${(r.bssFlat * 100).toFixed(2)}%  seasonal ${(r.bssSeasonal * 100).toFixed(2)}%  annCorr ${r.annCorr.toFixed(3)}`);
}
