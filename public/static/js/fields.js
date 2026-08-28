// ============================================================================
// VARUNA — Model field renderers (real-data atlases)
//  · Depth slice  : GPU plane sampling the real-data atlas at depth D
//  · Volume       : stack of translucent GPU slices (volumetric scattering feel)
//  · Section      : vertical curtain along a great-line transect
//  · Isosurface   : CPU marching cubes over the real gridded field
// ============================================================================
import * as THREE from 'three';
import { DOMAIN, FIELD_GLSL, VARIABLES, VAR_INDEX, fieldSampleJS, toWorld, REAL, GRID } from './ocean-model.js';
import { LUT_N } from './grid-core.js';
import { Bathy } from './bathy.js';
import { cmapBytes } from './colormaps.js';
import { Scene, W, H } from './scene.js';

const COMMON_UNIFORMS = () => ({
  uBathy: { value: Scene.bathyTex },
  uCmap: { value: null },
  uAtlas: { value: null },
  uChlSurf: { value: null },
  uLut1: { value: null },
  uLut2: { value: null },
  uChlGeo1: { value: new THREE.Vector4(38, -28, 0.5, 0.5) },
  uChlGeo2: { value: new THREE.Vector2(148, 116) },
  uTimeN: { value: 0.5 },
  uVarId: { value: 0 },
  uRange: { value: new THREE.Vector2(0, 32) },
  uLogScale: { value: 0 },
  uAnomaly: { value: 0 }
});

function makeFloatTex(data, w, h) {
  const tex = new THREE.DataTexture(data, w, h, THREE.RedFormat, THREE.FloatType);
  tex.magFilter = THREE.NearestFilter;   // shader does its own bilinear
  tex.minFilter = THREE.NearestFilter;
  tex.needsUpdate = true;
  return tex;
}

export const Fields = {
  group: null,
  sliceMesh: null, volumeMesh: null, sectionMesh: null, isoMesh: null,
  cmapTex: null,
  uniformSets: [],
  state: null,

  init(state) {
    this.state = state;
    this.group = new THREE.Group();
    Scene.scene.add(this.group);
    this.cmapTex = new THREE.DataTexture(cmapBytes('thermal'), 256, 1, THREE.RGBAFormat);
    this.cmapTex.needsUpdate = true;
    this.buildDataTextures();
    this.buildSlice();
    this.buildVolume();
    this.buildSection();
    this.isoGroup = new THREE.Group();
    this.group.add(this.isoGroup);
  },

  // upload the decoded real-data atlases as float textures
  buildDataTextures() {
    const AW = GRID.nz * GRID.nx, AH = GRID.months * GRID.ny;
    const a = REAL.atlases;
    // per-texel speed atlas |u,v| for the GPU
    const spd = new Float32Array(a.u.length);
    for (let i = 0; i < spd.length; i++) {
      const u = a.u[i], v = a.v[i];
      spd[i] = Math.sqrt(u * u + v * v);
    }
    this.atlasTex = {
      temp: makeFloatTex(a.temp, AW, AH),
      sal: makeFloatTex(a.sal, AW, AH),
      speed: makeFloatTex(spd, AW, AH),
      chl: null,                          // chl uses uChlSurf path in the shader
      oxy: makeFloatTex(a.oxy, AW, AH)
    };
    this.atlasTex.chl = this.atlasTex.temp;   // placeholder binding (unused branch)
    const cm = REAL.chl.meta;
    this.chlSurfTex = makeFloatTex(REAL.chl.data, cm.nx, cm.ny * 12);
    const mkLut = (arr) => {
      const t = new THREE.DataTexture(arr, LUT_N, 1, THREE.RGBAFormat, THREE.FloatType);
      t.magFilter = THREE.LinearFilter;
      t.minFilter = THREE.LinearFilter;
      t.needsUpdate = true;
      return t;
    };
    this.lut1Tex = mkLut(REAL.lut.lut1);
    this.lut2Tex = mkLut(REAL.lut.lut2);
    this.chlGeo1 = new THREE.Vector4(cm.lon0c, cm.lat0c, cm.dx, cm.dy);
    this.chlGeo2 = new THREE.Vector2(cm.nx, cm.ny);
  },

  registerUniforms(u) {
    u.uCmap.value = this.cmapTex;
    u.uAtlas.value = this.atlasTex.temp;
    u.uChlSurf.value = this.chlSurfTex;
    u.uLut1.value = this.lut1Tex;
    u.uLut2.value = this.lut2Tex;
    u.uChlGeo1.value.copy(this.chlGeo1);
    u.uChlGeo2.value.copy(this.chlGeo2);
    this.uniformSets.push(u);
  },

  /**
   * TIME MACHINE hook — REAL.* just swapped to a different year's decoded
   * atlases; the GPU copies are stale. Dispose them, rebuild from REAL, and
   * rebind every registered uniform set (slice, volume stack, section).
   * The LUT textures are year-independent (chl depth structure) and are kept.
   */
  rebuildDataTextures() {
    const old = [this.atlasTex.temp, this.atlasTex.sal, this.atlasTex.speed,
                 this.atlasTex.oxy, this.chlSurfTex];
    const keepLut1 = this.lut1Tex, keepLut2 = this.lut2Tex;
    this.buildDataTextures();
    this.lut1Tex.dispose(); this.lut2Tex.dispose();       // rebuilt copies unneeded
    this.lut1Tex = keepLut1; this.lut2Tex = keepLut2;
    const varTex = this.atlasTex[this.state?.varId] || this.atlasTex.temp;
    for (const u of this.uniformSets) {
      u.uAtlas.value = varTex;
      u.uChlSurf.value = this.chlSurfTex;
      u.uLut1.value = this.lut1Tex;
      u.uLut2.value = this.lut2Tex;
      u.uChlGeo1.value.copy(this.chlGeo1);
      u.uChlGeo2.value.copy(this.chlGeo2);
    }
    for (const t of old) if (t) t.dispose();
  },

  // ------------------------------------------------------------ depth slice
  buildSlice() {
    const geo = new THREE.PlaneGeometry(W, H, 2, 2);
    geo.rotateX(-Math.PI / 2);
    const uniforms = { ...COMMON_UNIFORMS(), uDepth: { value: 50 }, uVE: { value: Scene.ve }, uOpacity: { value: 0.96 } };
    const mat = new THREE.ShaderMaterial({
      transparent: true, side: THREE.DoubleSide, depthWrite: false,
      uniforms,
      vertexShader: `
        uniform float uDepth; uniform float uVE;
        varying vec2 vLL;
        void main(){
          vLL = vec2(position.x + 75.0, -position.z + 1.0);
          vec3 p = position;
          p.y = -(uDepth/1000.0) * uVE;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: `
        ${FIELD_GLSL}
        uniform float uDepth; uniform float uOpacity;
        varying vec2 vLL;
        void main(){
          float b = bathyAt(vLL);
          if (b > -2.0) discard;            // land only
          // bottom-following fill: on shelf shallower than the slice depth,
          // sample at the local seafloor so the field reaches the coastline
          // with no blue gap between water and land
          float dEff = min(uDepth, max(2.0, -b - 1.0));
          float v = fieldSample(vLL, dEff, uTimeN);
          vec3 col = cmapColor(v);
          // subtle contour lines of normalized value
          float nv = normValue(v);
          float band = abs(fract(nv*12.0)-0.5);
          col *= 1.0 - smoothstep(0.06,0.0,band)*0.18;
          // gentle darkening where the slice hugs the bottom (shelf hint)
          float shelf = clamp((uDepth - dEff) / max(uDepth, 1.0), 0.0, 1.0);
          col *= 1.0 - 0.14 * shelf;
          gl_FragColor = vec4(col, uOpacity);
        }`
    });
    this.registerUniforms(uniforms);
    this.sliceMesh = new THREE.Mesh(geo, mat);
    this.sliceMesh.renderOrder = 20;
    this.group.add(this.sliceMesh);
  },

  // ---------------------------------------------------------------- volume
  buildVolume() {
    const N = 26;
    this.volumeMesh = new THREE.Group();
    // depth levels: dense near surface, sparse deep (like real model z-levels)
    const depths = [];
    for (let i = 0; i < N; i++) {
      const t = i / (N - 1);
      depths.push(4 + 5496 * Math.pow(t, 2.1));
    }
    this.volumeDepths = depths;
    const geo = new THREE.PlaneGeometry(W, H, 2, 2);
    geo.rotateX(-Math.PI / 2);
    for (const d of depths) {
      const uniforms = { ...COMMON_UNIFORMS(), uDepth: { value: d }, uVE: { value: Scene.ve }, uOpacity: { value: 0.16 } };
      const mat = new THREE.ShaderMaterial({
        transparent: true, side: THREE.DoubleSide, depthWrite: false, blending: THREE.NormalBlending,
        uniforms,
        vertexShader: `
          uniform float uDepth; uniform float uVE;
          varying vec2 vLL;
          void main(){
            vLL = vec2(position.x + 75.0, -position.z + 1.0);
            vec3 p = position; p.y = -(uDepth/1000.0)*uVE;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
          }`,
        fragmentShader: `
          ${FIELD_GLSL}
          uniform float uDepth; uniform float uOpacity;
          varying vec2 vLL;
          void main(){
            float b = bathyAt(vLL);
            if (b > -2.0) discard;                       // land
            // deep layers stay clipped by the shelf, but the shallowest
            // layer hugs the seafloor to close the coastline gap
            if (uDepth > 6.0 && b > -uDepth - 2.0) discard;
            float dEff = min(uDepth, max(2.0, -b - 1.0));
            float v = fieldSample(vLL, dEff, uTimeN);
            float nv = normValue(v);
            // emphasize extremes for volumetric readability
            float w = 0.35 + 0.65*pow(abs(nv-0.5)*2.0, 1.3);
            gl_FragColor = vec4(cmapColor(v), uOpacity * w);
          }`
      });
      this.registerUniforms(uniforms);
      const m = new THREE.Mesh(geo, mat);
      m.renderOrder = 18;
      m.userData.depth = d;
      this.volumeMesh.add(m);
    }
    this.group.add(this.volumeMesh);
  },

  // --------------------------------------------------------------- section
  buildSection() {
    // curtain along a transect A->B, 160 segments x 90 depth rows
    const segs = 160, rows = 90;
    const geo = new THREE.PlaneGeometry(1, 1, segs, rows);
    const uniforms = {
      ...COMMON_UNIFORMS(),
      uA: { value: new THREE.Vector2(45, 9) }, uB: { value: new THREE.Vector2(78, 9) },
      uVE: { value: Scene.ve }, uMaxDepth: { value: 5500 }, uOpacity: { value: 0.98 }
    };
    const mat = new THREE.ShaderMaterial({
      transparent: true, side: THREE.DoubleSide, depthWrite: false,
      uniforms,
      vertexShader: `
        uniform vec2 uA; uniform vec2 uB; uniform float uVE; uniform float uMaxDepth;
        varying vec2 vLL; varying float vD;
        void main(){
          float s = uv.x;         // along-track
          float q = 1.0 - uv.y;   // 0 surface -> 1 bottom
          vLL = mix(uA, uB, s);
          vD = q * uMaxDepth;
          vec3 p = vec3(vLL.x - 75.0, -(vD/1000.0)*uVE, -(vLL.y - 1.0));
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: `
        ${FIELD_GLSL}
        uniform float uOpacity;
        varying vec2 vLL; varying float vD;
        void main(){
          float b = bathyAt(vLL);
          if (b > -vD - 2.0) discard;
          float v = fieldSample(vLL, vD, uTimeN);
          vec3 col = cmapColor(v);
          float nv = normValue(v);
          float band = abs(fract(nv*14.0)-0.5);
          col *= 1.0 - smoothstep(0.05,0.0,band)*0.22;
          gl_FragColor = vec4(col, uOpacity);
        }`
    });
    this.registerUniforms(uniforms);
    this.sectionUniforms = uniforms;
    this.sectionMesh = new THREE.Mesh(geo, mat);
    this.sectionMesh.renderOrder = 22;
    this.sectionMesh.frustumCulled = false;
    this.group.add(this.sectionMesh);

    // endpoint pylons
    const pylonMat = new THREE.LineBasicMaterial({ color: 0x6bd4dd, transparent: true, opacity: 0.9 });
    this.sectionPylons = new THREE.LineSegments(new THREE.BufferGeometry(), pylonMat);
    this.sectionPylons.frustumCulled = false;
    this.group.add(this.sectionPylons);
    this.sectionLabels = new THREE.Group();
    this.group.add(this.sectionLabels);
  },

  setSection(a, b) {
    this.sectionUniforms.uA.value.set(a[0], a[1]);
    this.sectionUniforms.uB.value.set(b[0], b[1]);
    const ve = Scene.ve;
    const [ax, az] = toWorld(a[0], a[1]);
    const [bx, bz] = toWorld(b[0], b[1]);
    const yBot = -(5500 / 1000) * ve;
    this.sectionPylons.geometry.dispose();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([ax, 1.2, az, ax, yBot, az, bx, 1.2, bz, bx, yBot, bz], 3));
    this.sectionPylons.geometry = g;
    this.sectionLabels.clear();
    const la = Scene.makeTextSprite('A', { size: 46, color: '#6bd4dd', weight: 800, bg: 'rgba(11,14,20,0.88)' });
    la.position.set(ax, 2.4, az);
    const lb = Scene.makeTextSprite('B', { size: 46, color: '#6bd4dd', weight: 800, bg: 'rgba(11,14,20,0.88)' });
    lb.position.set(bx, 2.4, bz);
    this.sectionLabels.add(la, lb);
  },

  // -------------------------------------------------------------- isosurface
  buildIsosurface(varId, isoValue, tn, anomaly = false) {
    // marching cubes on analytic field — depth axis warped (finer near surface)
    const NX = 92, NY = 34, NZ = 72;
    const vari = VAR_INDEX[varId];
    const variable = VARIABLES[vari];
    const depths = [];
    for (let k = 0; k < NY; k++) depths.push(2 + 5498 * Math.pow(k / (NY - 1), 2.0));
    const lon0 = DOMAIN.lon0, lat0 = DOMAIN.lat0;
    const dLon = (DOMAIN.lon1 - lon0) / (NX - 1), dLat = (DOMAIN.lat1 - lat0) / (NZ - 1);
    const vmin = variable.userMin ?? variable.min, vmax = variable.userMax ?? variable.max;
    // Continuous bottom-following extension: samples on land / below the
    // seafloor take the value AT the local seafloor (same trick as the depth
    // slice). The field stays continuous across topography, so marching cubes
    // never manufactures fake facets along the seafloor — the old fixed-side
    // sentinel wrapped every ridge and coastline in a spurious "skin" whenever
    // real water sat on the other side of the iso value (e.g. deep-basin O2).
    // Sub-terrain remnants are clipped after triangulation (see below).
    const colBathy = new Float32Array(NX * NZ);      // per-column seafloor cache
    for (let j = 0; j < NZ; j++) {
      const lat = lat0 + j * dLat;
      for (let i = 0; i < NX; i++) colBathy[j * NX + i] = Bathy.at(lon0 + i * dLon, lat);
    }
    const field = new Float32Array(NX * NY * NZ);
    const idx = (i, k, j) => (j * NY + k) * NX + i;
    for (let j = 0; j < NZ; j++) {
      const lat = lat0 + j * dLat;
      for (let k = 0; k < NY; k++) {
        const d = depths[k];
        for (let i = 0; i < NX; i++) {
          const lon = lon0 + i * dLon;
          const bd = colBathy[j * NX + i];
          const floor = Math.max(2, -bd);            // land → surface value
          field[idx(i, k, j)] = fieldSampleJS(varId, lon, lat, Math.min(d, floor), tn, bd, anomaly);
        }
      }
    }
    // ---- marching cubes with vertex welding (indexed → smooth normals) ----
    const EDGE = MC_EDGE, TRI = MC_TRI;
    const corner = [[0,0,0],[1,0,0],[1,1,0],[0,1,0],[0,0,1],[1,0,1],[1,1,1],[0,1,1]];
    const vals = new Float32Array(8);
    const pts = [];
    for (let c = 0; c < 8; c++) pts.push([0, 0, 0]);
    const vlist = new Array(12);
    const vertMap = new Map();          // welded vertex lookup
    const positions = [];               // unique vertex coords (lon, depth, lat)
    const indices = [];
    const weld = (p) => {
      // Math.round (not |0 truncation) — truncation mis-rounds negative
      // latitudes and broke welding along the equator-south seam
      const key = Math.round(p[0] * 1000) + ',' + Math.round(p[1] * 10) + ',' + Math.round(p[2] * 1000);
      let vi = vertMap.get(key);
      if (vi === undefined) {
        vi = positions.length / 3;
        positions.push(p[0], p[1], p[2]);
        vertMap.set(key, vi);
      }
      return vi;
    };
    for (let j = 0; j < NZ - 1; j++) {
      for (let k = 0; k < NY - 1; k++) {
        for (let i = 0; i < NX - 1; i++) {
          let cube = 0;
          for (let c = 0; c < 8; c++) {
            const [ci, ck, cj] = corner[c];
            const v = field[idx(i + ci, k + ck, j + cj)];
            vals[c] = v;
            pts[c][0] = lon0 + (i + ci) * dLon;
            pts[c][1] = depths[k + ck];
            pts[c][2] = lat0 + (j + cj) * dLat;
            if (v < isoValue) cube |= 1 << c;
          }
          const eBits = EDGE[cube];
          if (eBits === 0) continue;     // fully inside or outside (incl. all-land)
          for (let e = 0; e < 12; e++) {
            if (eBits & (1 << e)) {
              const [a, b] = MC_EDGE_VERTS[e];
              const t = (isoValue - vals[a]) / (vals[b] - vals[a] || 1e-9);
              vlist[e] = [
                pts[a][0] + t * (pts[b][0] - pts[a][0]),
                pts[a][1] + t * (pts[b][1] - pts[a][1]),
                pts[a][2] + t * (pts[b][2] - pts[a][2])
              ];
            }
          }
          const tri = TRI[cube];
          for (let t = 0; t < tri.length; t += 3) {
            const va = weld(vlist[tri[t]]), vb = weld(vlist[tri[t + 1]]), vc = weld(vlist[tri[t + 2]]);
            if (va !== vb && vb !== vc && va !== vc) indices.push(va, vb, vc);  // drop degenerates
          }
        }
      }
    }
    // dispose the previous surface (rebuilds happen every timestep during
    // playback — without this the old geometry leaks GPU memory)
    for (const old of this.isoGroup.children) { old.geometry.dispose(); old.material.dispose(); }
    this.isoGroup.clear();
    if (!indices.length) return 0;

    // ---- clip triangles buried under the terrain ----
    // The bottom-following extension leaves vertical "curtain" remnants below
    // the seafloor / under land; drop every triangle whose three vertices all
    // sit deeper than the local seafloor (small tolerance keeps a clean,
    // slightly-embedded contact line against the terrain).
    const nVertsAll = positions.length / 3;
    const below = new Uint8Array(nVertsAll);
    for (let v = 0; v < nVertsAll; v++) {
      const lon = positions[v * 3], dep = positions[v * 3 + 1], lat = positions[v * 3 + 2];
      const fl = Math.max(2, -Bathy.at(lon, lat));
      below[v] = dep > fl + Math.max(12, fl * 0.05) ? 1 : 0;
    }
    const clipped = [];
    for (let t = 0; t < indices.length; t += 3) {
      const a = indices[t], b = indices[t + 1], c = indices[t + 2];
      if (below[a] && below[b] && below[c]) continue;
      clipped.push(a, b, c);
    }
    if (!clipped.length) return 0;

    // ---- world-space positions + depth-graded vertex colors ----
    const nVerts = nVertsAll;
    const wpos = new Float32Array(nVerts * 3);
    let dMin = Infinity, dMax = -Infinity;
    for (let t = 0; t < clipped.length; t++) {
      const dep = positions[clipped[t] * 3 + 1];
      if (dep < dMin) dMin = dep;
      if (dep > dMax) dMax = dep;
    }
    const dSpan = Math.max(1, dMax - dMin);
    const nv = Math.min(1, Math.max(0, (isoValue - vmin) / (vmax - vmin || 1e-9)));
    const [br, bg, bb] = this.state.cmapAt(nv);
    const colors = new Float32Array(nVerts * 3);
    for (let v = 0; v < nVerts; v++) {
      const lon = positions[v * 3], dep = positions[v * 3 + 1], lat = positions[v * 3 + 2];
      wpos[v * 3] = lon - DOMAIN.cx;
      wpos[v * 3 + 1] = -(dep / 1000) * Scene.ve;
      wpos[v * 3 + 2] = -(lat - DOMAIN.cz);
      // depth grading: shallow crests brighter, deep troughs cooler & darker —
      // reveals the 3-D topography of the surface at a glance
      const t = Math.pow((dep - dMin) / dSpan, 0.7);
      const shade = 1.08 - 0.62 * t;
      colors[v * 3]     = Math.min(1, (br / 255) * shade + 0.02 * (1 - t));
      colors[v * 3 + 1] = Math.min(1, (bg / 255) * shade + 0.03 * (1 - t));
      colors[v * 3 + 2] = Math.min(1, (bb / 255) * shade + 0.10 * (1 - t) + 0.06 * t);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(wpos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.setIndex(clipped);
    geo.computeVertexNormals();          // indexed → smooth, organic shading
    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      transparent: true, opacity: 0.45 + (this.state.opacity ?? 0.8) * 0.5,
      depthWrite: true,                  // self-occlusion — no see-through sorting mess
      side: THREE.DoubleSide,
      roughness: 0.42, metalness: 0.06,
      emissive: new THREE.Color(br / 1300, bg / 1300, bb / 1200)
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = 21;
    this.isoGroup.add(mesh);
    return clipped.length / 3;
  },

  // ------------------------------------------------------------- API
  setVariable(varId) {
    const vi = VAR_INDEX[varId];
    const tex = this.atlasTex[varId] || this.atlasTex.temp;
    for (const u of this.uniformSets) {
      u.uVarId.value = vi;
      u.uAtlas.value = tex;
    }
  },
  setTime(tn) { for (const u of this.uniformSets) u.uTimeN.value = tn; },
  setAnomaly(on) { for (const u of this.uniformSets) u.uAnomaly.value = on ? 1 : 0; },
  setRange(mn, mx, log) {
    for (const u of this.uniformSets) { u.uRange.value.set(mn, mx); u.uLogScale.value = log ? 1 : 0; }
  },
  setCmap(bytes) {
    this.cmapTex.image.data.set(bytes);
    this.cmapTex.needsUpdate = true;
  },
  setDepth(d) { this.sliceMesh.material.uniforms.uDepth.value = d; },
  setVE(ve) {
    for (const u of this.uniformSets) if (u.uVE) u.uVE.value = ve;
  },
  setOpacity(op) {
    this.sliceMesh.material.uniforms.uOpacity.value = 0.35 + op * 0.65;
    for (const m of this.volumeMesh.children) m.material.uniforms.uOpacity.value = 0.05 + op * 0.24;
    this.sectionUniforms.uOpacity.value = 0.4 + op * 0.6;
    if (this.isoGroup.children[0]) this.isoGroup.children[0].material.opacity = 0.45 + op * 0.5;
  },
  setMode(mode) {
    this.sliceMesh.visible = mode === 'slice';
    this.volumeMesh.visible = mode === 'volume';
    const sec = mode === 'section';
    this.sectionMesh.visible = sec; this.sectionPylons.visible = sec; this.sectionLabels.visible = sec;
    this.isoGroup.visible = mode === 'iso';
  }
};

// ---------------------------------------------------------------------------
// Marching cubes tables (standard Paul Bourke tables)
// ---------------------------------------------------------------------------
const MC_EDGE_VERTS = [[0,1],[1,2],[2,3],[3,0],[4,5],[5,6],[6,7],[7,4],[0,4],[1,5],[2,6],[3,7]];
export const MC_EDGE = new Int32Array([
0x0,0x109,0x203,0x30a,0x406,0x50f,0x605,0x70c,0x80c,0x905,0xa0f,0xb06,0xc0a,0xd03,0xe09,0xf00,
0x190,0x99,0x393,0x29a,0x596,0x49f,0x795,0x69c,0x99c,0x895,0xb9f,0xa96,0xd9a,0xc93,0xf99,0xe90,
0x230,0x339,0x33,0x13a,0x636,0x73f,0x435,0x53c,0xa3c,0xb35,0x83f,0x936,0xe3a,0xf33,0xc39,0xd30,
0x3a0,0x2a9,0x1a3,0xaa,0x7a6,0x6af,0x5a5,0x4ac,0xbac,0xaa5,0x9af,0x8a6,0xfaa,0xea3,0xda9,0xca0,
0x460,0x569,0x663,0x76a,0x66,0x16f,0x265,0x36c,0xc6c,0xd65,0xe6f,0xf66,0x86a,0x963,0xa69,0xb60,
0x5f0,0x4f9,0x7f3,0x6fa,0x1f6,0xff,0x3f5,0x2fc,0xdfc,0xcf5,0xfff,0xef6,0x9fa,0x8f3,0xbf9,0xaf0,
0x650,0x759,0x453,0x55a,0x256,0x35f,0x55,0x15c,0xe5c,0xf55,0xc5f,0xd56,0xa5a,0xb53,0x859,0x950,
0x7c0,0x6c9,0x5c3,0x4ca,0x3c6,0x2cf,0x1c5,0xcc,0xfcc,0xec5,0xdcf,0xcc6,0xbca,0xac3,0x9c9,0x8c0,
0x8c0,0x9c9,0xac3,0xbca,0xcc6,0xdcf,0xec5,0xfcc,0xcc,0x1c5,0x2cf,0x3c6,0x4ca,0x5c3,0x6c9,0x7c0,
0x950,0x859,0xb53,0xa5a,0xd56,0xc5f,0xf55,0xe5c,0x15c,0x55,0x35f,0x256,0x55a,0x453,0x759,0x650,
0xaf0,0xbf9,0x8f3,0x9fa,0xef6,0xfff,0xcf5,0xdfc,0x2fc,0x3f5,0xff,0x1f6,0x6fa,0x7f3,0x4f9,0x5f0,
0xb60,0xa69,0x963,0x86a,0xf66,0xe6f,0xd65,0xc6c,0x36c,0x265,0x16f,0x66,0x76a,0x663,0x569,0x460,
0xca0,0xda9,0xea3,0xfaa,0x8a6,0x9af,0xaa5,0xbac,0x4ac,0x5a5,0x6af,0x7a6,0xaa,0x1a3,0x2a9,0x3a0,
0xd30,0xc39,0xf33,0xe3a,0x936,0x83f,0xb35,0xa3c,0x53c,0x435,0x73f,0x636,0x13a,0x33,0x339,0x230,
0xe90,0xf99,0xc93,0xd9a,0xa96,0xb9f,0x895,0x99c,0x69c,0x795,0x49f,0x596,0x29a,0x393,0x99,0x190,
0xf00,0xe09,0xd03,0xc0a,0xb06,0xa0f,0x905,0x80c,0x70c,0x605,0x50f,0x406,0x30a,0x203,0x109,0x0]);
// full standard triangle table (Paul Bourke)
export const MC_TRI = [
[],[0,8,3],[0,1,9],[1,8,3,9,8,1],[1,2,10],[0,8,3,1,2,10],[9,2,10,0,2,9],[2,8,3,2,10,8,10,9,8],
[3,11,2],[0,11,2,8,11,0],[1,9,0,2,3,11],[1,11,2,1,9,11,9,8,11],[3,10,1,11,10,3],[0,10,1,0,8,10,8,11,10],
[3,9,0,3,11,9,11,10,9],[9,8,10,10,8,11],[4,7,8],[4,3,0,7,3,4],[0,1,9,8,4,7],[4,1,9,4,7,1,7,3,1],
[1,2,10,8,4,7],[3,4,7,3,0,4,1,2,10],[9,2,10,9,0,2,8,4,7],[2,10,9,2,9,7,2,7,3,7,9,4],
[8,4,7,3,11,2],[11,4,7,11,2,4,2,0,4],[9,0,1,8,4,7,2,3,11],[4,7,11,9,4,11,9,11,2,9,2,1],
[3,10,1,3,11,10,7,8,4],[1,11,10,1,4,11,1,0,4,7,11,4],[4,7,8,9,0,11,9,11,10,11,0,3],
[4,7,11,4,11,9,9,11,10],[9,5,4],[9,5,4,0,8,3],[0,5,4,1,5,0],[8,5,4,8,3,5,3,1,5],
[1,2,10,9,5,4],[3,0,8,1,2,10,4,9,5],[5,2,10,5,4,2,4,0,2],[2,10,5,3,2,5,3,5,4,3,4,8],
[9,5,4,2,3,11],[0,11,2,0,8,11,4,9,5],[0,5,4,0,1,5,2,3,11],[2,1,5,2,5,8,2,8,11,4,8,5],
[10,3,11,10,1,3,9,5,4],[4,9,5,0,8,1,8,10,1,8,11,10],[5,4,0,5,0,11,5,11,10,11,0,3],
[5,4,8,5,8,10,10,8,11],[9,7,8,5,7,9],[9,3,0,9,5,3,5,7,3],[0,7,8,0,1,7,1,5,7],
[1,5,3,3,5,7],[9,7,8,9,5,7,10,1,2],[10,1,2,9,5,0,5,3,0,5,7,3],[8,0,2,8,2,5,8,5,7,10,5,2],
[2,10,5,2,5,3,3,5,7],[7,9,5,7,8,9,3,11,2],[9,5,7,9,7,2,9,2,0,2,7,11],
[2,3,11,0,1,8,1,7,8,1,5,7],[11,2,1,11,1,7,7,1,5],[9,5,8,8,5,7,10,1,3,10,3,11],
[5,7,0,5,0,9,7,11,0,1,0,10,11,10,0],[11,10,0,11,0,3,10,5,0,8,0,7,5,7,0],
[11,10,5,7,11,5],[10,6,5],[0,8,3,5,10,6],[9,0,1,5,10,6],[1,8,3,1,9,8,5,10,6],
[1,6,5,2,6,1],[1,6,5,1,2,6,3,0,8],[9,6,5,9,0,6,0,2,6],[5,9,8,5,8,2,5,2,6,3,2,8],
[2,3,11,10,6,5],[11,0,8,11,2,0,10,6,5],[0,1,9,2,3,11,5,10,6],[5,10,6,1,9,2,9,11,2,9,8,11],
[6,3,11,6,5,3,5,1,3],[0,8,11,0,11,5,0,5,1,5,11,6],[3,11,6,0,3,6,0,6,5,0,5,9],
[6,5,9,6,9,11,11,9,8],[5,10,6,4,7,8],[4,3,0,4,7,3,6,5,10],[1,9,0,5,10,6,8,4,7],
[10,6,5,1,9,7,1,7,3,7,9,4],[6,1,2,6,5,1,4,7,8],[1,2,5,5,2,6,3,0,4,3,4,7],
[8,4,7,9,0,5,0,6,5,0,2,6],[7,3,9,7,9,4,3,2,9,5,9,6,2,6,9],[3,11,2,7,8,4,10,6,5],
[5,10,6,4,7,2,4,2,0,2,7,11],[0,1,9,4,7,8,2,3,11,5,10,6],[9,2,1,9,11,2,9,4,11,7,11,4,5,10,6],
[8,4,7,3,11,5,3,5,1,5,11,6],[5,1,11,5,11,6,1,0,11,7,11,4,0,4,11],
[0,5,9,0,6,5,0,3,6,11,6,3,8,4,7],[6,5,9,6,9,11,4,7,9,7,11,9],[10,4,9,6,4,10],
[4,10,6,4,9,10,0,8,3],[10,0,1,10,6,0,6,4,0],[8,3,1,8,1,6,8,6,4,6,1,10],
[1,4,9,1,2,4,2,6,4],[3,0,8,1,2,9,2,4,9,2,6,4],[0,2,4,4,2,6],[8,3,2,8,2,4,4,2,6],
[10,4,9,10,6,4,11,2,3],[0,8,2,2,8,11,4,9,10,4,10,6],[3,11,2,0,1,6,0,6,4,6,1,10],
[6,4,1,6,1,10,4,8,1,2,1,11,8,11,1],[9,6,4,9,3,6,9,1,3,11,6,3],
[8,11,1,8,1,0,11,6,1,9,1,4,6,4,1],[3,11,6,3,6,0,0,6,4],[6,4,8,11,6,8],
[7,10,6,7,8,10,8,9,10],[0,7,3,0,10,7,0,9,10,6,7,10],[10,6,7,1,10,7,1,7,8,1,8,0],
[10,6,7,10,7,1,1,7,3],[1,2,6,1,6,8,1,8,9,8,6,7],[2,6,9,2,9,1,6,7,9,0,9,3,7,3,9],
[7,8,0,7,0,6,6,0,2],[7,3,2,6,7,2],[2,3,11,10,6,8,10,8,9,8,6,7],
[2,0,7,2,7,11,0,9,7,6,7,10,9,10,7],[1,8,0,1,7,8,1,10,7,6,7,10,2,3,11],
[11,2,1,11,1,7,10,6,1,6,7,1],[8,9,6,8,6,7,9,1,6,11,6,3,1,3,6],
[0,9,1,11,6,7],[7,8,0,7,0,6,3,11,0,11,6,0],[7,11,6],[7,6,11],[3,0,8,11,7,6],
[0,1,9,11,7,6],[8,1,9,8,3,1,11,7,6],[10,1,2,6,11,7],[1,2,10,3,0,8,6,11,7],
[2,9,0,2,10,9,6,11,7],[6,11,7,2,10,3,10,8,3,10,9,8],[7,2,3,6,2,7],
[7,0,8,7,6,0,6,2,0],[2,7,6,2,3,7,0,1,9],[1,6,2,1,8,6,1,9,8,8,7,6],
[10,7,6,10,1,7,1,3,7],[10,7,6,1,7,10,1,8,7,1,0,8],[0,3,7,0,7,10,0,10,9,6,10,7],
[7,6,10,7,10,8,8,10,9],[6,8,4,11,8,6],[3,6,11,3,0,6,0,4,6],[8,6,11,8,4,6,9,0,1],
[9,4,6,9,6,3,9,3,1,11,3,6],[6,8,4,6,11,8,2,10,1],[1,2,10,3,0,11,0,6,11,0,4,6],
[4,11,8,4,6,11,0,2,9,2,10,9],[10,9,3,10,3,2,9,4,3,11,3,6,4,6,3],
[8,2,3,8,4,2,4,6,2],[0,4,2,4,6,2],[1,9,0,2,3,4,2,4,6,4,3,8],[1,9,4,1,4,2,2,4,6],
[8,1,3,8,6,1,8,4,6,6,10,1],[10,1,0,10,0,6,6,0,4],[4,6,3,4,3,8,6,10,3,0,3,9,10,9,3],
[10,9,4,6,10,4],[4,9,5,7,6,11],[0,8,3,4,9,5,11,7,6],[5,0,1,5,4,0,7,6,11],
[11,7,6,8,3,4,3,5,4,3,1,5],[9,5,4,10,1,2,7,6,11],[6,11,7,1,2,10,0,8,3,4,9,5],
[7,6,11,5,4,10,4,2,10,4,0,2],[3,4,8,3,5,4,3,2,5,10,5,2,11,7,6],
[7,2,3,7,6,2,5,4,9],[9,5,4,0,8,6,0,6,2,6,8,7],[3,6,2,3,7,6,1,5,0,5,4,0],
[6,2,8,6,8,7,2,1,8,4,8,5,1,5,8],[9,5,4,10,1,6,1,7,6,1,3,7],
[1,6,10,1,7,6,1,0,7,8,7,0,9,5,4],[4,0,10,4,10,5,0,3,10,6,10,7,3,7,10],
[7,6,10,7,10,8,5,4,10,4,8,10],[6,9,5,6,11,9,11,8,9],[3,6,11,0,6,3,0,5,6,0,9,5],
[0,11,8,0,5,11,0,1,5,5,6,11],[6,11,3,6,3,5,5,3,1],[1,2,10,9,5,11,9,11,8,11,5,6],
[0,11,3,0,6,11,0,9,6,5,6,9,1,2,10],[11,8,5,11,5,6,8,0,5,10,5,2,0,2,5],
[6,11,3,6,3,5,2,10,3,10,5,3],[5,8,9,5,2,8,5,6,2,3,8,2],[9,5,6,9,6,0,0,6,2],
[1,5,8,1,8,0,5,6,8,3,8,2,6,2,8],[1,5,6,2,1,6],[1,3,6,1,6,10,3,8,6,5,6,9,8,9,6],
[10,1,0,10,0,6,9,5,0,5,6,0],[0,3,8,5,6,10],[10,5,6],[11,5,10,7,5,11],
[11,5,10,11,7,5,8,3,0],[5,11,7,5,10,11,1,9,0],[10,7,5,10,11,7,9,8,1,8,3,1],
[11,1,2,11,7,1,7,5,1],[0,8,3,1,2,7,1,7,5,7,2,11],[9,7,5,9,2,7,9,0,2,2,11,7],
[7,5,2,7,2,11,5,9,2,3,2,8,9,8,2],[2,5,10,2,3,5,3,7,5],[8,2,0,8,5,2,8,7,5,10,2,5],
[9,0,1,5,10,3,5,3,7,3,10,2],[9,8,2,9,2,1,8,7,2,10,2,5,7,5,2],[1,3,5,3,7,5],
[0,8,7,0,7,1,1,7,5],[9,0,3,9,3,5,5,3,7],[9,8,7,5,9,7],[5,8,4,5,10,8,10,11,8],
[5,0,4,5,11,0,5,10,11,11,3,0],[0,1,9,8,4,10,8,10,11,10,4,5],
[10,11,4,10,4,5,11,3,4,9,4,1,3,1,4],[2,5,1,2,8,5,2,11,8,4,5,8],
[0,4,11,0,11,3,4,5,11,2,11,1,5,1,11],[0,2,5,0,5,9,2,11,5,4,5,8,11,8,5],
[9,4,5,2,11,3],[2,5,10,3,5,2,3,4,5,3,8,4],[5,10,2,5,2,4,4,2,0],
[3,10,2,3,5,10,3,8,5,4,5,8,0,1,9],[5,10,2,5,2,4,1,9,2,9,4,2],
[8,4,5,8,5,3,3,5,1],[0,4,5,1,0,5],[8,4,5,8,5,3,9,0,5,0,3,5],[9,4,5],
[4,11,7,4,9,11,9,10,11],[0,8,3,4,9,7,9,11,7,9,10,11],[1,10,11,1,11,4,1,4,0,7,4,11],
[3,1,4,3,4,8,1,10,4,7,4,11,10,11,4],[4,11,7,9,11,4,9,2,11,9,1,2],
[9,7,4,9,11,7,9,1,11,2,11,1,0,8,3],[11,7,4,11,4,2,2,4,0],
[11,7,4,11,4,2,8,3,4,3,2,4],[2,9,10,2,7,9,2,3,7,7,4,9],
[9,10,7,9,7,4,10,2,7,8,7,0,2,0,7],[3,7,10,3,10,2,7,4,10,1,10,0,4,0,10],
[1,10,2,8,7,4],[4,9,1,4,1,7,7,1,3],[4,9,1,4,1,7,0,8,1,8,7,1],[4,0,3,7,4,3],
[4,8,7],[9,10,8,10,11,8],[3,0,9,3,9,11,11,9,10],[0,1,10,0,10,8,8,10,11],
[3,1,10,11,3,10],[1,2,11,1,11,9,9,11,8],[3,0,9,3,9,11,1,2,9,2,11,9],
[0,2,11,8,0,11],[3,2,11],[2,3,8,2,8,10,10,8,9],[9,10,2,0,9,2],
[2,3,8,2,8,10,0,1,8,1,10,8],[1,10,2],[1,3,8,9,1,8],[0,9,1],[0,3,8],[]
];
