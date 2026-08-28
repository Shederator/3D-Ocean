#!/usr/bin/env python3
"""
VARUNA per-year data pipeline — the "time machine" backend.

For every requested year it fetches GENUINE per-year scientific data and
packs it in the exact varuna.grid.v3 int8-block format the frontend
already decodes (decodeAtlasI8 + createSampler):

  Gridded fields -> public/static/data/real/years/<year>/{temp,sal,u,v,chl}.i8.bin.gz
    - Temperature   : NCEP GODAS monthly means for that year (pottmp, K -> degC)
    - Salinity      : NCEP GODAS monthly means (salt, kg/kg -> PSU)
    - Currents u/v  : NCEP GODAS monthly means (ucur/vcur, m/s)
    - Chlorophyll-a : ESA OC-CCI v6.0 monthly (OceanWatch PIFSC ERDDAP),
                      genuine per-year monthly composites (1997->present)
    - Oxygen        : NO per-year gridded product exists at this resolution.
                      Year packs ship WITHOUT an oxy atlas; the app reuses the
                      WOA23 climatology and the provenance says so honestly.

  Observations -> public/static/data/real/years/<year>/observations.json
    - Argo floats   : Ifremer GDAC ERDDAP — every float that surfaced in the
                      domain during that year, with its full in-year drift
                      trajectory and a genuine binned profile
    - Gliders       : IOOS Glider DAC ERDDAP, missions overlapping year+bbox
    - RAMA moorings : OSMC GTS mirror (real-time feed; older years may be
                      empty — reported honestly as zero)
    - CTD casts     : CCHDO / GO-SHIP via OSMC ERDDAP, casts in that year

  Index -> public/static/data/real/years/index.json  (schema varuna.years.v1)

Partial years (e.g. the year in progress) pad missing months with the mean
of the real months and record monthsReal so the UI can flag it.

Usage:
  python3 tools/build_year_data.py 2019-2025 [all|fields|obs]
  python3 tools/build_year_data.py 2021 fields
  python3 tools/build_year_data.py index

Intermediates cached in /tmp/varuna_cache (stages resume after a crash).
"""
import sys, os, json, time, math, csv, io, gzip
import urllib.request, urllib.parse
import numpy as np
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REAL = f'{ROOT}/public/static/data/real'
YOUT = f'{REAL}/years'
# NOTE: /tmp is a ~1GB tmpfs — 25+ years of GODAS caches would overflow it
# and vanish on sandbox reset. Use real disk so stages survive restarts.
CACHE = os.environ.get('VARUNA_CACHE', '/home/user/varuna_cache')
os.makedirs(YOUT, exist_ok=True)
os.makedirs(CACHE, exist_ok=True)

# ---- target grid: identical to the base pack -------------------------------
LON0C, LAT0C, NX, NY = 38.5, -27.5, 74, 58
DEPTHS = [0, 10, 20, 30, 50, 75, 100, 125, 150, 200, 250, 300, 400, 500, 600,
          700, 800, 900, 1000, 1100, 1200, 1300, 1400, 1500, 1750, 2000,
          2250, 2500, 2750, 3000, 3500, 4000, 4500, 5000, 5500]
NZ = len(DEPTHS)
NZ_MON = 26

IFR = 'https://erddap.ifremer.fr/erddap/tabledap'
OSMC = 'https://osmc.noaa.gov/erddap/tabledap'
GDAC = 'https://gliders.ioos.us/erddap/tabledap'
CCI = 'https://oceanwatch.pifsc.noaa.gov/erddap/griddap/esa-cci-chla-monthly-v6-0'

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
    url = base + '?' + urllib.parse.quote(query, safe='=&,()!~')
    try:
        raw = http_get(url, timeout=timeout, retries=2).decode('utf-8', 'replace')
    except Exception as e:
        log('  ERDDAP fail', str(e)[:90], url[:150])
        return None, None
    rows = list(csv.reader(io.StringIO(raw)))
    if len(rows) < 2:
        return None, None
    return rows[0], rows[2:]

def fnum(s):
    try:
        v = float(s)
        return v if math.isfinite(v) else None
    except Exception:
        return None

# ---- gridding helpers (identical maths to build_real_data.py) --------------
def fill2(a):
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

def repack_blocks(arr2d, nblk_rows, nblk_cols, blk_h, blk_w):
    """Per-block int8 quantization — identical to tools/repack_int8.py."""
    scales = np.zeros((nblk_rows, nblk_cols), np.float32)
    offsets = np.zeros((nblk_rows, nblk_cols), np.float32)
    q = np.zeros(arr2d.shape, np.int8)
    err_max = 0.0
    for r in range(nblk_rows):
        for c in range(nblk_cols):
            blk = arr2d[r*blk_h:(r+1)*blk_h, c*blk_w:(c+1)*blk_w]
            lo, hi = float(blk.min()), float(blk.max())
            scale = (hi - lo) / 254.0 if hi > lo else 1.0
            off = (hi + lo) / 2.0
            qb = np.clip(np.round((blk - off) / scale), -127, 127).astype(np.int8)
            q[r*blk_h:(r+1)*blk_h, c*blk_w:(c+1)*blk_w] = qb
            rec = qb.astype(np.float32) * scale + off
            err_max = max(err_max, float(np.abs(rec - blk).max()))
            scales[r, c] = scale
            offsets[r, c] = off
    return q, scales, offsets, err_max

def open_dap(url):
    import netCDF4
    return netCDF4.Dataset(url)

# =============================================================================
# GODAS per-year fields (temp / sal / u / v) — genuine reanalysis for the year
# =============================================================================
GODAS_VARS = [('temp', 'pottmp'), ('sal', 'salt'), ('u', 'ucur'), ('v', 'vcur')]

def godas_year(year, code):
    """Return (monthly (nMon, NZ, NY, NX) on target grid, nMon real months)."""
    cpath = f'{CACHE}/y{year}_godas_{code}.npz'
    if os.path.exists(cpath):
        z = np.load(cpath)
        return z['cube'], int(z['nmon'])
    url = f'https://psl.noaa.gov/thredds/dodsC/Datasets/godas/{code}.{year}.nc'
    ds = open_dap(url)
    lat = np.asarray(ds.variables['lat'][:], float)
    lon = np.asarray(ds.variables['lon'][:], float)
    lev = np.asarray(ds.variables['level'][:], float)
    la = np.where((lat >= LAT0C - 1) & (lat <= LAT0C + NY))[0]
    lo = np.where((lon >= LON0C - 1) & (lon <= LON0C + NX))[0]
    v = ds.variables[code]
    nmon = v.shape[0]
    # PSL THREDDS intermittently answers LARGE OPeNDAP slices with all-zero
    # buffers (observed live). Fetch month-by-month and verify each chunk:
    # a valid GODAS chunk always contains fill values (land) and in-band ocean
    # values; an all-zero buffer is a corrupt response -> retry.
    band = {'pottmp': (250.0, 320.0), 'salt': (0.001, 0.06)}.get(code, (-10.0, 10.0))
    chunks = []
    for mth in range(nmon):
        got = None
        for attempt in range(6):
            try:
                sl = np.array(v[mth, :, la[0]:la[-1]+1, lo[0]:lo[-1]+1], np.float32)
            except Exception as e:
                log(f'  godas {code} {year} m{mth+1}: fetch error {str(e)[:80]}, retry')
                time.sleep(4 + 6 * attempt)
                continue
            frac = float(((sl > band[0]) & (sl < band[1])).mean())
            if frac > 0.01:
                got = sl
                break
            log(f'  godas {code} {year} m{mth+1}: corrupt response '
                f'(in-band {frac:.1%}), retry {attempt+1}')
            time.sleep(4 + 6 * attempt)
        if got is None:
            ds.close()
            raise RuntimeError(f'godas {code} {year} month {mth+1}: '
                               f'THREDDS keeps returning corrupt data')
        chunks.append(got)
    raw = np.stack(chunks)                    # (nMon, nlev, ny, nx)
    slat, slon = lat[la], lon[lo]
    ds.close()
    # mask fill values / physically impossible values, then convert units
    if code == 'pottmp':
        raw[(raw < 250.0) | (raw > 320.0)] = np.nan   # Kelvin sanity band
        raw = raw - 273.15                            # K -> degC
    elif code == 'salt':
        raw[(raw < 0.001) | (raw > 0.06)] = np.nan    # kg/kg sanity band
        raw = raw * 1000.0                            # kg/kg -> PSU
    else:
        raw[np.abs(raw) > 10.0] = np.nan              # currents never > 10 m/s
    # nearest-neighbour regrid to 1-deg centres (GODAS lat is 1/3 deg near eq)
    lat_c = LAT0C + np.arange(NY); lon_c = LON0C + np.arange(NX)
    li = np.clip(np.searchsorted(slat, lat_c), 1, len(slat)-1)
    li = np.where(np.abs(slat[li-1]-lat_c) < np.abs(slat[li]-lat_c), li-1, li)
    oi = np.clip(np.searchsorted(slon, lon_c), 1, len(slon)-1)
    oi = np.where(np.abs(slon[oi-1]-lon_c) < np.abs(slon[oi]-lon_c), oi-1, oi)
    tgt = raw[:, :, li][:, :, :, oi]                  # (nMon, nlev, NY, NX)
    out = np.zeros((nmon, NZ, NY, NX), np.float32)
    for m in range(nmon):
        cube = fill_cube(tgt[m])
        out[m] = vinterp(cube, lev, DEPTHS)           # full-depth per-year interp
    np.savez_compressed(cpath, cube=out, nmon=nmon)
    log(f'  godas {code} {year}: {nmon} months ok')
    return out, nmon

# =============================================================================
# ESA OC-CCI v6.0 chlorophyll — genuine per-year monthly composites
# =============================================================================
def cci_chl_year(year):
    """Return (monthly log-space stack (12, nyc, nxc) NaN for missing months,
    latc, lonc, monthsReal list)."""
    cpath = f'{CACHE}/y{year}_chl.npz'
    if os.path.exists(cpath):
        z = np.load(cpath)
        return z['clim'], z['lat'], z['lon'], list(z['months'])
    import netCDF4
    ds = netCDF4.Dataset(CCI)
    tvar = ds.variables['time']
    times = netCDF4.num2date(tvar[:], tvar.units)
    lat = np.asarray(ds.variables['latitude'][:], float)
    lon = np.asarray(ds.variables['longitude'][:], float)
    la = np.where((lat >= -28) & (lat <= 30))[0]
    lo = np.where((lon >= 38) & (lon <= 112))[0]
    st = 12   # native 1/24 deg -> ~0.5 deg
    lai = la[::st]; loi = lo[::st]
    nyc, nxc = len(lai), len(loi)
    clim = np.full((12, nyc, nxc), np.nan, np.float32)
    months_real = []
    idx_by_month = {}
    for i, t in enumerate(times):
        if t.year == year:
            idx_by_month[t.month - 1] = i
    for m in range(12):
        if m not in idx_by_month:
            continue
        i = idx_by_month[m]
        sl = np.array(ds.variables['chlor_a'][i, lai[0]:lai[-1]+1:st, loi[0]:loi[-1]+1:st], np.float32)
        sl[sl <= 0] = np.nan
        sl[sl > 1e4] = np.nan
        valid = float(np.isfinite(sl).mean())
        if valid < 0.05:
            log(f'  cci chl {year}-{m+1:02d}: only {valid:.0%} valid, skipping month')
            continue
        clim[m] = sl
        months_real.append(m)
        log(f'  cci chl {year}-{m+1:02d} ok ({valid:.0%} valid)')
    clat = lat[lai]; clon = lon[loi]
    if clat[0] > clat[-1]:                    # store S->N ascending
        clim = clim[:, ::-1, :]; clat = clat[::-1]
    for m in months_real:
        clim[m] = fill2(clim[m])
    ds.close()
    np.savez_compressed(cpath, clim=clim, lat=np.asarray(clat), lon=np.asarray(clon),
                        months=np.asarray(months_real))
    return clim, clat, clon, months_real

# =============================================================================
# pack per-year atlases (varuna.grid.v3, int8 per-block, gzip)
# =============================================================================
def pack_year_fields(year):
    ydir = f'{YOUT}/{year}'
    os.makedirs(ydir, exist_ok=True)
    meta_path = f'{ydir}/grid_meta_v3.json'
    if os.path.exists(meta_path) and all(
            os.path.exists(f'{ydir}/{n}.i8.bin.gz') for n in ('temp', 'sal', 'u', 'v', 'chl')):
        log(f'{year} fields already packed'); return
    log(f'=== {year} GRIDDED FIELDS (GODAS + ESA CCI) ===')
    meta = {'schema': 'varuna.grid.v3', 'year': year,
            'grid': {'nx': NX, 'ny': NY, 'nz': NZ, 'months': 13,
                     'lon0c': LON0C, 'lat0c': LAT0C, 'dx': 1.0, 'dy': 1.0,
                     'depths': DEPTHS, 'nzMonthly': NZ_MON},
            'vars': {}, 'chl': None,
            'encoding': 'int8 per-block (month x level), gzip; value = q*scale[m][k] + offset[m][k]',
            'block': {'h': NY, 'w': NX},
            'generated': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
            'monthsReal': None, 'provenance': {}}
    months_real = 12
    for name, code in GODAS_VARS:
        cube, nmon = godas_year(year, code)   # (nMon, NZ, NY, NX)
        months_real = min(months_real, nmon)
        # sanity: a broken fetch produces constant fields — refuse to ship it
        surf_std = float(np.std(cube[min(4, nmon-1), 0]))
        min_std = {'temp': 0.5, 'sal': 0.1, 'u': 0.01, 'v': 0.01}[name]
        if surf_std < min_std:
            raise RuntimeError(f'{year} {name}: surface std {surf_std:.4g} < {min_std} '
                               f'— source fetch is broken, refusing to write fake data')
        annual = cube.mean(axis=0)            # mean of REAL months only
        full = np.empty((13, NZ, NY, NX), np.float32)
        for m in range(12):
            src = cube[m] if m < nmon else annual   # pad partial year with own mean
            full[m, :NZ_MON] = src[:NZ_MON]
            full[m, NZ_MON:] = annual[NZ_MON:]      # deep levels: annual (base convention)
        full[12] = annual
        img = None
        q, sc, off, err = repack_blocks(full.transpose(0, 2, 1, 3).reshape(13 * NY, NZ * NX),
                                        13, NZ, NY, NX)
        gz = gzip.compress(q.tobytes(), 9)
        open(f'{ydir}/{name}.i8.bin.gz', 'wb').write(gz)
        meta['vars'][name] = {
            'label': {'temp': 'sea water temperature (degC)',
                      'sal': 'sea water practical salinity',
                      'u': 'u-current (m/s)', 'v': 'v-current (m/s)'}[name],
            'min': float(full.min()), 'max': float(full.max()),
            'scales': [round(float(x), 8) for x in sc.ravel()],
            'offsets': [round(float(x), 6) for x in off.ravel()]}
        meta['provenance'][name] = f'NCEP GODAS monthly reanalysis {year} ({code}), NOAA PSL THREDDS'
        log(f'  {year} {name}: i8.gz {len(gz)//1024} KB, surfStd {surf_std:.3g}, '
            f'{nmon} real months, max quant err {err:.4g}')
    # ---- chlorophyll (ESA OC-CCI v6.0, per-year monthly) ----
    clim, clat, clon, chl_months = cci_chl_year(year)
    if not chl_months:
        raise RuntimeError(f'{year}: no valid CCI chl months — refusing to fake')
    lg_real = np.log10(np.clip(clim[chl_months], 1e-3, 1e3)).astype(np.float32)
    mean_lg = lg_real.mean(axis=0)
    lg = np.empty((12,) + mean_lg.shape, np.float32)
    for m in range(12):
        if m in chl_months:
            lg[m] = np.log10(np.clip(clim[m], 1e-3, 1e3))
        else:
            lg[m] = mean_lg                            # pad with own-year mean
    nyc, nxc = lg.shape[1], lg.shape[2]
    q, sc, off, err = repack_blocks(lg.reshape(12 * nyc, nxc), 12, 1, nyc, nxc)
    gz = gzip.compress(q.tobytes(), 9)
    open(f'{ydir}/chl.i8.bin.gz', 'wb').write(gz)
    meta['chl'] = {'nx': int(nxc), 'ny': int(nyc), 'months': 12,
                   'lon0c': float(clon[0]), 'lat0c': float(clat[0]),
                   'dx': float(clon[1] - clon[0]), 'dy': float(clat[1] - clat[0]),
                   'log10': True,
                   'scales': [round(float(x), 8) for x in sc.ravel()],
                   'offsets': [round(float(x), 6) for x in off.ravel()],
                   'monthsReal': chl_months}
    meta['provenance']['chl'] = (f'ESA Ocean Colour CCI v6.0 monthly composites {year}, '
                                 'OceanWatch PIFSC ERDDAP (esa-cci-chla-monthly-v6-0); '
                                 'depth structure: Uitz et al. 2006 JGR 111 C08005')
    meta['provenance']['oxy'] = ('no per-year gridded O2 product exists at this resolution; '
                                 'the app reuses the WOA23 climatology for dissolved oxygen '
                                 'and labels it as climatology')
    meta['monthsReal'] = months_real
    log(f'  {year} chl: i8.gz {len(gz)//1024} KB ({len(chl_months)} real months), '
        f'max err {err:.4g} (log10)')
    json.dump(meta, open(meta_path, 'w'))
    total = sum(os.path.getsize(f'{ydir}/{n}.i8.bin.gz') for n in ('temp', 'sal', 'u', 'v', 'chl'))
    log(f'{year} fields packed: {total/1048576:.2f} MB')

# =============================================================================
# in-situ observation helpers (same maths as build_real_data.py)
# =============================================================================
def sigma_theta(S, T):
    rw = (999.842594 + 6.793952e-2*T - 9.09529e-3*T*T + 1.001685e-4*T**3
          - 1.120083e-6*T**4 + 6.536332e-9*T**5)
    A = (0.824493 - 4.0899e-3*T + 7.6438e-5*T*T - 8.2467e-7*T**3 + 5.3875e-9*T**4)
    B = -5.72466e-3 + 1.0227e-4*T - 1.6546e-6*T*T
    C = 4.8314e-4
    return rw + A*S + B*S*math.sqrt(max(S, 0)) + C*S*S - 1000.0

BIN_LEVELS = [0, 5, 10, 15, 20, 30, 40, 50, 60, 80, 100, 120, 150, 200, 250, 300,
              400, 500, 600, 700, 800, 900, 1000, 1200, 1400, 1600, 1800, 2000]
DEEP_LEVELS = BIN_LEVELS + [2250, 2500, 2750, 3000, 3500, 4000, 4500, 5000, 5500, 6000]

def bin_profile(rows, ip, it, isal, ichl=None, ioxy=None, levels=None, pmax=2100):
    LV = levels or BIN_LEVELS
    buckets = {}
    for r in rows:
        p = fnum(r[ip]); T = fnum(r[it])
        if p is None or T is None or p < 0 or p > pmax:
            continue
        S = fnum(r[isal]) if isal is not None and isal < len(r) else None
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

BOX = 'latitude>=-28&latitude<=30&longitude>=38&longitude<=112'

def yr0(year): return f'{year}-01-01T00:00:00Z'
def yr1(year): return f'{year}-12-31T23:59:59Z'

# =============================================================================
# Argo floats for a specific year — real fleet, real drift, real profiles
# =============================================================================
def argo_year(year):
    cpath = f'{CACHE}/y{year}_argo.json'
    if os.path.exists(cpath):
        log(f'argo {year} cached'); return json.load(open(cpath))
    log(f'  argo {year}: fetching year fixes...')
    hdr, rows = erddap_csv(f'{IFR}/ArgoFloats.csv',
        f'platform_number,cycle_number,time,latitude,longitude&{BOX}'
        f'&time>={yr0(year)}&time<={yr1(year)}&distinct()', timeout=300)
    log(f'  argo {year}: {len(rows or [])} raw fixes')
    byf = {}
    for r in (rows or []):
        la, lo = fnum(r[3]), fnum(r[4])
        if la is None or lo is None:
            continue
        byf.setdefault(r[0], []).append(r)
    log(f'  argo {year}: {len(byf)} floats active in-year')

    def fetch_float(item):
        pid, fixes = item
        try:
            fixes = sorted(fixes, key=lambda x: x[2])
            # trajectory: one fix per cycle across the whole year
            traj, seen = [], set()
            for q in fixes:
                if q[1] in seen:
                    continue
                seen.add(q[1])
                traj.append({'cycle': int(float(q[1])), 'lon': round(float(q[4]), 3),
                             'lat': round(float(q[3]), 3), 'time': q[2]})
            if len(traj) < 2:
                return None
            traj = traj[-40:]
            # profile from the LAST in-year cycle (representative end-of-year state)
            last = fixes[-1]
            h2, pr = erddap_csv(f'{IFR}/ArgoFloats.csv',
                f'pres,temp,psal&platform_number="{pid}"&cycle_number={int(float(last[1]))}',
                timeout=240)
            prof = bin_profile(pr or [], 0, 1, 2)
            if len(prof) < 8:
                # fall back to the second-to-last cycle
                if len(fixes) > 1:
                    alt = fixes[-2]
                    h2, pr = erddap_csv(f'{IFR}/ArgoFloats.csv',
                        f'pres,temp,psal&platform_number="{pid}"&cycle_number={int(float(alt[1]))}',
                        timeout=240)
                    prof = bin_profile(pr or [], 0, 1, 2)
                    if len(prof) >= 8:
                        last = alt
                if len(prof) < 8:
                    return None
            return {'kind': 'argo', 'wmo': pid, 'cycle': int(float(last[1])),
                    'time': last[2], 'lon': round(float(last[4]), 3),
                    'lat': round(float(last[3]), 3), 'maxDepth': prof[-1]['d'],
                    'hasBGC': False, 'program': 'Argo GDAC (Ifremer mirror)',
                    'dataMode': 'archive', 'qc': 'GDAC QC',
                    'profile': prof, 'trajectory': traj,
                    'source': f'erddap.ifremer.fr ArgoFloats platform {pid} year {year}'}
        except Exception as e:
            log('  float fail', pid, str(e)[:80])
            return None

    floats = []
    with ThreadPoolExecutor(8) as ex:
        for res in ex.map(fetch_float, sorted(byf.items())):
            if res:
                floats.append(res)
                if len(floats) % 50 == 0:
                    log(f'  argo {year}: {len(floats)} floats done')
    json.dump(floats, open(cpath, 'w'))
    log(f'  argo {year}: saved {len(floats)}')
    return floats

# =============================================================================
# Gliders for a specific year
# =============================================================================
def gliders_year(year):
    cpath = f'{CACHE}/y{year}_gliders.json'
    if os.path.exists(cpath):
        log(f'gliders {year} cached'); return json.load(open(cpath))
    # The Glider DAC ERDDAP 404s on bbox/time-constrained allDatasets queries
    # (tested live) — but the UNconstrained listing answers in ~0.1s. Fetch
    # everything and filter locally.
    hdr, rows = erddap_csv(f'{GDAC}/allDatasets.csv',
        'datasetID,minLongitude,maxLongitude,minLatitude,maxLatitude,minTime,maxTime',
        timeout=120)
    cand = []
    for r in (rows or []):
        did = r[0]
        if did == 'allDatasets':
            continue
        ln0, ln1, lt0, lt1 = fnum(r[1]), fnum(r[2]), fnum(r[3]), fnum(r[4])
        t0s, t1s = r[5], r[6]
        if None in (ln0, ln1, lt0, lt1) or not t0s:
            continue
        if ln1 < 38 or ln0 > 112 or lt1 < -28 or lt0 > 30:
            continue                                  # outside domain
        if (t1s and t1s < yr0(year)) or t0s > yr1(year):
            continue                                  # outside year
        cand.append(r)
    log(f'  gliders {year}: {len(cand)} candidate missions in domain+year')
    gliders = []
    for r in cand:
        did = r[0]
        if did == 'allDatasets':
            continue
        try:
            h, tr = erddap_csv(f'{GDAC}/{did}.csv',
                f'time,latitude,longitude,depth&time>={yr0(year)}&time<={yr1(year)}'
                '&orderByClosest("time,6 hours")', timeout=240)
            if not tr:
                continue
            tr = sorted(tr, key=lambda x: x[0])
            track = [{'lon': round(float(q[2]), 3), 'lat': round(float(q[1]), 3),
                      'd': round(fnum(q[3]) or 0, 1), 'time': q[0]}
                     for q in tr if fnum(q[1]) is not None and fnum(q[2]) is not None]
            track = [p for p in track if 38 <= p['lon'] <= 112 and -28 <= p['lat'] <= 30]
            if len(track) < 4:
                continue
            tmax = track[-1]['time']
            t0 = tmax[:10]
            h2, pr = erddap_csv(f'{GDAC}/{did}.csv',
                f'depth,temperature,salinity&time>={t0}T00:00:00Z&time<={yr1(year)}'
                '&temperature!=NaN', timeout=240)
            prof = bin_profile(pr or [], 0, 1, 2)
            if len(prof) < 6:
                continue
            gliders.append({'kind': 'glider', 'id': did, 'time': tmax,
                            'lon': track[-1]['lon'], 'lat': track[-1]['lat'],
                            'maxDepth': prof[-1]['d'],
                            'program': 'IOOS Glider DAC', 'qc': 'DAC delayed-mode QC',
                            'profile': prof,
                            'track': [{k: p[k] for k in ('lon', 'lat', 'd')} for p in track[-160:]],
                            'source': f'gliders.ioos.us {did} ({year})'})
            log(f'  glider {year} ok', did, len(prof), 'lvls', len(track), 'fixes')
        except Exception as e:
            log('  glider fail', did, str(e)[:80])
    json.dump(gliders, open(cpath, 'w'))
    log(f'  gliders {year}: saved {len(gliders)}')
    return gliders

# =============================================================================
# RAMA moorings for a specific year (OSMC GTS mirror)
# =============================================================================
def moorings_year(year):
    cpath = f'{CACHE}/y{year}_moorings.json'
    if os.path.exists(cpath):
        log(f'moorings {year} cached'); return json.load(open(cpath))
    # OSMC's full-year `distinct()` scan TIMES OUT (>150s, tested live) — but a
    # narrow one-week window answers in ~5s. RAMA moorings are FIXED platforms,
    # so sampling a handful of short windows spread across the year discovers
    # every site that reported, at a fraction of the cost.
    sites = {}
    windows = [(f'{year}-{m:02d}-01', f'{year}-{m:02d}-08') for m in (2, 5, 8, 11)]
    for w0, w1 in windows:
        hdr, rows = erddap_csv(f'{OSMC}/OSMCV4_DUO_PROFILES.csv',
            f'platform_code,latitude,longitude,time&{BOX}'
            f'&time>={w0}&time<={w1}'
            '&platform_type="TROPICAL MOORED BUOYS"', timeout=120)
        for r in (rows or []):
            pc = r[0]
            if not r[3]:
                continue
            if pc not in sites or r[3] > sites[pc][3]:
                sites[pc] = r
    log(f'  moorings {year}: {len(sites)} RAMA sites reporting')
    moorings = []
    for pc, r in sorted(sites.items()):
        la, lo, tmax = fnum(r[1]), fnum(r[2]), r[3]
        if la is None or lo is None:
            continue
        t0 = tmax[:10]
        h, pr = erddap_csv(f'{OSMC}/OSMCV4_DUO_PROFILES.csv',
            f'depth,ztmp,zsal&platform_code="{pc}"&time>={t0}T00:00:00Z&time<={yr1(year)}',
            timeout=240)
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
                         'source': f'osmc.noaa.gov OSMCV4_DUO_PROFILES platform {pc} ({year})'})
        log(f'  mooring {year} ok', pc, len(prof), 'lvls')
    json.dump(moorings, open(cpath, 'w'))
    log(f'  moorings {year}: saved {len(moorings)}')
    return moorings

# =============================================================================
# CTD casts for a specific year (CCHDO / GO-SHIP)
# =============================================================================
def ctd_year(year):
    cpath = f'{CACHE}/y{year}_ctd.json'
    if os.path.exists(cpath):
        log(f'ctd {year} cached'); return json.load(open(cpath))
    hdr, rows = erddap_csv(f'{OSMC}/cchdo_ctd.csv',
        f'expocode,station,latitude,longitude,time&{BOX}'
        f'&time>={yr0(year)}&time<={yr1(year)}&distinct()', timeout=300)
    casts = {}
    for r in (rows or []):
        key = (r[0], r[1])
        if key not in casts or r[4] > casts[key][4]:
            casts[key] = r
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
            exp_, st, la, lo, t = r[0], r[1], fnum(r[2]), fnum(r[3]), r[4]
            if la is None or lo is None:
                continue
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
        if len(ctds) >= 60:
            break
    json.dump(ctds, open(cpath, 'w'))
    log(f'  ctd {year}: {len(ctds)} casts')
    return ctds

# =============================================================================
# assemble per-year observations.json
# =============================================================================
def _clean(o):
    if isinstance(o, dict):
        return {k: _clean(v) for k, v in o.items()
                if not (isinstance(v, float) and not math.isfinite(v))}
    if isinstance(o, list):
        return [_clean(v) for v in o]
    return o

def _write_obs(year, parts, partial):
    """Atomically (re)publish observations.json from whatever parts exist so
    far. Called after EVERY component finishes — Argo (the bulk of the fleet,
    ~2 min) appears on the map immediately instead of waiting for the slowest
    upstream. `partial` lists components still being harvested."""
    ydir = f'{YOUT}/{year}'
    os.makedirs(ydir, exist_ok=True)
    opath = f'{ydir}/observations.json'
    obs = {'schema': 'varuna.observations.v4', 'year': year,
           'generated': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
           'domain': {'lon0': 38, 'lon1': 112, 'lat0': -28, 'lat1': 30},
           'counts': {k: len(parts.get(k) or []) for k in
                      ('argo', 'gliders', 'moorings', 'ctd')},
           'argo': parts.get('argo') or [], 'gliders': parts.get('gliders') or [],
           'moorings': parts.get('moorings') or [], 'ctd': parts.get('ctd') or [],
           'provenance': {
               'argo': f'Argo GDAC via erddap.ifremer.fr — every float active in the domain during {year}, full in-year drift trajectory',
               'gliders': f'IOOS Glider DAC ERDDAP, missions overlapping the domain in {year}',
               'moorings': f'RAMA moored buoys, GTS via OSMC ERDDAP, {year} windows sampled across the year',
               'ctd': f'GO-SHIP / CCHDO hydrography via OSMC ERDDAP, casts in {year}'}}
    if partial:
        obs['partial'] = sorted(partial)   # honest flag: still staging these
    tmp = f'{opath}.tmp.{os.getpid()}'
    json.dump(_clean(obs), open(tmp, 'w'), allow_nan=False)
    os.replace(tmp, opath)
    # mirror to dist/ so the running dev server serves it instantly
    ddir = f'{ROOT}/dist/static/data/real/years/{year}'
    if os.path.isdir(f'{ROOT}/dist/static/data/real'):
        os.makedirs(ddir, exist_ok=True)
        os.system(f'cp {opath} {ddir}/observations.json 2>/dev/null')
    log(f'{year} observations.json:', obs['counts'],
        'partial=' + (','.join(partial) if partial else 'no'),
        f'({os.path.getsize(opath)//1024} KB)')

def pack_year_obs(year):
    opath = f'{YOUT}/{year}/observations.json'
    if os.path.exists(opath):
        try:
            if not json.load(open(opath)).get('partial'):
                log(f'{year} observations.json complete'); return
        except Exception:
            pass   # corrupt/partial — rebuild below
    log(f'=== {year} OBSERVATIONS (Argo / gliders / RAMA / CTD) ===')
    parts, todo = {}, {'argo', 'gliders', 'moorings', 'ctd'}
    # Argo first — it is the bulk of the fleet and the fastest harvest.
    # Publish after each component so the map fills in progressively.
    for name, fn in (('argo', argo_year), ('moorings', moorings_year),
                     ('ctd', ctd_year), ('gliders', gliders_year)):
        try:
            parts[name] = fn(year)
        except Exception as e:
            log(f'  {name} {year} harvest failed: {str(e)[:100]} — retried next run')
            parts[name] = []
            # leave in `todo` so the file stays marked partial and a re-run heals it
            _write_obs(year, parts, todo)
            continue
        todo.discard(name)
        _write_obs(year, parts, todo)

# =============================================================================
# stage: index of available years
# =============================================================================
def stage_index():
    years = []
    for d in sorted(os.listdir(YOUT)):
        ydir = f'{YOUT}/{d}'
        if not (d.isdigit() and os.path.isdir(ydir)):
            continue
        mp = f'{ydir}/grid_meta_v3.json'
        if not os.path.exists(mp):
            continue
        m = json.load(open(mp))
        entry = {'year': int(d), 'monthsReal': m.get('monthsReal', 12),
                 'fields': sorted(m['vars'].keys()) + ['chl'],
                 'bytes': sum(os.path.getsize(f'{ydir}/{n}.i8.bin.gz')
                              for n in ('temp', 'sal', 'u', 'v', 'chl'))}
        op = f'{ydir}/observations.json'
        if os.path.exists(op):
            o = json.load(open(op))
            entry['obs'] = o['counts']
        years.append(entry)
    idx = {'schema': 'varuna.years.v2',
           'generated': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
           'note': ('per-year packs: GODAS T/S/u/v + ESA OC-CCI chl + archived '
                    'observations. O2 stays WOA23 climatology (no per-year product). '
                    'The base pack (../) is the live/current view.'),
           # full range the pipeline CAN produce (GODAS 1980->, OC-CCI chl
           # 1998->; chl is mandatory, so coverage starts 1998). The frontend
           # lists this whole range; years not yet in `years[]` show as
           # "staging" and become clickable as the pipeline publishes them.
           'coverage': {'minYear': 1998,
                        'maxYear': int(time.strftime('%Y')) - 1,
                        'source': 'NCEP GODAS + ESA OC-CCI v6.0'},
           'years': years}
    # atomic publish — a fields worker and an obs worker can stage
    # concurrently, and the frontend polls this file; never let a reader
    # catch a half-written JSON.
    tmp = f'{YOUT}/.index.json.tmp.{os.getpid()}'
    json.dump(idx, open(tmp, 'w'), indent=1)
    os.replace(tmp, f'{YOUT}/index.json')
    log('index.json:', [y['year'] for y in years])

# =============================================================================
if __name__ == '__main__':
    args = sys.argv[1:]
    if not args or args[0] == 'index':
        stage_index()
        sys.exit(0)
    spec = args[0]
    what = args[1] if len(args) > 1 else 'all'
    if '-' in spec:
        a, b = map(int, spec.split('-'))
        # descending ranges supported (e.g. 2025-1998) — newest years stage
        # first so the most-requested archives become viewable soonest.
        years = list(range(a, b + 1)) if a <= b else list(range(a, b - 1, -1))
    else:
        years = [int(spec)]
    for y in years:
        if what in ('all', 'fields'):
            pack_year_fields(y)
        if what in ('all', 'obs'):
            pack_year_obs(y)
        # stage the index after EVERY year so finished years become available
        # immediately — a crash mid-run must never hide completed years.
        stage_index()
        # mirror into dist/ so a running `wrangler pages dev dist` serves the
        # new pack without a rebuild (vite build copies public/ -> dist/).
        dist_years = f'{ROOT}/dist/static/data/real/years'
        if os.path.isdir(f'{ROOT}/dist/static/data/real'):
            os.makedirs(dist_years, exist_ok=True)
            os.system(f'cp -r {YOUT}/. {dist_years}/ 2>/dev/null')
    stage_index()
    log('DONE')
