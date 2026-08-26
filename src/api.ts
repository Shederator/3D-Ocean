// ============================================================================
// VARUNA — REST API layer (Hono, runs on Cloudflare Pages Functions)
//
// REAL DATA: every endpoint is backed by the same pre-packed scientific
// atlases the frontend renders — WOA23 monthly climatology (T/S/O₂, NCEI),
// NCEP GODAS currents (2019–2024 climatology), MODIS-Aqua chlorophyll
// (OceanWatch ERDDAP) with the Uitz et al. (2006) vertical projection —
// loaded once per Worker isolate from the static assets and sampled with
// the exact shared grid-core interpolator the WebGL shaders mirror.
//
// Contract style mirrors ERDDAP tabledap/griddap JSON so existing ocean-data
// tooling can consume it (see /static/data/samples/ for real reference
// responses fetched from ERDDAP & IBTrACS).
// ============================================================================
import { Hono } from 'hono'
// The real-data facade is dependency-free ES module JS — shared verbatim
// between the browser and this Worker.
// @ts-ignore — plain JS module without types
import {
  DOMAIN, TIME, VARIABLES, timeOfStep, tNorm, fieldValue, tempF, loadRealData, REAL
} from '../public/static/js/ocean-model.js'

export const api = new Hono()

const bad = (c: any, msg: string) => c.json({ error: msg }, 400)
const num = (v: string | undefined, d: number) => {
  const n = parseFloat(v ?? '')
  return isFinite(n) ? n : d
}
const inDomain = (lon: number, lat: number) =>
  lon >= DOMAIN.lon0 && lon <= DOMAIN.lon1 && lat >= DOMAIN.lat0 && lat <= DOMAIN.lat1

const VAR_IDS = VARIABLES.map((v: any) => v.id)

// ---- lazy one-time load of the real atlases (per Worker isolate) ----------
let loadPromise: Promise<void> | null = null
function ensureData(c: any): Promise<void> {
  if (REAL.ready) return Promise.resolve()
  if (!loadPromise) {
    const base = new URL('/static/data/real', c.req.url).toString()
    loadPromise = loadRealData(base).then(() => undefined).catch((e: any) => {
      loadPromise = null
      throw e
    })
  }
  return loadPromise
}

// --------------------------------------------------------------- capabilities
api.get('/capabilities', (c) => {
  return c.json({
    service: 'VARUNA Ocean Data API',
    version: '2.0',
    conventions: ['CF-1.8 semantics', 'ERDDAP-style JSON', 'OGC WMS/WCS mapping documented per endpoint'],
    domain: {
      lon: [DOMAIN.lon0, DOMAIN.lon1], lat: [DOMAIN.lat0, DOMAIN.lat1],
      depth_m: [0, DOMAIN.depthMax], grid_deg: 1.0, z_levels: 35
    },
    time: {
      steps: TIME.steps, step_days: TIME.stepDays,
      start: new Date(TIME.start).toISOString(),
      calendar: 'climatological pentads (5-day means, monthly climatology interpolated)'
    },
    variables: VARIABLES.map((v: any) => ({
      id: v.id, name: v.name, units: v.unit, valid_min: v.min, valid_max: v.max
    })),
    datasets: [
      { id: 'woa23', name: 'World Ocean Atlas 2023 monthly climatology (T, S, O₂)', kind: 'climatology', format: 'NetCDF-4 via NCEI THREDDS OPeNDAP', status: 'REAL — packed into int16 atlases' },
      { id: 'godas', name: 'NCEP GODAS ocean currents, 2019–2024 monthly climatology', kind: 'reanalysis', format: 'NetCDF via PSL THREDDS OPeNDAP', status: 'REAL — packed into int16 atlases' },
      { id: 'modis-chl', name: 'MODIS-Aqua chlorophyll-a monthly climatology + Uitz et al. (2006) depth projection', kind: 'satellite', format: 'ERDDAP griddap (OceanWatch PIFSC)', status: 'REAL — packed' },
      { id: 'argo', name: 'Argo GDAC latest real profiles (Ifremer ERDDAP)', kind: 'observation', format: 'ERDDAP tabledap', status: 'REAL', sample: '/static/data/real/observations.json' },
      { id: 'ibtracs', name: 'IBTrACS v04r01 cyclone best tracks', kind: 'hazard', format: 'CSV/NetCDF (NOAA NCEI)', status: 'REAL subset shipped', sample: '/static/data/samples/ibtracs_ni_real_tracks.json' },
      { id: 'etopo', name: 'ETOPO bathymetry 0.125°', kind: 'static', format: 'int16 binary grid', status: 'REAL, shipped' }
    ],
    endpoints: {
      point: '/api/point?lon=&lat=&var=temp&t=47&dmax=2000',
      section: '/api/section?lonA=&latA=&lonB=&latB=&var=temp&t=47&nx=60&nz=30&dmax=2000',
      areaStats: '/api/area-stats?lon0=&lat0=&lon1=&lat1=&var=temp&depth=50&t=47',
      timeseries: '/api/timeseries?lon=&lat=&var=temp&depth=50',
      hazardTracks: '/api/hazards/tracks'
    }
  })
})

// --------------------------------------------------------------- point column
api.get('/point', async (c) => {
  const lon = num(c.req.query('lon'), NaN), lat = num(c.req.query('lat'), NaN)
  const varId = c.req.query('var') ?? 'temp'
  const t = Math.max(0, Math.min(TIME.steps - 1, Math.round(num(c.req.query('t'), TIME.nowIndex))))
  const dmax = Math.min(DOMAIN.depthMax, num(c.req.query('dmax'), 2000))
  if (!isFinite(lon) || !isFinite(lat)) return bad(c, 'lon & lat required')
  if (!inDomain(lon, lat)) return bad(c, 'point outside model domain')
  if (!VAR_IDS.includes(varId)) return bad(c, `var must be one of ${VAR_IDS.join(',')}`)
  await ensureData(c)
  const tn = tNorm(t)
  const depths: number[] = []
  const values: number[] = []
  for (let k = 0; k < 60; k++) {
    const d = 2 + (dmax - 2) * Math.pow(k / 59, 1.7)   // stretched levels like real z-grids
    depths.push(+d.toFixed(1))
    values.push(+fieldValue(varId, lon, lat, d, tn).toFixed(4))
  }
  const v = VARIABLES.find((x: any) => x.id === varId)
  return c.json({
    schema: 'varuna.point.v2',
    request: { lon, lat, var: varId, t },
    time: timeOfStep(t).toISOString(),
    variable: { id: varId, units: v.unit, long_name: v.name },
    depth_m: depths, values,
    provenance: 'REAL: WOA23 / GODAS / MODIS-Uitz packed climatology atlases (see /static/data/real/grid_meta.json)'
  })
})

// --------------------------------------------------------------- transect
api.get('/section', async (c) => {
  const lonA = num(c.req.query('lonA'), NaN), latA = num(c.req.query('latA'), NaN)
  const lonB = num(c.req.query('lonB'), NaN), latB = num(c.req.query('latB'), NaN)
  const varId = c.req.query('var') ?? 'temp'
  const t = Math.max(0, Math.min(TIME.steps - 1, Math.round(num(c.req.query('t'), TIME.nowIndex))))
  const nx = Math.min(200, Math.max(8, Math.round(num(c.req.query('nx'), 60))))
  const nz = Math.min(120, Math.max(6, Math.round(num(c.req.query('nz'), 30))))
  const dmax = Math.min(DOMAIN.depthMax, num(c.req.query('dmax'), 2000))
  if (![lonA, latA, lonB, latB].every(isFinite)) return bad(c, 'lonA latA lonB latB required')
  if (!inDomain(lonA, latA) || !inDomain(lonB, latB)) return bad(c, 'endpoints outside model domain')
  if (!VAR_IDS.includes(varId)) return bad(c, `var must be one of ${VAR_IDS.join(',')}`)
  await ensureData(c)
  const tn = tNorm(t)
  const along: number[] = [], depths: number[] = []
  for (let i = 0; i < nx; i++) along.push(i / (nx - 1))
  for (let k = 0; k < nz; k++) depths.push(+((dmax * k) / (nz - 1)).toFixed(1))
  const values: number[][] = []
  for (let k = 0; k < nz; k++) {
    const row: number[] = []
    for (let i = 0; i < nx; i++) {
      const s = along[i]
      const lon = lonA + (lonB - lonA) * s, lat = latA + (latB - latA) * s
      row.push(+fieldValue(varId, lon, lat, Math.max(2, depths[k]), tn).toFixed(4))
    }
    values.push(row)
  }
  return c.json({
    schema: 'varuna.section.v2',
    request: { A: [lonA, latA], B: [lonB, latB], var: varId, t, nx, nz, dmax },
    time: timeOfStep(t).toISOString(),
    along_fraction: along, depth_m: depths, values,
    note: 'values[k][i]: depth level k × along-track i · seafloor masking is client-side against the shipped bathymetry',
    provenance: 'REAL: WOA23 / GODAS / MODIS-Uitz packed climatology atlases'
  })
})

// --------------------------------------------------------------- area stats
api.get('/area-stats', async (c) => {
  const lon0 = num(c.req.query('lon0'), NaN), lat0 = num(c.req.query('lat0'), NaN)
  const lon1 = num(c.req.query('lon1'), NaN), lat1 = num(c.req.query('lat1'), NaN)
  const varId = c.req.query('var') ?? 'temp'
  const depth = Math.max(0, num(c.req.query('depth'), 50))
  const t = Math.max(0, Math.min(TIME.steps - 1, Math.round(num(c.req.query('t'), TIME.nowIndex))))
  if (![lon0, lat0, lon1, lat1].every(isFinite)) return bad(c, 'lon0 lat0 lon1 lat1 required')
  if (!VAR_IDS.includes(varId)) return bad(c, `var must be one of ${VAR_IDS.join(',')}`)
  await ensureData(c)
  const tn = tNorm(t)
  let sum = 0, sum2 = 0, mn = Infinity, mx = -Infinity, n = 0
  const NX = 30, NY = 30
  for (let j = 0; j <= NY; j++) {
    const lat = lat0 + ((lat1 - lat0) * j) / NY
    for (let i = 0; i <= NX; i++) {
      const lon = lon0 + ((lon1 - lon0) * i) / NX
      if (!inDomain(lon, lat)) continue
      const val = fieldValue(varId, lon, lat, Math.max(2, depth), tn)
      if (!isFinite(val)) continue
      sum += val; sum2 += val * val; n++
      if (val < mn) mn = val
      if (val > mx) mx = val
    }
  }
  const mean = n ? sum / n : 0
  return c.json({
    schema: 'varuna.areastats.v2',
    request: { bbox: [lon0, lat0, lon1, lat1], var: varId, depth, t },
    time: timeOfStep(t).toISOString(),
    stats: {
      mean: +mean.toFixed(4),
      std: +(n > 1 ? Math.sqrt(Math.max(0, sum2 / n - mean * mean)) : 0).toFixed(4),
      min: +mn.toFixed(4), max: +mx.toFixed(4), n
    },
    caveat: 'no bathymetry mask in the Worker (grid is client-side) — mask against the wet-cell field client-side for exact ocean-only stats',
    provenance: 'REAL: WOA23 / GODAS / MODIS-Uitz packed climatology atlases'
  })
})

// --------------------------------------------------------------- time series
api.get('/timeseries', async (c) => {
  const lon = num(c.req.query('lon'), NaN), lat = num(c.req.query('lat'), NaN)
  const varId = c.req.query('var') ?? 'temp'
  const depth = Math.max(2, num(c.req.query('depth'), 50))
  if (!isFinite(lon) || !isFinite(lat)) return bad(c, 'lon & lat required')
  if (!inDomain(lon, lat)) return bad(c, 'point outside model domain')
  if (!VAR_IDS.includes(varId)) return bad(c, `var must be one of ${VAR_IDS.join(',')}`)
  await ensureData(c)
  const times: string[] = [], values: number[] = []
  for (let i = 0; i < TIME.steps; i++) {
    times.push(timeOfStep(i).toISOString().slice(0, 10))
    values.push(+fieldValue(varId, lon, lat, depth, tNorm(i)).toFixed(4))
  }
  return c.json({
    schema: 'varuna.timeseries.v2',
    request: { lon, lat, var: varId, depth },
    time: times, values,
    provenance: 'REAL: WOA23 / GODAS / MODIS-Uitz monthly climatology interpolated to pentads'
  })
})

// --------------------------------------------------------------- hazards
api.get('/hazards/tracks', async (c) => {
  // serve the real IBTrACS subset shipped as a static asset
  const url = new URL('/static/data/samples/ibtracs_ni_real_tracks.json', c.req.url)
  const res = await fetch(url.toString())
  if (!res.ok) return c.json({ error: 'track archive unavailable' }, 502)
  const data: any = await res.json()
  return c.json({
    schema: 'varuna.hazardtracks.v1',
    source: data.source, url: data.url,
    storms: data.storms,
    provenance: 'REAL IBTrACS v04r01 best tracks'
  })
})

// --------------------------------------------------------------- TCHP field
// Cyclone heat potential on a coarse grid — the genesis-potential product
api.get('/hazards/tchp', async (c) => {
  const t = Math.max(0, Math.min(TIME.steps - 1, Math.round(num(c.req.query('t'), TIME.nowIndex))))
  await ensureData(c)
  const tn = tNorm(t)
  const NX = 60, NY = 47
  const lons: number[] = [], lats: number[] = []
  for (let i = 0; i < NX; i++) lons.push(+(DOMAIN.lon0 + ((DOMAIN.lon1 - DOMAIN.lon0) * i) / (NX - 1)).toFixed(2))
  for (let j = 0; j < NY; j++) lats.push(+(DOMAIN.lat0 + ((DOMAIN.lat1 - DOMAIN.lat0) * j) / (NY - 1)).toFixed(2))
  const values: number[][] = []
  for (let j = 0; j < NY; j++) {
    const row: number[] = []
    for (let i = 0; i < NX; i++) {
      // ρcp ∫(T−26)dz down to 300 m
      let s = 0
      for (let d = 5; d <= 300; d += 15) {
        const T = tempF(lons[i], lats[j], d, tn)
        if (!isFinite(T) || T <= 26) break
        s += (T - 26) * 15
      }
      row.push(+(0.41 * s).toFixed(1))
    }
    values.push(row)
  }
  return c.json({
    schema: 'varuna.tchp.v1', units: 'kJ/cm²',
    time: timeOfStep(t).toISOString(),
    lon: lons, lat: lats, values,
    note: 'no land mask in the Worker — mask against bathymetry client-side',
    provenance: 'computed as ρcp∫(T−26)dz over 0–300 m from REAL WOA23 temperature'
  })
})
