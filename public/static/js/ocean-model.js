// ============================================================================
// VARUNA — Numerical Ocean Model emulation layer
// Mimics an INCOIS-GODAS / HYCOM style **annual climatology** for the Indian
// Ocean: 73 pentads (5-day means) covering a full calendar year, so the whole
// monsoon cycle — reversal of the Somali Current, the Great Whirl, Wyrtki
// jets, upwelling blooms, winter convection — can be played end to end.
//
// Fields are analytic (oceanographically structured) so the frontend runs
// fully standalone; in production this module is swapped for the
// NetCDF/OPeNDAP ingestion service (xarray backend) with an identical API.
// The JS and GLSL implementations are kept strictly in sync.
// ============================================================================

export const DOMAIN = {
  lon0: 38, lon1: 112, lat0: -28, lat1: 30,
  depthMax: 5500,
  cx: 75, cz: 1               // world-space centering
};

// ---------------------------------------------------------------------------
// TIME — one full climatological year, 73 pentads (5-day means)
// ---------------------------------------------------------------------------
export const TIME = {
  steps: 73,
  stepDays: 5,
  year: 2026,
  start: Date.UTC(2026, 0, 1),
  nowIndex: 47                 // late August (day 235) — the analysis pentad
};
export function timeOfStep(i) { return new Date(TIME.start + i * TIME.stepDays * 86400000); }
export function endOfStep(i) { return new Date(TIME.start + (i * TIME.stepDays + 4) * 86400000); }
/** Normalized year phase (0 = 1 Jan, 1 = 31 Dec) at the centre of pentad i */
export function tNorm(i) { return (i * TIME.stepDays + 2.5) / 365; }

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
  { id: 'speed', name: 'Current Speed', chip: 'Currents',    short: '|u|', unit: 'm s⁻¹',    min: 0,    max: 1.8, palette: 'speed',   color: '#7fa8cc', icon: 'fa-wind',             log: false, iso: 0.5, isoMin: 0.1,  isoMax: 1.4,  isoStep: 0.05, anom: 0.5, fmt: v => v.toFixed(2) },
  { id: 'chl',   name: 'Chlorophyll-a', chip: 'Chlorophyll', short: 'Chl', unit: 'mg m⁻³',   min: 0.01, max: 10,  palette: 'algae',   color: '#9bb562', icon: 'fa-seedling',         log: true,  iso: 0.5, isoMin: 0.05, isoMax: 3,    isoStep: 0.05, anom: 1.2, fmt: v => v < 1 ? v.toFixed(3) : v.toFixed(2) },
  { id: 'oxy',   name: 'Dissolved O₂',  chip: 'Oxygen',      short: 'O₂',  unit: 'µmol kg⁻¹', min: 0,   max: 240, palette: 'oxy',     color: '#a294c9', icon: 'fa-lungs',            log: false, iso: 20,  isoMin: 5,    isoMax: 200,  isoStep: 5,    anom: 40,  fmt: v => v.toFixed(1) }
];
export const VAR_INDEX = Object.fromEntries(VARIABLES.map((v, i) => [v.id, i]));
export const ANOM_PALETTE = 'balance';

// ---------------------------------------------------------------------------
// JS implementation
// ---------------------------------------------------------------------------
const { exp, sin, cos, pow, sqrt, max, min, abs, tanh } = Math;
const TAU = 6.283185307;
const clamp = (x, a, b) => x < a ? a : x > b ? b : x;
const g2 = (x, y, cx, cy, sx, sy) => exp(-((x - cx) * (x - cx) / sx + (y - cy) * (y - cy) / sy));
const sstep = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };

/**
 * Monsoon index: +1 at the peak of the SW (summer) monsoon in mid-July,
 * −1 at the peak of the NE (winter) monsoon in mid-January, 0 at the two
 * inter-monsoon transitions (mid-April, mid-October).
 */
export function monsoon(t) { return sin(TAU * (t - 0.29)); }
/** Seasonal insolation, hemisphere-aware: +1 = local summer heating */
export function seasonal(lat, t) {
  const sN = cos(TAU * (t - 0.37));    // north Indian Ocean peaks pre-monsoon (May)
  const sS = cos(TAU * (t - 0.13));    // southern hemisphere peaks Feb–Mar
  const w = sstep(-14, 10, lat);
  return sS + (sN - sS) * w;
}
/** Sharp twin peaks at the inter-monsoon transitions (May & November) */
function transitionPeak(t) { return pow(max(0, cos(2 * TAU * (t - 0.36))), 4); }

function eddy(lon, lat, t) {
  return sin(lon * 0.35 + sin(lat * 0.30) * 2.2 + t * TAU) *
         cos(lat * 0.42 - sin(lon * 0.25) * 1.3 - t * 4.398 + 1.7);
}
function eddy2(lon, lat, t) {
  return sin(lon * 0.22 - t * 4.0 + 2.0) * cos(lat * 0.27 + t * 3.0 - lon * 0.06);
}

// ---- sea-surface temperature ------------------------------------------------
export function sstF(lon, lat, t) {
  const mon = monsoon(t);
  const sw = clamp(mon, 0, 1), ne = clamp(-mon, 0, 1);
  let s = 28.35 + 1.10 * seasonal(lat, t);
  // subtropical cooling towards the south
  s -= 0.085 * pow(max(0, -lat - 4), 1.45);
  // SW monsoon upwelling — Somali & Oman coasts, Kerala shelf
  s -= (5.7 * g2(lon, lat, 51.5, 9, 45, 60) + 3.5 * g2(lon, lat, 58.5, 19, 55, 34)
      + 1.5 * g2(lon, lat, 75.5, 9, 14, 30)) * sw;
  // NE monsoon: dry continental air cools the northern basins
  s -= (3.3 * g2(lon, lat, 64, 22, 150, 60) + 1.9 * g2(lon, lat, 89, 20, 110, 45)) * ne;
  // Bay of Bengal fresh-capped warm pool
  s += 0.60 * g2(lon, lat, 88, 13, 90, 50);
  // pre-monsoon (Apr–May) basin-wide warm pool
  s += 1.30 * g2(lon, lat, 78, 8, 520, 240) * clamp(cos(TAU * (t - 0.34)), 0, 1);
  s += 0.40 * eddy(lon, lat, t);
  return s;
}

// ---- mixed-layer depth ------------------------------------------------------
export function mldF(lon, lat, t) {
  const mon = monsoon(t);
  const sw = clamp(mon, 0, 1), ne = clamp(-mon, 0, 1);
  return 21
    + 48 * sw * g2(lon, lat, 62, 12, 420, 240)          // SW monsoon wind mixing
    + 31 * ne * g2(lon, lat, 64, 21, 190, 70)           // winter convection, N Arabian Sea
    + 13 * sw * g2(lon, lat, 88, 13, 220, 130)
    + 16 * exp(-(lat + 13) * (lat + 13) / 320) * clamp(-seasonal(lat, t), 0, 1)
    + 9 * clamp(eddy2(lon, lat, t), 0, 1);
}
function thermoScale(lon, lat, t) {
  return 102 + 58 * exp(-lat * lat / 350) + 16 * eddy2(lon, lat, t) + 12 * monsoon(t) * exp(-(lat - 10) * (lat - 10) / 300);
}

export function tempF(lon, lat, d, t) {
  const sst = sstF(lon, lat, t);
  const deff = max(0, d - mldF(lon, lat, t));
  const th = thermoScale(lon, lat, t);
  return 1.15 + (sst - 1.15) * (0.74 * exp(-deff / th) + 0.26 * exp(-deff / 1150));
}

// ---- salinity ---------------------------------------------------------------
export function salF(lon, lat, d, t) {
  const mon = monsoon(t);
  const asW = g2(lon, lat, 63, 17, 140, 110);
  const bobW = clamp(g2(lon, lat, 89, 16, 85, 60) + 0.7 * g2(lon, lat, 97, 9, 70, 70), 0, 1);
  // Bay of Bengal freshening peaks after the monsoon (Sep–Nov river discharge)
  const flood = 0.55 + 0.45 * cos(TAU * (t - 0.78));
  // Arabian Sea salinity maximum builds through the dry NE monsoon
  const dry = 0.60 + 0.40 * clamp(-mon, 0, 1);
  const sss = 35.10 + 1.40 * asW * dry - 3.20 * bobW * flood
            - 0.012 * max(0, -lat - 5) + 0.10 * eddy(lon, lat, t);
  const halo = 400 + (70 - 400) * bobW;
  return 34.73 + (sss - 34.73) * exp(-d / halo)
       + 0.55 * asW * exp(-(d - 125) * (d - 125) / 14000);
}

// ---- currents (full monsoon reversal) ---------------------------------------
export function currentF(lon, lat, d, t) {
  const mon = monsoon(t);
  const sw = clamp(mon, 0, 1), ne = clamp(-mon, 0, 1);
  const jet = transitionPeak(t);
  let u = 0, v = 0, g, dx, dy;

  // Somali Current — NE-ward jet in the SW monsoon, reversed SW-ward in the NE monsoon
  g = g2(lon, lat, 45, 1, 18, 40);   u += (0.95 * sw - 0.42 * ne) * g; v += (1.15 * sw - 0.52 * ne) * g;
  g = g2(lon, lat, 51, 7, 25, 30);   u += (1.35 * sw - 0.48 * ne) * g; v += (0.75 * sw - 0.32 * ne) * g;
  // Great Whirl — anticyclonic gyre that exists only during the SW monsoon
  dx = lon - 53.5; dy = lat - 8.5; g = exp(-(dx * dx + dy * dy) / 14) * sw;
  u += 0.60 * dy * g; v -= 0.60 * dx * g;
  // Summer / Winter Monsoon Current south of India (eastward ⇄ westward)
  g = exp(-(lat - 6) * (lat - 6) / 70) * exp(-(lon - 79) * (lon - 79) / 700);
  u += (0.58 * sw - 0.52 * ne) * g;
  // SW monsoon drift across the Arabian Sea
  u += 0.42 * sw * exp(-(lat - 9) * (lat - 9) / 60) * exp(-(lon - 66) * (lon - 66) / 250);
  // West India Coastal Current — poleward in winter, equatorward in summer
  g = g2(lon, lat, 71.5, 14, 11, 90); v += (0.36 * ne - 0.30 * sw) * g;
  // East India Coastal Current — northeastward in spring, reversed in autumn
  g = g2(lon, lat, 82.5, 15, 11, 80); v += 0.42 * sin(TAU * (t - 0.16)) * g;
  // Wyrtki Jets — strong eastward equatorial jets at both transitions
  u += 0.85 * jet * exp(-lat * lat / 9) * exp(-(lon - 78) * (lon - 78) / 1400);
  // South Equatorial Current — persistent westward flow
  u -= 0.55 * exp(-(lat + 14) * (lat + 14) / 40);
  // East African Coastal Current — always northward
  g = g2(lon, lat, 41.5, -8, 8, 120); v += 0.50 * g; u += 0.12 * g;
  // Bay of Bengal gyre — cyclonic in summer, anticyclonic in winter
  dx = lon - 87; dy = lat - 11; g = exp(-(dx * dx + dy * dy) / 70) * (0.11 + 0.09 * mon);
  u += -1.5 * dy * g * 0.1; v += 1.5 * dx * g * 0.1;
  // mesoscale eddy field
  u += 0.26 * sin(lat * 0.55 + lon * 0.2 + t * TAU) * cos(lon * 0.33 - t * 4.0);
  v += 0.26 * cos(lat * 0.5 - lon * 0.27 + 2.0 + t * 5.0) * sin(lon * 0.4 + t * 3.0);

  const fac = exp(-d / 260) + 0.06 * exp(-d / 1200);
  u *= fac; v *= fac;
  // Equatorial Undercurrent — core near 90 m, strongest in Feb–Apr
  u += 0.34 * (0.55 + 0.45 * cos(TAU * (t - 0.20))) * exp(-lat * lat / 6) * exp(-(d - 90) * (d - 90) / 6000);
  return [u, v];
}
export function speedF(lon, lat, d, t) { const [u, v] = currentF(lon, lat, d, t); return sqrt(u * u + v * v); }

// ---- chlorophyll (seasonal blooms) -----------------------------------------
export function chlF(lon, lat, d, t, bathy) {
  const mon = monsoon(t);
  const sw = clamp(mon, 0, 1), ne = clamp(-mon, 0, 1);
  // SW monsoon upwelling blooms: Somalia, Oman, Kerala
  const upw = (2.6 * g2(lon, lat, 51.5, 9, 45, 60) + 1.9 * g2(lon, lat, 58.5, 19, 55, 34)
             + 0.9 * g2(lon, lat, 75.5, 9, 14, 30)) * sw;
  // NE monsoon convective bloom of the northern Arabian Sea (Jan–Feb)
  const winter = 1.5 * g2(lon, lat, 64, 21, 190, 65) * ne;
  const coast = bathy !== undefined ? exp(-max(0, -bathy) / 350) : 0;
  const chlS = 0.07 + upw + winter + 1.1 * coast
    + 1.4 * g2(lon, lat, 90, 19.5, 60, 18) * (0.6 + 0.4 * clamp(cos(TAU * (t - 0.72)), 0, 1))
    + 0.15 * max(0, eddy(lon, lat, t));
  const dcm = 55 + 30 * (1 - clamp(chlS, 0, 1));
  return max(0.01, chlS * exp(-d / 35) + (0.32 + 0.4 * min(chlS, 1.4)) * exp(-(d - dcm) * (d - dcm) / 2600) * exp(-d / 600));
}

// ---- dissolved oxygen ------------------------------------------------------
export function oxyF(lon, lat, d, t) {
  const mon = monsoon(t);
  const omz = clamp(0.9 * g2(lon, lat, 65, 17, 220, 130) + 0.78 * g2(lon, lat, 88, 15, 160, 90), 0, 1);
  const vent = 1.0 + 0.06 * clamp(-mon, 0, 1);      // winter mixing ventilates the surface layer
  const o = 208 * vent * exp(-pow(d / 95, 1.25)) + 155 * (1 - exp(-d / 2200))
          - 172 * omz * (1 + 0.07 * clamp(mon, 0, 1)) * exp(-pow((d - 480) / 430, 2));
  return clamp(o, 2, 235);
}

export function fieldValue(varId, lon, lat, d, t, bathy) {
  switch (varId) {
    case 'temp': return tempF(lon, lat, d, t);
    case 'sal': return salF(lon, lat, d, t);
    case 'speed': return speedF(lon, lat, d, t);
    case 'chl': return chlF(lon, lat, d, t, bathy);
    case 'oxy': return oxyF(lon, lat, d, t);
  }
  return 0;
}

/** Annual mean of a field at a point — 6-phase quadrature (mirrors the GLSL) */
export const ANOM_SAMPLES = 6;
export function fieldMean(varId, lon, lat, d, bathy) {
  let s = 0;
  for (let i = 0; i < ANOM_SAMPLES; i++) s += fieldValue(varId, lon, lat, d, (i + 0.5) / ANOM_SAMPLES, bathy);
  return s / ANOM_SAMPLES;
}
/** Departure from the annual mean — the "anomaly" view */
export function fieldAnomaly(varId, lon, lat, d, t, bathy) {
  return fieldValue(varId, lon, lat, d, t, bathy) - fieldMean(varId, lon, lat, d, bathy);
}
export function fieldSampleJS(varId, lon, lat, d, t, bathy, anomaly) {
  return anomaly ? fieldAnomaly(varId, lon, lat, d, t, bathy) : fieldValue(varId, lon, lat, d, t, bathy);
}

// Potential density anomaly σθ (kg/m³) — simplified UNESCO EOS-80 at p=0
export function sigmaTheta(S, T) {
  const rw = 999.842594 + T * (6.793952e-2 + T * (-9.095290e-3 + T * (1.001685e-4 + T * (-1.120083e-6 + T * 6.536332e-9))));
  const A = 0.824493 + T * (-4.0899e-3 + T * (7.6438e-5 + T * (-8.2467e-7 + T * 5.3875e-9)));
  const B = -5.72466e-3 + T * (1.0227e-4 - T * 1.6546e-6);
  const C = 4.8314e-4;
  return rw + A * S + B * S * sqrt(S) + C * S * S - 1000;
}

// ---------------------------------------------------------------------------
// GLSL implementation (identical formulation) — shared shader chunk
// uBathy: R32F texture of seafloor elevation (m, negative = ocean depth)
// ---------------------------------------------------------------------------
export const FIELD_GLSL = /* glsl */`
uniform sampler2D uBathy;
uniform sampler2D uCmap;
uniform float uTimeN;      // normalized year phase 0..1
uniform int   uVarId;      // 0 temp 1 sal 2 speed 3 chl 4 oxy
uniform vec2  uRange;      // colormap min/max
uniform float uLogScale;   // 1 = log
uniform float uAnomaly;    // 1 = show departure from the annual mean

const float TAU = 6.283185307;
const vec2 LL0 = vec2(38.0, -28.0);
const vec2 LLS = vec2(74.0, 58.0);

float bathyAt(vec2 ll) {
  vec2 uv = (ll - LL0) / LLS;
  return texture2D(uBathy, uv).r;
}
float g2f(vec2 p, vec2 c, vec2 s) { vec2 d = p - c; return exp(-(d.x*d.x/s.x + d.y*d.y/s.y)); }

float monsoonF(float t) { return sin(TAU * (t - 0.29)); }
float seasonalF(float lat, float t) {
  float sN = cos(TAU * (t - 0.37));
  float sS = cos(TAU * (t - 0.13));
  return mix(sS, sN, smoothstep(-14.0, 10.0, lat));
}
float transitionPeakF(float t) { return pow(max(0.0, cos(2.0 * TAU * (t - 0.36))), 4.0); }

float eddyF(vec2 ll, float t) {
  return sin(ll.x*0.35 + sin(ll.y*0.30)*2.2 + t*TAU) *
         cos(ll.y*0.42 - sin(ll.x*0.25)*1.3 - t*4.398 + 1.7);
}
float eddy2F(vec2 ll, float t) {
  return sin(ll.x*0.22 - t*4.0 + 2.0) * cos(ll.y*0.27 + t*3.0 - ll.x*0.06);
}

float sstFn(vec2 ll, float t) {
  float mon = monsoonF(t);
  float sw = clamp(mon, 0.0, 1.0);
  float ne = clamp(-mon, 0.0, 1.0);
  float s = 28.35 + 1.10 * seasonalF(ll.y, t);
  s -= 0.085 * pow(max(0.0, -ll.y - 4.0), 1.45);
  s -= (5.7*g2f(ll, vec2(51.5, 9.0), vec2(45.0, 60.0))
      + 3.5*g2f(ll, vec2(58.5, 19.0), vec2(55.0, 34.0))
      + 1.5*g2f(ll, vec2(75.5, 9.0), vec2(14.0, 30.0))) * sw;
  s -= (3.3*g2f(ll, vec2(64.0, 22.0), vec2(150.0, 60.0))
      + 1.9*g2f(ll, vec2(89.0, 20.0), vec2(110.0, 45.0))) * ne;
  s += 0.60*g2f(ll, vec2(88.0, 13.0), vec2(90.0, 50.0));
  s += 1.30*g2f(ll, vec2(78.0, 8.0), vec2(520.0, 240.0)) * clamp(cos(TAU*(t - 0.34)), 0.0, 1.0);
  s += 0.40*eddyF(ll, t);
  return s;
}
float mldFn(vec2 ll, float t) {
  float mon = monsoonF(t);
  float sw = clamp(mon, 0.0, 1.0);
  float ne = clamp(-mon, 0.0, 1.0);
  return 21.0
    + 48.0*sw*g2f(ll, vec2(62.0, 12.0), vec2(420.0, 240.0))
    + 31.0*ne*g2f(ll, vec2(64.0, 21.0), vec2(190.0, 70.0))
    + 13.0*sw*g2f(ll, vec2(88.0, 13.0), vec2(220.0, 130.0))
    + 16.0*exp(-pow(ll.y + 13.0, 2.0)/320.0)*clamp(-seasonalF(ll.y, t), 0.0, 1.0)
    + 9.0*clamp(eddy2F(ll, t), 0.0, 1.0);
}
float tempFn(vec2 ll, float d, float t) {
  float sst = sstFn(ll, t);
  float mld = mldFn(ll, t);
  float th  = 102.0 + 58.0*exp(-ll.y*ll.y/350.0) + 16.0*eddy2F(ll, t)
            + 12.0*monsoonF(t)*exp(-pow(ll.y-10.0, 2.0)/300.0);
  float de  = max(0.0, d - mld);
  return 1.15 + (sst - 1.15)*(0.74*exp(-de/th) + 0.26*exp(-de/1150.0));
}
float salFn(vec2 ll, float d, float t) {
  float mon = monsoonF(t);
  float asW = g2f(ll, vec2(63.0, 17.0), vec2(140.0, 110.0));
  float bobW = clamp(g2f(ll, vec2(89.0, 16.0), vec2(85.0, 60.0)) + 0.7*g2f(ll, vec2(97.0, 9.0), vec2(70.0, 70.0)), 0.0, 1.0);
  float flood = 0.55 + 0.45*cos(TAU*(t - 0.78));
  float dry = 0.60 + 0.40*clamp(-mon, 0.0, 1.0);
  float sss = 35.10 + 1.40*asW*dry - 3.20*bobW*flood - 0.012*max(0.0, -ll.y - 5.0) + 0.10*eddyF(ll, t);
  float halo = mix(400.0, 70.0, bobW);
  return 34.73 + (sss - 34.73)*exp(-d/halo) + 0.55*asW*exp(-pow(d - 125.0, 2.0)/14000.0);
}
vec2 curFn(vec2 ll, float d, float t) {
  float mon = monsoonF(t);
  float sw = clamp(mon, 0.0, 1.0);
  float ne = clamp(-mon, 0.0, 1.0);
  float jet = transitionPeakF(t);
  float u = 0.0; float v = 0.0; float g;

  g = g2f(ll, vec2(45.0, 1.0), vec2(18.0, 40.0));  u += (0.95*sw - 0.42*ne)*g; v += (1.15*sw - 0.52*ne)*g;
  g = g2f(ll, vec2(51.0, 7.0), vec2(25.0, 30.0));  u += (1.35*sw - 0.48*ne)*g; v += (0.75*sw - 0.32*ne)*g;
  vec2 dgw = ll - vec2(53.5, 8.5); g = exp(-dot(dgw, dgw)/14.0)*sw;
  u += 0.60*dgw.y*g; v -= 0.60*dgw.x*g;
  g = exp(-pow(ll.y - 6.0, 2.0)/70.0)*exp(-pow(ll.x - 79.0, 2.0)/700.0);
  u += (0.58*sw - 0.52*ne)*g;
  u += 0.42*sw*exp(-pow(ll.y - 9.0, 2.0)/60.0)*exp(-pow(ll.x - 66.0, 2.0)/250.0);
  g = g2f(ll, vec2(71.5, 14.0), vec2(11.0, 90.0)); v += (0.36*ne - 0.30*sw)*g;
  g = g2f(ll, vec2(82.5, 15.0), vec2(11.0, 80.0)); v += 0.42*sin(TAU*(t - 0.16))*g;
  u += 0.85*jet*exp(-ll.y*ll.y/9.0)*exp(-pow(ll.x - 78.0, 2.0)/1400.0);
  u -= 0.55*exp(-pow(ll.y + 14.0, 2.0)/40.0);
  g = g2f(ll, vec2(41.5, -8.0), vec2(8.0, 120.0)); v += 0.50*g; u += 0.12*g;
  vec2 db = ll - vec2(87.0, 11.0); g = exp(-dot(db, db)/70.0)*(0.11 + 0.09*mon);
  u += -0.15*db.y*g; v += 0.15*db.x*g;
  u += 0.26*sin(ll.y*0.55 + ll.x*0.2 + t*TAU)*cos(ll.x*0.33 - t*4.0);
  v += 0.26*cos(ll.y*0.5 - ll.x*0.27 + 2.0 + t*5.0)*sin(ll.x*0.4 + t*3.0);

  float fac = exp(-d/260.0) + 0.06*exp(-d/1200.0);
  u *= fac; v *= fac;
  u += 0.34*(0.55 + 0.45*cos(TAU*(t - 0.20)))*exp(-ll.y*ll.y/6.0)*exp(-pow(d - 90.0, 2.0)/6000.0);
  return vec2(u, v);
}
float chlFn(vec2 ll, float d, float t) {
  float mon = monsoonF(t);
  float sw = clamp(mon, 0.0, 1.0);
  float ne = clamp(-mon, 0.0, 1.0);
  float upw = (2.6*g2f(ll, vec2(51.5, 9.0), vec2(45.0, 60.0))
             + 1.9*g2f(ll, vec2(58.5, 19.0), vec2(55.0, 34.0))
             + 0.9*g2f(ll, vec2(75.5, 9.0), vec2(14.0, 30.0))) * sw;
  float winter = 1.5*g2f(ll, vec2(64.0, 21.0), vec2(190.0, 65.0)) * ne;
  float b = bathyAt(ll);
  float coast = exp(-max(0.0, -b)/350.0);
  float chlS = 0.07 + upw + winter + 1.1*coast
    + 1.4*g2f(ll, vec2(90.0, 19.5), vec2(60.0, 18.0))*(0.6 + 0.4*clamp(cos(TAU*(t - 0.72)), 0.0, 1.0))
    + 0.15*max(0.0, eddyF(ll, t));
  float dcm = 55.0 + 30.0*(1.0 - clamp(chlS, 0.0, 1.0));
  return max(0.01, chlS*exp(-d/35.0) + (0.32 + 0.4*min(chlS, 1.4))*exp(-pow(d - dcm, 2.0)/2600.0)*exp(-d/600.0));
}
float oxyFn(vec2 ll, float d, float t) {
  float mon = monsoonF(t);
  float omz = clamp(0.9*g2f(ll, vec2(65.0, 17.0), vec2(220.0, 130.0)) + 0.78*g2f(ll, vec2(88.0, 15.0), vec2(160.0, 90.0)), 0.0, 1.0);
  float vent = 1.0 + 0.06*clamp(-mon, 0.0, 1.0);
  float o = 208.0*vent*exp(-pow(d/95.0, 1.25)) + 155.0*(1.0 - exp(-d/2200.0))
          - 172.0*omz*(1.0 + 0.07*clamp(mon, 0.0, 1.0))*exp(-pow((d - 480.0)/430.0, 2.0));
  return clamp(o, 2.0, 235.0);
}
float fieldFn(vec2 ll, float d, float t) {
  if (uVarId == 0) return tempFn(ll, d, t);
  if (uVarId == 1) return salFn(ll, d, t);
  if (uVarId == 2) return length(curFn(ll, d, t));
  if (uVarId == 3) return chlFn(ll, d, t);
  return oxyFn(ll, d, t);
}
/** Field sample honouring the anomaly toggle (6-phase annual mean) */
float fieldSample(vec2 ll, float d, float t) {
  float v = fieldFn(ll, d, t);
  if (uAnomaly > 0.5) {
    float m = 0.0;
    for (int i = 0; i < 6; i++) m += fieldFn(ll, d, (float(i) + 0.5) / 6.0);
    v -= m / 6.0;
  }
  return v;
}
float normValue(float v) {
  if (uLogScale > 0.5) {
    float lmin = log(max(uRange.x, 1e-4)); float lmax = log(max(uRange.y, 1e-3));
    return clamp((log(max(v, 1e-4)) - lmin) / (lmax - lmin), 0.0, 1.0);
  }
  return clamp((v - uRange.x) / (uRange.y - uRange.x), 0.0, 1.0);
}
vec3 cmapColor(float v) { return texture2D(uCmap, vec2(normValue(v), 0.5)).rgb; }
`;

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
