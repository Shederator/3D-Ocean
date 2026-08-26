// ============================================================================
// VARUNA — Canvas chart engine: depth-vs-variable profiles, T-S diagram,
// obs-vs-model comparison, timeline spark charts. Crisp HiDPI rendering.
// ============================================================================
import { sigmaTheta } from './ocean-model.js';

const FONT = '10px "JetBrains Mono", monospace';
const GRID = 'rgba(255,255,255,0.055)';
const AXIS = 'rgba(255,255,255,0.22)';
const TXT = '#6d7787';

function setupCanvas(canvas, cssH) {
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const w = canvas.clientWidth || canvas.parentElement.clientWidth || 320;
  canvas.style.height = cssH + 'px';
  canvas.width = w * dpr; canvas.height = cssH * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, cssH);
  return { ctx, w, h: cssH };
}

function niceTicks(mn, mx, n = 5) {
  const span = mx - mn || 1;
  const step0 = span / n;
  const mag = Math.pow(10, Math.floor(Math.log10(step0)));
  const norm = step0 / mag;
  const step = (norm < 1.5 ? 1 : norm < 3.5 ? 2 : norm < 7.5 ? 5 : 10) * mag;
  const t0 = Math.ceil(mn / step) * step;
  const out = [];
  for (let v = t0; v <= mx + 1e-9; v += step) out.push(v);
  return out;
}

/**
 * Depth profile chart: obs series (+ optional model series) vs depth.
 * series: [{data: [[val, depth],...], color, width, dash, label}]
 */
export function drawProfile(canvas, series, opts = {}) {
  const { ctx, w, h } = setupCanvas(canvas, opts.height || 210);
  const padL = 40, padR = 12, padT = 8, padB = 24;
  const pw = w - padL - padR, ph = h - padT - padB;

  let vmin = Infinity, vmax = -Infinity, dmax = 0;
  for (const s of series) for (const [v, d] of s.data) {
    if (v < vmin) vmin = v; if (v > vmax) vmax = v; if (d > dmax) dmax = d;
  }
  if (opts.vmin !== undefined) vmin = opts.vmin;
  if (opts.vmax !== undefined) vmax = opts.vmax;
  const pad = (vmax - vmin) * 0.06 || 0.5;
  vmin -= pad; vmax += pad;
  dmax = opts.dmax || dmax;

  const X = v => padL + (v - vmin) / (vmax - vmin) * pw;
  const Y = d => padT + (d / dmax) * ph;

  // grid
  ctx.strokeStyle = GRID; ctx.lineWidth = 1;
  ctx.font = FONT; ctx.fillStyle = TXT;
  for (const tv of niceTicks(vmin, vmax, 4)) {
    ctx.beginPath(); ctx.moveTo(X(tv), padT); ctx.lineTo(X(tv), padT + ph); ctx.stroke();
    ctx.textAlign = 'center';
    ctx.fillText(fmtNum(tv), X(tv), h - 8);
  }
  for (const td of niceTicks(0, dmax, 5)) {
    ctx.beginPath(); ctx.moveTo(padL, Y(td)); ctx.lineTo(padL + pw, Y(td)); ctx.stroke();
    ctx.textAlign = 'right';
    ctx.fillText(td >= 1000 ? (td / 1000) + 'k' : String(Math.round(td)), padL - 5, Y(td) + 3);
  }
  // axis frame
  ctx.strokeStyle = AXIS;
  ctx.strokeRect(padL, padT, pw, ph);

  // special depth annotations
  if (opts.annotations) {
    for (const an of opts.annotations) {
      ctx.strokeStyle = an.color; ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(padL, Y(an.depth)); ctx.lineTo(padL + pw, Y(an.depth)); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = an.color; ctx.textAlign = 'left';
      ctx.fillText(an.label, padL + 4, Y(an.depth) - 4);
    }
  }

  for (const s of series) {
    ctx.strokeStyle = s.color; ctx.lineWidth = s.width || 2;
    ctx.setLineDash(s.dash || []);
    ctx.beginPath();
    let first = true;
    for (const [v, d] of s.data) {
      const x = X(v), y = Y(d);
      if (first) { ctx.moveTo(x, y); first = false; } else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    if (s.dots) {
      ctx.fillStyle = s.color;
      for (const [v, d] of s.data.filter((_, i) => i % (s.dotEvery || 4) === 0)) {
        ctx.beginPath(); ctx.arc(X(v), Y(d), 2, 0, 7); ctx.fill();
      }
    }
  }

  // axis labels — xlabel in top-right corner to avoid tick collisions
  ctx.fillStyle = TXT;
  if (opts.xlabel) { ctx.textAlign = 'right'; ctx.fillText(opts.xlabel, padL + pw - 5, padT + 12); }
  ctx.textAlign = 'center';
  ctx.save();
  ctx.translate(10, padT + ph / 2); ctx.rotate(-Math.PI / 2);
  ctx.fillText(opts.ylabel || 'Depth (m)', 0, 0);
  ctx.restore();
  return { X, Y, padL, padT, pw, ph, vmin, vmax, dmax };
}

/** T-S diagram with sigma-theta isopycnals */
export function drawTS(canvas, points, opts = {}) {
  const { ctx, w, h } = setupCanvas(canvas, opts.height || 210);
  const padL = 40, padR = 12, padT = 10, padB = 26;
  const pw = w - padL - padR, ph = h - padT - padB;
  let smin = Infinity, smax = -Infinity, tmin = Infinity, tmax = -Infinity;
  for (const p of points) {
    if (p.S < smin) smin = p.S; if (p.S > smax) smax = p.S;
    if (p.T < tmin) tmin = p.T; if (p.T > tmax) tmax = p.T;
  }
  smin -= 0.15; smax += 0.15; tmin -= 1; tmax += 1;
  const X = s => padL + (s - smin) / (smax - smin) * pw;
  const Y = t => padT + (1 - (t - tmin) / (tmax - tmin)) * ph;

  // isopycnals
  ctx.font = FONT;
  const sigmas = [];
  for (let sg = 20; sg <= 28.5; sg += 0.5) sigmas.push(sg);
  for (const sg of sigmas) {
    ctx.strokeStyle = 'rgba(63,184,196,0.14)'; ctx.lineWidth = 1;
    ctx.beginPath();
    let started = false, lx = 0, ly = 0;
    for (let i = 0; i <= 60; i++) {
      const S = smin + (smax - smin) * i / 60;
      // find T such that sigma(S,T)=sg by bisection
      let lo = -2, hi = 35;
      for (let k = 0; k < 28; k++) {
        const mid = (lo + hi) / 2;
        if (sigmaTheta(S, mid) > sg) lo = mid; else hi = mid;
      }
      const T = (lo + hi) / 2;
      if (T < tmin || T > tmax) { started = false; continue; }
      const x = X(S), y = Y(T);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      lx = x; ly = y;
    }
    ctx.stroke();
    if (lx > padL && ly > padT && ly < padT + ph - 4) {
      ctx.fillStyle = 'rgba(63,184,196,0.55)';
      ctx.textAlign = 'right';
      ctx.fillText(sg.toFixed(1), lx - 2, ly - 2);
    }
  }

  ctx.strokeStyle = AXIS;
  ctx.strokeRect(padL, padT, pw, ph);
  ctx.fillStyle = TXT;
  for (const ts of niceTicks(smin, smax, 4)) {
    ctx.textAlign = 'center'; ctx.fillText(ts.toFixed(1), X(ts), h - 10);
  }
  for (const tt of niceTicks(tmin, tmax, 5)) {
    ctx.textAlign = 'right'; ctx.fillText(String(Math.round(tt)), padL - 5, Y(tt) + 3);
  }
  ctx.textAlign = 'center';
  ctx.fillText('Salinity (PSU)', padL + pw / 2, h - 0.5);
  ctx.save(); ctx.translate(10, padT + ph / 2); ctx.rotate(-Math.PI / 2);
  ctx.fillText('T (°C)', 0, 0); ctx.restore();

  // colored scatter by depth
  const dmax = points[points.length - 1]?.d || 2000;
  for (const p of points) {
    const t = Math.min(1, p.d / dmax);
    const r = Math.round(56 + 199 * (1 - t)), g = Math.round(189 - 90 * t), b = Math.round(248 - 60 * t);
    ctx.fillStyle = `rgba(${r},${g},${b},0.9)`;
    ctx.beginPath(); ctx.arc(X(p.S), Y(p.T), 2.2, 0, 7); ctx.fill();
  }
  // depth colorbar hint
  ctx.fillStyle = TXT; ctx.textAlign = 'left';
  ctx.fillText('● surface → deep', padL + 6, padT + 12);
}

/** misfit bar chart (obs - model) vs depth */
export function drawMisfit(canvas, rows, opts = {}) {
  const { ctx, w, h } = setupCanvas(canvas, opts.height || 170);
  const padL = 40, padR = 12, padT = 8, padB = 24;
  const pw = w - padL - padR, ph = h - padT - padB;
  let mmax = 0, dmax = 0;
  for (const r of rows) { mmax = Math.max(mmax, Math.abs(r.misfit)); dmax = Math.max(dmax, r.d); }
  mmax = Math.max(mmax * 1.15, opts.minScale || 0.1);
  const X = v => padL + pw / 2 + (v / mmax) * (pw / 2);
  const Y = d => padT + (d / dmax) * ph;
  ctx.font = FONT;
  ctx.strokeStyle = GRID;
  for (const td of niceTicks(0, dmax, 5)) {
    ctx.beginPath(); ctx.moveTo(padL, Y(td)); ctx.lineTo(padL + pw, Y(td)); ctx.stroke();
    ctx.fillStyle = TXT; ctx.textAlign = 'right';
    ctx.fillText(td >= 1000 ? (td / 1000) + 'k' : String(Math.round(td)), padL - 5, Y(td) + 3);
  }
  ctx.strokeStyle = 'rgba(230,234,240,0.30)';
  ctx.beginPath(); ctx.moveTo(X(0), padT); ctx.lineTo(X(0), padT + ph); ctx.stroke();
  ctx.strokeStyle = AXIS; ctx.strokeRect(padL, padT, pw, ph);
  for (const r of rows) {
    ctx.fillStyle = r.misfit >= 0 ? 'rgba(217,138,106,0.85)' : 'rgba(127,168,204,0.85)';
    const x0 = X(0), x1 = X(r.misfit);
    ctx.fillRect(Math.min(x0, x1), Y(r.d) - 1.4, Math.abs(x1 - x0), 2.8);
  }
  ctx.fillStyle = TXT; ctx.textAlign = 'center';
  ctx.fillText(`− model warmer   |   obs warmer + (±${fmtNum(mmax)}${opts.unit || ''})`, padL + pw / 2, h - 8);
}

/** small sparkline for stats panel */
export function drawSpark(canvas, values, { color = '#3fb8c4', fill = 'rgba(63,184,196,0.12)', marker = -1 } = {}) {
  const { ctx, w, h } = setupCanvas(canvas, canvas.clientHeight || 54);
  let mn = Math.min(...values), mx = Math.max(...values);
  const pad = (mx - mn) * 0.15 || 0.5; mn -= pad; mx += pad;
  const X = i => 6 + (i / (values.length - 1)) * (w - 12);
  const Y = v => 6 + (1 - (v - mn) / (mx - mn)) * (h - 12);
  ctx.beginPath();
  values.forEach((v, i) => i === 0 ? ctx.moveTo(X(i), Y(v)) : ctx.lineTo(X(i), Y(v)));
  ctx.strokeStyle = color; ctx.lineWidth = 1.6; ctx.stroke();
  ctx.lineTo(X(values.length - 1), h); ctx.lineTo(X(0), h); ctx.closePath();
  ctx.fillStyle = fill; ctx.fill();
  if (marker >= 0 && marker < values.length) {
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(X(marker), Y(values[marker]), 2.6, 0, 7); ctx.fill();
    ctx.strokeStyle = color; ctx.stroke();
  }
}

function fmtNum(v) {
  const a = Math.abs(v);
  if (a >= 100) return v.toFixed(0);
  if (a >= 10) return v.toFixed(1);
  if (a >= 1) return v.toFixed(1);
  return v.toFixed(2);
}

// ============================================================================
// Analysis-tool charts
// ============================================================================

/** Annual time series (73 pentads) with month axis */
export function drawTimeSeries(canvas, values, { color = '#3fb8c4', unit = '', marker = -1, height = 120, fmt = fmtNum } = {}) {
  const { ctx, w, h } = setupCanvas(canvas, height);
  const padL = 42, padR = 8, padT = 8, padB = 18;
  const pw = w - padL - padR, ph = h - padT - padB;
  let mn = Math.min(...values), mx = Math.max(...values);
  const pad = (mx - mn) * 0.1 || 0.5; mn -= pad; mx += pad;
  const X = i => padL + (i / (values.length - 1)) * pw;
  const Y = v => padT + (1 - (v - mn) / (mx - mn)) * ph;
  ctx.font = FONT;
  // month grid
  const MLET = ['J','F','M','A','M','J','J','A','S','O','N','D'];
  ctx.strokeStyle = GRID; ctx.fillStyle = TXT;
  for (let m = 0; m < 12; m++) {
    const x = padL + (m / 12) * pw;
    ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + ph); ctx.stroke();
    ctx.textAlign = 'center'; ctx.fillText(MLET[m], padL + ((m + 0.5) / 12) * pw, h - 5);
  }
  for (const tv of niceTicks(mn, mx, 3)) {
    ctx.strokeStyle = GRID;
    ctx.beginPath(); ctx.moveTo(padL, Y(tv)); ctx.lineTo(padL + pw, Y(tv)); ctx.stroke();
    ctx.fillStyle = TXT; ctx.textAlign = 'right';
    ctx.fillText(fmt(tv), padL - 4, Y(tv) + 3);
  }
  ctx.strokeStyle = AXIS; ctx.strokeRect(padL, padT, pw, ph);
  // fill + line
  ctx.beginPath();
  values.forEach((v, i) => i === 0 ? ctx.moveTo(X(i), Y(v)) : ctx.lineTo(X(i), Y(v)));
  ctx.strokeStyle = color; ctx.lineWidth = 1.8; ctx.stroke();
  ctx.lineTo(X(values.length - 1), padT + ph); ctx.lineTo(X(0), padT + ph); ctx.closePath();
  ctx.fillStyle = color + '22'; ctx.fill();
  if (marker >= 0 && marker < values.length) {
    ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(X(marker), padT); ctx.lineTo(X(marker), padT + ph); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(X(marker), Y(values[marker]), 2.8, 0, 7); ctx.fill();
    ctx.strokeStyle = color; ctx.stroke();
  }
  if (unit) { ctx.fillStyle = TXT; ctx.textAlign = 'right'; ctx.fillText(unit, padL + pw - 4, padT + 11); }
}

/** Histogram of sampled values */
export function drawHistogram(canvas, values, { color = '#3fb8c4', bins = 14, height = 110, fmt = fmtNum } = {}) {
  const { ctx, w, h } = setupCanvas(canvas, height);
  const padL = 10, padR = 10, padT = 8, padB = 20;
  const pw = w - padL - padR, ph = h - padT - padB;
  if (!values.length) return;
  let mn = Math.min(...values), mx = Math.max(...values);
  if (mx - mn < 1e-9) { mn -= 0.5; mx += 0.5; }
  const counts = new Array(bins).fill(0);
  for (const v of values) {
    const b = Math.min(bins - 1, Math.floor((v - mn) / (mx - mn) * bins));
    counts[b]++;
  }
  const cmax = Math.max(...counts);
  const bw = pw / bins;
  ctx.font = FONT;
  for (let b = 0; b < bins; b++) {
    const bh = (counts[b] / cmax) * ph;
    ctx.fillStyle = color + 'cc';
    ctx.fillRect(padL + b * bw + 1, padT + ph - bh, bw - 2, bh);
  }
  ctx.strokeStyle = AXIS; ctx.strokeRect(padL, padT, pw, ph);
  ctx.fillStyle = TXT;
  ctx.textAlign = 'left'; ctx.fillText(fmt(mn), padL, h - 6);
  ctx.textAlign = 'right'; ctx.fillText(fmt(mx), padL + pw, h - 6);
  ctx.textAlign = 'center'; ctx.fillText(`n=${values.length}`, padL + pw / 2, h - 6);
}

/**
 * 2D vertical-section curtain (distance × depth), filled with the colormap.
 * sample(lon, lat, d) → value | null (null = below seafloor).
 */
export function drawSection2D(canvas, { A, B, sample, cmap, dmax = 2000, lengthKm = 0,
  height = 190, fmt = fmtNum, nx = 130, nz = 68 } = {}) {
  const { ctx, w, h } = setupCanvas(canvas, height);
  const padL = 42, padR = 10, padT = 8, padB = 20;
  const pw = w - padL - padR, ph = h - padT - padB;
  const img = ctx.createImageData(Math.max(2, Math.round(pw)), Math.max(2, Math.round(ph)));
  const iw = img.width, ih = img.height;
  // sample coarse grid, then nearest-cell fill (fast + crisp)
  const grid = new Float32Array(nx * nz);
  const wet = new Uint8Array(nx * nz);
  let vmin = Infinity, vmax = -Infinity;
  for (let i = 0; i < nx; i++) {
    const s = i / (nx - 1);
    const lon = A[0] + (B[0] - A[0]) * s, lat = A[1] + (B[1] - A[1]) * s;
    for (let k = 0; k < nz; k++) {
      const d = (k / (nz - 1)) * dmax;
      const v = sample(lon, lat, d);
      const gi = k * nx + i;
      if (v === null) { wet[gi] = 0; continue; }
      wet[gi] = 1; grid[gi] = v;
      if (v < vmin) vmin = v;
      if (v > vmax) vmax = v;
    }
  }
  if (vmin > vmax) { vmin = 0; vmax = 1; }
  for (let py = 0; py < ih; py++) {
    const k = Math.min(nz - 1, Math.round((py / (ih - 1)) * (nz - 1)));
    for (let px = 0; px < iw; px++) {
      const i = Math.min(nx - 1, Math.round((px / (iw - 1)) * (nx - 1)));
      const gi = k * nx + i, o = (py * iw + px) * 4;
      if (!wet[gi]) { // seafloor / land
        img.data[o] = 16; img.data[o + 1] = 19; img.data[o + 2] = 26; img.data[o + 3] = 255;
        continue;
      }
      const t = (grid[gi] - vmin) / (vmax - vmin || 1e-9);
      const [r, g, b] = cmap(Math.min(1, Math.max(0, t)));
      img.data[o] = r; img.data[o + 1] = g; img.data[o + 2] = b; img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, padL, padT);
  // axes
  ctx.font = FONT; ctx.strokeStyle = AXIS; ctx.strokeRect(padL, padT, pw, ph);
  ctx.fillStyle = TXT;
  for (const td of niceTicks(0, dmax, 4)) {
    const y = padT + (td / dmax) * ph;
    ctx.textAlign = 'right'; ctx.fillText(td >= 1000 ? (td / 1000) + 'k' : String(Math.round(td)), padL - 4, y + 3);
  }
  ctx.textAlign = 'left'; ctx.fillText('A', padL + 3, h - 6);
  ctx.textAlign = 'right'; ctx.fillText('B', padL + pw - 3, h - 6);
  ctx.textAlign = 'center';
  ctx.fillText(`${Math.round(lengthKm)} km`, padL + pw / 2, h - 6);
  ctx.save(); ctx.translate(9, padT + ph / 2); ctx.rotate(-Math.PI / 2);
  ctx.fillText('Depth (m)', 0, 0); ctx.restore();
  return { vmin, vmax };
}

/** Cyclone intensity timeline: wind (kt) with IMD category bands */
export function drawStormIntensity(canvas, track, { height = 120 } = {}) {
  const { ctx, w, h } = setupCanvas(canvas, height);
  const padL = 34, padR = 8, padT = 8, padB = 18;
  const pw = w - padL - padR, ph = h - padT - padB;
  const winds = track.map(p => p.wind_kt || 0);
  const wmax = Math.max(70, Math.max(...winds) * 1.12);
  const X = i => padL + (i / Math.max(1, track.length - 1)) * pw;
  const Y = v => padT + (1 - v / wmax) * ph;
  ctx.font = FONT;
  // category bands (IMD): D 17-33, CS 34-47, SCS 48-63, VSCS 64-89, ESCS 90-119, SuCS 120+
  const bands = [[17, '#7fa8cc22'], [34, '#d4bc5c22'], [48, '#e0975f26'], [64, '#d98a6a26'], [90, '#c0513826'], [120, '#8f1d1a2e']];
  for (let b = 0; b < bands.length; b++) {
    const lo = bands[b][0], hi = b < bands.length - 1 ? bands[b + 1][0] : wmax;
    if (lo > wmax) break;
    ctx.fillStyle = bands[b][1];
    ctx.fillRect(padL, Y(Math.min(hi, wmax)), pw, Y(lo) - Y(Math.min(hi, wmax)));
  }
  for (const tv of [34, 64, 90, 120]) {
    if (tv > wmax) continue;
    ctx.strokeStyle = GRID;
    ctx.beginPath(); ctx.moveTo(padL, Y(tv)); ctx.lineTo(padL + pw, Y(tv)); ctx.stroke();
    ctx.fillStyle = TXT; ctx.textAlign = 'right'; ctx.fillText(String(tv), padL - 4, Y(tv) + 3);
  }
  ctx.strokeStyle = AXIS; ctx.strokeRect(padL, padT, pw, ph);
  ctx.strokeStyle = '#e0975f'; ctx.lineWidth = 2;
  ctx.beginPath();
  let started = false;
  track.forEach((p, i) => {
    if (p.wind_kt == null) return;
    const x = X(i), y = Y(p.wind_kt);
    if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
  });
  ctx.stroke();
  ctx.fillStyle = TXT; ctx.textAlign = 'left';
  ctx.fillText(track[0]?.time?.slice(0, 10) || '', padL, h - 5);
  ctx.textAlign = 'right';
  ctx.fillText(track[track.length - 1]?.time?.slice(0, 10) || '', padL + pw, h - 5);
  ctx.fillText('kt', padL + pw - 4, padT + 11);
}
