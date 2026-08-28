// ============================================================================
// VARUNA — Real-data ocean field layer
//
// Every field value now comes from genuine scientific datasets served as
// compact static assets (instant local sampling, no runtime fetch latency):
//   Temperature / Salinity  — WOA23 1991–2020 monthly climatology (NOAA NCEI)
//   Dissolved oxygen        — WOA23 all-period monthly climatology (NOAA NCEI)
//   Currents u/v            — NCEP GODAS monthly means 2019–2024 (NOAA PSL)
//   Chlorophyll-a           — MODIS-Aqua L3 monthly climatology (OceanWatch),
//                             depth structure per Uitz et al. (2006) JGR
//
// The public API is unchanged: JS samplers (tempF, salF, …, fieldSampleJS)
// and the GLSL chunk FIELD_GLSL are strictly consistent — both read the same
// int16 atlases produced by tools/build_real_data.py.
// loadRealData() must resolve before any sampler is called (main.js boot).
// ============================================================================
import {
  GRID, DEPTHS, buildChlLUT, decodeAtlas, decodeAtlasI8, createSampler,
  FIELD_GLSL as CORE_GLSL, LUT_N
} from './grid-core.js';

export const DOMAIN = {
  lon0: 38, lon1: 112, lat0: -28, lat1: 30,
  depthMax: 5500,
  cx: 75, cz: 1               // world-space centering
};

// ---------------------------------------------------------------------------
// TIME — one climatological year, 73 pentads (5-day means).
// Pentads interpolate the 12 monthly climatology fields (month-centre blend).
//
// The year and "now" pentad are computed from the REAL wall clock — never
// hardcoded. Pentads up to today are the analysis part of the climatological
// year; pentads after today are the seasonal outlook (same climatology, but
// the UI labels them as such so no timestamp ever masquerades as observed
// future data).
// ---------------------------------------------------------------------------
const _now = new Date();
const _year = _now.getUTCFullYear();
const _yearStart = Date.UTC(_year, 0, 1);
const _doy = Math.floor((Date.UTC(_year, _now.getUTCMonth(), _now.getUTCDate()) - _yearStart) / 86400000);
export const TIME = {
  steps: 73,
  stepDays: 5,
  year: _year,                 // the REAL current year (wall clock)
  start: _yearStart,
  viewYear: _year,             // the year currently being VIEWED (time machine)
  viewStart: _yearStart,
  nowIndex: Math.max(0, Math.min(72, Math.floor(_doy / 5))),  // today's pentad
  wallClock: _now.toISOString()
};
/** True when the viewed year is the live/current year (live features active). */
export function isCurrentYearView() { return TIME.viewYear === TIME.year; }
/** Point the calendar at a different year (past archive or back to live). */
export function setViewYear(y) {
  TIME.viewYear = y;
  TIME.viewStart = Date.UTC(y, 0, 1);
}
/** Cloudflare Workers freeze Date.now() at 0 during module init, so TIME
 *  computed at import time reads 1970 inside the Worker isolate. The API
 *  calls this at request time (when the clock is real) to fix the labels. */
export function refreshTimeNow() {
  const n = new Date();
  const y = n.getUTCFullYear();
  if (y === TIME.year) return TIME;
  const wasLiveView = TIME.viewYear === TIME.year;
  TIME.year = y;
  TIME.start = Date.UTC(y, 0, 1);
  if (wasLiveView) { TIME.viewYear = y; TIME.viewStart = TIME.start; }
  const doy = Math.floor((Date.UTC(y, n.getUTCMonth(), n.getUTCDate()) - TIME.start) / 86400000);
  TIME.nowIndex = Math.max(0, Math.min(72, Math.floor(doy / 5)));
  TIME.wallClock = n.toISOString();
  return TIME;
}
export function timeOfStep(i) { return new Date(TIME.viewStart + i * TIME.stepDays * 86400000); }
export function endOfStep(i) { return new Date(TIME.viewStart + (i * TIME.stepDays + 4) * 86400000); }
/** Normalized year phase (0 = 1 Jan, 1 = 31 Dec) at the centre of pentad i */
export function tNorm(i) { return (i * TIME.stepDays + 2.5) / 365; }
/** Is pentad i beyond today's real date (climatological outlook, not analysis)?
 *  A past archive year has NO outlook — every pentad is verified analysis. */
export function isOutlook(i) { return isCurrentYearView() && i > TIME.nowIndex; }
/** 'analysis' | 'now' | 'outlook' — drives every timestamp label in the UI.
 *  In a past archive year everything already happened: all pentads = analysis. */
export function stepPhase(i) {
  if (!isCurrentYearView()) return 'analysis';
  return i < TIME.nowIndex ? 'analysis' : i === TIME.nowIndex ? 'now' : 'outlook';
}

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const MONTHS_FULL = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

/** Pentad index ranges per calendar month — drives the timeline month strip */
export const MONTH_SPANS = (() => {
  const out = MONTHS.map((_, m) => ({ m, i0: -1, i1: -1, n: 0 }));
  for (let i = 0; i < TIME.steps; i++) {
    const m = timeOfStep(i).getUTCMonth();
    if (out[m].i0 < 0) out[m].i0 = i;
    out[m].i1 = i;
    out[m].n++;
  }
  return out.filter(s => s.n > 0);
})();

/** Monsoon seasons of the north Indian Ocean, as month groups (Jan → Dec) */
export const SEASONS = [
  { id: 'ne-a',  label: 'NE Monsoon',           short: 'NE',   regime: 'ne',     m0: 0,  m1: 1 },
  { id: 'spring',label: 'Spring inter-monsoon', short: 'SPR',  regime: 'spring', m0: 2,  m1: 4 },
  { id: 'sw',    label: 'SW Monsoon',           short: 'SW',   regime: 'sw',     m0: 5,  m1: 8 },
  { id: 'fall',  label: 'Fall inter-monsoon',   short: 'FALL', regime: 'fall',   m0: 9,  m1: 10 },
  { id: 'ne-b',  label: 'NE Monsoon',           short: 'NE',   regime: 'ne',     m0: 11, m1: 11 }
];
const SEASON_NAMES = [
  'NE Monsoon', 'NE Monsoon', 'Spring Inter-monsoon', 'Spring Inter-monsoon',
  'Spring Inter-monsoon', 'SW Monsoon', 'SW Monsoon', 'SW Monsoon', 'SW Monsoon',
  'Fall Inter-monsoon', 'Fall Inter-monsoon', 'NE Monsoon'
];
export function seasonOfStep(i) { return SEASON_NAMES[timeOfStep(i).getUTCMonth()]; }
export function monthOfStep(i) { return timeOfStep(i).getUTCMonth(); }

// ---------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------
export const VARIABLES = [
  { id: 'temp',  name: 'Temperature',   chip: 'Temperature', short: 'T',   unit: '°C',       min: 2,    max: 31,  palette: 'thermal', color: '#d98a6a', icon: 'fa-temperature-half', log: false, iso: 20,  isoMin: 2,    isoMax: 30,   isoStep: 0.5,  anom: 3,   fmt: v => v.toFixed(2) },
  { id: 'sal',   name: 'Salinity',      chip: 'Salinity',    short: 'S',   unit: 'PSU',      min: 32,   max: 37,  palette: 'haline',  color: '#6fb894', icon: 'fa-droplet',          log: false, iso: 35,  isoMin: 32.5, isoMax: 36.5, isoStep: 0.1,  anom: 0.8, fmt: v => v.toFixed(3) },
  { id: 'speed', name: 'Current Speed', chip: 'Currents',    short: '|u|', unit: 'm s⁻¹',    min: 0,    max: 0.8, palette: 'speed',   color: '#7fa8cc', icon: 'fa-wind',             log: false, iso: 0.3, isoMin: 0.05, isoMax: 0.7,  isoStep: 0.02, anom: 0.3, fmt: v => v.toFixed(2) },
  { id: 'chl',   name: 'Chlorophyll-a', chip: 'Chlorophyll', short: 'Chl', unit: 'mg m⁻³',   min: 0.01, max: 10,  palette: 'algae',   color: '#9bb562', icon: 'fa-seedling',         log: true,  iso: 0.5, isoMin: 0.05, isoMax: 3,    isoStep: 0.05, anom: 1.2, fmt: v => v < 1 ? v.toFixed(3) : v.toFixed(2) },
  { id: 'oxy',   name: 'Dissolved O₂',  chip: 'Oxygen',      short: 'O₂',  unit: 'µmol kg⁻¹', min: 0,   max: 240, palette: 'oxy',     color: '#a294c9', icon: 'fa-lungs',            log: false, iso: 20,  isoMin: 5,    isoMax: 200,  isoStep: 5,    anom: 40,  fmt: v => v.toFixed(1) }
];
export const VAR_INDEX = Object.fromEntries(VARIABLES.map((v, i) => [v.id, i]));
export const ANOM_PALETTE = 'balance';

const { sqrt } = Math;
const TAU = 6.283185307;
const clamp = (x, a, b) => x < a ? a : x > b ? b : x;

/** Monsoon phase index (calendar-based): +1 mid-July (SW), −1 mid-Jan (NE) */
export function monsoon(t) { return Math.sin(TAU * (t - 0.29)); }
/** Seasonal insolation, hemisphere-aware: +1 = local summer heating */
export function seasonal(lat, t) {
  const sN = Math.cos(TAU * (t - 0.37));
  const sS = Math.cos(TAU * (t - 0.13));
  const w = (() => { const q = clamp((lat + 14) / 24, 0, 1); return q * q * (3 - 2 * q); })();
  return sS + (sN - sS) * w;
}

// ---------------------------------------------------------------------------
// Real-data state — loaded once at boot by loadRealData()
// ---------------------------------------------------------------------------
export const REAL = {
  ready: false,
  meta: null,
  sampler: null,
  atlases: {},        // Float32Array per var (decoded)
  chl: null,          // { data, meta, lut }
  lut: null
};

async function fetchBin(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`fetch ${url}: ${r.status}`);
  return new Int16Array(await r.arrayBuffer());
}

/** Fetch a pre-gzipped asset and inflate it with the native
 *  DecompressionStream (browser AND Cloudflare Workers). Detects the gzip
 *  magic bytes so a server that already inflated the body (Content-Encoding
 *  handling) still works. */
async function fetchGzI8(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`fetch ${url}: ${r.status}`);
  const raw = await r.arrayBuffer();
  const u8 = new Uint8Array(raw);
  if (u8.length > 2 && u8[0] === 0x1f && u8[1] === 0x8b) {
    const ds = new DecompressionStream('gzip');
    const buf = await new Response(new Blob([raw]).stream().pipeThrough(ds)).arrayBuffer();
    return new Int8Array(buf);
  }
  return new Int8Array(raw);   // server inflated it transparently
}

// v3 fast path: per-block int8 atlases, pre-gzipped (≈5 MB total transfer
// instead of 19.5 MB) — decompressed natively, decoded to the exact same
// Float32 layout. Falls back to the v2 int16 atlases automatically.
async function loadV3(base) {
  const mr = await fetch(`${base}/grid_meta_v3.json`);
  if (!mr.ok) throw new Error('v3 meta unavailable');
  if (typeof DecompressionStream === 'undefined') throw new Error('no DecompressionStream');
  const meta = await mr.json();
  const g = meta.grid;
  const names = ['temp', 'sal', 'oxy', 'u', 'v'];
  const bins = await Promise.all([
    ...names.map(n => fetchGzI8(`${base}/${n}.i8.bin.gz`)),
    fetchGzI8(`${base}/chl.i8.bin.gz`)
  ]);
  const bufs = {};
  names.forEach((n, i) => {
    const vm = meta.vars[n];
    bufs[n] = decodeAtlasI8(bins[i], vm.scales, vm.offsets, g.ny, g.nx, g.months, g.nz);
  });
  const cm = meta.chl;
  const chlData = decodeAtlasI8(bins[names.length], cm.scales, cm.offsets, cm.ny, cm.nx, cm.months, 1);
  return { meta, bufs, cm, chlData };
}

async function loadV2(base) {
  const meta = await (await fetch(`${base}/grid_meta.json`)).json();
  const names = ['temp', 'sal', 'oxy', 'u', 'v'];
  const bins = await Promise.all([
    ...names.map(n => fetchBin(`${base}/${n}.bin`)),
    fetchBin(`${base}/chl.bin`)
  ]);
  const bufs = {};
  names.forEach((n, i) => {
    const { scale, offset } = meta.vars[n];
    bufs[n] = decodeAtlas(bins[i], meta.vars[n].scale, meta.vars[n].offset);
  });
  const cm = meta.chl;
  const chlData = decodeAtlas(bins[names.length], cm.scale, cm.offset); // log10 values
  return { meta, bufs, cm, chlData };
}

/**
 * Load the packed real-data atlases + metadata. base = URL prefix of the
 * static data directory (default works for the browser; the Worker passes
 * an absolute URL).
 */
export async function loadRealData(base = '/static/data/real') {
  if (REAL.ready) return REAL;
  let pack;
  try {
    pack = await loadV3(base);
    REAL.encoding = 'i8-blocks+gzip (v3, ~5 MB transfer)';
  } catch (e) {
    pack = await loadV2(base);
    REAL.encoding = 'int16 (v2 fallback)';
  }
  const lut = buildChlLUT();
  REAL.meta = pack.meta;
  REAL.atlases = pack.bufs;
  REAL.chl = { data: pack.chlData, meta: pack.cm, lut };
  REAL.lut = lut;
  REAL.sampler = createSampler(pack.bufs, REAL.chl);
  REAL.ready = true;
  // remember the live/current pack so the time machine can restore it instantly
  _basePack = { meta: REAL.meta, atlases: REAL.atlases, chl: REAL.chl, sampler: REAL.sampler };
  return REAL;
}

// ---------------------------------------------------------------------------
// TIME MACHINE — per-year archive packs (years/<y>/), swapped into REAL in
// place so every consumer (samplers, GLSL textures after rebuild, predict
// engine after cache reset) reads the selected year's genuine data.
// ---------------------------------------------------------------------------
let _basePack = null;                 // the live/current pack (from loadRealData)
const _yearPacks = new Map();         // year -> decoded pack (in-memory cache)
const _yearLoading = new Map();       // year -> in-flight promise (de-dupe)
export const YEARS = {
  list: null,        // staged archive years (index.json `years[]`)
  coverage: null     // { minYear, maxYear } — full range the pipeline supports
};

/** True if `year` has a staged (downloadable) archive pack. */
export function yearStaged(year) {
  return !!(YEARS.list && YEARS.list.some(e => (e.year ?? e) === year));
}

/** Fetch the list of archive years. Cached, but `force` re-fetches so years
 *  staged AFTER boot (the pipeline publishes incrementally) appear without a
 *  reload — the dropdown forces a refresh every time it opens. */
export async function loadYearsIndex(base = '/static/data/real', force = false) {
  if (YEARS.list && !force) return YEARS.list;
  try {
    const r = await fetch(`${base}/years/index.json`, force ? { cache: 'no-cache' } : undefined);
    if (r.ok) {
      const idx = await r.json();
      const list = idx.years || [];
      if (list.length || !YEARS.list) YEARS.list = list; // never regress to empty on a blip
      if (idx.coverage) YEARS.coverage = idx.coverage;
    } else if (!YEARS.list) YEARS.list = [];
  } catch { if (!YEARS.list) YEARS.list = []; }
  return YEARS.list;
}

/** Speculatively warm a year pack (fields + fleet JSON) into the in-memory
 *  cache so the actual switch lands instantly. Fire-and-forget, de-duped by
 *  getYearPack's own in-flight map; errors are swallowed (a prefetch must
 *  never surface a toast). Used on dropdown-item hover and for neighbours
 *  of the current archive year. */
export function prefetchYear(year, base = '/static/data/real') {
  if (year == null || year === TIME.year || _yearPacks.has(year)) return;
  if (!yearStaged(year)) return;                    // nothing staged to fetch
  getYearPack(year, base).catch(() => {});
  fetch(`${base}/years/${year}/observations.json`).catch(() => {}); // warm HTTP cache
}

async function fetchYearPack(year, base) {
  const yb = `${base}/years/${year}`;
  const mr = await fetch(`${yb}/grid_meta_v3.json`);
  if (!mr.ok) throw new Error(`year ${year}: archive pack unavailable (${mr.status})`);
  const meta = await mr.json();
  const g = meta.grid;
  const names = ['temp', 'sal', 'u', 'v'];   // year packs carry no oxy atlas
  const bins = await Promise.all([
    ...names.map(n => fetchGzI8(`${yb}/${n}.i8.bin.gz`)),
    fetchGzI8(`${yb}/chl.i8.bin.gz`)
  ]);
  const bufs = {};
  names.forEach((n, i) => {
    const vm = meta.vars[n];
    bufs[n] = decodeAtlasI8(bins[i], vm.scales, vm.offsets, g.ny, g.nx, g.months, g.nz);
  });
  // Dissolved O2: no per-year gridded product exists at this resolution —
  // reuse the WOA23 climatology buffer verbatim (provenance in the year meta
  // says so honestly; the UI labels O2 as climatology in archive years).
  bufs.oxy = _basePack.atlases.oxy;
  meta.vars.oxy = _basePack.meta.vars.oxy;
  const cm = meta.chl;
  const chlData = decodeAtlasI8(bins[names.length], cm.scales, cm.offsets, cm.ny, cm.nx, cm.months, 1);
  const chl = { data: chlData, meta: cm, lut: REAL.lut };
  return { meta, atlases: bufs, chl, sampler: createSampler(bufs, chl) };
}

function applyPack(p) {
  REAL.meta = p.meta;
  REAL.atlases = p.atlases;
  REAL.chl = p.chl;
  REAL.sampler = p.sampler;
}

/**
 * Switch every field sampler to the genuine data of `year`.
 * Passing the current wall-clock year (or null) restores the live pack.
 * Decoded packs are cached in memory — revisiting a year is instant.
 * NOTE: callers must afterwards rebuild GPU textures (Fields.rebuildDataTextures)
 * and invalidate field-derived caches (predict.invalidateFieldCaches).
 */
export async function loadYearData(year, base = '/static/data/real') {
  if (!REAL.ready) throw new Error('loadYearData: call loadRealData() first');
  if (year == null || year === TIME.year) {
    applyPack(_basePack);
    setViewYear(TIME.year);
    return REAL;
  }
  const pack = await getYearPack(year, base);
  applyPack(pack);
  setViewYear(year);
  return REAL;
}

/**
 * Fetch + decode a year pack WITHOUT touching the global samplers — safe for
 * concurrent server-side use (the API Worker serves many years at once, so it
 * samples pack.sampler directly instead of swapping REAL). Cached like
 * loadYearData; both share the same Map so the browser pays once.
 */
export async function getYearPack(year, base = '/static/data/real') {
  if (!REAL.ready) throw new Error('getYearPack: call loadRealData() first');
  if (year == null || year === TIME.year) return _basePack;
  let pack = _yearPacks.get(year);
  if (!pack) {
    let p = _yearLoading.get(year);
    if (!p) {
      p = fetchYearPack(year, base).finally(() => _yearLoading.delete(year));
      _yearLoading.set(year, p);
    }
    pack = await p;
    _yearPacks.set(year, pack);
  }
  return pack;
}

const need = () => {
  if (!REAL.ready) throw new Error('ocean-model: real data not loaded — call loadRealData() first');
  return REAL.sampler;
};

// ---------------------------------------------------------------------------
// Samplers (same signatures as before — now backed by real datasets)
// ---------------------------------------------------------------------------
export function sstF(lon, lat, t) { return need().temp(lon, lat, 0, t); }
export function mldF(lon, lat, t) { return need().mld(lon, lat, t); }
export function tempF(lon, lat, d, t) { return need().temp(lon, lat, d, t); }
export function salF(lon, lat, d, t) { return need().sal(lon, lat, d, t); }
export function currentF(lon, lat, d, t) { return need().current(lon, lat, d, t); }
export function speedF(lon, lat, d, t) { return need().speed(lon, lat, d, t); }
export function chlF(lon, lat, d, t /*, bathy */) { return need().chl(lon, lat, d, t); }
export function oxyF(lon, lat, d, t) { return need().oxy(lon, lat, d, t); }

export function fieldValue(varId, lon, lat, d, t /*, bathy */) {
  return need().value(varId, lon, lat, d, t);
}
/** Annual mean at a point (block 12 of the atlas — true 12-month mean) */
export const ANOM_SAMPLES = 12;
export function fieldMean(varId, lon, lat, d /*, bathy */) {
  return need().annual(varId, lon, lat, d);
}
/** Departure from the annual mean — the "anomaly" view */
export function fieldAnomaly(varId, lon, lat, d, t /*, bathy */) {
  return need().anomaly(varId, lon, lat, d, t);
}
export function fieldSampleJS(varId, lon, lat, d, t, bathy, anomaly) {
  const s = need();
  return anomaly ? s.anomaly(varId, lon, lat, d, t) : s.value(varId, lon, lat, d, t);
}

// Potential density anomaly σθ (kg/m³) — simplified UNESCO EOS-80 at p=0
export function sigmaTheta(S, T) {
  const rw = 999.842594 + T * (6.793952e-2 + T * (-9.095290e-3 + T * (1.001685e-4 + T * (-1.120083e-6 + T * 6.536332e-9))));
  const A = 0.824493 + T * (-4.0899e-3 + T * (7.6438e-5 + T * (-8.2467e-7 + T * 5.3875e-9)));
  const B = -5.72466e-3 + T * (1.0227e-4 - T * 1.6546e-6);
  const C = 4.8314e-4;
  return rw + A * S + B * S * sqrt(S) + C * S * S - 1000;
}

// GLSL chunk (real-data atlas sampling) — re-exported from grid-core
export const FIELD_GLSL = CORE_GLSL;
export { GRID, DEPTHS, LUT_N };

// world <-> geographic helpers -----------------------------------------------
export function toWorld(lon, lat) { return [lon - DOMAIN.cx, -(lat - DOMAIN.cz)]; }
export function toGeo(x, z) { return [x + DOMAIN.cx, -z + DOMAIN.cz]; }
export function depthToY(d, ve) { return -(d / 1000) * ve; }
export function yToDepth(y, ve) { return -y * 1000 / ve; }

export function normValueJS(variable, v) {
  if (variable.userLog ?? variable.log) {
    const lmin = Math.log(Math.max(variable.userMin ?? variable.min, 1e-4));
    const lmax = Math.log(Math.max(variable.userMax ?? variable.max, 1e-3));
    return clamp((Math.log(Math.max(v, 1e-4)) - lmin) / (lmax - lmin), 0, 1);
  }
  const mn = variable.userMin ?? variable.min, mx = variable.userMax ?? variable.max;
  return clamp((v - mn) / (mx - mn), 0, 1);
}
