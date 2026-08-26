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
