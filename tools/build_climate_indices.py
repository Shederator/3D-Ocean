#!/usr/bin/env python3
"""
Fetch the two dominant interannual drivers of North-Indian-Ocean tropical
cyclone activity and pack them as a compact static asset for the prediction
engine:

  ONI — Oceanic Nino Index (ERSSTv5 3-month running mean Nino-3.4 anomaly),
        NOAA CPC via PSL. ENSO modulates NIO genesis frequency & location.
  DMI — Dipole Mode Index (HadISST west-east equatorial Indian Ocean SST
        gradient), NOAA PSL. Positive IOD enhances Arabian Sea activity and
        suppresses/enhances Bay of Bengal activity seasonally.

Output: public/static/data/samples/climate_indices.json
  { "oni": {"1950": [12 monthly], ...}, "dmi": {"1870": [12 monthly], ...} }

Both series are REAL observed indices — no synthetic values. Missing months
(current year in progress) are null.
"""
import json, os, sys, urllib.request

OUT = os.path.join(os.path.dirname(__file__), '..',
                   'public', 'static', 'data', 'samples', 'climate_indices.json')

ONI_URL = 'https://psl.noaa.gov/data/correlation/oni.data'
DMI_URL = 'https://psl.noaa.gov/gcos_wgsp/Timeseries/Data/dmi.had.long.data'


def fetch(url):
    req = urllib.request.Request(url, headers={'User-Agent': 'VARUNA data pipeline'})
    return urllib.request.urlopen(req, timeout=60).read().decode()


def parse_psl(text, missing_thresholds=(-99, 99)):
    """PSL timeseries format: header 'y0 y1', then 'year v1..v12' rows,
    then footer (missing value marker, provenance)."""
    lines = [l for l in text.splitlines() if l.strip()]
    y0, y1 = [int(x) for x in lines[0].split()[:2]]
    out = {}
    for line in lines[1:]:
        parts = line.split()
        try:
            year = int(parts[0])
        except ValueError:
            continue
        if not (y0 <= year <= y1) or len(parts) < 13:
            continue
        vals = []
        for v in parts[1:13]:
            try:
                f = float(v)
            except ValueError:
                f = None
            if f is not None and (f <= missing_thresholds[0] or f >= missing_thresholds[1]):
                f = None
            vals.append(round(f, 3) if f is not None else None)
        out[str(year)] = vals
    return out


def main():
    oni = parse_psl(fetch(ONI_URL))
    dmi = parse_psl(fetch(DMI_URL))
    # keep 1980+ (engine never needs earlier), keeps the asset tiny
    oni = {y: v for y, v in oni.items() if int(y) >= 1980}
    dmi = {y: v for y, v in dmi.items() if int(y) >= 1980}
    doc = {
        'source': {
            'oni': 'NOAA CPC Oceanic Nino Index (ERSSTv5), via PSL ' + ONI_URL,
            'dmi': 'HadISST1.1 Dipole Mode Index (Saji & Yamagata), via PSL ' + DMI_URL
        },
        'oni': oni, 'dmi': dmi
    }
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'w') as f:
        json.dump(doc, f, separators=(',', ':'))
    ys_o = sorted(int(y) for y in oni)
    ys_d = sorted(int(y) for y in dmi)
    print(f'ONI {ys_o[0]}–{ys_o[-1]}  DMI {ys_d[0]}–{ys_d[-1]}  -> {OUT} '
          f'({os.path.getsize(OUT)//1024} KB)')


if __name__ == '__main__':
    main()
