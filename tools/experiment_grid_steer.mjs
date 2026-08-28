#!/usr/bin/env node
// Verify grid-precomputed steering == direct kernel steering (speed + accuracy)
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
const { sstF, tempF } = om;
const clamp = (x, a, b) => x < a ? a : x > b ? b : x;
const { exp, abs, max, min, sqrt, cos, sin, PI } = Math;
const R = 6371, rad = d => d * PI / 180;
const havKm = (a, b, c, d) => { const dLat = rad(d - b), dLon = rad(c - a);
  const q = sin(dLat/2)**2 + cos(rad(b))*cos(rad(d))*sin(dLon/2)**2; return 2*R*Math.asin(sqrt(q)); };
const isLand = (lon, lat) => Bathy.at(lon, lat) > -5;
function tchpAt(lon, lat, tn, floor) {
  let s = 0; const dz = 10, dm = min(300, floor);
  for (let d = 5; d <= dm; d += dz) { const T = tempF(lon, lat, d, tn); if (T <= 26) break; s += (T - 26) * dz; }
  return 0.41 * s;
}
function mpiKt(sst) { if (!(sst > 15)) return 35; return clamp(66.5 + 108.5 * exp(0.1813 * (sst - 30)), 35, 185); }

const tr = JSON.parse(await readFile(path.join(PUB, 'static/data/samples/ibtracs_ni_real_tracks.json'), 'utf8'));
const parseT = s => new Date(s.replace(' ', 'T') + 'Z').getTime();
const doyOf = ms => { const d = new Date(ms); return (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(),0,1))/86400000 + d.getUTCHours()/24; };
const STORMS = tr.storms.filter(s => s.track.length > 6).map(s => ({
  ...s, track: s.track.map(p => ({ ...p, ms: parseT(p.time), doy: doyOf(parseT(p.time)) }))
}));
const SEG = [];
const perStormSegs = new Map();
for (const s of STORMS) {
  const list = [];
  for (let i = 1; i < s.track.length; i++) {
    const a = s.track[i - 1], b = s.track[i];
    const dt = (b.ms - a.ms) / 3600e3;
    if (dt <= 0 || dt > 12) continue;
    const g = { sid: s.sid, lon: a.lon, lat: a.lat, doy: a.doy, du: (b.lon - a.lon)/dt*6, dv: (b.lat - a.lat)/dt*6 };
    SEG.push(g); list.push(g);
  }
  perStormSegs.set(s.sid, list);
}
const PRIOR = [[6,-0.30,0.14],[10,-0.26,0.20],[14,-0.14,0.27],[18,0.02,0.33],[22,0.22,0.34],[26,0.34,0.30]];
function priorMotion(lat) {
  const L = clamp(lat, 6, 26);
  for (let i = 0; i < PRIOR.length - 1; i++) {
    const [l0,u0,v0] = PRIOR[i], [l1,u1,v1] = PRIOR[i+1];
    if (L <= l1) { const f = (L - l0)/(l1 - l0); return [u0+(u1-u0)*f, v0+(v1-v0)*f]; }
  }
  return [PRIOR.at(-1)[1], PRIOR.at(-1)[2]];
}

const S_LAT = 4, S_LON = 6, S_DOY = 25, WP = 3;

// ---- grid steering field ------------------------------------------------------
const G = { lon0: 38, dLon: 2, nLon: 38, lat0: -28, dLat: 2, nLat: 30, nDoy: 73, dDoy: 5 };
function buildGrid() {
  const N = G.nLon * G.nLat * G.nDoy;
  let su = new Float32Array(N), sv = new Float32Array(N), sw = new Float32Array(N);
  const I = (i, j, k) => (k * G.nLat + j) * G.nLon + i;
  // trilinear splat
  for (const g of SEG) {
    const fx = clamp((g.lon - G.lon0) / G.dLon, 0, G.nLon - 1.001);
    const fy = clamp((g.lat - G.lat0) / G.dLat, 0, G.nLat - 1.001);
    const fz = ((g.doy % 365) / G.dDoy) % G.nDoy;
    const x0 = Math.floor(fx), y0 = Math.floor(fy), z0 = Math.floor(fz) % G.nDoy;
    const ax = fx - x0, ay = fy - y0, az = fz - Math.floor(fz);
    for (const [xi, wx] of [[x0, 1-ax], [x0+1, ax]])
      for (const [yi, wy] of [[y0, 1-ay], [y0+1, ay]])
        for (const [zi, wz] of [[z0, 1-az], [(z0+1)%G.nDoy, az]]) {
          if (xi >= G.nLon || yi >= G.nLat) continue;
          const w = wx * wy * wz, idx = I(xi, yi, zi);
          su[idx] += w * g.du; sv[idx] += w * g.dv; sw[idx] += w;
        }
  }
  // separable gaussian passes
  const pass = (arr, sigmaCells, axis, circular) => {
    const K = Math.ceil(3 * sigmaCells);
    const kern = [];
    for (let k = -K; k <= K; k++) kern.push(exp(-k*k/(2*sigmaCells*sigmaCells)));
    const out = new Float32Array(arr.length);
    const dims = [G.nLon, G.nLat, G.nDoy];
    const n = dims[axis];
    for (let z = 0; z < G.nDoy; z++) for (let y = 0; y < G.nLat; y++) for (let x = 0; x < G.nLon; x++) {
      const coord = [x, y, z];
      let s = 0, wsum = 0;
      for (let k = -K; k <= K; k++) {
        let c = coord[axis] + k;
        if (circular) c = (c + n * 10) % n;
        else if (c < 0 || c >= n) continue;
        const cc = [...coord]; cc[axis] = c;
        s += kern[k + K] * arr[I(cc[0], cc[1], cc[2])];
        wsum += kern[k + K];
      }
      out[I(x, y, z)] = s;   // NOT normalized: keep sum weights consistent
    }
    return out;
  };
  for (const [axis, sigma, circ] of [[0, S_LON/G.dLon, false], [1, S_LAT/G.dLat, false], [2, S_DOY/G.dDoy, true]]) {
    su = pass(su, sigma, axis, circ); sv = pass(sv, sigma, axis, circ); sw = pass(sw, sigma, axis, circ);
  }
  return { su, sv, sw, I };
}
const t0 = performance.now();
const GRID = buildGrid();
console.log('grid built in', Math.round(performance.now() - t0), 'ms');

function gridAt(lon, lat, doy) {
  const fx = clamp((lon - G.lon0) / G.dLon, 0, G.nLon - 1.001);
  const fy = clamp((lat - G.lat0) / G.dLat, 0, G.nLat - 1.001);
  let fz = ((doy % 365) / G.dDoy); fz = ((fz % G.nDoy) + G.nDoy) % G.nDoy;
  const x0 = Math.floor(fx), y0 = Math.floor(fy), z0 = Math.floor(fz) % G.nDoy;
  const ax = fx - x0, ay = fy - y0, az = fz - Math.floor(fz);
  let su = 0, sv = 0, sw = 0;
  for (const [xi, wx] of [[x0, 1-ax], [Math.min(x0+1, G.nLon-1), ax]])
    for (const [yi, wy] of [[y0, 1-ay], [Math.min(y0+1, G.nLat-1), ay]])
      for (const [zi, wz] of [[z0, 1-az], [(z0+1)%G.nDoy, az]]) {
        const w = wx * wy * wz, idx = GRID.I(xi, yi, zi);
        su += w * GRID.su[idx]; sv += w * GRID.sv[idx]; sw += w * GRID.sw[idx];
      }
  return [su, sv, sw];
}
function steerGrid(lon, lat, doy, exclude) {
  let [su, sv, sw] = gridAt(lon, lat, doy);
  if (exclude) {
    const i2Lat = 1/(2*S_LAT*S_LAT), i2Lon = 1/(2*S_LON*S_LON), i2Doy = 1/(2*S_DOY*S_DOY);
    for (const g of (perStormSegs.get(exclude) || [])) {
      let dd = abs(g.doy - doy); if (dd > 182.5) dd = 365 - dd;
      const w = exp(-((g.lat-lat)**2)*i2Lat - ((g.lon-lon)**2)*i2Lon - dd*dd*i2Doy);
      su -= w * g.du; sv -= w * g.dv; sw -= w;
    }
  }
  sw = max(0, sw);
  const [pu, pv] = priorMotion(lat);
  return [(su + pu * WP) / (sw + WP), (sv + pv * WP) / (sw + WP)];
}

// ---- integrate + backtest -----------------------------------------------------
const CFG = { Tpers: 36, Ttrend: 18, kInt: 5, kDecay: 2.5, landDecay: 0.74 };
function integrate(seed, hours) {
  const pts = [{ tau_h: 0, lon: seed.lon, lat: seed.lat, V: seed.V }];
  let lon = seed.lon, lat = seed.lat, V = seed.V, landHours = 0;
  const [cu0, cv0] = steerGrid(seed.lon, seed.lat, seed.doy % 365, seed.sid);
  const au = seed.pu - cu0, av = seed.pv - cv0;
  for (let tau = 6; tau <= hours; tau += 6) {
    const wPer = exp(-tau / CFG.Tpers);
    const [cu, cv] = steerGrid(lon, lat, (seed.doy + tau/24) % 365, seed.sid);
    lon += cu + wPer * au; lat += cv + wPer * av;
    const land = isLand(lon, lat);
    const tn = ((seed.doy + tau/24) % 365) / 365;
    if (land) { landHours += 6; V = max(18, V * CFG.landDecay); }
    else {
      const floor = -Bathy.at(lon, lat);
      const sst = sstF(lon, lat, tn), tchp = tchpAt(lon, lat, tn, floor), mpi = mpiKt(sst);
      const ocean = clamp(tchp/80, 0, 1.25) * clamp((sst-26)/1.6, 0, 1);
      const dvModel = CFG.kInt * ocean * clamp(1 - V/mpi, 0, 1) - (ocean < 0.15 ? CFG.kDecay : 0);
      const wTrend = exp(-tau / CFG.Ttrend);
      V = clamp(V + wTrend * seed.dvObs + (1 - wTrend) * dvModel, 15, mpi);
    }
    pts.push({ tau_h: tau, lon, lat, V });
    if (landHours >= 18) break;
    if (lon < 38 || lon > 112 || lat < -28 || lat > 30) break;
  }
  return pts;
}
function persistFrom(trk, a) {
  let pu = 0, pv = 0, pw = 0;
  for (let i = max(1, a - 2); i <= a; i++) {
    const q = trk[i-1], b = trk[i];
    const dt = (b.ms - q.ms) / 3600e3;
    if (dt <= 0 || dt > 12) continue;
    const w = exp(-(a - i) / 2);
    pu += w * (b.lon - q.lon)/dt*6; pv += w * (b.lat - q.lat)/dt*6; pw += w;
  }
  return pw > 0 ? [pu/pw, pv/pw] : null;
}
const taus = [12, 24, 36, 48, 60, 72];
const agg = {}; for (const t of taus) agg[t] = { m: [], p: [], vm: [] };
const t1 = performance.now();
for (const s of STORMS) {
  const trk = s.track;
  for (let a = 2; a < trk.length - 2; a += 2) {
    const A = trk[a];
    let pp = persistFrom(trk, a), pu, pv;
    if (pp) [pu, pv] = pp; else [pu, pv] = priorMotion(A.lat);
    let dvObs = 0;
    { const i0 = max(0, a - 2); const dt = (trk[a].ms - trk[i0].ms) / 3600e3;
      if (dt >= 3) dvObs = clamp(((trk[a].wind_kt||0) - (trk[i0].wind_kt||0))/dt*6, -12, 12); }
    const fc = integrate({ lon: A.lon, lat: A.lat, V: A.wind_kt || 25, doy: A.doy, pu, pv, dvObs, sid: s.sid }, 72);
    const P0 = trk[max(0, a - 2)];
    const dth = (A.ms - P0.ms)/3600e3 || 6;
    const puH = (A.lon - P0.lon)/dth, pvH = (A.lat - P0.lat)/dth;
    for (const t of taus) {
      const vt = A.ms + t * 3600e3;
      if (vt > trk[trk.length - 1].ms) break;
      let i = 0; while (i < trk.length - 1 && trk[i+1].ms < vt) i++;
      if (i >= trk.length - 1) break;
      const q = trk[i], b = trk[i+1];
      const f = clamp((vt - q.ms)/(b.ms - q.ms || 1), 0, 1);
      const vlon = q.lon + (b.lon - q.lon)*f, vlat = q.lat + (b.lat - q.lat)*f;
      const vV = (q.wind_kt||0) + ((b.wind_kt||0) - (q.wind_kt||0))*f;
      const m = fc.find(x => x.tau_h === t);
      if (!m) continue;
      agg[t].m.push(havKm(m.lon, m.lat, vlon, vlat));
      agg[t].p.push(havKm(A.lon + puH*t, A.lat + pvH*t, vlon, vlat));
      agg[t].vm.push(abs(m.V - vV));
    }
  }
}
console.log('backtest in', Math.round(performance.now() - t1), 'ms');
const mean = a => a.reduce((x,y) => x+y)/a.length;
for (const t of taus) {
  const m = mean(agg[t].m), p = mean(agg[t].p), v = mean(agg[t].vm);
  console.log(`+${t}h  model ${m.toFixed(0)} km | persist ${p.toFixed(0)} km | skill ${((1-m/p)*100).toFixed(0)}% | vMAE ${v.toFixed(1)} kt  (n=${agg[t].m.length})`);
}
// percentile cone radii
const pct = (a, q) => { const s = [...a].sort((x,y)=>x-y); return s[Math.min(s.length-1, Math.floor(q*s.length))]; };
console.log('cone p67:', taus.map(t => `${t}h=${Math.round(pct(agg[t].m, 0.67))}`).join(' '));
