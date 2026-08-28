#!/usr/bin/env node
/**
 * Track/intensity model experimentation sandbox.
 * Implements candidate models standalone and scores them with the SAME
 * honest protocol as predict.js runBacktest (12-hourly analyses, LOO per
 * storm for anything fitted from the best tracks).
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
const { sstF, tempF } = om;

const clamp = (x, a, b) => x < a ? a : x > b ? b : x;
const { exp, abs, max, min, sqrt, cos, sin, PI } = Math;
const R = 6371, rad = d => d * PI / 180;
const havKm = (lon1, lat1, lon2, lat2) => {
  const dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
  const a = sin(dLat / 2) ** 2 + cos(rad(lat1)) * cos(rad(lat2)) * sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(sqrt(a));
};
const isLand = (lon, lat) => Bathy.at(lon, lat) > -5;
function tchpAt(lon, lat, tn, floor) {
  let s = 0; const dz = 10, dm = min(300, floor);
  for (let d = 5; d <= dm; d += dz) { const T = tempF(lon, lat, d, tn); if (T <= 26) break; s += (T - 26) * dz; }
  return 0.41 * s;
}
function mpiKt(sst) { if (!(sst > 15)) return 35; return clamp(66.5 + 108.5 * exp(0.1813 * (sst - 30)), 35, 185); }

// ---- data -------------------------------------------------------------------
const tr = JSON.parse(await readFile(path.join(PUB, 'static/data/samples/ibtracs_ni_real_tracks.json'), 'utf8'));
const parseT = s => new Date(s.replace(' ', 'T') + 'Z').getTime();
const doyOf = ms => { const d = new Date(ms); return (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000 + d.getUTCHours() / 24; };
const STORMS = tr.storms.filter(s => s.track.length > 6).map(s => {
  const track = s.track.map(p => ({ ...p, ms: parseT(p.time), doy: doyOf(parseT(p.time)) }));
  return { ...s, track };
});

// ---- segment bank for kernel steering ----------------------------------------
const SEG = [];
for (const s of STORMS) {
  for (let i = 1; i < s.track.length; i++) {
    const a = s.track[i - 1], b = s.track[i];
    const dt = (b.ms - a.ms) / 3600e3;
    if (dt <= 0 || dt > 12) continue;
    SEG.push({ sid: s.sid, lon: a.lon, lat: a.lat, doy: a.doy,
               du: (b.lon - a.lon) / dt * 6, dv: (b.lat - a.lat) / dt * 6 });
  }
}
console.log('segments:', SEG.length);

// canonical NIO prior (as in predict.js)
const PRIOR = [[6, -0.30, 0.14], [10, -0.26, 0.20], [14, -0.14, 0.27], [18, 0.02, 0.33], [22, 0.22, 0.34], [26, 0.34, 0.30]];
function priorMotion(lat) {
  const L = clamp(lat, 6, 26);
  for (let i = 0; i < PRIOR.length - 1; i++) {
    const [l0, u0, v0] = PRIOR[i], [l1, u1, v1] = PRIOR[i + 1];
    if (L <= l1) { const f = (L - l0) / (l1 - l0); return [u0 + (u1 - u0) * f, v0 + (v1 - v0) * f]; }
  }
  return [PRIOR.at(-1)[1], PRIOR.at(-1)[2]];
}

// kernel steering: gaussian in lat, lon, circular doy
function makeSteer(cfg) {
  const { sLat, sLon, sDoy, WP } = cfg;
  const i2Lat = 1 / (2 * sLat * sLat), i2Lon = 1 / (2 * sLon * sLon), i2Doy = 1 / (2 * sDoy * sDoy);
  return (lon, lat, doy, exclude) => {
    let su = 0, sv = 0, sw = 0;
    for (const g of SEG) {
      if (g.sid === exclude) continue;
      let dd = abs(g.doy - doy); if (dd > 182.5) dd = 365 - dd;
      const w = exp(-((g.lat - lat) ** 2) * i2Lat - ((g.lon - lon) ** 2) * i2Lon - dd * dd * i2Doy);
      if (w < 1e-4) continue;
      su += w * g.du; sv += w * g.dv; sw += w;
    }
    const [pu, pv] = priorMotion(lat);
    return [(su + pu * WP) / (sw + WP), (sv + pv * WP) / (sw + WP)];
  };
}

// old lat-only steering for reference
function makeSteerLat() {
  return (lon, lat, doy, exclude) => {
    let su = 0, sv = 0, sw = 0;
    const SIG2 = 2 * 4.5 * 4.5;
    for (const g of SEG) {
      if (g.sid === exclude) continue;
      const w = exp(-((g.lat - lat) ** 2) / SIG2);
      if (w < 1e-4) continue;
      su += w * g.du; sv += w * g.dv; sw += w;
    }
    const [pu, pv] = priorMotion(lat);
    const WP = 3;
    if (sw < 0.05) return [pu, pv];
    return [(su + pu * WP) / (sw + WP), (sv + pv * WP) / (sw + WP)];
  };
}

// ---- integrate --------------------------------------------------------------
function integrate(seed, hours, cfg, steer) {
  const pts = [{ tau_h: 0, lon: seed.lon, lat: seed.lat, V: seed.V }];
  let lon = seed.lon, lat = seed.lat, V = seed.V;
  let landHours = 0;
  for (let tau = 6; tau <= hours; tau += 6) {
    const wPer = exp(-tau / cfg.Tpers);
    const [cu, cv] = steer(lon, lat, (seed.doy + tau / 24) % 365, seed.sid);
    // persistence anomaly decays; climo provides the base
    lon += wPer * seed.pu + (1 - wPer) * cu;
    lat += wPer * seed.pv + (1 - wPer) * cv;
    const land = isLand(lon, lat);
    const tn = ((seed.doy + tau / 24) % 365) / 365;
    if (land) { landHours += 6; V = max(18, V * cfg.landDecay); }
    else {
      const floor = -Bathy.at(lon, lat);
      const sst = sstF(lon, lat, tn);
      const tchp = tchpAt(lon, lat, tn, floor);
      const mpi = mpiKt(sst);
      const ocean = clamp(tchp / 80, 0, 1.25) * clamp((sst - 26) / 1.6, 0, 1);
      const dvModel = cfg.kInt * ocean * clamp(1 - V / mpi, 0, 1) - (ocean < 0.15 ? cfg.kDecay : 0);
      const wTrend = exp(-tau / cfg.Ttrend);
      V = clamp(V + wTrend * seed.dvObs + (1 - wTrend) * dvModel, 15, mpi);
    }
    pts.push({ tau_h: tau, lon, lat, V });
    if (landHours >= 18) break;
    if (lon < 38 || lon > 112 || lat < -28 || lat > 30) break;
  }
  return pts;
}

// ---- backtest ----------------------------------------------------------------
function backtest(cfg, steer) {
  const taus = [12, 24, 36, 48, 60, 72];
  const agg = {}; for (const t of taus) agg[t] = { m: [], p: [], vm: [], vp: [] };
  for (const s of STORMS) {
    const trk = s.track;
    for (let a = 2; a < trk.length - 2; a += 2) {
      const A = trk[a];
      let pu = 0, pv = 0, pw = 0;
      for (let i = max(1, a - 2); i <= a; i++) {
        const q = trk[i - 1], b = trk[i];
        const dt = (b.ms - q.ms) / 3600e3;
        if (dt <= 0 || dt > 12) continue;
        const w = i === a ? 2 : 1;
        pu += w * (b.lon - q.lon) / dt * 6; pv += w * (b.lat - q.lat) / dt * 6; pw += w;
      }
      if (pw > 0) { pu /= pw; pv /= pw; } else [pu, pv] = priorMotion(A.lat);
      let dvObs = 0;
      { const i0 = max(0, a - 2); const dt = (trk[a].ms - trk[i0].ms) / 3600e3;
        if (dt >= 3) dvObs = clamp(((trk[a].wind_kt || 0) - (trk[i0].wind_kt || 0)) / dt * 6, -12, 12); }
      const fc = integrate({ lon: A.lon, lat: A.lat, V: A.wind_kt || 25, doy: A.doy, pu, pv, dvObs, sid: s.sid }, 72, cfg, steer);
      // verify
      const P0 = trk[max(0, a - 2)];
      const dth = (A.ms - P0.ms) / 3600e3 || 6;
      const puH = (A.lon - P0.lon) / dth, pvH = (A.lat - P0.lat) / dth;
      for (const t of taus) {
        const vt = A.ms + t * 3600e3;
        if (vt > trk[trk.length - 1].ms) break;
        let i = 0; while (i < trk.length - 1 && trk[i + 1].ms < vt) i++;
        if (i >= trk.length - 1) break;
        const q = trk[i], b = trk[i + 1];
        const f = clamp((vt - q.ms) / (b.ms - q.ms || 1), 0, 1);
        const vlon = q.lon + (b.lon - q.lon) * f, vlat = q.lat + (b.lat - q.lat) * f;
        const vV = (q.wind_kt || 0) + ((b.wind_kt || 0) - (q.wind_kt || 0)) * f;
        const m = fc.find(x => x.tau_h === t);
        if (!m) continue;
        agg[t].m.push(havKm(m.lon, m.lat, vlon, vlat));
        agg[t].p.push(havKm(A.lon + puH * t, A.lat + pvH * t, vlon, vlat));
        agg[t].vm.push(abs(m.V - vV));
        agg[t].vp.push(abs((A.wind_kt || 0) - vV));
      }
    }
  }
  const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
  const out = {};
  for (const t of taus) out[t] = { n: agg[t].m.length, mKm: mean(agg[t].m), pKm: mean(agg[t].p), vMAE: mean(agg[t].vm), pMAE: mean(agg[t].vp) };
  return out;
}

function show(label, r) {
  const f = t => r[t] ? `${r[t].mKm.toFixed(0)}/${((1 - r[t].mKm / r[t].pKm) * 100).toFixed(0)}%/${r[t].vMAE.toFixed(1)}kt` : '-';
  console.log(`${label.padEnd(46)} 24h ${f(24)}  48h ${f(48)}  72h ${f(72)}`);
}

// baseline reference (current model params)
const BASE = { Tpers: 42, Ttrend: 24, kInt: 9, kDecay: 2.5, landDecay: 0.74 };
show('BASELINE lat-only steer', backtest(BASE, makeSteerLat()));

// candidate kernel steering configs
for (const sLat of [3, 4, 5]) for (const sLon of [6, 8, 12]) for (const sDoy of [20, 30, 45]) {
  const cfg = { ...BASE };
  show(`kernel sLat=${sLat} sLon=${sLon} sDoy=${sDoy}`, backtest(cfg, makeSteer({ sLat, sLon, sDoy, WP: 3 })));
}

// ---- experiment 2: anomaly-decay persistence + tuned Tpers -------------------
function integrate2(seed, hours, cfg, steer) {
  const pts = [{ tau_h: 0, lon: seed.lon, lat: seed.lat, V: seed.V }];
  let lon = seed.lon, lat = seed.lat, V = seed.V;
  let landHours = 0;
  // motion anomaly at analysis: persistence minus climo at seed
  const [cu0, cv0] = steer(seed.lon, seed.lat, seed.doy % 365, seed.sid);
  const au = seed.pu - cu0, av = seed.pv - cv0;
  for (let tau = 6; tau <= hours; tau += 6) {
    const wPer = exp(-tau / cfg.Tpers);
    const [cu, cv] = steer(lon, lat, (seed.doy + tau / 24) % 365, seed.sid);
    lon += cu + wPer * au;
    lat += cv + wPer * av;
    const land = isLand(lon, lat);
    const tn = ((seed.doy + tau / 24) % 365) / 365;
    if (land) { landHours += 6; V = max(18, V * cfg.landDecay); }
    else {
      const floor = -Bathy.at(lon, lat);
      const sst = sstF(lon, lat, tn);
      const tchp = tchpAt(lon, lat, tn, floor);
      const mpi = mpiKt(sst);
      const ocean = clamp(tchp / 80, 0, 1.25) * clamp((sst - 26) / 1.6, 0, 1);
      const dvModel = cfg.kInt * ocean * clamp(1 - V / mpi, 0, 1) - (ocean < 0.15 ? cfg.kDecay : 0);
      const wTrend = exp(-tau / cfg.Ttrend);
      V = clamp(V + wTrend * seed.dvObs + (1 - wTrend) * dvModel, 15, mpi);
    }
    pts.push({ tau_h: tau, lon, lat, V });
    if (landHours >= 18) break;
    if (lon < 38 || lon > 112 || lat < -28 || lat > 30) break;
  }
  return pts;
}

function backtest2(cfg, steer, integ) {
  const taus = [12, 24, 36, 48, 60, 72];
  const agg = {}; for (const t of taus) agg[t] = { m: [], p: [], vm: [], vp: [] };
  for (const s of STORMS) {
    const trk = s.track;
    for (let a = 2; a < trk.length - 2; a += 2) {
      const A = trk[a];
      let pu = 0, pv = 0, pw = 0;
      for (let i = max(1, a - 2); i <= a; i++) {
        const q = trk[i - 1], b = trk[i];
        const dt = (b.ms - q.ms) / 3600e3;
        if (dt <= 0 || dt > 12) continue;
        const w = i === a ? 2 : 1;
        pu += w * (b.lon - q.lon) / dt * 6; pv += w * (b.lat - q.lat) / dt * 6; pw += w;
      }
      if (pw > 0) { pu /= pw; pv /= pw; } else [pu, pv] = priorMotion(A.lat);
      let dvObs = 0;
      { const i0 = max(0, a - 2); const dt = (trk[a].ms - trk[i0].ms) / 3600e3;
        if (dt >= 3) dvObs = clamp(((trk[a].wind_kt || 0) - (trk[i0].wind_kt || 0)) / dt * 6, -12, 12); }
      const fc = integ({ lon: A.lon, lat: A.lat, V: A.wind_kt || 25, doy: A.doy, pu, pv, dvObs, sid: s.sid }, 72, cfg, steer);
      const P0 = trk[max(0, a - 2)];
      const dth = (A.ms - P0.ms) / 3600e3 || 6;
      const puH = (A.lon - P0.lon) / dth, pvH = (A.lat - P0.lat) / dth;
      for (const t of taus) {
        const vt = A.ms + t * 3600e3;
        if (vt > trk[trk.length - 1].ms) break;
        let i = 0; while (i < trk.length - 1 && trk[i + 1].ms < vt) i++;
        if (i >= trk.length - 1) break;
        const q = trk[i], b = trk[i + 1];
        const f = clamp((vt - q.ms) / (b.ms - q.ms || 1), 0, 1);
        const vlon = q.lon + (b.lon - q.lon) * f, vlat = q.lat + (b.lat - q.lat) * f;
        const vV = (q.wind_kt || 0) + ((b.wind_kt || 0) - (q.wind_kt || 0)) * f;
        const m = fc.find(x => x.tau_h === t);
        if (!m) continue;
        agg[t].m.push(havKm(m.lon, m.lat, vlon, vlat));
        agg[t].p.push(havKm(A.lon + puH * t, A.lat + pvH * t, vlon, vlat));
        agg[t].vm.push(abs(m.V - vV));
        agg[t].vp.push(abs((A.wind_kt || 0) - vV));
      }
    }
  }
  const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
  const out = {};
  for (const t of taus) out[t] = { n: agg[t].m.length, mKm: mean(agg[t].m), pKm: mean(agg[t].p), vMAE: mean(agg[t].vm), pMAE: mean(agg[t].vp) };
  return out;
}

console.log('\n--- exp2: anomaly-decay persistence ---');
const K = makeSteer({ sLat: 4, sLon: 6, sDoy: 25, WP: 3 });
for (const Tpers of [18, 24, 30, 42, 60]) {
  show(`anomdecay Tpers=${Tpers}`, backtest2({ ...BASE, Tpers }, K, integrate2));
}

// ---- experiment 3: better persistence estimation + intensity-aware kernel ----
function persistFrom(trk, a, nFix) {
  let pu = 0, pv = 0, pw = 0;
  for (let i = max(1, a - nFix); i <= a; i++) {
    const q = trk[i - 1], b = trk[i];
    const dt = (b.ms - q.ms) / 3600e3;
    if (dt <= 0 || dt > 12) continue;
    const w = exp(-(a - i) / 2);      // recent fixes count more
    pu += w * (b.lon - q.lon) / dt * 6; pv += w * (b.lat - q.lat) / dt * 6; pw += w;
  }
  return pw > 0 ? [pu / pw, pv / pw] : null;
}

function backtest3(cfg, steer, opts = {}) {
  const nFix = opts.nFix ?? 2;
  const taus = [12, 24, 36, 48, 60, 72];
  const agg = {}; for (const t of taus) agg[t] = { m: [], p: [], vm: [], vp: [] };
  for (const s of STORMS) {
    const trk = s.track;
    for (let a = 2; a < trk.length - 2; a += 2) {
      const A = trk[a];
      let pp = persistFrom(trk, a, nFix);
      let pu, pv;
      if (pp) [pu, pv] = pp; else [pu, pv] = priorMotion(A.lat);
      let dvObs = 0;
      { const i0 = max(0, a - 2); const dt = (trk[a].ms - trk[i0].ms) / 3600e3;
        if (dt >= 3) dvObs = clamp(((trk[a].wind_kt || 0) - (trk[i0].wind_kt || 0)) / dt * 6, -12, 12); }
      const fc = integrate2({ lon: A.lon, lat: A.lat, V: A.wind_kt || 25, doy: A.doy, pu, pv, dvObs, sid: s.sid }, 72, cfg, steer);
      const P0 = trk[max(0, a - 2)];
      const dth = (A.ms - P0.ms) / 3600e3 || 6;
      const puH = (A.lon - P0.lon) / dth, pvH = (A.lat - P0.lat) / dth;
      for (const t of taus) {
        const vt = A.ms + t * 3600e3;
        if (vt > trk[trk.length - 1].ms) break;
        let i = 0; while (i < trk.length - 1 && trk[i + 1].ms < vt) i++;
        if (i >= trk.length - 1) break;
        const q = trk[i], b = trk[i + 1];
        const f = clamp((vt - q.ms) / (b.ms - q.ms || 1), 0, 1);
        const vlon = q.lon + (b.lon - q.lon) * f, vlat = q.lat + (b.lat - q.lat) * f;
        const vV = (q.wind_kt || 0) + ((b.wind_kt || 0) - (q.wind_kt || 0)) * f;
        const m = fc.find(x => x.tau_h === t);
        if (!m) continue;
        agg[t].m.push(havKm(m.lon, m.lat, vlon, vlat));
        agg[t].p.push(havKm(A.lon + puH * t, A.lat + pvH * t, vlon, vlat));
        agg[t].vm.push(abs(m.V - vV));
        agg[t].vp.push(abs((A.wind_kt || 0) - vV));
      }
    }
  }
  const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
  const out = {};
  for (const t of taus) out[t] = { n: agg[t].m.length, mKm: mean(agg[t].m), pKm: mean(agg[t].p), vMAE: mean(agg[t].vm), pMAE: mean(agg[t].vp) };
  return out;
}

console.log('\n--- exp3: persistence window (anomdecay Tpers=36, kernel 4/6/25) ---');
const C36 = { ...BASE, Tpers: 36 };
for (const nFix of [2, 3, 4, 6]) show(`nFix=${nFix}`, backtest3(C36, K, { nFix }));

console.log('\n--- exp4: intensity model params (nFix=4) ---');
for (const kInt of [7, 9, 11]) for (const Ttrend of [18, 24, 30]) {
  show(`kInt=${kInt} Ttrend=${Ttrend}`, backtest3({ ...C36, kInt, Ttrend }, K, { nFix: 4 }));
}

console.log('\n--- exp5: further intensity tuning (nFix=2, Tpers=36) ---');
for (const kInt of [4, 5, 6, 7]) for (const kDecay of [1.5, 2.5, 3.5]) {
  show(`kInt=${kInt} kDecay=${kDecay} T18`, backtest3({ ...C36, kInt, kDecay, Ttrend: 18 }, K, { nFix: 2 }));
}
console.log('\n--- exp6: Tpers fine sweep with nFix=2, kInt=6/T18 ---');
for (const Tpers of [30, 33, 36, 39, 42, 48]) {
  show(`Tpers=${Tpers}`, backtest3({ ...BASE, Tpers, kInt: 6, kDecay: 2.5, Ttrend: 18 }, K, { nFix: 2 }));
}

// ---- exp7: intensity-conditioned steering kernel ------------------------------
function makeSteerI(cfg) {
  const { sLat, sLon, sDoy, sV, WP } = cfg;
  const i2Lat = 1 / (2 * sLat * sLat), i2Lon = 1 / (2 * sLon * sLon), i2Doy = 1 / (2 * sDoy * sDoy), i2V = 1 / (2 * sV * sV);
  return (lon, lat, doy, exclude, V = 40) => {
    let su = 0, sv = 0, sw = 0;
    for (const g of SEG) {
      if (g.sid === exclude) continue;
      let dd = abs(g.doy - doy); if (dd > 182.5) dd = 365 - dd;
      const w = exp(-((g.lat - lat) ** 2) * i2Lat - ((g.lon - lon) ** 2) * i2Lon - dd * dd * i2Doy - ((g.V || 0) - V) ** 2 * i2V);
      if (w < 1e-4) continue;
      su += w * g.du; sv += w * g.dv; sw += w;
    }
    const [pu, pv] = priorMotion(lat);
    return [(su + pu * WP) / (sw + WP), (sv + pv * WP) / (sw + WP)];
  };
}
// annotate segments with wind
{
  let k = 0;
  for (const s of STORMS) for (let i = 1; i < s.track.length; i++) {
    const a = s.track[i - 1], b = s.track[i];
    const dt = (b.ms - a.ms) / 3600e3;
    if (dt <= 0 || dt > 12) continue;
    SEG[k].V = a.wind_kt || 0; k++;
  }
}
// integrate2 doesn't pass V to steer; make a variant that does
function integrate3(seed, hours, cfg, steer) {
  const pts = [{ tau_h: 0, lon: seed.lon, lat: seed.lat, V: seed.V }];
  let lon = seed.lon, lat = seed.lat, V = seed.V;
  let landHours = 0;
  const [cu0, cv0] = steer(seed.lon, seed.lat, seed.doy % 365, seed.sid, seed.V);
  const au = seed.pu - cu0, av = seed.pv - cv0;
  for (let tau = 6; tau <= hours; tau += 6) {
    const wPer = exp(-tau / cfg.Tpers);
    const [cu, cv] = steer(lon, lat, (seed.doy + tau / 24) % 365, seed.sid, V);
    lon += cu + wPer * au;
    lat += cv + wPer * av;
    const land = isLand(lon, lat);
    const tn = ((seed.doy + tau / 24) % 365) / 365;
    if (land) { landHours += 6; V = max(18, V * cfg.landDecay); }
    else {
      const floor = -Bathy.at(lon, lat);
      const sst = sstF(lon, lat, tn);
      const tchp = tchpAt(lon, lat, tn, floor);
      const mpi = mpiKt(sst);
      const ocean = clamp(tchp / 80, 0, 1.25) * clamp((sst - 26) / 1.6, 0, 1);
      const dvModel = cfg.kInt * ocean * clamp(1 - V / mpi, 0, 1) - (ocean < 0.15 ? cfg.kDecay : 0);
      const wTrend = exp(-tau / cfg.Ttrend);
      V = clamp(V + wTrend * seed.dvObs + (1 - wTrend) * dvModel, 15, mpi);
    }
    pts.push({ tau_h: tau, lon, lat, V });
    if (landHours >= 18) break;
    if (lon < 38 || lon > 112 || lat < -28 || lat > 30) break;
  }
  return pts;
}

function backtest4(cfg, steer) {
  const taus = [12, 24, 36, 48, 60, 72];
  const agg = {}; for (const t of taus) agg[t] = { m: [], p: [], vm: [], vp: [] };
  for (const s of STORMS) {
    const trk = s.track;
    for (let a = 2; a < trk.length - 2; a += 2) {
      const A = trk[a];
      let pp = persistFrom(trk, a, 2);
      let pu, pv;
      if (pp) [pu, pv] = pp; else [pu, pv] = priorMotion(A.lat);
      let dvObs = 0;
      { const i0 = max(0, a - 2); const dt = (trk[a].ms - trk[i0].ms) / 3600e3;
        if (dt >= 3) dvObs = clamp(((trk[a].wind_kt || 0) - (trk[i0].wind_kt || 0)) / dt * 6, -12, 12); }
      const fc = integrate3({ lon: A.lon, lat: A.lat, V: A.wind_kt || 25, doy: A.doy, pu, pv, dvObs, sid: s.sid }, 72, cfg, steer);
      const P0 = trk[max(0, a - 2)];
      const dth = (A.ms - P0.ms) / 3600e3 || 6;
      const puH = (A.lon - P0.lon) / dth, pvH = (A.lat - P0.lat) / dth;
      for (const t of taus) {
        const vt = A.ms + t * 3600e3;
        if (vt > trk[trk.length - 1].ms) break;
        let i = 0; while (i < trk.length - 1 && trk[i + 1].ms < vt) i++;
        if (i >= trk.length - 1) break;
        const q = trk[i], b = trk[i + 1];
        const f = clamp((vt - q.ms) / (b.ms - q.ms || 1), 0, 1);
        const vlon = q.lon + (b.lon - q.lon) * f, vlat = q.lat + (b.lat - q.lat) * f;
        const vV = (q.wind_kt || 0) + ((b.wind_kt || 0) - (q.wind_kt || 0)) * f;
        const m = fc.find(x => x.tau_h === t);
        if (!m) continue;
        agg[t].m.push(havKm(m.lon, m.lat, vlon, vlat));
        agg[t].p.push(havKm(A.lon + puH * t, A.lat + pvH * t, vlon, vlat));
        agg[t].vm.push(abs(m.V - vV));
        agg[t].vp.push(abs((A.wind_kt || 0) - vV));
      }
    }
  }
  const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
  const out = {};
  for (const t of taus) out[t] = { n: agg[t].m.length, mKm: mean(agg[t].m), pKm: mean(agg[t].p), vMAE: mean(agg[t].vm), pMAE: mean(agg[t].vp) };
  return out;
}

console.log('\n--- exp7: intensity-conditioned steering (Tpers=36 kInt=5 T18) ---');
const CF = { ...BASE, Tpers: 36, kInt: 5, kDecay: 2.5, Ttrend: 18 };
for (const sV of [15, 25, 40, 1e9]) {
  show(`sV=${sV}`, backtest4(CF, makeSteerI({ sLat: 4, sLon: 6, sDoy: 25, sV, WP: 3 })));
}
console.log('\n--- exp8: kernel width re-sweep under final cfg ---');
for (const sLat of [3, 4]) for (const sLon of [5, 6, 8]) for (const sDoy of [20, 25, 30]) {
  show(`k ${sLat}/${sLon}/${sDoy}`, backtest4(CF, makeSteerI({ sLat, sLon, sDoy, sV: 1e9, WP: 3 })));
}
