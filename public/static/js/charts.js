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

/** Histogram of sampled values, with mean and ±1σ markers */
export function drawHistogram(canvas, values, { color = '#3fb8c4', bins = 16, height = 112, fmt = fmtNum } = {}) {
  const { ctx, w, h } = setupCanvas(canvas, height);
  const padL = 10, padR = 10, padT = 8, padB = 20;
  const pw = w - padL - padR, ph = h - padT - padB;
  if (!values.length) return;
  let mn = Math.min(...values), mx = Math.max(...values);
  if (mx - mn < 1e-9) { mn -= 0.5; mx += 0.5; }
  const counts = new Array(bins).fill(0);
  let sum = 0, sum2 = 0;
  for (const v of values) {
    const b = Math.min(bins - 1, Math.floor((v - mn) / (mx - mn) * bins));
    counts[b]++; sum += v; sum2 += v * v;
  }
  const mean = sum / values.length;
  const std = Math.sqrt(Math.max(0, sum2 / values.length - mean * mean));
  const cmax = Math.max(...counts);
  const bw = pw / bins;
  const Xv = v => padL + (v - mn) / (mx - mn) * pw;
  ctx.font = FONT;
  // ±1σ band behind the bars
  ctx.fillStyle = 'rgba(255,255,255,0.045)';
  ctx.fillRect(Math.max(padL, Xv(mean - std)), padT,
    Math.min(padL + pw, Xv(mean + std)) - Math.max(padL, Xv(mean - std)), ph);
  for (let b = 0; b < bins; b++) {
    const bh = (counts[b] / cmax) * ph;
    ctx.fillStyle = color + 'cc';
    ctx.fillRect(padL + b * bw + 1, padT + ph - bh, bw - 2, bh);
  }
  // mean line
  ctx.strokeStyle = 'rgba(255,255,255,0.55)'; ctx.setLineDash([3, 3]);
  ctx.beginPath(); ctx.moveTo(Xv(mean), padT); ctx.lineTo(Xv(mean), padT + ph); ctx.stroke();
  ctx.setLineDash([]);
  ctx.strokeStyle = AXIS; ctx.strokeRect(padL, padT, pw, ph);
  ctx.fillStyle = TXT;
  ctx.textAlign = 'left'; ctx.fillText(fmt(mn), padL, h - 6);
  ctx.textAlign = 'right'; ctx.fillText(fmt(mx), padL + pw, h - 6);
  ctx.textAlign = 'center'; ctx.fillText(`x̄=${fmt(mean)} · σ=${fmt(std)} · n=${values.length}`, padL + pw / 2, h - 6);
}

/**
 * 2D vertical-section curtain (distance × depth), filled with the colormap.
 * sample(lon, lat, d) → value | null (null = below seafloor).
 *
 * Renders the sampled grid into an offscreen canvas and drawImage()s it into
 * the plot rectangle — unlike putImageData (which ignores the HiDPI transform
 * and painted the curtain off-centre at a fraction of the frame), drawImage
 * honours the DPR scale, so the heatmap always fills the axes exactly.
 */
export function drawSection2D(canvas, { A, B, sample, cmap, dmax = 2000, lengthKm = 0,
  height = 200, fmt = fmtNum, nx = 150, nz = 80 } = {}) {
  const { ctx, w, h } = setupCanvas(canvas, height);
  const padL = 42, padR = 10, padT = 8, padB = 20;
  const pw = w - padL - padR, ph = h - padT - padB;

  // ---- sample the section grid -------------------------------------------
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

  // ---- paint: data layer (dry cells inherit last wet value so bilinear
  //      smoothing never bleeds seafloor darkness into the water column),
  //      then a crisp seafloor mask on top --------------------------------
  const off = document.createElement('canvas');
  off.width = nx; off.height = nz;
  const octx = off.getContext('2d');
  const img = octx.createImageData(nx, nz);
  for (let i = 0; i < nx; i++) {
    let lastWet = -1;
    for (let k = 0; k < nz; k++) {
      const gi = k * nx + i, o = gi * 4;
      const useGi = wet[gi] ? gi : (lastWet >= 0 ? lastWet : -1);
      if (wet[gi]) lastWet = gi;
      if (useGi < 0) { img.data[o] = 15; img.data[o + 1] = 18; img.data[o + 2] = 25; img.data[o + 3] = 255; continue; }
      const t = (grid[useGi] - vmin) / (vmax - vmin || 1e-9);
      const [r, g, b] = cmap(Math.min(1, Math.max(0, t)));
      img.data[o] = r; img.data[o + 1] = g; img.data[o + 2] = b; img.data[o + 3] = 255;
    }
  }
  octx.putImageData(img, 0, 0);

  const mask = document.createElement('canvas');
  mask.width = nx; mask.height = nz;
  const mctx = mask.getContext('2d');
  const mimg = mctx.createImageData(nx, nz);
  for (let gi = 0; gi < nx * nz; gi++) {
    const o = gi * 4;
    if (!wet[gi]) { mimg.data[o] = 13; mimg.data[o + 1] = 16; mimg.data[o + 2] = 22; mimg.data[o + 3] = 255; }
  }
  mctx.putImageData(mimg, 0, 0);

  ctx.save();
  ctx.beginPath(); ctx.rect(padL, padT, pw, ph); ctx.clip();
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(off, padL, padT, pw, ph);
  ctx.drawImage(mask, padL, padT, pw, ph);
  // faint depth gridlines over the curtain
  ctx.strokeStyle = 'rgba(255,255,255,0.07)'; ctx.lineWidth = 1;
  for (const td of niceTicks(0, dmax, 4)) {
    if (td <= 0 || td >= dmax) continue;
    const y = padT + (td / dmax) * ph;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + pw, y); ctx.stroke();
  }
  ctx.restore();

  // ---- axes ----------------------------------------------------------------
  ctx.font = FONT; ctx.strokeStyle = AXIS; ctx.strokeRect(padL, padT, pw, ph);
  ctx.fillStyle = TXT;
  for (const td of niceTicks(0, dmax, 4)) {
    const y = padT + (td / dmax) * ph;
    ctx.textAlign = 'right'; ctx.fillText(td >= 1000 ? (td / 1000) + 'k' : String(Math.round(td)), padL - 4, y + 3);
  }
  // distance ticks in km along the bottom
  ctx.textAlign = 'center';
  for (const tk of niceTicks(0, lengthKm, 4)) {
    if (tk < 0 || tk > lengthKm) continue;
    const x = padL + (tk / (lengthKm || 1)) * pw;
    if (x < padL + 16 || x > padL + pw - 16) continue;   // keep clear of A/B labels
    ctx.strokeStyle = AXIS;
    ctx.beginPath(); ctx.moveTo(x, padT + ph); ctx.lineTo(x, padT + ph + 3); ctx.stroke();
    ctx.fillText(String(Math.round(tk)), x, h - 6);
  }
  ctx.fillStyle = '#9aa6b6';
  ctx.textAlign = 'left'; ctx.fillText('A', padL + 3, h - 6);
  ctx.textAlign = 'right'; ctx.fillText('B', padL + pw - 3, h - 6);
  ctx.fillStyle = TXT;
  ctx.save(); ctx.translate(9, padT + ph / 2); ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center'; ctx.fillText('Depth (m)', 0, 0); ctx.restore();

  return {
    vmin, vmax,
    geom: { padL, padT, pw, ph, dmax, km: lengthKm, grid, wet, nx, nz, A, B }
  };
}

/** Shared floating tooltip element for chart hover readouts */
let _tipEl = null;
function chartTip() {
  if (!_tipEl) {
    _tipEl = document.createElement('div');
    _tipEl.className = 'chart-tip';
    document.body.appendChild(_tipEl);
  }
  return _tipEl;
}

/**
 * Live hover readout for a section chart: distance · depth · value (+lat/lon).
 * Re-bindable: assigning to on* handlers replaces any previous binding.
 */
export function bindSectionHover(canvas, geom, { fmt = fmtNum, unit = '' } = {}) {
  const tip = chartTip();
  canvas.onpointermove = e => {
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const { padL, padT, pw, ph, dmax, km, grid, wet, nx, nz, A, B } = geom;
    if (x < padL || x > padL + pw || y < padT || y > padT + ph) { tip.style.display = 'none'; return; }
    const s = (x - padL) / pw, dz = (y - padT) / ph;
    const i = Math.min(nx - 1, Math.round(s * (nx - 1)));
    const k = Math.min(nz - 1, Math.round(dz * (nz - 1)));
    const gi = k * nx + i;
    const lon = A[0] + (B[0] - A[0]) * s, lat = A[1] + (B[1] - A[1]) * s;
    const ll = `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon).toFixed(1)}°E`;
    tip.innerHTML = wet[gi]
      ? `<b>${fmt(grid[gi])}${unit ? ' ' + unit : ''}</b><span>${Math.round(s * km)} km · ${Math.round(dz * dmax)} m · ${ll}</span>`
      : `<b>seafloor</b><span>${Math.round(s * km)} km · ${ll}</span>`;
    tip.style.display = 'block';
    tip.style.left = Math.min(innerWidth - 190, e.clientX + 14) + 'px';
    tip.style.top = Math.max(6, e.clientY - 44) + 'px';
  };
  canvas.onpointerleave = () => { chartTip().style.display = 'none'; };
}

/**
 * Along-track surface line chart with km axis, gradient fill and NaN gaps.
 * Moved here from analysis.js so every panel shares one implementation.
 */
export function drawAlongTrack(canvas, values, { color = '#3fb8c4', fmt = fmtNum, km = 0, height = 96, unit = '' } = {}) {
  const { ctx, w, h } = setupCanvas(canvas, height);
  const padL = 42, padR = 8, padT = 7, padB = 17;
  const pw = w - padL - padR, ph = h - padT - padB;
  const valid = values.filter(v => isFinite(v));
  if (!valid.length) return;
  let mn = Math.min(...valid), mx = Math.max(...valid);
  const pad = (mx - mn) * 0.12 || 0.5; mn -= pad; mx += pad;
  const X = i => padL + (i / (values.length - 1)) * pw;
  const Y = v => padT + (1 - (v - mn) / (mx - mn)) * ph;
  ctx.font = FONT;
  // grid + y ticks
  for (const tv of niceTicks(mn, mx, 3)) {
    ctx.strokeStyle = GRID;
    ctx.beginPath(); ctx.moveTo(padL, Y(tv)); ctx.lineTo(padL + pw, Y(tv)); ctx.stroke();
    ctx.fillStyle = TXT; ctx.textAlign = 'right'; ctx.fillText(fmt(tv), padL - 4, Y(tv) + 3);
  }
  // km ticks
  ctx.textAlign = 'center';
  for (const tk of niceTicks(0, km, 4)) {
    if (tk < 0 || tk > km) continue;
    const x = padL + (tk / (km || 1)) * pw;
    if (x < padL + 14 || x > padL + pw - 14) continue;
    ctx.strokeStyle = GRID;
    ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + ph); ctx.stroke();
    ctx.fillStyle = TXT; ctx.fillText(String(Math.round(tk)), x, h - 5);
  }
  ctx.strokeStyle = AXIS; ctx.strokeRect(padL, padT, pw, ph);
  ctx.fillStyle = '#9aa6b6';
  ctx.textAlign = 'left'; ctx.fillText('A', padL + 3, h - 5);
  ctx.textAlign = 'right'; ctx.fillText('B', padL + pw - 3, h - 5);
  if (unit) { ctx.fillStyle = TXT; ctx.textAlign = 'right'; ctx.fillText(unit, padL + pw - 4, padT + 10); }
  // gradient fill under each continuous run, then the line
  const grad = ctx.createLinearGradient(0, padT, 0, padT + ph);
  grad.addColorStop(0, color + '30'); grad.addColorStop(1, color + '05');
  let run = [];
  const flush = () => {
    if (run.length < 2) { run = []; return; }
    ctx.beginPath();
    run.forEach(([x, y], j) => j === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y));
    ctx.lineTo(run[run.length - 1][0], padT + ph); ctx.lineTo(run[0][0], padT + ph);
    ctx.closePath(); ctx.fillStyle = grad; ctx.fill();
    ctx.beginPath();
    run.forEach(([x, y], j) => j === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y));
    ctx.strokeStyle = color; ctx.lineWidth = 1.8; ctx.stroke();
    run = [];
  };
  values.forEach((v, i) => { isFinite(v) ? run.push([X(i), Y(v)]) : flush(); });
  flush();
  // min / max markers
  const iMax = values.indexOf(Math.max(...valid)), iMin = values.indexOf(Math.min(...valid));
  for (const [idx, lbl] of [[iMax, 'max'], [iMin, 'min']]) {
    if (idx < 0) continue;
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(X(idx), Y(values[idx]), 2.4, 0, 7); ctx.fill();
    ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.stroke();
  }
}

/**
 * Mini geographic track map for a platform (Argo trajectory / glider path).
 * bathyAt(lon,lat) → elevation (negative = ocean) supplies the land/sea base.
 */
export function drawTrackMap(canvas, { track, lon, lat, bathyAt, color = '#e0975f', height = 150 } = {}) {
  const { ctx, w, h } = setupCanvas(canvas, height);
  const pts = (track || []).map(p => [p.lon, p.lat]);
  pts.push([lon, lat]);
  let lo0 = Math.min(...pts.map(p => p[0])), lo1 = Math.max(...pts.map(p => p[0]));
  let la0 = Math.min(...pts.map(p => p[1])), la1 = Math.max(...pts.map(p => p[1]));
  // pad + enforce aspect matching the canvas so the map is not distorted
  const padDeg = Math.max(0.6, (lo1 - lo0) * 0.25, (la1 - la0) * 0.25);
  lo0 -= padDeg; lo1 += padDeg; la0 -= padDeg; la1 += padDeg;
  const aspC = w / h, aspG = (lo1 - lo0) / (la1 - la0);
  if (aspG < aspC) { const c = (lo0 + lo1) / 2, half = (la1 - la0) * aspC / 2; lo0 = c - half; lo1 = c + half; }
  else { const c = (la0 + la1) / 2, half = (lo1 - lo0) / aspC / 2; la0 = c - half; la1 = c + half; }
  const X = q => (q - lo0) / (lo1 - lo0) * w;
  const Y = q => (1 - (q - la0) / (la1 - la0)) * h;

  // land / sea base from real bathymetry
  const cell = 3;
  for (let py = 0; py < h; py += cell) {
    for (let px = 0; px < w; px += cell) {
      const glon = lo0 + (px / w) * (lo1 - lo0);
      const glat = la1 - (py / h) * (la1 - la0);
      const b = bathyAt ? bathyAt(glon, glat) : -4000;
      if (b > -2) ctx.fillStyle = '#232920';
      else {
        const t = Math.min(1, -b / 4500);
        const r = Math.round(16 + 10 * (1 - t)), g = Math.round(26 + 16 * (1 - t)), bl = Math.round(38 + 22 * (1 - t));
        ctx.fillStyle = `rgb(${r},${g},${bl})`;
      }
      ctx.fillRect(px, py, cell, cell);
    }
  }
  // graticule
  ctx.strokeStyle = 'rgba(255,255,255,0.06)'; ctx.lineWidth = 1; ctx.font = FONT;
  for (const gl of niceTicks(lo0, lo1, 3)) {
    ctx.beginPath(); ctx.moveTo(X(gl), 0); ctx.lineTo(X(gl), h); ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.28)'; ctx.textAlign = 'left';
    ctx.fillText(`${Math.abs(gl).toFixed(0)}°E`, X(gl) + 3, h - 5);
  }
  for (const gl of niceTicks(la0, la1, 3)) {
    ctx.beginPath(); ctx.moveTo(0, Y(gl)); ctx.lineTo(w, Y(gl)); ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.28)'; ctx.textAlign = 'left';
    ctx.fillText(`${Math.abs(gl).toFixed(0)}°${gl >= 0 ? 'N' : 'S'}`, 3, Y(gl) - 3);
  }
  // trajectory with age fade
  if (track && track.length > 1) {
    for (let i = 1; i < track.length; i++) {
      const a = 0.25 + 0.7 * (i / (track.length - 1));
      ctx.strokeStyle = color + Math.round(a * 255).toString(16).padStart(2, '0');
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(X(track[i - 1].lon), Y(track[i - 1].lat));
      ctx.lineTo(X(track[i].lon), Y(track[i].lat));
      ctx.stroke();
    }
    for (let i = 0; i < track.length - 1; i++) {
      ctx.fillStyle = color + '99';
      ctx.beginPath(); ctx.arc(X(track[i].lon), Y(track[i].lat), 1.6, 0, 7); ctx.fill();
    }
  }
  // current position
  ctx.fillStyle = '#fff';
  ctx.beginPath(); ctx.arc(X(lon), Y(lat), 3.4, 0, 7); ctx.fill();
  ctx.strokeStyle = color; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.arc(X(lon), Y(lat), 5.6, 0, 7); ctx.stroke();
  // frame
  ctx.strokeStyle = AXIS; ctx.strokeRect(0.5, 0.5, w - 1, h - 1);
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

/**
 * Live forecast intensity chart: observed past (solid), model forecast
 * (dashed accent), verifying best track (thin white) — x axis = lead hours.
 * Rows: [{tau_h, wind_kt}] each.
 */
export function drawForecastIntensity(canvas, { past = [], fc = [], verify = [] } = {}, { height = 130 } = {}) {
  const { ctx, w, h } = setupCanvas(canvas, height);
  const padL = 34, padR = 10, padT = 8, padB = 18;
  const pw = w - padL - padR, ph = h - padT - padB;
  const all = [...past, ...fc, ...verify];
  if (!all.length) return;
  const t0 = Math.min(...all.map(p => p.tau_h)), t1 = Math.max(...all.map(p => p.tau_h), 12);
  const wmax = Math.max(70, Math.max(...all.map(p => p.wind_kt || 0)) * 1.12);
  const X = t => padL + ((t - t0) / Math.max(1, t1 - t0)) * pw;
  const Y = v => padT + (1 - v / wmax) * ph;
  ctx.font = FONT;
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
  // analysis-time divider
  ctx.strokeStyle = 'rgba(255,255,255,0.30)';
  ctx.setLineDash([2, 3]);
  ctx.beginPath(); ctx.moveTo(X(0), padT); ctx.lineTo(X(0), padT + ph); ctx.stroke();
  ctx.setLineDash([]);
  const line = (rows, color, width, dash) => {
    if (rows.length < 2) return;
    ctx.strokeStyle = color; ctx.lineWidth = width;
    if (dash) ctx.setLineDash(dash);
    ctx.beginPath();
    rows.forEach((p, i) => { const x = X(p.tau_h), y = Y(p.wind_kt || 0); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.stroke(); ctx.setLineDash([]);
  };
  line(past, '#e0975f', 2);
  line(verify.length ? [past[past.length - 1], ...verify] : [], 'rgba(255,255,255,0.55)', 1.2);
  line(fc, '#d98a6a', 2, [5, 3]);
  ctx.strokeStyle = AXIS; ctx.strokeRect(padL, padT, pw, ph);
  ctx.fillStyle = TXT;
  if (t0 < 0) { ctx.textAlign = 'left'; ctx.fillText(`${t0} h`, padL, h - 5); }
  ctx.textAlign = t0 < 0 ? 'center' : 'left';
  ctx.fillText('analysis', t0 < 0 ? X(0) : padL, h - 5);
  ctx.textAlign = 'right'; ctx.fillText(`+${t1} h`, padL + pw, h - 5);
  ctx.fillText('kt', padL + pw - 4, padT + 11);
}

/**
 * Annual cyclone-risk strip: 73-pentad OGP curve on a month axis, real
 * genesis dates as ticks with collision-decluttered, row-staggered labels,
 * and a marker at the current pentad.
 * risk: Float32Array(73) 0..1; ticks: [{pentad, name}].
 */
export function drawRiskStrip(canvas, risk, ticks, current, { height = 92 } = {}) {
  const { ctx, w, h } = setupCanvas(canvas, height);
  const padL = 4, padR = 4;
  const plotY = 5, plotH = 42;                 // risk curve area
  const rowY = [plotY + plotH + 15, plotY + plotH + 26];  // two staggered label rows
  const monY = h - 4;                          // month letters baseline
  const X = p => padL + (p / 72) * (w - padL - padR);
  ctx.font = FONT;

  // month axis: alternating bands + boundary gridlines + centred letters
  const MD = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365];
  const ML = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
  for (let m = 0; m < 12; m++) {
    const x0 = X(MD[m] / 5), x1 = X(MD[m + 1] / 5);
    if (m % 2) { ctx.fillStyle = 'rgba(255,255,255,0.022)'; ctx.fillRect(x0, plotY, x1 - x0, plotH); }
    ctx.strokeStyle = GRID;
    ctx.beginPath(); ctx.moveTo(x0, plotY); ctx.lineTo(x0, plotY + plotH); ctx.stroke();
    ctx.fillStyle = TXT; ctx.textAlign = 'center';
    ctx.fillText(ML[m], (x0 + x1) / 2, monY);
  }

  // filled risk curve
  const Yr = v => plotY + plotH * (1 - Math.min(1, v));
  ctx.beginPath();
  ctx.moveTo(X(0), plotY + plotH);
  for (let p = 0; p < 73; p++) ctx.lineTo(X(p), Yr(risk[p]));
  ctx.lineTo(X(72), plotY + plotH);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, plotY, 0, plotY + plotH);
  grad.addColorStop(0, 'rgba(192,81,56,0.50)');
  grad.addColorStop(0.55, 'rgba(212,188,92,0.24)');
  grad.addColorStop(1, 'rgba(127,168,204,0.06)');
  ctx.fillStyle = grad; ctx.fill();
  ctx.strokeStyle = 'rgba(217,138,106,0.85)'; ctx.lineWidth = 1.4;
  ctx.beginPath();
  for (let p = 0; p < 73; p++) {
    const x = X(p), y = Yr(risk[p]);
    p ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
  }
  ctx.stroke();
  ctx.strokeStyle = AXIS;
  ctx.strokeRect(padL + 0.5, plotY + 0.5, w - padL - padR - 1, plotH - 1);

  // genesis ticks + decluttered labels.
  // Labels are laid out left→right on two rows: a label goes on row 0 unless
  // it would overlap the previous row-0 label, then row 1, else the tick is
  // kept but the label dropped — no more MOC/REM/BIP overprinting into a pile.
  const sorted = [...ticks].sort((a, b) => a.pentad - b.pentad);
  const rowEnd = [-1e9, -1e9];
  ctx.textAlign = 'center';
  for (const t of sorted) {
    const x = X(t.pentad);
    // tick: triangle cap + hairline through the plot
    ctx.fillStyle = 'rgba(253,238,221,0.85)';
    ctx.beginPath();
    ctx.moveTo(x, plotY + 1); ctx.lineTo(x - 3, plotY - 4); ctx.lineTo(x + 3, plotY - 4);
    ctx.closePath(); ctx.fill();
    ctx.strokeStyle = 'rgba(253,238,221,0.35)';
    ctx.beginPath(); ctx.moveTo(x, plotY); ctx.lineTo(x, plotY + plotH); ctx.stroke();
    // label with collision staggering
    const name = t.name;
    const tw = ctx.measureText(name).width;
    let lx = Math.min(w - padR - tw / 2, Math.max(padL + tw / 2, x));
    let row = -1;
    if (lx - tw / 2 >= rowEnd[0] + 8) row = 0;
    else if (lx - tw / 2 >= rowEnd[1] + 8) row = 1;
    if (row >= 0) {
      rowEnd[row] = lx + tw / 2;
      ctx.strokeStyle = 'rgba(200,179,155,0.35)';
      ctx.beginPath();
      ctx.moveTo(x, plotY + plotH);
      ctx.lineTo(x, rowY[row] - 8); ctx.lineTo(lx, rowY[row] - 8);
      ctx.stroke();
      ctx.fillStyle = '#c8b39b';
      ctx.fillText(name, lx, rowY[row]);
    }
  }

  // current pentad marker
  const cx = X(current);
  ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 1.4;
  ctx.beginPath(); ctx.moveTo(cx, plotY - 2); ctx.lineTo(cx, plotY + plotH + 2); ctx.stroke();
  ctx.fillStyle = '#fff';
  ctx.beginPath(); ctx.arc(cx, Yr(risk[Math.round(current)] || 0), 2.8, 0, 7); ctx.fill();
}

/**
 * Annual formation-probability strip: 73-pentad calibrated P(formation)
 * curve (solid, filled) with the observed multi-year formation rate as dots
 * for honesty, a month axis, and a marker at the current pentad.
 * prob: Float32Array(73) 0..1; obs: Float32Array(73) 0..1 (per-pentad rate).
 * yearEvents: [{pentad, basin}] — the VIEWED season's actual genesis events,
 * drawn as basin-coloured markers along the top so the year-conditioned
 * curve can be judged against what really formed that year.
 */
export function drawProbStrip(canvas, prob, obs, current, { height = 78, yearEvents = null, climo = null } = {}) {
  const { ctx, w, h } = setupCanvas(canvas, height);
  const padL = 26, padR = 4;
  const plotY = 5, plotH = h - 24;
  const monY = h - 4;
  const X = p => padL + (p / 72) * (w - padL - padR);
  ctx.font = FONT;

  const vmax = Math.max(0.25, ...prob, ...(obs || []), ...(climo || []));
  const Yr = v => plotY + plotH * (1 - Math.min(1, v / vmax));

  // month axis
  const MD = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365];
  const ML = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
  for (let m = 0; m < 12; m++) {
    const x0 = X(MD[m] / 5), x1 = X(MD[m + 1] / 5);
    if (m % 2) { ctx.fillStyle = 'rgba(255,255,255,0.022)'; ctx.fillRect(x0, plotY, x1 - x0, plotH); }
    ctx.strokeStyle = GRID;
    ctx.beginPath(); ctx.moveTo(x0, plotY); ctx.lineTo(x0, plotY + plotH); ctx.stroke();
    ctx.fillStyle = TXT; ctx.textAlign = 'center';
    ctx.fillText(ML[m], (x0 + x1) / 2, monY);
  }
  // probability gridlines + % labels
  for (const gv of [0.1, 0.2]) {
    if (gv > vmax) break;
    ctx.strokeStyle = GRID;
    ctx.beginPath(); ctx.moveTo(padL, Yr(gv)); ctx.lineTo(w - padR, Yr(gv)); ctx.stroke();
    ctx.fillStyle = TXT; ctx.textAlign = 'right';
    ctx.fillText(`${Math.round(gv * 100)}%`, padL - 3, Yr(gv) + 3);
  }

  // observed 30-yr rate — small dots (ground truth context)
  if (obs) {
    ctx.fillStyle = 'rgba(255,255,255,0.42)';
    for (let p = 0; p < 73; p++) {
      if (obs[p] <= 0) continue;
      ctx.beginPath(); ctx.arc(X(p), Yr(obs[p]), 1.6, 0, 7); ctx.fill();
    }
  }

  // multi-year climatology reference — dashed line (the year-conditioned
  // curve's departure from it IS the year signal)
  if (climo) {
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = 'rgba(255,255,255,0.30)'; ctx.lineWidth = 1;
    ctx.beginPath();
    for (let p = 0; p < 73; p++) {
      const x = X(p), y = Yr(climo[p]);
      p ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  // calibrated probability — filled curve
  ctx.beginPath();
  ctx.moveTo(X(0), plotY + plotH);
  for (let p = 0; p < 73; p++) ctx.lineTo(X(p), Yr(prob[p]));
  ctx.lineTo(X(72), plotY + plotH);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, plotY, 0, plotY + plotH);
  grad.addColorStop(0, 'rgba(192,81,56,0.50)');
  grad.addColorStop(0.55, 'rgba(212,188,92,0.24)');
  grad.addColorStop(1, 'rgba(127,168,204,0.06)');
  ctx.fillStyle = grad; ctx.fill();
  ctx.strokeStyle = 'rgba(217,138,106,0.9)'; ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (let p = 0; p < 73; p++) {
    const x = X(p), y = Yr(prob[p]);
    p ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
  }
  ctx.stroke();
  ctx.strokeStyle = AXIS;
  ctx.strokeRect(padL + 0.5, plotY + 0.5, w - padL - padR - 1, plotH - 1);

  // viewed season's ACTUAL genesis events — basin-coloured ticks at the top
  if (yearEvents && yearEvents.length) {
    for (const e of yearEvents) {
      const x = X(e.pentad);
      ctx.fillStyle = e.basin === 'bob' ? 'rgba(212,188,92,0.95)' : 'rgba(127,168,204,0.95)';
      ctx.beginPath();
      ctx.moveTo(x, plotY + 1);
      ctx.lineTo(x - 3, plotY + 7);
      ctx.lineTo(x + 3, plotY + 7);
      ctx.closePath(); ctx.fill();
    }
  }

  // current pentad marker
  const cx = X(current);
  ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 1.4;
  ctx.beginPath(); ctx.moveTo(cx, plotY - 2); ctx.lineTo(cx, plotY + plotH + 2); ctx.stroke();
  ctx.fillStyle = '#fff';
  ctx.beginPath(); ctx.arc(cx, Yr(prob[Math.round(current)] || 0), 2.8, 0, 7); ctx.fill();
  ctx.textAlign = 'left'; ctx.fillStyle = TXT;
}
