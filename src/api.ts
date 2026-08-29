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
import {
  claimTelegramDelivery, consumeTelegramUpdates, deactivateTelegramChat,
  listTelegramChats, releaseTelegramDelivery, rememberTelegramChat, telegramAPI,
  type D1Like
} from './telegram'
// The real-data facade is dependency-free ES module JS — shared verbatim
// between the browser and this Worker.
// @ts-ignore — plain JS module without types
import {
  DOMAIN, TIME, VARIABLES, timeOfStep, tNorm, fieldValue, tempF, loadRealData, REAL,
  refreshTimeNow, getYearPack, loadYearsIndex
} from '../public/static/js/ocean-model.js'

export const api = new Hono()

// Workers freeze the clock during module evaluation — recompute the
// climatological-year anchor per request so ISO timestamps are honest.
api.use('*', async (_c, next) => { refreshTimeNow(); await next() })

const bad = (c: any, msg: string) => c.json({ error: msg }, 400)
const num = (v: string | undefined, d: number) => {
  const n = parseFloat(v ?? '')
  return isFinite(n) ? n : d
}
const inDomain = (lon: number, lat: number) =>
  lon >= DOMAIN.lon0 && lon <= DOMAIN.lon1 && lat >= DOMAIN.lat0 && lat <= DOMAIN.lat1

const VAR_IDS = VARIABLES.map((v: any) => v.id)

// pentad start timestamp, honest to the requested archive year
const stepISO = (i: number, year: number | null) =>
  year == null
    ? timeOfStep(i).toISOString()
    : new Date(Date.UTC(year, 0, 1) + i * TIME.stepDays * 86400e3).toISOString()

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

// ---- optional per-year sampling (time machine) -----------------------------
// `year=<archive year>` on the field endpoints samples that year's genuine
// GODAS / ESA-CCI pack instead of the live climatology. Packs are decoded
// once per Worker isolate and NEVER swap the global samplers, so concurrent
// requests for different years cannot interfere.
async function samplerFor(c: any): Promise<{ sampler: any; year: number | null; provenance: string } | { error: string }> {
  await ensureData(c)
  const raw = c.req.query('year')
  if (raw === undefined || raw === '' || +raw === TIME.year)
    return { sampler: REAL.sampler, year: null, provenance: 'REAL: WOA23 / GODAS / MODIS-Uitz packed climatology atlases' }
  const y = Math.round(+raw)
  if (!isFinite(y)) return { error: 'year must be a number' }
  const base = new URL('/static/data/real', c.req.url).toString()
  const years = await loadYearsIndex(base)
  const entry = years.find((e: any) => (typeof e === 'number' ? e : e.year) === y)
  if (!entry) return { error: `year ${y} is not in the archive — GET /api/years for the list` }
  try {
    const pack = await getYearPack(y, base)
    return {
      sampler: pack.sampler, year: y,
      provenance: `REAL: NCEP GODAS ${y} reanalysis (T/S/u/v) + ESA OC-CCI v6.0 ${y} chlorophyll; O\u2082 = WOA23 climatology (no per-year gridded product exists)`
    }
  } catch (e: any) {
    return { error: `year ${y}: ${e.message}` }
  }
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
      years: '/api/years',
      point: '/api/point?lon=&lat=&var=temp&t=47&dmax=2000[&year=2021]',
      section: '/api/section?lonA=&latA=&lonB=&latB=&var=temp&t=47&nx=60&nz=30&dmax=2000[&year=2021]',
      areaStats: '/api/area-stats?lon0=&lat0=&lon1=&lat1=&var=temp&depth=50&t=47[&year=2021]',
      timeseries: '/api/timeseries?lon=&lat=&var=temp&depth=50[&year=2021]',
      hazardTracks: '/api/hazards/tracks'
    }
  })
})

// --------------------------------------------------------------- year archive
api.get('/years', async (c) => {
  const base = new URL('/static/data/real', c.req.url).toString()
  const years = await loadYearsIndex(base)
  return c.json({
    schema: 'varuna.years.v1',
    current_year: TIME.year,
    years,
    note: 'Each archive year is a genuine per-year data pack: NCEP GODAS reanalysis (temp/sal/u/v), ESA OC-CCI v6.0 chlorophyll, and that year\u2019s Argo/glider/RAMA/CTD observations. Pass year=<y> to /api/point, /api/section, /api/area-stats or /api/timeseries to sample it.'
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
  const sf = await samplerFor(c)
  if ('error' in sf) return bad(c, sf.error)
  const tn = tNorm(t)
  const depths: number[] = []
  const values: number[] = []
  for (let k = 0; k < 60; k++) {
    const d = 2 + (dmax - 2) * Math.pow(k / 59, 1.7)   // stretched levels like real z-grids
    depths.push(+d.toFixed(1))
    values.push(+sf.sampler.value(varId, lon, lat, d, tn).toFixed(4))
  }
  const v = VARIABLES.find((x: any) => x.id === varId)
  return c.json({
    schema: 'varuna.point.v2',
    request: { lon, lat, var: varId, t, ...(sf.year ? { year: sf.year } : {}) },
    time: stepISO(t, sf.year),
    variable: { id: varId, units: v.unit, long_name: v.name },
    depth_m: depths, values,
    provenance: sf.provenance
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
  const sf = await samplerFor(c)
  if ('error' in sf) return bad(c, sf.error)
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
      row.push(+sf.sampler.value(varId, lon, lat, Math.max(2, depths[k]), tn).toFixed(4))
    }
    values.push(row)
  }
  return c.json({
    schema: 'varuna.section.v2',
    request: { A: [lonA, latA], B: [lonB, latB], var: varId, t, nx, nz, dmax, ...(sf.year ? { year: sf.year } : {}) },
    time: stepISO(t, sf.year),
    along_fraction: along, depth_m: depths, values,
    note: 'values[k][i]: depth level k × along-track i · seafloor masking is client-side against the shipped bathymetry',
    provenance: sf.provenance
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
  const sf = await samplerFor(c)
  if ('error' in sf) return bad(c, sf.error)
  const tn = tNorm(t)
  let sum = 0, sum2 = 0, mn = Infinity, mx = -Infinity, n = 0
  const NX = 30, NY = 30
  for (let j = 0; j <= NY; j++) {
    const lat = lat0 + ((lat1 - lat0) * j) / NY
    for (let i = 0; i <= NX; i++) {
      const lon = lon0 + ((lon1 - lon0) * i) / NX
      if (!inDomain(lon, lat)) continue
      const val = sf.sampler.value(varId, lon, lat, Math.max(2, depth), tn)
      if (!isFinite(val)) continue
      sum += val; sum2 += val * val; n++
      if (val < mn) mn = val
      if (val > mx) mx = val
    }
  }
  const mean = n ? sum / n : 0
  return c.json({
    schema: 'varuna.areastats.v2',
    request: { bbox: [lon0, lat0, lon1, lat1], var: varId, depth, t, ...(sf.year ? { year: sf.year } : {}) },
    time: stepISO(t, sf.year),
    stats: {
      mean: +mean.toFixed(4),
      std: +(n > 1 ? Math.sqrt(Math.max(0, sum2 / n - mean * mean)) : 0).toFixed(4),
      min: +mn.toFixed(4), max: +mx.toFixed(4), n
    },
    caveat: 'no bathymetry mask in the Worker (grid is client-side) — mask against the wet-cell field client-side for exact ocean-only stats',
    provenance: sf.provenance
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
  const sf = await samplerFor(c)
  if ('error' in sf) return bad(c, sf.error)
  const times: string[] = [], values: number[] = []
  const y0 = sf.year ?? timeOfStep(0).getUTCFullYear()
  for (let i = 0; i < TIME.steps; i++) {
    const d = new Date(Date.UTC(y0, 0, 1) + i * TIME.stepDays * 86400e3)
    times.push(d.toISOString().slice(0, 10))
    values.push(+sf.sampler.value(varId, lon, lat, depth, tNorm(i)).toFixed(4))
  }
  return c.json({
    schema: 'varuna.timeseries.v2',
    request: { lon, lat, var: varId, depth, ...(sf.year ? { year: sf.year } : {}) },
    time: times, values,
    provenance: sf.provenance
  })
})

// ============================================================================
// LIVE observation feed — the "instant" data architecture
//
// Problem: fetching the whole live fleet from ERDDAP (Ifremer/OSMC/IOOS)
// takes minutes — far too slow to ever put a user in front of.
// Solution: three-tier serving, so the end user always gets an instant answer:
//   T0  static snapshot  — pre-packed observations.json ships with the app,
//                          loads in one round-trip at boot (always instant)
//   T1  edge cache       — /api/live/* responses are cached on the Cloudflare
//                          edge (Cache API). Cache hits return in ~ms.
//   T2  background revalidate — on a stale hit the cached copy is returned
//                          IMMEDIATELY and refreshed upstream via waitUntil()
//                          (stale-while-revalidate). Only the very first
//                          request of a cold cache pays upstream latency, and
//                          the frontend treats that as an optional background
//                          upgrade — never a blocking load.
// ============================================================================
const IFREMER = 'https://erddap.ifremer.fr/erddap/tabledap'
const LIVE_TTL = 900               // edge cache freshness (s) — 15 min
const LIVE_SWR = 6 * 3600          // serve-stale window (s) — 6 h

const BOX = 'latitude>=-28&latitude<=30&longitude>=38&longitude<=112'

function isoDaysAgo(n: number): string {
  return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10) + 'T00:00:00Z'
}

async function erddapCSV(base: string, query: string, timeoutMs = 25000): Promise<string[][] | null> {
  // '"' must be %-encoded for ERDDAP's Tomcat
  const url = base + '?' + encodeURIComponent(query)
    .replace(/%3D/g, '=').replace(/%26/g, '&').replace(/%2C/g, ',')
    .replace(/%28/g, '(').replace(/%29/g, ')').replace(/%21/g, '!').replace(/%7E/g, '~')
  try {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), timeoutMs)
    const r = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'VARUNA live feed' } })
    clearTimeout(timer)
    if (!r.ok) return null
    const text = await r.text()
    const rows = text.split('\n').filter(l => l.length).map(l => l.split(','))
    return rows.length > 2 ? rows.slice(2) : null   // drop header + units rows
  } catch { return null }
}

/** Cache-first with stale-while-revalidate against the Cloudflare edge cache */
async function cachedJSON(c: any, cacheKeyPath: string, producer: () => Promise<any>) {
  const cache = (caches as any).default
  const key = new Request(new URL(cacheKeyPath, c.req.url).toString())
  const hit = await cache.match(key)
  if (hit) {
    const age = Date.now() - Number(hit.headers.get('x-cached-at') || 0)
    if (age < LIVE_TTL * 1000) {
      return new Response(hit.body, hit)                       // fresh hit — instant
    }
    if (age < LIVE_SWR * 1000) {
      // stale hit — return instantly, refresh in the background
      c.executionCtx?.waitUntil((async () => {
        try {
          const data = await producer()
          if (data) await cache.put(key, jsonResponse(data))
        } catch { /* keep stale copy */ }
      })())
      return new Response(hit.body, hit)
    }
  }
  // cold cache — produce now (first request only), store, return
  const data = await producer()
  if (!data) return c.json({ error: 'upstream unavailable', hint: 'static snapshot at /static/data/real/observations.json remains authoritative' }, 502)
  const res = jsonResponse(data)
  c.executionCtx?.waitUntil(cache.put(key, res.clone()))
  return res
}

function jsonResponse(data: any): Response {
  return new Response(JSON.stringify(data), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': `public, max-age=${LIVE_TTL}, stale-while-revalidate=${LIVE_SWR}`,
      'x-cached-at': String(Date.now())
    }
  })
}

// ---- live fleet index: latest position + time of every active platform ----
// Slim by design (~30 kB): positions/cycles only, no profiles. The frontend
// merges it over the static snapshot and lazily hydrates profiles on click.
api.get('/live/observations', async (c) => {
  return cachedJSON(c, '/__cache/live-observations', async () => {
    const since = isoDaysAgo(30)
    const rows = await erddapCSV(`${IFREMER}/ArgoFloats.csv`,
      `platform_number,cycle_number,time,latitude,longitude&${BOX}&time>=${since}&distinct()`)
    if (!rows) return null
    const latest = new Map<string, string[]>()
    for (const r of rows) {
      const prev = latest.get(r[0])
      if (!prev || r[2] > prev[2]) latest.set(r[0], r)
    }
    const argo = [...latest.values()]
      .sort((a, b) => (a[2] < b[2] ? 1 : -1))
      .map(r => ({
        wmo: r[0], cycle: Math.round(parseFloat(r[1])), time: r[2],
        lat: +parseFloat(r[3]).toFixed(3), lon: +parseFloat(r[4]).toFixed(3)
      }))
      .filter(f => isFinite(f.lat) && isFinite(f.lon))
    return {
      schema: 'varuna.live.fleet.v1',
      generated: new Date().toISOString(),
      window_days: 30,
      counts: { argo: argo.length },
      argo,
      note: 'Slim live index — merge over the static snapshot; hydrate full profiles via /api/live/profile/:wmo',
      provenance: 'Argo GDAC via erddap.ifremer.fr, complete active fleet, edge-cached (SWR)'
    }
  })
})

// ---- lazy profile hydration: full latest profile of one float on demand ----
// A float whose upstream record is unusable (too few levels / no data) gets a
// structured 200 `{available:false}` response — NOT an error status. This is
// negative-cached at the edge like any other result, so the browser console
// stays clean and repeat lookups cost ~ms.
api.get('/live/profile/:wmo', async (c) => {
  const wmo = c.req.param('wmo').replace(/[^0-9]/g, '')
  if (!wmo) return bad(c, 'wmo required')
  const noProfile = () => ({
    schema: 'varuna.live.profile.v1', wmo, available: false,
    generated: new Date().toISOString(),
    note: 'no usable profile upstream for this platform (too few valid levels)'
  })
  return cachedJSON(c, `/__cache/live-profile-${wmo}`, async () => {
    // 480-day window: same as the offline pipeline — yields the full recent
    // drift trajectory (one GPS fix per cycle), not just the newest surfacing.
    // NOTE: deliberately NO 'pres<=10' filter — it 404s for many floats and
    // was the root cause of floats shipping with no movement history.
    const fixes = await erddapCSV(`${IFREMER}/ArgoFloats.csv`,
      `cycle_number,time,latitude,longitude&platform_number="${wmo}"&time>=${isoDaysAgo(480)}&distinct()`)
    if (!fixes) return null                    // upstream down → genuine 502
    if (!fixes.length) return noProfile()      // float has no recent record
    // build trajectory: one fix per cycle, chronological, finite coords only
    const seen = new Set<string>()
    const traj: { cycle: number, lon: number, lat: number, time: string }[] = []
    for (const f of [...fixes].sort((a, b) => (a[1] < b[1] ? -1 : 1))) {
      if (seen.has(f[0])) continue
      const la2 = parseFloat(f[2]), lo2 = parseFloat(f[3])
      // NaN descent fix — do NOT mark the cycle seen: its real surfacing
      // GPS fix follows later in the same cycle
      if (!isFinite(la2) || !isFinite(lo2)) continue
      seen.add(f[0])
      traj.push({ cycle: Math.round(parseFloat(f[0])), lon: +lo2.toFixed(3), lat: +la2.toFixed(3), time: f[1] })
    }
    const trajectory = traj.slice(-24)
    if (!trajectory.length) return noProfile() // no valid GPS fixes at all
    // bin to clean levels (same levels as the offline pipeline)
    const LEVELS = [0, 5, 10, 15, 20, 30, 40, 50, 60, 80, 100, 120, 150, 200, 250, 300,
      400, 500, 600, 700, 800, 900, 1000, 1200, 1400, 1600, 1800, 2000]
    const binCycle = (raw: string[][]) => {
      const buckets = new Map<number, { T: number[], S: number[] }>()
      for (const r of raw) {
        const p = parseFloat(r[0]), T = parseFloat(r[1]), S = parseFloat(r[2])
        if (!isFinite(p) || !isFinite(T) || p < 0 || p > 2100) continue
        let k = 0, best = Infinity
        for (let i = 0; i < LEVELS.length; i++) {
          const d = Math.abs(LEVELS[i] - p)
          if (d < best) { best = d; k = i }
        }
        if (best > Math.max(6, LEVELS[k] * 0.25)) continue
        if (!buckets.has(k)) buckets.set(k, { T: [], S: [] })
        const b = buckets.get(k)!
        b.T.push(T)
        if (isFinite(S) && S > 2 && S < 42) b.S.push(S)
      }
      return [...buckets.keys()].sort((a, b) => a - b).map(k => {
        const b = buckets.get(k)!
        const T = b.T.reduce((s, v) => s + v, 0) / b.T.length
        const row: any = { d: LEVELS[k], T: +T.toFixed(3) }
        if (b.S.length) row.S = +(b.S.reduce((s, v) => s + v, 0) / b.S.length).toFixed(3)
        return row
      })
    }
    // walk the newest surfacings backwards until a cycle yields a usable
    // profile — a thin/failed latest cycle must not blank the whole float
    for (const fix of [...trajectory].reverse().slice(0, 3)) {
      const raw = await erddapCSV(`${IFREMER}/ArgoFloats.csv`,
        `pres,temp,psal&platform_number="${wmo}"&cycle_number=${fix.cycle}`)
      if (!raw) continue
      const profile = binCycle(raw)
      if (profile.length < 6) continue
      return {
        schema: 'varuna.live.profile.v1',
        wmo, cycle: fix.cycle, time: fix.time,
        lat: fix.lat, lon: fix.lon,
        profile,
        trajectory,           // full recent drift history (one fix per cycle)
        generated: new Date().toISOString(),
        provenance: `Argo GDAC via erddap.ifremer.fr, float ${wmo} cycle ${fix.cycle}, edge-cached`
      }
    }
    return noProfile()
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
  const sf = await samplerFor(c)
  if ('error' in sf) return bad(c, sf.error)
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
        const T = sf.sampler.value('temp', lons[i], lats[j], d, tn)
        if (!isFinite(T) || T <= 26) break
        s += (T - 26) * 15
      }
      row.push(+(0.41 * s).toFixed(1))
    }
    values.push(row)
  }
  return c.json({
    schema: 'varuna.tchp.v1', units: 'kJ/cm²',
    time: stepISO(t, sf.year),
    ...(sf.year ? { year: sf.year } : {}),
    lon: lons, lat: lats, values,
    note: 'no land mask in the Worker — mask against bathymetry client-side',
    provenance: sf.year
      ? `computed as ρcp∫(T−26)dz over 0–300 m from REAL NCEP GODAS ${sf.year} temperature`
      : 'computed as ρcp∫(T−26)dz over 0–300 m from REAL WOA23 temperature'
  })
})

// ============================================================ Telegram alerts
// The token must be a Cloudflare secret / .dev.vars binding. Never put a bot
// token in source: old deployments would otherwise keep operating the same bot.
const tgToken = (c: any): string | null =>
  (c.env && (c.env as any).TELEGRAM_BOT_TOKEN) || null
const tgDB = (c: any): D1Like | undefined => c.env && (c.env as any).DB

// Consume each Telegram update, persist the subscriber, and welcome a fresh
// /start at most once. consumeTelegramUpdates advances Telegram's offset and
// claims update_id in D1 before this function performs any send side effect.
async function tgDiscoverChats(
  token: string,
  firstReport = '',
  db?: D1Like
): Promise<{ id: number, name: string }[]> {
  const updates = await consumeTelegramUpdates(token, db)
  const welcomes: Promise<any>[] = []
  const nowS = Date.now() / 1000
  for (const u of updates) {
    const ch = u.message?.chat || u.my_chat_member?.chat || u.channel_post?.chat
    const kicked = u.my_chat_member?.new_chat_member?.status === 'kicked'
    if (ch && kicked) {
      await deactivateTelegramChat(db, ch.id)
    } else if (ch) {
      const name = ch.title || [ch.first_name, ch.last_name].filter(Boolean).join(' ') || ch.username || String(ch.id)
      await rememberTelegramChat(db, { id: ch.id, name })
    }

    const m = u.message
    if (firstReport && m?.chat && typeof m.text === 'string' &&
        /^\/start(?:@\w+)?(?:\s|$)/i.test(m.text.trim()) &&
        nowS - (m.date || 0) < 15 * 60) {
      welcomes.push(telegramAPI(token, 'sendMessage', {
        chat_id: m.chat.id,
        text: '\u2705 <b>Subscribed.</b> Here are the ocean conditions right now:\n\n' + firstReport,
        parse_mode: 'HTML', disable_web_page_preview: true
      }).catch(() => null))
    }
  }
  if (welcomes.length) await Promise.all(welcomes)
  return listTelegramChats(db)
}

// GET/POST /api/telegram/status → bot health + subscribers. The app uses POST
// with { live_report } so a fresh /start receives that report immediately.
const telegramStatus = async (c: any) => {
  const token = tgToken(c)
  if (!token) return c.json({ configured: false, bot: null, chats: [] })
  let liveReport = ''
  if (c.req.method === 'POST') {
    try { liveReport = String((await c.req.json())?.live_report || '').trim() } catch { /* optional body */ }
    if (liveReport.length > 3800) return bad(c, 'live_report too long (max 3800 chars)')
  }
  try {
    const me = await telegramAPI(token, 'getMe')
    if (!me.ok) return c.json({ configured: false, bot: null, chats: [], error: 'bad token' })
    const chats = await tgDiscoverChats(token, liveReport, tgDB(c))
    return c.json({
      configured: true,
      bot: { username: me.result.username, name: me.result.first_name },
      chats: chats.map(ch => ({ id: ch.id, name: ch.name }))
    })
  } catch (e: any) {
    return c.json({ configured: false, bot: null, chats: [], error: String(e?.message || e) }, 502)
  }
}
api.get('/telegram/status', telegramStatus)
api.post('/telegram/status', telegramStatus)

// POST /api/telegram/notify { text, dedupe_key, known_chat_ids?: number[], force?: boolean }
// D1 enforces one delivery per (dedupe_key, chat_id), across browser tabs and
// Worker isolates. Client localStorage remains only a UI/cache optimization.
// force: true (operator-initiated "Send now") bypasses the dedup check and
// delivers to every chat unconditionally — the exactly-once guard exists to
// stop automated repeats, not deliberate manual sends.
api.post('/telegram/notify', async (c) => {
  const token = tgToken(c)
  if (!token) return c.json({ ok: false, error: 'telegram not configured (set TELEGRAM_BOT_TOKEN)' }, 503)
  let body: any
  try { body = await c.req.json() } catch { return bad(c, 'JSON body required') }
  const text = String(body?.text || '').trim()
  if (!text) return bad(c, 'text required')
  if (text.length > 4000) return bad(c, 'text too long (max 4000 chars)')
  const dedupeKey = String(body?.dedupe_key || '').trim()
  if (!dedupeKey) return bad(c, 'dedupe_key required')
  if (dedupeKey.length > 160) return bad(c, 'dedupe_key too long (max 160 chars)')
  const force = body?.force === true
  const db = tgDB(c)
  try {
    const discovered = await tgDiscoverChats(token, '', db)
    const known: number[] = Array.isArray(body?.known_chat_ids)
      ? body.known_chat_ids.filter((n: any) => Number.isFinite(n)).slice(0, 50) : []
    const ids = [...new Set([...discovered.map(ch => ch.id), ...known])]
    if (!ids.length) {
      const me = await telegramAPI(token, 'getMe')
      return c.json({
        ok: false, sent: 0, chats: [],
        error: 'no subscribers yet',
        hint: me.ok ? `Open Telegram, search @${me.result.username} and press START to subscribe.` : 'bot unreachable'
      })
    }
    const results = await Promise.all(ids.map(async id => {
      // force = manual send: still record the claim (so a later auto-send of
      // the same bulletin is treated as already delivered) but never skip.
      const claimed = await claimTelegramDelivery(db, dedupeKey, id)
      if (!claimed && !force)
        return { id, ok: true, duplicate: true, error: null }
      try {
        const r = await telegramAPI(token, 'sendMessage', {
          chat_id: id, text, parse_mode: 'HTML', disable_web_page_preview: true
        })
        if (!r.ok && claimed) await releaseTelegramDelivery(db, dedupeKey, id)
        return { id, ok: !!r.ok, duplicate: false, error: r.ok ? null : r.description }
      } catch (e: any) {
        if (claimed) await releaseTelegramDelivery(db, dedupeKey, id)
        return { id, ok: false, duplicate: false, error: String(e?.message || e) }
      }
    }))
    const sentTo = results.filter(r => r.ok && !r.duplicate).map(r => r.id)
    const duplicateTo = results.filter(r => r.duplicate).map(r => r.id)
    return c.json({
      ok: sentTo.length > 0 || duplicateTo.length > 0,
      sent: sentTo.length,
      duplicates_skipped: duplicateTo.length,
      forced: force || undefined,
      chats: sentTo,
      failed: results.filter(r => !r.ok)
    })
  } catch (e: any) {
    return c.json({ ok: false, error: String(e?.message || e) }, 502)
  }
})
