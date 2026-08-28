#!/usr/bin/env node
/**
 * GENESIS v3b — fit the year-conditioning at the scale the signal lives at:
 * SEASONAL ACTIVITY, not single pentads.
 *
 * Model: P(y,b,p) = rate(b,p) · m(y,b,season(p))
 *   m = exp(β·x) with x = [ONI, DMI, OGP-anomaly] measured over the season
 *   window; β fitted by Poisson regression on SEASONAL COUNTS (year, basin,
 *   season) — 3 windows: pre-monsoon (Apr–Jun), monsoon (Jul–Sep),
 *   post-monsoon (Oct–Dec) — the three NIO activity regimes.
 *
 * Reported LOO metrics:
 *   pentad BSS (flat + seasonal refs)  — comparability with v2/v3a
 *   annual-count correlation & MAE     — the "does it know THIS year" test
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
for (const e of EV) {
  const yi = e.season - Y0;
  if (yi >= 0 && yi < NY) occ[e.basin][yi][e.pentad] = 1;
}

// ---- season windows (pentads) ----------------------------------------------
// pre-monsoon Apr–Jun: pentads 18–35 · monsoon Jul–Sep: 36–53 · post Oct–Dec: 54–72
// (Jan–Mar 0–17 folded into "post" — NE-monsoon tail, few events)
const SEAS = [
  { id: 'pre',  p0: 18, p1: 35, m0: 3, m1: 5 },
  { id: 'mon',  p0: 36, p1: 53, m0: 6, m1: 8 },
  { id: 'post', p0: 54, p1: 72, m0: 9, m1: 11 },
  { id: 'ne',   p0: 0,  p1: 17, m0: 0, m1: 2 }
];
const seasonOf = p => SEAS.find(s => p >= s.p0 && p <= s.p1);

// ---- covariates per (year, season) ------------------------------------------
function oniSeason(y, s) {
  const a = ci.oni[String(y)];
  if (!a) return 0;
  let t = 0, n = 0;
  for (let m = s.m0; m <= s.m1; m++) if (a[m] != null) { t += a[m]; n++; }
  return n ? t / n : 0;
}
function dmiSeason(y, s) {
  const a = ci.dmi[String(y)];
  if (!a) return 0;
  let t = 0, n = 0;
  for (let m = s.m0; m <= s.m1; m++) if (a[m] != null) { t += a[m]; n++; }
  return n ? t / n : 0;
}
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
function ogpSeason(b, y, s) {
  const a = OGPA[b][y];
  if (!a) return 0;
  let t = 0, n = 0;
  for (let p = s.p0; p <= s.p1; p++) { t += a[p]; n++; }
  return clamp(t / n, -2.5, 2.5);
}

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

// Poisson regression on aggregate cells {mu0 (climo expected), x[], n}
function fitBeta(cells, D, nIter = 600, lr = 0.25, ridge = 0.02) {
  const beta = new Float64Array(D);
  for (let it = 0; it < nIter; it++) {
    const g = new Float64Array(D);
    for (const c of cells) {
      let e = 0; for (let d = 0; d < D; d++) e += beta[d] * c.x[d];
      const lam = c.mu0 * exp(clamp(e, -2, 2));
      const diff = c.n - lam;
      for (let d = 0; d < D; d++) g[d] += diff * c.x[d];
    }
    for (let d = 0; d < D; d++) beta[d] += lr * (g[d] / cells.length - ridge * beta[d]);
  }
  return beta;
}

// ---- LOO evaluation -----------------------------------------------------------
function evaluate({ useONI = true, useDMI = true, useOGP = true, mCap = 2.2,
                    report = false, perSeasonBeta = true } = {}) {
  let bs = 0, bsFlat = 0, bsSeas = 0;
  const rel = Array.from({ length: 5 }, () => ({ n: 0, p: 0, o: 0 }));
  const annPred = [], annObs = [], annClimo = [];
  let evTot = 0, evTopQ = 0;
  const perBasin = {};
  const betaLog = {};

  for (const b of BASINS) {
    let bBS = 0, bFlat = 0, bSeas = 0;
    for (let yi = 0; yi < NY; yi++) {
      const yr = YEARS[yi];
      const cLoo = new Float64Array(73);
      for (const e of EV) if (e.basin === b && e.season !== yr) cLoo[e.pentad]++;
      const rateLoo = smoothCounts(cLoo).map(v => v / (NY - 1));
      const base = rateLoo.reduce((s, v) => s + v, 0) / 73;

      const covs = (y, s) => {
        const x = [];
        if (useONI) x.push(oniSeason(y, s));
        if (useDMI) x.push(dmiSeason(y, s));
        if (useOGP) x.push(ogpSeason(b, y, s));
        return x;
      };
      const D = (useONI ? 1 : 0) + (useDMI ? 1 : 0) + (useOGP ? 1 : 0);

      // training cells: (year≠yr, season) aggregates
      const betas = {}; // per season id (or 'all')
      if (D) {
        const seasList = perSeasonBeta ? SEAS.filter(s => s.id !== 'ne') : [null];
        for (const s of seasList) {
          const cells = [];
          for (let yj = 0; yj < NY; yj++) {
            if (yj === yi) continue;
            const yb = YEARS[yj];
            const use = s ? [s] : SEAS;
            for (const w of use) {
              let mu0 = 0, n = 0;
              for (let p = w.p0; p <= w.p1; p++) { mu0 += rateLoo[p]; n += occ[b][yj][p]; }
              if (mu0 < 1e-4) continue;
              cells.push({ mu0, x: covs(yb, w), n });
            }
          }
          betas[s ? s.id : 'all'] = fitBeta(cells, D);
        }
      }

      // predict
      const Ps = new Float64Array(73);
      let annP = 0, annO = 0, annC = 0;
      for (let p = 0; p < 73; p++) {
        const s = seasonOf(p);
        let m = 1;
        if (D && s) {
          const bt = betas[s.id] || betas.all;
          if (bt) {
            const x = covs(yr, s);
            let e = 0; for (let d = 0; d < D; d++) e += bt[d] * x[d];
            m = clamp(exp(e), 1 / mCap, mCap);
          }
        }
        const P = clamp(rateLoo[p] * m, 0, 0.95);
        Ps[p] = P;
        const o = occ[b][yi][p];
        bBS += (P - o) ** 2; bFlat += (base - o) ** 2; bSeas += (rateLoo[p] - o) ** 2;
        const bin = min(4, Math.floor(P / 0.1));
        rel[bin].n++; rel[bin].p += P; rel[bin].o += o;
        annP += P; annO += o; annC += rateLoo[p];
      }
      annPred.push(annP); annObs.push(annO); annClimo.push(annC);
      const thr = [...Ps].sort((a, c) => c - a)[Math.floor(73 * 0.25)];
      for (let p = 0; p < 73; p++) if (occ[b][yi][p]) { evTot++; if (Ps[p] >= thr) evTopQ++; }
      if (yi === 0) betaLog[b] = betas;
    }
    bs += bBS; bsFlat += bFlat; bsSeas += bSeas;
    perBasin[b] = null;
  }

  const corr = (a, c) => {
    const n = a.length;
    const ma = a.reduce((x, y) => x + y) / n, mc = c.reduce((x, y) => x + y) / n;
    let sa = 0, sc = 0, sac = 0;
    for (let i = 0; i < n; i++) { const da = a[i] - ma, dc = c[i] - mc; sa += da * da; sc += dc * dc; sac += da * dc; }
    return sac / sqrt(sa * sc || 1);
  };
  const mae = (a, c) => a.reduce((s, v, i) => s + Math.abs(v - c[i]), 0) / a.length;

  const out = {
    bssFlat: 1 - bs / bsFlat,
    bssSeasonal: 1 - bs / bsSeas,
    capture: evTot ? evTopQ / evTot : 0,
    annCorr: corr(annPred, annObs),
    annCorrClimo: corr(annClimo, annObs),
    annMAE: mae(annPred, annObs),
    annMAEClimo: mae(annClimo, annObs),
    reliability: rel.map((r, i) => ({ bin: `${i * 10}–${i * 10 + 10}%`, n: r.n,
      f: r.n ? r.p / r.n : null, o: r.n ? r.o / r.n : null })).filter(r => r.n > 0),
    betaSample: betaLog
  };
  if (report) {
    console.log(`  BSS flat ${(out.bssFlat * 100).toFixed(2)}%  seasonal ${(out.bssSeasonal * 100).toFixed(2)}%  capture ${(out.capture * 100).toFixed(1)}%`);
    console.log(`  annual counts (LOO): corr ${out.annCorr.toFixed(3)} (climo ${out.annCorrClimo.toFixed(3)})  MAE ${out.annMAE.toFixed(2)} (climo ${out.annMAEClimo.toFixed(2)})`);
    for (const r of out.reliability)
      console.log(`    ${r.bin.padEnd(8)} n=${String(r.n).padEnd(6)} fcst=${(r.f * 100).toFixed(2)}%  obs=${(r.o * 100).toFixed(2)}%`);
  }
  return out;
}

console.log(`events=${EV.length} years=${Y0}–${Y1}`);
console.log('\n[seasonal-multiplier model]');
console.log('\n[0] climo only:');
evaluate({ useONI: false, useDMI: false, useOGP: false, report: true });
console.log('\n[1] ONI:');
evaluate({ useONI: true, useDMI: false, useOGP: false, report: true });
console.log('\n[2] DMI:');
evaluate({ useONI: false, useDMI: true, useOGP: false, report: true });
console.log('\n[3] OGP:');
evaluate({ useONI: false, useDMI: false, useOGP: true, report: true });
console.log('\n[4] FULL:');
const full = evaluate({ useONI: true, useDMI: true, useOGP: true, report: true });
console.log('\n  sample LOO betas (year 1990 left out) [ONI, DMI, OGP]:');
for (const b of BASINS)
  for (const [sid, bt] of Object.entries(full.betaSample[b] || {}))
    console.log(`    ${b}/${sid}: [${[...bt].map(v => v.toFixed(3)).join(', ')}]`);
console.log('\nmCap sweep (full):');
for (const c of [1.6, 2.0, 2.2, 2.6, 3.0]) {
  const r = evaluate({ mCap: c });
  console.log(`  cap=${c}: flat ${(r.bssFlat * 100).toFixed(2)}%  seasonal ${(r.bssSeasonal * 100).toFixed(2)}%  annCorr ${r.annCorr.toFixed(3)}  capture ${(r.capture * 100).toFixed(1)}%`);
}
console.log('\nsingle shared beta (no per-season):');
const sh = evaluate({ perSeasonBeta: false, report: true });
