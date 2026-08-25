// ============================================================================
// VARUNA — In-situ observation fleet (Argo floats, gliders, RAMA moorings)
// Deterministic pseudo-random fleet, WMO-style IDs, realistic profile data.
// Observations = model field + instrument bias/noise, so obs-vs-model
// comparison shows credible (small) misfits like a real DA feedback plot.
// In production this module is replaced by the ERDDAP/Argo GDAC ingester.
// ============================================================================
import { Bathy } from './bathy.js';
import { tempF, salF, chlF, oxyF, currentF, TIME, timeOfStep, tNorm, sigmaTheta } from './ocean-model.js';

let seed = 20260819;
function rnd() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }
const lerp = (a, b, t) => a + (b - a) * t;

export const ARGO_LEVELS = [];
for (let d = 0; d <= 2000;) { ARGO_LEVELS.push(d); d += d < 100 ? 5 : d < 500 ? 10 : d < 1000 ? 25 : 50; }
export const GLIDER_LEVELS = [];
for (let d = 0; d <= 1000; d += 5) GLIDER_LEVELS.push(d);

export const Fleet = { argo: [], gliders: [], moorings: [], all: [] };

function makeProfile(lon, lat, tn, levels, maxDepth, biasT, biasS, hasBGC) {
  const prof = [];
  for (const d of levels) {
    if (d > maxDepth) break;
    const noiseT = (rnd() - 0.5) * 0.10, noiseS = (rnd() - 0.5) * 0.03;
    const T = tempF(lon, lat, d, tn) + biasT + noiseT;
    const S = salF(lon, lat, d, tn) + biasS + noiseS;
    const row = { d, T: +T.toFixed(3), S: +S.toFixed(3), sigma: +sigmaTheta(S, T).toFixed(3) };
    if (hasBGC) {
      row.chl = +Math.max(0.005, chlF(lon, lat, d, tn, Bathy.at(lon, lat)) * (1 + (rnd() - 0.5) * 0.22)).toFixed(4);
      row.oxy = +Math.max(2, oxyF(lon, lat, d, tn) * (1 + (rnd() - 0.5) * 0.06)).toFixed(1);
    }
    prof.push(row);
  }
  return prof;
}

function argoTrajectory(lon0, lat0, nCycles) {
  const traj = []; let lon = lon0, lat = lat0;
  for (let i = nCycles - 1; i >= 0; i--) {
    traj.unshift({ lon: +lon.toFixed(3), lat: +lat.toFixed(3), cycle: 0 });
    const [u, v] = currentF(lon, lat, 1000, 0.5); // parking-depth drift
    lon -= (u * 0.55 + (rnd() - 0.5) * 0.25) * 0.9;
    lat -= (v * 0.55 + (rnd() - 0.5) * 0.25) * 0.9;
  }
  traj.forEach((p, i) => p.cycle = i);
  return traj;
}

export function buildFleet() {
  // --- Argo floats ---
  const clusters = [
    { lon: 62, lat: 14, r: 9, n: 8 }, { lon: 68, lat: 8, r: 7, n: 6 },
    { lon: 87, lat: 12, r: 7, n: 7 }, { lon: 92, lat: 6, r: 6, n: 4 },
    { lon: 75, lat: -2, r: 8, n: 6 }, { lon: 55, lat: 3, r: 8, n: 5 },
    { lon: 80, lat: -14, r: 10, n: 6 }, { lon: 95, lat: -14, r: 9, n: 4 },
    { lon: 60, lat: -18, r: 9, n: 4 }, { lon: 72, lat: 16, r: 5, n: 4 }
  ];
  let wmoBase = 2903750, k = 0;
  for (const c of clusters) {
    for (let i = 0; i < c.n; i++) {
      let lon, lat, tries = 0;
      do { lon = c.lon + (rnd() - 0.5) * 2 * c.r; lat = c.lat + (rnd() - 0.5) * 2 * c.r; tries++; }
      while ((Bathy.oceanDepth(lon, lat) < 1200) && tries < 40);
      if (Bathy.oceanDepth(lon, lat) < 1200) continue;
      const hasBGC = rnd() < 0.3;
      const cycle = 40 + Math.floor(rnd() * 220);
      const maxD = Math.min(2000, Bathy.oceanDepth(lon, lat) - 80);
      const stepIdx = TIME.nowIndex - Math.floor(rnd() * 8);
      const tn = tNorm(stepIdx);
      const biasT = (rnd() - 0.5) * 0.24, biasS = (rnd() - 0.5) * 0.07;
      Fleet.argo.push({
        kind: 'argo', id: `${wmoBase + k}`, wmo: `${wmoBase + k}`,
        label: `Argo ${wmoBase + k}`, lon: +lon.toFixed(3), lat: +lat.toFixed(3),
        hasBGC, cycle, maxDepth: Math.round(maxD),
        program: hasBGC ? 'BGC-Argo India' : 'Argo India (INCOIS)',
        model: 'APEX-11' , park: 1000,
        timeIdx: stepIdx, time: timeOfStep(stepIdx),
        profile: makeProfile(lon, lat, tn, ARGO_LEVELS, maxD, biasT, biasS, hasBGC),
        trajectory: argoTrajectory(lon, lat, 10),
        battery: +(11.2 + rnd() * 3.2).toFixed(1),
        qc: rnd() < 0.88 ? 'A (real-time QC passed)' : 'B (minor flags)',
        dataMode: rnd() < 0.7 ? 'R (real-time)' : 'D (delayed-mode)'
      });
      k++;
    }
  }

  // --- Gliders (coastal INCOIS missions) ---
  const gliderDefs = [
    { name: 'SG-641 “Sagar-Kanya”', lon0: 71.0, lat0: 17.5, lon1: 68.4, lat1: 14.8, prog: 'Arabian Sea Monsoon Mission' },
    { name: 'SG-644 “Matsya”',      lon0: 82.2, lat0: 15.6, lon1: 84.6, lat1: 12.9, prog: 'Bay of Bengal BLT Experiment' },
    { name: 'SG-702 “Varaha”',      lon0: 74.2, lat0: 12.4, lon1: 72.3, lat1: 9.6,  prog: 'Lakshadweep High Survey' },
    { name: 'SG-708 “Tarangini”',   lon0: 89.6, lat0: 14.2, lon1: 91.2, lat1: 11.0, prog: 'Andaman Front Tracking' }
  ];
  gliderDefs.forEach((gd, gi) => {
    const nFix = 34;
    const track = [];
    for (let i = 0; i < nFix; i++) {
      const t = i / (nFix - 1);
      const lon = lerp(gd.lon0, gd.lon1, t) + Math.sin(t * 19) * 0.16 + (rnd() - 0.5) * 0.05;
      const lat = lerp(gd.lat0, gd.lat1, t) + Math.cos(t * 16) * 0.13 + (rnd() - 0.5) * 0.05;
      track.push({ lon, lat, d: (i % 2) ? 950 : 8 });
    }
    const last = track[track.length - 1];
    const maxD = Math.min(1000, Math.max(300, Bathy.oceanDepth(last.lon, last.lat) - 40));
    const stepIdx = TIME.nowIndex - Math.floor(rnd() * 3);
    Fleet.gliders.push({
      kind: 'glider', id: `GL-${gi + 1}`, label: gd.name.split(' ')[0],
      name: gd.name, lon: +last.lon.toFixed(3), lat: +last.lat.toFixed(3),
      program: gd.prog, maxDepth: Math.round(maxD), hasBGC: true,
      dive: 118 + Math.floor(rnd() * 160),
      timeIdx: stepIdx, time: timeOfStep(stepIdx),
      speed: +(0.24 + rnd() * 0.1).toFixed(2),
      track,
      profile: makeProfile(last.lon, last.lat, tNorm(stepIdx), GLIDER_LEVELS, maxD, (rnd() - 0.5) * 0.15, (rnd() - 0.5) * 0.05, true),
      battery: +(52 + rnd() * 40).toFixed(0),
      qc: 'A (real-time QC passed)', dataMode: 'R (real-time)', pilot: 'INCOIS Glider Ops, Hyderabad'
    });
  });

  // --- RAMA moorings (real nominal positions subset) ---
  const ramaDefs = [
    { lon: 67, lat: 15 }, { lon: 90, lat: 15 }, { lon: 90, lat: 8 },
    { lon: 80.5, lat: 0 }, { lon: 90, lat: 0 }, { lon: 67, lat: 0 },
    { lon: 55, lat: -8 }, { lon: 95, lat: -5 }
  ];
  ramaDefs.forEach((m, i) => {
    if (!Bathy.isOcean(m.lon, m.lat)) return;
    const stepIdx = TIME.nowIndex;
    Fleet.moorings.push({
      kind: 'mooring', id: `RAMA-${i + 1}`, label: `RAMA ${m.lat >= 0 ? m.lat + '°N' : (-m.lat) + '°S'} ${m.lon}°E`,
      lon: m.lon, lat: m.lat, program: 'RAMA / OMNI (NOAA–INCOIS)',
      maxDepth: 500, hasBGC: false, timeIdx: stepIdx, time: timeOfStep(stepIdx),
      profile: makeProfile(m.lon, m.lat, tNorm(stepIdx), [1, 10, 20, 40, 60, 80, 100, 120, 140, 180, 300, 500], 500, 0.05, 0.01, false),
      qc: 'A (real-time QC passed)', dataMode: 'R (real-time)'
    });
  });

  Fleet.all = [...Fleet.argo, ...Fleet.gliders, ...Fleet.moorings];
  return Fleet;
}

export function profileStats(inst) {
  const p = inst.profile;
  const sst = p[0].T, sss = p[0].S;
  // thermocline depth = max |dT/dz|
  let bestG = 0, tcd = 0;
  for (let i = 1; i < p.length; i++) {
    const g = Math.abs((p[i].T - p[i - 1].T) / Math.max(1, p[i].d - p[i - 1].d));
    if (g > bestG) { bestG = g; tcd = (p[i].d + p[i - 1].d) / 2; }
  }
  // MLD: ΔT>0.2 from 10m ref
  const ref = p.find(r => r.d >= 10) || p[0];
  let mld = p[p.length - 1].d;
  for (const r of p) if (r.d > 10 && Math.abs(r.T - ref.T) > 0.2) { mld = r.d; break; }
  return { sst, sss, tcd: Math.round(tcd), mld: Math.round(mld), maxGrad: bestG, deepT: p[p.length - 1].T };
}
