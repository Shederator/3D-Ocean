// ============================================================================
// VARUNA — Hazard & Prediction console (time-synced, real-data, backtested)
//
// Everything in this module is generated AT the playback timestamp:
//
//   · Live cyclone forecast — when the timeline sits inside the real lifetime
//     (by calendar date) of a real IBTrACS storm, the analysis point is the
//     real best-track fix at that timestamp and VARUNA's own prediction engine
//     (predict.js) issues a genuine +72 h track & intensity forecast using
//     ONLY the past fixes and the real ocean state (TCHP/SST/D26 sampled from
//     the WOA23/GODAS atlases along the predicted path). The cone of
//     uncertainty is sized from the model's own BACKTESTED mean track errors.
//     The verifying real best track is drawn beside it — every forecast on
//     screen can be checked against what actually happened.
//   · Genesis outlook — OGP (ocean genesis potential) evaluated per basin on
//     the real fields at the selected pentad, plus a 73-pentad annual risk
//     strip with the real 2023–24 genesis dates ticked on it.
//   · Risk dashboard — marine heatwave, coral bleaching (NOAA HotSpot vs MMM),
//     HAB/upwelling, OMZ shoaling, monsoon seas — all indices recomputed from
//     the real atlases every time the playback time changes.
//   · Backtest — the same forecast engine replayed from every 6-hourly
//     analysis point of every real storm and scored against the verified best
//     tracks: mean track error and intensity MAE vs a persistence baseline
//     and the official IMD/RSMC New Delhi 2023 MME errors.
//
// Data: IBTrACS v04r01 (NOAA NCEI), WOA23, NCEP GODAS, MODIS-Aqua — all real.
// ============================================================================
import * as THREE from 'three';
import { TIME, tNorm, timeOfStep, stepPhase, toWorld } from './ocean-model.js';
import { Bathy } from './bathy.js';
import { Scene } from './scene.js';
import { tchpAt, haversineKm } from './analysis.js';
import { drawForecastIntensity, drawRiskStrip } from './charts.js';
import { downloadJSON } from './export.js';
import { toast } from './ui.js';
import { makeCyclone } from './cyclone.js';
import {
  initPredict, activeStormsAt, forecastFrom, runBacktest, backtestConeRadii,
  ogpAt, basinOutlook, annualRiskStrip, surgeEstimate, envIndices, mpiKt
} from './predict.js';

const fmtLL = (lon, lat) => `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon).toFixed(1)}°E`;
const pad2 = n => String(n).padStart(2, '0');
const fmtPentad = i => {
  const d = timeOfStep(i);
  return `${pad2(d.getUTCDate())} ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getUTCMonth()]}`;
};

// IMD tropical-cyclone classification by max sustained wind (kt)
export const IMD_CATS = [
  { min: 0,   name: 'Depression',                    abbr: 'D',    color: 0x7fa8cc, css: '#7fa8cc' },
  { min: 28,  name: 'Deep Depression',               abbr: 'DD',   color: 0x8fb4d0, css: '#8fb4d0' },
  { min: 34,  name: 'Cyclonic Storm',                abbr: 'CS',   color: 0xd4bc5c, css: '#d4bc5c' },
  { min: 48,  name: 'Severe Cyclonic Storm',         abbr: 'SCS',  color: 0xe0975f, css: '#e0975f' },
  { min: 64,  name: 'Very Severe Cyclonic Storm',    abbr: 'VSCS', color: 0xd98a6a, css: '#d98a6a' },
  { min: 90,  name: 'Extremely Severe Cyclonic St.', abbr: 'ESCS', color: 0xc05138, css: '#c05138' },
  { min: 120, name: 'Super Cyclonic Storm',          abbr: 'SuCS', color: 0x8f1d1a, css: '#b3362f' }
];
export function imdCat(windKt) {
  let c = IMD_CATS[0];
  for (const k of IMD_CATS) if ((windKt || 0) >= k.min) c = k;
  return c;
}

/** Remove a THREE group AND unregister any sprites it holds from the scene's
 *  adaptive-label pass (otherwise disposed labels keep claiming collision
 *  boxes and leak into _adaptive forever as the timeline scrubs). */
function disposeGroup(g) {
  if (!g) return;
  const sprites = new Set();
  g.traverse(o => { if (o.isSprite) sprites.add(o); });
  if (Scene._adaptive && sprites.size)
    Scene._adaptive = Scene._adaptive.filter(s => !sprites.has(s));
  g.traverse(o => {
    if (o.geometry) o.geometry.dispose();
    if (o.material) {
      if (o.material.map) o.material.map.dispose();
      o.material.dispose();
    }
  });
  g.parent?.remove(g);
}

export const Hazard = {
  state: null, actions: null,
  group: null, liveGroup: null, coneGroup: null,
  tchpMesh: null, ogpMesh: null,
  storms: [], live: [],           // live = [{storm, aIdx, fc, surge}] at current pentad
  visible: { tracks: false, cone: true, tchp: false, ogp: false },
  _spinStatic: [], _spinLive: [],
  _livePentad: -1, _panelAt: 0,

  async init(state, actions) {
    this.state = state;
    this.actions = actions;
    this.group = new THREE.Group();
    this.group.visible = false;
    Scene.scene.add(this.group);
    try {
      const res = await fetch('/static/data/samples/ibtracs_ni_real_tracks.json');
      const j = await res.json();
      this.storms = initPredict(j.storms.filter(s => s.track.length > 6));
    } catch { this.storms = initPredict([]); }
    this.buildTracks();
    this.buildTCHP();
    this.buildOGP();
    this.rebuildLive();
    this.updateBadge();
  },

  // ------------------------------------------------------- historical tracks
  buildTracks() {
    for (const s of this.storms) {
      const g = new THREE.Group();
      const pts = [], cols = [];
      for (const p of s.track) {
        if (p.lon < 40 || p.lon > 110 || p.lat < -26 || p.lat > 29) continue;
        const [x, z] = toWorld(p.lon, p.lat);
        pts.push(new THREE.Vector3(x, 0.5, z));
        const c = new THREE.Color(imdCat(p.wind_kt).color);
        cols.push(c.r, c.g, c.b);
      }
      if (pts.length < 3) continue;
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      geo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
      const line = new THREE.Line(geo, new THREE.LineBasicMaterial({
        vertexColors: true, transparent: true, opacity: 0.85 }));
      const dots = new THREE.Points(geo, new THREE.PointsMaterial({
        vertexColors: true, size: 0.30, transparent: true, opacity: 0.9 }));
      g.add(line, dots);
      // name label + compact 3D storm at the lifetime-peak position
      let peak = s.track[0], best = 0;
      for (const p of s.track) if ((p.wind_kt || 0) > best) { best = p.wind_kt || 0; peak = p; }
      if (peak.lon > 40 && peak.lon < 110) {
        const c = imdCat(best);
        const [px, pz] = toWorld(peak.lon, peak.lat);
        const cyc = makeCyclone({
          windKt: best, lat: peak.lat, color: c.color, detail: 'compact', scale: 0.5 });
        cyc.position.set(px, 0.5, pz);
        g.add(cyc);
        this._spinStatic.push(cyc);
        // Two-line callout sharing ONE world anchor, separated in SCREEN space
        // by Scene.stackLabels (see the note there). Priority scales with peak
        // intensity so a crowded Bay of Bengal keeps the majors.
        const prio = 40 + Math.round(best);
        const nm = Scene.makeTextSprite(`${s.name.toUpperCase()} ${s.season}`, {
          size: 30, color: '#fdeedd', weight: 800, track: 2 });
        Scene.registerLabel(nm, 10, 220, 1, 46, prio, `h-${s.sid}`);
        const sub = Scene.makeTextSprite(`${c.abbr} · peak ${Math.round(best)} kt`, {
          size: 23, color: c.css, weight: 700 });
        Scene.registerLabel(sub, 10, 95, 1, 32, prio - 1, `h-${s.sid}`);
        for (const l of [nm, sub]) l.position.set(px, 2.1, pz);
        Scene.stackLabels([nm, sub]);
        g.add(nm, sub);
      }
      g.userData.sid = s.sid;
      this.group.add(g);
      s._group = g;
    }
  },

  // ------------------------------------------------- LIVE forecast (per pentad)
  // The heart of the console: at every playback timestamp, find the real
  // storms alive at that calendar date, place the analysis at their real fix,
  // and issue VARUNA's own +72 h forecast with a backtest-sized cone.
  rebuildLive() {
    const idx = this.state ? this.state.timeIdx : 0;
    if (idx === this._livePentad && this.liveGroup) return;
    this._livePentad = idx;
    this._advPentad = idx;

    // tear down the previous timestamp's objects (labels unregistered too)
    this._spinLive = [];
    disposeGroup(this.liveGroup);
    this.liveGroup = null;
    this.coneGroup = null;

    const cone = backtestConeRadii();
    this.live = activeStormsAt(idx).map(({ storm, aIdx }) => {
      const fc = forecastFrom(storm, aIdx, cone);
      return { storm, aIdx, fc, surge: surgeEstimate(fc) };
    }).sort((a, b) => (b.fc.analysis.wind_kt || 0) - (a.fc.analysis.wind_kt || 0));

    const g = new THREE.Group();
    this.liveGroup = g;
    this.group.add(g);
    this.coneGroup = new THREE.Group();
    g.add(this.coneGroup);
    for (let k = 0; k < this.live.length; k++) this.buildStormVis(this.live[k], k === 0);
    this.applyLayerVisibility();
  },

  buildStormVis({ storm, fc, surge }, primary) {
    const g = this.liveGroup;
    const A = fc.analysis;
    const toV = (p, y = 0.6) => { const [x, z] = toWorld(p.lon, p.lat); return new THREE.Vector3(x, y, z); };

    // past observed fixes — solid line in category colour
    if (fc.past.length > 1) {
      const pastLine = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(fc.past.map(p => toV(p))),
        new THREE.LineBasicMaterial({ color: 0xe0975f, transparent: true, opacity: 0.95 }));
      g.add(pastLine);
    }
    // model forecast — dashed accent
    const futLine = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(fc.track.map(p => toV(p))),
      new THREE.LineDashedMaterial({ color: 0xd98a6a, dashSize: 0.5, gapSize: 0.3, transparent: true, opacity: 0.95 }));
    futLine.computeLineDistances();
    g.add(futLine);
    // verifying real best track — thin white (the backtest, drawn in the scene)
    if (fc.verify.length > 1) {
      const vLine = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(
          [{ lon: A.lon, lat: A.lat }, ...fc.verify].map(p => toV(p, 0.55))),
        new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.40 }));
      g.add(vLine);
    }

    // cone of uncertainty from the model's OWN backtested mean errors
    const radii = fc.coneRadiiKm || { 0: 0, 24: 59, 48: 101, 72: 168 };
    const rAt = tau => {
      const ks = Object.keys(radii).map(Number).sort((a, b) => a - b);
      let lo = ks[0], hi = ks[ks.length - 1];
      for (const k of ks) { if (k <= tau) lo = k; if (k >= tau) { hi = k; break; } }
      if (hi === lo) return radii[lo];
      return radii[lo] + (radii[hi] - radii[lo]) * (tau - lo) / (hi - lo);
    };
    const fut = fc.track;
    const left = [], right = [];
    for (const p of fut) {
      const rDeg = rAt(p.tau_h) / 111;
      const i = fut.indexOf(p);
      const nx = fut[Math.min(fut.length - 1, i + 1)], pv = fut[Math.max(0, i - 1)];
      let dx = nx.lon - pv.lon, dy = nx.lat - pv.lat;
      const L = Math.hypot(dx, dy) || 1; dx /= L; dy /= L;
      left.push([p.lon - dy * rDeg, p.lat + dx * rDeg]);
      right.push([p.lon + dy * rDeg, p.lat - dx * rDeg]);
    }
    const poly = [...left, ...right.reverse()];
    if (poly.length > 4) {
      const shape = new THREE.Shape(poly.map(([lo, la]) => {
        const [x, z] = toWorld(lo, la); return new THREE.Vector2(x, -z);
      }));
      const coneGeo = new THREE.ShapeGeometry(shape);
      coneGeo.rotateX(Math.PI / 2);
      const cone = new THREE.Mesh(coneGeo, new THREE.MeshBasicMaterial({
        color: 0xd98a6a, transparent: true, opacity: 0.14, side: THREE.DoubleSide, depthWrite: false }));
      cone.position.y = 0.45;
      cone.renderOrder = 30;
      const edgePts = poly.map(([lo, la]) => { const [x, z] = toWorld(lo, la); return new THREE.Vector3(x, 0.5, z); });
      edgePts.push(edgePts[0]);
      const edge = new THREE.Line(new THREE.BufferGeometry().setFromPoints(edgePts),
        new THREE.LineBasicMaterial({ color: 0xd98a6a, transparent: true, opacity: 0.5 }));
      this.coneGroup.add(cone, edge);
    }

    // ---- storm centre at the ANALYSIS fix: full 3D animated cyclone --------
    const [cx, cz] = toWorld(A.lon, A.lat);
    const cat = imdCat(A.wind_kt);
    const cyc = makeCyclone({
      windKt: A.wind_kt, lat: A.lat, color: cat.color,
      detail: primary ? 'full' : 'compact', scale: primary ? 1.15 : 0.7 });
    cyc.position.set(cx, 0.55, cz);
    g.add(cyc);
    this._spinLive.push(cyc);

    // RSMC-style stacked callout — one world anchor, screen-space leading
    const m = cyc.userData.metrics;
    const top = 0.55 + m.H * 1.25;
    const stk = `live-${storm.sid}`;
    const basePrio = primary ? 400 : 360;
    // the storm is a real 2023/24 system mapped onto the playback year by
    // calendar date — the label carries its real season so the scene never
    // reads as if a 2023 storm were being passed off as the playback year
    const nameLbl = Scene.makeTextSprite(`${storm.name.toUpperCase()} ${storm.season}`, {
      size: primary ? 40 : 32, color: '#fff1e2', weight: 800, track: 4 });
    Scene.registerLabel(nameLbl, 8, 260, 1, 40, basePrio, stk);
    const catLbl = Scene.makeTextSprite(`${cat.abbr} · ${cat.name} · season analog`, {
      size: primary ? 30 : 24, color: cat.css, weight: 700 });
    Scene.registerLabel(catLbl, 8, 150, 1, 34, basePrio - 1, stk);
    const wLbl = Scene.makeTextSprite(
      `${Math.round(A.wind_kt)} kt${A.pres_mb ? ` · ${A.pres_mb} hPa` : ''} · ${fmtLL(A.lon, A.lat)}`, {
      size: primary ? 26 : 21, color: '#e6d3c2', weight: 600 });
    Scene.registerLabel(wLbl, 8, 90, 1, 26, basePrio - 2, stk);
    for (const l of [nameLbl, catLbl, wLbl]) l.position.set(cx, top + 0.05, cz);
    Scene.stackLabels([nameLbl, catLbl, wLbl]);
    const leader = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(cx, 0.6, cz), new THREE.Vector3(cx, top - 0.15, cz)]),
      new THREE.LineBasicMaterial({ color: cat.color, transparent: true, opacity: 0.35 }));
    g.add(nameLbl, catLbl, wLbl, leader);

    // wind-radii rings text (only for the primary storm to limit clutter)
    if (primary) {
      const radiiTxt = [
        ['R34 gale 34 kt', m.R34, '#d9b48f'],
        ...(A.wind_kt >= 50 ? [['R50 storm 50 kt', m.R50, '#e0975f']] : []),
        ...(A.wind_kt >= 64 ? [['R64 hurricane 64 kt', m.R64, '#ffd9c0']] : [])
      ];
      for (const [txt, r, col] of radiiTxt) {
        const s = Scene.makeTextSprite(`${txt} · ${Math.round(r * 111)} km`, {
          size: 22, color: col, weight: 600 });
        s.position.set(cx + r * 0.71, 0.75, cz + r * 0.71);
        Scene.registerLabel(s, 10, 48, 1, 24, 30);
        g.add(s);
      }
    }

    // forecast positions every 12 h: mini cyclones + lead labels
    for (const p of fc.track) {
      if (p.tau_h === 0 || p.tau_h % 12 !== 0) continue;
      const [x, z] = toWorld(p.lon, p.lat);
      const pc = imdCat(p.wind_kt);
      const mini = makeCyclone({
        windKt: p.wind_kt, lat: p.lat, color: pc.color, detail: 'compact', scale: 0.34 });
      mini.position.set(x, 0.5, z);
      mini.userData.phase = p.tau_h * 0.07;
      g.add(mini);
      this._spinLive.push(mini);
      const d = new THREE.Mesh(new THREE.SphereGeometry(0.16, 10, 8),
        new THREE.MeshBasicMaterial({ color: pc.color }));
      d.position.set(x, 0.62, z);
      g.add(d);
      const tl = Scene.makeTextSprite(`+${p.tau_h}h · ${pc.abbr} ${Math.round(p.wind_kt)}kt`, {
        size: 24, color: '#e2c6ac', weight: 600 });
      tl.position.set(x, 1.85, z);
      Scene.registerLabel(tl, 9, 85, 1, 30, 200 - p.tau_h);
      g.add(tl);
    }

    // predicted landfall marker + surge label
    if (surge) {
      const [lx, lz] = toWorld(surge.landfall.lon, surge.landfall.lat);
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.35, 0.55, 24),
        new THREE.MeshBasicMaterial({ color: 0xc05138, transparent: true, opacity: 0.85, side: THREE.DoubleSide }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(lx, 0.6, lz);
      g.add(ring);
      const sl = Scene.makeTextSprite(
        `LANDFALL +${surge.landfall.tau_h}h · surge ~${surge.surgeM} m`, {
        size: 24, color: '#f4b9a2', weight: 700 });
      sl.position.set(lx, 2.3, lz);
      Scene.registerLabel(sl, 9, 130, 1, 30, 380);
      g.add(sl);
    }
  },

  // ------------------------------------------------------- TCHP overlay
  buildTCHP() {
    const geo = new THREE.PlaneGeometry(74, 58, 1, 1);
    geo.rotateX(-Math.PI / 2);
    this.tchpCanvas = document.createElement('canvas');
    this.tchpCanvas.width = 120; this.tchpCanvas.height = 94;
    this.tchpTex = new THREE.CanvasTexture(this.tchpCanvas);
    this.tchpTex.magFilter = THREE.LinearFilter;
    const mat = new THREE.MeshBasicMaterial({
      map: this.tchpTex, transparent: true, opacity: 0.82, depthWrite: false, side: THREE.DoubleSide });
    this.tchpMesh = new THREE.Mesh(geo, mat);
    this.tchpMesh.position.y = 0.35;
    this.tchpMesh.renderOrder = 26;
    this.tchpMesh.visible = false;
    this.group.add(this.tchpMesh);
  },

  paintTCHP() {
    const NX = this.tchpCanvas.width, NY = this.tchpCanvas.height;
    const ctx = this.tchpCanvas.getContext('2d');
    const img = ctx.createImageData(NX, NY);
    const tn = tNorm(this.state.timeIdx);
    for (let j = 0; j < NY; j++) {
      const lat = 30 - (j / (NY - 1)) * 58;
      for (let i = 0; i < NX; i++) {
        const lon = 38 + (i / (NX - 1)) * 74;
        const o = (j * NX + i) * 4;
        const bd = Bathy.at(lon, lat);
        if (bd > -8) { img.data[o + 3] = 0; continue; }
        const tchp = tchpAt(lon, lat, tn, -bd);
        const t = Math.min(1, tchp / 150);
        if (tchp < 16) { img.data[o + 3] = 0; continue; }
        const r = 120 + 135 * t, g = 150 - 90 * t, b = 90 - 60 * t;
        img.data[o] = r; img.data[o + 1] = Math.max(30, g); img.data[o + 2] = Math.max(20, b);
        img.data[o + 3] = 60 + 150 * t;
      }
    }
    ctx.putImageData(img, 0, 0);
    this.tchpTex.needsUpdate = true;
  },

  // ------------------------------------------------------- OGP overlay
  // Where CAN a cyclone form right now? The genesis-potential field itself,
  // painted straight from the prediction engine at the playback timestamp.
  buildOGP() {
    const geo = new THREE.PlaneGeometry(74, 58, 1, 1);
    geo.rotateX(-Math.PI / 2);
    this.ogpCanvas = document.createElement('canvas');
    this.ogpCanvas.width = 110; this.ogpCanvas.height = 86;
    this.ogpTex = new THREE.CanvasTexture(this.ogpCanvas);
    this.ogpTex.magFilter = THREE.LinearFilter;
    const mat = new THREE.MeshBasicMaterial({
      map: this.ogpTex, transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide });
    this.ogpMesh = new THREE.Mesh(geo, mat);
    this.ogpMesh.position.y = 0.38;
    this.ogpMesh.renderOrder = 27;
    this.ogpMesh.visible = false;
    this.group.add(this.ogpMesh);
  },

  paintOGP() {
    const NX = this.ogpCanvas.width, NY = this.ogpCanvas.height;
    const ctx = this.ogpCanvas.getContext('2d');
    const img = ctx.createImageData(NX, NY);
    const doy = this.state.timeIdx * 5 + 2.5;
    for (let j = 0; j < NY; j++) {
      const lat = 30 - (j / (NY - 1)) * 58;
      for (let i = 0; i < NX; i++) {
        const lon = 38 + (i / (NX - 1)) * 74;
        const o = (j * NX + i) * 4;
        const v = ogpAt(lon, lat, doy);
        if (v < 0.06) { img.data[o + 3] = 0; continue; }
        const t = Math.min(1, v / 0.75);
        // cool violet → hot magenta ramp (distinct from the TCHP ambers)
        img.data[o] = 120 + 135 * t;
        img.data[o + 1] = 60 + 30 * (1 - t);
        img.data[o + 2] = 180 - 60 * t;
        img.data[o + 3] = 50 + 170 * t;
      }
    }
    ctx.putImageData(img, 0, 0);
    this.ogpTex.needsUpdate = true;
  },

  // ------------------------------------------------------- toggles
  setEnabled(on) {
    this.group.visible = on;
    if (on) {
      this.rebuildLive();
      if (this.visible.tchp) this.paintTCHP();
      if (this.visible.ogp) this.paintOGP();
      this.applyLayerVisibility();
    }
  },
  setLayer(layer, on) {
    this.visible[layer] = on;
    this.applyLayerVisibility();
    if (layer === 'tchp' && on) this.paintTCHP();
    if (layer === 'ogp' && on) this.paintOGP();
  },
  applyLayerVisibility() {
    for (const s of this.storms) if (s._group) s._group.visible = this.visible.tracks;
    if (this.coneGroup) this.coneGroup.visible = this.visible.cone;
    if (this.tchpMesh) this.tchpMesh.visible = this.visible.tchp;
    if (this.ogpMesh) this.ogpMesh.visible = this.visible.ogp;
  },

  /** Called on every timeline change: regenerate every prediction for the new
   *  timestamp. 3D rebuild only happens when the pentad actually changed;
   *  panel re-render is throttled during playback. */
  onTimeChange() {
    this.updateBadge();
    if (!this.group.visible) return;
    this.rebuildLive();
    if (this.visible.tchp) this.paintTCHP();
    if (this.visible.ogp) this.paintOGP();
    const panel = document.getElementById('hazard-panel');
    if (panel && panel.classList.contains('open')) {
      const now = performance.now();
      if (!this.state.playing || now - this._panelAt > 450) {
        this._panelAt = now;
        this.renderPanel(true);
      }
    }
  },

  update(elapsed) {
    if (!this.group || !this.group.visible) return;
    for (const c of [...this._spinStatic, ...this._spinLive]) {
      if (!c.userData.tick) continue;
      let vis = true;
      for (let o = c; o; o = o.parent) if (!o.visible) { vis = false; break; }
      if (vis) c.userData.tick(elapsed + (c.userData.phase || 0));
    }
  },

  updateBadge() {
    const b = document.getElementById('hz-badge');
    if (!b) return;
    const idx = this.state ? this.state.timeIdx : 0;
    if (idx === this._badgePentad) return;      // advisories are pure per-pentad
    this._badgePentad = idx;
    const n = this.computeAdvisories().filter(a => a.level === 'severe' || a.level === 'warn').length;
    b.textContent = n;
    b.style.display = n ? '' : 'none';
  },

  // ------------------------------------------------------- advisories engine
  computeAdvisories() {
    const idx = this.state ? this.state.timeIdx : 0;
    const out = [];
    const env = envIndices(idx);
    if ((idx !== this._livePentad && idx !== this._advPentad) || !this.live) {
      // panel/badge may ask before the 3D rebuild ran — compute fresh
      const cone = backtestConeRadii();
      this.live = activeStormsAt(idx).map(({ storm, aIdx }) => {
        const fc = forecastFrom(storm, aIdx, cone);
        return { storm, aIdx, fc, surge: surgeEstimate(fc) };
      }).sort((a, b) => (b.fc.analysis.wind_kt || 0) - (a.fc.analysis.wind_kt || 0));
      this._advPentad = idx;
    }

    // 1 · live storms with model forecast
    for (const { storm, fc, surge } of this.live) {
      const A = fc.analysis;
      const pk = fc.track.reduce((a, b) => (b.wind_kt > a.wind_kt ? b : a), fc.track[0]);
      const cat = imdCat(A.wind_kt), pkCat = imdCat(pk.wind_kt);
      out.push({
        level: A.wind_kt >= 48 || pk.wind_kt >= 64 ? 'severe' : 'warn', icon: 'fa-hurricane',
        title: `${storm.name} (${storm.season} analog) — ${cat.name}, VARUNA forecast issued`,
        body: `Analysis at <b>${fmtLL(A.lon, A.lat)}</b>, ${Math.round(A.wind_kt)} kt${A.pres_mb ? ` / ${A.pres_mb} hPa` : ''} (real IBTrACS fix at this calendar date). Model predicts <b>${pkCat.abbr} · ${Math.round(pk.wind_kt)} kt at +${pk.tau_h} h</b>${surge ? `, landfall near <b>${fmtLL(surge.landfall.lon, surge.landfall.lat)}</b> at +${surge.landfall.tau_h} h with <b>~${surge.surgeM} m surge</b> and ${surge.seasM} m seas` : ', no landfall inside +72 h'}. Cone = model's own backtested track errors.`,
        action: surge && surge.surgeM >= 2
          ? `Evacuate low-lying coast within the cone near ${fmtLL(surge.landfall.lon, surge.landfall.lat)}; suspend fishing operations basin-wide.`
          : 'All shipping to route clear of the forecast cone; ports on alert.'
      });
    }

    // 2 · genesis outlook per basin (OGP on the real fields at this pentad)
    for (const b of basinOutlook(idx)) {
      const lvl = ['info', 'info', 'watch', 'warn'][b.level];
      const word = ['LOW', 'MARGINAL', 'ELEVATED', 'HIGH'][b.level];
      out.push({
        level: lvl, icon: 'fa-fire-flame-curved',
        title: `${b.name} — genesis potential ${word}`,
        body: `Ocean genesis-potential index peaks at <b>${b.peak.toFixed(2)}</b>${b.peakLoc ? ` near ${fmtLL(b.peakLoc[0], b.peakLoc[1])}` : ''} (basin mean ${b.mean.toFixed(2)}). Blend of real SST, cyclone heat potential and 26 °C-isotherm depth at this pentad inside the Coriolis window, weighted by the observed bimodal NIO season.`,
        action: b.level >= 3 ? 'Genesis watch: task scatterometer passes; alert coastal states.'
          : b.level >= 2 ? 'Monitor disturbed weather; upper ocean can support development.'
          : 'Routine monitoring.'
      });
    }

    // 3 · marine heatwave
    out.push({
      level: env.mhw.level >= 3 ? 'warn' : env.mhw.level >= 2 ? 'watch' : 'info',
      icon: 'fa-temperature-arrow-up',
      title: `Marine heatwave screening — ${env.mhw.pct}% of domain > +1 °C`,
      body: env.mhw.loc
        ? `Strongest surface warm anomaly <b>+${env.mhw.max.toFixed(1)} °C</b> near <b>${fmtLL(env.mhw.loc[0], env.mhw.loc[1])}</b> (WOA23 climatology departure at this pentad). ${env.mhw.max > 2 ? 'Category-II MHW conditions likely.' : 'Moderate anomaly range.'}`
        : 'No significant warm anomalies at this timestamp.',
      action: env.mhw.level >= 3 ? 'Issue MHW alert; fisheries and aquaculture advisories.' : 'No action required.'
    });

    // 4 · coral bleaching thermal stress
    if (env.bleach.level >= 2) {
      const w = env.bleach.worst;
      out.push({
        level: w.hotspot > 1 ? 'warn' : 'watch', icon: 'fa-disease',
        title: `Coral thermal stress — HotSpot +${w.hotspot.toFixed(1)} °C at ${w.name}`,
        body: `SST at <b>${w.name}</b> is ${w.hotspot > 0 ? 'above' : 'near'} the maximum monthly mean (NOAA HotSpot methodology on the real climatology). ${env.bleach.reefs.map(r => `${r.name}: ${r.hotspot >= 0 ? '+' : ''}${r.hotspot.toFixed(1)} °C`).join(' · ')}.`,
        action: w.hotspot > 1 ? 'Bleaching Alert: reef monitoring dives; restrict reef tourism stressors.' : 'Bleaching Watch for the listed reef systems.'
      });
    }

    // 5 · HAB / upwelling
    if (env.hab.level >= 2 || env.upwelling.level >= 1) {
      out.push({
        level: env.hab.level >= 3 ? 'watch' : 'info', icon: 'fa-fish',
        title: env.hab.level >= 2
          ? `Bloom conditions — Kerala shelf chlorophyll ${env.hab.ratio.toFixed(1)}× annual mean`
          : 'Active upwelling — Somali & west-coast PFZ favourable',
        body: `Coastal SST depression <b>${env.upwelling.strength.toFixed(1)} °C</b> vs the open ocean; Kerala-shelf chlorophyll <b>${env.hab.chl.toFixed(2)} mg/m³</b> (${env.hab.ratio.toFixed(1)}× its annual mean). ${env.hab.level >= 3 ? 'Dense-bloom conditions — harmful-algal-bloom risk if dominated by <i>Noctiluca/Trichodesmium</i>.' : 'Productive potential fishing zones along the upwelling fronts.'}`,
        action: env.hab.level >= 3 ? 'HAB watch: water sampling; advise aquaculture cages.' : 'PFZ advisories updated.'
      });
    }

    // 6 · OMZ shoaling
    if (env.omz.level >= 2) {
      out.push({
        level: env.omz.level >= 3 ? 'watch' : 'info', icon: 'fa-lungs',
        title: `Arabian Sea OMZ — hypoxic layer top at ~${env.omz.topM} m`,
        body: `Dissolved O₂ falls below 20 µmol/kg at <b>~${env.omz.topM} m</b> in the OMZ core (real WOA23 O₂ at this pentad; O₂ at 150 m = ${env.omz.o2_150} µmol/kg). Shoaling compresses pelagic habitat toward the surface.`,
        action: 'Demersal fishery advisories; flag hypoxia risk for bottom-set gear.'
      });
    }

    // 7 · monsoon seas
    if (env.seas.monsoon) {
      out.push({
        level: 'watch', icon: 'fa-water',
        title: 'SW-monsoon swell — rough seas, west coast of India',
        body: 'Persistent monsoon winds over the western Arabian Sea drive <b>2.5–4 m significant wave heights</b> toward the Kerala–Karnataka coast. Swell-surge (kallakkadal-type) episodes possible.',
        action: 'Small craft warned; beach advisories in effect for the SW coast.'
      });
    }

    return out;
  },

  // ------------------------------------------------------- panel
  renderPanel(refresh = false) {
    const panel = document.getElementById('hazard-panel');
    if (!refresh) {
      document.getElementById('stats-panel').classList.remove('open');
      document.getElementById('inspector').classList.remove('open');
      document.getElementById('analysis-panel').classList.remove('open');
      panel.classList.add('open');
    }
    const body = document.getElementById('hz-body');
    const keepScroll = refresh ? body.scrollTop : 0;
    const idx = this.state.timeIdx;
    const phase = stepPhase(idx);
    const adv = this.computeAdvisories();
    const env = envIndices(idx);
    const basins = basinOutlook(idx);
    const LVL = { severe: ['SEVERE', '#c05138'], warn: ['WARNING', '#d98a6a'], watch: ['WATCH', '#d4bc5c'], info: ['ADVISORY', '#7fa8cc'] };
    const RISK = ['low', 'mod', 'high', 'sev'];
    const RISKW = ['LOW', 'MOD', 'HIGH', 'SEVERE'];
    const cycLevel = this.live.length
      ? (this.live[0].fc.analysis.wind_kt >= 48 ? 3 : 2)
      : Math.max(...basins.map(b => b.level), 0) >= 3 ? 2 : Math.max(...basins.map(b => b.level), 0) >= 2 ? 1 : 0;

    const tile = (label, level, val, icon) => `
      <div class="hz-tile rk-${RISK[level]}">
        <i class="fa-solid ${icon}"></i>
        <span class="hz-tile-k">${label}</span>
        <span class="hz-tile-v">${val}</span>
        <span class="hz-tile-l">${RISKW[level]}</span>
      </div>`;

    // uniform section header — gives the panel a consistent professional rhythm
    const sec = (icon, title, meta = '') => `
      <div class="hz-sec"><i class="fa-solid ${icon}"></i><span>${title}</span>${meta ? `<em>${meta}</em>` : ''}</div>`;

    // ---- live storm forecast section (primary storm) ----
    let liveHTML = '';
    if (this.live.length) {
      const { storm, fc, surge } = this.live[0];
      const A = fc.analysis;
      const cat = imdCat(A.wind_kt);
      const pk = fc.track.reduce((a, b) => (b.wind_kt > a.wind_kt ? b : a), fc.track[0]);
      const rows = fc.track.filter(p => p.tau_h > 0 && p.tau_h % 12 === 0).map(p => {
        const v = fc.verify.find(q => q.tau_h === p.tau_h);
        const err = v ? Math.round(haversineKm(p.lon, p.lat, v.lon, v.lat)) : null;
        return `<tr>
          <td>+${p.tau_h}h</td>
          <td>${fmtLL(p.lon, p.lat)}</td>
          <td style="color:${imdCat(p.wind_kt).css}">${imdCat(p.wind_kt).abbr} ${p.wind_kt}kt</td>
          <td>${p.overLand ? '<span style="color:#c8a27b">inland</span>' : (p.tchp != null ? p.tchp + '<span class="hz-unit"> kJ/cm²</span>' : '—')}</td>
          <td>${err != null ? err + '<span class="hz-unit"> km</span>' : '<span class="hz-unit">n/a</span>'}</td>
        </tr>`;
      }).join('');
      liveHTML = `
      <div class="hz-live">
        <div class="hz-live-head">
          <span class="hz-live-badge" style="--c:${cat.css}">${cat.abbr}</span>
          <div class="hz-live-title">
            <div class="hz-live-name"><b>${storm.name}</b><span class="hz-analog-pill" title="Real ${storm.season} storm matched to this calendar date — not a ${TIME.year} event">${storm.season} season analog</span></div>
            <small>${cat.name} · analysis = real IBTrACS fix <b>${fc.analysis.time.slice(0, 16).replace('T', ' ')}Z</b> · ${Math.round(A.wind_kt)} kt${A.pres_mb ? ` · ${A.pres_mb} hPa` : ''} · ${fmtLL(A.lon, A.lat)}</small>
          </div>
        </div>
        <div class="chart-block">
          <div class="hz-legend">
            <span class="hz-leg"><i style="--c:#9aa4b2"></i>observed</span>
            <span class="hz-leg"><i style="--c:#d98a6a"></i>VARUNA forecast</span>
            <span class="hz-leg"><i style="--c:#cfd6df"></i>verifying best track</span>
          </div>
          <canvas class="chart-canvas" id="hz-fc-int"></canvas>
        </div>
        <table class="hz-fc-table">
          <thead><tr><th>Lead</th><th>Predicted centre</th><th>Intensity</th><th>Ocean TCHP</th><th>Track err vs truth</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        <div class="hz-kv-row">
          <span class="hz-kv"><b>Peak forecast</b> ${imdCat(pk.wind_kt).abbr} ${Math.round(pk.wind_kt)} kt @ +${pk.tau_h}h</span>
          <span class="hz-kv"><b>MPI (SST-capped)</b> ${Math.round(mpiKt(fc.track[1]?.sst ?? 29))} kt</span>
          ${surge ? `<span class="hz-kv warn"><b>Landfall</b> ${fmtLL(surge.landfall.lon, surge.landfall.lat)} +${surge.landfall.tau_h}h</span>
          <span class="hz-kv warn"><b>Surge</b> ~${surge.surgeM} m (shelf ${surge.shelfDepthM} m ×${surge.shelfFactor})</span>
          <span class="hz-kv"><b>Seas</b> ${surge.seasM} m</span>` : '<span class="hz-kv"><b>Landfall</b> none ≤ +72 h</span>'}
        </div>
        ${this.live.length > 1 ? `<div class="hz-more-storms">+ ${this.live.slice(1).map(l => `${l.storm.name} (${Math.round(l.fc.analysis.wind_kt)} kt)`).join(', ')} also active — shown in the 3D scene.</div>` : ''}
      </div>`;
    } else {
      liveHTML = `
      <div class="hz-live quiet">
        <i class="fa-solid fa-circle-check"></i>
        <div><b>No active cyclone at this calendar date</b>
        <small>No real 2023–24 IBTrACS system was alive on these dates. The seasonal outlook below shows where the real ocean state could support formation — click the strip or a storm in the catalog to jump to an active period.</small></div>
      </div>`;
    }

    // ---- backtest ----
    let bt = null, btErr = null;
    try { bt = runBacktest(); } catch (e) { btErr = String(e); }
    const btHTML = bt ? `
      <table class="hz-fc-table">
        <thead><tr><th>Lead</th><th>VARUNA</th><th>Persistence</th><th>IMD MME '23</th><th>Vmax MAE</th></tr></thead>
        <tbody>
          ${bt.taus.map(t => {
            const r = bt.table[t];
            if (r.trackKm == null) return '';
            const beats = r.trackKm < r.persistKm;
            return `<tr>
              <td>+${t}h</td>
              <td style="color:${beats ? '#8fd0a0' : '#e0b090'}">${Math.round(r.trackKm)}<span class="hz-unit"> km</span></td>
              <td>${Math.round(r.persistKm)}<span class="hz-unit"> km</span></td>
              <td>${bt.imd[t]}<span class="hz-unit"> km</span></td>
              <td>${r.intMAE.toFixed(1)}<span class="hz-unit"> kt</span> <span class="hz-unit">(pers ${r.persistMAE.toFixed(1)})</span></td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
      <div class="hz-bt-note">${bt.points} homogeneous forecasts replayed from every 6-hourly analysis of all ${this.storms.length} real storms (leave-one-out steering — a storm's forecast never sees its own future). Green = beats persistence. IMD MME column = official RSMC New Delhi 2023 multi-model mean errors for context. The 3D cone uses these VARUNA errors.</div>
      <div class="chart-title" style="margin:10px 0 4px">Genesis backtest — OGP percentile at each real genesis point</div>
      <div class="hz-gen-list">
        ${bt.genesis.map(g => `<span class="hz-gen ${g.pct >= 70 ? 'good' : g.pct >= 40 ? 'mid' : 'poor'}">${g.name} <b>${g.pct}%</b></span>`).join('')}
      </div>
      <div class="hz-bt-note">Percentile of the genesis-potential index at the real formation point &amp; date versus 240 random ocean point-dates — high percentiles mean the model flagged the real genesis locations as unusually favourable.</div>`
      : `<div class="hz-bt-note">Backtest unavailable: ${btErr}</div>`;

    body.innerHTML = `
      <div class="hz-timestamp">
        <i class="fa-regular fa-clock"></i>
        <b>${fmtPentad(idx)}</b>
        <span class="hz-ts-meta">pentad ${idx + 1}/73</span>
        <span class="hz-phase ${phase}">${phase.toUpperCase()}</span>
      </div>
      <div class="hz-analog-note">
        <i class="fa-solid fa-circle-info"></i>
        <span>Playback runs a <b>climatological year</b> — cyclones shown are <b>real 2023–24 IBTrACS storms</b> matched to this calendar date (season analogs), <b>not ${TIME.year} events</b>. Every prediction below is generated from the real ocean state at this timestamp.</span>
      </div>

      ${sec('fa-gauge-high', 'Risk dashboard', 'this pentad')}
      <div class="hz-tiles">
        ${tile('Cyclone', cycLevel, this.live.length ? this.live[0].storm.name : `OGP ${Math.max(...basins.map(b => b.peak)).toFixed(2)}`, 'fa-hurricane')}
        ${tile('Heatwave', env.mhw.level, env.mhw.max > 0 ? `+${env.mhw.max.toFixed(1)}°C` : '—', 'fa-temperature-arrow-up')}
        ${tile('Bleaching', env.bleach.level, `${env.bleach.worst.hotspot >= 0 ? '+' : ''}${env.bleach.worst.hotspot.toFixed(1)}°C`, 'fa-disease')}
        ${tile('HAB/Bloom', env.hab.level, `${env.hab.ratio.toFixed(1)}×`, 'fa-bacteria')}
        ${tile('Hypoxia', env.omz.level, env.omz.topM ? `${env.omz.topM} m` : '—', 'fa-lungs')}
        ${tile('Rough seas', env.seas.level, env.seas.monsoon ? '2.5–4 m' : 'calm', 'fa-water')}
      </div>

      ${sec('fa-hurricane', 'Live cyclone forecast', this.live.length ? 'VARUNA engine · +72 h' : 'no active system')}
      ${liveHTML}

      ${sec('fa-calendar-days', 'Seasonal cyclone outlook', 'OGP max · 73 pentads')}
      <div class="chart-block">
        <canvas class="chart-canvas" id="hz-risk-strip" style="cursor:pointer"></canvas>
        <div class="chart-hint"><i class="fa-solid fa-hand-pointer"></i>▲ markers = real 2023–24 genesis dates · click anywhere on the strip to jump the timeline</div>
      </div>

      ${sec('fa-layer-group', 'Map layers')}
      <div class="hz-toggles">
        <button class="tog ${this.visible.cone ? 'on' : ''}" data-hz="cone"><span class="tog-swatch" style="--sw:#e0975f"></span><span class="tog-name">Forecast cone (backtested errors)</span><span class="tog-meta">+72 h</span></button>
        <button class="tog ${this.visible.ogp ? 'on' : ''}" data-hz="ogp"><span class="tog-swatch" style="--sw:#c46cc0"></span><span class="tog-name">Genesis potential field (OGP)</span><span class="tog-meta">0–1</span></button>
        <button class="tog ${this.visible.tchp ? 'on' : ''}" data-hz="tchp"><span class="tog-swatch" style="--sw:#c05138"></span><span class="tog-name">Cyclone heat potential</span><span class="tog-meta">kJ/cm²</span></button>
        <button class="tog ${this.visible.tracks ? 'on' : ''}" data-hz="tracks"><span class="tog-swatch" style="--sw:#d98a6a"></span><span class="tog-name">Best tracks (IBTrACS)</span><span class="tog-meta">${this.storms.length} real</span></button>
      </div>

      ${sec('fa-tower-broadcast', 'Advisories', 'generated at this timestamp')}
      ${adv.map(a => `
        <div class="hz-card lvl-${a.level}">
          <div class="hz-card-head">
            <i class="fa-solid ${a.icon}"></i>
            <span class="hz-lvl" style="--lv:${LVL[a.level][1]}">${LVL[a.level][0]}</span>
            <span class="hz-title">${a.title}</span>
          </div>
          <div class="hz-body-text">${a.body}</div>
          <div class="hz-action"><i class="fa-solid fa-bullhorn"></i>${a.action}</div>
        </div>`).join('')}

      ${sec('fa-vial-circle-check', 'Forecast verification', 'backtest vs real best tracks')}
      <details class="hz-details" ${this._btOpen ? 'open' : ''} id="hz-bt-details">
        <summary><i class="fa-solid fa-chevron-right hz-chev"></i> Skill table — ${this.storms.length} storms, homogeneous replay from every real analysis</summary>
        ${btHTML}
      </details>

      ${sec('fa-database', 'Storm catalog', 'IBTrACS v04r01 · 2023–24 seasons')}
      <div class="hz-cat-hint">Click a storm to move the timeline into its real lifetime.</div>
      <div class="hz-storm-list">
        ${this.storms.map(s => {
          const peak = s.track.reduce((a, b) => ((b.wind_kt || 0) > (a.wind_kt || 0) ? b : a), s.track[0]);
          const c = imdCat(peak.wind_kt);
          const active = this.live.some(l => l.storm.sid === s.sid);
          return `<button class="hz-storm ${active ? 'live-now' : ''}" data-sid="${s.sid}">
            <span class="hz-dot" style="--c:${c.css}"></span>
            <span class="hz-sname">${s.name}</span>
            <span class="hz-syear">${s.season}</span>
            ${active ? '<span class="hz-live-tag">ON MAP</span>' : ''}
            <span class="hz-smeta">${c.abbr} ${Math.round(peak.wind_kt || 0)}kt</span>
          </button>`;
        }).join('')}
      </div>
      <div class="ana-actions">
        <button class="mini-btn" id="hz-exp"><i class="fa-solid fa-download"></i> Bulletin + backtest JSON</button>
        ${this.live.length ? '<button class="mini-btn" id="hz-fly"><i class="fa-solid fa-location-crosshairs"></i> Fly to storm</button>' : ''}
      </div>
      <div class="note-box"><i class="fa-solid fa-satellite-dish"></i>Forecasts are issued by <b>VARUNA's own engine</b> at the selected timestamp: CLIPER-class track (persistence + leave-one-out real-track climatology), ocean-coupled SHIPS-lite intensity fed by real TCHP/SST/D26 along the predicted path, DeMaria–Kaplan MPI cap. The engine only ever sees data available at analysis time; the white line is the real verifying best track, and the cone is sized from the model's own backtested errors above — not a canned demo.</div>`;

    if (this.live.length) requestAnimationFrame(() => {
      const cv = document.getElementById('hz-fc-int');
      if (cv) drawForecastIntensity(cv, this.live[0].fc);
    });
    requestAnimationFrame(() => {
      const cv = document.getElementById('hz-risk-strip');
      if (!cv) return;
      const { risk, ticks } = annualRiskStrip();
      drawRiskStrip(cv, risk, ticks, idx);
      cv.onclick = e => {
        const r = cv.getBoundingClientRect();
        const p = Math.round((e.clientX - r.left) / r.width * 72);
        this.actions.setTimeIndex(Math.max(0, Math.min(72, p)));
        toast(`Jumped to pentad ${p + 1} — ${fmtPentad(p)}`, 'fa-clock');
      };
    });

    body.querySelector('.hz-toggles').addEventListener('click', e => {
      const t = e.target.closest('.tog'); if (!t) return;
      t.classList.toggle('on');
      this.setLayer(t.dataset.hz, t.classList.contains('on'));
    });
    const btd = document.getElementById('hz-bt-details');
    if (btd) btd.addEventListener('toggle', () => { this._btOpen = btd.open; });
    body.querySelectorAll('.hz-storm').forEach(b => b.onclick = () => {
      const s = this.storms.find(x => x.sid === b.dataset.sid);
      if (!s) return;
      // jump the timeline to the storm's mid-life pentad → live forecast appears
      const midDoy = (s.doy0 + s.doy1) / 2;
      this.actions.setTimeIndex(Math.max(0, Math.min(72, Math.floor(midDoy / 5))));
      const mid = s.track[Math.floor(s.track.length / 2)];
      this.actions.flyTo(Math.min(108, Math.max(42, mid.lon)), Math.min(27, Math.max(-25, mid.lat)), 42);
      toast(`${s.name} (${s.season}) — timeline moved into its real lifetime`, 'fa-hurricane');
    });
    document.getElementById('hz-exp').onclick = () => {
      downloadJSON('varuna_hazard_bulletin.json', {
        issued: new Date().toISOString(),
        analysisPentad: idx + 1,
        analysisDate: timeOfStep(idx).toISOString().slice(0, 10),
        phase,
        riskDashboard: env,
        genesisOutlook: basins,
        liveForecasts: this.live.map(l => ({ ...l.fc, surge: l.surge })),
        advisories: this.computeAdvisories().map(a => ({ ...a, body: a.body.replace(/<[^>]+>/g, '') })),
        backtest: bt
      });
      toast('Hazard bulletin + backtest JSON downloaded', 'fa-download');
    };
    const fly = document.getElementById('hz-fly');
    if (fly) fly.onclick = () => {
      const A = this.live[0].fc.analysis;
      this.actions.flyTo(A.lon, A.lat, 34);
    };
    if (refresh) body.scrollTop = keepScroll;
  }
};
