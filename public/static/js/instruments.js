// ============================================================================
// VARUNA — In-situ observation fleet (REAL DATA)
// Argo floats  : Argo GDAC via Ifremer ERDDAP — the COMPLETE active fleet
// Gliders      : IOOS Glider DAC ERDDAP (bbox-overlap discovery)
// Moorings     : RAMA tropical moored buoys via OSMC ERDDAP (GTS feed)
// CTD casts    : GO-SHIP / CCHDO repeat hydrography via OSMC ERDDAP
// A static snapshot loads instantly from /static/data/real/observations.json;
// refreshFleet() then transparently syncs the fleet against the live
// /api/live/observations feed — the user sees data immediately and it
// self-updates in the background. Nothing is synthesized.
// ============================================================================
import { TIME, timeOfStep } from './ocean-model.js';

export const ARGO_LEVELS = [];
for (let d = 0; d <= 2000;) { ARGO_LEVELS.push(d); d += d < 100 ? 5 : d < 500 ? 10 : d < 1000 ? 25 : 50; }
export const GLIDER_LEVELS = [];
for (let d = 0; d <= 1000; d += 5) GLIDER_LEVELS.push(d);

export const Fleet = { argo: [], gliders: [], moorings: [], ctd: [], all: [], meta: null };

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
    wmo: rec.wmo,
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

function mapCTD(rec, i) {
  return {
    kind: 'ctd',
    id: `CTD-${rec.id}`,
    label: `CTD ${rec.expocode.slice(-8)}/${rec.station}`,
    name: `CTD stn ${rec.station} · ${rec.expocode}`,
    expocode: rec.expocode, station: rec.station,
    lon: rec.lon, lat: rec.lat,
    program: rec.program || 'GO-SHIP / CCHDO',
    maxDepth: rec.maxDepth || 2000,
    hasBGC: !!(rec.profile && rec.profile.some(r => r.oxy != null)),
    timeIdx: pentadOfISO(rec.time), time: new Date(rec.time),
    profile: rec.profile,
    qc: rec.qc || 'CCHDO delayed-mode',
    dataMode: 'D (delayed-mode)',
    source: rec.source
  };
}

function ingest(obs) {
  Fleet.meta = { schema: obs.schema, generated: obs.generated, counts: obs.counts, provenance: obs.provenance };
  Fleet.argo = (obs.argo || []).map(mapArgo);
  Fleet.gliders = (obs.gliders || []).map(mapGlider);
  Fleet.moorings = (obs.moorings || []).map(mapMooring);
  Fleet.ctd = (obs.ctd || []).map(mapCTD);
  Fleet.all = [...Fleet.argo, ...Fleet.gliders, ...Fleet.moorings, ...Fleet.ctd];
  return Fleet;
}

/** Instant boot: parse the pre-packed static snapshot (0 network latency
 *  beyond one small JSON, already cache-friendly). */
export async function buildFleet() {
  const res = await fetch('/static/data/real/observations.json');
  if (!res.ok) throw new Error(`observations.json HTTP ${res.status}`);
  return ingest(await res.json());
}

/**
 * Live refresh: ask the edge API for a newer fleet snapshot. The Worker
 * serves its cached copy instantly and revalidates upstream in the
 * background — so this never blocks the UI. Returns the fresh Fleet if the
 * feed advanced past the shipped snapshot, else null.
 */
export async function refreshFleet() {
  try {
    const res = await fetch('/api/live/observations');
    if (!res.ok) return null;
    const obs = await res.json();
    if (!obs || !Array.isArray(obs.argo) || !obs.argo.length) return null;
    // The live index is a SLIM feed (positions/cycles only, Argo-only) — it is
    // MERGED over the shipped snapshot, never swapped in wholesale: profiles,
    // gliders, moorings and CTD casts from the snapshot always survive.
    const byWmo = new Map(Fleet.argo.map(f => [f.wmo, f]));
    let moved = 0, added = 0;
    for (const rec of obs.argo) {
      const t = new Date(rec.time);
      if (isNaN(t)) continue;
      const have = byWmo.get(rec.wmo);
      if (have) {
        if (t > have.time) {                       // float surfaced again → move it
          have.lon = rec.lon; have.lat = rec.lat;
          have.time = t; have.cycle = rec.cycle;
          have.timeIdx = pentadOfISO(rec.time);
          have.trajectory = [...(have.trajectory || []), { lon: rec.lon, lat: rec.lat, cycle: rec.cycle }].slice(-40);
          have.needsHydration = true;              // profile is now one cycle stale
          moved++;
        }
      } else {                                     // brand-new float in the basin
        const inst = mapArgo({ ...rec, profile: [] });
        inst.needsHydration = true;
        Fleet.argo.push(inst);
        byWmo.set(rec.wmo, inst);
        added++;
      }
    }
    if (!moved && !added) return null;             // snapshot already current
    Fleet.all = [...Fleet.argo, ...Fleet.gliders, ...Fleet.moorings, ...Fleet.ctd];
    if (Fleet.meta) Fleet.meta.liveSync = { at: obs.generated, moved, added };
    return Fleet;
  } catch { return null; }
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
