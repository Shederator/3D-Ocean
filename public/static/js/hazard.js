// ============================================================================
// VARUNA — Hazard & Prediction module (Disaster-Management theme)
//
//   · Cyclone tracks   : REAL IBTrACS v04r01 best tracks (MOCHA, BIPARJOY,
//                        MICHAUNG, REMAL, …) rendered in the 3D scene with
//                        IMD intensity colouring + a live forecast demo storm
//                        with a cone of uncertainty
//   · Genesis potential: TCHP (ρcp∫(T−26)dz), D26, SST-threshold map — the
//                        upper-ocean thermal energy a cyclone feeds on
//   · Marine heatwave  : SST-anomaly screening against the climatology
//   · Advisories       : auto-generated hazard bulletins (cyclone, MHW,
//                        upwelling/fishery, OMZ shoaling) for the current pentad
//
// Track data is real; the "forecast" is a physically-plausible demo that will
// be replaced by IMD/JTWC forecast feeds (same GeoJSON-ish schema).
// ============================================================================
import * as THREE from 'three';
import { TIME, tNorm, timeOfStep, sstF, fieldAnomaly, toWorld } from './ocean-model.js';
import { Bathy } from './bathy.js';
import { Scene } from './scene.js';
import { tchpAt, d26At, haversineKm } from './analysis.js';
import { drawStormIntensity } from './charts.js';
import { downloadJSON } from './export.js';
import { toast } from './ui.js';
import { makeCyclone } from './cyclone.js';

const fmtLL = (lon, lat) => `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon).toFixed(1)}°E`;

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

// ---------------------------------------------------------------------------
// Demo forecast storm — plausible BoB pre-monsoon system with forecast cone.
// Schema matches an IMD/JTWC forecast advisory so a real feed drops in.
// ---------------------------------------------------------------------------
function buildForecastStorm() {
  const t0 = timeOfStep(TIME.nowIndex);
  const mk = (h, lat, lon, wind, pres) => ({
    time: new Date(t0.getTime() + h * 3600e3).toISOString(),
    tau_h: h, lat, lon, wind_kt: wind, pres_mb: pres,
    cat: imdCat(wind).abbr, forecast: h > 0
  });
  return {
    sid: 'DEMO-BOB-01', name: 'ARNAV (forecast demo)', season: String(t0.getUTCFullYear()),
    basin: 'NI', subbasin: 'BB', demo: true,
    advisory: 'IMD-style forecast demonstration — replace with live RSMC New Delhi feed',
    track: [
      mk(-36, 8.6, 91.8, 25, 1002), mk(-24, 9.4, 91.0, 30, 1000), mk(-12, 10.3, 90.2, 38, 996),
      mk(0, 11.3, 89.3, 50, 990),   // analysis position
      mk(12, 12.4, 88.3, 62, 982), mk(24, 13.6, 87.2, 75, 972), mk(36, 14.9, 86.2, 88, 963),
      mk(48, 16.2, 85.3, 95, 958), mk(60, 17.4, 84.6, 82, 968), mk(72, 18.5, 84.1, 55, 986)
    ],
    coneRadiiKm: { 0: 0, 12: 45, 24: 75, 36: 105, 48: 140, 60: 180, 72: 220 }
  };
}

export const Hazard = {
  state: null, actions: null,
  group: null, coneGroup: null, tchpMesh: null,
  storms: [], forecast: null,
  visible: { tracks: false, cone: true, tchp: false },
  selectedStorm: null,
  _spin: [],

  async init(state, actions) {
    this.state = state;
    this.actions = actions;
    this.group = new THREE.Group();
    this.group.visible = false;
    Scene.scene.add(this.group);
    this.forecast = buildForecastStorm();
    try {
      const res = await fetch('/static/data/samples/ibtracs_ni_real_tracks.json');
      const j = await res.json();
      this.storms = j.storms.filter(s => s.track.length > 6);
    } catch { this.storms = []; }
    this.buildTracks();
    this.buildForecastVis();
    this.buildTCHP();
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
      // name label at peak intensity point
      let peak = s.track[0], best = 0;
      for (const p of s.track) if ((p.wind_kt || 0) > best) { best = p.wind_kt || 0; peak = p; }
      if (peak.lon > 40 && peak.lon < 110) {
        const c = imdCat(best);
        const [px, pz] = toWorld(peak.lon, peak.lat);
        // compact 3D storm at the lifetime-peak position, so a historical track
        // reads as a storm rather than a coloured polyline
        const cyc = makeCyclone({
          windKt: best, lat: peak.lat, color: c.color, detail: 'compact', scale: 0.5 });
        cyc.position.set(px, 0.5, pz);
        g.add(cyc);
        this._spin.push(cyc);
        // Two-line callout: NAME (year) over category · peak wind.
        // Collision priority scales with the storm's peak intensity, so when the
        // Bay of Bengal is crowded the screen keeps MOCHA/BIPARJOY and drops the
        // weaker systems rather than overprinting all seven into a pile.
        // Both lines share ONE world anchor and are separated in SCREEN space by
        // Scene.stackLabels — see the note there. Giving them their own world
        // positions is what made the two lines print through each other as the
        // camera pulled back.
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

  // ------------------------------------------------------- forecast + cone
  buildForecastVis() {
    const f = this.forecast;
    const g = new THREE.Group();
    // past (solid) and forecast (dashed) segments
    const past = f.track.filter(p => p.tau_h <= 0);
    const fut = f.track.filter(p => p.tau_h >= 0);
    const toV = p => { const [x, z] = toWorld(p.lon, p.lat); return new THREE.Vector3(x, 0.6, z); };
    const pastLine = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(past.map(toV)),
      new THREE.LineBasicMaterial({ color: 0xe0975f, transparent: true, opacity: 0.95 }));
    const futLine = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(fut.map(toV)),
      new THREE.LineDashedMaterial({ color: 0xd98a6a, dashSize: 0.5, gapSize: 0.3, transparent: true, opacity: 0.95 }));
    futLine.computeLineDistances();
    g.add(pastLine, futLine);

    // cone of uncertainty — union of circles at forecast taus
    const coneShape = [];
    const taus = Object.keys(f.coneRadiiKm).map(Number).sort((a, b) => a - b);
    const left = [], right = [];
    for (const tau of taus) {
      const p = fut.find(q => q.tau_h === tau);
      if (!p) continue;
      const rDeg = f.coneRadiiKm[tau] / 111;
      // direction of travel
      const nx = fut[Math.min(fut.length - 1, fut.indexOf(p) + 1)] || p;
      const pv = fut[Math.max(0, fut.indexOf(p) - 1)] || p;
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
      this.coneGroup = new THREE.Group();
      this.coneGroup.add(cone, edge);
      g.add(this.coneGroup);
    }

    // ---- storm centre: full 3D animated cyclone -----------------------------
    // Layered rain bands, a flaring eyewall funnel, CDO dome and differentially
    // rotating vortex streaks, all sized and organised by max sustained wind.
    const now = f.track.find(p => p.tau_h === 0);
    const [cx, cz] = toWorld(now.lon, now.lat);
    const cat = imdCat(now.wind_kt);
    const cyc = makeCyclone({ windKt: now.wind_kt, lat: now.lat, color: cat.color, detail: 'full', scale: 1.15 });
    cyc.position.set(cx, 0.55, cz);
    g.add(cyc);
    this._spin.push(cyc);
    this.liveCyclone = cyc;

    // RSMC-style stacked callout above the eye: name / category / wind+pressure
    const m = cyc.userData.metrics;
    const top = 0.55 + m.H * 1.25;
    // All three lines share ONE world anchor just above the cloud shield; the
    // leading between them is applied in SCREEN space by Scene.stackLabels, so
    // the block stays rigid at every zoom instead of splaying apart when you
    // close in and collapsing into itself when you pull back.
    const nameLbl = Scene.makeTextSprite(f.name.split(' ')[0].toUpperCase(), {
      size: 40, color: '#fff1e2', weight: 800, track: 4 });
    Scene.registerLabel(nameLbl, 8, 260, 1, 40, 400, 'live');
    const catLbl = Scene.makeTextSprite(`${cat.abbr} · ${cat.name}`, {
      size: 30, color: cat.css, weight: 700 });
    Scene.registerLabel(catLbl, 8, 150, 1, 34, 399, 'live');
    const wLbl = Scene.makeTextSprite(`${Math.round(now.wind_kt)} kt · ${now.pres_mb} hPa · ${fmtLL(now.lon, now.lat)}`, {
      size: 26, color: '#e6d3c2', weight: 600 });
    Scene.registerLabel(wLbl, 8, 90, 1, 26, 398, 'live');
    for (const l of [nameLbl, catLbl, wLbl]) l.position.set(cx, top + 0.05, cz);
    Scene.stackLabels([nameLbl, catLbl, wLbl]);
    // leader line from the callout stack down to the eye
    const leader = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(cx, 0.6, cz), new THREE.Vector3(cx, top - 0.15, cz)]),
      new THREE.LineBasicMaterial({ color: cat.color, transparent: true, opacity: 0.35 }));
    g.add(nameLbl, catLbl, wLbl, leader);

    // wind-radii callouts on the sea surface (gale / storm / hurricane force)
    const radii = [
      ['R34 gale 34 kt', m.R34, '#d9b48f'],
      ...(now.wind_kt >= 50 ? [['R50 storm 50 kt', m.R50, '#e0975f']] : []),
      ...(now.wind_kt >= 64 ? [['R64 hurricane 64 kt', m.R64, '#ffd9c0']] : [])
    ];
    for (const [txt, r, col] of radii) {
      const s = Scene.makeTextSprite(`${txt} · ${Math.round(r * 111)} km`, {
        size: 22, color: col, weight: 600 });
      s.position.set(cx + r * 0.71, 0.75, cz + r * 0.71);
      Scene.registerLabel(s, 10, 48, 1, 24, 30);
      g.add(s);
    }

    // ---- forecast positions: small cyclones along the forecast path ---------
    for (const p of fut) {
      if (p.tau_h === 0) continue;
      const [x, z] = toWorld(p.lon, p.lat);
      const pc = imdCat(p.wind_kt);
      const mini = makeCyclone({
        windKt: p.wind_kt, lat: p.lat, color: pc.color, detail: 'compact', scale: 0.34 });
      mini.position.set(x, 0.5, z);
      mini.userData.phase = p.tau_h * 0.07;        // desync so they don't pulse in lockstep
      g.add(mini);
      this._spin.push(mini);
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
    this.forecastGroup = g;
    this.group.add(g);
  },

  // ------------------------------------------------------- TCHP overlay
  buildTCHP() {
    const NX = 120, NY = 94;
    const geo = new THREE.PlaneGeometry(74, 58, 1, 1);
    geo.rotateX(-Math.PI / 2);
    this.tchpCanvas = document.createElement('canvas');
    this.tchpCanvas.width = NX; this.tchpCanvas.height = NY;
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
      const lat = 30 - (j / (NY - 1)) * 58;      // canvas top = north
      for (let i = 0; i < NX; i++) {
        const lon = 38 + (i / (NX - 1)) * 74;
        const o = (j * NX + i) * 4;
        const bd = Bathy.at(lon, lat);
        if (bd > -8) { img.data[o + 3] = 0; continue; }
        const tchp = tchpAt(lon, lat, tn, -bd);
        // ramp: 0 transparent → 50 amber → 100 orange → 150+ deep red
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

  // ------------------------------------------------------- toggles
  setEnabled(on) {
    this.group.visible = on;
    if (on) {
      if (this.visible.tchp) this.paintTCHP();
      this.applyLayerVisibility();
    }
  },
  setLayer(layer, on) {
    this.visible[layer] = on;
    this.applyLayerVisibility();
    if (layer === 'tchp' && on) this.paintTCHP();
  },
  applyLayerVisibility() {
    for (const s of this.storms) if (s._group) s._group.visible = this.visible.tracks;
    if (this.coneGroup) this.coneGroup.visible = this.visible.cone;
    if (this.tchpMesh) this.tchpMesh.visible = this.visible.tchp;
  },
  onTimeChange() {
    if (this.group.visible && this.visible.tchp) this.paintTCHP();
  },
  update(elapsed) {
    // only animate while the hazard theme is on screen — the vortex-streak
    // buffers are per-frame writes and there is no point paying for them hidden
    if (!this.group || !this.group.visible) return;
    for (const c of this._spin) {
      if (!c.userData.tick) continue;
      let vis = true;
      for (let o = c; o; o = o.parent) if (!o.visible) { vis = false; break; }
      if (vis) c.userData.tick(elapsed + (c.userData.phase || 0));
    }
  },

  // ------------------------------------------------------- advisories engine
  computeAdvisories() {
    const tn = tNorm(this.state.timeIdx);
    const month = timeOfStep(this.state.timeIdx).getUTCMonth();
    const out = [];

    // 1. Active cyclone (demo forecast)
    const now = this.forecast.track.find(p => p.tau_h === 0);
    const peak = this.forecast.track.reduce((a, b) => (b.wind_kt > a.wind_kt ? b : a));
    const land = this.forecast.track[this.forecast.track.length - 1];
    out.push({
      level: 'severe', icon: 'fa-hurricane',
      title: `Cyclonic system ${this.forecast.name.split(' ')[0]} — ${imdCat(now.wind_kt).name}`,
      body: `Centre near <b>${fmtLL(now.lon, now.lat)}</b>, winds ${now.wind_kt} kt (${Math.round(now.wind_kt * 1.852)} km/h), ${now.pres_mb} hPa. Forecast to intensify to <b>${imdCat(peak.wind_kt).abbr} (${peak.wind_kt} kt)</b> within ${peak.tau_h} h, tracking NW toward <b>${fmtLL(land.lon, land.lat)}</b> (north Andhra/Odisha coast).`,
      action: 'Fishermen advised not to venture into the central & north Bay of Bengal. Port warnings hoisted.'
    });

    // 2. Genesis potential from TCHP over the two basins
    const basins = [
      { name: 'Bay of Bengal', lon0: 82, lon1: 96, lat0: 6, lat1: 19 },
      { name: 'Arabian Sea', lon0: 58, lon1: 74, lat0: 6, lat1: 21 }
    ];
    for (const b of basins) {
      let s = 0, c = 0, hi = 0;
      for (let j = 0; j <= 5; j++) for (let i = 0; i <= 5; i++) {
        const lon = b.lon0 + (b.lon1 - b.lon0) * i / 5, lat = b.lat0 + (b.lat1 - b.lat0) * j / 5;
        const bd = Bathy.at(lon, lat);
        if (bd > -60) continue;
        const t = tchpAt(lon, lat, tn, -bd);
        s += t; c++; if (t > hi) hi = t;
      }
      const mean = c ? s / c : 0;
      const seasonOK = (month >= 3 && month <= 5) || (month >= 9 && month <= 11);
      const level = mean > 70 && seasonOK ? 'warn' : mean > 50 ? 'watch' : 'info';
      out.push({
        level, icon: 'fa-fire-flame-curved',
        title: `${b.name} — cyclone heat potential ${mean > 70 ? 'HIGH' : mean > 50 ? 'ELEVATED' : 'MODERATE'}`,
        body: `Basin-mean TCHP <b>${mean.toFixed(0)} kJ/cm²</b> (peak ${hi.toFixed(0)}). ${mean > 70 ? 'Upper ocean can sustain rapid intensification if a system forms.' : mean > 50 ? 'Sufficient thermal energy for storm maintenance.' : 'Limited deep warm layer this pentad.'} ${seasonOK ? 'Within a climatological cyclone season window.' : 'Outside the main cyclone seasons.'}`,
        action: mean > 70 ? 'Monitor genesis parameters; pre-position observation assets.' : 'Routine monitoring.'
      });
    }

    // 3. Marine heatwave screening (SST anomaly)
    let mhwMax = 0, mhwLoc = null, mhwN = 0, tot = 0;
    for (let la = -20; la <= 24; la += 3.2) for (let lo = 44; lo <= 104; lo += 3.2) {
      if (Bathy.at(lo, la) > -30) continue;
      tot++;
      const a = fieldAnomaly('temp', lo, la, 2, tn, Bathy.at(lo, la));
      if (a > 1.0) { mhwN++; if (a > mhwMax) { mhwMax = a; mhwLoc = [lo, la]; } }
    }
    const mhwPct = tot ? Math.round(mhwN / tot * 100) : 0;
    out.push({
      level: mhwMax > 2 ? 'warn' : mhwMax > 1.3 ? 'watch' : 'info',
      icon: 'fa-temperature-arrow-up',
      title: `Marine heatwave screening — ${mhwPct}% of domain > +1 °C`,
      body: mhwLoc
        ? `Strongest surface warm anomaly <b>+${mhwMax.toFixed(1)} °C</b> near <b>${fmtLL(mhwLoc[0], mhwLoc[1])}</b>. ${mhwMax > 2 ? 'Category-II MHW conditions likely — coral bleaching risk elevated.' : 'Within moderate anomaly range.'}`
        : 'No significant warm anomalies this pentad.',
      action: mhwMax > 2 ? 'Issue bleaching alert for reef systems (Lakshadweep, Gulf of Mannar, Andaman).' : 'No action required.'
    });

    // 4. Upwelling / fishery advisory (SW monsoon)
    const somaliSST = sstF(52, 9, tn), openSST = sstF(65, 8, tn);
    const upwStrength = openSST - somaliSST;
    if (upwStrength > 1.5) {
      out.push({
        level: 'info', icon: 'fa-fish',
        title: 'Active upwelling — Somali & west-coast PFZ favourable',
        body: `Coastal SST depression of <b>${upwStrength.toFixed(1)} °C</b> versus the open ocean indicates active nutrient upwelling. Chlorophyll blooms along Somalia/Oman and the Kerala shelf mark productive potential fishing zones.`,
        action: 'PFZ advisories updated — expect elevated catch along upwelling fronts.'
      });
    }

    // 5. High-wave / swell surge in the SW monsoon
    if (month >= 5 && month <= 8) {
      out.push({
        level: 'watch', icon: 'fa-water',
        title: 'SW-monsoon swell — rough seas, west coast of India',
        body: 'Persistent monsoon winds over the western Arabian Sea drive <b>2.5–4 m significant wave heights</b> toward the Kerala–Karnataka coast. Swell-surge (kallakkadal-type) episodes possible at the coast.',
        action: 'Small craft warned; beach advisories in effect for the SW coast.'
      });
    }

    return out;
  },

  // ------------------------------------------------------- panel
  renderPanel() {
    const panel = document.getElementById('hazard-panel');
    document.getElementById('stats-panel').classList.remove('open');
    document.getElementById('inspector').classList.remove('open');
    document.getElementById('analysis-panel').classList.remove('open');
    panel.classList.add('open');
    const body = document.getElementById('hz-body');
    const adv = this.computeAdvisories();
    const LVL = { severe: ['SEVERE', '#c05138'], warn: ['WARNING', '#d98a6a'], watch: ['WATCH', '#d4bc5c'], info: ['ADVISORY', '#7fa8cc'] };

    body.innerHTML = `
      <div class="hz-toggles">
        <button class="tog ${this.visible.tracks ? 'on' : ''}" data-hz="tracks"><span class="tog-swatch" style="--sw:#d98a6a"></span><span class="tog-name">Best tracks (IBTrACS)</span><span class="tog-meta">${this.storms.length} real</span></button>
        <button class="tog ${this.visible.cone ? 'on' : ''}" data-hz="cone"><span class="tog-swatch" style="--sw:#e0975f"></span><span class="tog-name">Forecast cone</span><span class="tog-meta">+72 h</span></button>
        <button class="tog ${this.visible.tchp ? 'on' : ''}" data-hz="tchp"><span class="tog-swatch" style="--sw:#c05138"></span><span class="tog-name">Cyclone heat potential</span><span class="tog-meta">kJ/cm²</span></button>
      </div>

      <div class="chart-block" style="margin-top:12px">
        <div class="chart-title">Forecast intensity — ${this.forecast.name.split(' ')[0]} <span class="lgd"><span><i style="background:#e0975f"></i>Vmax</span></span></div>
        <canvas class="chart-canvas" id="hz-intensity"></canvas>
      </div>

      <div class="chart-title" style="margin:2px 0 8px">Active advisories · pentad ${this.state.timeIdx + 1}/73</div>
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

      <div class="chart-title" style="margin:14px 0 8px">Historical storms in view (real IBTrACS)</div>
      <div class="hz-storm-list">
        ${this.storms.map(s => {
          const peak = s.track.reduce((a, b) => ((b.wind_kt || 0) > (a.wind_kt || 0) ? b : a), s.track[0]);
          const c = imdCat(peak.wind_kt);
          return `<button class="hz-storm" data-sid="${s.sid}">
            <span class="hz-dot" style="--c:${c.css}"></span>
            <span class="hz-sname">${s.name}</span>
            <span class="hz-smeta">${s.season} · ${c.abbr} · ${Math.round(peak.wind_kt || 0)} kt</span>
          </button>`;
        }).join('')}
      </div>
      <div class="ana-actions">
        <button class="mini-btn" id="hz-exp"><i class="fa-solid fa-download"></i> Advisories JSON</button>
        <button class="mini-btn" id="hz-fly"><i class="fa-solid fa-location-crosshairs"></i> Fly to storm</button>
      </div>
      <div class="note-box"><i class="fa-solid fa-satellite-dish"></i>Tracks are <b>real IBTrACS v04r01 best-track data</b> (NOAA NCEI). The forecast storm & cone demonstrate the advisory pipeline; in production they bind to the <b>RSMC New Delhi / IMD bulletin feed</b> with the same schema.</div>`;

    requestAnimationFrame(() =>
      drawStormIntensity(document.getElementById('hz-intensity'), this.forecast.track));

    body.querySelector('.hz-toggles').addEventListener('click', e => {
      const t = e.target.closest('.tog'); if (!t) return;
      t.classList.toggle('on');
      this.setLayer(t.dataset.hz, t.classList.contains('on'));
    });
    body.querySelectorAll('.hz-storm').forEach(b => b.onclick = () => {
      const s = this.storms.find(x => x.sid === b.dataset.sid);
      if (!s) return;
      if (!this.visible.tracks) { this.setLayer('tracks', true); body.querySelector('[data-hz="tracks"]')?.classList.add('on'); }
      const mid = s.track[Math.floor(s.track.length / 2)];
      this.actions.flyTo(Math.min(108, Math.max(42, mid.lon)), Math.min(27, Math.max(-25, mid.lat)), 42);
      toast(`Cyclone ${s.name} (${s.season}) — real IBTrACS track`, 'fa-hurricane');
    });
    document.getElementById('hz-exp').onclick = () => {
      downloadJSON('varuna_advisories.json', {
        issued: new Date().toISOString(),
        analysisPentad: this.state.timeIdx + 1,
        analysisDate: timeOfStep(this.state.timeIdx).toISOString().slice(0, 10),
        advisories: this.computeAdvisories().map(a => ({ ...a, body: a.body.replace(/<[^>]+>/g, '') })),
        forecastStorm: this.forecast
      });
      toast('Advisory bulletin JSON downloaded', 'fa-download');
    };
    document.getElementById('hz-fly').onclick = () => {
      const now = this.forecast.track.find(p => p.tau_h === 0);
      this.actions.flyTo(now.lon, now.lat, 34);
    };
  }
};

// The old flat rotating spiral sprite lived here; storms are now real 3D
// systems built by ./cyclone.js (makeCyclone).
