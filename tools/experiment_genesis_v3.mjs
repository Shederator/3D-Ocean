#!/usr/bin/env node
/**
 * GENESIS v3 experiment — year-conditioned formation probability.
 *
 * The v2 model was P = 0.25·curve(OGP) + 0.75·seasonalRate where seasonalRate
 * is the 30-yr climatology — identical every year, and the OGP term was
 * computed from climatology fields, so P(year) was constant. BSS 3.7% vs the
 * FLAT base rate, i.e. it only rediscovered the seasonal cycle.
 *
 * v3: P(y,b,p) = seasonalRate(b,p) · exp(β·x(y,b,p)), with covariates
 *   x1 = ONI (ENSO)              — monthly, real observed
 *   x2 = DMI (Indian Ocean Dipole) — monthly, real observed
 *   x3 = per-year basin OGP anomaly — from the genuine GODAS year fields
 * fitted by Poisson regression (counts) with leave-one-year-out validation.
 *
 * Scores reported vs TWO references:
 *   BSS_flat     — vs flat base rate (comparable with the old number)
 *   BSS_seasonal — vs the LOO seasonal climatology itself (the honest test
 *                  of whether the model knows anything about THIS year)
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(ROOT, 'public');
const clamp = (x, a, b) => x < a ? a : x > b ? b : x;
const { exp, min, max } = Math;

const gn = JSON.parse(await readFile(path.join(PUB, 'static/data/samples/ibtracs_ni_genesis.json'), 'utf8'));
const ci = JSON.parse(await readFile(path.join(PUB, 'static/data/samples/climate_indices.json'), 'utf8'));
const yo = JSON.parse(await readFile(path.join(PUB, 'static/data/samples/year_ogp.json'), 'utf8'));

const BASINS = ['bob', 'as'];
const parseT = s => new Date(s.replace(' ', 'T') + 'Z').getTime();
const doyOf = ms => { const d = new Date(ms); return (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000; };

// clean events: NIO proper only (drop West-Pacific crossovers)
const EV = gn.events
  .filter(e => e.lon >= 40 && e.lon <= 100 && e.lat >= 0 && e.lat <= 28)
  .map(e => ({ ...e, pentad: clamp(Math.floor(doyOf(parseT(e.time)) / 5), 0, 72),
               basin: e.lon >= 77.5 ? 'bob' : 'as' }));

const [Y0, Y1] = gn.years;
const YEARS = []; for (let y = Y0; y <= Y1; y++) YEARS.push(y);
const NY = YEARS.length;

// occurrence tensor occ[b][yi][p]
const occ = {};
for (const b of BASINS) { occ[b] = YEARS.map(() => new Uint8Array(73)); }
for (const e of EV) {
  const yi = e.season - Y0;
  if (yi >= 0 && yi < NY) occ[e.basin][yi][e.pentad] = 1;
}

// ---- covariates ------------------------------------------------------------
const monthOfPentad = p => min(11, Math.floor((p * 5 + 2.5) / 30.44));
function oniAt(y, p) {
  const v = ci.oni[String(y)]?.[monthOfPentad(p)];
  return v == null ? 0 : v;
}
function dmiAt(y, p) {
  const v = ci.dmi[String(y)]?.[monthOfPentad(p)];
  return v == null ? 0 : v;
}
// per-year OGP anomaly (basin mean), z-scored per pentad across staged years
const OGPA = {}; // OGPA[b][y] = Float(73) anomaly or null
{
  const staged = Object.keys(yo.years).map(Number);
  for (const b of BASINS) {
    // per-pentad std across years
    const sd = new Float64Array(73);
    for (let p = 0; p < 73; p++) {
      let s = 0, s2 = 0;
      for (const y of staged) { const v = yo.years[y][b].mu[p]; s += v; s2 += v * v; }
      const m = s / staged.length;
      sd[p] = Math.sqrt(max(1e-8, s2 / staged.length - m * m));
    }
    OGPA[b] = {};
    for (const y of staged) {
      const a = new Float64Array(73);
      for (let p = 0; p < 73; p++)
        a[p] = (yo.years[y][b].mu[p] - yo.mean[b].mu[p]) / sd[p];
      OGPA[b][y] = a;
    }
  }
}
function ogpAnomAt(b, y, p) {
  const a = OGPA[b][y];
  if (!a) return 0;
  // smooth: mean over +/-3 pentads (a formation window, not a single pentad)
  let s = 0, n = 0;
  for (let k = -3; k <= 3; k++) { const q = p + k; if (q >= 0 && q < 73) { s += a[q]; n++; } }
  return clamp(s / n, -2.5, 2.5);
}

// ---- seasonal climatology (Gaussian smoothed pentad counts) -----------------
function smoothCounts(counts, sigma) {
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

// ---- Poisson regression: n ~ Poisson(rate·exp(βx)) --------------------------
// gradient ascent on the log-likelihood, tiny param count so this is instant
function fitBeta(cells, nIter = 400, lr = 0.15) {
  // cells: [{rate, x:[...], n}] — rate>0
  const D = cells[0].x.length;
  const beta = new Float64Array(D);
  for (let it = 0; it < nIter; it++) {
    const g = new Float64Array(D);
    for (const c of cells) {
      let e = 0; for (let d = 0; d < D; d++) e += beta[d] * c.x[d];
      const lam = c.rate * exp(clamp(e, -3, 3));
      const diff = c.n - lam;
      for (let d = 0; d < D; d++) g[d] += diff * c.x[d];
    }
    for (let d = 0; d < D; d++) beta[d] += lr * g[d] / cells.length;
  }
  return beta;
}

// ---- leave-one-year-out evaluation ------------------------------------------
function evaluate({ useONI = true, useDMI = true, useOGP = true, sigma = 2.5,
                    basinBeta = true, report = false } = {}) {
  let bs = 0, bsFlat = 0, bsSeas = 0, cells = 0;
  let evTot = 0, evTopQ = 0;
  const rel = Array.from({ length: 5 }, () => ({ n: 0, p: 0, o: 0 }));
  const perBasin = {};

  for (const b of BASINS) {
    let bBS = 0, bFlat = 0, bSeas = 0;
    for (let yi = 0; yi < NY; yi++) {
      const yr = YEARS[yi];
      // LOO seasonal rate
      const cLoo = new Float64Array(73);
      for (const e of EV) if (e.basin === b && e.season !== yr) cLoo[e.pentad]++;
      const rateLoo = smoothCounts(cLoo, sigma).map(v => v / (NY - 1));
      const base = rateLoo.reduce((s, v) => s + v, 0) / 73;

      // LOO beta fit on training cells
      const covs = (y, p) => {
        const x = [];
        if (useONI) x.push(oniAt(y, p));
        if (useDMI) x.push(dmiAt(y, p));
        if (useOGP) x.push(ogpAnomAt(b, y, p));
        return x;
      };
      let beta = null;
      if (useONI || useDMI || useOGP) {
        const train = [];
        for (let yj = 0; yj < NY; yj++) {
          if (yj === yi) continue;
          const yb = YEARS[yj];
          for (let p = 0; p < 73; p++) {
            const r = rateLoo[p];
            if (r < 1e-5) continue;
            train.push({ rate: r, x: covs(yb, p), n: occ[b][yj][p] });
          }
        }
        beta = fitBeta(train);
      }

      // predict left-out year
      const Ps = new Float64Array(73);
      for (let p = 0; p < 73; p++) {
        let P = rateLoo[p];
        if (beta) {
          const x = covs(yr, p);
          let e = 0; for (let d = 0; d < x.length; d++) e += beta[d] * x[d];
          P = rateLoo[p] * exp(clamp(e, -1.5, 1.5));
        }
        P = clamp(P, 0, 0.95);
        Ps[p] = P;
        const o = occ[b][yi][p];
        bBS += (P - o) ** 2;
        bFlat += (base - o) ** 2;
        bSeas += (rateLoo[p] - o) ** 2;
        cells++;
        const bin = min(4, Math.floor(P / 0.1));
        rel[bin].n++; rel[bin].p += P; rel[bin].o += o;
      }
      // event capture in top-quartile pentads
      const thr = [...Ps].sort((a, c) => c - a)[Math.floor(73 * 0.25)];
      for (let p = 0; p < 73; p++) if (occ[b][yi][p]) { evTot++; if (Ps[p] >= thr) evTopQ++; }
    }
    bs += bBS; bsFlat += bFlat; bsSeas += bSeas;
    perBasin[b] = { bssFlat: 1 - bBS / bFlat, bssSeasonal: 1 - bBS / bSeas };
  }
  const out = {
    bssFlat: 1 - bs / bsFlat,
    bssSeasonal: 1 - bs / bsSeas,
    capture: evTot ? evTopQ / evTot : 0,
    perBasin,
    reliability: rel.map((r, i) => ({ bin: `${i * 10}–${i * 10 + 10}%`, n: r.n,
      f: r.n ? r.p / r.n : null, o: r.n ? r.o / r.n : null })).filter(r => r.n > 0)
  };
  if (report) {
    console.log(`  BSS vs flat: ${(out.bssFlat * 100).toFixed(2)}%   vs seasonal-climo: ${(out.bssSeasonal * 100).toFixed(2)}%   capture: ${(out.capture * 100).toFixed(1)}%`);
    for (const b of BASINS)
      console.log(`    ${b}: flat ${(perBasin[b].bssFlat * 100).toFixed(2)}%  seasonal ${(perBasin[b].bssSeasonal * 100).toFixed(2)}%`);
    for (const r of out.reliability)
      console.log(`    ${r.bin.padEnd(8)} n=${String(r.n).padEnd(6)} fcst=${(r.f * 100).toFixed(2)}%  obs=${(r.o * 100).toFixed(2)}%`);
  }
  return out;
}

console.log(`events=${EV.length} years=${Y0}–${Y1}`);
console.log('\n[0] seasonal climatology only (= what v2 effectively was):');
evaluate({ useONI: false, useDMI: false, useOGP: false, report: true });
console.log('\n[1] + ONI only:');
evaluate({ useONI: true, useDMI: false, useOGP: false, report: true });
console.log('\n[2] + DMI only:');
evaluate({ useONI: false, useDMI: true, useOGP: false, report: true });
console.log('\n[3] + OGP anomaly only:');
evaluate({ useONI: false, useDMI: false, useOGP: true, report: true });
console.log('\n[4] ONI + DMI:');
evaluate({ useONI: true, useDMI: true, useOGP: false, report: true });
console.log('\n[5] FULL (ONI + DMI + OGP anomaly):');
evaluate({ useONI: true, useDMI: true, useOGP: true, report: true });

// sigma sweep on the best config
console.log('\nsigma sweep (full model):');
for (const s of [1.5, 2.0, 2.5, 3.0, 3.5]) {
  const r = evaluate({ sigma: s });
  console.log(`  σ=${s}: flat ${(r.bssFlat * 100).toFixed(2)}%  seasonal ${(r.bssSeasonal * 100).toFixed(2)}%  capture ${(r.capture * 100).toFixed(1)}%`);
}
