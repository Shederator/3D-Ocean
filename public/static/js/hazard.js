// ============================================================================
// VARUNA — Hazard console (prognostic, real-data, backtested)
//
// Everything on this tab is GENERATED at the selected playback timestamp from
// the real ocean state (WOA23 / GODAS / MODIS fields) — nothing is replayed
// from past seasons. At a 2026 pentad you see the systems the engine itself
// predicts for that moment:
//
//   · Predicted systems — wherever the CALIBRATED formation probability
//     (OGP → P, fitted on 30 years of real IBTrACS genesis events) is
//     meaningful, the engine seeds a system at the genesis-potential maximum
//     and integrates its own +120 h track & intensity (VARUNA-CLIPER track,
//     ocean-coupled SHIPS-lite intensity, DeMaria–Kaplan MPI cap), with storm
//     surge on the real shelf bathymetry at any predicted landfall.
//   · Risk dashboard — formation probability, marine heatwave, coral
//     bleaching (NOAA HotSpot), HAB/upwelling, OMZ hypoxia, monsoon seas —
//     recomputed from the real atlases every time the timeline moves.
//   · Verification — the same engine is backtested: track/intensity replayed
//     from every 12-hourly analysis of 47 real storms (2019–24) and scored vs
//     the verified best tracks; genesis probability scored leave-one-year-out
//     over 30 years (Brier skill, reliability, event capture). The 3D cone is
//     sized from the model's own backtested errors.
//
// Data: IBTrACS v04r01 (NOAA NCEI), WOA23, NCEP GODAS, MODIS-Aqua — all real.
// ============================================================================
import * as THREE from 'three';
import { TIME, tNorm, timeOfStep, stepPhase, toWorld } from './ocean-model.js';
import { Bathy } from './bathy.js';
import { Scene } from './scene.js';
import { tchpAt } from './analysis.js';
import { drawForecastIntensity, drawProbStrip } from './charts.js';
import { downloadJSON } from './export.js';
import { toast } from './ui.js';
import { makeCyclone } from './cyclone.js';
import {
  initPredict, prognosticSystemsAt, runBacktest, genesisBacktest, backtestConeRadii,
  ogpAt, basinOutlook, annualRiskStrip, envIndices
} from './predict.js';

const fmtLL = (lon, lat) => `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon).toFixed(1)}°E`;
const pad2 = n => String(n).padStart(2, '0');
const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const fmtPentad = i => {
  const d = timeOfStep(i);
  return `${pad2(d.getUTCDate())} ${MON[d.getUTCMonth()]} ${TIME.year}`;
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
 *  adaptive-label pass. */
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
  storms: [],                 // historical reference tracks (off by default)
  systems: [],                // engine-predicted systems at current pentad
  visible: { tracks: false, cone: true, tchp: false, ogp: false },
  _spinStatic: [], _spinLive: [],
  _livePentad: -1, _panelAt: 0, _badgePentad: -1,

  async init(state, actions) {
    this.state = state;
    this.actions = actions;
    this.group = new THREE.Group();
    this.group.visible = false;
    Scene.scene.add(this.group);
    try {
      const [tr, gn] = await Promise.all([
        fetch('/static/data/samples/ibtracs_ni_real_tracks.json').then(r => r.json()),
        fetch('/static/data/samples/ibtracs_ni_genesis_1995_2024.json').then(r => r.json())
      ]);
      this.storms = initPredict(tr.storms.filter(s => s.track.length > 6), gn);
    } catch { this.storms = initPredict([], null); }
    this.buildTracks();
    this.buildTCHP();
    this.buildOGP();
    this.rebuildLive();
    this.updateBadge();
  },

  // ---------------------------------------------- historical reference layer
  // Real 2019–24 best tracks. Purely a reference overlay (off by default):
  // the same storms train the steering climatology and the backtest.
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
        vertexColors: true, transparent: true, opacity: 0.55 }));
      g.add(line);
      // label only the notable systems (peak ≥ 64 kt) to keep the layer readable
      let peak = s.track[0], best = 0;
      for (const p of s.track) if ((p.wind_kt || 0) > best) { best = p.wind_kt || 0; peak = p; }
      if (best >= 64 && peak.lon > 40 && peak.lon < 110 && s.name !== 'Unnamed') {
        const c = imdCat(best);
        const [px, pz] = toWorld(peak.lon, peak.lat);
        const nm = Scene.makeTextSprite(`${s.name.toUpperCase()} ${s.season} · ${Math.round(best)} kt`, {
          size: 24, color: c.css, weight: 700 });
        nm.position.set(px, 1.6, pz);
        Scene.registerLabel(nm, 10, 90, 1, 30, 20 + Math.round(best), `h-${s.sid}`);
        g.add(nm);
      }
      g.userData.sid = s.sid;
      this.group.add(g);
      s._group = g;
    }
  },

  // -------------------------------------- predicted systems at the timestamp
  rebuildLive() {
    const idx = this.state ? this.state.timeIdx : 0;
    if (idx === this._livePentad && this.liveGroup) return;
    this._livePentad = idx;

    this._spinLive = [];
    disposeGroup(this.liveGroup);
    this.liveGroup = null;
    this.coneGroup = null;

    this.systems = prognosticSystemsAt(idx, backtestConeRadii());

    const g = new THREE.Group();
    this.liveGroup = g;
    this.group.add(g);
    this.coneGroup = new THREE.Group();
    g.add(this.coneGroup);
    for (let k = 0; k < this.systems.length; k++) this.buildSystemVis(this.systems[k], k === 0);
    this.applyLayerVisibility();
  },

  buildSystemVis(sys, primary) {
    const g = this.liveGroup;
    const toV = (p, y = 0.6) => { const [x, z] = toWorld(p.lon, p.lat); return new THREE.Vector3(x, y, z); };
    const seed = sys.seed;

    // predicted track — dashed accent line
    const futLine = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(sys.track.map(p => toV(p))),
      new THREE.LineDashedMaterial({ color: 0xd98a6a, dashSize: 0.5, gapSize: 0.3, transparent: true, opacity: 0.95 }));
    futLine.computeLineDistances();
    g.add(futLine);

    // cone of uncertainty sized from the model's OWN backtested track errors
    const radii = sys.coneRadiiKm || { 0: 0, 24: 60, 48: 105, 72: 170 };
    const ks = Object.keys(radii).map(Number).sort((a, b) => a - b);
    const kLast = ks[ks.length - 1], kPrev = ks.length > 1 ? ks[ks.length - 2] : 0;
    const slope = kLast > kPrev ? (radii[kLast] - (radii[kPrev] || 0)) / (kLast - kPrev) : 2;
    const rAt = tau => {
      if (tau >= kLast) return radii[kLast] + slope * (tau - kLast);   // extrapolate past +72 h
      let lo = ks[0], hi = kLast;
      for (const k of ks) { if (k <= tau) lo = k; if (k >= tau) { hi = k; break; } }
      if (hi === lo) return radii[lo];
      return radii[lo] + (radii[hi] - radii[lo]) * (tau - lo) / (hi - lo);
    };
    const fut = sys.track;
    const left = [], right = [];
    for (let i = 0; i < fut.length; i++) {
      const p = fut[i];
      const rDeg = rAt(p.tau_h) / 111;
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
        color: 0xd98a6a, transparent: true, opacity: 0.13, side: THREE.DoubleSide, depthWrite: false }));
      cone.position.y = 0.45;
      cone.renderOrder = 30;
      const edgePts = poly.map(([lo, la]) => { const [x, z] = toWorld(lo, la); return new THREE.Vector3(x, 0.5, z); });
      edgePts.push(edgePts[0]);
      const edge = new THREE.Line(new THREE.BufferGeometry().setFromPoints(edgePts),
        new THREE.LineBasicMaterial({ color: 0xd98a6a, transparent: true, opacity: 0.45 }));
      this.coneGroup.add(cone, edge);
    }

    // genesis seed — pulsing disturbance marker at the OGP maximum
    const [cx, cz] = toWorld(seed.lon, seed.lat);
    const seedCat = imdCat(sys.track[0].wind_kt);
    const cyc = makeCyclone({
      windKt: Math.max(30, sys.track[0].wind_kt), lat: seed.lat, color: seedCat.color,
      detail: primary ? 'full' : 'compact', scale: primary ? 0.9 : 0.6 });
    cyc.position.set(cx, 0.55, cz);
    g.add(cyc);
    this._spinLive.push(cyc);

    const m = cyc.userData.metrics;
    const top = 0.55 + m.H * 1.25;
    const stk = `sys-${sys.id}`;
    const basePrio = primary ? 400 : 360;
    const pkCat = imdCat(sys.peak.wind_kt);
    const nameLbl = Scene.makeTextSprite(`PREDICTED SYSTEM ${sys.id}`, {
      size: primary ? 36 : 29, color: '#fff1e2', weight: 800, track: 3 });
    Scene.registerLabel(nameLbl, 8, 260, 1, 40, basePrio, stk);
    const catLbl = Scene.makeTextSprite(
      `${sys.basinName} · formation P ${sys.probPct}%`, {
      size: primary ? 27 : 22, color: sys.levelInfo.level >= 2 ? '#e0975f' : '#d4bc5c', weight: 700 });
    Scene.registerLabel(catLbl, 8, 150, 1, 34, basePrio - 1, stk);
    const wLbl = Scene.makeTextSprite(
      `peak ${pkCat.abbr} ${Math.round(sys.peak.wind_kt)} kt @ +${sys.peak.tau_h}h · ${fmtLL(seed.lon, seed.lat)}`, {
      size: primary ? 24 : 20, color: '#e6d3c2', weight: 600 });
    Scene.registerLabel(wLbl, 8, 90, 1, 26, basePrio - 2, stk);
    for (const l of [nameLbl, catLbl, wLbl]) l.position.set(cx, top + 0.05, cz);
    Scene.stackLabels([nameLbl, catLbl, wLbl]);
    const leader = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(cx, 0.6, cz), new THREE.Vector3(cx, top - 0.15, cz)]),
      new THREE.LineBasicMaterial({ color: seedCat.color, transparent: true, opacity: 0.35 }));
    g.add(nameLbl, catLbl, wLbl, leader);

    // forecast positions every 24 h: mini cyclones + lead labels
    for (const p of sys.track) {
      if (p.tau_h === 0 || p.tau_h % 24 !== 0) continue;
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
    if (sys.surge) {
      const s = sys.surge;
      const [lx, lz] = toWorld(s.landfall.lon, s.landfall.lat);
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.35, 0.55, 24),
        new THREE.MeshBasicMaterial({ color: 0xc05138, transparent: true, opacity: 0.85, side: THREE.DoubleSide }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(lx, 0.6, lz);
      g.add(ring);
      const sl = Scene.makeTextSprite(
        `LANDFALL +${s.landfall.tau_h}h · surge ~${s.surgeM} m`, {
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

  /** Called on every timeline change: regenerate every prediction. */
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
    if (idx === this._badgePentad) return;
    this._badgePentad = idx;
    const n = this.computeAdvisories().filter(a => a.level === 'severe' || a.level === 'warn').length;
    b.textContent = n;
    b.style.display = n ? '' : 'none';
  },

  _systemsFor(idx) {
    if (idx !== this._livePentad || !this.systems) {
      this.systems = prognosticSystemsAt(idx, backtestConeRadii());
    }
    return this.systems;
  },

  // ------------------------------------------------------- advisories engine
  computeAdvisories() {
    const idx = this.state ? this.state.timeIdx : 0;
    const out = [];
    const env = envIndices(idx);
    const systems = this._systemsFor(idx);

    // 1 · predicted systems
    for (const sys of systems) {
      const pkCat = imdCat(sys.peak.wind_kt);
      const s = sys.surge;
      out.push({
        level: sys.levelInfo.level >= 3 || (sys.peak.wind_kt >= 64 && sys.levelInfo.level >= 2) ? 'severe'
             : sys.levelInfo.level >= 2 ? 'warn' : 'watch',
        icon: 'fa-hurricane',
        title: `${sys.basinName} — formation probability ${sys.probPct}% (${sys.levelInfo.word})`,
        body: `Engine seeds a system at <b>${fmtLL(sys.seed.lon, sys.seed.lat)}</b> where genesis potential peaks (OGP ${sys.seed.ogp}, SST ${sys.seed.sst} °C, TCHP ${sys.seed.tchp} kJ/cm²). If it forms, the model track reaches <b>${pkCat.abbr} · ${Math.round(sys.peak.wind_kt)} kt at +${sys.peak.tau_h} h</b>${s ? `, landfall near <b>${fmtLL(s.landfall.lon, s.landfall.lat)}</b> at +${s.landfall.tau_h} h with <b>~${s.surgeM} m surge</b> and ${s.seasM} m seas` : ', no landfall inside +120 h'}. Probability calibrated on 30 yr of real formations; cone sized from backtested track errors.`,
        action: s && s.surgeM >= 2
          ? `Pre-position response near ${fmtLL(s.landfall.lon, s.landfall.lat)}; fishing fleet advised back to port if the system consolidates.`
          : sys.levelInfo.level >= 2 ? 'Genesis watch: monitor scatterometer passes and convective organisation.'
          : 'Routine monitoring of the flagged formation zone.'
      });
    }
    if (!systems.length) {
      const bs = basinOutlook(idx);
      const hi = bs.reduce((a, b) => (b.prob > a.prob ? b : a), bs[0]);
      out.push({
        level: 'info', icon: 'fa-hurricane',
        title: `No cyclogenesis expected — formation probability ${Math.round(hi.prob * 100)}% (${hi.word})`,
        body: `The calibrated formation probability is below the alert threshold in both basins at this pentad (Bay of Bengal ${bs.find(b => b.id === 'bob').probPct}%, Arabian Sea ${bs.find(b => b.id === 'as').probPct}%). The ocean state ${hi.peak > 0.3 ? 'could support development if atmospheric triggers appear' : 'does not favour development'}.`,
        action: 'Routine monitoring.'
      });
    }

    // 2 · marine heatwave
    out.push({
      level: env.mhw.level >= 3 ? 'warn' : env.mhw.level >= 2 ? 'watch' : 'info',
      icon: 'fa-temperature-arrow-up',
      title: `Marine heatwave screening — ${env.mhw.pct}% of domain > +1 °C`,
      body: env.mhw.loc
        ? `Strongest surface warm anomaly <b>+${env.mhw.max.toFixed(1)} °C</b> near <b>${fmtLL(env.mhw.loc[0], env.mhw.loc[1])}</b> (departure from the WOA23 annual mean at this pentad). ${env.mhw.max > 2 ? 'Category-II MHW conditions likely.' : 'Moderate anomaly range.'}`
        : 'No significant warm anomalies at this timestamp.',
      action: env.mhw.level >= 3 ? 'Issue MHW alert; fisheries and aquaculture advisories.' : 'No action required.'
    });

    // 3 · coral bleaching thermal stress
    if (env.bleach.level >= 2) {
      const w = env.bleach.worst;
      out.push({
        level: w.hotspot > 1 ? 'warn' : 'watch', icon: 'fa-disease',
        title: `Coral thermal stress — HotSpot +${w.hotspot.toFixed(1)} °C at ${w.name}`,
        body: `SST at <b>${w.name}</b> is ${w.hotspot > 0 ? 'above' : 'near'} the maximum monthly mean (NOAA HotSpot methodology). ${env.bleach.reefs.map(r => `${r.name}: ${r.hotspot >= 0 ? '+' : ''}${r.hotspot.toFixed(1)} °C`).join(' · ')}.`,
        action: w.hotspot > 1 ? 'Bleaching Alert: reef monitoring dives; restrict reef tourism stressors.' : 'Bleaching Watch for the listed reef systems.'
      });
    }

    // 4 · HAB / upwelling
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

    // 5 · OMZ shoaling
    if (env.omz.level >= 2) {
      out.push({
        level: env.omz.level >= 3 ? 'watch' : 'info', icon: 'fa-lungs',
        title: `Arabian Sea OMZ — hypoxic layer top at ~${env.omz.topM} m`,
        body: `Dissolved O₂ falls below 20 µmol/kg at <b>~${env.omz.topM} m</b> in the OMZ core (real WOA23 O₂ at this pentad; O₂ at 150 m = ${env.omz.o2_150} µmol/kg). Shoaling compresses pelagic habitat toward the surface.`,
        action: 'Demersal fishery advisories; flag hypoxia risk for bottom-set gear.'
      });
    }

    // 6 · monsoon seas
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
    const systems = this._systemsFor(idx);
    const adv = this.computeAdvisories();
    const env = envIndices(idx);
    const basins = basinOutlook(idx);
    const LVL = { severe: ['SEVERE', '#c05138'], warn: ['WARNING', '#d98a6a'], watch: ['WATCH', '#d4bc5c'], info: ['ADVISORY', '#7fa8cc'] };
    const RISK = ['low', 'mod', 'high', 'sev'];
    const RISKW = ['LOW', 'MOD', 'HIGH', 'SEVERE'];
    const cycP = Math.max(...basins.map(b => b.prob), 0);
    const cycLevel = systems.length ? systems[0].levelInfo.level : (cycP >= 0.09 ? 1 : 0);

    const tile = (label, level, val, icon) => `
      <div class="hz-tile rk-${RISK[level]}">
        <i class="fa-solid ${icon}"></i>
        <span class="hz-tile-k">${label}</span>
        <span class="hz-tile-v">${val}</span>
        <span class="hz-tile-l">${RISKW[level]}</span>
      </div>`;

    const sec = (icon, title, meta = '') => `
      <div class="hz-sec"><i class="fa-solid ${icon}"></i><span>${title}</span>${meta ? `<em>${meta}</em>` : ''}</div>`;

    // ---- predicted systems ----
    let sysHTML = '';
    if (systems.length) {
      sysHTML = systems.map((sys, k) => {
        const pkCat = imdCat(sys.peak.wind_kt);
        const s = sys.surge;
        const rows = sys.track.filter(p => p.tau_h > 0 && p.tau_h % 24 === 0).map(p => `<tr>
            <td>+${p.tau_h}h</td>
            <td>${fmtLL(p.lon, p.lat)}</td>
            <td style="color:${imdCat(p.wind_kt).css}">${imdCat(p.wind_kt).abbr} ${p.wind_kt}kt</td>
            <td>${p.overLand ? '<span style="color:#c8a27b">inland</span>' : (p.tchp != null ? p.tchp + '<span class="hz-unit"> kJ/cm²</span>' : '—')}</td>
          </tr>`).join('');
        return `
        <div class="hz-live">
          <div class="hz-live-head">
            <span class="hz-live-badge" style="--c:${sys.levelInfo.level >= 2 ? '#e0975f' : '#d4bc5c'}">${sys.probPct}%</span>
            <div class="hz-live-title">
              <div class="hz-live-name"><b>Predicted system ${sys.id}</b><span class="hz-analog-pill" title="Generated by the engine from the ocean state at this timestamp">model-generated</span></div>
              <small><b>${sys.basinName}</b> · formation probability <b>${sys.probPct}%</b> (${sys.levelInfo.word}) · seed at ${fmtLL(sys.seed.lon, sys.seed.lat)} — OGP ${sys.seed.ogp}, SST ${sys.seed.sst} °C, TCHP ${sys.seed.tchp} kJ/cm², MPI ${sys.seed.mpi} kt</small>
            </div>
          </div>
          ${k === 0 ? `<div class="chart-block">
            <div class="hz-legend"><span class="hz-leg"><i style="--c:#d98a6a"></i>predicted intensity if the system forms</span></div>
            <canvas class="chart-canvas" id="hz-fc-int"></canvas>
          </div>` : ''}
          <table class="hz-fc-table">
            <thead><tr><th>Lead</th><th>Predicted centre</th><th>Intensity</th><th>Ocean TCHP</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
          <div class="hz-kv-row">
            <span class="hz-kv"><b>Peak</b> ${pkCat.abbr} ${Math.round(sys.peak.wind_kt)} kt @ +${sys.peak.tau_h}h</span>
            ${s ? `<span class="hz-kv warn"><b>Landfall</b> ${fmtLL(s.landfall.lon, s.landfall.lat)} +${s.landfall.tau_h}h</span>
            <span class="hz-kv warn"><b>Surge</b> ~${s.surgeM} m (shelf ${s.shelfDepthM} m)</span>
            <span class="hz-kv"><b>Seas</b> ${s.seasM} m</span>` : '<span class="hz-kv"><b>Landfall</b> none ≤ +120 h</span>'}
          </div>
        </div>`;
      }).join('');
    } else {
      sysHTML = `
      <div class="hz-live quiet">
        <i class="fa-solid fa-circle-check"></i>
        <div><b>No cyclogenesis predicted at this timestamp</b>
        <small>Calibrated formation probability: Bay of Bengal <b>${basins.find(b => b.id === 'bob').probPct}%</b> · Arabian Sea <b>${basins.find(b => b.id === 'as').probPct}%</b> — both under the 6% alert threshold. The strip below shows when in the year the risk rises; click it to jump the timeline.</small></div>
      </div>`;
    }

    // ---- verification (track backtest + genesis backtest) ----
    let bt = null, gbt = null, btErr = null;
    try { bt = runBacktest(); gbt = genesisBacktest(); } catch (e) { btErr = String(e); }
    const btHTML = bt ? `
      <div class="chart-title" style="margin:8px 0 4px">Track &amp; intensity — forecasts replayed from every real analysis, ${bt.storms} storms (${bt.seasons})</div>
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
      <div class="hz-bt-note">${bt.points} homogeneous forecasts, leave-one-out steering (a storm's forecast never sees its own track). Green = beats persistence. IMD MME = official RSMC New Delhi 2023 multi-model mean errors, for context. The 3D cone uses these errors.</div>
      ${gbt ? `
      <div class="chart-title" style="margin:10px 0 4px">Genesis probability — leave-one-year-out over ${gbt.years} (${gbt.events} real formations)</div>
      <div class="hz-kv-row">
        <span class="hz-kv"><b>Brier skill</b> ${(gbt.bss * 100).toFixed(0)}% vs climatology</span>
        <span class="hz-kv"><b>Capture</b> ${(gbt.captureTopQuartile * 100).toFixed(0)}% of formations in top-25% risk pentads</span>
        ${Object.values(gbt.perBasin).map(b => `<span class="hz-kv"><b>${b.name}</b> BSS ${(b.bss * 100).toFixed(0)}%</span>`).join('')}
      </div>
      <table class="hz-fc-table">
        <thead><tr><th>Forecast bin</th><th>n</th><th>Mean forecast</th><th>Observed rate</th></tr></thead>
        <tbody>${gbt.reliability.map(r => `<tr>
          <td>${r.bin}</td><td>${r.n}</td>
          <td>${(r.forecast * 100).toFixed(1)}%</td>
          <td>${(r.observed * 100).toFixed(1)}%</td>
        </tr>`).join('')}</tbody>
      </table>
      <div class="hz-bt-note">Reliability: within each forecast-probability bin, the observed formation rate should match the forecast — that is what "calibrated" means. Each cell = one (year, basin, pentad); the scored year is always excluded from its own calibration.</div>` : ''}`
      : `<div class="hz-bt-note">Verification unavailable: ${btErr}</div>`;

    body.innerHTML = `
      <div class="hz-timestamp">
        <i class="fa-regular fa-clock"></i>
        <b>${fmtPentad(idx)}</b>
        <span class="hz-ts-meta">pentad ${idx + 1}/73</span>
        <span class="hz-phase ${phase}">${phase.toUpperCase()}</span>
      </div>
      <div class="hz-analog-note">
        <i class="fa-solid fa-circle-info"></i>
        <span>Every prediction below is <b>generated by VARUNA's engine</b> from the real ocean state (WOA23 · GODAS · MODIS) at this timestamp — <b>nothing is replayed from past seasons</b>. Formation probabilities are calibrated on 30 years of real IBTrACS events and the engine is backtested (see Verification).</span>
      </div>

      ${sec('fa-gauge-high', 'Risk dashboard', 'this pentad')}
      <div class="hz-tiles">
        ${tile('Cyclone', cycLevel, `${Math.round(cycP * 100)}%`, 'fa-hurricane')}
        ${tile('Heatwave', env.mhw.level, env.mhw.max > 0 ? `+${env.mhw.max.toFixed(1)}°C` : '—', 'fa-temperature-arrow-up')}
        ${tile('Bleaching', env.bleach.level, `${env.bleach.worst.hotspot >= 0 ? '+' : ''}${env.bleach.worst.hotspot.toFixed(1)}°C`, 'fa-disease')}
        ${tile('HAB/Bloom', env.hab.level, `${env.hab.ratio.toFixed(1)}×`, 'fa-bacteria')}
        ${tile('Hypoxia', env.omz.level, env.omz.topM ? `${env.omz.topM} m` : '—', 'fa-lungs')}
        ${tile('Rough seas', env.seas.level, env.seas.monsoon ? '2.5–4 m' : 'calm', 'fa-water')}
      </div>

      ${sec('fa-hurricane', 'Predicted systems', systems.length ? `engine forecast · +120 h` : 'none at this timestamp')}
      ${sysHTML}

      ${sec('fa-calendar-days', 'Formation probability through the year', 'calibrated · per pentad')}
      <div class="chart-block">
        <canvas class="chart-canvas" id="hz-risk-strip" style="cursor:pointer"></canvas>
        <div class="chart-hint"><i class="fa-solid fa-hand-pointer"></i>solid = calibrated P(formation) · dots = observed 30-yr rate · click to jump the timeline</div>
      </div>

      ${sec('fa-layer-group', 'Map layers')}
      <div class="hz-toggles">
        <button class="tog ${this.visible.cone ? 'on' : ''}" data-hz="cone"><span class="tog-swatch" style="--sw:#e0975f"></span><span class="tog-name">Forecast cone (backtested errors)</span><span class="tog-meta">+120 h</span></button>
        <button class="tog ${this.visible.ogp ? 'on' : ''}" data-hz="ogp"><span class="tog-swatch" style="--sw:#c46cc0"></span><span class="tog-name">Genesis potential field (OGP)</span><span class="tog-meta">0–1</span></button>
        <button class="tog ${this.visible.tchp ? 'on' : ''}" data-hz="tchp"><span class="tog-swatch" style="--sw:#c05138"></span><span class="tog-name">Cyclone heat potential</span><span class="tog-meta">kJ/cm²</span></button>
        <button class="tog ${this.visible.tracks ? 'on' : ''}" data-hz="tracks"><span class="tog-swatch" style="--sw:#d98a6a"></span><span class="tog-name">Historical best tracks — training data</span><span class="tog-meta">${this.storms.length} storms '19–24</span></button>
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

      ${sec('fa-vial-circle-check', 'Model verification', 'backtested against real events')}
      <details class="hz-details" ${this._btOpen ? 'open' : ''} id="hz-bt-details">
        <summary><i class="fa-solid fa-chevron-right hz-chev"></i> How good is this engine? Track, intensity &amp; genesis skill vs reality</summary>
        ${btHTML}
      </details>

      <div class="ana-actions">
        <button class="mini-btn" id="hz-exp"><i class="fa-solid fa-download"></i> Bulletin + verification JSON</button>
        ${systems.length ? '<button class="mini-btn" id="hz-fly"><i class="fa-solid fa-location-crosshairs"></i> Fly to system</button>' : ''}
      </div>
      <div class="note-box"><i class="fa-solid fa-satellite-dish"></i><b>How it works:</b> the engine reads the real ocean state at the selected timestamp, converts genesis potential into a formation probability calibrated on 30 years of real IBTrACS events, seeds predicted systems where that probability is meaningful, and integrates their track (persistence + leave-one-out steering climatology) and intensity (ocean-coupled SHIPS-lite fed by real TCHP/SST, DeMaria–Kaplan MPI cap). Every component is backtested against real storms — open Verification above to inspect the skill yourself.</div>`;

    if (systems.length) requestAnimationFrame(() => {
      const cv = document.getElementById('hz-fc-int');
      if (cv) drawForecastIntensity(cv, { past: [], fc: systems[0].track, verify: [] });
    });
    requestAnimationFrame(() => {
      const cv = document.getElementById('hz-risk-strip');
      if (!cv) return;
      const strip = annualRiskStrip();
      drawProbStrip(cv, strip.risk, strip.obs, idx);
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
    document.getElementById('hz-exp').onclick = () => {
      downloadJSON('varuna_hazard_bulletin.json', {
        issued: new Date().toISOString(),
        analysisPentad: idx + 1,
        analysisDate: timeOfStep(idx).toISOString().slice(0, 10),
        phase,
        riskDashboard: env,
        genesisOutlook: basins,
        predictedSystems: systems,
        advisories: this.computeAdvisories().map(a => ({ ...a, body: a.body.replace(/<[^>]+>/g, '') })),
        verification: { track: bt, genesis: gbt }
      });
      toast('Hazard bulletin + verification JSON downloaded', 'fa-download');
    };
    const fly = document.getElementById('hz-fly');
    if (fly) fly.onclick = () => {
      const s = systems[0].seed;
      this.actions.flyTo(s.lon, s.lat, 34);
    };
    if (refresh) body.scrollTop = keepScroll;
  }
};
