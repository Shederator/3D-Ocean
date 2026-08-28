#!/usr/bin/env node
// Analog-ensemble displacement track model test:
// for each analysis, find similar historical situations (lat, lon, doy, motion)
// and average their CUMULATIVE future displacements at each lead.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(ROOT, 'public');
globalThis.fetch = async (url) => {
  try { return new Response(await readFile(path.join(PUB, String(url))), { status: 200 }); }
  catch { return new Response('nf', { status: 404 }); }
};
const om = await import(path.join(ROOT, 'public/static/js/ocean-model.js'));
const { Bathy } = await import(path.join(ROOT, 'public/static/js/bathy.js'));
await Promise.all([Bathy.load(), om.loadRealData()]);

const clamp = (x, a, b) => x < a ? a : x > b ? b : x;
const { exp, abs, max, min, sqrt, cos, sin, PI } = Math;
const R = 6371, rad = d => d * PI / 180;
const havKm = (a, b, c, d) => { const dLat = rad(d - b), dLon = rad(c - a);
  const q = sin(dLat/2)**2 + cos(rad(b))*cos(rad(d))*sin(dLon/2)**2; return 2*R*Math.asin(sqrt(q)); };

const tr = JSON.parse(await readFile(path.join(PUB, 'static/data/samples/ibtracs_ni_real_tracks.json'), 'utf8'));
const parseT = s => new Date(s.replace(' ', 'T') + 'Z').getTime();
const doyOf = ms => { const d = new Date(ms); return (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(),0,1))/86400000 + d.getUTCHours()/24; };
const STORMS = tr.storms.filter(s => s.track.length > 6).map(s => ({
  ...s, track: s.track.map(p => ({ ...p, ms: parseT(p.time), doy: doyOf(parseT(p.time)) }))
}));

// analog bank: every fix with known past motion and future positions
const BANK = [];
for (const s of STORMS) {
  const trk = s.track;
  for (let i = 1; i < trk.length; i++) {
    const a = trk[i - 1], b = trk[i];
    const dt = (b.ms - a.ms) / 3600e3;
    if (dt <= 0 || dt > 12) continue;
    const mu = (b.lon - a.lon) / dt * 6, mv = (b.lat - a.lat) / dt * 6;
    // future displacements at each lead from fix i
    const fut = {};
    for (const tau of [6,12,18,24,30,36,42,48,54,60,66,72,78,84,90,96,102,108,114,120]) {
      const t = b.ms + tau * 3600e3;
      if (t > trk[trk.length - 1].ms) break;
      let j = 0; while (j < trk.length - 1 && trk[j + 1].ms < t) j++;
      if (j >= trk.length - 1) break;
      const q = trk[j], w = trk[j + 1];
      const f = clamp((t - q.ms) / (w.ms - q.ms || 1), 0, 1);
      fut[tau] = [q.lon + (w.lon - q.lon) * f - b.lon, q.lat + (w.lat - q.lat) * f - b.lat];
    }
    BANK.push({ sid: s.sid, lon: b.lon, lat: b.lat, doy: b.doy, mu, mv, V: b.wind_kt || 0, fut });
  }
}
console.log('bank size:', BANK.length);

function analogDisp(lon, lat, doy, mu, mv, V, exclude, cfg) {
  const { sPos, sDoy, sMot, sV } = cfg;
  const i2P = 1/(2*sPos*sPos), i2D = 1/(2*sDoy*sDoy), i2M = 1/(2*sMot*sMot), i2V = sV ? 1/(2*sV*sV) : 0;
  const acc = {};   // tau -> [su, sv, sw]
  for (const g of BANK) {
    if (g.sid === exclude) continue;
    let dd = abs(g.doy - doy); if (dd > 182.5) dd = 365 - dd;
    const dPos2 = (g.lon - lon) ** 2 + (g.lat - lat) ** 2;
    const dMot2 = (g.mu - mu) ** 2 + (g.mv - mv) ** 2;
    const w = exp(-dPos2 * i2P - dd * dd * i2D - dMot2 * i2M - (i2V ? (g.V - V) ** 2 * i2V : 0));
    if (w < 1e-4) continue;
    for (const [tau, [du, dv]] of Object.entries(g.fut)) {
      (acc[tau] ??= [0, 0, 0]);
      acc[tau][0] += w * du; acc[tau][1] += w * dv; acc[tau][2] += w;
    }
  }
  return acc;
}

function backtest(cfg) {
  const taus = [12, 24, 36, 48, 60, 72];
  const agg = {}; for (const t of taus) agg[t] = { m: [], p: [] };
  for (const s of STORMS) {
    const trk = s.track;
    for (let a = 2; a < trk.length - 2; a += 2) {
      const A = trk[a];
      let pu = 0, pv = 0, pw = 0;
      for (let i = max(1, a - 2); i <= a; i++) {
        const q = trk[i-1], b = trk[i];
        const dt = (b.ms - q.ms) / 3600e3;
        if (dt <= 0 || dt > 12) continue;
        const w = i === a ? 2 : 1;
        pu += w * (b.lon - q.lon) / dt * 6; pv += w * (b.lat - q.lat) / dt * 6; pw += w;
      }
      if (pw > 0) { pu /= pw; pv /= pw; }
      const acc = analogDisp(A.lon, A.lat, A.doy, pu, pv, A.wind_kt || 25, s.sid, cfg);
      const P0 = trk[max(0, a - 2)];
      const dth = (A.ms - P0.ms) / 3600e3 || 6;
      const puH = (A.lon - P0.lon) / dth, pvH = (A.lat - P0.lat) / dth;
      for (const t of taus) {
        const vt = A.ms + t * 3600e3;
        if (vt > trk[trk.length - 1].ms) break;
        let i = 0; while (i < trk.length - 1 && trk[i + 1].ms < vt) i++;
        if (i >= trk.length - 1) break;
        const q = trk[i], b = trk[i + 1];
        const f = clamp((vt - q.ms) / (b.ms - q.ms || 1), 0, 1);
        const vlon = q.lon + (b.lon - q.lon) * f, vlat = q.lat + (b.lat - q.lat) * f;
        const A2 = acc[t];
        // blend analog displacement with pure persistence by effective weight
        let mlon, mlat;
        if (A2 && A2[2] > cfg.minW) {
          const au = A2[0] / A2[2], av = A2[1] / A2[2];
          const wA = A2[2] / (A2[2] + cfg.WP);        // shrink toward persistence
          mlon = A.lon + wA * au + (1 - wA) * pu * t / 6;
          mlat = A.lat + wA * av + (1 - wA) * pv * t / 6;
        } else { mlon = A.lon + pu * t / 6; mlat = A.lat + pv * t / 6; }
        agg[t].m.push(havKm(mlon, mlat, vlon, vlat));
        agg[t].p.push(havKm(A.lon + puH * t, A.lat + pvH * t, vlon, vlat));
      }
    }
  }
  const mean = a => a.length ? a.reduce((x, y) => x + y) / a.length : null;
  const out = {};
  for (const t of taus) out[t] = { mKm: mean(agg[t].m), pKm: mean(agg[t].p), n: agg[t].m.length };
  return out;
}

const show = (l, r) => console.log(l.padEnd(44) +
  [24, 48, 72].map(t => `${t}h ${r[t].mKm.toFixed(0)}/${((1-r[t].mKm/r[t].pKm)*100).toFixed(0)}%`).join('  '));

for (const sPos of [3, 4.5, 6]) for (const sMot of [0.25, 0.4, 0.6]) {
  show(`analog sPos=${sPos} sMot=${sMot} sDoy=30`, backtest({ sPos, sDoy: 30, sMot, sV: 0, minW: 0.3, WP: 0.5 }));
}
