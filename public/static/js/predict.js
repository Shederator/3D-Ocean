// ============================================================================
// VARUNA — Prediction engine (time-synced, real-data, backtested)
//
// Every prediction is generated AT the playback timestamp from data that
// would have been available at that moment, then verified (backtested)
// against the real IBTrACS v04r01 best tracks:
//
//   · Track model   "VARUNA-CLIPER": persistence of the storm's real observed
//     motion blended (exponentially in lead time) with a climatological
//     steering field. Steering = leave-one-out mean 6-h motions of the OTHER
//     real IBTrACS storms in the dataset, blended with the canonical north
//     Indian Ocean WNW-drift / recurvature prior. The forecast for storm X
//     NEVER uses storm X's own future — that is what makes the backtest honest.
//   · Intensity model "VARUNA-SHIPS-lite": statistical-dynamical Vmax scheme —
//     persistence of the observed trend decaying into an ocean-coupled
//     intensification rate driven by real TCHP / SST / D26 along the PREDICTED
//     track, capped by DeMaria–Kaplan (1994) SST-based maximum potential
//     intensity, with Kaplan–DeMaria style inland decay.
//   · Genesis model "OGP": ocean genesis potential — thermodynamic ocean
//     preconditioning (SST, TCHP, D26), Coriolis window and the observed
//     bimodal NIO season, evaluated on the real WOA23/GODAS fields at the
//     selected pentad. Backtested against the real genesis points.
//   · Environmental hazards at the timestamp: marine heatwave screening,
//     coral bleaching thermal stress (NOAA HotSpot methodology vs MMM),
//     storm surge at predicted landfall (parametric, real shelf bathymetry),
//     storm seas, upwelling/HAB, OMZ shoaling — all sampled from the real
//     atlases at the playback time.
//
// runBacktest() replays every 6-hourly analysis point of every real storm,
// issues the forecast the model WOULD have issued, and scores it against the
// verified best track — reporting mean track errors and intensity MAE beside
// a pure-persistence baseline and the official IMD/RSMC 2023 MME errors.
// ============================================================================
import { tempF, sstF, chlF, oxyF, fieldAnomaly, fieldMean, tNorm, timeOfStep } from './ocean-model.js';
import { Bathy } from './bathy.js';

const clamp = (x, a, b) => x < a ? a : x > b ? b : x;
const { exp, abs, max, min, sqrt } = Math;

// Self-contained ocean diagnostics (same formulations as analysis.js, kept
// local so the prediction engine has ZERO rendering dependencies — it can be
// imported headless for backtests or run inside the Worker).
const R_EARTH = 6371, rad = d => d * Math.PI / 180;
export function haversineKm(lon1, lat1, lon2, lat2) {
  const dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(sqrt(a));
}
/** Tropical Cyclone Heat Potential (kJ/cm²): ρcp ∫(T−26)dz for T>26 °C */
export function tchpAt(lon, lat, tn, floor) {
  let sum = 0;
  const dz = 10, dmax = min(300, floor);
  for (let d = 5; d <= dmax; d += dz) {
    const T = tempF(lon, lat, d, tn);
    if (T <= 26) break;
    sum += (T - 26) * dz;
  }
  return 0.41 * sum;
}
/** Depth of the 26 °C isotherm (m) */
export function d26At(lon, lat, tn, floor) {
  if (tempF(lon, lat, 2, tn) <= 26) return 0;
  let lo = 2, hi = min(400, floor);
  if (tempF(lon, lat, hi, tn) > 26) return hi;
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) / 2;
    if (tempF(lon, lat, mid, tn) > 26) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

// ---------------------------------------------------------------------------
// Storm bookkeeping — day-of-year mapping so real 2023/24 storms act as the
// season analog of the climatological playback year
// ---------------------------------------------------------------------------
let STORMS = [];

function parseT(s) { return new Date(s.replace(' ', 'T') + 'Z').getTime(); }
function doyOf(ms) {
  const d = new Date(ms);
  return (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) -
          Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000 + d.getUTCHours() / 24;
}

export function initPredict(storms) {
  STORMS = storms.map(s => {
    const track = s.track.map(p => ({ ...p, ms: parseT(p.time), doy: doyOf(parseT(p.time)) }));
    return { ...s, track, doy0: track[0].doy, doy1: track[track.length - 1].doy };
  });
  return STORMS;
}
export function stormsIndexed() { return STORMS; }

/** Storms whose real lifetime (by day-of-year) overlaps pentad i */
export function activeStormsAt(pentadIdx) {
  const d0 = pentadIdx * 5, d1 = d0 + 5;
  const out = [];
  for (const s of STORMS) {
    if (s.doy1 < d0 || s.doy0 > d1) continue;
    // analysis point = track point nearest the pentad centre, clamped inside life
    const dc = d0 + 2.5;
    let aIdx = 0, best = 1e9;
    s.track.forEach((p, i) => { const e = abs(p.doy - dc); if (e < best) { best = e; aIdx = i; } });
    out.push({ storm: s, aIdx });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Climatological steering — leave-one-out from the real best tracks + NIO prior
// ---------------------------------------------------------------------------
// Canonical north-Indian-Ocean steering prior (deg per 6 h) by latitude:
// low latitudes drift WNW under the easterlies; storms recurve N→NE as they
// reach the subtropical westerlies (classic beta-advection climatology).
const PRIOR = [
  [6,  -0.30, 0.14], [10, -0.26, 0.20], [14, -0.14, 0.27],
  [18,  0.02, 0.33], [22,  0.22, 0.34], [26,  0.34, 0.30]
];
function priorMotion(lat) {
  const L = clamp(lat, 6, 26);
  for (let i = 0; i < PRIOR.length - 1; i++) {
    const [l0, u0, v0] = PRIOR[i], [l1, u1, v1] = PRIOR[i + 1];
    if (L <= l1) { const f = (L - l0) / (l1 - l0); return [u0 + (u1 - u0) * f, v0 + (v1 - v0) * f]; }
  }
  return [PRIOR.at(-1)[1], PRIOR.at(-1)[2]];
}

/** Mean observed 6-h motion of every OTHER storm near this latitude (LOO-CV) */
function climoMotion(lat, excludeSid) {
  let su = 0, sv = 0, sw = 0;
  for (const s of STORMS) {
    if (s.sid === excludeSid) continue;
    for (let i = 1; i < s.track.length; i++) {
      const a = s.track[i - 1], b = s.track[i];
      const dt = (b.ms - a.ms) / 3600e3;
      if (dt <= 0 || dt > 12) continue;
      const w = exp(-((a.lat - lat) ** 2) / (2 * 4.5 * 4.5));   // ±4.5° lat kernel
      su += w * (b.lon - a.lon) / dt * 6;
      sv += w * (b.lat - a.lat) / dt * 6;
      sw += w;
    }
  }
  const [pu, pv] = priorMotion(lat);
  const WP = 3;                                  // prior worth 3 observed segments
  if (sw < 0.05) return [pu, pv];
  return [(su + pu * WP) / (sw + WP), (sv + pv * WP) / (sw + WP)];
}

// ---------------------------------------------------------------------------
// Intensity physics helpers
// ---------------------------------------------------------------------------
/** DeMaria & Kaplan (1994) empirical maximum potential intensity from SST */
export function mpiKt(sst) {
  if (!(sst > 15)) return 35;
  return clamp(66.5 + 108.5 * exp(0.1813 * (sst - 30)), 35, 185);
}
const isLand = (lon, lat) => Bathy.at(lon, lat) > -5;

// ---------------------------------------------------------------------------
// The forecast — issued from analysis index aIdx using ONLY the past track
// and the real ocean fields. Never reads the storm's own future.
// ---------------------------------------------------------------------------
export function forecastFrom(storm, aIdx, coneRadiiKm = null) {
  const trk = storm.track;
  const A = trk[aIdx];
  // ---- persistence motion from the last ≤12 h of observed fixes ----
  let pu = 0, pv = 0, pw = 0;
  for (let i = max(1, aIdx - 2); i <= aIdx; i++) {
    const a = trk[i - 1], b = trk[i];
    const dt = (b.ms - a.ms) / 3600e3;
    if (dt <= 0 || dt > 12) continue;
    const w = i === aIdx ? 2 : 1;                       // newest fix counts double
    pu += w * (b.lon - a.lon) / dt * 6; pv += w * (b.lat - a.lat) / dt * 6; pw += w;
  }
  if (pw > 0) { pu /= pw; pv /= pw; } else [pu, pv] = priorMotion(A.lat);

  // ---- observed intensity trend (kt per 6 h) over the last ≤12 h ----
  let dvObs = 0;
  {
    const i0 = max(0, aIdx - 2);
    const dt = (trk[aIdx].ms - trk[i0].ms) / 3600e3;
    if (dt >= 3) dvObs = ((trk[aIdx].wind_kt || 0) - (trk[i0].wind_kt || 0)) / dt * 6;
    dvObs = clamp(dvObs, -12, 12);
  }

  // ---- integrate 6-h steps to +72 h ----
  const pts = [{ tau_h: 0, lon: A.lon, lat: A.lat, wind_kt: A.wind_kt || 25,
                 pres_mb: A.pres_mb || null, overLand: isLand(A.lon, A.lat), tchp: null }];
  let lon = A.lon, lat = A.lat, V = A.wind_kt || 25;
  let landHours = 0;
  for (let tau = 6; tau <= 72; tau += 6) {
    const wPer = exp(-tau / 42);                        // persistence e-folds at 42 h
    const [cu, cv] = climoMotion(lat, storm.sid);
    lon += wPer * pu + (1 - wPer) * cu;
    lat += wPer * pv + (1 - wPer) * cv;
    const land = isLand(lon, lat);
    const tn = ((A.doy + tau / 24) % 365) / 365;
    let tchp = 0, sst = 0;
    if (land) {
      landHours += 6;
      V = max(18, V * 0.74);                            // Kaplan–DeMaria style decay
    } else {
      const floor = -Bathy.at(lon, lat);
      sst = sstF(lon, lat, tn);
      tchp = tchpAt(lon, lat, tn, floor);
      const mpi = mpiKt(sst);
      const ocean = clamp(tchp / 80, 0, 1.25) * clamp((sst - 26) / 1.6, 0, 1);
      const dvModel = 9.0 * ocean * clamp(1 - V / mpi, 0, 1) - (ocean < 0.15 ? 2.5 : 0);
      const wTrend = exp(-tau / 24);                    // observed trend e-folds at 24 h
      V = clamp(V + wTrend * dvObs + (1 - wTrend) * dvModel, 15, mpi);
    }
    pts.push({ tau_h: tau, lon: +lon.toFixed(2), lat: +lat.toFixed(2),
               wind_kt: Math.round(V), overLand: land,
               tchp: land ? null : Math.round(tchp), sst: land ? null : +sst.toFixed(1) });
    if (landHours >= 18) break;                         // deep inland — stop
  }

  // ---- verification: the REAL future best track (display/backtest only) ----
  const verify = [];
  for (let tau = 6; tau <= 72; tau += 6) {
    const t = A.ms + tau * 3600e3;
    if (t > trk[trk.length - 1].ms) break;
    let i = 0; while (i < trk.length - 1 && trk[i + 1].ms < t) i++;
    if (i >= trk.length - 1) break;
    const a = trk[i], b = trk[i + 1];
    const f = clamp((t - a.ms) / (b.ms - a.ms || 1), 0, 1);
    verify.push({ tau_h: tau, lon: a.lon + (b.lon - a.lon) * f, lat: a.lat + (b.lat - a.lat) * f,
                  wind_kt: (a.wind_kt || 0) + ((b.wind_kt || 0) - (a.wind_kt || 0)) * f });
  }

  const past = [];
  for (let i = max(0, aIdx - 8); i <= aIdx; i++) {
    const p = trk[i];
    past.push({ tau_h: Math.round((p.ms - A.ms) / 3600e3), lon: p.lon, lat: p.lat, wind_kt: p.wind_kt || 0 });
  }
  return {
    sid: storm.sid, name: storm.name, season: storm.season,
    analysis: { time: new Date(A.ms).toISOString(), doy: A.doy, lon: A.lon, lat: A.lat,
                wind_kt: A.wind_kt || 25, pres_mb: A.pres_mb || null },
    past, track: pts, verify,
    coneRadiiKm: coneRadiiKm
  };
}

// ---------------------------------------------------------------------------
// BACKTEST — replay every analysis point of every real storm and score the
// model against the verified best track. Cached after the first run.
// ---------------------------------------------------------------------------
let _bt = null;
export function runBacktest() {
  if (_bt) return _bt;
  const taus = [12, 24, 36, 48, 60, 72];
  const agg = {};   // tau -> {model:[], persist:[], vmae:[], pmae:[]}
  for (const t of taus) agg[t] = { model: [], persist: [], vmae: [], pmae: [] };
  const perStorm = [];

  for (const s of STORMS) {
    const st = { sid: s.sid, name: s.name, season: s.season, n: 0,
                 e24: [], e48: [], e72: [], v24: [], v48: [], v72: [] };
    for (let a = 2; a < s.track.length - 2; a++) {
      const fc = forecastFrom(s, a);
      if (!fc.verify.length) continue;
      // persistence baseline: constant last-observed motion, constant wind
      const A = s.track[a], P = s.track[max(0, a - 2)];
      const dth = (A.ms - P.ms) / 3600e3 || 6;
      const puH = (A.lon - P.lon) / dth, pvH = (A.lat - P.lat) / dth;
      let used = false;
      for (const v of fc.verify) {
        if (!taus.includes(v.tau_h)) continue;
        const m = fc.track.find(q => q.tau_h === v.tau_h);
        if (!m) continue;
        const eM = haversineKm(m.lon, m.lat, v.lon, v.lat);
        const eP = haversineKm(A.lon + puH * v.tau_h, A.lat + pvH * v.tau_h, v.lon, v.lat);
        agg[v.tau_h].model.push(eM);
        agg[v.tau_h].persist.push(eP);
        agg[v.tau_h].vmae.push(abs(m.wind_kt - v.wind_kt));
        agg[v.tau_h].pmae.push(abs((A.wind_kt || 0) - v.wind_kt));
        if (v.tau_h === 24) { st.e24.push(eM); st.v24.push(abs(m.wind_kt - v.wind_kt)); }
        if (v.tau_h === 48) { st.e48.push(eM); st.v48.push(abs(m.wind_kt - v.wind_kt)); }
        if (v.tau_h === 72) { st.e72.push(eM); st.v72.push(abs(m.wind_kt - v.wind_kt)); }
        used = true;
      }
      if (used) st.n++;
    }
    const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
    perStorm.push({ ...st, e24: mean(st.e24), e48: mean(st.e48), e72: mean(st.e72),
                    v24: mean(st.v24), v48: mean(st.v48), v72: mean(st.v72) });
  }

  const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
  const table = {};
  for (const t of taus) {
    table[t] = {
      n: agg[t].model.length,
      trackKm: mean(agg[t].model), persistKm: mean(agg[t].persist),
      intMAE: mean(agg[t].vmae), persistMAE: mean(agg[t].pmae)
    };
  }
  // official IMD/RSMC New Delhi 2023 MME mean track errors for reference
  const imd = { 12: 30, 24: 59, 36: 80, 48: 101, 60: 134, 72: 168 };

  // genesis backtest: OGP percentile at each real genesis point vs a random
  // ocean/day background distribution
  const bg = [];
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  while (bg.length < 240) {
    const lon = 42 + rnd() * 66, lat = -24 + rnd() * 50, doy = rnd() * 365;
    if (Bathy.at(lon, lat) > -60) continue;
    bg.push(ogpAt(lon, lat, doy));
  }
  bg.sort((a, b) => a - b);
  const genesis = STORMS.map(s => {
    const g = s.track.find(p => (p.wind_kt || 0) >= 25) || s.track[0];
    const v = ogpAt(g.lon, g.lat, g.doy);
    let lo = 0; while (lo < bg.length && bg[lo] < v) lo++;
    return { name: s.name, season: s.season, ogp: +v.toFixed(2),
             pct: Math.round(lo / bg.length * 100), lon: g.lon, lat: g.lat,
             date: new Date(g.ms).toISOString().slice(0, 10) };
  });

  _bt = { taus, table, imd, perStorm, genesis,
          points: agg[24].model.length,
          computedAt: new Date().toISOString() };
  return _bt;
}

/** Cone radii for the live display = the model's OWN backtested mean errors */
export function backtestConeRadii() {
  const bt = runBacktest();
  const out = { 0: 0 };
  for (const t of bt.taus) if (bt.table[t].trackKm != null) out[t] = Math.round(bt.table[t].trackKm);
  return out;
}

// ---------------------------------------------------------------------------
// OGP — Ocean Genesis Potential (0..1) at any point & day-of-year
// ---------------------------------------------------------------------------
export function ogpAt(lon, lat, doy) {
  const bd = Bathy.at(lon, lat);
  if (bd > -60) return 0;
  const tn = (doy % 365) / 365;
  const sst = sstF(lon, lat, tn);
  if (!(sst > 26)) return 0;
  const floor = -bd;
  const tchp = tchpAt(lon, lat, tn, floor);
  const d26 = d26At(lon, lat, tn, floor);
  const fSST = clamp((sst - 26) / 2.4, 0, 1);
  const fTCHP = clamp(tchp / 90, 0, 1);
  const fD26 = clamp(d26 / 70, 0, 1);
  const aL = abs(lat);
  const fCor = clamp((aL - 3) / 5, 0, 1) * clamp((26 - aL) / 9, 0, 1);   // Coriolis window
  // real NIO bimodal season: pre-monsoon (peak ~mid-May) & post-monsoon (~early Nov);
  // monsoon shear minimum in between suppresses genesis (climatological prior)
  const g = (c, s) => exp(-((doy - c) ** 2) / (2 * s * s));
  const fSea = 0.22 + 0.78 * max(g(134, 26), g(308, 30), g(134 - 365, 26), g(308 + 365, 30));
  return fSST * sqrt(fTCHP * max(fD26, 0.04)) * fCor * fSea;
}

export const BASINS = [
  { id: 'bob', name: 'Bay of Bengal', lon0: 80, lon1: 98, lat0: 5, lat1: 21 },
  { id: 'as',  name: 'Arabian Sea',   lon0: 56, lon1: 75, lat0: 5, lat1: 22 }
];

/** Basin genesis outlook at pentad i */
export function basinOutlook(pentadIdx) {
  const doy = pentadIdx * 5 + 2.5;
  return BASINS.map(b => {
    let s = 0, c = 0, hi = 0, hiLoc = null;
    for (let j = 0; j <= 5; j++) for (let i = 0; i <= 5; i++) {
      const lon = b.lon0 + (b.lon1 - b.lon0) * i / 5, lat = b.lat0 + (b.lat1 - b.lat0) * j / 5;
      const v = ogpAt(lon, lat, doy);
      s += v; c++;
      if (v > hi) { hi = v; hiLoc = [lon, lat]; }
    }
    const mean = c ? s / c : 0;
    return { ...b, mean, peak: hi, peakLoc: hiLoc,
             level: hi > 0.55 ? 3 : hi > 0.38 ? 2 : hi > 0.22 ? 1 : 0 };
  });
}

// ---------------------------------------------------------------------------
// Annual cyclone-risk strip (73 pentads) + real genesis ticks — cached
// ---------------------------------------------------------------------------
let _strip = null;
export function annualRiskStrip() {
  if (_strip) return _strip;
  const risk = new Float32Array(73);
  for (let p = 0; p < 73; p++) {
    const doy = p * 5 + 2.5;
    let hi = 0;
    for (const b of BASINS) {
      for (let j = 0; j <= 3; j++) for (let i = 0; i <= 3; i++) {
        const lon = b.lon0 + (b.lon1 - b.lon0) * i / 3, lat = b.lat0 + (b.lat1 - b.lat0) * j / 3;
        const v = ogpAt(lon, lat, doy);
        if (v > hi) hi = v;
      }
    }
    risk[p] = hi;
  }
  const ticks = STORMS.map(s => ({
    name: s.name, season: s.season,
    pentad: clamp(Math.floor(s.doy0 / 5), 0, 72),
    endPentad: clamp(Math.floor(s.doy1 / 5), 0, 72)
  }));
  _strip = { risk, ticks };
  return _strip;
}

// ---------------------------------------------------------------------------
// Storm surge & storm seas at predicted landfall (parametric, real bathymetry)
// ---------------------------------------------------------------------------
export function surgeEstimate(fc) {
  // find first predicted coast crossing
  let cross = null, prev = null;
  for (const p of fc.track) {
    if (prev && !prev.overLand && p.overLand) { cross = { a: prev, b: p }; break; }
    prev = p;
  }
  if (!cross) return null;
  // refine crossing point
  let lo = cross.a, hi = cross.b, lf = { lon: (lo.lon + hi.lon) / 2, lat: (lo.lat + hi.lat) / 2 };
  for (let i = 0; i < 12; i++) {
    lf = { lon: (lo.lon + hi.lon) / 2, lat: (lo.lat + hi.lat) / 2 };
    if (isLand(lf.lon, lf.lat)) hi = lf; else lo = lf;
  }
  const tauLF = cross.a.tau_h + (cross.b.tau_h - cross.a.tau_h) * 0.5;
  const Vkt = max(cross.a.wind_kt, cross.b.wind_kt);
  const Vms = Vkt * 0.5144;
  // shelf character: mean real ocean depth sampled 10–60 km seaward of landfall
  const dx = cross.a.lon - cross.b.lon, dy = cross.a.lat - cross.b.lat;
  const L = Math.hypot(dx, dy) || 1;
  let dSum = 0, dN = 0;
  for (let km = 10; km <= 60; km += 10) {
    const f = km / 111;
    const d = -Bathy.at(lf.lon + dx / L * f, lf.lat + dy / L * f);
    if (d > 0) { dSum += d; dN++; }
  }
  const shelfD = dN ? dSum / dN : 80;
  const shelfFac = clamp(60 / max(shelfD, 15), 0.5, 3.5);
  const surge = min(12, 0.0006 * Vms * Vms * shelfFac);
  const seas = clamp((Vkt - 20) * 0.12, 0.5, 15);
  return {
    landfall: { lon: +lf.lon.toFixed(2), lat: +lf.lat.toFixed(2), tau_h: Math.round(tauLF), wind_kt: Vkt },
    shelfDepthM: Math.round(shelfD), shelfFactor: +shelfFac.toFixed(2),
    surgeM: +surge.toFixed(1), seasM: +seas.toFixed(1)
  };
}

// ---------------------------------------------------------------------------
// Environmental hazard indices at pentad i (risk dashboard) — all real fields
// ---------------------------------------------------------------------------
const REEFS = [
  { name: 'Lakshadweep',    lon: 72.6, lat: 10.8 },
  { name: 'Gulf of Mannar', lon: 79.2, lat: 8.9 },
  { name: 'Andaman reefs',  lon: 92.8, lat: 11.6 }
];
const mmmCache = new Map();
function mmmAt(lon, lat) {
  const k = lon + ',' + lat;
  if (mmmCache.has(k)) return mmmCache.get(k);
  let mmm = -99;
  for (let m = 0; m < 12; m++) {
    const v = sstF(lon, lat, (m + 0.5) / 12);
    if (v > mmm) mmm = v;
  }
  mmmCache.set(k, mmm);
  return mmm;
}

export function envIndices(pentadIdx) {
  const tn = tNorm(pentadIdx);
  const month = timeOfStep(pentadIdx).getUTCMonth();

  // marine heatwave screening — SST departure from the annual mean
  let mhwMax = 0, mhwLoc = null, mhwN = 0, tot = 0;
  for (let la = -20; la <= 24; la += 3.2) for (let lo = 44; lo <= 104; lo += 3.2) {
    const bd = Bathy.at(lo, la);
    if (bd > -30) continue;
    tot++;
    const a = fieldAnomaly('temp', lo, la, 2, tn, bd);
    if (a > 1.0) { mhwN++; if (a > mhwMax) { mhwMax = a; mhwLoc = [lo, la]; } }
  }
  const mhwPct = tot ? Math.round(mhwN / tot * 100) : 0;

  // coral thermal stress — NOAA HotSpot = SST − MMM at real reef sites
  const reefs = REEFS.map(r => {
    const hot = sstF(r.lon, r.lat, tn) - mmmAt(r.lon, r.lat);
    return { ...r, hotspot: +hot.toFixed(2) };
  }).sort((a, b) => b.hotspot - a.hotspot);
  const worstReef = reefs[0];

  // upwelling / HAB potential — coastal SST depression + chlorophyll response
  const somali = sstF(52, 9, tn), open = sstF(65, 8, tn);
  const upw = open - somali;
  const chlKerala = chlF(75.2, 9.5, 5, tn), chlKeralaMean = fieldMean('chl', 75.2, 9.5, 5);
  const habRatio = chlKeralaMean > 0 ? chlKerala / chlKeralaMean : 1;

  // OMZ shoaling — depth where O₂ crosses 20 µmol/kg in the Arabian Sea core
  let omzTop = null;
  for (let d = 60; d <= 400; d += 20) {
    if (oxyF(64, 17, d, tn) < 20) { omzTop = d; break; }
  }
  const o2_150 = oxyF(64, 17, 150, tn);

  // monsoon seas (climatological wind-sea state, west coast)
  const monsoonSeas = month >= 5 && month <= 8;

  return {
    mhw: { max: mhwMax, loc: mhwLoc, pct: mhwPct,
           level: mhwMax > 2 ? 3 : mhwMax > 1.3 ? 2 : mhwMax > 1 ? 1 : 0 },
    bleach: { reefs, worst: worstReef,
              level: worstReef.hotspot > 1 ? 3 : worstReef.hotspot > 0 ? 2 : worstReef.hotspot > -0.6 ? 1 : 0 },
    upwelling: { strength: upw, chlRatio: habRatio,
                 level: upw > 3 ? 2 : upw > 1.5 ? 1 : 0 },
    hab: { chl: chlKerala, ratio: habRatio,
           level: habRatio > 2.2 && upw > 1 ? 3 : habRatio > 1.6 ? 2 : habRatio > 1.2 ? 1 : 0 },
    omz: { topM: omzTop, o2_150: +o2_150.toFixed(1),
           level: omzTop && omzTop <= 100 ? 3 : omzTop && omzTop <= 160 ? 2 : omzTop ? 1 : 0 },
    seas: { monsoon: monsoonSeas, level: monsoonSeas ? 2 : 0 }
  };
}
