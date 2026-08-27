// ============================================================================
// VARUNA — Observation marker engine v3
// Scalable, clutter-free rendering of the in-situ fleet (hundreds → tens of
// thousands of platforms):
//
//   · GLYPHS — the PERMANENT representation at every zoom level. A single GPU
//     Points draw call renders every platform as a fixed-screen-size
//     cartographic glyph (circle = Argo, diamond = glider, square = mooring,
//     hexagon = CTD) with an SDF-antialiased dark rim. Zero per-marker
//     scene objects, one draw call for the entire fleet.
//   · PROXIMITY REVEAL — moving the pointer within a radius of a marker (or
//     clicking / selecting it) pops up the actual miniature 3D platform model
//     (APEX float, torpedo glider, discus buoy, rosette cage) with a spring
//     ease; it folds away when the pointer leaves. Models render via ONE
//     InstancedMesh per platform kind — merged geometry, baked vertex colors,
//     at most 4 extra draw calls no matter how many platforms are revealed.
//   · SELECTION — one soft glow pooled under the platform in its kind color
//     plus a gentle scale lift on the model. No rings, ever.
//
// Picking/hover is pure 2D screen-space math against a throttled projection
// pass — no raycasting against proxy meshes. All transitions crossfade.
// ============================================================================
import * as THREE from 'three';
import * as BufferGeometryUtils from 'three/addons/utils/BufferGeometryUtils.js';
import { toWorld } from './ocean-model.js';
import { Fleet } from './instruments.js';
import { Scene } from './scene.js';

const KINDS = ['argo', 'glider', 'mooring', 'ctd'];
const KIND_ID = { argo: 0, glider: 1, mooring: 2, ctd: 3 };
const COLORS = { argo: 0xe0975f, glider: 0xd4bc5c, mooring: 0xa294c9, ctd: 0x5fb8b0 };
const KIND_LABEL = { argo: 'Argo float', glider: 'Glider', mooring: 'RAMA mooring', ctd: 'CTD cast' };
const CSS_COLOR = {};
for (const k of KINDS) CSS_COLOR[k] = '#' + COLORS[k].toString(16).padStart(6, '0');

// ---- tuning ---------------------------------------------------------------
const GLYPH_Y = 0.30;          // glyph anchor height above the water plane
const REVEAL_PX = 64;          // pointer proximity radius that pops the 3D model
const PICK_PX = 18;            // click/hover hit radius for a single glyph
const PROJECT_MS = 120;        // max screen-projection cadence
const FADE_RATE = 9;           // crossfade speed (1/s)

export const Markers = {
  // data
  markers: [], byId: {},
  layers: { argo: true, glider: true, mooring: true, ctd: true },
  // renderables
  points: null, instMesh: {}, trackGroup: null,
  halo: null, haloTarget: null,
  // interaction
  _tip: null, _hover: null, _mx: -9999, _my: -9999,
  // internals
  _fadeAttr: null, _lastProject: 0, _lastCamPos: new THREE.Vector3(Infinity, 0, 0),
  _lastCamQ: new THREE.Quaternion(), _projectDirty: true, _prevElapsed: 0,
  _tmpM: new THREE.Matrix4(), _tmpQ: new THREE.Quaternion(),
  _tmpP: new THREE.Vector3(), _tmpS: new THREE.Vector3(), _tmpV: new THREE.Vector3(),

  init() {
    this.trackGroup = new THREE.Group();
    Scene.scene.add(this.trackGroup);
    this._buildTip();
    this._buildHalo();
    this._buildFromFleet();
  },

  // =================================================================== data
  _buildFromFleet() {
    this.markers = [];
    this.byId = {};
    for (const inst of Fleet.all) {
      const [x, z] = toWorld(inst.lon, inst.lat);
      let heading = 0;
      if (inst.kind === 'glider' && inst.track && inst.track.length > 2) {
        const a = inst.track[inst.track.length - 3], b = inst.track[inst.track.length - 1];
        heading = Math.atan2(-(b.lat - a.lat), b.lon - a.lon) + Math.PI;
      }
      const m = {
        inst, kind: inst.kind, x, z, heading,
        fade: 1, fadeT: 1,          // glyph opacity (current / target)
        modelAmt: 0, modelT: 0,     // 3D miniature pop-up crossfade
        reveal: 0,                  // pointer-proximity weight 0..1
        sx: 0, sy: 0, on: false     // last projected screen position
      };
      this.markers.push(m);
      this.byId[inst.id] = m;
    }
    this._buildPoints();
    this._buildInstanced();
    this._projectDirty = true;
  },

  /** Rebuild everything after a live fleet refresh. */
  rebuild() {
    this.trackGroup.clear();
    this.haloTarget = null;
    this.halo.visible = false;
    this._disposePoints();
    this._disposeInstanced();
    this._buildFromFleet();
  },

  // ================================================================= glyphs
  _buildPoints() {
    const n = this.markers.length;
    const pos = new Float32Array(n * 3);
    const col = new Float32Array(n * 3);
    const shape = new Float32Array(n);
    const phase = new Float32Array(n);
    const fade = new Float32Array(n).fill(1);
    const c = new THREE.Color();
    this.markers.forEach((m, i) => {
      pos.set([m.x, GLYPH_Y, m.z], i * 3);
      c.setHex(COLORS[m.kind]);
      col.set([c.r, c.g, c.b], i * 3);
      shape[i] = KIND_ID[m.kind];
      phase[i] = Math.random() * Math.PI * 2;
      m._idx = i;
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
    geo.setAttribute('aShape', new THREE.BufferAttribute(shape, 1));
    geo.setAttribute('aPhase', new THREE.BufferAttribute(phase, 1));
    this._fadeAttr = new THREE.BufferAttribute(fade, 1);
    this._fadeAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aFade', this._fadeAttr);

    const mat = new THREE.ShaderMaterial({
      uniforms: { uPx: { value: Math.min(devicePixelRatio, 2) }, uTime: { value: 0 } },
      transparent: true, depthWrite: false, depthTest: true,
      vertexShader: /* glsl */`
        attribute vec3 aColor; attribute float aShape, aPhase, aFade;
        varying vec3 vColor; varying float vShape, vPhase, vFade, vPx;
        uniform float uPx;
        void main() {
          vColor = aColor; vShape = aShape; vPhase = aPhase; vFade = aFade;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          float dist = max(1.0, -mv.z);
          // near-constant screen size with a gentle depth cue
          float s = clamp(300.0 / dist, 8.0, 14.0);
          vPx = s * uPx;
          gl_PointSize = vPx;
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */`
        precision highp float;
        varying vec3 vColor; varying float vShape, vPhase, vFade, vPx;
        uniform float uTime;
        void main() {
          if (vFade < 0.02) discard;
          vec2 p = gl_PointCoord * 2.0 - 1.0;
          float d;
          if (vShape < 0.5)      d = length(p) - 0.80;                            // circle
          else if (vShape < 1.5) d = abs(p.x) + abs(p.y) - 0.98;                  // diamond
          else if (vShape < 2.5) { vec2 q = abs(p); d = max(q.x, q.y) - 0.68; }   // square
          else { vec2 q = abs(p); d = max(q.x * 0.866025 + q.y * 0.5, q.y) - 0.76; } // hexagon
          float aa = 2.4 / vPx;                    // resolution-independent AA width
          float body  = 1.0 - smoothstep(-aa, aa, d);          // fill incl. rim band
          float inner = 1.0 - smoothstep(-aa, aa, d + 0.30);   // inset colored core
          if (body < 0.02) discard;
          vec3 rim = vec3(0.043, 0.078, 0.114);
          vec3 col = mix(rim, vColor, inner);
          // soft specular kiss, upper-left — reads as a physical map pin
          col += (1.0 - smoothstep(0.0, 0.55, length(p + vec2(0.30, -0.30)))) * inner * 0.16;
          float pulse = 0.90 + 0.10 * sin(uTime * 1.6 + vPhase);
          gl_FragColor = vec4(col, body * vFade * pulse);
        }`
    });
    this.points = new THREE.Points(geo, mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = 48;
    Scene.scene.add(this.points);
  },

  _disposePoints() {
    if (!this.points) return;
    Scene.scene.remove(this.points);
    this.points.geometry.dispose();
    this.points.material.dispose();
    this.points = null;
  },

  // ============================================================ 3D miniatures
  // Same platform designs as before, but every kind is merged into ONE
  // geometry with baked vertex colors → one InstancedMesh per kind.
  _bake(geo, color, mtx) {
    if (mtx) geo.applyMatrix4(mtx);
    if (geo.index) geo = geo.toNonIndexed();   // mergeGeometries needs uniform indexing
    const c = new THREE.Color(color);
    const n = geo.getAttribute('position').count;
    const col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) col.set([c.r, c.g, c.b], i * 3);
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.deleteAttribute('uv');
    return geo;
  },
  _mt(x, y, z, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
    return new THREE.Matrix4().compose(
      new THREE.Vector3(x, y, z),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)),
      new THREE.Vector3(sx, sy, sz));
  },

  // APEX-style profiling float: slim pressure hull, top dome, damping disc
  // near the head, dark CTD end-cap, whip antenna. No base ring.
  _argoGeo(color) {
    const dark = 0x22303e, lite = 0xe8edf2;
    const B = this._bake.bind(this), M = this._mt.bind(this);
    return BufferGeometryUtils.mergeGeometries([
      B(new THREE.CylinderGeometry(0.092, 0.102, 0.52, 16), color, M(0, 0.33, 0)),      // pressure hull
      B(new THREE.SphereGeometry(0.092, 14, 10), color, M(0, 0.585, 0, 0, 0, 0, 1, 0.62, 1)), // top dome
      B(new THREE.CylinderGeometry(0.165, 0.165, 0.016, 20), dark, M(0, 0.545, 0)),    // damping disc
      B(new THREE.CylinderGeometry(0.104, 0.104, 0.045, 16), dark, M(0, 0.115, 0)),    // sensor band
      B(new THREE.CylinderGeometry(0.058, 0.076, 0.07, 12), dark, M(0, 0.045, 0)),     // CTD end-cap
      B(new THREE.CylinderGeometry(0.009, 0.009, 0.32, 6), lite, M(0, 0.795, 0)),      // whip antenna
      B(new THREE.SphereGeometry(0.028, 8, 6), 0xffffff, M(0, 0.965, 0))               // antenna tip
    ]);
  },
  // Slocum-style glider: torpedo hull, dark nose, swept wing plate, tail fin.
  _gliderGeo(color) {
    const dark = 0x22303e;
    const B = this._bake.bind(this), M = this._mt.bind(this);
    return BufferGeometryUtils.mergeGeometries([
      B(new THREE.CapsuleGeometry(0.095, 0.52, 4, 12), color, M(0, 0.30, 0, 0, 0, Math.PI / 2)), // hull
      B(new THREE.CylinderGeometry(0.002, 0.088, 0.14, 12), dark, M(0.36, 0.30, 0, 0, 0, -Math.PI / 2)), // nose cone
      B(new THREE.BoxGeometry(0.26, 0.012, 0.78), dark, M(-0.04, 0.30, 0)),            // wing plate
      B(new THREE.BoxGeometry(0.15, 0.20, 0.014), dark, M(-0.32, 0.44, 0)),            // tail fin
      B(new THREE.CylinderGeometry(0.007, 0.007, 0.14, 5), 0xe8edf2, M(-0.32, 0.60, 0)), // antenna
      B(new THREE.SphereGeometry(0.026, 8, 6), 0xffffff, M(-0.32, 0.68, 0))            // tip
    ]);
  },
  // RAMA/ATLAS surface buoy: discus hull, deck, mast, reflector, beacon.
  _mooringGeo(color) {
    const dark = 0x22303e;
    const B = this._bake.bind(this), M = this._mt.bind(this);
    return BufferGeometryUtils.mergeGeometries([
      B(new THREE.CylinderGeometry(0.29, 0.21, 0.13, 20), color, M(0, 0.135, 0)),      // discus hull
      B(new THREE.CylinderGeometry(0.225, 0.225, 0.028, 20), dark, M(0, 0.214, 0)),    // deck
      B(new THREE.CylinderGeometry(0.016, 0.026, 0.32, 8), dark, M(0, 0.39, 0)),       // mast
      B(new THREE.OctahedronGeometry(0.055), 0xe8edf2, M(0, 0.50, 0)),                 // radar reflector
      B(new THREE.SphereGeometry(0.032, 8, 6), 0xffffff, M(0, 0.61, 0))                // beacon light
    ]);
  },
  // CTD rosette: twin frame hoops, vertical struts, ring of sample bottles.
  _ctdGeo(color) {
    const dark = 0x22303e;
    const B = this._bake.bind(this), M = this._mt.bind(this);
    const parts = [
      B(new THREE.TorusGeometry(0.165, 0.013, 6, 22), dark, M(0, 0.415, 0, Math.PI / 2)), // top hoop
      B(new THREE.TorusGeometry(0.165, 0.013, 6, 22), dark, M(0, 0.055, 0, Math.PI / 2)), // bottom hoop
      B(new THREE.CylinderGeometry(0.017, 0.017, 0.34, 6), 0xe8edf2, M(0, 0.235, 0)),  // center pylon
      B(new THREE.SphereGeometry(0.026, 8, 6), 0xffffff, M(0, 0.475, 0))               // lift bail
    ];
    for (let i = 0; i < 3; i++) {                                                      // frame struts
      const a = (i / 3) * Math.PI * 2 + 0.3;
      parts.push(B(new THREE.CylinderGeometry(0.011, 0.011, 0.36, 5), dark,
        M(Math.cos(a) * 0.165, 0.235, Math.sin(a) * 0.165)));
    }
    for (let i = 0; i < 8; i++) {                                                      // sample bottles
      const a = (i / 8) * Math.PI * 2;
      parts.push(B(new THREE.CylinderGeometry(0.028, 0.028, 0.26, 8), color,
        M(Math.cos(a) * 0.118, 0.235, Math.sin(a) * 0.118)));
    }
    return BufferGeometryUtils.mergeGeometries(parts);
  },

  _buildInstanced() {
    const builders = {
      argo: () => this._argoGeo(COLORS.argo),
      glider: () => this._gliderGeo(COLORS.glider),
      mooring: () => this._mooringGeo(COLORS.mooring),
      ctd: () => this._ctdGeo(COLORS.ctd)
    };
    for (const kind of KINDS) {
      const cap = this.markers.reduce((s, m) => s + (m.kind === kind ? 1 : 0), 0);
      if (!cap) { this.instMesh[kind] = null; continue; }
      const mat = new THREE.MeshStandardMaterial({
        vertexColors: true, roughness: 0.38, metalness: 0.25,
        emissive: new THREE.Color(COLORS[kind]), emissiveIntensity: 0.14, side: THREE.DoubleSide
      });
      const im = new THREE.InstancedMesh(builders[kind](), mat, cap);
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      im.count = 0;
      im.frustumCulled = false;
      Scene.scene.add(im);
      this.instMesh[kind] = im;
    }
  },

  _disposeInstanced() {
    for (const kind of KINDS) {
      const im = this.instMesh[kind];
      if (!im) continue;
      Scene.scene.remove(im);
      im.geometry.dispose();
      im.material.dispose();
      im.dispose();
      this.instMesh[kind] = null;
    }
  },

  // ======================================================= screen projection
  /** Throttled pass: project every marker to screen space for 2D hit-testing
   *  and proximity reveal. Runs only when the camera moved or on demand. */
  _projectPass() {
    const W = innerWidth, H = innerHeight;
    const cam = Scene.camera;
    for (const m of this.markers) {
      m.on = false;
      if (!this.layers[m.kind]) continue;
      this._tmpV.set(m.x, GLYPH_Y, m.z).applyMatrix4(cam.matrixWorldInverse);
      if (this._tmpV.z > -0.1) continue;                    // behind the camera
      this._tmpV.applyMatrix4(cam.projectionMatrix);
      const sx = (this._tmpV.x * 0.5 + 0.5) * W;
      const sy = (-this._tmpV.y * 0.5 + 0.5) * H;
      m.sx = sx; m.sy = sy;
      if (sx < -80 || sx > W + 80 || sy < -80 || sy > H + 80) continue;
      m.on = true;
    }
  },

  // ========================================================= selection glow
  // Selected state = ONE soft radial glow pooled under the platform in its
  // own kind color (no rings) + a gentle scale lift on the model itself.
  _buildHalo() {
    const size = 128, cv = document.createElement('canvas');
    cv.width = cv.height = size;
    const g = cv.getContext('2d');
    const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    grad.addColorStop(0.0, 'rgba(255,255,255,0.85)');
    grad.addColorStop(0.35, 'rgba(255,255,255,0.30)');
    grad.addColorStop(1.0, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    const geo = new THREE.PlaneGeometry(2.1, 2.1);
    geo.rotateX(-Math.PI / 2);
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
      map: tex, transparent: true, opacity: 0.55, depthWrite: false,
      blending: THREE.AdditiveBlending, toneMapped: false, color: 0xffffff
    }));
    mesh.visible = false;
    mesh.renderOrder = 46;            // beneath glyphs & models
    this.halo = mesh;
    Scene.scene.add(mesh);
  },

  // ============================================================ public API
  select(inst) {
    this.haloTarget = inst ? this.byId[inst.id] : null;
    this.halo.visible = !!this.haloTarget;
    if (this.haloTarget) this.halo.material.color.setHex(COLORS[this.haloTarget.kind]);
    this.showTracks(inst);
    this._projectDirty = true;
  },

  setLayer(kind, on) {
    this.layers[kind] = on;
    this._projectDirty = true;
  },

  /** dashed measurement drop-line + trajectory for the selected instrument */
  showTracks(inst) {
    this.trackGroup.clear();
    if (!inst) return;
    const ve = Scene.ve;
    const [x, z] = toWorld(inst.lon, inst.lat);
    const dropGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(x, 0, z),
      new THREE.Vector3(x, -(inst.maxDepth / 1000) * ve, z)
    ]);
    const drop = new THREE.Line(dropGeo, new THREE.LineDashedMaterial({
      color: COLORS[inst.kind], dashSize: 0.35, gapSize: 0.22, transparent: true, opacity: 0.95
    }));
    drop.computeLineDistances();
    this.trackGroup.add(drop);
    if (inst.profile?.length) {
      const lvls = inst.profile.filter((_, i) => i % Math.ceil(inst.profile.length / 26) === 0);
      const pts = [];
      for (const r of lvls) pts.push(x, -(r.d / 1000) * ve, z);
      const dotGeo = new THREE.BufferGeometry();
      dotGeo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      this.trackGroup.add(new THREE.Points(dotGeo, new THREE.PointsMaterial({
        color: 0xffffff, size: 0.14, transparent: true, opacity: 0.9, sizeAttenuation: true
      })));
    }
    if (inst.kind === 'argo' && inst.trajectory) {
      const tp = inst.trajectory.map(p => { const [px, pz] = toWorld(p.lon, p.lat); return new THREE.Vector3(px, 0.15, pz); });
      const tGeo = new THREE.BufferGeometry().setFromPoints(tp);
      this.trackGroup.add(new THREE.Line(tGeo, new THREE.LineBasicMaterial({ color: COLORS.argo, transparent: true, opacity: 0.55 })));
      this.trackGroup.add(new THREE.Points(tGeo, new THREE.PointsMaterial({ color: COLORS.argo, size: 0.22, transparent: true, opacity: 0.8 })));
    }
    if (inst.kind === 'glider' && inst.track) {
      const tp = inst.track.map(p => { const [px, pz] = toWorld(p.lon, p.lat); return new THREE.Vector3(px, -(p.d / 1000) * ve, pz); });
      const tGeo = new THREE.BufferGeometry().setFromPoints(tp);
      this.trackGroup.add(new THREE.Line(tGeo, new THREE.LineBasicMaterial({ color: COLORS.glider, transparent: true, opacity: 0.8 })));
    }
    if (inst.kind === 'mooring') {
      const anchGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(x, 0, z), new THREE.Vector3(x, -(500 / 1000) * ve, z)
      ]);
      this.trackGroup.add(new THREE.Line(anchGeo, new THREE.LineBasicMaterial({ color: COLORS.mooring, transparent: true, opacity: 0.7 })));
    }
    if (inst.kind === 'ctd') {
      const wireGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(x, 0, z), new THREE.Vector3(x, -(inst.maxDepth / 1000) * ve, z)
      ]);
      this.trackGroup.add(new THREE.Line(wireGeo, new THREE.LineBasicMaterial({ color: COLORS.ctd, transparent: true, opacity: 0.65 })));
    }
  },

  // ============================================================= interaction
  /** Screen-space pick: nearest glyph within the hit radius. */
  pickScreen(px, py) {
    let best = null, bestD = PICK_PX * PICK_PX;
    for (const m of this.markers) {
      if (!m.on || !this.layers[m.kind]) continue;
      const dx = px - m.sx, dy = py - m.sy;
      const d = dx * dx + dy * dy;
      if (d < bestD) { bestD = d; best = m; }
    }
    return best ? { inst: best.inst } : null;
  },

  /** Hover handler — tracks the pointer for the proximity reveal and owns the
   *  HTML tooltip; returns truthy when directly over a marker. */
  hover(px, py) {
    this._mx = px; this._my = py;
    const hit = this.pickScreen(px, py);
    if (!hit) {
      if (this._hover) { this._hover = null; this._tip.style.opacity = '0'; }
      return null;
    }
    const key = `i${hit.inst.id}`;
    if (this._hover !== key) {
      this._hover = key;
      this._tip.innerHTML = this._instTipHTML(hit.inst);
      this._tip.style.borderLeftColor = CSS_COLOR[hit.inst.kind];
    }
    this._tip.style.opacity = '1';
    this._tip.style.left = Math.min(innerWidth - 240, px + 16) + 'px';
    this._tip.style.top = Math.max(8, py - 14) + 'px';
    return hit;
  },

  _instTipHTML(inst) {
    const sub = [inst.program, inst.kind === 'argo' && inst.cycle ? `cycle ${inst.cycle}` : null]
      .filter(Boolean).join(' · ');
    return `<div class="mt-name">${inst.name || inst.label}</div>
      <div class="mt-sub"><span class="mt-kind" style="color:${CSS_COLOR[inst.kind]}">${KIND_LABEL[inst.kind]}</span>${sub ? ' — ' + sub : ''}</div>
      <div class="mt-hint">click to inspect</div>`;
  },
  _buildTip() {
    const tip = document.createElement('div');
    tip.id = 'marker-tip';
    tip.setAttribute('role', 'tooltip');
    document.body.appendChild(tip);
    this._tip = tip;
  },

  // ================================================================ per-frame
  update(elapsed) {
    const dt = Math.min(0.05, Math.max(0.001, elapsed - this._prevElapsed));
    this._prevElapsed = elapsed;
    const cam = Scene.camera;
    const cp = cam.position;

    // --- throttled screen projection: when the camera moved or on demand
    const moved = this._lastCamPos.distanceToSquared(cp) > 0.02 ||
      this._lastCamQ.angleTo(cam.quaternion) > 0.002;
    const now = performance.now();
    if ((moved || this._projectDirty) && now - this._lastProject > PROJECT_MS) {
      this._lastProject = now;
      this._projectDirty = false;
      this._lastCamPos.copy(cp);
      this._lastCamQ.copy(cam.quaternion);
      this._projectPass();
    }

    // --- proximity reveal + crossfades + instanced miniature placement.
    // The glyph is permanent; bringing the pointer within REVEAL_PX of a
    // marker (or selecting it) pops up its actual 3D platform model with a
    // soft spring — the glyph dims underneath while the model is up.
    const fades = this._fadeAttr.array;
    const k = Math.min(1, dt * FADE_RATE);
    const mx = this._mx, my = this._my;
    const counts = { argo: 0, glider: 0, mooring: 0, ctd: 0 };
    for (const m of this.markers) {
      const layerOn = this.layers[m.kind];
      let reveal = 0;
      if (layerOn && m.on) {
        const dx = mx - m.sx, dy = my - m.sy;
        const dpx = Math.sqrt(dx * dx + dy * dy);
        // 1 at the marker → 0 at the reveal radius (smooth falloff)
        reveal = 1 - Math.min(1, Math.max(0, (dpx - PICK_PX) / (REVEAL_PX - PICK_PX)));
        reveal = reveal * reveal * (3 - 2 * reveal);          // smoothstep
      }
      if (this.haloTarget === m) reveal = 1;                  // selection pins it up
      m.reveal = reveal;
      m.modelT = reveal;
      m.fadeT = !layerOn ? 0 : 1 - 0.85 * m.modelAmt;
      m.modelAmt += (m.modelT - m.modelAmt) * k;
      m.fade += (m.fadeT - m.fade) * k;
      fades[m._idx] = m.fade;
      if (m.modelAmt > 0.03) {
        const im = this.instMesh[m.kind];
        if (im && counts[m.kind] < im.instanceMatrix.count) {
          const dist = Math.hypot(m.x - cp.x, GLYPH_Y - cp.y, m.z - cp.z);
          // overshoot ease — the model “pops” slightly past full size, then settles
          const a = m.modelAmt;
          const pop = a < 1 ? a * (1 + 0.28 * (1 - a) * Math.sin(a * Math.PI)) : a;
          let s = Math.min(2.2, Math.max(0.7, dist / 22)) * pop;
          // selected platform stands a touch taller with a slow breath
          if (this.haloTarget === m) s *= 1.14 + 0.035 * Math.sin(elapsed * 2.2);
          this._tmpP.set(m.x, 0, m.z);
          this._tmpQ.setFromAxisAngle(UP, m.heading);
          this._tmpS.setScalar(s);
          this._tmpM.compose(this._tmpP, this._tmpQ, this._tmpS);
          im.setMatrixAt(counts[m.kind]++, this._tmpM);
        }
      }
    }
    this._fadeAttr.needsUpdate = true;
    this.points.material.uniforms.uTime.value = elapsed;
    for (const kind of KINDS) {
      const im = this.instMesh[kind];
      if (!im) continue;
      im.count = counts[kind];
      im.instanceMatrix.needsUpdate = true;
      im.visible = counts[kind] > 0;
    }

    // --- selection glow: soft breathing pool of light, no rings
    if (this.haloTarget) {
      const m = this.haloTarget;
      const dist = Math.hypot(m.x - cp.x, cp.y, m.z - cp.z);
      const s = Math.min(2.4, Math.max(0.6, dist / 30));
      this.halo.position.set(m.x, 0.045, m.z);
      this.halo.scale.setScalar(s);
      this.halo.material.opacity = 0.42 + 0.14 * Math.sin(elapsed * 2.2);
    }
  }
};

const UP = new THREE.Vector3(0, 1, 0);
