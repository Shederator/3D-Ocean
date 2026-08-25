// ============================================================================
// VARUNA — Ocean current visualization suite
//   · PARTICLES    : thousands of subtle flowing tracers advected through the
//                    model velocity field. Density (rejection-sampled), speed
//                    and trail length all respond to local current magnitude.
//   · STREAMLINES  : RK2-integrated field lines with animated direction pulses.
//   · VECTORS      : instanced arrow glyphs on a regular grid, scaled &
//                    colored by magnitude.
// All three layers are independently toggleable and depth/time aware.
// ============================================================================
import * as THREE from 'three';
import { DOMAIN, currentF, toWorld } from './ocean-model.js';
import { Bathy } from './bathy.js';
import { Scene } from './scene.js';

const MAX_N = 5200;      // particle pool
const TRAIL = 22;        // max trail nodes per particle

// shared professional speed ramp: deep teal → aqua → warm white
function speedColor(sp, out) {
  const t = Math.min(1, sp / 1.25);
  let r, g, b;
  if (t < 0.5) {
    const k = t / 0.5;
    r = 0.10 + 0.25 * k; g = 0.45 + 0.40 * k; b = 0.62 + 0.33 * k;
  } else {
    const k = (t - 0.5) / 0.5;
    r = 0.35 + 0.63 * k; g = 0.85 + 0.12 * k; b = 0.95 - 0.11 * k;
  }
  out[0] = r; out[1] = g; out[2] = b;
  return out;
}

export const Particles = {
  group: null,
  // layer visibility
  showParticles: true, showStreamlines: false, showVectors: false,
  // shared state
  depth: 25, tn: 0.5, speedScale: 1.0, density: 0.65,
  activeN: MAX_N,

  // ---- particle buffers ----
  pos: null, age: null, life: null, spd: null, trails: null,
  trailMesh: null, headMesh: null,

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
    this.applyVisibility();
  },

  // ==========================================================================
  // 1 · PARTICLES
  // ==========================================================================
  initParticles() {
    this.pos = new Float32Array(MAX_N * 2);
    this.age = new Float32Array(MAX_N);
    this.life = new Float32Array(MAX_N);
    this.spd = new Float32Array(MAX_N);
    this.trails = new Float32Array(MAX_N * TRAIL * 3);
    for (let i = 0; i < MAX_N; i++) this.respawn(i, true);

    // trail line segments
    const segCount = MAX_N * (TRAIL - 1);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(segCount * 2 * 3), 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aAlpha', new THREE.BufferAttribute(new Float32Array(segCount * 2), 1).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aSpeed', new THREE.BufferAttribute(new Float32Array(segCount * 2), 1).setUsage(THREE.DynamicDrawUsage));
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uOpacity: { value: 0.55 } },
      vertexShader: `
        attribute float aAlpha; attribute float aSpeed;
        varying float vA; varying float vS;
        void main(){ vA = aAlpha; vS = aSpeed;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `
        varying float vA; varying float vS; uniform float uOpacity;
        vec3 ramp(float t){
          t = clamp(t, 0.0, 1.0);
          vec3 lo = vec3(0.10, 0.45, 0.62);
          vec3 md = vec3(0.35, 0.85, 0.95);
          vec3 hi = vec3(0.98, 0.97, 0.84);
          return t < 0.5 ? mix(lo, md, t*2.0) : mix(md, hi, t*2.0-1.0);
        }
        void main(){
          vec3 col = ramp(vS/1.25);
          gl_FragColor = vec4(col, vA * uOpacity);
        }`
    });
    this.trailMesh = new THREE.LineSegments(geo, mat);
    this.trailMesh.frustumCulled = false;
    this.trailMesh.renderOrder = 30;
    this.group.add(this.trailMesh);

    // bright particle heads (points)
    const hGeo = new THREE.BufferGeometry();
    hGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(MAX_N * 3), 3).setUsage(THREE.DynamicDrawUsage));
    hGeo.setAttribute('aAlpha', new THREE.BufferAttribute(new Float32Array(MAX_N), 1).setUsage(THREE.DynamicDrawUsage));
    hGeo.setAttribute('aSpeed', new THREE.BufferAttribute(new Float32Array(MAX_N), 1).setUsage(THREE.DynamicDrawUsage));
    const hMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uOpacity: { value: 0.8 } },
      vertexShader: `
        attribute float aAlpha; attribute float aSpeed;
        varying float vA; varying float vS;
        void main(){
          vA = aAlpha; vS = aSpeed;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = clamp((1.4 + aSpeed*2.2) * 130.0 / -mv.z, 1.0, 5.0);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        varying float vA; varying float vS; uniform float uOpacity;
        vec3 ramp(float t){
          t = clamp(t, 0.0, 1.0);
          vec3 lo = vec3(0.10, 0.45, 0.62);
          vec3 md = vec3(0.35, 0.85, 0.95);
          vec3 hi = vec3(0.98, 0.97, 0.84);
          return t < 0.5 ? mix(lo, md, t*2.0) : mix(md, hi, t*2.0-1.0);
        }
        void main(){
          vec2 d = gl_PointCoord - 0.5;
          float r2 = dot(d, d);
          if (r2 > 0.25) discard;
          float soft = smoothstep(0.25, 0.02, r2);
          gl_FragColor = vec4(ramp(vS/1.25), vA * uOpacity * soft);
        }`
    });
    this.headMesh = new THREE.Points(hGeo, hMat);
    this.headMesh.frustumCulled = false;
    this.headMesh.renderOrder = 31;
    this.group.add(this.headMesh);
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
      const p = 0.10 + 0.90 * Math.pow(Math.min(1, sp / 0.85), 1.25);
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
    const adv = dt * 1.35 * this.speedScale;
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

    // ---- write GPU buffers ----
    const tg = this.trailMesh.geometry;
    const P = tg.attributes.position.array, A = tg.attributes.aAlpha.array, S = tg.attributes.aSpeed.array;
    const hg = this.headMesh.geometry;
    const HP = hg.attributes.position.array, HA = hg.attributes.aAlpha.array, HS = hg.attributes.aSpeed.array;
    let w = 0, wa = 0;
    for (let i = 0; i < MAX_N; i++) {
      const on = i < N;
      const sp = this.spd[i];
      // TRAIL LENGTH responds to magnitude: slow water = short whisper,
      // jets = long comet tails
      const effLen = on ? 4 + (TRAIL - 4) * Math.min(1, sp / 1.05) : 0;
      const fadeIn = Math.min(1, this.age[i] * 2.0);
      const fadeOut = Math.min(1, (this.life[i] - this.age[i]) * 1.5);
      const vis = on ? fadeIn * Math.max(0, fadeOut) : 0;
      const base = i * TRAIL * 3;
      for (let k = 0; k < TRAIL - 1; k++) {
        const o0 = base + k * 3, o1 = o0 + 3;
        P[w] = this.trails[o0]; P[w + 1] = this.trails[o0 + 1]; P[w + 2] = this.trails[o0 + 2];
        P[w + 3] = this.trails[o1]; P[w + 4] = this.trails[o1 + 1]; P[w + 5] = this.trails[o1 + 2];
        w += 6;
        const a0 = Math.max(0, 1 - k / effLen) * vis;
        const a1 = Math.max(0, 1 - (k + 1) / effLen) * vis;
        A[wa] = a0 * a0; A[wa + 1] = a1 * a1;   // quadratic falloff = softer tail
        S[wa] = sp; S[wa + 1] = sp;
        wa += 2;
      }
      HP[i * 3] = this.trails[base]; HP[i * 3 + 1] = this.trails[base + 1]; HP[i * 3 + 2] = this.trails[base + 2];
      HA[i] = vis; HS[i] = sp;
    }
    tg.attributes.position.needsUpdate = true;
    tg.attributes.aAlpha.needsUpdate = true;
    tg.attributes.aSpeed.needsUpdate = true;
    hg.attributes.position.needsUpdate = true;
    hg.attributes.aAlpha.needsUpdate = true;
    hg.attributes.aSpeed.needsUpdate = true;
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
        vec3 ramp(float t){
          t = clamp(t, 0.0, 1.0);
          vec3 lo = vec3(0.10, 0.45, 0.62);
          vec3 md = vec3(0.35, 0.85, 0.95);
          vec3 hi = vec3(0.98, 0.97, 0.84);
          return t < 0.5 ? mix(lo, md, t*2.0) : mix(md, hi, t*2.0-1.0);
        }
        void main(){
          vec3 col = ramp(vS/1.25);
          // animated pulse travelling along the line = direction cue
          float ph = fract(vArc * 2.2 - uTime * (0.10 + 0.22*min(vS,1.2)) - vPh);
          float pulse = smoothstep(0.75, 0.98, ph) * (1.0 - smoothstep(0.98, 1.0, ph));
          // ends fade so lines don't terminate abruptly
          float endFade = smoothstep(0.0, 0.07, vArc) * smoothstep(1.0, 0.93, vArc);
          float a = (0.20 + 0.55 * pulse) * endFade * uOpacity;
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
    const NX = 24, NY = 19;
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
  // 3 · VECTORS — instanced arrow glyphs on a regular grid
  // ==========================================================================
  initVectors() {
    // arrow pointing +X, unit length: shaft (75%) + head (25%)
    const shaft = new THREE.CylinderGeometry(0.022, 0.022, 0.72, 5);
    shaft.rotateZ(-Math.PI / 2);
    shaft.translate(0.36, 0, 0);
    const head = new THREE.ConeGeometry(0.075, 0.28, 7);
    head.rotateZ(-Math.PI / 2);
    head.translate(0.86, 0, 0);
    const arrowGeo = mergeGeoms([shaft, head]);
    const NXv = 27, NYv = 21;
    this._vecGrid = { NXv, NYv };
    const mat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.85, depthWrite: false });
    this.vecMesh = new THREE.InstancedMesh(arrowGeo, mat, NXv * NYv);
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
        p.set(x, y, z);
        q.setFromAxisAngle(up, Math.atan2(v, u));
        const len = 0.55 + 2.0 * Math.min(1, sp / 1.1);
        s.set(len, Math.min(1.6, 0.8 + sp * 0.7), Math.min(1.6, 0.8 + sp * 0.7));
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

  /** density slider 0..1 → particle count + trail brightness */
  setDensity(f) {
    this.density = f;
    this.activeN = Math.round(MAX_N * (0.12 + 0.88 * f));
    this.trailMesh.material.uniforms.uOpacity.value = 0.30 + f * 0.45;
    this.headMesh.material.uniforms.uOpacity.value = 0.55 + f * 0.40;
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
    this.headMesh.visible = this.showParticles;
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

// minimal geometry merge (avoids importing BufferGeometryUtils)
function mergeGeoms(geoms) {
  let vCount = 0, iCount = 0;
  for (const g of geoms) { vCount += g.attributes.position.count; iCount += g.index.count; }
  const pos = new Float32Array(vCount * 3);
  const norm = new Float32Array(vCount * 3);
  const idx = new Uint16Array(iCount);
  let vo = 0, io = 0;
  for (const g of geoms) {
    pos.set(g.attributes.position.array, vo * 3);
    norm.set(g.attributes.normal.array, vo * 3);
    const gi = g.index.array;
    for (let k = 0; k < gi.length; k++) idx[io + k] = gi[k] + vo;
    vo += g.attributes.position.count;
    io += gi.length;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  return out;
}
