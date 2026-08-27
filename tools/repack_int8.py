#!/usr/bin/env python3
"""
Repack the shipped int16 real-data atlases into per-block int8 atlases.

Rationale: the int16 atlases (5 x 3.9 MB + chl) transfer ~19.5 MB raw and
Cloudflare does NOT gzip application/octet-stream. Quantizing each
(month, level) block independently to int8 preserves scientific precision
(each 74x58 block spans a small physical range, so 254 steps/block resolves
T to ~0.05 degC, S to ~0.01 PSU at any single level/month) while halving the
payload; the per-block structure also gzips far better. We then ship the
.bin.gz and inflate client-side with DecompressionStream.

Reads:  public/static/data/real/{temp,sal,oxy,u,v,chl}.bin + grid_meta.json (v2)
Writes: public/static/data/real/{...}.i8.bin.gz + grid_meta_v3.json

No network access needed — repacks from the shipped real data verbatim.
Round-trip error is reported per variable and must stay tiny.
"""
import json, gzip, os
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = f'{ROOT}/public/static/data/real'

meta = json.load(open(f'{OUT}/grid_meta.json'))
g = meta['grid']
NX, NY, NZ, NM = g['nx'], g['ny'], g['nz'], g['months']
AW, AH = NZ * NX, NM * NY

def repack(name, arr2d, nblk_rows, nblk_cols, blk_h, blk_w):
    """Per-block int8 quantization. Returns int8 bytes + (scale, offset) per block."""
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

v3 = {'schema': 'varuna.grid.v3', 'grid': g, 'vars': {}, 'chl': None,
      'encoding': 'int8 per-block (month x level), gzip; value = q*scale[m][k] + offset[m][k]',
      'block': {'h': NY, 'w': NX}}

# ---- main atlases: blocks = (month, level) --------------------------------
for name in ['temp', 'sal', 'oxy', 'u', 'v']:
    vm = meta['vars'][name]
    raw = np.fromfile(f'{OUT}/{name}.bin', np.int16).astype(np.float32)
    arr = (raw * vm['scale'] + vm['offset']).reshape(AH, AW)
    q, sc, off, err = repack(name, arr, NM, NZ, NY, NX)
    gz = gzip.compress(q.tobytes(), 9)
    open(f'{OUT}/{name}.i8.bin.gz', 'wb').write(gz)
    v3['vars'][name] = {
        'label': vm['label'], 'min': vm['min'], 'max': vm['max'],
        'scales': [round(float(x), 8) for x in sc.ravel()],
        'offsets': [round(float(x), 6) for x in off.ravel()]
    }
    print(f'{name}: int16 {raw.nbytes//1024} KB -> i8.gz {len(gz)//1024} KB, max err {err:.4g}')

# ---- chl: its own grid (months x ny x nx of log10 chl), blocks = month ----
cm = meta['chl']
raw = np.fromfile(f'{OUT}/chl.bin', np.int16).astype(np.float32)
arr = (raw * cm['scale'] + cm['offset']).reshape(cm['months'] * cm['ny'], cm['nx'])
q, sc, off, err = repack('chl', arr, cm['months'], 1, cm['ny'], cm['nx'])
gz = gzip.compress(q.tobytes(), 9)
open(f'{OUT}/chl.i8.bin.gz', 'wb').write(gz)
v3['chl'] = {k: cm[k] for k in ('nx', 'ny', 'months', 'lon0c', 'lat0c', 'dx', 'dy', 'log10')}
v3['chl']['scales'] = [round(float(x), 8) for x in sc.ravel()]
v3['chl']['offsets'] = [round(float(x), 6) for x in off.ravel()]
print(f'chl: int16 {raw.nbytes//1024} KB -> i8.gz {len(gz)//1024} KB, max err {err:.4g} (log10)')

json.dump(v3, open(f'{OUT}/grid_meta_v3.json', 'w'))
print('grid_meta_v3.json:', os.path.getsize(f"{OUT}/grid_meta_v3.json")//1024, 'KB')
total = sum(os.path.getsize(f'{OUT}/{n}.i8.bin.gz') for n in ['temp','sal','oxy','u','v','chl'])
print(f'TOTAL atlas payload: {total/1048576:.2f} MB (was 19.53 MB raw int16)')
