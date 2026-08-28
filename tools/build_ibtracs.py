#!/usr/bin/env python3
"""
Build the two IBTrACS-derived datasets used by VARUNA's prediction engine:

1. public/static/data/samples/ibtracs_ni_real_tracks.json
   Full 6-hourly best tracks of every North-Indian-Ocean system of the
   2019-2024 seasons (>=8 fixes, peak >=30 kt). Used for:
     - the leave-one-out steering climatology of the track model
     - the homogeneous track/intensity BACKTEST (forecasts replayed from
       every real analysis point and scored vs the verified best track)
     - the optional "historical best tracks" reference map layer

2. public/static/data/samples/ibtracs_ni_genesis.json
   Genesis catalog: first fix at >=34 kt (cyclonic-storm formation) of every
   NI system 1995-2024, with position/date/basin/peak. Used to CALIBRATE the
   OGP genesis-probability model (observed per-pentad formation rates) and to
   BACKTEST it on held-out years (Brier skill vs the climatological base rate).

Source: IBTrACS v04r01 (NOAA NCEI), ibtracs.NI.list.v04r01.csv
"""
import csv, json, sys, os

SRC = sys.argv[1] if len(sys.argv) > 1 else '/tmp/ibtracs_ni.csv'
OUT_DIR = os.path.join(os.path.dirname(__file__), '..', 'public', 'static', 'data', 'samples')

TRACK_SEASONS = set(range(1990, 2027))     # 1990..2026 — v3: 6× the steering training data
GENESIS_YEARS = (1990, 2025)               # inclusive — v3: extended catalog

def wind_of(row):
    for k in ('WMO_WIND', 'USA_WIND'):
        v = row.get(k, '').strip()
        if v and v not in ('-1',):
            try:
                w = float(v)
                if w > 0: return w
            except ValueError: pass
    return None

def pres_of(row):
    for k in ('WMO_PRES', 'USA_PRES'):
        v = row.get(k, '').strip()
        if v:
            try:
                p = float(v)
                if 800 < p < 1030: return p
            except ValueError: pass
    return None

storms = {}
with open(SRC) as f:
    rdr = csv.DictReader(f)
    next(rdr)                              # units row
    for row in rdr:
        try:
            season = int(row['SEASON'])
        except ValueError:
            continue
        if season < GENESIS_YEARS[0]:
            continue
        if row.get('TRACK_TYPE', 'main').strip() != 'main':
            continue
        try:
            lat = float(row['LAT']); lon = float(row['LON'])
        except ValueError:
            continue
        sid = row['SID']
        name = (row['NAME'].strip() or 'UNNAMED').split(':')[0].title()
        s = storms.setdefault(sid, {
            'sid': sid, 'name': name, 'season': season, 'track': []})
        s['track'].append({
            'time': row['ISO_TIME'][:16],
            'lat': round(lat, 2), 'lon': round(lon, 2),
            'wind_kt': wind_of(row), 'pres_mb': pres_of(row)})

# ---- 1 · full tracks 2019-2024 ------------------------------------------
tracks = []
for s in storms.values():
    if s['season'] not in TRACK_SEASONS:
        continue
    trk = [p for p in s['track'] if p['wind_kt'] is not None]
    if len(trk) < 8:
        continue
    peak = max(p['wind_kt'] for p in trk)
    if peak < 30:
        continue
    tracks.append({**s, 'track': [
        {'time': p['time'].replace('T', ' ') + (':00' if len(p['time']) == 16 else ''),
         'lat': p['lat'], 'lon': p['lon'],
         'wind_kt': p['wind_kt'],
         **({'pres_mb': p['pres_mb']} if p['pres_mb'] else {})}
        for p in trk]})
tracks.sort(key=lambda s: s['track'][0]['time'])

# ---- 2 · genesis catalog 1995-2024 ---------------------------------------
genesis = []
for s in storms.values():
    if not (GENESIS_YEARS[0] <= s['season'] <= GENESIS_YEARS[1]):
        continue
    trk = [p for p in s['track'] if p['wind_kt'] is not None]
    if not trk:
        continue
    peak = max(p['wind_kt'] for p in trk)
    g = next((p for p in trk if p['wind_kt'] >= 34), None)
    if g is None:                          # never reached CS strength
        continue
    genesis.append({
        'sid': s['sid'], 'name': s['name'], 'season': s['season'],
        'time': g['time'].replace('T', ' '),
        'lat': g['lat'], 'lon': g['lon'], 'peak_kt': peak})
genesis.sort(key=lambda g: g['time'])

os.makedirs(OUT_DIR, exist_ok=True)
p1 = os.path.join(OUT_DIR, 'ibtracs_ni_real_tracks.json')
with open(p1, 'w') as f:
    json.dump({'source': 'IBTrACS v04r01 (NOAA NCEI)', 'seasons': sorted(TRACK_SEASONS),
               'storms': tracks}, f, separators=(',', ':'))
p2 = os.path.join(OUT_DIR, 'ibtracs_ni_genesis.json')
with open(p2, 'w') as f:
    json.dump({'source': 'IBTrACS v04r01 (NOAA NCEI)',
               'definition': 'first 6-hourly fix at >=34 kt (cyclonic storm formation)',
               'years': list(GENESIS_YEARS), 'events': genesis}, f, separators=(',', ':'))

print(f'tracks: {len(tracks)} storms {sorted(TRACK_SEASONS)[0]}-{sorted(TRACK_SEASONS)[-1]} -> {p1} ({os.path.getsize(p1)//1024} KB)')
for s in tracks:
    pk = max(p['wind_kt'] for p in s['track'])
    print(f"  {s['season']} {s['name']:12s} {len(s['track']):3d} fixes  peak {pk:.0f} kt")
print(f'genesis: {len(genesis)} events {GENESIS_YEARS[0]}-{GENESIS_YEARS[1]} -> {p2} ({os.path.getsize(p2)//1024} KB)')
