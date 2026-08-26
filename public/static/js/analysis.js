// ============================================================================
// VARUNA — Analysis tools (PS requirement: "Analysis tools — Point analysis,
// Transect / vertical section, Area statistics")
//
//   · Point analysis : click any ocean point → full water-column interrogation
//                      (variable profile, annual cycle, MLD/thermocline/TCHP,
//                      all-variable table) + CSV export
//   · Transect       : click A then B anywhere → live 3D curtain along the
//                      custom line + 2D section chart + CSV export
//   · Area statistics: drag two corners → region mean/min/max/σ, histogram,
//                      annual cycle of the area mean + CSV export
//
// All numbers come from the same model API (fieldSampleJS) that will be backed
// by the NetCDF/OPeNDAP service in production — zero UI change on swap.
// ============================================================================
import * as THREE from 'three';
import {
  VARIABLES, VAR_INDEX, TIME, MONTHS, tNorm, timeOfStep,
  fieldSampleJS, tempF, salF, mldF, toWorld
} from './ocean-model.js';
import { Bathy } from './bathy.js';
import { Scene } from './scene.js';
import {
  drawProfile, drawTimeSeries, drawHistogram, drawSection2D,
  drawAlongTrack, bindSectionHover
} from './charts.js';
import { downloadCSV, downloadCanvasPNG } from './export.js';
import { toast } from './ui.js';

const R_EARTH = 6371;
const rad = d => d * Math.PI / 180;
export function haversineKm(lon1, lat1, lon2, lat2) {
  const dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.sqrt(a));
}
const fmtLL = (lon, lat) => `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(2)}°E`;

/** Tropical Cyclone Heat Potential (kJ/cm²): ρcp ∫(T−26)dz for T>26 °C */
export function tchpAt(lon, lat, tn, floor) {
  let sum = 0;
  const dz = 10, dmax = Math.min(300, floor);
  for (let d = 5; d <= dmax; d += dz) {
    const T = tempF(lon, lat, d, tn);
    if (T <= 26) break;
    sum += (T - 26) * dz;
  }
  return 0.41 * sum;      // kJ/cm² (ρcp ≈ 4.1 MJ m⁻³ K⁻¹)
}

/** Depth of the 26 °C isotherm (m) — cyclone intensity diagnostic */
export function d26At(lon, lat, tn, floor) {
  if (tempF(lon, lat, 2, tn) <= 26) return 0;
  let lo = 2, hi = Math.min(400, floor);
  if (tempF(lon, lat, hi, tn) > 26) return hi;
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) / 2;
    if (tempF(lon, lat, mid, tn) > 26) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Thermocline depth = max |dT/dz| in the column */
function thermoclineAt(lon, lat, tn, floor) {
  let bestG = 0, tcd = 0, prev = tempF(lon, lat, 2, tn);
  for (let d = 12; d <= Math.min(600, floor); d += 10) {
    const T = tempF(lon, lat, d, tn);
    const g = Math.abs((T - prev) / 10);
    if (g > bestG) { bestG = g; tcd = d - 5; }
    prev = T;
  }
  return Math.round(tcd);
}

export const Analysis = {
  mode: null,                    // 'point' | 'transect' | 'area' | null
  state: null, actions: null,
  group: null,
  pendingA: null,                // first click of transect / area
  point: null, transect: null, area: null,

  init(state, actions) {
    this.state = state;
    this.actions = actions;
    this.group = new THREE.Group();
    Scene.scene.add(this.group);
  },

  setMode(mode) {
    this.mode = this.mode === mode ? null : mode;
    this.pendingA = null;
    document.querySelectorAll('#ana-row .mode-btn').forEach(b =>
      b.classList.toggle('active', b.dataset.ana === this.mode));
    const hint = document.getElementById('ana-hint');
    const canvas = document.getElementById('gl');
    if (this.mode) {
      canvas.classList.add('analysis-cursor');
      hint.textContent = this.mode === 'point'
        ? 'Click any ocean point to interrogate the water column.'
        : this.mode === 'transect'
          ? 'Click start point A, then end point B, anywhere in the ocean.'
          : 'Click two opposite corners of the region box.';
      hint.classList.add('on');
      toast(this.mode === 'point' ? 'Point analysis armed — click the ocean'
        : this.mode === 'transect' ? 'Transect tool armed — click A, then B'
        : 'Area tool armed — click two corners', 'fa-crosshairs');
    } else {
      canvas.classList.remove('analysis-cursor');
      hint.classList.remove('on');
    }
    return this.mode;
  },

  clearAll() {
    this.group.clear();
    this.point = this.transect = this.area = null;
    this.pendingA = null;
    document.getElementById('analysis-panel')?.classList.remove('open');
  },

  /** Returns true if the click was consumed by an analysis tool */
  handleClick(lon, lat) {
    if (!this.mode) return false;
    if (!Bathy.isOcean(lon, lat)) { toast('That point is on land — click the ocean', 'fa-triangle-exclamation'); return true; }
    if (this.mode === 'point') {
      this.point = { lon, lat };
      this.drawPointMarker();
      this.renderPointPanel();
    } else if (this.mode === 'transect') {
      if (!this.pendingA) {
        this.pendingA = { lon, lat };
        this.drawPending();
        toast('Point A set — click point B', 'fa-location-dot');
      } else {
        this.transect = { A: [this.pendingA.lon, this.pendingA.lat], B: [lon, lat] };
        this.pendingA = null;
        this.drawTransect();
        this.actions.setCustomSection(this.transect.A, this.transect.B);
        this.renderTransectPanel();
      }
    } else if (this.mode === 'area') {
      if (!this.pendingA) {
        this.pendingA = { lon, lat };
        this.drawPending();
        toast('Corner 1 set — click the opposite corner', 'fa-vector-square');
      } else {
        const lon0 = Math.min(this.pendingA.lon, lon), lon1 = Math.max(this.pendingA.lon, lon);
        const lat0 = Math.min(this.pendingA.lat, lat), lat1 = Math.max(this.pendingA.lat, lat);
        if (lon1 - lon0 < 0.5 || lat1 - lat0 < 0.5) { toast('Region too small — drag a larger box', 'fa-triangle-exclamation'); return true; }
        this.area = { lon0, lon1, lat0, lat1 };
        this.pendingA = null;
        this.drawArea();
        this.renderAreaPanel();
      }
    }
    return true;
  },

  // ------------------------------------------------------------ 3D overlays
  drawPending() {
    this.group.clear();
    const [x, z] = toWorld(this.pendingA.lon, this.pendingA.lat);
    const pin = new THREE.Mesh(new THREE.SphereGeometry(0.28, 12, 8),
      new THREE.MeshBasicMaterial({ color: 0x6bd4dd }));
    pin.position.set(x, 0.35, z);
    this.group.add(pin);
  },

  drawPointMarker() {
    this.group.clear();
    const { lon, lat } = this.point;
    const [x, z] = toWorld(lon, lat);
    const floor = Bathy.oceanDepth(lon, lat);
    const ve = Scene.ve;
    // surface pin
    const pin = new THREE.Mesh(new THREE.ConeGeometry(0.26, 0.8, 10),
      new THREE.MeshBasicMaterial({ color: 0x6bd4dd }));
    pin.rotation.x = Math.PI;
    pin.position.set(x, 0.55, z);
    // column line to the seafloor
    const lineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(x, 0.1, z), new THREE.Vector3(x, -(floor / 1000) * ve, z)]);
    const line = new THREE.Line(lineGeo, new THREE.LineDashedMaterial({
      color: 0x6bd4dd, dashSize: 0.3, gapSize: 0.2, transparent: true, opacity: 0.9 }));
    line.computeLineDistances();
    // rings
    const ringGeo = new THREE.RingGeometry(0.5, 0.56, 36); ringGeo.rotateX(-Math.PI / 2);
    const ring = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({
      color: 0x6bd4dd, transparent: true, opacity: 0.8, side: THREE.DoubleSide, depthWrite: false }));
    ring.position.set(x, 0.05, z);
    this.group.add(pin, line, ring);
  },

  drawTransect() {
    this.group.clear();
    const { A, B } = this.transect;
    const [ax, az] = toWorld(A[0], A[1]);
    const [bx, bz] = toWorld(B[0], B[1]);
    const lineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(ax, 0.3, az), new THREE.Vector3(bx, 0.3, bz)]);
    const line = new THREE.Line(lineGeo, new THREE.LineBasicMaterial({
      color: 0x6bd4dd, transparent: true, opacity: 0.95 }));
    this.group.add(line);
    // endpoint pins + A/B labels so the section chart maps to the scene
    for (const [x, z, tag] of [[ax, az, 'A'], [bx, bz, 'B']]) {
      const pin = new THREE.Mesh(new THREE.SphereGeometry(0.22, 12, 8),
        new THREE.MeshBasicMaterial({ color: 0x6bd4dd }));
      pin.position.set(x, 0.32, z);
      this.group.add(pin);
      if (Scene.makeTextSprite) {
        const lbl = Scene.makeTextSprite(tag, {
          size: 34, color: '#9fe7ee', weight: 800, bg: 'rgba(11,14,20,0.85)' });
        lbl.position.set(x, 1.35, z);
        this.group.add(lbl);
      }
    }
    // direction ticks along the line every ~1/6 of its length
    for (let i = 1; i < 6; i++) {
      const s = i / 6;
      const t = new THREE.Mesh(new THREE.SphereGeometry(0.09, 8, 6),
        new THREE.MeshBasicMaterial({ color: 0x3fb8c4, transparent: true, opacity: 0.75 }));
      t.position.set(ax + (bx - ax) * s, 0.3, az + (bz - az) * s);
      this.group.add(t);
    }
  },

  drawArea() {
    this.group.clear();
    const { lon0, lon1, lat0, lat1 } = this.area;
    const [x0, z0] = toWorld(lon0, lat0);
    const [x1, z1] = toWorld(lon1, lat1);
    const y = 0.28;
    const outlineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(x0, y, z0), new THREE.Vector3(x1, y, z0),
      new THREE.Vector3(x1, y, z1), new THREE.Vector3(x0, y, z1),
      new THREE.Vector3(x0, y, z0)]);
    const outline = new THREE.Line(outlineGeo, new THREE.LineBasicMaterial({
      color: 0x6bd4dd, transparent: true, opacity: 0.95 }));
    const fillGeo = new THREE.PlaneGeometry(Math.abs(x1 - x0), Math.abs(z1 - z0));
    fillGeo.rotateX(-Math.PI / 2);
    const fill = new THREE.Mesh(fillGeo, new THREE.MeshBasicMaterial({
      color: 0x3fb8c4, transparent: true, opacity: 0.10, side: THREE.DoubleSide, depthWrite: false }));
    fill.position.set((x0 + x1) / 2, y - 0.04, (z0 + z1) / 2);
    // corner posts
    for (const [cx, cz] of [[x0, z0], [x1, z0], [x1, z1], [x0, z1]]) {
      const post = new THREE.Mesh(new THREE.SphereGeometry(0.18, 8, 6),
        new THREE.MeshBasicMaterial({ color: 0x6bd4dd }));
      post.position.set(cx, y, cz);
      this.group.add(post);
    }
    this.group.add(outline, fill);
  },

  // -------------------------------------------------------------- panels
  openPanel(title) {
    document.getElementById('stats-panel').classList.remove('open');
    document.getElementById('btn-stats').classList.remove('active');
    document.getElementById('inspector').classList.remove('open');
    document.getElementById('hazard-panel')?.classList.remove('open');
    const p = document.getElementById('analysis-panel');
    document.getElementById('ana-title').textContent = title;
    p.classList.add('open');
    return document.getElementById('ana-body');
  },

  /** re-render the open panel (called when time / variable / depth changes) */
  refresh() {
    const p = document.getElementById('analysis-panel');
    if (!p || !p.classList.contains('open')) return;
    if (this.point) this.renderPointPanel();
    else if (this.transect) this.renderTransectPanel();
    else if (this.area) this.renderAreaPanel();
  },

  // ----- POINT --------------------------------------------------------------
  renderPointPanel() {
    const { state } = this;
    const { lon, lat } = this.point;
    const v = VARIABLES[VAR_INDEX[state.varId]];
    const tn = tNorm(state.timeIdx);
    const floor = Bathy.oceanDepth(lon, lat);
    const bd = Bathy.at(lon, lat);

    // vertical profile of the active variable
    const dmax = Math.min(2000, floor);
    const prof = [];
    for (let d = 2; d <= dmax; d += Math.max(8, dmax / 90)) {
      prof.push([fieldSampleJS(state.varId, lon, lat, d, tn, bd, state.anomaly), d]);
    }
    // annual cycle at current depth
    const series = [];
    const dHere = Math.min(state.depth, Math.max(2, floor - 5));
    for (let i = 0; i < TIME.steps; i++) {
      series.push(fieldSampleJS(state.varId, lon, lat, dHere, tNorm(i), bd, state.anomaly));
    }
    const mld = Math.round(mldF(lon, lat, tn));
    const tcd = thermoclineAt(lon, lat, tn, floor);
    const tchp = tchpAt(lon, lat, tn, floor);
    const d26 = Math.round(d26At(lon, lat, tn, floor));

    const allVars = VARIABLES.map(vv => {
      const val = fieldSampleJS(vv.id, lon, lat, dHere, tn, bd, false);
      return `<tr><td>${vv.name}</td><td>${vv.fmt(val)} ${vv.unit}</td></tr>`;
    }).join('');

    const body = this.openPanel('Point analysis');
    body.innerHTML = `
      <div class="insp-kv">
        <div class="kv"><div class="k">Position</div><div class="v">${fmtLL(lon, lat)}</div></div>
        <div class="kv"><div class="k">Seafloor</div><div class="v">${Math.round(floor).toLocaleString()} <small>m</small></div></div>
      </div>
      <div class="stat-strip">
        <div class="stat-cell"><div class="sv">${mld}<small>m</small></div><div class="sk">MLD</div></div>
        <div class="stat-cell"><div class="sv">${tcd}<small>m</small></div><div class="sk">Thermocline</div></div>
        <div class="stat-cell"><div class="sv">${tchp.toFixed(0)}<small>kJ/cm²</small></div><div class="sk">TCHP</div></div>
      </div>
      <div class="chart-block">
        <div class="chart-title">${v.short} profile — full column <span class="lgd"><span><i style="background:${v.color}"></i>model</span></span></div>
        <canvas class="chart-canvas" id="ana-prof"></canvas>
      </div>
      <div class="chart-block">
        <div class="chart-title">Annual cycle @ ${Math.round(dHere)} m</div>
        <canvas class="chart-canvas" id="ana-series"></canvas>
      </div>
      <div class="chart-title" style="margin-bottom:6px">All variables @ ${Math.round(dHere)} m · ${MONTHS[timeOfStep(state.timeIdx).getUTCMonth()]}</div>
      <table class="meta-table">${allVars}
        <tr><td>26 °C isotherm depth</td><td>${d26} m</td></tr>
      </table>
      <div class="ana-actions">
        <button class="mini-btn" id="ana-exp-prof"><i class="fa-solid fa-download"></i> Profile CSV</button>
        <button class="mini-btn" id="ana-exp-series"><i class="fa-solid fa-download"></i> Series CSV</button>
        <button class="mini-btn" id="ana-exp-ppng"><i class="fa-solid fa-image"></i> PNG</button>
      </div>
      <div class="note-box"><i class="fa-solid fa-crosshairs"></i>In production this query hits the <b>OPeNDAP point-extraction endpoint</b> (<code>/api/point?lon&lat&var</code>) against the NetCDF archive — same response schema.</div>`;

    requestAnimationFrame(() => {
      drawProfile(document.getElementById('ana-prof'),
        [{ data: prof, color: v.color, width: 2.2 }],
        { xlabel: v.unit, dmax, annotations: [
          { depth: mld, label: 'MLD', color: 'rgba(127,168,204,0.85)' },
          { depth: tcd, label: 'thermocline', color: 'rgba(212,188,92,0.85)' }] });
      drawTimeSeries(document.getElementById('ana-series'), series,
        { color: v.color, unit: v.unit, marker: state.timeIdx, fmt: v.fmt });
    });

    document.getElementById('ana-exp-prof').onclick = () => {
      const rows = [];
      for (let d = 2; d <= dmax; d += Math.max(8, dmax / 90)) {
        rows.push([d.toFixed(0),
          tempF(lon, lat, d, tn).toFixed(3), salF(lon, lat, d, tn).toFixed(3),
          fieldSampleJS('speed', lon, lat, d, tn, bd, false).toFixed(3),
          fieldSampleJS('chl', lon, lat, d, tn, bd, false).toFixed(4),
          fieldSampleJS('oxy', lon, lat, d, tn, bd, false).toFixed(1)]);
      }
      downloadCSV(`varuna_point_${lat.toFixed(2)}N_${lon.toFixed(2)}E.csv`,
        ['depth_m', 'temp_degC', 'sal_psu', 'speed_ms', 'chl_mgm3', 'oxy_umolkg'], rows,
        [`VARUNA point extraction`, `position: ${fmtLL(lon, lat)}`, `pentad: ${state.timeIdx + 1}/73 (${timeOfStep(state.timeIdx).toISOString().slice(0, 10)})`, `source: WOA23 / GODAS / MODIS-Uitz real climatology atlases`]);
      toast('Profile CSV downloaded', 'fa-download');
    };
    document.getElementById('ana-exp-series').onclick = () => {
      const rows = series.map((val, i) => [timeOfStep(i).toISOString().slice(0, 10), val.toFixed(4)]);
      downloadCSV(`varuna_series_${state.varId}_${lat.toFixed(2)}N_${lon.toFixed(2)}E.csv`,
        ['pentad_start', `${state.varId}_${v.unit.replace(/[^a-zA-Z0-9]/g, '')}`], rows,
        [`VARUNA annual cycle`, `position: ${fmtLL(lon, lat)}`, `depth: ${Math.round(dHere)} m`]);
      toast('Time-series CSV downloaded', 'fa-download');
    };
    document.getElementById('ana-exp-ppng').onclick = () => {
      downloadCanvasPNG(document.getElementById('ana-prof'),
        `varuna_profile_${state.varId}_${lat.toFixed(2)}N_${lon.toFixed(2)}E.png`,
        `${v.name} profile · ${fmtLL(lon, lat)} · pentad ${state.timeIdx + 1}/73`);
      toast('Profile PNG downloaded', 'fa-image');
    };
  },

  // ----- TRANSECT -------------------------------------------------------------
  renderTransectPanel() {
    const { state } = this;
    const { A, B } = this.transect;
    const v = VARIABLES[VAR_INDEX[state.varId]];
    const tn = tNorm(state.timeIdx);
    const km = haversineKm(A[0], A[1], B[0], B[1]);
    // max depth along the line (for chart scaling)
    let dmax = 100;
    for (let i = 0; i <= 40; i++) {
      const s = i / 40;
      dmax = Math.max(dmax, Bathy.oceanDepth(A[0] + (B[0] - A[0]) * s, A[1] + (B[1] - A[1]) * s));
    }
    dmax = Math.min(3000, Math.ceil(dmax / 250) * 250);

    const body = this.openPanel('Transect / vertical section');
    body.innerHTML = `
      <div class="insp-kv">
        <div class="kv"><div class="k">A → B</div><div class="v" style="font-size:10.5px">${fmtLL(A[0], A[1])} → ${fmtLL(B[0], B[1])}</div></div>
        <div class="kv"><div class="k">Length</div><div class="v">${Math.round(km).toLocaleString()} <small>km</small></div></div>
      </div>
      <div class="chart-block">
        <div class="chart-title">${v.name} section <span class="lgd" id="ana-sec-range"></span></div>
        <canvas class="chart-canvas hoverable" id="ana-section"></canvas>
        <div class="chart-hint"><i class="fa-solid fa-arrow-pointer"></i> hover the section for distance · depth · value</div>
      </div>
      <div class="chart-block">
        <div class="chart-title">Surface ${v.short} along track <span class="lgd"><span><i style="background:${v.color}"></i>2 m</span></span></div>
        <canvas class="chart-canvas" id="ana-surf"></canvas>
      </div>
      <div class="chart-block">
        <div class="chart-title">Seafloor along track</div>
        <canvas class="chart-canvas" id="ana-floor"></canvas>
      </div>
      <div class="ana-actions">
        <button class="mini-btn" id="ana-exp-sec"><i class="fa-solid fa-download"></i> Section CSV</button>
        <button class="mini-btn" id="ana-exp-png"><i class="fa-solid fa-image"></i> PNG</button>
        <button class="mini-btn" id="ana-swap"><i class="fa-solid fa-right-left"></i> Swap A↔B</button>
      </div>
      <div class="note-box"><i class="fa-solid fa-scissors"></i>The 3D curtain in the scene follows this exact line. Section grids map to a <b>WCS <code>GetCoverage</code> trajectory subset</b> in the production backend.</div>`;

    const bd = (lon, lat) => Bathy.at(lon, lat);
    requestAnimationFrame(() => {
      const secCanvas = document.getElementById('ana-section');
      const info = drawSection2D(secCanvas, {
        A, B, dmax, lengthKm: km,
        sample: (lon, lat, d) => {
          if (bd(lon, lat) > -d - 2 || bd(lon, lat) > -4) return null;
          return fieldSampleJS(state.varId, lon, lat, d, tn, bd(lon, lat), state.anomaly);
        },
        cmap: t => state.cmapAt(t)
      });
      document.getElementById('ana-sec-range').innerHTML =
        `<span>${v.fmt(info.vmin)} – ${v.fmt(info.vmax)} ${v.unit}</span>`;
      bindSectionHover(secCanvas, info.geom, { fmt: v.fmt, unit: v.unit });
      // surface value + seafloor depth along the track
      const surf = [], floor = [];
      for (let i = 0; i <= 96; i++) {
        const s = i / 96;
        const lon = A[0] + (B[0] - A[0]) * s, lat = A[1] + (B[1] - A[1]) * s;
        const b = bd(lon, lat);
        surf.push(b < -4 ? fieldSampleJS(state.varId, lon, lat, 2, tn, b, state.anomaly) : NaN);
        floor.push(b < -2 ? b : NaN);
      }
      drawAlongTrack(document.getElementById('ana-surf'), surf,
        { color: v.color, fmt: v.fmt, km, unit: v.unit });
      drawAlongTrack(document.getElementById('ana-floor'), floor,
        { color: '#7fa8cc', fmt: x => (Math.abs(x) >= 1000 ? (Math.abs(x) / 1000).toFixed(1) + 'k' : String(Math.round(Math.abs(x)))), km, height: 76, unit: 'm' });
    });

    document.getElementById('ana-exp-png').onclick = () => {
      downloadCanvasPNG(document.getElementById('ana-section'),
        `varuna_section_${state.varId}.png`,
        `${v.name} section · ${fmtLL(A[0], A[1])} → ${fmtLL(B[0], B[1])} · ${Math.round(km)} km · pentad ${state.timeIdx + 1}/73`);
      toast('Section PNG downloaded', 'fa-image');
    };
    document.getElementById('ana-exp-sec').onclick = () => {
      const rows = [];
      const NXe = 60, NZe = 30;
      for (let i = 0; i <= NXe; i++) {
        const s = i / NXe;
        const lon = A[0] + (B[0] - A[0]) * s, lat = A[1] + (B[1] - A[1]) * s;
        for (let k = 0; k <= NZe; k++) {
          const d = (k / NZe) * dmax;
          const b = bd(lon, lat);
          if (b > -d - 2) continue;
          rows.push([(s * km).toFixed(1), lon.toFixed(3), lat.toFixed(3), d.toFixed(0),
            fieldSampleJS(state.varId, lon, lat, d, tn, b, state.anomaly).toFixed(4)]);
        }
      }
      downloadCSV(`varuna_section_${state.varId}.csv`,
        ['dist_km', 'lon', 'lat', 'depth_m', `${state.varId}_${v.unit.replace(/[^a-zA-Z0-9]/g, '')}`], rows,
        [`VARUNA transect extraction`, `A: ${fmtLL(A[0], A[1])}  B: ${fmtLL(B[0], B[1])}`, `pentad: ${state.timeIdx + 1}/73`]);
      toast('Section CSV downloaded', 'fa-download');
    };
    document.getElementById('ana-swap').onclick = () => {
      this.transect = { A: B, B: A };
      this.actions.setCustomSection(B, A);
      this.renderTransectPanel();
    };
  },

  // ----- AREA -----------------------------------------------------------------
  renderAreaPanel() {
    const { state } = this;
    const { lon0, lon1, lat0, lat1 } = this.area;
    const v = VARIABLES[VAR_INDEX[state.varId]];
    const tn = tNorm(state.timeIdx);
    const dHere = state.depth;
    const NX = Math.min(46, Math.max(14, Math.round((lon1 - lon0) * 3)));
    const NY = Math.min(46, Math.max(14, Math.round((lat1 - lat0) * 3)));

    const samples = [];
    let sum = 0, sum2 = 0, mn = Infinity, mx = -Infinity, mnLoc = null, mxLoc = null, total = 0;
    for (let j = 0; j <= NY; j++) {
      const lat = lat0 + (lat1 - lat0) * j / NY;
      for (let i = 0; i <= NX; i++) {
        const lon = lon0 + (lon1 - lon0) * i / NX;
        total++;
        const bd = Bathy.at(lon, lat);
        if (bd > -dHere - 5 || bd > -6) continue;
        const val = fieldSampleJS(state.varId, lon, lat, dHere, tn, bd, state.anomaly);
        samples.push(val);
        sum += val; sum2 += val * val;
        if (val < mn) { mn = val; mnLoc = [lon, lat]; }
        if (val > mx) { mx = val; mxLoc = [lon, lat]; }
      }
    }
    const n = samples.length;
    const mean = n ? sum / n : 0;
    const std = n > 1 ? Math.sqrt(Math.max(0, sum2 / n - mean * mean)) : 0;
    const wKm = haversineKm(lon0, (lat0 + lat1) / 2, lon1, (lat0 + lat1) / 2);
    const hKm = haversineKm(lon0, lat0, lon0, lat1);
    const areaKm2 = wKm * hKm;

    // annual cycle of the area mean (coarser grid)
    const cyc = [];
    for (let ti = 0; ti < TIME.steps; ti += 1) {
      let s = 0, c = 0;
      for (let j = 0; j <= 6; j++) for (let i = 0; i <= 6; i++) {
        const lon = lon0 + (lon1 - lon0) * i / 6, lat = lat0 + (lat1 - lat0) * j / 6;
        const bd = Bathy.at(lon, lat);
        if (bd > -dHere - 5 || bd > -6) continue;
        s += fieldSampleJS(state.varId, lon, lat, dHere, tNorm(ti), bd, state.anomaly); c++;
      }
      cyc.push(c ? s / c : 0);
    }

    const sgn = x => (state.anomaly && x > 0 ? '+' : '') + v.fmt(x);
    const body = this.openPanel('Area statistics');
    body.innerHTML = `
      <div class="insp-kv">
        <div class="kv"><div class="k">Region</div><div class="v" style="font-size:10.5px">${fmtLL(lon0, lat0)} → ${fmtLL(lon1, lat1)}</div></div>
        <div class="kv"><div class="k">Area</div><div class="v">${(areaKm2 / 1000).toFixed(0)}k <small>km²</small></div></div>
      </div>
      <div class="stat-strip">
        <div class="stat-cell"><div class="sv" style="color:${v.color}">${sgn(mean)}</div><div class="sk">mean</div></div>
        <div class="stat-cell"><div class="sv">${sgn(mn)}</div><div class="sk">min</div></div>
        <div class="stat-cell"><div class="sv">${sgn(mx)}</div><div class="sk">max</div></div>
      </div>
      <div class="stat-strip">
        <div class="stat-cell"><div class="sv">±${v.fmt(std)}</div><div class="sk">std dev</div></div>
        <div class="stat-cell"><div class="sv">${n.toLocaleString()}</div><div class="sk">wet cells</div></div>
        <div class="stat-cell"><div class="sv">${Math.round(n / total * 100)}<small>%</small></div><div class="sk">ocean</div></div>
      </div>
      <div class="chart-block">
        <div class="chart-title">Distribution @ ${Math.round(dHere)} m</div>
        <canvas class="chart-canvas" id="ana-hist"></canvas>
      </div>
      <div class="chart-block">
        <div class="chart-title">Annual cycle — area mean</div>
        <canvas class="chart-canvas" id="ana-cyc"></canvas>
      </div>
      <table class="meta-table">
        <tr><td>Minimum at</td><td>${mnLoc ? fmtLL(mnLoc[0], mnLoc[1]) : '—'}</td></tr>
        <tr><td>Maximum at</td><td>${mxLoc ? fmtLL(mxLoc[0], mxLoc[1]) : '—'}</td></tr>
        <tr><td>Annual range</td><td>${v.fmt(Math.min(...cyc))} – ${v.fmt(Math.max(...cyc))} ${v.unit}</td></tr>
      </table>
      <div class="ana-actions">
        <button class="mini-btn" id="ana-exp-area"><i class="fa-solid fa-download"></i> Grid CSV</button>
        <button class="mini-btn" id="ana-exp-cyc"><i class="fa-solid fa-download"></i> Annual CSV</button>
        <button class="mini-btn" id="ana-exp-apng"><i class="fa-solid fa-image"></i> PNG</button>
      </div>
      <div class="note-box"><i class="fa-solid fa-vector-square"></i>Regional aggregates map to a <b>WCS bounding-box <code>GetCoverage</code></b> + server-side reduction in the production backend.</div>`;

    requestAnimationFrame(() => {
      drawHistogram(document.getElementById('ana-hist'), samples, { color: v.color, fmt: v.fmt });
      drawTimeSeries(document.getElementById('ana-cyc'), cyc,
        { color: v.color, unit: v.unit, marker: state.timeIdx, fmt: v.fmt });
    });

    document.getElementById('ana-exp-area').onclick = () => {
      const rows = [];
      for (let j = 0; j <= NY; j++) {
        const lat = lat0 + (lat1 - lat0) * j / NY;
        for (let i = 0; i <= NX; i++) {
          const lon = lon0 + (lon1 - lon0) * i / NX;
          const bd = Bathy.at(lon, lat);
          if (bd > -dHere - 5 || bd > -6) continue;
          rows.push([lon.toFixed(3), lat.toFixed(3),
            fieldSampleJS(state.varId, lon, lat, dHere, tn, bd, state.anomaly).toFixed(4)]);
        }
      }
      downloadCSV(`varuna_area_${state.varId}_${Math.round(dHere)}m.csv`,
        ['lon', 'lat', state.varId], rows,
        [`VARUNA area extraction`, `bbox: ${lon0.toFixed(2)},${lat0.toFixed(2)},${lon1.toFixed(2)},${lat1.toFixed(2)}`, `depth: ${Math.round(dHere)} m`, `pentad: ${state.timeIdx + 1}/73`]);
      toast('Area grid CSV downloaded', 'fa-download');
    };
    document.getElementById('ana-exp-cyc').onclick = () => {
      const rows = cyc.map((val, i) => [timeOfStep(i).toISOString().slice(0, 10), val.toFixed(4)]);
      downloadCSV(`varuna_area_annual_${state.varId}.csv`, ['pentad_start', `area_mean_${state.varId}`], rows,
        [`VARUNA area-mean annual cycle`, `bbox: ${lon0.toFixed(2)},${lat0.toFixed(2)},${lon1.toFixed(2)},${lat1.toFixed(2)}`, `depth: ${Math.round(dHere)} m`]);
      toast('Annual-cycle CSV downloaded', 'fa-download');
    };
    document.getElementById('ana-exp-apng').onclick = () => {
      downloadCanvasPNG(document.getElementById('ana-cyc'),
        `varuna_area_annual_${state.varId}.png`,
        `${v.name} area-mean annual cycle · ${fmtLL(lon0, lat0)} → ${fmtLL(lon1, lat1)} · ${Math.round(dHere)} m`);
      toast('Annual-cycle PNG downloaded', 'fa-image');
    };
  }
};


