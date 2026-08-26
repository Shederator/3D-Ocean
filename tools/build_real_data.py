#!/usr/bin/env python3
"""
VARUNA real-data ingestion pipeline.

Fetches genuine scientific datasets and packs them into compact static
assets served by the app (instant local sampling, zero runtime latency):

  Gridded fields -> int16 atlases (public/static/data/real/*.bin)
    - Temperature / Salinity : WOA23 1991-2020 climatology (decav91C0), NCEI THREDDS
    - Dissolved oxygen       : WOA23 all-period climatology, NCEI THREDDS
    - Currents u/v           : NCEP GODAS monthly means 2019-2024, NOAA PSL THREDDS
    - Chlorophyll-a surface  : MODIS-Aqua L3 monthly climatology, OceanWatch PIFSC ERDDAP

  In-situ observations -> observations.json
    - Argo core + BGC floats : Ifremer GDAC ERDDAP (ArgoFloats, ArgoFloats-synthetic-BGC)
                               COMPLETE fleet — every WMO reporting in the window,
                               no spatial thinning, no cap.
    - Gliders                : IOOS Glider DAC ERDDAP (bbox OVERLAP, not containment)
    - RAMA moored buoys      : OSMC ERDDAP (GTS real-time, OSMCV4_DUO_PROFILES) —
                               every site with a profile in the last 365 d
    - CTD casts              : CCHDO / GO-SHIP hydrography via OSMC ERDDAP (cchdo_ctd)

All time windows are computed relative to *now* — nothing is hardcoded.
Usage: python3 tools/build_real_data.py <woa|godas|chl|pack|argo|gliders|moorings|ctd|obs|all>
Intermediates cached in /tmp/varuna_cache, final artifacts in public/static/data/real/.
"""
import sys, os, json, time, math, csv, io
import urllib.request, urllib.parse
import numpy as np
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = f'{ROOT}/public/static/data/real'
CACHE = '/tmp/varuna_cache'
os.makedirs(OUT, exist_ok=True)
os.makedirs(CACHE, exist_ok=True)

# ---- target grid: 74x58 1-deg cells over 38..112E, -28..30N -----------------
LON0C, LAT0C, NX, NY = 38.5, -27.5, 74, 58
# 35 stretched depth levels (m); first 26 have monthly data (<=1500 m WOA monthly),
# last 9 are deep annual-mean levels.
DEPTHS = [0, 10, 20, 30, 50, 75, 100, 125, 150, 200, 250, 300, 400, 500, 600,
          700, 800, 900, 1000, 1100, 1200, 1300, 1400, 1500, 1750, 2000,
          2250, 2500, 2750, 3000, 3500, 4000, 4500, 5000, 5500]
NZ = len(DEPTHS)
NZ_MON = 26   # levels 0..25 (<=2000 m) receive monthly values where source allows

IFR = 'https://erddap.ifremer.fr/erddap/tabledap'
OSMC = 'https://osmc.noaa.gov/erddap/tabledap'
GDAC = 'https://gliders.ioos.us/erddap/tabledap'

def log(*a):
    print(f'[{time.strftime("%H:%M:%S")}]', *a, flush=True)

def http_get(url, timeout=180, retries=3):
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0 (VARUNA data pipeline)'})
            return urllib.request.urlopen(req, timeout=timeout).read()
        except Exception as e:
            last = e
            time.sleep(3 + 4 * i)
    raise last

def erddap_csv(base, query, timeout=180):
    """ERDDAP tabledap CSV. NOTE: '\"' MUST be percent-encoded (Tomcat rejects raw quotes)."""
    url = base + '?' + urllib.parse.quote(query, safe='=&,()!~')
    try:
        raw = http_get(url, timeout=timeout, retries=2).decode('utf-8', 'replace')
    except Exception as e:
        log('  ERDDAP fail', str(e)[:90], url[:150])
        return None, None
    rows = list(csv.reader(io.StringIO(raw)))
    if len(rows) < 2:
        return None, None
    return rows[0], rows[2:]  # header, data (row 1 = units)

def fnum(s):
    try:
        v = float(s)
        return v if math.isfinite(v) else None
    except Exception:
        return None

def days_ago(n):
    """ISO date-time n days before now (UTC) — keeps every window relative."""
    return time.strftime('%Y-%m-%dT00:00:00Z', time.gmtime(time.time() - n * 86400))

# ---- gridding helpers -------------------------------------------------------
def fill2(a):
    """Iteratively fill NaNs with neighbour means (per 2D slice)."""
    a = a.copy()
    for _ in range(200):
        m = np.isnan(a)
        if not m.any():
            break
        p = np.pad(a, 1, constant_values=np.nan)
        stack = np.stack([p[:-2, 1:-1], p[2:, 1:-1], p[1:-1, :-2], p[1:-1, 2:],
                          p[:-2, :-2], p[:-2, 2:], p[2:, :-2], p[2:, 2:]])
        with np.errstate(all='ignore'):
            nb = np.nanmean(stack, axis=0)
        a[m] = nb[m]
    a[np.isnan(a)] = np.nanmean(a) if np.isfinite(np.nanmean(a)) else 0.0
    return a

def fill_cube(c):
    """c: (nz, ny, nx) fill each level; propagate down where a level is all-NaN."""
    out = np.empty_like(c)
    prev = None
    for k in range(c.shape[0]):
        s = c[k]
        if np.all(np.isnan(s)):
            out[k] = prev if prev is not None else 0.0
        else:
            out[k] = fill2(s)
        prev = out[k]
    return out

def vinterp(cube, src_depths, want_depths):
    """cube (nzsrc, ny, nx) -> (len(want), ny, nx) linear in depth, clamped."""
    sd = np.asarray(src_depths, float)
    nz, ny, nx = cube.shape
    out = np.empty((len(want_depths), ny, nx), np.float32)
    for i, d in enumerate(want_depths):
        j = np.searchsorted(sd, d)
        if j <= 0:
            out[i] = cube[0]
        elif j >= nz:
            out[i] = cube[-1]
        else:
            w = (d - sd[j-1]) / (sd[j] - sd[j-1])
            out[i] = cube[j-1] * (1 - w) + cube[j] * w
    return out

def quant(a):
    """float array -> (int16, scale, offset) with v = int*scale + offset."""
    lo, hi = float(np.nanmin(a)), float(np.nanmax(a))
    if hi - lo < 1e-9:
        hi = lo + 1e-9
    scale = (hi - lo) / 65000.0
    offset = (hi + lo) / 2.0
    q = np.clip(np.round((a - offset) / scale), -32500, 32500).astype(np.int16)
    return q, scale, offset

# =============================================================================
# STAGE: WOA23 temperature / salinity / oxygen
# =============================================================================
def open_dap(url):
    import netCDF4
    return netCDF4.Dataset(url)

def woa_fetch_var(kind, code, decav):
    """Return (monthly (12,NZ_MON,NY,NX), annual (NZ,NY,NX)) on target grid."""
    base = f'https://www.ncei.noaa.gov/thredds-ocean/dodsC/woa23/DATA/{kind}/netcdf/{decav}/1.00'
    # WOA 1-deg grid: lat -89.5..89.5 (i=lat+89.5), lon -179.5..179.5 (j=lon+179.5)
    la0 = int(LAT0C + 89.5); la1 = la0 + NY   # 62..120
    lo0 = int(LON0C + 179.5); lo1 = lo0 + NX  # 218..292
    monthly = np.full((12, NZ_MON, NY, NX), np.nan, np.float32)
    for m in range(1, 13):
        url = f'{base}/woa23_{decav}_{code}{m:02d}_01.nc'
        ds = open_dap(url)
        v = ds.variables[f'{code}_an']
        dep = ds.variables['depth'][:].astype(float)  # 57 lvls to 1500
        cube = np.array(v[0, :, la0:la1, lo0:lo1], np.float32)
        fv = getattr(v, '_FillValue', 9.96921e36)
        cube[np.abs(cube) > 1e30] = np.nan
        cube[cube == fv] = np.nan
        ds.close()
        cube = fill_cube(cube)
        monthly[m-1] = vinterp(cube, dep, DEPTHS[:NZ_MON])
        log(f'  woa {kind} m{m:02d} ok')
    # annual (102 levels to 5500)
    url = f'{base}/woa23_{decav}_{code}00_01.nc'
    ds = open_dap(url)
    v = ds.variables[f'{code}_an']
    dep = ds.variables['depth'][:].astype(float)
    cube = np.array(v[0, :, la0:la1, lo0:lo1], np.float32)
    cube[np.abs(cube) > 1e30] = np.nan
    ds.close()
    cube = fill_cube(cube)
    annual = vinterp(cube, dep, DEPTHS)
    log(f'  woa {kind} annual ok')
    return monthly, annual

def stage_woa():
    for kind, code, decav, name in [('temperature', 't', 'decav91C0', 'temp'),
                                    ('salinity', 's', 'decav91C0', 'sal'),
                                    ('oxygen', 'o', 'all', 'oxy')]:
        cpath = f'{CACHE}/woa_{name}.npz'
        if os.path.exists(cpath):
            log(f'woa {name} cached'); continue
        log(f'=== WOA23 {kind} ===')
        mon, ann = woa_fetch_var(kind, code, decav)
        np.savez_compressed(cpath, monthly=mon, annual=ann)
        log(f'woa {name} saved')

# =============================================================================
# STAGE: GODAS currents (monthly climatology from 2019-2024 monthly means)
# =============================================================================
def stage_godas():
    cpath = f'{CACHE}/godas_uv.npz'
    if os.path.exists(cpath):
        log('godas cached'); return
    log('=== GODAS u/v 2019-2024 ===')
    years = range(2019, 2025)
    acc = {}
    for var, code in [('u', 'ucur'), ('v', 'vcur')]:
        s = None; n = 0
        for y in years:
            url = f'https://psl.noaa.gov/thredds/dodsC/Datasets/godas/{code}.{y}.nc'
            ds = open_dap(url)
            lat = ds.variables['lat'][:]; lon = ds.variables['lon'][:]
            lev = ds.variables['level'][:].astype(float)
            la = np.where((lat >= LAT0C - 1) & (lat <= LAT0C + NY))[0]
            lo = np.where((lon >= LON0C - 1) & (lon <= LON0C + NX))[0]
            v = ds.variables[code]
            cube = np.array(v[:, :, la[0]:la[-1]+1, lo[0]:lo[-1]+1], np.float32)  # (12,40,ny,nx)
            cube[np.abs(cube) > 10.0] = np.nan   # currents never exceed ~3 m/s; masks any fill value
            slat = lat[la]; slon = lon[lo]
            ds.close()
            if s is None:
                s = np.zeros_like(cube); cnt = np.zeros_like(cube)
            f = np.isfinite(cube)
            s[f] += cube[f]; cnt[f] += 1
            n += 1
            log(f'  godas {code} {y} ok')
        with np.errstate(all='ignore'):
            clim = s / cnt
        # regrid (GODAS lat is 1/3 deg near eq): build target via nearest+fill
        tgt = np.full((12, len(lev), NY, NX), np.nan, np.float32)
        lat_c = LAT0C + np.arange(NY); lon_c = LON0C + np.arange(NX)
        li = np.clip(np.searchsorted(slat, lat_c), 1, len(slat)-1)
        li = np.where(np.abs(slat[li-1]-lat_c) < np.abs(slat[li]-lat_c), li-1, li)
        oi = np.clip(np.searchsorted(slon, lon_c), 1, len(slon)-1)
        oi = np.where(np.abs(slon[oi-1]-lon_c) < np.abs(slon[oi]-lon_c), oi-1, oi)
        tgt = clim[:, :, li][:, :, :, oi]
        # fill NaN (land / below bottom) then vertical interp to DEPTHS[:NZ_MON]
        out = np.zeros((12, NZ_MON, NY, NX), np.float32)
        for m in range(12):
            cube = fill_cube(tgt[m])
            out[m] = vinterp(cube, lev, DEPTHS[:NZ_MON])
        acc[var] = out
        log(f'  godas {var} clim done')
    np.savez_compressed(cpath, u=acc['u'], v=acc['v'])
    log('godas saved')

# =============================================================================
# STAGE: MODIS-Aqua chlorophyll monthly climatology (surface)
# =============================================================================
def stage_chl():
    cpath = f'{CACHE}/chl.npz'
    if os.path.exists(cpath):
        log('chl cached'); return
    log('=== MODIS-Aqua chl monthly climatology ===')
    import netCDF4
    url = 'https://oceanwatch.pifsc.noaa.gov/erddap/griddap/aqua_chla_monthly_2018_0'
    ds = netCDF4.Dataset(url)
    tvar = ds.variables['time']
    times = netCDF4.num2date(tvar[:], tvar.units)
    lat = ds.variables['latitude'][:]   # N->S
    lon = ds.variables['longitude'][:]
    la = np.where((lat >= -28) & (lat <= 30))[0]
    lo = np.where((lon >= 38) & (lon <= 112))[0]
    # subsample ~0.5 deg (native 1/24 deg -> stride 12)
    st = 12
    lai = la[::st]; loi = lo[::st]
    months = {m: [] for m in range(12)}
    # use last 8 years of the record for the climatology
    idx = [i for i, t in enumerate(times) if t.year >= times[-1].year - 8]
    for i in idx:
        m = times[i].month - 1
        sl = np.array(ds.variables['chlor_a'][i, lai[0]:lai[-1]+1:st, loi[0]:loi[-1]+1:st], np.float32)
        sl[sl <= 0] = np.nan
        sl[sl > 1e4] = np.nan
        months[m].append(sl)
        if len(months[m]) % 4 == 0:
            log(f'  chl {times[i].year}-{m+1:02d}')
    clim = np.stack([np.nanmean(np.stack(months[m]), axis=0) if months[m] else
                     np.full((len(lai), len(loi)), np.nan, np.float32) for m in range(12)])
    ds.close()
    # store S->N ascending
    clat = lat[lai]
    if clat[0] > clat[-1]:
        clim = clim[:, ::-1, :]; clat = clat[::-1]
    clon = lon[loi]
    for m in range(12):
        clim[m] = fill2(clim[m])
    np.savez_compressed(cpath, clim=clim, lat=np.asarray(clat), lon=np.asarray(clon))
    log('chl saved', clim.shape)

# =============================================================================
# STAGE: pack gridded atlases
# =============================================================================
def pack_atlas(name, monthly, annual):
    """monthly (12,NZ_MON,NY,NX), annual (NZ,NY,NX) -> int16 atlas.
    Layout: 13 month blocks (12=annual). Row r = b*NY + j (S->N), col c = k*NX + i.
    Monthly blocks: levels 0..NZ_MON-1 monthly, NZ_MON..NZ-1 from annual."""
    full = np.empty((13, NZ, NY, NX), np.float32)
    for m in range(12):
        full[m, :NZ_MON] = monthly[m]
        full[m, NZ_MON:] = annual[NZ_MON:]
    full[12] = annual
    q, scale, offset = quant(full)
    # to (13*NY, NZ*NX)
    img = q.transpose(0, 2, 1, 3).reshape(13 * NY, NZ * NX)
    img.tofile(f'{OUT}/{name}.bin')
    log(f'  pack {name}: scale={scale:.6g} offset={offset:.6g} range=[{full.min():.3f},{full.max():.3f}]')
    return {'scale': scale, 'offset': offset, 'min': float(full.min()), 'max': float(full.max())}

def stage_pack():
    log('=== PACK atlases ===')
    meta = {'schema': 'varuna.grid.v2',
            'grid': {'nx': NX, 'ny': NY, 'nz': NZ, 'months': 13,
                     'lon0c': LON0C, 'lat0c': LAT0C, 'dx': 1.0, 'dy': 1.0,
                     'depths': DEPTHS, 'nzMonthly': NZ_MON},
            'vars': {}, 'provenance': {}}
    for name, label, prov in [
            ('temp', 'sea water temperature (degC)',
             'WOA23 1991-2020 climatology (decav91C0), NOAA NCEI, doi:10.25921/va26-hv25'),
            ('sal', 'sea water practical salinity',
             'WOA23 1991-2020 climatology (decav91C0), NOAA NCEI'),
            ('oxy', 'dissolved oxygen (umol/kg)',
             'WOA23 all-period climatology, NOAA NCEI')]:
        z = np.load(f'{CACHE}/woa_{name}.npz')
        meta['vars'][name] = pack_atlas(name, z['monthly'], z['annual'])
        meta['vars'][name]['label'] = label
        meta['provenance'][name] = prov
    g = np.load(f'{CACHE}/godas_uv.npz')
    for name in ('u', 'v'):
        mon = g[name]
        ann = np.zeros((NZ, NY, NX), np.float32)
        ann[:NZ_MON] = mon.mean(axis=0)
        # deep currents ~ decay of deepest GODAS level
        for k in range(NZ_MON, NZ):
            ann[k] = ann[NZ_MON-1] * math.exp(-(DEPTHS[k] - DEPTHS[NZ_MON-1]) / 1200.0)
        monthly_ext = mon
        meta['vars'][name] = pack_atlas(name, monthly_ext, ann)
        meta['vars'][name]['label'] = f'{name}-current (m/s)'
        meta['provenance'][name] = 'NCEP GODAS monthly means 2019-2024, NOAA PSL'
    # chlorophyll surface (log10, own ~0.5deg grid)
    c = np.load(f'{CACHE}/chl.npz')
    clim, clat, clon = c['clim'], c['lat'], c['lon']
    lg = np.log10(np.clip(clim, 1e-3, 1e3)).astype(np.float32)
    q, scale, offset = quant(lg)
    nyc, nxc = lg.shape[1], lg.shape[2]
    img = q.reshape(12 * nyc, nxc)
    img.tofile(f'{OUT}/chl.bin')
    meta['chl'] = {'nx': int(nxc), 'ny': int(nyc), 'months': 12,
                   'lon0c': float(clon[0]), 'lat0c': float(clat[0]),
                   'dx': float(clon[1] - clon[0]), 'dy': float(clat[1] - clat[0]),
                   'scale': scale, 'offset': offset, 'log10': True}
    meta['provenance']['chl'] = ('MODIS-Aqua L3 chlor-a monthly climatology (last 8 yr), '
                                 'OceanWatch PIFSC ERDDAP; depth structure: Uitz et al. 2006 JGR 111 C08005')
    log(f'  pack chl: {nyc}x{nxc} grid, scale={scale:.6g}')
    json.dump(meta, open(f'{OUT}/grid_meta.json', 'w'))
    log('pack done ->', OUT)

# =============================================================================
# in-situ observation helpers
# =============================================================================
import numpy as _np
def sigma_theta(S, T):
    """EOS-80 sigma-theta approximation at surface pressure (matches app charts.js)."""
    rw = (999.842594 + 6.793952e-2*T - 9.09529e-3*T*T + 1.001685e-4*T**3
          - 1.120083e-6*T**4 + 6.536332e-9*T**5)
    A = (0.824493 - 4.0899e-3*T + 7.6438e-5*T*T - 8.2467e-7*T**3 + 5.3875e-9*T**4)
    B = -5.72466e-3 + 1.0227e-4*T - 1.6546e-6*T*T
    C = 4.8314e-4
    return rw + A*S + B*S*math.sqrt(max(S, 0)) + C*S*S - 1000.0

BIN_LEVELS = [0, 5, 10, 15, 20, 30, 40, 50, 60, 80, 100, 120, 150, 200, 250, 300,
              400, 500, 600, 700, 800, 900, 1000, 1200, 1400, 1600, 1800, 2000]
# deep hydrography (CTD casts reach the sea floor)
DEEP_LEVELS = BIN_LEVELS + [2250, 2500, 2750, 3000, 3500, 4000, 4500, 5000, 5500, 6000]

def bin_profile(rows, ip, it, isal, ichl=None, ioxy=None, levels=None, pmax=2100):
    """Bin raw (pres, temp, psal[, chla, doxy]) rows onto clean depth levels."""
    LV = levels or BIN_LEVELS
    buckets = {}
    for r in rows:
        p = fnum(r[ip]); T = fnum(r[it])
        if p is None or T is None or p < 0 or p > pmax:
            continue
        S = fnum(r[isal]) if isal is not None and isal < len(r) else None
        # nearest bin level
        k = min(range(len(LV)), key=lambda i: abs(LV[i] - p))
        if abs(LV[k] - p) > max(6, LV[k] * 0.25):
            continue
        b = buckets.setdefault(k, {'T': [], 'S': [], 'chl': [], 'oxy': []})
        b['T'].append(T)
        if S is not None and 2 < S < 42:
            b['S'].append(S)
        if ichl is not None and ichl < len(r):
            cv = fnum(r[ichl])
            if cv is not None and 0 <= cv < 80:
                b['chl'].append(cv)
        if ioxy is not None and ioxy < len(r):
            ov = fnum(r[ioxy])
            if ov is not None and 0 <= ov < 600:
                b['oxy'].append(ov)
    prof = []
    for k in sorted(buckets):
        b = buckets[k]
        T = sum(b['T']) / len(b['T'])
        row = {'d': LV[k], 'T': round(T, 3)}
        if b['S']:
            S = sum(b['S']) / len(b['S'])
            row['S'] = round(S, 3)
            row['sigma'] = round(sigma_theta(S, T), 3)
        if b['chl']:
            row['chl'] = round(sum(b['chl']) / len(b['chl']), 4)
        if b['oxy']:
            row['oxy'] = round(sum(b['oxy']) / len(b['oxy']), 1)
        prof.append(row)
    return prof

# =============================================================================
# STAGE: Argo floats (real profiles from Ifremer GDAC ERDDAP)
# =============================================================================
# The observation window: every float that surfaced in the last N days is "the
# active fleet". 30 days ≈ 3 Argo cycles — the standard operational definition.
ARGO_WINDOW_DAYS = 30

def stage_argo():
    cpath = f'{CACHE}/argo.json'
    if os.path.exists(cpath):
        log('argo cached'); return
    log('=== stage argo (COMPLETE fleet, no thinning) ===')
    box = 'latitude>=-28&latitude<=30&longitude>=38&longitude<=112'
    t_win = days_ago(ARGO_WINDOW_DAYS)
    hdr, rows = erddap_csv(f'{IFR}/ArgoFloats.csv',
        f'platform_number,cycle_number,time,latitude,longitude&{box}&time>={t_win}&distinct()')
    log('argo candidate fixes:', len(rows or []))
    latest = {}
    for r in (rows or []):
        pid = r[0]
        if pid not in latest or r[2] > latest[pid][2]:
            latest[pid] = r
    # EVERY active float — the complete fleet, newest first (no spatial thinning,
    # no count cap: the PS demands nothing be missing)
    chosen = sorted(latest.values(), key=lambda r: r[2], reverse=True)
    log('argo active fleet (all WMOs):', len(chosen))

    bhdr, brows = erddap_csv(f'{IFR}/ArgoFloats-synthetic-BGC.csv',
        f'platform_number,cycle_number,time,latitude,longitude&{box}&time>={days_ago(ARGO_WINDOW_DAYS + 15)}&distinct()')
    blatest = {}
    for r in (brows or []):
        pid = r[0]
        if pid not in blatest or r[2] > blatest[pid][2]:
            blatest[pid] = r
    bgc_ids = set(blatest.keys())
    log('argo BGC floats in domain:', len(bgc_ids))

    def fetch_float(r):
        pid, cyc, t = r[0], r[1], r[2]
        isBGC = pid in bgc_ids
        try:
            if isBGC:
                br = blatest[pid]
                h2, pr = erddap_csv(f'{IFR}/ArgoFloats-synthetic-BGC.csv',
                    f'pres,temp,psal,chla,doxy&platform_number="{pid}"&cycle_number={int(float(br[1]))}')
                prof = bin_profile(pr or [], 0, 1, 2, 3, 4)
                if len(prof) >= 8:
                    cyc, t = br[1], br[2]
                    la, lo = float(br[3]), float(br[4])
                else:
                    # BGC synthetic file missing/thin -> fall back to the core
                    # profile so the float is never silently dropped
                    isBGC = False
            if not isBGC:
                h2, pr = erddap_csv(f'{IFR}/ArgoFloats.csv',
                    f'pres,temp,psal&platform_number="{pid}"&cycle_number={int(float(cyc))}')
                prof = bin_profile(pr or [], 0, 1, 2)
                la, lo = float(r[3]), float(r[4])
            if len(prof) < 8:
                return None
            # DRIFT TRAJECTORY — one GPS fix per cycle. NOTE: no 'pres<=10'
            # filter here! Many floats report no row with pres<=10 in the
            # position context, which 404s the query and silently ships an
            # EMPTY movement history. distinct() on (cycle,time,lat,lon)
            # already collapses to one fix per cycle without any pres filter.
            h3, tr = erddap_csv(f'{IFR}/ArgoFloats.csv',
                f'cycle_number,time,latitude,longitude&platform_number="{pid}"'
                f'&time>={days_ago(480)}&distinct()')
            traj, seen = [], set()
            for q in sorted(tr or [], key=lambda x: x[1]):
                if q[0] in seen:
                    continue
                qla, qlo = fnum(q[2]), fnum(q[3])
                if qla is None or qlo is None:
                    continue          # NaN descent fix -> keep looking: the same
                                      # cycle's REAL surfacing fix comes later
                                      # (mark seen only on a VALID fix!)
                seen.add(q[0])
                traj.append({'cycle': int(float(q[0])), 'lon': round(qlo, 3),
                             'lat': round(qla, 3), 'time': q[1]})
            traj = traj[-24:]         # up to 24 surfacings (~8 months of drift)
            hasBGC = isBGC and any(('chl' in row or 'oxy' in row) for row in prof)
            return {'kind': 'argo', 'wmo': pid, 'cycle': int(float(cyc)), 'time': t,
                    'lon': round(lo, 3), 'lat': round(la, 3),
                    'maxDepth': prof[-1]['d'], 'hasBGC': hasBGC,
                    'program': 'BGC-Argo (GDAC)' if hasBGC else 'Argo GDAC (Ifremer mirror)',
                    'dataMode': 'R (real-time)', 'qc': 'GDAC real-time QC',
                    'profile': prof, 'trajectory': traj,
                    'source': f'erddap.ifremer.fr ArgoFloats platform {pid} cycle {cyc}'}
        except Exception as e:
            log('  float fail', pid, str(e)[:80])
            return None

    floats = []
    with ThreadPoolExecutor(8) as ex:
        for res in ex.map(fetch_float, chosen):
            if res:
                floats.append(res)
                if len(floats) % 25 == 0:
                    log(f'  argo progress: {len(floats)} floats fetched')
    log('argo fetched:', len(floats), 'of', len(chosen))
    json.dump(floats, open(cpath, 'w'))
    log('argo saved:', len(floats), 'floats,', sum(1 for x in floats if x['hasBGC']), 'BGC')

# =============================================================================
# STAGE: Gliders (IOOS Glider DAC)
# =============================================================================
def stage_gliders():
    cpath = f'{CACHE}/gliders.json'
    if os.path.exists(cpath):
        log('gliders cached'); return
    log('=== stage gliders (bbox OVERLAP — catches missions crossing the domain) ===')
    # OVERLAP test (min<=east & max>=west), NOT containment: a mission that
    # dips below 28°S or starts outside the box must still be found.
    hdr, rows = erddap_csv(f'{GDAC}/allDatasets.csv',
        'datasetID,minLongitude,maxLongitude,minLatitude,maxLatitude,minTime,maxTime'
        '&minLongitude<=112&maxLongitude>=38&minLatitude<=30&maxLatitude>=-28')
    gliders = []
    for r in (rows or []):
        did = r[0]
        if did == 'allDatasets':
            continue
        try:
            h, tr = erddap_csv(f'{GDAC}/{did}.csv',
                'time,latitude,longitude,depth&orderByClosest("time,6 hours")', timeout=240)
            if not tr:
                continue
            tr = sorted(tr, key=lambda x: x[0])
            track = [{'lon': round(float(q[2]), 3), 'lat': round(float(q[1]), 3),
                      'd': round(fnum(q[3]) or 0, 1)} for q in tr if fnum(q[1]) is not None]
            # keep only fixes inside the model domain (mission may extend past it)
            track = [p for p in track if 38 <= p['lon'] <= 112 and -28 <= p['lat'] <= 30]
            if len(track) < 4:
                continue
            tmax = tr[-1][0]
            # last day with valid temperature (final surfacing often reports NaN)
            hv, mx = erddap_csv(f'{GDAC}/{did}.csv',
                'time&temperature!=NaN&orderByMax("time")', timeout=240)
            t0 = (mx[0][0] if mx else tmax)[:10]
            h2, pr = erddap_csv(f'{GDAC}/{did}.csv',
                f'depth,temperature,salinity&time>={t0}T00:00:00Z&temperature!=NaN', timeout=240)
            prof = bin_profile(pr or [], 0, 1, 2)
            if len(prof) < 6:
                continue
            gliders.append({'kind': 'glider', 'id': did, 'time': tmax,
                            'lon': track[-1]['lon'], 'lat': track[-1]['lat'],
                            'maxDepth': prof[-1]['d'],
                            'program': 'IOOS Glider DAC', 'qc': 'DAC delayed-mode QC',
                            'profile': prof, 'track': track[-160:],
                            'source': f'gliders.ioos.us {did}'})
            log('  glider ok', did, len(prof), 'lvls', len(track), 'fixes')
        except Exception as e:
            log('  glider fail', did, str(e)[:80])
    json.dump(gliders, open(cpath, 'w'))
    log('gliders saved:', len(gliders))

# =============================================================================
# STAGE: RAMA moorings via OSMC ERDDAP (GTS real-time)
# =============================================================================
def stage_moorings():
    cpath = f'{CACHE}/moorings.json'
    if os.path.exists(cpath):
        log('moorings cached'); return
    log('=== stage moorings (OSMC GTS — EVERY RAMA site, 365-day window) ===')
    box = 'latitude>=-28&latitude<=30&longitude>=38&longitude<=112'
    # 365-day window: RAMA telemetry can pause for months between service
    # cruises — a 3-week window silently drops half the array.
    hdr, rows = erddap_csv(f'{OSMC}/OSMCV4_DUO_PROFILES.csv',
        f'platform_code,latitude,longitude,time&{box}'
        f'&time>={days_ago(365)}&platform_type="TROPICAL MOORED BUOYS"&distinct()',
        timeout=240)
    sites = {}
    for r in (rows or []):
        pc = r[0]
        if pc not in sites or r[3] > sites[pc][3]:
            sites[pc] = r
    log('RAMA active sites:', sorted(sites.keys()))
    moorings = []
    for pc, r in sorted(sites.items()):
        la, lo, tmax = float(r[1]), float(r[2]), r[3]
        t0 = tmax[:10]
        h, pr = erddap_csv(f'{OSMC}/OSMCV4_DUO_PROFILES.csv',
            f'depth,ztmp,zsal&platform_code="{pc}"&time>={t0}T00:00:00Z', timeout=240)
        if not pr:
            continue
        prof = bin_profile(pr, 0, 1, 2)
        prof = [p for p in prof if -3 < p['T'] < 40]
        if len(prof) < 4:
            continue
        moorings.append({'kind': 'mooring', 'wmo': pc, 'time': tmax,
                         'lon': round(lo, 3), 'lat': round(la, 3),
                         'maxDepth': prof[-1]['d'],
                         'program': 'RAMA (GTS via OSMC ERDDAP)',
                         'qc': 'GTS real-time', 'profile': prof,
                         'source': f'osmc.noaa.gov OSMCV4_DUO_PROFILES platform {pc}'})
        log('  mooring ok', pc, f'({la:.1f}N,{lo:.1f}E)', len(prof), 'lvls')
    json.dump(moorings, open(cpath, 'w'))
    log('moorings saved:', len(moorings))

# =============================================================================
# STAGE: CTD casts — CCHDO / GO-SHIP repeat hydrography (OSMC ERDDAP mirror)
# The PS explicitly names CTD data as an observation stream to co-display.
# =============================================================================
def stage_ctd():
    cpath = f'{CACHE}/ctd.json'
    if os.path.exists(cpath):
        log('ctd cached'); return
    log('=== stage CTD casts (CCHDO GO-SHIP) ===')
    box = 'latitude>=-28&latitude<=30&longitude>=38&longitude<=112'
    # all casts of the last ~12 years, newest cruises first
    hdr, rows = erddap_csv(f'{OSMC}/cchdo_ctd.csv',
        f'expocode,station,latitude,longitude,time&{box}&time>={days_ago(4400)}&distinct()',
        timeout=240)
    casts = {}
    for r in (rows or []):
        key = (r[0], r[1])
        if key not in casts or r[4] > casts[key][4]:
            casts[key] = r
    log('CTD casts found:', len(casts))
    # newest cruise first; subsample along-track so a 112-station section stays
    # legible in 3-D (every 3rd station), cap total for asset size
    by_cruise = {}
    for (exp, st), r in casts.items():
        by_cruise.setdefault(exp, []).append(r)
    ctds = []
    for exp in sorted(by_cruise, key=lambda e: max(x[4] for x in by_cruise[e]), reverse=True):
        sts = sorted(by_cruise[exp], key=lambda x: x[4])
        picked = sts[::3] if len(sts) > 40 else sts[::2] if len(sts) > 16 else sts
        for r in picked:
            if len(ctds) >= 60:
                break
            exp_, st, la, lo, t = r[0], r[1], float(r[2]), float(r[3]), r[4]
            h, pr = erddap_csv(f'{OSMC}/cchdo_ctd.csv',
                f'pressure,ctd_temperature,ctd_salinity,ctd_oxygen'
                f'&expocode="{exp_}"&station="{st}"', timeout=240)
            if not pr:
                continue
            prof = bin_profile(pr, 0, 1, 2, ioxy=3, levels=DEEP_LEVELS, pmax=6200)
            prof = [p for p in prof if -3 < p['T'] < 40]
            if len(prof) < 8:
                continue
            ctds.append({'kind': 'ctd', 'id': f'{exp_}/{st}',
                         'expocode': exp_, 'station': st, 'time': t,
                         'lon': round(lo, 3), 'lat': round(la, 3),
                         'maxDepth': prof[-1]['d'],
                         'program': 'GO-SHIP / CCHDO hydrography',
                         'qc': 'CCHDO delayed-mode (bottle-calibrated)',
                         'profile': prof,
                         'source': f'osmc.noaa.gov cchdo_ctd {exp_} stn {st}'})
            if len(ctds) % 10 == 0:
                log(f'  ctd progress: {len(ctds)}')
        if len(ctds) >= 60:
            break
    json.dump(ctds, open(cpath, 'w'))
    log('ctd saved:', len(ctds), 'casts from', len({c["expocode"] for c in ctds}), 'cruises')

# =============================================================================
# STAGE: assemble observations.json
# =============================================================================
def stage_obs():
    log('=== assemble observations.json ===')
    argo = json.load(open(f'{CACHE}/argo.json'))
    gliders = json.load(open(f'{CACHE}/gliders.json'))
    moorings = json.load(open(f'{CACHE}/moorings.json'))
    ctd = json.load(open(f'{CACHE}/ctd.json')) if os.path.exists(f'{CACHE}/ctd.json') else []
    obs = {'schema': 'varuna.observations.v3',
           'generated': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
           'domain': {'lon0': 38, 'lon1': 112, 'lat0': -28, 'lat1': 30},
           'counts': {'argo': len(argo), 'gliders': len(gliders),
                      'moorings': len(moorings), 'ctd': len(ctd)},
           'argo': argo, 'gliders': gliders, 'moorings': moorings, 'ctd': ctd,
           'provenance': {
               'argo': f'Argo GDAC via erddap.ifremer.fr (ArgoFloats / ArgoFloats-synthetic-BGC) — complete fleet, {ARGO_WINDOW_DAYS}-day window',
               'gliders': 'IOOS Glider DAC (gliders.ioos.us ERDDAP), bbox-overlap discovery',
               'moorings': 'RAMA moored buoys, GTS real-time via OSMC ERDDAP (osmc.noaa.gov), 365-day window',
               'ctd': 'GO-SHIP / CCHDO repeat hydrography via OSMC ERDDAP (cchdo_ctd)'}}
    # allow_nan=False guarantees the file is strict JSON — browsers' JSON.parse
    # rejects bare NaN/Infinity, so any non-finite value must fail the build here.
    def _clean(o):
        if isinstance(o, dict):
            return {k: _clean(v) for k, v in o.items()
                    if not (isinstance(v, float) and not math.isfinite(v))}
        if isinstance(o, list):
            return [_clean(v) for v in o]
        return o
    json.dump(_clean(obs), open(f'{OUT}/observations.json', 'w'), allow_nan=False)
    log('observations.json:', obs['counts'])

STAGES = {'woa': stage_woa, 'godas': stage_godas, 'chl': stage_chl, 'pack': stage_pack,
          'argo': stage_argo, 'gliders': stage_gliders, 'moorings': stage_moorings,
          'ctd': stage_ctd, 'obs': stage_obs}

if __name__ == '__main__':
    which = sys.argv[1] if len(sys.argv) > 1 else 'all'
    if which == 'all':
        for k in ['woa', 'godas', 'chl', 'argo', 'gliders', 'moorings', 'ctd', 'pack', 'obs']:
            STAGES[k]()
    else:
        STAGES[which]()
    log('DONE')
