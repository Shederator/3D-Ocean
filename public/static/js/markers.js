// ============================================================================
// VARUNA — Observation marker engine v2
// Scalable, clutter-free rendering of the in-situ fleet (hundreds → tens of
// thousands of platforms) with three cooperating levels of detail:
//
//   1. GLYPHS   — a single GPU Points draw call renders every platform as a
//                 fixed-screen-size cartographic glyph (circle = Argo,
//                 diamond = glider, square = mooring, hexagon = CTD) with an
//                 SDF-antialiased dark rim. Zero per-marker scene objects.
//   2. CLUSTERS — a throttled screen-space grid pass collapses overlapping
//                 markers into professional cluster badges: count label inside
//                 a donut ring whose arcs show the platform-type composition.
//                 Clicking a badge flies the camera in to expand it.
//   3. MODELS   — within close range the detailed miniature platform models
//                 (capsule float, winged glider, discus buoy, rosette cage)
//                 return via ONE InstancedMesh per platform kind — merged
//                 geometry, vertex colors, 4 draw calls for the whole fleet.
//
// Picking/hover is pure 2D screen-space math against the cluster pass output —
// no raycasting against hundreds of proxy meshes. All transitions crossfade.
// ============================================================================
import * as THREE from 'three';
import * as BufferGeometryUtils from 'three/addons/utils/BufferGeometryUtils.js';
import { toWorld, toGeo } from './ocean-model.js';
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
const CELL_PX = 58;            // clustering grid cell (screen px)
const MODEL_DIST = 30;         // camera distance at which 3D miniatures appear
const CLUSTER_MS = 220;        // max clustering cadence
const FADE_RATE = 7;           // crossfade speed (1/s)

export const Markers = {
  // data
  markers: [], byId: {},
  layers: { argo: true, glider: true, mooring: true, ctd: true },
  // renderables
  points: null, instMesh: {}, trackGroup: null,
  halo: null, haloTarget: null,
  clusters: [], _spritePool: [], _texCache: new Map(),
  // interaction
  _tip: null, _hover: null,
  // internals
  _fadeAttr: null, _lastCluster: 0, _lastCamPos: new THREE.Vector3(Infinity, 0, 0),
  _lastCamQ: new THREE.Quaternion(), _clusterDirty: true, _prevElapsed: 0,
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
        modelAmt: 0, modelT: 0,     // 3D miniature crossfade
        clustered: false,
        sx: 0, sy: 0, on: false     // last projected screen position
      };
      this.markers.push(m);
      this.byId[inst.id] = m;
    }
    this._buildPoints();
    this._buildInstanced();
    this._clusterDirty = true;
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

  _argoGeo(color) {
    const dark = 0x22303e, B = this._bake.bind(this), M = this._mt.bind(this);
    return BufferGeometryUtils.mergeGeometries([
      B(new THREE.CapsuleGeometry(0.13, 0.34, 4, 12), color, M(0, 0.30, 0)),
      B(new THREE.CylinderGeometry(0.155, 0.155, 0.055, 14), dark, M(0, 0.145, 0)),
      B(new THREE.CylinderGeometry(0.014, 0.014, 0.30, 5), dark, M(0, 0.66, 0)),
      B(new THREE.SphereGeometry(0.035, 8, 6), 0xffffff, M(0, 0.82, 0)),
      B(this._ringGeo(0.20, 0.255), color, M(0, 0.02, 0))
    ]);
  },
  _gliderGeo(color) {
    const dark = 0x22303e, B = this._bake.bind(this), M = this._mt.bind(this);
    return BufferGeometryUtils.mergeGeometries([
      B(new THREE.SphereGeometry(0.15, 14, 10), color, M(0, 0.34, 0, 0, 0, 0, 2.5, 0.85, 0.85)),
      B(new THREE.BoxGeometry(0.34, 0.02, 0.72), dark, M(-0.02, 0.34, 0)),
      B(new THREE.BoxGeometry(0.16, 0.22, 0.02), dark, M(-0.30, 0.46, 0)),
      B(new THREE.SphereGeometry(0.032, 8, 6), 0xffffff, M(-0.30, 0.60, 0)),
      B(this._ringGeo(0.20, 0.255), color, M(0, 0.02, 0))
    ]);
  },
  _mooringGeo(color) {
    const dark = 0x22303e, B = this._bake.bind(this), M = this._mt.bind(this);
    return BufferGeometryUtils.mergeGeometries([
      B(new THREE.CylinderGeometry(0.26, 0.19, 0.12, 18), color, M(0, 0.16, 0)),
      B(new THREE.CylinderGeometry(0.016, 0.024, 0.36, 6), dark, M(0, 0.40, 0)),
      B(new THREE.BoxGeometry(0.14, 0.05, 0.02), dark, M(0, 0.545, 0)),
      B(new THREE.SphereGeometry(0.035, 8, 6), 0xffffff, M(0, 0.60, 0)),
      B(this._ringGeo(0.24, 0.30), color, M(0, 0.02, 0))
    ]);
  },
  _ctdGeo(color) {
    const dark = 0x22303e, B = this._bake.bind(this), M = this._mt.bind(this);
    const parts = [
      B(new THREE.CylinderGeometry(0.16, 0.16, 0.26, 8, 1, true), color, M(0, 0.20, 0)),
      B(new THREE.CylinderGeometry(0.012, 0.012, 0.18, 6), dark, M(0, 0.42, 0)),
      B(new THREE.SphereGeometry(0.032, 8, 6), 0xffffff, M(0, 0.53, 0)),
      B(this._ringGeo(0.20, 0.255), color, M(0, 0.02, 0))
    ];
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      parts.push(B(new THREE.CylinderGeometry(0.030, 0.030, 0.20, 6), color,
        M(Math.cos(a) * 0.115, 0.20, Math.sin(a) * 0.115)));
    }
    return BufferGeometryUtils.mergeGeometries(parts);
  },
  _ringGeo(r0, r1) {
    const g = new THREE.RingGeometry(r0, r1, 28);
    g.rotateX(-Math.PI / 2);
    return g;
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

  // ================================================================ clusters
  _clusterPass() {
    const W = innerWidth, H = innerHeight;
    const cam = Scene.camera;
    const cells = new Map();
    for (const m of this.markers) {
      m.clustered = false;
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
      // the selected platform never clusters — it stays individually visible
      if (this.haloTarget === m) continue;
      const key = ((sx / CELL_PX) | 0) * 4096 + ((sy / CELL_PX) | 0);
      let cell = cells.get(key);
      if (!cell) { cell = []; cells.set(key, cell); }
      cell.push(m);
    }
    // build cluster records
    const clusters = [];
    for (const cell of cells.values()) {
      if (cell.length < 2) continue;
      const comp = { argo: 0, glider: 0, mooring: 0, ctd: 0 };
      let cx = 0, cz = 0, ssx = 0, ssy = 0;
      for (const m of cell) {
        m.clustered = true;
        comp[m.kind]++;
        cx += m.x; cz += m.z; ssx += m.sx; ssy += m.sy;
      }
      const n = cell.length;
      clusters.push({
        members: cell, count: n, comp,
        x: cx / n, z: cz / n, sx: ssx / n, sy: ssy / n,
        rpx: Math.min(34, 14 + 4.6 * Math.log2(n))
      });
    }
    this.clusters = clusters;
    this._syncClusterSprites();
  },

  _syncClusterSprites() {
    // grow the pool as needed, bind clusters to sprites, park the rest
    while (this._spritePool.length < this.clusters.length) {
      const spr = new THREE.Sprite(new THREE.SpriteMaterial({
        transparent: true, depthTest: false, depthWrite: false, toneMapped: false
      }));
      spr.renderOrder = 56;
      spr.visible = false;
      Scene.scene.add(spr);
      this._spritePool.push(spr);
    }
    this._spritePool.forEach((spr, i) => {
      const c = this.clusters[i];
      if (!c) { spr.visible = false; spr.userData.cluster = null; return; }
      const key = `${c.count}|${c.comp.argo},${c.comp.glider},${c.comp.mooring},${c.comp.ctd}`;
      if (spr.userData.key !== key) {
        spr.material.map = this._clusterTexture(key, c);
        spr.material.needsUpdate = true;
        spr.userData.key = key;
      }
      spr.position.set(c.x, GLYPH_Y + 0.05, c.z);
      spr.userData.cluster = c;
      spr.visible = true;
      c._sprite = spr;
    });
  },

  _clusterTexture(key, c) {
    let tex = this._texCache.get(key);
    if (tex) return tex;
    if (this._texCache.size > 140) {                 // bounded cache
      for (const t of this._texCache.values()) t.dispose();
      this._texCache.clear();
    }
    const S = 128, cx = S / 2, R = 46;
    const cv = document.createElement('canvas');
    cv.width = cv.height = S;
    const ctx = cv.getContext('2d');
    // dark backing plate — keeps the composition arcs legible on bright fields
    ctx.beginPath();
    ctx.arc(cx, cx, R + 9, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(8,14,21,0.66)';
    ctx.fill();
    // composition donut
    let a0 = -Math.PI / 2;
    ctx.lineWidth = 11;
    ctx.lineCap = 'butt';
    for (const k of KINDS) {
      if (!c.comp[k]) continue;
      const a1 = a0 + (c.comp[k] / c.count) * Math.PI * 2;
      ctx.beginPath();
      ctx.arc(cx, cx, R, a0, a1);
      ctx.strokeStyle = CSS_COLOR[k];
      ctx.stroke();
      a0 = a1;
    }
    // inner disc + hairline
    ctx.beginPath();
    ctx.arc(cx, cx, R - 8, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(10,18,27,0.93)';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx, cx, R - 8, 0, Math.PI * 2);
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = 'rgba(150,190,210,0.35)';
    ctx.stroke();
    // count
    ctx.fillStyle = '#e8f1f6';
    ctx.font = `600 ${c.count > 99 ? 38 : 44}px system-ui, -apple-system, "Segoe UI", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(c.count), cx, cx + 2);
    tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 2;
    this._texCache.set(key, tex);
    return tex;
  },

  /** Fly the camera in on a cluster so its members separate. */
  expandCluster(c) {
    const [lon, lat] = toGeo(c.x, c.z);
    const dist = Scene.camera.position.distanceTo(Scene.controls.target);
    Scene.flyTo(lon, lat, Math.max(9, dist * 0.42), 900);
    this._clusterDirty = true;
  },

  // ================================================================== halo
  _buildHalo() {
    const haloGroup = new THREE.Group();
    const mkRing = (r0, r1, op) => {
      const g = new THREE.RingGeometry(r0, r1, 48);
      g.rotateX(-Math.PI / 2);
      return new THREE.Mesh(g, new THREE.MeshBasicMaterial({
        color: 0x6bd4dd, transparent: true, opacity: op, side: THREE.DoubleSide, depthWrite: false
      }));
    };
    haloGroup.add(mkRing(0.85, 0.92, 0.9), mkRing(1.10, 1.13, 0.45));
    haloGroup.visible = false;
    haloGroup.renderOrder = 60;
    this.halo = haloGroup;
    Scene.scene.add(haloGroup);
  },

  // ============================================================ public API
  select(inst) {
    this.haloTarget = inst ? this.byId[inst.id] : null;
    this.halo.visible = !!this.haloTarget;
    this.showTracks(inst);
    this._clusterDirty = true;
  },

  setLayer(kind, on) {
    this.layers[kind] = on;
    this._clusterDirty = true;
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
  /** Screen-space pick: cluster badge first, then nearest single glyph. */
  pickScreen(px, py) {
    for (const c of this.clusters) {
      const dx = px - c.sx, dy = py - c.sy;
      if (dx * dx + dy * dy <= (c.rpx + 6) * (c.rpx + 6)) return { cluster: c };
    }
    let best = null, bestD = 16 * 16;
    for (const m of this.markers) {
      if (!m.on || m.clustered || !this.layers[m.kind]) continue;
      const dx = px - m.sx, dy = py - m.sy;
      const d = dx * dx + dy * dy;
      if (d < bestD) { bestD = d; best = m; }
    }
    return best ? { inst: best.inst } : null;
  },

  /** Hover handler — owns the HTML tooltip; returns truthy when over a target. */
  hover(px, py) {
    const hit = this.pickScreen(px, py);
    if (!hit) {
      if (this._hover) { this._hover = null; this._tip.style.opacity = '0'; }
      return null;
    }
    const key = hit.cluster ? `c${hit.cluster.sx | 0},${hit.cluster.sy | 0},${hit.cluster.count}` : `i${hit.inst.id}`;
    if (this._hover !== key) {
      this._hover = key;
      this._tip.innerHTML = hit.cluster ? this._clusterTipHTML(hit.cluster) : this._instTipHTML(hit.inst);
      this._tip.style.borderLeftColor = hit.cluster ? 'rgba(140,180,200,0.9)' : CSS_COLOR[hit.inst.kind];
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
  _clusterTipHTML(c) {
    const parts = KINDS.filter(k => c.comp[k])
      .map(k => `<span style="color:${CSS_COLOR[k]}">${c.comp[k]} ${KIND_LABEL[k]}${c.comp[k] > 1 ? 's' : ''}</span>`)
      .join(' · ');
    return `<div class="mt-name">${c.count} platforms</div>
      <div class="mt-sub">${parts}</div>
      <div class="mt-hint">click to zoom in &amp; expand</div>`;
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

    // --- throttled clustering: run when the camera moved or a change is queued
    const moved = this._lastCamPos.distanceToSquared(cp) > 0.02 ||
      this._lastCamQ.angleTo(cam.quaternion) > 0.002;
    const now = performance.now();
    if ((moved || this._clusterDirty) && now - this._lastCluster > CLUSTER_MS) {
      this._lastCluster = now;
      this._clusterDirty = false;
      this._lastCamPos.copy(cp);
      this._lastCamQ.copy(cam.quaternion);
      this._clusterPass();
    }

    // --- per-marker crossfades + instanced miniature placement
    const fades = this._fadeAttr.array;
    const k = Math.min(1, dt * FADE_RATE);
    const counts = { argo: 0, glider: 0, mooring: 0, ctd: 0 };
    for (const m of this.markers) {
      const layerOn = this.layers[m.kind];
      const dist = Math.hypot(m.x - cp.x, GLYPH_Y - cp.y, m.z - cp.z);
      const wantModel = layerOn && !m.clustered && (dist < MODEL_DIST || this.haloTarget === m);
      m.modelT = wantModel ? 1 : 0;
      m.fadeT = (!layerOn || m.clustered) ? 0 : 1 - 0.85 * (m.modelAmt);
      m.modelAmt += (m.modelT - m.modelAmt) * k;
      m.fade += (m.fadeT - m.fade) * k;
      fades[m._idx] = m.fade;
      if (m.modelAmt > 0.03) {
        const im = this.instMesh[m.kind];
        if (im) {
          const s = Math.min(1.7, Math.max(0.6, dist / 26)) * m.modelAmt;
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

    // --- cluster badges keep constant screen size
    const wpp = 2 * Math.tan(THREE.MathUtils.degToRad(cam.fov) * 0.5) / innerHeight; // world/px per unit dist
    for (const c of this.clusters) {
      const spr = c._sprite;
      if (!spr) continue;
      const d = spr.position.distanceTo(cp);
      const sc = c.rpx * 2 * wpp * d;
      spr.scale.set(sc, sc, 1);
    }

    // --- selection halo
    if (this.haloTarget) {
      const m = this.haloTarget;
      const dist = Math.hypot(m.x - cp.x, cp.y, m.z - cp.z);
      const s = Math.min(2.6, Math.max(0.55, dist / 34));
      this.halo.position.set(m.x, 0.06, m.z);
      this.halo.scale.setScalar(s * (1 + 0.06 * Math.sin(elapsed * 2.6)));
      this.halo.rotation.y = elapsed * 0.5;
      this.halo.children[0].material.opacity = 0.75 + 0.2 * Math.sin(elapsed * 2.6);
    }
  }
};

const UP = new THREE.Vector3(0, 1, 0);
