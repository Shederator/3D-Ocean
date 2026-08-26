// ============================================================================
// VARUNA — In-situ observation fleet (REAL DATA)
// Argo floats  : Argo GDAC via Ifremer ERDDAP (ArgoFloats + synthetic BGC)
// Gliders      : IOOS Glider DAC ERDDAP
// Moorings     : RAMA tropical moored buoys via OSMC ERDDAP (GTS feed)
// All records are pre-packed by tools/build_real_data.py into
// /static/data/real/observations.json — nothing is synthesized.
// ============================================================================
import { TIME, timeOfStep } from './ocean-model.js';

export const ARGO_LEVELS = [];
for (let d = 0; d <= 2000;) { ARGO_LEVELS.push(d); d += d < 100 ? 5 : d < 500 ? 10 : d < 1000 ? 25 : 50; }
export const GLIDER_LEVELS = [];
for (let d = 0; d <= 1000; d += 5) GLIDER_LEVELS.push(d);

export const Fleet = { argo: [], gliders: [], moorings: [], all: [], meta: null };

// Map an ISO timestamp to the nearest pentad index of the display year
// (climatology animation year). Uses day-of-year so multi-year obs still
// land on a sensible seasonal position; recent obs land on their true pentad.
function pentadOfISO(iso) {
  const dt = new Date(iso);
  if (isNaN(dt)) return TIME.nowIndex;
  const start = Date.UTC(dt.getUTCFullYear(), 0, 1);
  const doy = Math.floor((dt.getTime() - start) / 86400000);
  return Math.max(0, Math.min(TIME.steps - 1, Math.floor(doy / TIME.stepDays)));
}

function mapArgo(rec, i) {
  const traj = (rec.trajectory || []).map(p => ({ lon: p.lon, lat: p.lat, cycle: p.cycle }));
  return {
    kind: 'argo',
    id: rec.wmo, wmo: rec.wmo,
    label: `Argo ${rec.wmo}`,
    lon: rec.lon, lat: rec.lat,
    hasBGC: !!rec.hasBGC,
    cycle: rec.cycle,
    maxDepth: rec.maxDepth || 2000,
    program: rec.hasBGC ? 'BGC-Argo (GDAC synthetic profile)' : (rec.program || 'Argo GDAC'),
    model: 'Argo profiling float', park: 1000,
    timeIdx: pentadOfISO(rec.time), time: new Date(rec.time),
    profile: rec.profile,
    trajectory: traj.length ? traj : [{ lon: rec.lon, lat: rec.lat, cycle: rec.cycle }],
    battery: null,
    qc: rec.qc || 'GDAC real-time QC',
    dataMode: rec.dataMode || 'R (real-time)',
    source: rec.source
  };
}

function mapGlider(rec, i) {
  const track = (rec.track || []).map(p => ({ lon: p.lon, lat: p.lat, d: p.d }));
  return {
    kind: 'glider',
    id: rec.id, label: rec.id.split('-')[0].toUpperCase(),
    name: rec.id,
    lon: rec.lon, lat: rec.lat,
    program: rec.program || 'IOOS Glider DAC',
    maxDepth: rec.maxDepth || 1000,
    hasBGC: !!(rec.profile && rec.profile.some(r => r.chl != null || r.oxy != null)),
    dive: track.length,
    timeIdx: pentadOfISO(rec.time), time: new Date(rec.time),
    speed: null,
    track: track.length ? track : [{ lon: rec.lon, lat: rec.lat, d: 0 }],
    profile: rec.profile,
    battery: null,
    qc: rec.qc || 'DAC QC',
    dataMode: 'D (delayed-mode)',
    pilot: 'IOOS Glider DAC mission',
    source: rec.source
  };
}

function mapMooring(rec, i) {
  const latS = rec.lat >= 0 ? `${Math.abs(rec.lat).toFixed(0)}°N` : `${Math.abs(rec.lat).toFixed(0)}°S`;
  return {
    kind: 'mooring',
    id: `RAMA-${rec.wmo}`,
    label: `RAMA ${latS} ${rec.lon.toFixed(0)}°E`,
    lon: rec.lon, lat: rec.lat,
    program: rec.program || 'RAMA (GTS via OSMC)',
    maxDepth: rec.maxDepth || 500,
    hasBGC: false,
    timeIdx: pentadOfISO(rec.time), time: new Date(rec.time),
    profile: rec.profile,
    qc: rec.qc || 'GTS real-time',
    dataMode: 'R (real-time)',
    source: rec.source
  };
}

export async function buildFleet() {
  const res = await fetch('/static/data/real/observations.json');
  if (!res.ok) throw new Error(`observations.json HTTP ${res.status}`);
  const obs = await res.json();
  Fleet.meta = { schema: obs.schema, generated: obs.generated, counts: obs.counts, provenance: obs.provenance };
  Fleet.argo = (obs.argo || []).map(mapArgo);
  Fleet.gliders = (obs.gliders || []).map(mapGlider);
  Fleet.moorings = (obs.moorings || []).map(mapMooring);
  Fleet.all = [...Fleet.argo, ...Fleet.gliders, ...Fleet.moorings];
  return Fleet;
}

export function profileStats(inst) {
  const p = inst.profile || [];
  if (!p.length) return { sst: NaN, sss: NaN, tcd: 0, mld: 0, maxGrad: 0, deepT: NaN };
  const withS = p.filter(r => r.S != null);
  const sst = p[0].T, sss = withS.length ? withS[0].S : null;
  // thermocline depth = max |dT/dz|
  let bestG = 0, tcd = 0;
  for (let i = 1; i < p.length; i++) {
    const g = Math.abs((p[i].T - p[i - 1].T) / Math.max(1, p[i].d - p[i - 1].d));
    if (g > bestG) { bestG = g; tcd = (p[i].d + p[i - 1].d) / 2; }
  }
  // MLD: ΔT>0.2 from 10m ref (de Boyer Montégut et al. 2004)
  const ref = p.find(r => r.d >= 10) || p[0];
  let mld = p[p.length - 1].d;
  for (const r of p) if (r.d > 10 && Math.abs(r.T - ref.T) > 0.2) { mld = r.d; break; }
  return { sst, sss, tcd: Math.round(tcd), mld: Math.round(mld), maxGrad: bestG, deepT: p[p.length - 1].T };
}
