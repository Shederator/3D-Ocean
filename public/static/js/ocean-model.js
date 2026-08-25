// ============================================================================
// VARUNA — Numerical Ocean Model emulation layer
// Mimics an INCOIS-GODAS / HYCOM style 10-day analysis+forecast for the
// Indian Ocean. Fields are analytic (oceanographically structured) so the
// frontend runs fully standalone; in production this module is swapped for
// the NetCDF/OPeNDAP ingestion service (xarray backend) with identical API.
// JS + GLSL implementations are kept strictly in sync.
// ============================================================================

export const DOMAIN = {
  lon0: 38, lon1: 112, lat0: -28, lat1: 30,
  depthMax: 5500,
  cx: 75, cz: 1               // world-space centering
};

export const TIME = {
  // Cycle base 06Z: with the solar model driving the lighting, the analysis
  // time t0 (index 20) then falls at 06Z ≈ late morning over the Indian Ocean,
  // so the app opens on a sunlit domain rather than mid-night.
  steps: 41, stepHours: 6, nowIndex: 20,
  start: Date.UTC(2026, 7, 19, 6, 0, 0)   // 2026-08-19 06Z .. 2026-08-29 06Z
};
export function timeOfStep(i) { return new Date(TIME.start + i * TIME.stepHours * 3600 * 1000); }
export function tNorm(i) { return i / (TIME.steps - 1); }

export const VARIABLES = [
  { id: 'temp',  name: 'Temperature',    short: 'T',   unit: '°C',      min: 2,    max: 31,  palette: 'thermal', color: '#fb7185', icon: 'fa-temperature-half', log: false, iso: 20,  isoMin: 2,   isoMax: 30,  isoStep: 0.5, fmt: v => v.toFixed(2) },
  { id: 'sal',   name: 'Salinity',       short: 'S',   unit: 'PSU',     min: 32,   max: 37,  palette: 'haline',  color: '#4ade80', icon: 'fa-droplet',          log: false, iso: 35,  isoMin: 32.5,isoMax: 36.5,isoStep: 0.1, fmt: v => v.toFixed(3) },
  { id: 'speed', name: 'Current Speed',  short: '|u|', unit: 'm s⁻¹',   min: 0,    max: 1.8, palette: 'speed',   color: '#38bdf8', icon: 'fa-wind',             log: false, iso: 0.5, isoMin: 0.1, isoMax: 1.4, isoStep: 0.05,fmt: v => v.toFixed(2) },
  { id: 'chl',   name: 'Chlorophyll-a',  short: 'Chl', unit: 'mg m⁻³',  min: 0.01, max: 10,  palette: 'algae',   color: '#a3e635', icon: 'fa-seedling',         log: true,  iso: 0.5, isoMin: 0.05,isoMax: 3,   isoStep: 0.05,fmt: v => v < 1 ? v.toFixed(3) : v.toFixed(2) },
  { id: 'oxy',   name: 'Dissolved O₂',   short: 'O₂',  unit: 'µmol kg⁻¹',min: 0,   max: 240, palette: 'oxy',     color: '#c084fc', icon: 'fa-lungs',            log: false, iso: 20,  isoMin: 5,   isoMax: 200, isoStep: 5,   fmt: v => v.toFixed(1) }
];
export const VAR_INDEX = Object.fromEntries(VARIABLES.map((v, i) => [v.id, i]));

// ---------------------------------------------------------------------------
// JS implementation
// ---------------------------------------------------------------------------
const { exp, sin, cos, pow, sqrt, max, min, tanh } = Math;
const clamp = (x, a, b) => x < a ? a : x > b ? b : x;
const g2 = (x, y, cx, cy, sx, sy) => exp(-((x - cx) * (x - cx) / sx + (y - cy) * (y - cy) / sy));

function eddy(lon, lat, t) {
  return sin(lon * 0.35 + sin(lat * 0.30) * 2.2 + t * 6.2832) *
         cos(lat * 0.42 - sin(lon * 0.25) * 1.3 - t * 4.398 + 1.7);
}
function eddy2(lon, lat, t) {
  return sin(lon * 0.22 - t * 4.0 + 2.0) * cos(lat * 0.27 + t * 3.0 - lon * 0.06);
}

export function sstF(lon, lat, t) {
  return 29.3
    - 0.09 * pow(max(0, -lat - 4), 1.45)
    - 5.2 * g2(lon, lat, 51.5, 9, 45, 60)
    - 3.1 * g2(lon, lat, 58, 19, 50, 30)
    + 0.7 * g2(lon, lat, 88, 13, 90, 50)
    - 0.8 * g2(lon, lat, 77, 7, 25, 25)
    + 0.45 * eddy(lon, lat, t);
}
export function mldF(lon, lat, t) {
  return 35 + 30 * exp(-(lat - 8) * (lat - 8) / 500)
       + 25 * g2(lon, lat, 63, 14, 120, 80)
       + 18 * clamp(eddy2(lon, lat, t), 0, 1);
}
function thermoScale(lon, lat, t) {
  return 105 + 55 * exp(-lat * lat / 350) + 18 * eddy2(lon, lat, t);
}
export function tempF(lon, lat, d, t) {
  const sst = sstF(lon, lat, t);
  const deff = max(0, d - mldF(lon, lat, t));
  const th = thermoScale(lon, lat, t);
  return 1.15 + (sst - 1.15) * (0.74 * exp(-deff / th) + 0.26 * exp(-deff / 1150));
}
export function salF(lon, lat, d, t) {
  const asW = g2(lon, lat, 63, 17, 140, 110);
  const bobW = clamp(g2(lon, lat, 89, 16, 85, 60) + 0.7 * g2(lon, lat, 97, 9, 70, 70), 0, 1);
  const sss = 35.15 + 1.35 * asW - 2.9 * bobW - 0.012 * max(0, -lat - 5) + 0.10 * eddy(lon, lat, t);
  const halo = 400 + (70 - 400) * bobW;
  return 34.73 + (sss - 34.73) * exp(-d / halo)
       + 0.55 * asW * exp(-(d - 125) * (d - 125) / 14000);
}
export function currentF(lon, lat, d, t) {
  const mon = 1.0 + 0.15 * sin(t * 6.2832);
  let u = 0, v = 0;
  // Somali Current (SW monsoon, northeastward)
  let g = g2(lon, lat, 45, 1, 18, 40) * mon;  u += 0.9 * g; v += 1.1 * g;
  g = g2(lon, lat, 51, 7, 25, 30) * mon;      u += 1.3 * g; v += 0.7 * g;
  // Great Whirl (anticyclonic)
  let dx = lon - 53.5, dy = lat - 8.5; g = exp(-(dx * dx + dy * dy) / 14) * mon;
  u += 0.55 * dy * g; v -= 0.55 * dx * g;
  // SW Monsoon drift across Arabian Sea
  u += 0.45 * mon * exp(-(lat - 9) * (lat - 9) / 60) * exp(-(lon - 66) * (lon - 66) / 250);
  // Equatorial eastward flow
  u += 0.25 * exp(-lat * lat / 8);
  // South Equatorial Current (westward)
  u -= 0.55 * exp(-(lat + 14) * (lat + 14) / 40);
  // East African Coastal Current
  g = g2(lon, lat, 41.5, -8, 8, 120); v += 0.5 * g; u += 0.12 * g;
  // Bay of Bengal cyclonic circulation
  dx = lon - 87; dy = lat - 11; g = exp(-(dx * dx + dy * dy) / 70);
  u += -0.16 * dy * g; v += 0.16 * dx * g;
  // mesoscale eddy noise
  u += 0.28 * sin(lat * 0.55 + lon * 0.2 + t * 6.283) * cos(lon * 0.33 - t * 4.0);
  v += 0.28 * cos(lat * 0.5 - lon * 0.27 + 2.0 + t * 5.0) * sin(lon * 0.4 + t * 3.0);
  const fac = exp(-d / 260) + 0.06 * exp(-d / 1200);
  u *= fac; v *= fac;
  // Equatorial Undercurrent core ~90 m
  u += 0.35 * exp(-lat * lat / 6) * exp(-(d - 90) * (d - 90) / 6000);
  return [u, v];
}
export function speedF(lon, lat, d, t) { const [u, v] = currentF(lon, lat, d, t); return sqrt(u * u + v * v); }
export function chlF(lon, lat, d, t, bathy) {
  const upw = 2.4 * g2(lon, lat, 51.5, 9, 45, 60) + 1.7 * g2(lon, lat, 58, 19, 50, 30);
  const coast = bathy !== undefined ? exp(-max(0, -bathy) / 350) : 0;
  const chlS = 0.07 + upw * (1 + 0.2 * sin(t * 6.283)) + 1.1 * coast
    + 1.4 * g2(lon, lat, 90, 19.5, 60, 18) + 0.15 * max(0, eddy(lon, lat, t));
  const dcm = 55 + 30 * (1 - clamp(chlS, 0, 1));
  return max(0.01, chlS * exp(-d / 35) + (0.32 + 0.4 * min(chlS, 1.4)) * exp(-(d - dcm) * (d - dcm) / 2600) * exp(-d / 600));
}
export function oxyF(lon, lat, d, t) {
  const omz = clamp(0.9 * g2(lon, lat, 65, 17, 220, 130) + 0.78 * g2(lon, lat, 88, 15, 160, 90), 0, 1);
  const o = 208 * exp(-pow(d / 95, 1.25)) + 155 * (1 - exp(-d / 2200))
          - 172 * omz * exp(-pow((d - 480) / 430, 2));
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
uniform float uTimeN;      // normalized model time 0..1
uniform int   uVarId;      // 0 temp 1 sal 2 speed 3 chl 4 oxy
uniform vec2  uRange;      // colormap min/max
uniform float uLogScale;   // 1 = log

const vec2 LL0 = vec2(38.0, -28.0);
const vec2 LLS = vec2(74.0, 58.0);

float bathyAt(vec2 ll) {
  vec2 uv = (ll - LL0) / LLS;
  return texture2D(uBathy, uv).r;
}
float g2f(vec2 p, vec2 c, vec2 s) { vec2 d = p - c; return exp(-(d.x*d.x/s.x + d.y*d.y/s.y)); }
float eddyF(vec2 ll, float t) {
  return sin(ll.x*0.35 + sin(ll.y*0.30)*2.2 + t*6.2832) *
         cos(ll.y*0.42 - sin(ll.x*0.25)*1.3 - t*4.398 + 1.7);
}
float eddy2F(vec2 ll, float t) {
  return sin(ll.x*0.22 - t*4.0 + 2.0) * cos(ll.y*0.27 + t*3.0 - ll.x*0.06);
}
float sstFn(vec2 ll, float t) {
  return 29.3
    - 0.09*pow(max(0.0, -ll.y - 4.0), 1.45)
    - 5.2*g2f(ll, vec2(51.5, 9.0), vec2(45.0, 60.0))
    - 3.1*g2f(ll, vec2(58.0, 19.0), vec2(50.0, 30.0))
    + 0.7*g2f(ll, vec2(88.0, 13.0), vec2(90.0, 50.0))
    - 0.8*g2f(ll, vec2(77.0, 7.0), vec2(25.0, 25.0))
    + 0.45*eddyF(ll, t);
}
float tempFn(vec2 ll, float d, float t) {
  float sst = sstFn(ll, t);
  float mld = 35.0 + 30.0*exp(-pow(ll.y-8.0,2.0)/500.0) + 25.0*g2f(ll, vec2(63.0,14.0), vec2(120.0,80.0)) + 18.0*clamp(eddy2F(ll,t),0.0,1.0);
  float th  = 105.0 + 55.0*exp(-ll.y*ll.y/350.0) + 18.0*eddy2F(ll, t);
  float de  = max(0.0, d - mld);
  return 1.15 + (sst - 1.15)*(0.74*exp(-de/th) + 0.26*exp(-de/1150.0));
}
float salFn(vec2 ll, float d, float t) {
  float asW = g2f(ll, vec2(63.0,17.0), vec2(140.0,110.0));
  float bobW = clamp(g2f(ll, vec2(89.0,16.0), vec2(85.0,60.0)) + 0.7*g2f(ll, vec2(97.0,9.0), vec2(70.0,70.0)), 0.0, 1.0);
  float sss = 35.15 + 1.35*asW - 2.9*bobW - 0.012*max(0.0, -ll.y-5.0) + 0.10*eddyF(ll, t);
  float halo = mix(400.0, 70.0, bobW);
  return 34.73 + (sss - 34.73)*exp(-d/halo) + 0.55*asW*exp(-pow(d-125.0,2.0)/14000.0);
}
vec2 curFn(vec2 ll, float d, float t) {
  float mon = 1.0 + 0.15*sin(t*6.2832);
  float u = 0.0; float v = 0.0; float g;
  g = g2f(ll, vec2(45.0,1.0), vec2(18.0,40.0))*mon; u += 0.9*g; v += 1.1*g;
  g = g2f(ll, vec2(51.0,7.0), vec2(25.0,30.0))*mon; u += 1.3*g; v += 0.7*g;
  vec2 dgw = ll - vec2(53.5, 8.5); g = exp(-dot(dgw,dgw)/14.0)*mon; u += 0.55*dgw.y*g; v -= 0.55*dgw.x*g;
  u += 0.45*mon*exp(-pow(ll.y-9.0,2.0)/60.0)*exp(-pow(ll.x-66.0,2.0)/250.0);
  u += 0.25*exp(-ll.y*ll.y/8.0);
  u -= 0.55*exp(-pow(ll.y+14.0,2.0)/40.0);
  g = g2f(ll, vec2(41.5,-8.0), vec2(8.0,120.0)); v += 0.5*g; u += 0.12*g;
  vec2 db = ll - vec2(87.0, 11.0); g = exp(-dot(db,db)/70.0); u += -0.16*db.y*g; v += 0.16*db.x*g;
  u += 0.28*sin(ll.y*0.55 + ll.x*0.2 + t*6.283)*cos(ll.x*0.33 - t*4.0);
  v += 0.28*cos(ll.y*0.5 - ll.x*0.27 + 2.0 + t*5.0)*sin(ll.x*0.4 + t*3.0);
  float fac = exp(-d/260.0) + 0.06*exp(-d/1200.0);
  u *= fac; v *= fac;
  u += 0.35*exp(-ll.y*ll.y/6.0)*exp(-pow(d-90.0,2.0)/6000.0);
  return vec2(u, v);
}
float chlFn(vec2 ll, float d, float t) {
  float upw = 2.4*g2f(ll, vec2(51.5,9.0), vec2(45.0,60.0)) + 1.7*g2f(ll, vec2(58.0,19.0), vec2(50.0,30.0));
  float b = bathyAt(ll);
  float coast = exp(-max(0.0, -b)/350.0);
  float chlS = 0.07 + upw*(1.0+0.2*sin(t*6.283)) + 1.1*coast
    + 1.4*g2f(ll, vec2(90.0,19.5), vec2(60.0,18.0)) + 0.15*max(0.0, eddyF(ll,t));
  float dcm = 55.0 + 30.0*(1.0 - clamp(chlS, 0.0, 1.0));
  return max(0.01, chlS*exp(-d/35.0) + (0.32 + 0.4*min(chlS,1.4))*exp(-pow(d-dcm,2.0)/2600.0)*exp(-d/600.0));
}
float oxyFn(vec2 ll, float d, float t) {
  float omz = clamp(0.9*g2f(ll, vec2(65.0,17.0), vec2(220.0,130.0)) + 0.78*g2f(ll, vec2(88.0,15.0), vec2(160.0,90.0)), 0.0, 1.0);
  float o = 208.0*exp(-pow(d/95.0, 1.25)) + 155.0*(1.0-exp(-d/2200.0)) - 172.0*omz*exp(-pow((d-480.0)/430.0, 2.0));
  return clamp(o, 2.0, 235.0);
}
float fieldFn(vec2 ll, float d, float t) {
  if (uVarId == 0) return tempFn(ll, d, t);
  if (uVarId == 1) return salFn(ll, d, t);
  if (uVarId == 2) return length(curFn(ll, d, t));
  if (uVarId == 3) return chlFn(ll, d, t);
  return oxyFn(ll, d, t);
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
