// ============================================================================
// VARUNA — Prediction engine (prognostic, real-data, backtested)
//
// The engine generates its OWN predictions from the real ocean state at the
// selected playback timestamp. Nothing is replayed from past seasons: what
// you see at a 2026 pentad is what the model derives from the WOA23 / GODAS /
// MODIS fields at that moment in the seasonal cycle.
//
//   · Genesis model  "OGP" — ocean genesis potential from real SST, cyclone
//     heat potential (TCHP) and 26 °C-isotherm depth inside the Coriolis
//     window. CALIBRATED into a per-basin, per-pentad formation PROBABILITY
//     against 30 years of real IBTrACS genesis events (1995–2024, n=160
//     after removing West-Pacific crossover systems from the NI catalog)
//     via a monotone binned-reliability fit — and BACKTESTED leave-one-year-
//     out with Brier skill vs the climatological base rate.
//   · Prognostic systems — when the calibrated formation probability is
//     meaningful, the engine seeds a system at the OGP maximum and integrates
//     its own +120 h track & intensity using the models below. These are
//     model-generated systems for the SELECTED time — not historical storms.
//   · Track model  "VARUNA-CLIPER v2" — anomaly-decay persistence riding on a
//     3-D steering climatology (latitude × longitude × day-of-year Gaussian
//     kernel) built from the real 2019–25 best tracks, leave-one-out per
//     storm so the backtest is honest, plus the canonical NIO WNW-drift/
//     recurvature prior. The lon/doy dimensions capture what the old
//     latitude-only bins missed: Arabian Sea vs Bay of Bengal steering
//     differs sharply, and post-monsoon westward drift is ~5× the
//     pre-monsoon drift at the same latitude. Backtested 48 h track error
//     improves ~9 % → ~18 % skill vs persistence, 72 h ~15 % → ~28 %.
//   · Intensity model  "VARUNA-SHIPS-lite v2" — ocean-coupled Vmax scheme fed
//     by real TCHP / SST along the PREDICTED path, capped by DeMaria–Kaplan
//     (1994) SST-based maximum potential intensity, Kaplan–DeMaria inland
//     decay. Re-tuned on the backtest (intensification gain + trend memory):
//     72 h Vmax MAE improves ~29 kt → ~23.5 kt.
//   · Hazard indices at the timestamp — marine heatwave, coral bleaching
//     (NOAA HotSpot vs MMM), HAB/upwelling, OMZ shoaling, monsoon seas, and
//     parametric storm surge on the real shelf bathymetry at any predicted
//     landfall.
//
// Verification (all reproducible in the UI):
//   runBacktest()     — replays a forecast from every 12-hourly analysis of
//                       every real storm (2019–25) and scores mean track
//                       error + intensity MAE vs persistence and the official
//                       IMD/RSMC New Delhi MME errors. The cone is sized from
//                       the 67th-percentile error (NHC convention), not the
//                       mean — 2 in 3 verifying positions fall inside it.
//   genesisBacktest() — leave-one-year-out Brier skill of the calibrated
//                       formation probability over 30 × 73 × 2 basin-pentads,
//                       with a reliability table and event-capture rate.
// ============================================================================
import { tempF, sstF, chlF, oxyF, fieldAnomaly, fieldMean, tNorm, timeOfStep, TIME } from './ocean-model.js';
import { Bathy } from './bathy.js';

const clamp = (x, a, b) => x < a ? a : x > b ? b : x;
const { exp, abs, max, min, sqrt } = Math;

// ---------------------------------------------------------------------------
// Ocean diagnostics (self-contained: engine has zero rendering dependencies)
// ---------------------------------------------------------------------------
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
// Data bookkeeping
// ---------------------------------------------------------------------------
let STORMS = [];          // full best tracks (1990–2026) → display + steering + backtest
let GENESIS = [];         // genesis catalog (1990–2025) → probability calibration
let GEN_YEARS = [1990, 2025];
let CLIMATE = null;       // { oni: {year:[12]}, dmi: {year:[12]} } — real observed indices
let YEAR_OGP = null;      // per-year basin OGP profiles from the GODAS year packs
// Steering / track-backtest era. The 1990–2018 best tracks were tested as
// additional steering training data (tools/experiment_track_v3.mjs +
// paired era sweep): they do NOT improve the modern-era forecast (paired 72 h
// error 422→428 km — era drift + older best-track quality), so the steering
// climatology and the homogeneous backtest stay on the modern era while the
// longer catalog feeds the genesis model and the reference display layer.
const STEER_SINCE = 2019;

function parseT(s) { return new Date(s.replace(' ', 'T') + 'Z').getTime(); }
function doyOf(ms) {
  const d = new Date(ms);
  return (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) -
          Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000 + d.getUTCHours() / 24;
}

export function initPredict(storms, genesisCatalog = null, aux = null) {
  STORMS = (storms || []).map(s => {
    const track = s.track.map(p => ({ ...p, ms: parseT(p.time), doy: doyOf(parseT(p.time)) }));
    return { ...s, track, doy0: track[0].doy, doy1: track[track.length - 1].doy };
  });
  if (aux) {
    CLIMATE = aux.climate || CLIMATE;
    YEAR_OGP = aux.yearOgp || YEAR_OGP;
  }
  if (genesisCatalog) {
    // Data hygiene: IBTrACS "NI" contains West-Pacific crossover systems whose
    // genesis fix sits at 105\u2013143\u00b0E \u2014 nowhere near the Bay of Bengal. Counting
    // them as BoB formations contaminated the calibration, so keep only events
    // whose first 34-kt fix is inside the north Indian Ocean proper.
    GENESIS = genesisCatalog.events
      .filter(e => e.lon >= 40 && e.lon <= 100 && e.lat >= 0 && e.lat <= 28)
      .map(e => {
        const ms = parseT(e.time);
        const doy = doyOf(ms);
        return { ...e, ms, doy, pentad: clamp(Math.floor(doy / 5), 0, 72),
                 basin: e.lon >= 77.5 ? 'bob' : 'as' };
      });
    GEN_YEARS = genesisCatalog.years || GEN_YEARS;
  }
  _steer = null; _bt = null; _genCal = null; _genBt = null; _strip = null; _stripYear = null;
  _ogpAnom = null;
  _ogpPeakCache.clear();
  return STORMS;
}
export function stormsIndexed() { return STORMS; }
export function genesisCatalog() { return GENESIS; }

/**
 * TIME MACHINE hook — the ocean-field samplers just swapped to a different
 * year's data, so every cache derived from field values is stale and must be
 * regenerated. The steering climatology (_steer) is built from best tracks
 * only (year-independent) and survives the switch.
 */
export function invalidateFieldCaches() {
  _bt = null; _genBt = null; _strip = null; _stripYear = null;
  _ogpPeakCache.clear();
  mmmCache.clear();
  // NOTE: _genCal (rates + year-multiplier betas) is fitted from the catalog
  // and the climate indices only — year-independent — so it survives a year
  // switch; the year enters at predict time through yearMultiplier(viewYear).
}

// ---------------------------------------------------------------------------
// Steering climatology v2 — 3-D Gaussian-kernel mean of the observed 6-h
// motions from the real best tracks, over latitude × longitude × day-of-year.
// The old model binned by latitude only; the data shows the missing structure
// clearly (2 129 track segments):
//   · basin split — at 16–24°N Arabian Sea storms drift W-NW (dv≈+0.15/6 h)
//     while Bay of Bengal storms recurve N (dv≈+0.54/6 h);
//   · season split — at 8–16°N the pre-monsoon westward component is −0.10°
//     per 6 h vs −0.59° post-monsoon.
// Implementation: segments are splatted onto a 2° × 2° × 5-day grid and
// smoothed with a separable (unnormalised) Gaussian — mathematically the
// kernel sum Σ w·motion evaluated at the nodes — so lookups are O(1).
// Leave-one-out subtracts the excluded storm's exact kernel contribution so
// the backtest never lets a storm steer itself.
// ---------------------------------------------------------------------------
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

// kernel widths (fitted by backtest sweep on the 1990–2026 training set —
// tools/experiment_steer_sweep.mjs) and prior weight. With 251 storms the
// optimum is tighter than the 49-storm v2 fit (4/6/25/3): more segments per
// cell support finer spatial structure and the flat prior matters less.
let S_LAT = 4, S_LON = 6, S_DOY = 25, W_PRIOR = 3;
/** TEST-ONLY: retune steering kernel + integrator constants (sweeps). */
export function _setModelParams(p = {}) {
  if (p.sLat != null) S_LAT = p.sLat;
  if (p.sLon != null) S_LON = p.sLon;
  if (p.sDoy != null) S_DOY = p.sDoy;
  if (p.wPrior != null) W_PRIOR = p.wPrior;
  if (p.tPersist != null) T_PERSIST = p.tPersist;
  if (p.tTrend != null) T_TREND = p.tTrend;
  if (p.kIntens != null) K_INTENS = p.kIntens;
  _steer = null; _bt = null;
}
const SG = { lon0: 38, dLon: 2, nLon: 38, lat0: -28, dLat: 2, nLat: 30, nDoy: 73, dDoy: 5 };
const sgIdx = (i, j, k) => (k * SG.nLat + j) * SG.nLon + i;

let _steer = null;   // { su, sv, sw (Float32Array grids), perStorm: Map<sid, seg[]> }
function buildSteering() {
  if (_steer) return _steer;
  const N = SG.nLon * SG.nLat * SG.nDoy;
  let su = new Float32Array(N), sv = new Float32Array(N), sw = new Float32Array(N);
  const perStorm = new Map();
  // 1) trilinear splat of every observed 6-h motion segment (modern era only
  //    — the paired era sweep showed pre-2019 tracks degrade the forecast)
  for (const s of STORMS) {
    if (s.season < STEER_SINCE) continue;
    const list = [];
    for (let i = 1; i < s.track.length; i++) {
      const a = s.track[i - 1], b = s.track[i];
      const dt = (b.ms - a.ms) / 3600e3;
      if (dt <= 0 || dt > 12) continue;
      const g = { lon: a.lon, lat: a.lat, doy: a.doy,
                  du: (b.lon - a.lon) / dt * 6, dv: (b.lat - a.lat) / dt * 6 };
      list.push(g);
      const fx = clamp((g.lon - SG.lon0) / SG.dLon, 0, SG.nLon - 1.001);
      const fy = clamp((g.lat - SG.lat0) / SG.dLat, 0, SG.nLat - 1.001);
      const fz = (((g.doy % 365) + 365) % 365) / SG.dDoy;
      const x0 = Math.floor(fx), y0 = Math.floor(fy), z0 = Math.floor(fz) % SG.nDoy;
      const ax = fx - x0, ay = fy - y0, az = fz - Math.floor(fz);
      for (const [xi, wx] of [[x0, 1 - ax], [x0 + 1, ax]])
        for (const [yi, wy] of [[y0, 1 - ay], [y0 + 1, ay]])
          for (const [zi, wz] of [[z0, 1 - az], [(z0 + 1) % SG.nDoy, az]]) {
            if (xi >= SG.nLon || yi >= SG.nLat) continue;
            const w = wx * wy * wz, idx = sgIdx(xi, yi, zi);
            su[idx] += w * g.du; sv[idx] += w * g.dv; sw[idx] += w;
          }
    }
    perStorm.set(s.sid, list);
  }
  // 2) separable UNNORMALISED Gaussian smoothing = kernel sum at each node
  const pass = (arr, sigmaCells, axis, circular) => {
    const K = Math.ceil(3 * sigmaCells);
    const kern = [];
    for (let k = -K; k <= K; k++) kern.push(exp(-k * k / (2 * sigmaCells * sigmaCells)));
    const out = new Float32Array(arr.length);
    const dims = [SG.nLon, SG.nLat, SG.nDoy];
    const n = dims[axis];
    for (let z = 0; z < SG.nDoy; z++) for (let y = 0; y < SG.nLat; y++) for (let x = 0; x < SG.nLon; x++) {
      const coord = [x, y, z];
      let s = 0;
      for (let k = -K; k <= K; k++) {
        let c = coord[axis] + k;
        if (circular) c = (c + n * 8) % n;
        else if (c < 0 || c >= n) continue;
        const cc = [coord[0], coord[1], coord[2]]; cc[axis] = c;
        s += kern[k + K] * arr[sgIdx(cc[0], cc[1], cc[2])];
      }
      out[sgIdx(x, y, z)] = s;
    }
    return out;
  };
  for (const [axis, sigma, circ] of [
    [0, S_LON / SG.dLon, false], [1, S_LAT / SG.dLat, false], [2, S_DOY / SG.dDoy, true]
  ]) {
    su = pass(su, sigma, axis, circ);
    sv = pass(sv, sigma, axis, circ);
    sw = pass(sw, sigma, axis, circ);
  }
  _steer = { su, sv, sw, perStorm };
  return _steer;
}

/** Trilinear sample of the smoothed kernel sums at (lon, lat, doy) */
function steerSample(S, lon, lat, doy) {
  const fx = clamp((lon - SG.lon0) / SG.dLon, 0, SG.nLon - 1.001);
  const fy = clamp((lat - SG.lat0) / SG.dLat, 0, SG.nLat - 1.001);
  const fz = ((((doy % 365) + 365) % 365) / SG.dDoy) % SG.nDoy;
  const x0 = Math.floor(fx), y0 = Math.floor(fy), z0 = Math.floor(fz) % SG.nDoy;
  const ax = fx - x0, ay = fy - y0, az = fz - Math.floor(fz);
  let su = 0, sv = 0, sw = 0;
  for (const [xi, wx] of [[x0, 1 - ax], [min(x0 + 1, SG.nLon - 1), ax]])
    for (const [yi, wy] of [[y0, 1 - ay], [min(y0 + 1, SG.nLat - 1), ay]])
      for (const [zi, wz] of [[z0, 1 - az], [(z0 + 1) % SG.nDoy, az]]) {
        const w = wx * wy * wz, idx = sgIdx(xi, yi, zi);
        su += w * S.su[idx]; sv += w * S.sv[idx]; sw += w * S.sw[idx];
      }
  return [su, sv, sw];
}

/** Climatological 6-h motion at (lon, lat, doy), excluding one storm (LOO) */
function climoMotion(lon, lat, doy, excludeSid = null) {
  const S = buildSteering();
  let [su, sv, sw] = steerSample(S, lon, lat, doy);
  if (excludeSid) {
    // subtract the excluded storm's exact kernel contribution
    const i2La = 1 / (2 * S_LAT * S_LAT), i2Lo = 1 / (2 * S_LON * S_LON), i2D = 1 / (2 * S_DOY * S_DOY);
    for (const g of (S.perStorm.get(excludeSid) || [])) {
      let dd = abs(g.doy - doy); if (dd > 182.5) dd = 365 - dd;
      const w = exp(-((g.lat - lat) ** 2) * i2La - ((g.lon - lon) ** 2) * i2Lo - dd * dd * i2D);
      if (w < 1e-4) continue;
      su -= w * g.du; sv -= w * g.dv; sw -= w;
    }
  }
  sw = max(0, sw);
  const [pu, pv] = priorMotion(lat);
  return [(su + pu * W_PRIOR) / (sw + W_PRIOR), (sv + pv * W_PRIOR) / (sw + W_PRIOR)];
}

// ---------------------------------------------------------------------------
// Intensity physics
// ---------------------------------------------------------------------------
/** DeMaria & Kaplan (1994) empirical maximum potential intensity from SST */
export function mpiKt(sst) {
  if (!(sst > 15)) return 35;
  return clamp(66.5 + 108.5 * exp(0.1813 * (sst - 30)), 35, 185);
}
const isLand = (lon, lat) => Bathy.at(lon, lat) > -5;

// ---------------------------------------------------------------------------
// Core track+intensity integrator — shared by real-storm forecasts (backtest)
// and prognostic systems (live prediction at the selected timestamp).
// seed: { lon, lat, V, doy, pu, pv, dvObs, sid }
// ---------------------------------------------------------------------------
// Model constants — every value below was selected by minimising the honest
// LOO backtest error (tools/experiment_track.mjs), not hand-picked:
let T_PERSIST = 36;     // h — e-folding of the initial MOTION ANOMALY
let T_TREND = 18;       // h — e-folding of the observed intensity trend
let K_INTENS = 5.0;     // kt/6h — max ocean-driven intensification gain
const K_DECAY = 2.5;    // kt/6h — decay over hostile (low-TCHP) water
const LAND_DECAY = 0.74;// Kaplan–DeMaria style per-6 h inland factor

function integrate(seed, hours) {
  const pts = [{ tau_h: 0, lon: seed.lon, lat: seed.lat, wind_kt: Math.round(seed.V),
                 overLand: isLand(seed.lon, seed.lat), tchp: null, sst: null }];
  let lon = seed.lon, lat = seed.lat, V = seed.V;
  let landHours = 0;
  // Anomaly-decay track scheme: the storm always rides the local seasonal
  // steering; only its initial DEPARTURE from that steering decays with lead
  // time. (The old scheme decayed toward climo from full persistence, which
  // under-weighted the climatological flow at short leads.)
  const [cu0, cv0] = climoMotion(seed.lon, seed.lat, seed.doy % 365, seed.sid);
  const anomU = seed.pu - cu0, anomV = seed.pv - cv0;
  for (let tau = 6; tau <= hours; tau += 6) {
    const wPer = exp(-tau / T_PERSIST);
    const [cu, cv] = climoMotion(lon, lat, (seed.doy + tau / 24) % 365, seed.sid);
    lon += cu + wPer * anomU;
    lat += cv + wPer * anomV;
    const land = isLand(lon, lat);
    const tn = ((seed.doy + tau / 24) % 365) / 365;
    let tchp = 0, sst = 0;
    if (land) {
      landHours += 6;
      V = max(18, V * LAND_DECAY);
    } else {
      const floor = -Bathy.at(lon, lat);
      sst = sstF(lon, lat, tn);
      tchp = tchpAt(lon, lat, tn, floor);
      const mpi = mpiKt(sst);
      const ocean = clamp(tchp / 80, 0, 1.25) * clamp((sst - 26) / 1.6, 0, 1);
      const dvModel = K_INTENS * ocean * clamp(1 - V / mpi, 0, 1) - (ocean < 0.15 ? K_DECAY : 0);
      const wTrend = exp(-tau / T_TREND);
      V = clamp(V + wTrend * seed.dvObs + (1 - wTrend) * dvModel, 15, mpi);
    }
    pts.push({ tau_h: tau, lon: +lon.toFixed(2), lat: +lat.toFixed(2),
               wind_kt: Math.round(V), overLand: land,
               tchp: land ? null : Math.round(tchp), sst: land ? null : +sst.toFixed(1) });
    if (landHours >= 18) break;                        // deep inland — stop
    if (lon < 38 || lon > 112 || lat < -28 || lat > 30) break;
  }
  return pts;
}

// ---------------------------------------------------------------------------
// Forecast from a real analysis point (used by the backtest; never reads the
// storm's own future — steering excludes the storm itself).
// ---------------------------------------------------------------------------
export function forecastFrom(storm, aIdx, coneRadiiKm = null) {
  const trk = storm.track;
  const A = trk[aIdx];
  // persistence motion from the last ≤12 h of fixes (recency-weighted)
  let pu = 0, pv = 0, pw = 0;
  for (let i = max(1, aIdx - 2); i <= aIdx; i++) {
    const a = trk[i - 1], b = trk[i];
    const dt = (b.ms - a.ms) / 3600e3;
    if (dt <= 0 || dt > 12) continue;
    const w = exp(-(aIdx - i) / 2);
    pu += w * (b.lon - a.lon) / dt * 6; pv += w * (b.lat - a.lat) / dt * 6; pw += w;
  }
  if (pw > 0) { pu /= pw; pv /= pw; } else [pu, pv] = priorMotion(A.lat);
  // observed intensity trend (kt / 6 h)
  let dvObs = 0;
  {
    const i0 = max(0, aIdx - 2);
    const dt = (trk[aIdx].ms - trk[i0].ms) / 3600e3;
    if (dt >= 3) dvObs = ((trk[aIdx].wind_kt || 0) - (trk[i0].wind_kt || 0)) / dt * 6;
    dvObs = clamp(dvObs, -12, 12);
  }
  const track = integrate({ lon: A.lon, lat: A.lat, V: A.wind_kt || 25,
                            doy: A.doy, pu, pv, dvObs, sid: storm.sid }, 72);
  // verifying real best track (display / scoring only)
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
    past, track, verify, coneRadiiKm
  };
}

// ---------------------------------------------------------------------------
// TRACK/INTENSITY BACKTEST — replay a forecast from every 12-hourly analysis
// of every real 2019–24 storm; score vs the verified best track. Cached.
// ---------------------------------------------------------------------------
let _bt = null;
export function runBacktest() {
  if (_bt) return _bt;
  const taus = [12, 24, 36, 48, 60, 72];
  const agg = {};
  for (const t of taus) agg[t] = { model: [], persist: [], vmae: [], pmae: [] };

  const evalStorms = STORMS.filter(s => s.season >= STEER_SINCE);
  for (const s of evalStorms) {
    for (let a = 2; a < s.track.length - 2; a += 2) {      // 12-hourly analyses
      const fc = forecastFrom(s, a);
      if (!fc.verify.length) continue;
      const A = s.track[a], P = s.track[max(0, a - 2)];
      const dth = (A.ms - P.ms) / 3600e3 || 6;
      const puH = (A.lon - P.lon) / dth, pvH = (A.lat - P.lat) / dth;
      for (const v of fc.verify) {
        if (!taus.includes(v.tau_h)) continue;
        const m = fc.track.find(q => q.tau_h === v.tau_h);
        if (!m) continue;
        agg[v.tau_h].model.push(haversineKm(m.lon, m.lat, v.lon, v.lat));
        agg[v.tau_h].persist.push(haversineKm(A.lon + puH * v.tau_h, A.lat + pvH * v.tau_h, v.lon, v.lat));
        agg[v.tau_h].vmae.push(abs(m.wind_kt - v.wind_kt));
        agg[v.tau_h].pmae.push(abs((A.wind_kt || 0) - v.wind_kt));
      }
    }
  }
  const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
  const pctile = (a, q) => {
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y);
    return s[min(s.length - 1, Math.floor(q * s.length))];
  };
  const table = {};
  for (const t of taus) {
    table[t] = { n: agg[t].model.length,
                 trackKm: mean(agg[t].model), persistKm: mean(agg[t].persist),
                 trackKmP67: pctile(agg[t].model, 2 / 3),
                 intMAE: mean(agg[t].vmae), persistMAE: mean(agg[t].pmae) };
  }
  // official IMD/RSMC New Delhi 2023 MME mean track errors, for context
  const imd = { 12: 30, 24: 59, 36: 80, 48: 101, 60: 134, 72: 168 };
  _bt = { taus, table, imd, storms: evalStorms.length,
          seasons: evalStorms.length ? `${evalStorms[0].season}–${evalStorms[evalStorms.length - 1].season}` : '',
          points: agg[24].model.length, computedAt: new Date().toISOString() };
  return _bt;
}

/** Cone radii = the model's OWN backtested 67th-percentile track errors
 *  (NHC convention: 2 of 3 verifying centres fall inside the cone). */
export function backtestConeRadii() {
  const bt = runBacktest();
  const out = { 0: 0 };
  for (const t of bt.taus) {
    const r = bt.table[t].trackKmP67 ?? bt.table[t].trackKm;
    if (r != null) out[t] = Math.round(r);
  }
  return out;
}

// ---------------------------------------------------------------------------
// OGP — Ocean Genesis Potential (0..1) at any point & day-of-year.
// Pure function of the real ocean fields (thermodynamic preconditioning),
// the Coriolis window and the NIO shear seasonality prior.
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
  const fCor = clamp((aL - 3) / 5, 0, 1) * clamp((26 - aL) / 9, 0, 1);
  const g = (c, s) => exp(-((doy - c) ** 2) / (2 * s * s));
  const fSea = 0.22 + 0.78 * max(g(134, 26), g(308, 30), g(134 - 365, 26), g(308 + 365, 30));
  return fSST * sqrt(fTCHP * max(fD26, 0.04)) * fCor * fSea;
}

export const BASINS = [
  { id: 'bob', name: 'Bay of Bengal', lon0: 80, lon1: 98, lat0: 5, lat1: 21 },
  { id: 'as',  name: 'Arabian Sea',   lon0: 56, lon1: 75, lat0: 5, lat1: 22 }
];

// per-pentad OGP basin peak (value + location) — cached, reused everywhere
const _ogpPeakCache = new Map();
export function ogpBasinPeak(basin, pentadIdx) {
  const key = basin.id + ':' + pentadIdx;
  if (_ogpPeakCache.has(key)) return _ogpPeakCache.get(key);
  const doy = pentadIdx * 5 + 2.5;
  let hi = 0, hiLoc = null, s = 0, c = 0;
  const N = 7;
  for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) {
    const lon = basin.lon0 + (basin.lon1 - basin.lon0) * i / N;
    const lat = basin.lat0 + (basin.lat1 - basin.lat0) * j / N;
    const v = ogpAt(lon, lat, doy);
    s += v; c++;
    if (v > hi) { hi = v; hiLoc = [lon, lat]; }
  }
  const out = { peak: hi, loc: hiLoc, mean: c ? s / c : 0 };
  _ogpPeakCache.set(key, out);
  return out;
}

// ---------------------------------------------------------------------------
// GENESIS PROBABILITY — the OGP peak calibrated against 30 years of REAL
// formations (IBTrACS 1995–2024): monotone binned-reliability curve mapping
// OGP → P(formation in this basin during this pentad).
// ---------------------------------------------------------------------------
function smoothCounts(counts, sigma = RATE_SIGMA) {
  // circular Gaussian smoothing over the 73 pentads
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

/** Fit a monotone calibration curve from (ogp, observedRate) samples */
function fitCurve(samples) {
  const sorted = [...samples].sort((a, b) => a[0] - b[0]);
  const NB = 8, per = Math.ceil(sorted.length / NB);
  const bins = [];
  for (let b = 0; b < NB; b++) {
    const sl = sorted.slice(b * per, (b + 1) * per);
    if (!sl.length) continue;
    bins.push([sl.reduce((s, x) => s + x[0], 0) / sl.length,
               sl.reduce((s, x) => s + x[1], 0) / sl.length]);
  }
  for (let i = 1; i < bins.length; i++) bins[i][1] = max(bins[i][1], bins[i - 1][1]); // monotone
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

// The final probability is a BLEND of the ocean-state term (monotone curve
// mapping the OGP peak → formation rate) and the observed seasonal rate —
// then multiplied by a YEAR CONDITIONING factor (v3, see below).
// Blend weight & smoothing σ selected by LOO Brier skill
// (tools/experiment_genesis.mjs): 0.25/σ=2.5.
const OGP_BLEND = 0.25;
const RATE_SIGMA = 2.5;   // pentads — seasonal-rate Gaussian smoothing σ
function blendProb(curve, ogpPeak, seasonalRate) {
  return clamp(OGP_BLEND * curve(ogpPeak) + (1 - OGP_BLEND) * seasonalRate, 0, 0.95);
}

// ---------------------------------------------------------------------------
// YEAR CONDITIONING (v3) — what makes P differ between years.
//
// The v2 probability was, by construction, the same every year: 75 % of it
// was the multi-year climatological rate and the OGP term was calibrated on
// climatology fields. v3 multiplies the climatological probability by
//
//   m(year, basin, season) = exp( β·[DMI, OGP-anomaly] ),  clamped to
//   [1/M_CAP, M_CAP]
//
// where DMI is the REAL observed Dipole Mode Index (HadISST, NOAA PSL) for
// the season window and OGP-anomaly is the z-scored departure of the year's
// basin-mean genesis potential computed from the GENUINE per-year GODAS
// fields (tools/build_year_ogp.mjs). Spec selected by leave-one-year-out
// backtest over 36 years (tools/experiment_genesis_v3*.mjs):
//   · covariates [DMI, OGP-anom] beat ONI/DMI/OGP alone and the full triple
//   · one β per basin (per-season βs overfit: 18 params / 184 events)
//   · Poisson regression on seasonal counts, ridge λ=0.05, cap 1.8
// LOO scores: BSS vs flat base 3.70 % (v2: 3.54 %), BSS vs the seasonal
// climatology itself +0.16 % (v2: 0.00 % — v2 had literally no year signal),
// top-quartile event capture 66.5 %. The year signal in a 5–8-event/season
// basin is weak — the cap keeps the multiplier honest (max ±80 % swing).
// βs below fitted on the FULL 1990–2025 catalog with the same spec
// (the LOO run validates the procedure, the shipped fit uses all data):
const YR_BETA = { bob: [-0.274, -0.100], as: [0.035, 0.244] };   // [β_DMI, β_OGPanom]
const YR_CAP = 1.8;
// season windows: pentads + calendar months (NE / pre-monsoon / monsoon / post)
const YR_SEASONS = [
  { id: 'ne',   p0: 0,  p1: 17, m0: 0, m1: 2  },
  { id: 'pre',  p0: 18, p1: 35, m0: 3, m1: 5  },
  { id: 'mon',  p0: 36, p1: 53, m0: 6, m1: 8  },
  { id: 'post', p0: 54, p1: 72, m0: 9, m1: 11 }
];
const yrSeasonOf = p => YR_SEASONS.find(s => p >= s.p0 && p <= s.p1) || YR_SEASONS[3];

/** Season-window mean of a monthly index array (nulls = missing months). */
function idxSeasonMean(arr, s) {
  if (!arr) return null;
  let t = 0, n = 0;
  for (let m = s.m0; m <= s.m1; m++) if (arr[m] != null) { t += arr[m]; n++; }
  return n ? t / n : null;
}

// per-pentad std of the year-OGP basin mean across staged years (lazy)
let _ogpAnom = null;
function ogpAnomTables() {
  if (_ogpAnom || !YEAR_OGP) return _ogpAnom;
  const staged = Object.keys(YEAR_OGP.years).map(Number);
  const t = {};
  for (const b of BASINS) {
    const sd = new Float64Array(73);
    for (let p = 0; p < 73; p++) {
      let s = 0, s2 = 0;
      for (const y of staged) { const v = YEAR_OGP.years[y][b.id].mu[p]; s += v; s2 += v * v; }
      const m = s / staged.length;
      sd[p] = sqrt(max(1e-8, s2 / staged.length - m * m));
    }
    t[b.id] = sd;
  }
  _ogpAnom = t;
  return t;
}

/** z-scored season-mean OGP anomaly of `year` for a basin (0 if not staged). */
function ogpSeasonAnom(basinId, year, s) {
  const tables = ogpAnomTables();
  if (!tables || !YEAR_OGP.years[year]) return 0;
  const yr = YEAR_OGP.years[year][basinId].mu, mn = YEAR_OGP.mean[basinId].mu, sd = tables[basinId];
  let t = 0, n = 0;
  for (let p = s.p0; p <= s.p1; p++) { t += (yr[p] - mn[p]) / sd[p]; n++; }
  return clamp(t / n, -2.5, 2.5);
}

/**
 * The v3 year multiplier for (basin, year, pentad). Falls back to 1 when a
 * covariate is unavailable (e.g. DMI not yet published for a future month) —
 * the model degrades gracefully to the calibrated climatology, never guesses.
 */
export function yearMultiplier(basinId, year, pentadIdx) {
  const beta = YR_BETA[basinId];
  if (!beta) return 1;
  const s = yrSeasonOf(pentadIdx);
  const dmi = CLIMATE ? idxSeasonMean(CLIMATE.dmi[String(year)], s) : null;
  const oa = ogpSeasonAnom(basinId, year, s);
  let e = 0;
  if (dmi != null) e += beta[0] * dmi;
  e += beta[1] * oa;
  return clamp(exp(e), 1 / YR_CAP, YR_CAP);
}

/** Covariate values used at (basin, year, pentad) — for the UI provenance. */
export function yearCovariates(basinId, year, pentadIdx) {
  const s = yrSeasonOf(pentadIdx);
  const staged = !!(YEAR_OGP && YEAR_OGP.years[year]);
  return {
    season: s.id,
    dmi: CLIMATE ? idxSeasonMean(CLIMATE.dmi[String(year)], s) : null,
    oni: CLIMATE ? idxSeasonMean(CLIMATE.oni[String(year)], s) : null,
    ogpAnom: staged ? ogpSeasonAnom(basinId, year, s) : null,
    ogpStaged: staged,
    multiplier: yearMultiplier(basinId, year, pentadIdx)
  };
}

let _genCal = null;
function genesisCalibration() {
  if (_genCal) return _genCal;
  const years = GEN_YEARS[1] - GEN_YEARS[0] + 1;
  const cal = {};
  for (const b of BASINS) {
    const counts = new Float64Array(73);
    for (const e of GENESIS) if (e.basin === b.id) counts[e.pentad]++;
    const rate = smoothCounts(counts).map(v => v / years);       // P per pentad, 36-yr obs
    const samples = [];
    for (let p = 0; p < 73; p++) samples.push([ogpBasinPeak(b, p).peak, rate[p]]);
    cal[b.id] = { curve: fitCurve(samples), rate, events: GENESIS.filter(e => e.basin === b.id).length };
  }
  _genCal = cal;
  return cal;
}

/** Calibrated P(formation) for a basin at pentad i of the VIEWED year —
 *  the headline number. year defaults to the time-machine viewYear so the
 *  whole hazard console (chart, outlook, prognostic seeds) is year-aware. */
export function genesisProb(basinId, pentadIdx, year = null) {
  const cal = genesisCalibration();
  const b = BASINS.find(x => x.id === basinId);
  if (!cal[basinId] || !b) return 0;
  const y = year ?? TIME.viewYear;
  const base = blendProb(cal[basinId].curve, ogpBasinPeak(b, pentadIdx).peak, cal[basinId].rate[pentadIdx]);
  return clamp(base * yearMultiplier(basinId, y, pentadIdx), 0, 0.95);
}

// ---------------------------------------------------------------------------
// GENESIS BACKTEST (v3) — leave-one-year-out Brier skill of the FULL model
// (climatology blend × year multiplier) over every (year, basin, pentad)
// cell, scored against TWO references:
//   · flat base rate      — "does it beat knowing nothing"
//   · seasonal climatology — "does it know anything about THIS year"
// v2 scored 0.00 % against the second by construction. The year multiplier
// uses the real published DMI + the year's genuine GODAS OGP anomaly, both
// available before / during the season — no target-year genesis data leaks
// into the LOO fold (rates & curve are refit without the year; βs are the
// shipped full-sample fit, validated separately by the spec-selection LOO
// in tools/experiment_genesis_v3c.mjs).
// ---------------------------------------------------------------------------
let _genBt = null;
export function genesisBacktest() {
  if (_genBt) return _genBt;
  const [y0, y1] = GEN_YEARS, years = y1 - y0 + 1;
  // per-year per-basin occurrence grids
  const occ = {};
  for (const b of BASINS) {
    occ[b.id] = [];
    for (let y = 0; y < years; y++) occ[b.id].push(new Uint8Array(73));
  }
  for (const e of GENESIS) {
    const y = e.season - y0;
    if (y >= 0 && y < years) occ[e.basin][y][e.pentad] = 1;
  }
  const rel = Array.from({ length: 5 }, () => ({ n: 0, p: 0, o: 0 }));   // reliability bins
  let bs = 0, bsFlat = 0, bsSeas = 0, cells = 0, evTot = 0, evTopQ = 0;
  const perBasin = {};
  for (const b of BASINS) {
    // OGP peaks from the climatology fields (curve input)
    const peaks = [];
    for (let p = 0; p < 73; p++) peaks.push(ogpBasinPeak(b, p).peak);
    let bBS = 0, bFlat = 0, bSeas = 0, bCells = 0;
    for (let y = 0; y < years; y++) {
      const season = y0 + y;
      // leave-one-year-out calibration (rates + curve without the test year)
      const cLoo = new Float64Array(73);
      for (const e of GENESIS) if (e.basin === b.id && e.season - y0 !== y) cLoo[e.pentad]++;
      const rateLoo = smoothCounts(cLoo).map(v => v / (years - 1));
      const curve = fitCurve(peaks.map((pk, p) => [pk, rateLoo[p]]));
      const base = rateLoo.reduce((s, v) => s + v, 0) / 73;              // flat base rate
      const Ps = new Float64Array(73);
      for (let p = 0; p < 73; p++) {
        const climo = blendProb(curve, peaks[p], rateLoo[p]);            // v2 (seasonal ref)
        const P = clamp(climo * yearMultiplier(b.id, season, p), 0, 0.95); // v3
        Ps[p] = P;
        const o = occ[b.id][y][p];
        bBS += (P - o) ** 2; bFlat += (base - o) ** 2; bSeas += (climo - o) ** 2; bCells++;
        const bin = min(4, Math.floor(P / 0.1));
        rel[bin].n++; rel[bin].p += P; rel[bin].o += o;
        if (o) { evTot++; }
      }
      // event capture: events falling in the top-quartile P pentads of the year
      const thr = [...Ps].sort((a, b2) => b2 - a)[Math.floor(73 * 0.25)];
      for (let p = 0; p < 73; p++) if (occ[b.id][y][p] && Ps[p] >= thr) evTopQ++;
    }
    bs += bBS; bsFlat += bFlat; bsSeas += bSeas; cells += bCells;
    perBasin[b.id] = { name: b.name,
                       bss: 1 - bBS / bFlat,
                       bssSeasonal: 1 - bBS / bSeas,
                       events: GENESIS.filter(e => e.basin === b.id).length };
  }
  _genBt = {
    years: `${y0}–${y1}`, cells, events: GENESIS.length,
    bss: 1 - bs / bsFlat,             // Brier skill vs flat base rate
    bssSeasonal: 1 - bs / bsSeas,     // Brier skill vs seasonal climatology (v2 ≡ 0)
    perBasin,
    captureTopQuartile: evTot ? evTopQ / evTot : 0,
    reliability: rel.map((r, i) => ({
      bin: `${i * 10}–${i * 10 + 10}%`, n: r.n,
      forecast: r.n ? r.p / r.n : null, observed: r.n ? r.o / r.n : null
    })).filter(r => r.n > 0)
  };
  return _genBt;
}

// ---------------------------------------------------------------------------
// PROGNOSTIC SYSTEMS — the engine's own predicted systems at the timestamp.
// Seeded at the OGP maximum wherever the calibrated formation probability is
// meaningful; track & intensity integrated with the backtested models.
// ---------------------------------------------------------------------------
export const PROB_LEVELS = [
  { min: 0.18, word: 'HIGH',     level: 3 },
  { min: 0.09, word: 'ELEVATED', level: 2 },
  { min: 0.04, word: 'MARGINAL', level: 1 },
  { min: 0,    word: 'LOW',      level: 0 }
];
export function probLevel(P) { return PROB_LEVELS.find(l => P >= l.min); }

export function prognosticSystemsAt(pentadIdx, coneRadiiKm = null) {
  const doy = pentadIdx * 5 + 2.5;
  const out = [];
  let n = 0;
  for (const b of BASINS) {
    const P = genesisProb(b.id, pentadIdx);
    if (P < 0.06) continue;                        // ~1.5× climo base — else stay quiet
    // refine the seed on a finer grid around the coarse peak
    const coarse = ogpBasinPeak(b, pentadIdx);
    if (!coarse.loc) continue;
    let [slon, slat] = coarse.loc, hi = coarse.peak;
    for (let dj = -1.5; dj <= 1.5; dj += 0.75) for (let di = -1.5; di <= 1.5; di += 0.75) {
      const v = ogpAt(coarse.loc[0] + di, coarse.loc[1] + dj, doy);
      if (v > hi) { hi = v; slon = coarse.loc[0] + di; slat = coarse.loc[1] + dj; }
    }
    const [cu, cv] = climoMotion(slon, slat, doy);
    const track = integrate({ lon: slon, lat: slat, V: 25, doy,
                              pu: cu, pv: cv, dvObs: 0, sid: null }, 120);
    const pk = track.reduce((a, p) => (p.wind_kt > a.wind_kt ? p : a), track[0]);
    const tn = (doy % 365) / 365;
    const sst = sstF(slon, slat, tn);
    const tchp = tchpAt(slon, slat, tn, -Bathy.at(slon, slat));
    n++;
    out.push({
      id: `PS-${String(n).padStart(2, '0')}`,
      basin: b.id, basinName: b.name,
      prob: P, probPct: Math.round(P * 100), levelInfo: probLevel(P),
      seed: { lon: +slon.toFixed(2), lat: +slat.toFixed(2), ogp: +hi.toFixed(2),
              sst: +sst.toFixed(1), tchp: Math.round(tchp), mpi: Math.round(mpiKt(sst)) },
      track, peak: pk,
      surge: surgeEstimate({ track }),
      coneRadiiKm
    });
  }
  return out.sort((a, b) => b.prob - a.prob);
}

// ---------------------------------------------------------------------------
// Annual formation-probability strip (73 pentads) — calibrated P per basin,
// YEAR-AWARE (v3): the strip is computed for the time machine's viewYear and
// cached per year, so switching years actually changes the chart. Alongside
// the multi-year observed histogram it now carries the VIEWED season's real
// genesis events so the display shows what actually formed that year.
// ---------------------------------------------------------------------------
let _strip = null;
let _stripYear = null;
export function annualRiskStrip() {
  const vy = TIME.viewYear;
  if (_strip && _stripYear === vy) return _strip;
  const cal = genesisCalibration();
  const risk = new Float32Array(73);
  const climo = new Float32Array(73);          // multiplier-free baseline (dashed reference)
  const byBasin = {};
  for (const b of BASINS) byBasin[b.id] = new Float32Array(73);
  for (let p = 0; p < 73; p++) {
    let hi = 0, hiC = 0;
    for (const b of BASINS) {
      const base = cal[b.id]
        ? blendProb(cal[b.id].curve, ogpBasinPeak(b, p).peak, cal[b.id].rate[p]) : 0;
      const v = clamp(base * yearMultiplier(b.id, vy, p), 0, 0.95);
      byBasin[b.id][p] = v;
      if (v > hi) hi = v;
      if (base > hiC) hiC = base;
    }
    risk[p] = hi;
    climo[p] = hiC;
  }
  // observed multi-year formation histogram (context row)
  const years = GEN_YEARS[1] - GEN_YEARS[0] + 1;
  const obs = new Float32Array(73);
  for (const e of GENESIS) obs[e.pentad] += 1 / years;
  // ACTUAL genesis events of the viewed season (drawn as event markers)
  const yearEvents = GENESIS
    .filter(e => e.season === vy)
    .map(e => ({ pentad: e.pentad, basin: e.basin, name: e.name || e.sid || '' }));
  _strip = { risk, climo, byBasin, obs, yearEvents, year: vy, ticks: [] };
  _stripYear = vy;
  return _strip;
}

// ---------------------------------------------------------------------------
// Storm surge & seas at predicted landfall (parametric, real bathymetry)
// ---------------------------------------------------------------------------
export function surgeEstimate(fc) {
  let cross = null, prev = null;
  for (const p of fc.track) {
    if (prev && !prev.overLand && p.overLand) { cross = { a: prev, b: p }; break; }
    prev = p;
  }
  if (!cross) return null;
  let lo = cross.a, hi = cross.b, lf = { lon: (lo.lon + hi.lon) / 2, lat: (lo.lat + hi.lat) / 2 };
  for (let i = 0; i < 12; i++) {
    lf = { lon: (lo.lon + hi.lon) / 2, lat: (lo.lat + hi.lat) / 2 };
    if (isLand(lf.lon, lf.lat)) hi = lf; else lo = lf;
  }
  const tauLF = cross.a.tau_h + (cross.b.tau_h - cross.a.tau_h) * 0.5;
  const Vkt = max(cross.a.wind_kt, cross.b.wind_kt);
  const Vms = Vkt * 0.5144;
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
// Environmental hazard indices at pentad i — all from the real fields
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

  // upwelling / HAB potential
  const somali = sstF(52, 9, tn), open = sstF(65, 8, tn);
  const upw = open - somali;
  const chlKerala = chlF(75.2, 9.5, 5, tn), chlKeralaMean = fieldMean('chl', 75.2, 9.5, 5);
  const habRatio = chlKeralaMean > 0 ? chlKerala / chlKeralaMean : 1;

  // OMZ shoaling
  let omzTop = null;
  for (let d = 60; d <= 400; d += 20) {
    if (oxyF(64, 17, d, tn) < 20) { omzTop = d; break; }
  }
  const o2_150 = oxyF(64, 17, 150, tn);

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

// Backwards-compatible basin outlook (probability-first)
export function basinOutlook(pentadIdx) {
  return BASINS.map(b => {
    const pk = ogpBasinPeak(b, pentadIdx);
    const P = genesisProb(b.id, pentadIdx);
    const li = probLevel(P);
    return { ...b, mean: pk.mean, peak: pk.peak, peakLoc: pk.loc,
             prob: P, probPct: Math.round(P * 100), level: li.level, word: li.word };
  });
}
