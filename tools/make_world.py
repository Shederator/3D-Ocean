#!/usr/bin/env python3
"""Build a WIDE-AREA context topography/bathymetry grid surrounding the VARUNA
domain, so the diorama block sits inside a real, recognisable world instead of
floating in a void.

Source: AWS Terrain Tiles (Terrarium encoding, ETOPO1 bathymetry at low zooms),
zoom 3 — 64 tiles, ~0.18 deg/px, plenty for a faded context map.

Output:
  public/static/data/world.bin        int16 metres, row-major, south->north, west->east
  public/static/data/world_meta.json  grid metadata
"""
import json, math, os, io, urllib.request
import numpy as np
from PIL import Image

Z = 3
# Context window: whole Indian Ocean rim — Africa to Australia, Himalaya to Southern Ocean
LON0, LON1 = -12.0, 172.0
LAT0, LAT1 = -60.0, 56.0
STEP = 0.3
NX = int(round((LON1 - LON0) / STEP)) + 1
NY = int(round((LAT1 - LAT0) / STEP)) + 1

n = 2 ** Z


def lon2x(lon):
    return (lon + 180.0) / 360.0 * n


def lat2y(lat):
    r = math.radians(max(-85.0, min(85.0, lat)))
    return (1.0 - math.log(math.tan(r) + 1.0 / math.cos(r)) / math.pi) / 2.0 * n


x_min, x_max = 0, n - 1
y_min, y_max = 0, n - 1
print(f"grid {NX}x{NY} @ {STEP} deg · tiles {n}x{n} @ z{Z}")

W = (x_max - x_min + 1) * 256
H = (y_max - y_min + 1) * 256
mosaic = np.zeros((H, W), dtype=np.float32)

for tx in range(x_min, x_max + 1):
    for ty in range(y_min, y_max + 1):
        url = f"https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{Z}/{tx}/{ty}.png"
        with urllib.request.urlopen(url, timeout=60) as r:
            img = Image.open(io.BytesIO(r.read())).convert("RGB")
        a = np.asarray(img, dtype=np.float64)
        elev = a[:, :, 0] * 256.0 + a[:, :, 1] + a[:, :, 2] / 256.0 - 32768.0
        mosaic[ty * 256:(ty + 1) * 256, tx * 256:(tx + 1) * 256] = elev
        print(f"  tile {tx},{ty}  min={elev.min():7.0f} max={elev.max():7.0f}")

# resample to a regular lat/lon grid (row 0 = south)
lons = np.linspace(LON0, LON1, NX)
lats = np.linspace(LAT0, LAT1, NY)
px = np.clip(np.array([lon2x(l) for l in lons]) * 256.0, 0, W - 1.001)
py = np.clip(np.array([lat2y(l) for l in lats]) * 256.0, 0, H - 1.001)
x0 = px.astype(int)
y0 = py.astype(int)
fx = px - x0
fy = py - y0
x1 = np.minimum(x0 + 1, W - 1)

out = np.zeros((NY, NX), dtype=np.float64)
for j in range(NY):
    r0 = mosaic[y0[j]]
    r1 = mosaic[min(y0[j] + 1, H - 1)]
    a = r0[x0] * (1 - fx) + r0[x1] * fx
    b = r1[x0] * (1 - fx) + r1[x1] * fx
    out[j] = a * (1 - fy[j]) + b * fy[j]

out16 = np.clip(np.round(out), -11000, 9000).astype("<i2")
os.makedirs("public/static/data", exist_ok=True)
out16.tofile("public/static/data/world.bin")
meta = {
    "lon0": LON0, "lon1": LON1, "lat0": LAT0, "lat1": LAT1,
    "nx": NX, "ny": NY, "dtype": "int16",
    "order": "row-major south->north, west->east",
    "source": f"AWS Terrain Tiles (Terrarium, ETOPO1 bathymetry), zoom {Z}",
}
with open("public/static/data/world_meta.json", "w") as f:
    json.dump(meta, f)
print("wrote public/static/data/world.bin",
      f"{out16.nbytes/1024:.0f} KiB  range {out16.min()}..{out16.max()}")
