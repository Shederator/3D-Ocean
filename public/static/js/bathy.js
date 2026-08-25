// ============ Real-world bathymetry (ETOPO1 via AWS Terrain Tiles) ============
import { DOMAIN } from './ocean-model.js';

export const Bathy = {
  nx: 0, ny: 0, data: null, meta: null,

  async load() {
    const [metaRes, binRes] = await Promise.all([
      fetch('/static/data/bathy_meta.json'),
      fetch('/static/data/bathy.bin')
    ]);
    this.meta = await metaRes.json();
    const buf = await binRes.arrayBuffer();
    this.data = new Int16Array(buf);
    this.nx = this.meta.nx; this.ny = this.meta.ny;
    return this;
  },

  /** Elevation in meters at lon/lat (negative = below sea level). Bilinear. */
  at(lon, lat) {
    const m = this.meta;
    const fx = (lon - m.lon0) / (m.lon1 - m.lon0) * (this.nx - 1);
    const fy = (lat - m.lat0) / (m.lat1 - m.lat0) * (this.ny - 1);
    const x0 = Math.max(0, Math.min(this.nx - 2, Math.floor(fx)));
    const y0 = Math.max(0, Math.min(this.ny - 2, Math.floor(fy)));
    const ax = Math.min(1, Math.max(0, fx - x0)), ay = Math.min(1, Math.max(0, fy - y0));
    const d = this.data, n = this.nx;
    const v00 = d[y0 * n + x0], v10 = d[y0 * n + x0 + 1], v01 = d[(y0 + 1) * n + x0], v11 = d[(y0 + 1) * n + x0 + 1];
    return (v00 * (1 - ax) + v10 * ax) * (1 - ay) + (v01 * (1 - ax) + v11 * ax) * ay;
  },

  isOcean(lon, lat) { return this.at(lon, lat) < -5; },
  oceanDepth(lon, lat) { return Math.max(0, -this.at(lon, lat)); },

  /** Float32 texture data (for GPU sampling in field shaders). */
  floatData() {
    const out = new Float32Array(this.nx * this.ny);
    for (let i = 0; i < out.length; i++) out[i] = this.data[i];
    return out;
  }
};

export const PLACES = [
  { name: 'Arabian Sea', lon: 64, lat: 15, zoom: 30, desc: 'High-salinity basin · OMZ' },
  { name: 'Bay of Bengal', lon: 88, lat: 12, zoom: 28, desc: 'Freshwater-stratified basin' },
  { name: 'Equatorial Indian Ocean', lon: 75, lat: 0, zoom: 32, desc: 'EUC & equatorial jets' },
  { name: 'Somali Upwelling', lon: 52, lat: 9, zoom: 20, desc: 'SW-monsoon cold filaments' },
  { name: 'Great Whirl', lon: 53.5, lat: 8.5, zoom: 16, desc: 'Anticyclonic monsoon gyre' },
  { name: 'Lakshadweep Sea', lon: 72.5, lat: 10, zoom: 16, desc: 'Winter warm pool' },
  { name: 'Andaman Sea', lon: 96, lat: 10, zoom: 20, desc: 'Internal-wave hotspot' },
  { name: 'Sri Lanka Dome', lon: 83, lat: 7.5, zoom: 14, desc: 'Cyclonic monsoon dome' },
  { name: 'Chennai Coast', lon: 80.4, lat: 13.1, zoom: 12, desc: 'East-coast advisory zone' },
  { name: 'Mumbai Offshore', lon: 72.2, lat: 19, zoom: 12, desc: 'West-coast shelf' },
  { name: 'Kochi Waters', lon: 75.8, lat: 9.9, zoom: 12, desc: 'Mud-bank & upwelling zone' },
  { name: 'Visakhapatnam Coast', lon: 83.5, lat: 17.5, zoom: 12, desc: 'INCOIS HQ waters' },
  { name: 'Maldives Ridge', lon: 73.3, lat: 3.5, zoom: 14, desc: 'Chagos–Laccadive ridge' },
  { name: 'Ninety East Ridge', lon: 90, lat: -5, zoom: 25, desc: 'Aseismic ridge line' },
  { name: 'Carlsberg Ridge', lon: 62, lat: 5, zoom: 25, desc: 'Mid-ocean spreading ridge' },
  { name: 'Sunda Trench', lon: 107, lat: -10.5, zoom: 20, desc: 'Deepest point in domain' }
];
