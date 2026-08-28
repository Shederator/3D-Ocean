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
import { TIME, timeOfStep, isCurrentYearView } from './ocean-model.js';

export const ARGO_LEVELS = [];
for (let d = 0; d <= 2000;) { ARGO_LEVELS.push(d); d += d < 100 ? 5 : d < 500 ? 10 : d < 1000 ? 25 : 50; }
export const GLIDER_LEVELS = [];
for (let d = 0; d <= 1000; d += 5) GLIDER_LEVELS.push(d);

export const Fleet = { argo: [], gliders: [], moorings: [], ctd: [], all: [], meta: null, year: null };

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

/** Precompute a sorted, timestamped fix list for playback interpolation.
 *  ONLY real GPS fixes enter this list — no synthetic positions, ever. */
export function refreshFixes(inst) {
  inst._fixes = timedFixes(inst.kind === 'glider' ? inst.track : inst.trajectory,
    inst.kind === 'glider' ? 't' : 'time');
}

function timedFixes(list, tKey = 'time') {
  const out = [];
  for (const p of list || []) {
    const t = Date.parse(p[tKey] || p.t);
    if (isFinite(t) && isFinite(p.lon) && isFinite(p.lat)) {
      out.push({ t, lon: p.lon, lat: p.lat, cycle: p.cycle, d: p.d });
    }
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

function mapArgo(rec, i) {
  const traj = (rec.trajectory || []).map(p => ({ lon: p.lon, lat: p.lat, cycle: p.cycle, time: p.time }));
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
    _fixes: timedFixes(rec.trajectory),
    battery: null,
    qc: rec.qc || 'GDAC real-time QC',
    dataMode: rec.dataMode || 'R (real-time)',
    source: rec.source
  };
}

function mapGlider(rec, i) {
  const track = (rec.track || []).map(p => ({ lon: p.lon, lat: p.lat, d: p.d, t: p.t }));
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
    _fixes: timedFixes(rec.track, 't'),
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
    series: rec.series || null,   // real monthly-mean T/S profiles (OSMC GTS, 365 d)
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
 *  beyond one small JSON, already cache-friendly).
 *  TIME MACHINE: pass a past `year` to load that year's ARCHIVED fleet
 *  (years/<y>/observations.json) — real floats/gliders/moorings/CTDs that
 *  reported during that year, with their genuine in-year drift tracks. */
export async function buildFleet(year = null) {
  const live = year == null || year === TIME.year;
  const url = live
    ? '/static/data/real/observations.json'
    : `/static/data/real/years/${year}/observations.json`;
  const res = await fetch(url);
  if (!res.ok) {
    if (live) throw new Error(`${url} HTTP ${res.status}`);
    // Archive years stage FIELDS first and OBSERVATIONS second (the obs
    // harvest is the slow half of the pipeline). A year whose fleet is not
    // staged yet must still be viewable — switch the fields and show an
    // honestly-empty fleet rather than failing the whole year switch.
    console.warn(`year ${year}: fleet archive not staged yet (${res.status}) — fields only`);
    const fleet = ingest({ argo: [], gliders: [], moorings: [], ctd: [],
      counts: {}, provenance: `year ${year}: observation archive not yet staged` });
    fleet.year = year;
    fleet.obsMissing = true;
    return fleet;
  }
  const obs = await res.json();
  const fleet = ingest(obs);
  fleet.year = live ? TIME.year : year;
  // `partial` = the pipeline is still harvesting some components (e.g. Argo
  // is published but moorings/CTD are still downloading). The self-heal
  // poller keeps refreshing until the archive is complete.
  fleet.obsMissing = !live && Array.isArray(obs.partial) && obs.partial.length > 0;
  fleet.obsPartial = fleet.obsMissing ? obs.partial : null;
  return fleet;
}

/**
 * Live refresh: ask the edge API for a newer fleet snapshot. The Worker
 * serves its cached copy instantly and revalidates upstream in the
 * background — so this never blocks the UI. Returns the fresh Fleet if the
 * feed advanced past the shipped snapshot, else null.
 */
export async function refreshFleet() {
  // The live GTS feed only describes the CURRENT fleet — merging it into a
  // historical year's archive would corrupt the archive. Skip in the past.
  if (!isCurrentYearView() || (Fleet.year != null && Fleet.year !== TIME.year)) return null;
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
          have.trajectory = [...(have.trajectory || []), { lon: rec.lon, lat: rec.lat, cycle: rec.cycle, time: rec.time }].slice(-40);
          have._fixes = timedFixes(have.trajectory);   // keep playback interpolation current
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

// ===========================================================================
// PLAYBACK INTEGRATION — platform state at any pentad of the animation year.
// Positions/profiles come ONLY from real fixes and real reported series;
// when the playback date falls outside a platform's observed window the
// marker HOLDS at its nearest real fix and is flagged (held: 'pre'|'post')
// so the UI can dim it and say so. Nothing is extrapolated or invented.
// ===========================================================================
const DAY = 86400000;
const doyOf = (ms) => {
  const d = new Date(ms);
  return (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) -
          Date.UTC(d.getUTCFullYear(), 0, 1)) / DAY;
};

/**
 * Where was this platform at playback pentad `stepIdx`?
 * The pentad's month/day is projected onto the years the platform actually
 * reported (newest matching year wins), then linearly interpolated between
 * the two bracketing REAL GPS fixes.
 * Returns { lon, lat, time, cycle, held, frac } — `time` is the REAL instant
 * being displayed (may belong to a previous year; the UI labels it honestly).
 */
export function positionAt(inst, stepIdx) {
  const fixes = inst._fixes;
  if (!fixes || fixes.length < 2) {
    return { lon: inst.lon, lat: inst.lat, time: inst.time, cycle: inst.cycle, held: 'static', frac: 0 };
  }
  // Pentads beyond today are the seasonal OUTLOOK: future platform positions
  // are UNKNOWABLE, so no platform may move there. Hold at the newest real
  // GPS fix and flag it — the UI dims the marker and says so. (Previously the
  // day-of-year projection fell back to LAST year's real fixes here, which was
  // real data but visually implied we knew future positions. We don't.)
  // Only the CURRENT year has an unknowable future — in a past archive year
  // every pentad already happened and the real fixes cover it.
  if (isCurrentYearView() && stepIdx > TIME.nowIndex) {
    const f = fixes[fixes.length - 1];
    return { lon: f.lon, lat: f.lat, time: new Date(f.t), cycle: f.cycle,
             held: 'future', frac: fixes.length - 1 };
  }
  const target = timeOfStep(stepIdx);
  const first = fixes[0].t, last = fixes[fixes.length - 1].t;
  // candidate real instants with the target's month/day, newest year first
  const y0 = new Date(first).getUTCFullYear(), y1 = new Date(last).getUTCFullYear();
  let at = null;
  for (let y = y1; y >= y0; y--) {
    const cand = Date.UTC(y, target.getUTCMonth(), target.getUTCDate());
    if (cand >= first && cand <= last) { at = cand; break; }
  }
  if (at === null) {
    // playback date falls outside the platform's observed season — hold at
    // the endpoint whose day-of-year is circularly closest
    const td = doyOf(target.getTime());
    const circ = (ms) => { const x = Math.abs(doyOf(ms) - td); return Math.min(x, 365 - x); };
    const useFirst = circ(first) <= circ(last);
    const f = useFirst ? fixes[0] : fixes[fixes.length - 1];
    return { lon: f.lon, lat: f.lat, time: new Date(f.t), cycle: f.cycle,
             held: useFirst ? 'pre' : 'post', frac: useFirst ? 0 : fixes.length - 1 };
  }
  let lo = 0, hi = fixes.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (fixes[m].t <= at) lo = m; else hi = m; }
  const a = fixes[lo], b = fixes[hi];
  const w = b.t > a.t ? (at - a.t) / (b.t - a.t) : 0;
  return {
    lon: a.lon + (b.lon - a.lon) * w,
    lat: a.lat + (b.lat - a.lat) * w,
    time: new Date(at),
    cycle: w < 0.5 ? a.cycle : b.cycle,
    held: null,
    frac: lo + w
  };
}

/**
 * Real observed profile matching the playback pentad — currently RAMA
 * moorings carry a 365-day monthly-mean T/S series (OSMC GTS). Returns
 * { profile, label, note } or null when the platform has no time series
 * (the latest real profile is then shown, labelled with its true date).
 */
export function profileAtTime(inst, stepIdx) {
  if (inst.kind !== 'mooring' || !inst.series?.length) return null;
  const target = timeOfStep(stepIdx);
  const mm = target.getUTCMonth();          // 0..11
  let best = null, bestScore = Infinity;
  for (const s of inst.series) {
    const [sy, sm] = s.t.split('-').map(Number);
    const dm0 = Math.abs((sm - 1) - mm);
    const dm = Math.min(dm0, 12 - dm0);     // circular month distance
    const score = dm * 100 - sy;            // month match dominates; newer year wins
    if (score < bestScore) { bestScore = score; best = s; }
  }
  if (!best) return null;
  const exact = Number(best.t.split('-')[1]) - 1 === mm;
  const outlook = isCurrentYearView() && stepIdx > TIME.nowIndex;
  return {
    profile: best.profile,
    label: best.t,
    exactMonth: exact,
    outlook,
    note: outlook
      ? `Seasonal outlook — the playback date is in the future, so the mooring's real ${best.t} monthly mean is shown as the seasonal expectation for this month (not an observation of the future)`
      : exact
        ? `Real ${best.t} monthly-mean subsurface T/S (GTS reports via OSMC)`
        : `Nearest real reported month (${best.t}) — no GTS reports for this calendar month`
  };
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
