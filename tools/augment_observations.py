#!/usr/bin/env python3
"""
Augment observations.json with the time dimension needed for honest
playback-integrated platform dynamics. ALL data fetched live from the same
authoritative sources as the base pipeline — nothing synthesized.

  1. Glider tracks  -> add a real ISO timestamp 't' to every track fix
                       (IOOS Glider DAC ERDDAP, orderByClosest 6h)
  2. RAMA moorings  -> add 'series': monthly-mean subsurface T/S profiles over
                       the last 365 days (OSMC ERDDAP GTS feed) so the
                       inspector can show the REAL profile at the playback date

Argo floats already carry real per-cycle timestamps in their trajectories.

Writes observations.json in place (schema bumped to v4) + a summary.
"""
import json, csv, io, time, sys, math, os
import urllib.request, urllib.parse
from concurrent.futures import ThreadPoolExecutor
from collections import defaultdict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OBS = f'{ROOT}/public/static/data/real/observations.json'
OSMC = 'https://osmc.noaa.gov/erddap/tabledap'
GDAC = 'https://gliders.ioos.us/erddap/tabledap'

def log(*a): print(f'[{time.strftime("%H:%M:%S")}]', *a, flush=True)

def http_get(url, timeout=300, retries=3):
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0 (VARUNA augment)'})
            return urllib.request.urlopen(req, timeout=timeout).read()
        except Exception as e:
            last = e; time.sleep(3 + 4 * i)
    raise last

def erddap_csv(base, query, timeout=300):
    url = base + '?' + urllib.parse.quote(query, safe='=&,()!~')
    raw = http_get(url, timeout=timeout).decode('utf-8', 'replace')
    rows = list(csv.reader(io.StringIO(raw)))
    return (rows[0], rows[2:]) if len(rows) >= 2 else (None, None)

def fnum(s):
    try:
        v = float(s)
        return v if math.isfinite(v) else None
    except Exception:
        return None

def sigma_theta(S, T):
    rw = 999.842594 + T*(6.793952e-2 + T*(-9.095290e-3 + T*(1.001685e-4 + T*(-1.120083e-6 + T*6.536332e-9))))
    A = 0.824493 + T*(-4.0899e-3 + T*(7.6438e-5 + T*(-8.2467e-7 + T*5.3875e-9)))
    B = -5.72466e-3 + T*(1.0227e-4 - T*1.6546e-6)
    return rw + A*S + B*S*math.sqrt(S) + 4.8314e-4*S*S - 1000

obs = json.load(open(OBS))

# ---------------------------------------------------------------- gliders
def augment_glider(g):
    did = g['id']
    try:
        h, tr = erddap_csv(f'{GDAC}/{did}.csv',
            'time,latitude,longitude,depth&orderByClosest("time,6 hours")', timeout=300)
        if not tr:
            log('  glider NO DATA', did); return
        tr = sorted(tr, key=lambda x: x[0])
        track = []
        for q in tr:
            la, lo = fnum(q[1]), fnum(q[2])
            if la is None or lo is None: continue
            if not (38 <= lo <= 112 and -28 <= la <= 30): continue
            track.append({'lon': round(lo, 3), 'lat': round(la, 3),
                          'd': round(fnum(q[3]) or 0, 1), 't': q[0]})
        if len(track) >= 4:
            g['track'] = track[-160:]
            log('  glider ok', did, len(track), 'timed fixes',
                track[0]['t'][:10], '->', track[-1]['t'][:10])
    except Exception as e:
        log('  glider fail', did, str(e)[:90])

# ---------------------------------------------------------------- moorings
def augment_mooring(m):
    pc = str(m['wmo'])
    since = time.strftime('%Y-%m-%dT00:00:00Z', time.gmtime(time.time() - 365*86400))
    try:
        h, rows = erddap_csv(f'{OSMC}/OSMCV4_DUO_PROFILES.csv',
            f'time,depth,ztmp,zsal&platform_code="{pc}"&time>={since}', timeout=300)
        if not rows:
            log('  mooring NO SERIES', pc); return
        # bin: (month 'YYYY-MM', reported depth) -> mean T, mean S
        acc = defaultdict(lambda: [0.0, 0, 0.0, 0])   # sumT, nT, sumS, nS
        for r in rows:
            t, d, T, S = r[0][:7], fnum(r[1]), fnum(r[2]), fnum(r[3])
            if d is None or d < 0 or d > 800: continue
            key = (t, round(d))
            a = acc[key]
            if T is not None and -3 < T < 40: a[0] += T; a[1] += 1
            if S is not None and 2 < S < 42:  a[2] += S; a[3] += 1
        months = defaultdict(dict)
        for (mon, d), (sT, nT, sS, nS) in acc.items():
            if nT < 5: continue                     # needs a real sample base
            row = {'d': d, 'T': round(sT / nT, 3)}
            if nS >= 5:
                row['S'] = round(sS / nS, 3)
                row['sigma'] = round(sigma_theta(row['S'], row['T']), 3)
            months[mon][d] = row
        series = []
        for mon in sorted(months):
            prof = [months[mon][d] for d in sorted(months[mon])]
            if len(prof) >= 3:
                series.append({'t': mon, 'profile': prof})
        if series:
            m['series'] = series
            log('  mooring ok', pc, len(series), 'monthly profiles',
                series[0]['t'], '->', series[-1]['t'])
    except Exception as e:
        log('  mooring fail', pc, str(e)[:90])

log('=== augment gliders (%d) ===' % len(obs['gliders']))
with ThreadPoolExecutor(2) as ex:
    list(ex.map(augment_glider, obs['gliders']))

log('=== augment moorings (%d) ===' % len(obs['moorings']))
with ThreadPoolExecutor(4) as ex:
    list(ex.map(augment_mooring, obs['moorings']))

obs['schema'] = 'varuna.observations.v4'
obs['provenance']['playback'] = (
    'Argo drift: real per-cycle GPS fixes (GDAC). Glider replay: real timed track fixes '
    '(IOOS DAC). RAMA: real monthly-mean subsurface T/S series, last 365 d (OSMC GTS). '
    'Platform positions/profiles during time animation interpolate ONLY these real fixes.')
json.dump(obs, open(OBS, 'w'), separators=(',', ':'))
log('written', OBS, os.path.getsize(OBS) // 1024, 'KB')
log('summary: gliders with timed tracks =', sum(1 for g in obs['gliders'] if g['track'] and 't' in g['track'][0]),
    '| moorings with series =', sum(1 for m in obs['moorings'] if m.get('series')))
