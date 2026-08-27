#!/usr/bin/env python3
"""Retry mooring series augmentation for sites the first pass missed (timeouts)."""
import json, csv, io, time, math, os
import urllib.request, urllib.parse
from collections import defaultdict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OBS = f'{ROOT}/public/static/data/real/observations.json'
OSMC = 'https://osmc.noaa.gov/erddap/tabledap'

def log(*a): print(f'[{time.strftime("%H:%M:%S")}]', *a, flush=True)

def erddap_csv(base, query, timeout=420):
    url = base + '?' + urllib.parse.quote(query, safe='=&,()!~')
    req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0 (VARUNA augment)'})
    raw = urllib.request.urlopen(req, timeout=timeout).read().decode('utf-8', 'replace')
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

def augment_mooring(m):
    pc = str(m['wmo'])
    since = time.strftime('%Y-%m-%dT00:00:00Z', time.gmtime(time.time() - 365*86400))
    for attempt in range(3):
        try:
            h, rows = erddap_csv(f'{OSMC}/OSMCV4_DUO_PROFILES.csv',
                f'time,depth,ztmp,zsal&platform_code="{pc}"&time>={since}')
            if not rows:
                log('  mooring NO SERIES', pc); return
            acc = defaultdict(lambda: [0.0, 0, 0.0, 0])
            for r in rows:
                t, d, T, S = r[0][:7], fnum(r[1]), fnum(r[2]), fnum(r[3])
                if d is None or d < 0 or d > 800: continue
                a = acc[(t, round(d))]
                if T is not None and -3 < T < 40: a[0] += T; a[1] += 1
                if S is not None and 2 < S < 42:  a[2] += S; a[3] += 1
            months = defaultdict(dict)
            for (mon, d), (sT, nT, sS, nS) in acc.items():
                if nT < 1: continue
                row = {'d': d, 'T': round(sT / nT, 3)}
                if nS >= 1:
                    row['S'] = round(sS / nS, 3)
                    row['sigma'] = round(sigma_theta(row['S'], row['T']), 3)
                months[mon][d] = row
            series = []
            for mon in sorted(months):
                prof = [months[mon][d] for d in sorted(months[mon])]
                if len(prof) >= 3: series.append({'t': mon, 'profile': prof})
            if series:
                m['series'] = series
                log('  mooring ok', pc, len(series), 'monthly profiles', series[0]['t'], '->', series[-1]['t'])
            return
        except Exception as e:
            log('  mooring retry', pc, attempt + 1, str(e)[:80])
            time.sleep(5)

obs = json.load(open(OBS))
missing = [m for m in obs['moorings'] if not m.get('series')]
log('retrying:', [m['wmo'] for m in missing])
for m in missing:
    augment_mooring(m)
json.dump(obs, open(OBS, 'w'), separators=(',', ':'))
log('moorings with series =', sum(1 for x in obs['moorings'] if x.get('series')), 'of', len(obs['moorings']))
