#!/usr/bin/env python3
"""Build a real-world bathymetry grid for the Indian Ocean from AWS Terrain Tiles
(Terrarium encoding, includes ETOPO1 bathymetry at low zooms).
Output: int16 binary (meters, row-major, south->north rows, west->east cols) + JSON meta.
"""
import json, math, os, io, urllib.request
import numpy as np
from PIL import Image

Z = 5
LON0, LON1 = 38.0, 112.0
LAT0, LAT1 = -28.0, 30.0
NX, NY = 592, 464  # 0.125 deg

n = 2 ** Z

def lon2x(lon): return (lon + 180.0) / 360.0 * n
def lat2y(lat):
    r = math.radians(lat)
    return (1.0 - math.log(math.tan(r) + 1.0 / math.cos(r)) / math.pi) / 2.0 * n

x_min, x_max = int(lon2x(LON0)), int(lon2x(LON1))
y_min, y_max = int(lat2y(LAT1)), int(lat2y(LAT0))
print("tiles x", x_min, x_max, "y", y_min, y_max)

tiles = {}
for tx in range(x_min, x_max + 1):
    for ty in range(y_min, y_max + 1):
        url = f"https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{Z}/{tx}/{ty}.png"
        with urllib.request.urlopen(url, timeout=30) as r:
            img = Image.open(io.BytesIO(r.read())).convert("RGB")
        a = np.asarray(img, dtype=np.float64)
        elev = a[:, :, 0] * 256.0 + a[:, :, 1] + a[:, :, 2] / 256.0 - 32768.0
        tiles[(tx, ty)] = elev
        print("got", tx, ty, f"min={elev.min():.0f} max={elev.max():.0f}")

# mosaic in mercator pixel space
W = (x_max - x_min + 1) * 256
H = (y_max - y_min + 1) * 256
mosaic = np.zeros((H, W))
for (tx, ty), e in tiles.items():
    mosaic[(ty - y_min) * 256:(ty - y_min + 1) * 256, (tx - x_min) * 256:(tx - x_min + 1) * 256] = e

# sample to regular lat/lon grid (row 0 = south)
lons = np.linspace(LON0, LON1, NX)
lats = np.linspace(LAT0, LAT1, NY)
px = (np.array([lon2x(l) for l in lons]) - x_min) * 256.0
py = (np.array([lat2y(l) for l in lats]) - y_min) * 256.0
pxi = np.clip(px, 0, W - 1.001); pyi = np.clip(py, 0, H - 1.001)
x0 = pxi.astype(int); y0 = pyi.astype(int)
fx = pxi - x0; fy = pyi - y0
out = np.zeros((NY, NX))
for j in range(NY):
    r0 = mosaic[y0[j]]; r1 = mosaic[min(y0[j] + 1, H - 1)]
    a = r0[x0] * (1 - fx) + r0[np.minimum(x0 + 1, W - 1)] * fx
    b = r1[x0] * (1 - fx) + r1[np.minimum(x0 + 1, W - 1)] * fx
    out[j] = a * (1 - fy[j]) + b * fy[j]

out16 = np.clip(np.round(out), -11000, 9000).astype("<i2")
os.makedirs("public/static/data", exist_ok=True)
out16.tofile("public/static/data/bathy.bin")
meta = {"lon0": LON0, "lon1": LON1, "lat0": LAT0, "lat1": LAT1, "nx": NX, "ny": NY,
        "dtype": "int16", "order": "row-major south->north, west->east",
        "source": "AWS Terrain Tiles (Terrarium, ETOPO1 bathymetry), zoom 5"}
json.dump(meta, open("public/static/data/bathy_meta.json", "w"))
print("wrote", out16.shape, "min", out16.min(), "max", out16.max())
