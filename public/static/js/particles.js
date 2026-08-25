// ============================================================================
// VARUNA — Ocean current visualization suite
//   · PARTICLES    : calm flowing tracers drawn as flat "pencil stroke"
//                    ribbons — thick at the head, tapering to a point at the
//                    tail. Density, speed and stroke length respond to the
//                    local current magnitude.
//   · STREAMLINES  : RK2-integrated field lines with animated direction pulses.
//   · VECTORS      : flat 2D dart glyphs on a regular grid, scaled & colored
//                    by magnitude, with a dark underlay for contrast.
// One shared speed ramp (soft cyan → aqua → warm cream) unifies all layers.
// All three layers are independently toggleable and depth/time aware.
// ============================================================================
import * as THREE from 'three';
import { DOMAIN, currentF, toWorld } from './ocean-model.js';
import { Bathy } from './bathy.js';
import { Scene } from './scene.js';

const MAX_N = 2400;      // particle pool (kept intentionally sparse)
const TRAIL = 16;        // trail nodes per particle

// ---------------------------------------------------------------------------
// UNIFIED SPEED RAMP — used by every current layer (JS + GLSL twins)
//   soft cyan → bright aqua → warm cream
// ---------------------------------------------------------------------------
function speedColor(sp, out) {
  const t = Math.min(1, sp / 1.25);
  let r, g, b;
  if (t < 0.5) {
    const k = t / 0.5;
    r = 0.32 + 0.30 * k; g = 0.74 + 0.20 * k; b = 0.87 + 0.13 * k;
  } else {
    const k = (t - 0.5) / 0.5;
    r = 0.62 + 0.38 * k; g = 0.94 + 0.01 * k; b = 1.00 - 0.22 * k;
  }
  out[0] = r; out[1] = g; out[2] = b;
  return out;
}
const RAMP_GLSL = `
  vec3 ramp(float t){
    t = clamp(t, 0.0, 1.0);
    vec3 lo = vec3(0.32, 0.74, 0.87);
    vec3 md = vec3(0.62, 0.94, 1.00);
    vec3 hi = vec3(1.00, 0.95, 0.78);
    return t < 0.5 ? mix(lo, md, t*2.0) : mix(md, hi, t*2.0-1.0);
  }`;

export const Particles = {
  group: null,
  // layer visibility
  showParticles: true, showStreamlines: false, showVectors: false,
  // shared state
  depth: 25, tn: 0.5, speedScale: 1.0, density: 0.65,
  activeN: MAX_N,

  // ---- particle buffers ----
  pos: null, age: null, life: null, spd: null, trails: null,
  trailMesh: null,

  // ---- streamlines ----
  streamMesh: null, _streamDirty: true,
  // ---- vectors ----
  vecMesh: null, _vecDirty: true, _rebuildTimer: 0,

  init() {
    this.group = new THREE.Group();
    Scene.scene.add(this.group);
    this.initParticles();
    this.initStreamlines();
    this.initVectors();
    this.setDensity(this.density);
    this.applyVisibility();
  },

  // ==========================================================================
  // 1 · PARTICLES — flat tapered "pencil stroke" ribbons
  //     Each stroke is a thin triangle-strip lying on the depth plane:
  //     full width at the moving head, narrowing to a point at the tail.
  // ==========================================================================
  initParticles() {
    this.pos = new Float32Array(MAX_N * 2);
    this.age = new Float32Array(MAX_N);
    this.life = new Float32Array(MAX_N);
    this.spd = new Float32Array(MAX_N);
    this.trails = new Float32Array(MAX_N * TRAIL * 3);
    for (let i = 0; i < MAX_N; i++) this.respawn(i, true);

    // ribbon geometry: 2 verts per trail node, quads between node pairs
    const vCount = MAX_N * TRAIL * 2;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(vCount * 3), 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aAlpha', new THREE.BufferAttribute(new Float32Array(vCount), 1).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aSpeed', new THREE.BufferAttribute(new Float32Array(vCount), 1).setUsage(THREE.DynamicDrawUsage));
    // static side attribute (±1 across the stroke → soft edge falloff)
    const side = new Float32Array(vCount);
    for (let v = 0; v < vCount; v += 2) { side[v] = 1; side[v + 1] = -1; }
    geo.setAttribute('aSide', new THREE.BufferAttribute(side, 1));
    // static index buffer
    const idx = new Uint32Array(MAX_N * (TRAIL - 1) * 6);
    let w = 0;
    for (let i = 0; i < MAX_N; i++) {
      for (let k = 0; k < TRAIL - 1; k++) {
        const v0 = (i * TRAIL + k) * 2;
        idx[w++] = v0;     idx[w++] = v0 + 2; idx[w++] = v0 + 1;
        idx[w++] = v0 + 1; idx[w++] = v0 + 2; idx[w++] = v0 + 3;
      }
    }
    geo.setIndex(new THREE.BufferAttribute(idx, 1));

    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      uniforms: { uOpacity: { value: 0.55 } },
      vertexShader: `
        attribute float aAlpha; attribute float aSpeed; attribute float aSide;
        varying float vA; varying float vS; varying float vSide;
        void main(){ vA = aAlpha; vS = aSpeed; vSide = aSide;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `
        varying float vA; varying float vS; varying float vSide;
        uniform float uOpacity;
        ${RAMP_GLSL}
        void main(){
          // soft brush edge across the stroke
          float edge = 1.0 - smoothstep(0.35, 1.0, abs(vSide));
          float a = vA * uOpacity * edge;
          if (a < 0.004) discard;
          gl_FragColor = vec4(ramp(vS/1.25), a);
        }`
    });
    this.trailMesh = new THREE.Mesh(geo, mat);
    this.trailMesh.frustumCulled = false;
    this.trailMesh.renderOrder = 30;
    this.group.add(this.trailMesh);
  },

  /** Magnitude-biased respawn: particles concentrate where currents are strong. */
  respawn(i, randomAge = false) {
    let lon = 0, lat = 0, ok = false;
    for (let t = 0; t < 26 && !ok; t++) {
      lon = DOMAIN.lon0 + Math.random() * (DOMAIN.lon1 - DOMAIN.lon0);
      lat = DOMAIN.lat0 + Math.random() * (DOMAIN.lat1 - DOMAIN.lat0);
      if (Bathy.oceanDepth(lon, lat) < this.depth + 10) continue;
      const [u, v] = currentF(lon, lat, this.depth, this.tn);
      const sp = Math.sqrt(u * u + v * v);
      // rejection sampling on |u| → particle DENSITY responds to magnitude
      const p = 0.08 + 0.92 * Math.pow(Math.min(1, sp / 0.9), 1.4);
      ok = Math.random() < p;
    }
    this.pos[i * 2] = lon; this.pos[i * 2 + 1] = lat;
    this.age[i] = randomAge ? Math.random() * 8 : 0;
    this.life[i] = 7 + Math.random() * 7;
    this.spd[i] = 0;
    const [x, z] = toWorld(lon, lat);
    const y = -(this.depth / 1000) * Scene.ve;
    for (let k = 0; k < TRAIL; k++) {
      const o = (i * TRAIL + k) * 3;
      this.trails[o] = x; this.trails[o + 1] = y; this.trails[o + 2] = z;
    }
  },

  updateParticles(dt) {
    const y = -(this.depth / 1000) * Scene.ve;
    const adv = dt * 1.5 * this.speedScale;
    const N = this.activeN;
    for (let i = 0; i < N; i++) {
      let lon = this.pos[i * 2], lat = this.pos[i * 2 + 1];
      const [u, v] = currentF(lon, lat, this.depth, this.tn);
      const sp = Math.sqrt(u * u + v * v);
      this.spd[i] = sp;
      lon += u * adv; lat += v * adv;
      this.age[i] += dt;
      if (this.age[i] > this.life[i] ||
          lon < DOMAIN.lon0 || lon > DOMAIN.lon1 || lat < DOMAIN.lat0 || lat > DOMAIN.lat1 ||
          Bathy.oceanDepth(lon, lat) < this.depth + 5 || sp < 0.012) {
        this.respawn(i);
        continue;
      }
      this.pos[i * 2] = lon; this.pos[i * 2 + 1] = lat;
      const base = i * TRAIL * 3;
      for (let k = TRAIL - 1; k > 0; k--) {
        this.trails[base + k * 3] = this.trails[base + (k - 1) * 3];
        this.trails[base + k * 3 + 1] = this.trails[base + (k - 1) * 3 + 1];
        this.trails[base + k * 3 + 2] = this.trails[base + (k - 1) * 3 + 2];
      }
      const [x, z] = toWorld(lon, lat);
      this.trails[base] = x; this.trails[base + 1] = y; this.trails[base + 2] = z;
    }

    // ---- build pencil-stroke ribbons ----
    const g = this.trailMesh.geometry;
    const P = g.attributes.position.array;
    const A = g.attributes.aAlpha.array;
    const S = g.attributes.aSpeed.array;
    for (let i = 0; i < MAX_N; i++) {
      const on = i < N;
      const sp = this.spd[i];
      // STROKE LENGTH responds to magnitude: slow water = short dab,
      // jets = long confident strokes
      const effLen = 4 + (TRAIL - 4) * Math.min(1, sp / 1.0);
      const fadeIn = Math.min(1, this.age[i] * 2.0);
      const fadeOut = Math.min(1, (this.life[i] - this.age[i]) * 1.5);
      const vis = on ? fadeIn * Math.max(0, fadeOut) : 0;
      // stroke width responds gently to magnitude
      const headW = 0.016 + 0.050 * Math.min(1, sp / 1.0);
      const base = i * TRAIL * 3;
      let px = 0, pz = 1;                      // perpendicular fallback
      for (let k = 0; k < TRAIL; k++) {
        const o = base + k * 3;
        const cx = this.trails[o], cy = this.trails[o + 1], cz = this.trails[o + 2];
        // motion direction: from the next-older node toward this node
        const o2 = base + Math.min(k + 1, TRAIL - 1) * 3;
        const dx = cx - this.trails[o2], dz = cz - this.trails[o2 + 2];
        const dl = Math.sqrt(dx * dx + dz * dz);
        if (dl > 1e-6) { px = -dz / dl; pz = dx / dl; }
        // taper: full width at head (k=0) → point at tail
        const taper = Math.max(0, 1 - k / effLen);
        const hw = headW * Math.pow(taper, 0.6);
        const a = vis * (0.30 + 0.70 * taper);
        const vb = (i * TRAIL + k) * 2;
        const w = vb * 3;
        P[w]     = cx + px * hw; P[w + 1] = cy; P[w + 2] = cz + pz * hw;
        P[w + 3] = cx - px * hw; P[w + 4] = cy; P[w + 5] = cz - pz * hw;
        A[vb] = a; A[vb + 1] = a;
        S[vb] = sp; S[vb + 1] = sp;
      }
    }
    g.attributes.position.needsUpdate = true;
    g.attributes.aAlpha.needsUpdate = true;
    g.attributes.aSpeed.needsUpdate = true;
  },

  // ==========================================================================
  // 2 · STREAMLINES — steady field lines with animated direction pulses
  // ==========================================================================
  initStreamlines() {
    const geo = new THREE.BufferGeometry();
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uTime: { value: 0 }, uOpacity: { value: 0.8 } },
      vertexShader: `
        attribute float aArc; attribute float aSpeed; attribute float aPhase;
        varying float vArc; varying float vS; varying float vPh;
        void main(){ vArc = aArc; vS = aSpeed; vPh = aPhase;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `
        varying float vArc; varying float vS; varying float vPh;
        uniform float uTime; uniform float uOpacity;
        ${RAMP_GLSL}
        void main(){
          vec3 col = ramp(vS/1.25);
          // animated pulse travelling along the line = direction cue
          float ph = fract(vArc * 2.2 - uTime * (0.10 + 0.22*min(vS,1.2)) - vPh);
          float pulse = smoothstep(0.75, 0.98, ph) * (1.0 - smoothstep(0.98, 1.0, ph));
          // ends fade so lines don't terminate abruptly
          float endFade = smoothstep(0.0, 0.07, vArc) * smoothstep(1.0, 0.93, vArc);
          float a = (0.16 + 0.50 * pulse) * endFade * uOpacity;
          gl_FragColor = vec4(col, a);
        }`
    });
    this.streamMesh = new THREE.LineSegments(geo, mat);
    this.streamMesh.frustumCulled = false;
    this.streamMesh.renderOrder = 29;
    this.group.add(this.streamMesh);
  },

  buildStreamlines() {
    const d = this.depth, tn = this.tn;
    const y = -(d / 1000) * Scene.ve;
    const positions = [], arcs = [], speeds = [], phases = [];
    const NX = 22, NY = 17;
    const h = 0.22;               // integration step (deg)
    const maxSteps = 110;
    for (let j = 0; j < NY; j++) {
      for (let i = 0; i < NX; i++) {
        const lon0 = DOMAIN.lon0 + (i + 0.25 + Math.random() * 0.5) / NX * (DOMAIN.lon1 - DOMAIN.lon0);
        const lat0 = DOMAIN.lat0 + (j + 0.25 + Math.random() * 0.5) / NY * (DOMAIN.lat1 - DOMAIN.lat0);
        if (Bathy.oceanDepth(lon0, lat0) < d + 12) continue;
        const [u0, v0] = currentF(lon0, lat0, d, tn);
        const sp0 = Math.sqrt(u0 * u0 + v0 * v0);
        if (sp0 < 0.05) continue;
        // integrate forward + backward (RK2 midpoint)
        const line = [[lon0, lat0, sp0]];
        for (const dir of [1, -1]) {
          let lon = lon0, lat = lat0;
          for (let s = 0; s < maxSteps * (dir > 0 ? 0.72 : 0.28); s++) {
            const [u1, v1] = currentF(lon, lat, d, tn);
            const s1 = Math.sqrt(u1 * u1 + v1 * v1);
            if (s1 < 0.03) break;
            const ml = lon + dir * h * u1 / s1 * 0.5, mt = lat + dir * h * v1 / s1 * 0.5;
            const [u2, v2] = currentF(ml, mt, d, tn);
            const s2 = Math.sqrt(u2 * u2 + v2 * v2);
            if (s2 < 0.03) break;
            lon += dir * h * u2 / s2; lat += dir * h * v2 / s2;
            if (lon < DOMAIN.lon0 || lon > DOMAIN.lon1 || lat < DOMAIN.lat0 || lat > DOMAIN.lat1) break;
            if (Bathy.oceanDepth(lon, lat) < d + 8) break;
            if (dir > 0) line.push([lon, lat, s2]); else line.unshift([lon, lat, s2]);
          }
        }
        if (line.length < 6) continue;
        const phase = Math.random();
        const L = line.length;
        for (let k = 0; k < L - 1; k++) {
          const [aLon, aLat, aSp] = line[k];
          const [bLon, bLat, bSp] = line[k + 1];
          const [ax, az] = toWorld(aLon, aLat);
          const [bx, bz] = toWorld(bLon, bLat);
          positions.push(ax, y, az, bx, y, bz);
          arcs.push(k / (L - 1), (k + 1) / (L - 1));
          speeds.push(aSp, bSp);
          phases.push(phase, phase);
        }
      }
    }
    const geo = this.streamMesh.geometry;
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('aArc', new THREE.Float32BufferAttribute(arcs, 1));
    geo.setAttribute('aSpeed', new THREE.Float32BufferAttribute(speeds, 1));
    geo.setAttribute('aPhase', new THREE.Float32BufferAttribute(phases, 1));
    this._streamDirty = false;
  },

  // ==========================================================================
  // 3 · VECTORS — flat 2D dart glyphs lying on the slice plane.
  //     Each instance carries a bright ramp-colored dart plus a slightly
  //     larger dark underlay baked into the same geometry (vertex colors),
  //     so glyphs stay legible over any background.
  // ==========================================================================
  initVectors() {
    const geo = buildDartGeometry();
    const NXv = 24, NYv = 18;
    this._vecGrid = { NXv, NYv };
    const mat = new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, opacity: 0.95,
      side: THREE.DoubleSide, depthWrite: false
    });
    this.vecMesh = new THREE.InstancedMesh(geo, mat, NXv * NYv);
    this.vecMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.vecMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(NXv * NYv * 3), 3);
    this.vecMesh.frustumCulled = false;
    this.vecMesh.renderOrder = 28;
    this.group.add(this.vecMesh);
  },

  buildVectors() {
    const { NXv, NYv } = this._vecGrid;
    const d = this.depth, tn = this.tn;
    const y = -(d / 1000) * Scene.ve;
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);
    const c = [0, 0, 0];
    let n = 0;
    for (let j = 0; j < NYv; j++) {
      for (let i = 0; i < NXv; i++) {
        const lon = DOMAIN.lon0 + (i + 0.5) / NXv * (DOMAIN.lon1 - DOMAIN.lon0);
        const lat = DOMAIN.lat0 + (j + 0.5) / NYv * (DOMAIN.lat1 - DOMAIN.lat0);
        if (Bathy.oceanDepth(lon, lat) < d + 10) continue;
        const [u, v] = currentF(lon, lat, d, tn);
        const sp = Math.sqrt(u * u + v * v);
        if (sp < 0.03) continue;
        const [x, z] = toWorld(lon, lat);
        // tiny lift avoids z-fighting with the field slice plane
        p.set(x, y + 0.035, z);
        q.setFromAxisAngle(up, Math.atan2(v, u));
        const len = 0.55 + 1.85 * Math.min(1, sp / 1.1);
        const wid = 0.70 + 0.45 * Math.min(1, sp / 1.1);
        s.set(len, 1, wid);
        m.compose(p, q, s);
        this.vecMesh.setMatrixAt(n, m);
        speedColor(sp, c);
        this.vecMesh.instanceColor.setXYZ(n, c[0], c[1], c[2]);
        n++;
      }
    }
    this.vecMesh.count = n;
    this.vecMesh.instanceMatrix.needsUpdate = true;
    this.vecMesh.instanceColor.needsUpdate = true;
    this._vecDirty = false;
  },

  // ==========================================================================
  // shared API
  // ==========================================================================
  setDepth(d) {
    this.depth = Math.min(d, 1500);
    const N = this.activeN;
    for (let i = 0; i < N; i++) this.respawn(i, true);
    this._streamDirty = true; this._vecDirty = true;
  },

  setTime(tn) {
    this.tn = tn;
    this._streamDirty = true; this._vecDirty = true;
  },

  /** density slider 0..1 → particle count + stroke brightness */
  setDensity(f) {
    this.density = f;
    this.activeN = Math.round(MAX_N * (0.15 + 0.85 * f));
    this.trailMesh.material.uniforms.uOpacity.value = 0.34 + f * 0.36;
    this.speedScale = 0.55 + f * 0.75;
  },

  setLayer(which, on) {
    if (which === 'particles') this.showParticles = on;
    else if (which === 'streamlines') this.showStreamlines = on;
    else if (which === 'vectors') this.showVectors = on;
    this.applyVisibility();
  },

  applyVisibility() {
    this.trailMesh.visible = this.showParticles;
    this.streamMesh.visible = this.showStreamlines;
    this.vecMesh.visible = this.showVectors;
  },

  // legacy master switch (kept for tour compatibility)
  setVisible(v) { this.setLayer('particles', v); },

  update(dt, elapsed) {
    if (this.showParticles) this.updateParticles(dt);
    if (this.streamMesh) this.streamMesh.material.uniforms.uTime.value = elapsed || 0;
    // throttled rebuilds of the derived (static) layers
    this._rebuildTimer -= dt;
    if (this._rebuildTimer <= 0) {
      if (this.showStreamlines && this._streamDirty) { this.buildStreamlines(); this._rebuildTimer = 0.25; }
      else if (this.showVectors && this._vecDirty) { this.buildVectors(); this._rebuildTimer = 0.25; }
    }
  }
};

// ---------------------------------------------------------------------------
// Flat dart glyph (XZ plane, points +X, unit length).
// Two layers in one geometry:
//   · dark underlay dart (slightly larger, below)  → contrast on any background
//   · bright dart (vertex color white → tinted by instance ramp color, above)
// ---------------------------------------------------------------------------
function buildDartGeometry() {
  // dart outline: tip / back-left / notch / back-right
  const bright = { tip: [1.00, 0], bl: [0.00, 0.155], notch: [0.21, 0], br: [0.00, -0.155], y: 0.006, col: [1, 1, 1] };
  const shadow = { tip: [1.055, 0], bl: [-0.045, 0.205], notch: [0.175, 0], br: [-0.045, -0.205], y: -0.006, col: [0.05, 0.09, 0.14] };
  const pos = [], col = [], idx = [];
  let vo = 0;
  for (const L of [shadow, bright]) {
    pos.push(
      L.tip[0], L.y, L.tip[1],
      L.bl[0], L.y, L.bl[1],
      L.notch[0], L.y, L.notch[1],
      L.br[0], L.y, L.br[1]
    );
    for (let k = 0; k < 4; k++) col.push(L.col[0], L.col[1], L.col[2]);
    idx.push(vo, vo + 1, vo + 2, vo, vo + 2, vo + 3);
    vo += 4;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  const norm = new Float32Array(pos.length);
  for (let k = 1; k < norm.length; k += 3) norm[k] = 1;
  geo.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  geo.setIndex(idx);
  return geo;
}
