// ============================================================================
// VARUNA — real-data grid sampler core (shared by browser AND the API worker)
//
// Data sources packed into int16 atlases by tools/build_real_data.py:
//   temp / sal : WOA23 1991–2020 monthly climatology (NOAA NCEI)
//   oxy        : WOA23 all-period monthly climatology (NOAA NCEI)
//   u / v      : NCEP GODAS monthly means 2019–2024 (NOAA PSL)
//   chl        : MODIS-Aqua L3 monthly chlor-a climatology (OceanWatch PIFSC),
//                extended to depth with the Uitz, Claustre, Morel & Hooker
//                (2006, JGR 111 C08005) stratified-class vertical profiles.
//
// Atlas layout (see build_real_data.py stage_pack):
//   int16 image of (13*NY) rows x (NZ*NX) cols; value = int*scale + offset
//   row  r = month*NY + j   (j: south→north)
//   col  c = level*NX + i   (i: west→east)
//   month blocks 0..11 = Jan..Dec, block 12 = annual mean
// ============================================================================

export const GRID = {
  nx: 74, ny: 58, nz: 35, months: 13,
  lon0c: 38.5, lat0c: -27.5, dx: 1, dy: 1
};

export const DEPTHS = [0, 10, 20, 30, 50, 75, 100, 125, 150, 200, 250, 300, 400, 500, 600,
  700, 800, 900, 1000, 1100, 1200, 1300, 1400, 1500, 1750, 2000,
  2250, 2500, 2750, 3000, 3500, 4000, 4500, 5000, 5500];

const { nx: NXG, ny: NYG, nz: NZG } = GRID;
const AW = NZG * NXG;              // atlas width  (2590)
const AH = GRID.months * NYG;      // atlas height (754)

const clamp = (x, a, b) => x < a ? a : x > b ? b : x;

// ---------------------------------------------------------------------------
// Uitz et al. (2006) — dimensionless chlorophyll vertical profiles for
// stratified waters, classes S1..S9 (Table: Cb, s, Cmax, ζmax, Δζ, Zeu).
// C_DL(ζ) = Cb − s·ζ + Cmax·exp(−((ζ−ζmax)/Δζ)²),  ζ = z / Zeu.
// The profile is renormalized so chl(0) equals the MODIS surface value.
// ---------------------------------------------------------------------------
export const UITZ = [
  // [Cb, s, Cmax, zmax, dz, Zeu, meanChlZeu]
  [0.471, 0.135, 1.572, 0.969, 0.393, 119.1, 0.0910],  // S1 (clearest)
  [0.533, 0.172, 1.194, 0.921, 0.435,  99.9, 0.151],
  [0.428, 0.138, 1.015, 0.905, 0.630,  91.0, 0.185],
  [0.570, 0.173, 0.766, 0.814, 0.586,  80.2, 0.250],
  [0.611, 0.214, 0.676, 0.663, 0.539,  70.3, 0.338],
  [0.390, 0.109, 0.788, 0.521, 0.681,  63.4, 0.410],
  [0.569, 0.183, 0.608, 0.452, 0.744,  54.4, 0.578],
  [0.835, 0.298, 0.382, 0.512, 0.625,  39.8, 1.206],
  [0.188, 0.000, 0.885, 0.378, 1.081,  26.1, 2.950]    // S9 (most eutrophic)
];
// class surface chl (mg/m3): C_c(0) = (Cb + Cmax e^{-(zmax/dz)^2}) * meanChlZeu
const UITZ_SURF = UITZ.map(([Cb, s, Cm, zm, dz, Zeu, mc]) =>
  (Cb + Cm * Math.exp(-(zm / dz) * (zm / dz))) * mc);

/**
 * Build a 64-entry LUT over log10(surface chl) ∈ [−2, 1.2] that interpolates
 * the Uitz class parameters — packed as two float arrays for the GPU:
 *   lut1[k] = (Cb', s', Cmax', ζmax)   lut2[k] = (Δζ, Zeu, C0norm, 0)
 * where primes are dimensionless params of the interpolated class and
 * C0norm = C_DL(0) used for surface renormalization.
 */
export const LUT_N = 64, LUT_L0 = -2.0, LUT_L1 = 1.2;
export function buildChlLUT() {
  const lut1 = new Float32Array(LUT_N * 4);
  const lut2 = new Float32Array(LUT_N * 4);
  const ls = UITZ_SURF.map(v => Math.log10(v));
  for (let k = 0; k < LUT_N; k++) {
    const lg = LUT_L0 + (LUT_L1 - LUT_L0) * k / (LUT_N - 1);
    // locate bracketing classes by surface chl (ls is increasing S1→S9)
    let j = 0;
    while (j < 7 && ls[j + 1] < lg) j++;
    const w = clamp((lg - ls[j]) / (ls[j + 1] - ls[j] || 1e-9), 0, 1);
    const p = [];
    for (let q = 0; q < 6; q++) p.push(UITZ[j][q] * (1 - w) + UITZ[j + 1][q] * w);
    const [Cb, s, Cm, zm, dz, Zeu] = p;
    const c0 = Cb + Cm * Math.exp(-(zm / dz) * (zm / dz));
    lut1[k * 4] = Cb; lut1[k * 4 + 1] = s; lut1[k * 4 + 2] = Cm; lut1[k * 4 + 3] = zm;
    lut2[k * 4] = dz; lut2[k * 4 + 1] = Zeu; lut2[k * 4 + 2] = c0; lut2[k * 4 + 3] = 0;
  }
  return { lut1, lut2 };
}

/** chl at depth d (m) given surface chl cs — Uitz stratified profile shape */
export function chlAtDepth(lut, cs, d) {
  const lg = clamp(Math.log10(Math.max(cs, 1e-3)), LUT_L0, LUT_L1);
  const f = (lg - LUT_L0) / (LUT_L1 - LUT_L0) * (LUT_N - 1);
  const k = Math.min(LUT_N - 2, Math.floor(f));
  const w = f - k;
  const g = (arr, idx, c) => arr[idx * 4 + c] * (1 - w) + arr[(idx + 1) * 4 + c] * w;
  const Cb = g(lut.lut1, k, 0), s = g(lut.lut1, k, 1), Cm = g(lut.lut1, k, 2), zm = g(lut.lut1, k, 3);
  const dz = g(lut.lut2, k, 0), Zeu = g(lut.lut2, k, 1), c0 = g(lut.lut2, k, 2);
  const zeta = d / Math.max(Zeu, 5);
  let cdl = Cb - s * zeta + Cm * Math.exp(-((zeta - zm) / dz) * ((zeta - zm) / dz));
  cdl = Math.max(cdl, 0.008);
  return cs * cdl / Math.max(c0, 1e-3);
}

// ---------------------------------------------------------------------------
// Atlas decode + JS sampler
// ---------------------------------------------------------------------------
export function decodeAtlas(int16, scale, offset) {
  const f = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) f[i] = int16[i] * scale + offset;
  return f;
}

/**
 * Decode a per-block int8 atlas (grid_meta_v3 encoding) into the SAME
 * Float32Array layout the int16 path produces. Each (blockRow, blockCol)
 * tile of blkH×blkW carries its own scale/offset — this is what makes the
 * 4× smaller payload possible with no loss of scientific precision
 * (each tile spans one month × one depth level, a small physical range).
 *   value = q * scales[r*nBlkCols + c] + offsets[r*nBlkCols + c]
 */
export function decodeAtlasI8(int8, scales, offsets, blkH, blkW, nBlkRows, nBlkCols) {
  const W = nBlkCols * blkW;
  const f = new Float32Array(int8.length);
  for (let r = 0; r < nBlkRows; r++) {
    for (let c = 0; c < nBlkCols; c++) {
      const s = scales[r * nBlkCols + c], o = offsets[r * nBlkCols + c];
      const y0 = r * blkH, x0 = c * blkW;
      for (let y = 0; y < blkH; y++) {
        let idx = (y0 + y) * W + x0;
        for (let x = 0; x < blkW; x++, idx++) f[idx] = int8[idx] * s + o;
      }
    }
  }
  return f;
}

function depthBracket(d) {
  if (d <= DEPTHS[0]) return [0, 0, 0];
  const n = DEPTHS.length;
  if (d >= DEPTHS[n - 1]) return [n - 1, n - 1, 0];
  let k = 1;
  while (DEPTHS[k] < d) k++;
  return [k - 1, k, (d - DEPTHS[k - 1]) / (DEPTHS[k] - DEPTHS[k - 1])];
}

/**
 * Create a sampler over decoded float atlases.
 * bufs = { temp, sal, oxy, u, v } — Float32Array of AH×AW
 * chl  = { data: Float32Array (months*ny*nx of log10 chl), meta: {...}, lut }
 */
export function createSampler(bufs, chl) {
  // bilinear in lon/lat at atlas block (month m, level k)
  function at(buf, m, k, lon, lat) {
    const fx = clamp((lon - GRID.lon0c) / GRID.dx, 0, NXG - 1.001);
    const fy = clamp((lat - GRID.lat0c) / GRID.dy, 0, NYG - 1.001);
    const i0 = Math.floor(fx), j0 = Math.floor(fy);
    const wx = fx - i0, wy = fy - j0;
    const base = (m * NYG + j0) * AW + k * NXG + i0;
    const v00 = buf[base], v10 = buf[base + 1];
    const v01 = buf[base + AW], v11 = buf[base + AW + 1];
    return (v00 * (1 - wx) + v10 * wx) * (1 - wy) + (v01 * (1 - wx) + v11 * wx) * wy;
  }
  // full 4-D sample: bilinear horizontal, linear depth, linear month blend
  function sample(buf, lon, lat, d, t) {
    const [k0, k1, wk] = depthBracket(d);
    // month centres: mm = frac(t)*12 - 0.5, blend bracketing months
    let mm = ((t % 1) + 1) % 1 * 12 - 0.5;
    let m0 = Math.floor(mm), m1 = m0 + 1;
    const wm = mm - m0;
    m0 = ((m0 % 12) + 12) % 12; m1 = ((m1 % 12) + 12) % 12;
    const s = (m) => {
      const a = at(buf, m, k0, lon, lat);
      return wk ? a * (1 - wk) + at(buf, m, k1, lon, lat) * wk : a;
    };
    return s(m0) * (1 - wm) + s(m1) * wm;
  }
  function sampleAnnual(buf, lon, lat, d) {
    const [k0, k1, wk] = depthBracket(d);
    const a = at(buf, 12, k0, lon, lat);
    return wk ? a * (1 - wk) + at(buf, 12, k1, lon, lat) * wk : a;
  }

  // ---- chlorophyll: MODIS surface (own finer grid) + Uitz depth shape -----
  const cm = chl.meta;
  function chlSurfLog(lon, lat, m) {           // log10 chl at month m
    const fx = clamp((lon - cm.lon0c) / cm.dx, 0, cm.nx - 1.001);
    const fy = clamp((lat - cm.lat0c) / cm.dy, 0, cm.ny - 1.001);
    const i0 = Math.floor(fx), j0 = Math.floor(fy);
    const wx = fx - i0, wy = fy - j0;
    const base = (m * cm.ny + j0) * cm.nx + i0;
    const d = chl.data;
    const v00 = d[base], v10 = d[base + 1];
    const v01 = d[base + cm.nx], v11 = d[base + cm.nx + 1];
    return (v00 * (1 - wx) + v10 * wx) * (1 - wy) + (v01 * (1 - wx) + v11 * wx) * wy;
  }
  function chlSurf(lon, lat, t) {
    let mm = ((t % 1) + 1) % 1 * 12 - 0.5;
    let m0 = Math.floor(mm), m1 = m0 + 1;
    const wm = mm - m0;
    m0 = ((m0 % 12) + 12) % 12; m1 = ((m1 % 12) + 12) % 12;
    const lg = chlSurfLog(lon, lat, m0) * (1 - wm) + chlSurfLog(lon, lat, m1) * wm;
    return Math.pow(10, lg);
  }
  function chlF(lon, lat, d, t) {
    return chlAtDepth(chl.lut, chlSurf(lon, lat, t), d);
  }
  function chlAnnual(lon, lat, d) {
    let s = 0;
    for (let m = 0; m < 12; m++) s += chlSurfLog(lon, lat, m);
    return chlAtDepth(chl.lut, Math.pow(10, s / 12), d);
  }

  const S = {
    temp: (lon, lat, d, t) => sample(bufs.temp, lon, lat, d, t),
    sal:  (lon, lat, d, t) => sample(bufs.sal, lon, lat, d, t),
    oxy:  (lon, lat, d, t) => Math.max(0, sample(bufs.oxy, lon, lat, d, t)),
    current: (lon, lat, d, t) => [sample(bufs.u, lon, lat, d, t), sample(bufs.v, lon, lat, d, t)],
    speed: (lon, lat, d, t) => {
      const u = sample(bufs.u, lon, lat, d, t), v = sample(bufs.v, lon, lat, d, t);
      return Math.sqrt(u * u + v * v);
    },
    chl: chlF,
    chlSurf,
    tempAnnual: (lon, lat, d) => sampleAnnual(bufs.temp, lon, lat, d),
    salAnnual:  (lon, lat, d) => sampleAnnual(bufs.sal, lon, lat, d),
    oxyAnnual:  (lon, lat, d) => Math.max(0, sampleAnnual(bufs.oxy, lon, lat, d)),
    speedAnnual: (lon, lat, d) => {
      const u = sampleAnnual(bufs.u, lon, lat, d), v = sampleAnnual(bufs.v, lon, lat, d);
      return Math.sqrt(u * u + v * v);
    },
    chlAnnual,
    value(varId, lon, lat, d, t) {
      switch (varId) {
        case 'temp': return S.temp(lon, lat, d, t);
        case 'sal': return S.sal(lon, lat, d, t);
        case 'speed': return S.speed(lon, lat, d, t);
        case 'chl': return S.chl(lon, lat, d, t);
        case 'oxy': return S.oxy(lon, lat, d, t);
      }
      return 0;
    },
    annual(varId, lon, lat, d) {
      switch (varId) {
        case 'temp': return S.tempAnnual(lon, lat, d);
        case 'sal': return S.salAnnual(lon, lat, d);
        case 'speed': return S.speedAnnual(lon, lat, d);
        case 'chl': return S.chlAnnual(lon, lat, d);
        case 'oxy': return S.oxyAnnual(lon, lat, d);
      }
      return 0;
    },
    anomaly(varId, lon, lat, d, t) {
      return S.value(varId, lon, lat, d, t) - S.annual(varId, lon, lat, d);
    },
    /** Mixed-layer depth: ΔT > 0.2 K vs 10 m reference (de Boyer Montégut 2004) */
    mld(lon, lat, t) {
      const tref = S.temp(lon, lat, 10, t);
      let prev = 10;
      for (let k = 2; k < NZG; k++) {
        const d = DEPTHS[k];
        const tv = S.temp(lon, lat, d, t);
        if (tref - tv > 0.2) {
          // linear refine between prev and d
          const tp = S.temp(lon, lat, prev, t);
          const w = (tref - 0.2 - tp) / (tv - tp || -1e-9);
          return clamp(prev + (d - prev) * clamp(w, 0, 1), 10, 700);
        }
        prev = d;
        if (d > 700) break;
      }
      return 700;
    }
  };
  return S;
}

// ---------------------------------------------------------------------------
// GLSL — identical atlas sampling on the GPU.
// Keeps the legacy entry points bathyAt / fieldSample / normValue / cmapColor
// used by fields.js materials.  New uniforms:
//   uAtlas    : float atlas texture of the ACTIVE variable (AW×AH, R32F)
//   uChlSurf  : float texture of log10 surface chl (cnx × 12*cny, R32F)
//   uLut1/2   : 64×1 RGBA float LUT of Uitz class params
//   uChlGeo1  : (lon0c, lat0c, dx, dy) of the chl grid
//   uChlGeo2  : (nx, ny, 0, 0)         of the chl grid
// ---------------------------------------------------------------------------
function glslDepthBracket() {
  // unrolled depth bracket over the 35 stretched levels
  let s = '';
  for (let k = 1; k < DEPTHS.length; k++) {
    s += `  if (d < ${DEPTHS[k].toFixed(1)}) return vec3(${k - 1}.0, ${k}.0, (d - ${DEPTHS[k - 1].toFixed(1)}) / ${(DEPTHS[k] - DEPTHS[k - 1]).toFixed(1)});\n`;
  }
  return s;
}

export const FIELD_GLSL = /* glsl */`
uniform sampler2D uBathy;
uniform sampler2D uCmap;
uniform sampler2D uAtlas;      // active variable atlas (real data)
uniform sampler2D uChlSurf;    // log10 MODIS surface chl (nx x 12*ny)
uniform sampler2D uLut1;       // Uitz params (Cb, s, Cmax, zmax)
uniform sampler2D uLut2;       // Uitz params (dz, Zeu, C0, -)
uniform vec4  uChlGeo1;        // lon0c, lat0c, dx, dy
uniform vec2  uChlGeo2;        // nx, ny
uniform float uTimeN;          // normalized year phase 0..1
uniform int   uVarId;          // 0 temp 1 sal 2 speed 3 chl 4 oxy
uniform vec2  uRange;
uniform float uLogScale;
uniform float uAnomaly;

const float TAU = 6.283185307;
const vec2 LL0 = vec2(38.0, -28.0);
const vec2 LLS = vec2(74.0, 58.0);
const float ANX = ${NXG}.0;
const float ANY = ${NYG}.0;
const float AW_ = ${AW}.0;
const float AH_ = ${AH}.0;
const float ALON0 = ${GRID.lon0c};
const float ALAT0 = ${GRID.lat0c};

float bathyAt(vec2 ll) {
  vec2 uv = (ll - LL0) / LLS;
  return texture2D(uBathy, uv).r;
}

vec3 depthBracket(float d) {
${glslDepthBracket()}
  return vec3(${NZG - 1}.0, ${NZG - 1}.0, 0.0);
}

// bilinear fetch inside atlas block (month m, level k)
float atlasAt(float m, float k, vec2 ll) {
  vec2 f = clamp(vec2((ll.x - ALON0), (ll.y - ALAT0)), vec2(0.0), vec2(ANX - 1.001, ANY - 1.001));
  vec2 f0 = floor(f);
  vec2 w = f - f0;
  vec2 base = vec2(k * ANX + f0.x, m * ANY + f0.y);
  float v00 = texture2D(uAtlas, (base + vec2(0.5, 0.5)) / vec2(AW_, AH_)).r;
  float v10 = texture2D(uAtlas, (base + vec2(1.5, 0.5)) / vec2(AW_, AH_)).r;
  float v01 = texture2D(uAtlas, (base + vec2(0.5, 1.5)) / vec2(AW_, AH_)).r;
  float v11 = texture2D(uAtlas, (base + vec2(1.5, 1.5)) / vec2(AW_, AH_)).r;
  return mix(mix(v00, v10, w.x), mix(v01, v11, w.x), w.y);
}

float atlasSample(vec2 ll, float d, float t) {
  vec3 kb = depthBracket(d);
  float mm = fract(t) * 12.0 - 0.5;
  float m0 = floor(mm);
  float wm = mm - m0;
  float ma = mod(m0 + 12.0, 12.0);
  float mb = mod(m0 + 13.0, 12.0);
  float va = mix(atlasAt(ma, kb.x, ll), atlasAt(ma, kb.y, ll), kb.z);
  float vb = mix(atlasAt(mb, kb.x, ll), atlasAt(mb, kb.y, ll), kb.z);
  return mix(va, vb, wm);
}
float atlasAnnual(vec2 ll, float d) {
  vec3 kb = depthBracket(d);
  return mix(atlasAt(12.0, kb.x, ll), atlasAt(12.0, kb.y, ll), kb.z);
}

// ---- chlorophyll: MODIS surface + Uitz (2006) vertical shape --------------
float chlSurfLogAt(float m, vec2 ll) {
  vec2 f = clamp(vec2((ll.x - uChlGeo1.x) / uChlGeo1.z, (ll.y - uChlGeo1.y) / uChlGeo1.w),
                 vec2(0.0), uChlGeo2 - 1.001);
  vec2 f0 = floor(f);
  vec2 w = f - f0;
  float H = uChlGeo2.y * 12.0;
  vec2 base = vec2(f0.x, m * uChlGeo2.y + f0.y);
  float v00 = texture2D(uChlSurf, (base + vec2(0.5, 0.5)) / vec2(uChlGeo2.x, H)).r;
  float v10 = texture2D(uChlSurf, (base + vec2(1.5, 0.5)) / vec2(uChlGeo2.x, H)).r;
  float v01 = texture2D(uChlSurf, (base + vec2(0.5, 1.5)) / vec2(uChlGeo2.x, H)).r;
  float v11 = texture2D(uChlSurf, (base + vec2(1.5, 1.5)) / vec2(uChlGeo2.x, H)).r;
  return mix(mix(v00, v10, w.x), mix(v01, v11, w.x), w.y);
}
float chlDepthShape(float cs, float d) {
  float lg = clamp((log2(max(cs, 1e-3)) * 0.30103 - (${LUT_L0.toFixed(1)})) / ${(LUT_L1 - LUT_L0).toFixed(2)}, 0.0, 1.0);
  vec4 p1 = texture2D(uLut1, vec2(lg, 0.5));
  vec4 p2 = texture2D(uLut2, vec2(lg, 0.5));
  float zeta = d / max(p2.y, 5.0);
  float q = (zeta - p1.w) / p2.x;
  float cdl = max(p1.x - p1.y * zeta + p1.z * exp(-q * q), 0.008);
  return cs * cdl / max(p2.z, 1e-3);
}
float chlAt(vec2 ll, float d, float t) {
  float mm = fract(t) * 12.0 - 0.5;
  float m0 = floor(mm);
  float wm = mm - m0;
  float ma = mod(m0 + 12.0, 12.0);
  float mb = mod(m0 + 13.0, 12.0);
  float lg = mix(chlSurfLogAt(ma, ll), chlSurfLogAt(mb, ll), wm);
  return chlDepthShape(pow(10.0, lg), d);
}
float chlAnnualAt(vec2 ll, float d) {
  float s = 0.0;
  for (int m = 0; m < 12; m++) s += chlSurfLogAt(float(m), ll);
  return chlDepthShape(pow(10.0, s / 12.0), d);
}

float fieldFn(vec2 ll, float d, float t) {
  if (uVarId == 3) return chlAt(ll, d, t);
  return atlasSample(ll, d, t);
}
float fieldSample(vec2 ll, float d, float t) {
  if (uAnomaly > 0.5) {
    if (uVarId == 3) return chlAt(ll, d, t) - chlAnnualAt(ll, d);
    return atlasSample(ll, d, t) - atlasAnnual(ll, d);
  }
  return fieldFn(ll, d, t);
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
