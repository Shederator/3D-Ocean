// ============================================================================
// VARUNA — Core 3D scene: sky, real-bathymetry terrain (smoothed + analytic
// normals), diorama skirt walls, physically-inspired water, coastline,
// graticule, place labels. The visual foundation.
// ============================================================================
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { DOMAIN, toWorld, toGeo } from './ocean-model.js';
import { Bathy } from './bathy.js';

export const W = DOMAIN.lon1 - DOMAIN.lon0;   // 74
export const H = DOMAIN.lat1 - DOMAIN.lat0;   // 58
const BASE_KM = 7.9;                          // diorama block bottom (km)

// ---------------------------------------------------------------------------
// Label typography contract (see the adaptive-label pass in Scene.update)
//
// LABEL_PX  scales the declared `size` of every text sprite into on-screen CSS
//           pixels. A basin declared at size 40 therefore draws at ~40·0.62 ≈
//           25 px cap height at ANY zoom — the cartographic convention, and the
//           fix for labels ballooning as the camera closes in.
// LABEL_MIN/MAX  world-height guard rails only — they must stay well clear of
//           the working range or they become the thing that breaks constant
//           sizing. They exist purely so a label cannot degenerate to zero, nor
//           swell without bound if it ends up almost on the near plane.
//
// LABEL_GROW / LABEL_DAMP  the RELATIVE-size ceiling. Constant screen size is
//           the right law while zooming IN — it is what stopped one sea name from
//           spanning the viewport. Zooming OUT it is the wrong law: the basin
//           shrinks toward a thumbnail while its name stays 25 px, so the type
//           ends up dominating the feature it annotates (INDIAN OCEAN measured
//           89% of the map's width at full zoom-out). So a label holds constant
//           screen size only out to `near · LABEL_GROW`; past that the sizing
//           distance tracks the camera at a damped rate, ^LABEL_DAMP, and the
//           label shrinks along with the feature it names.
//             Because on-screen px = capPx · ds/d, the pixel size gives up
//           exactly the factor by which the relative size is restrained — one
//           degree of freedom, no free lunch. DAMP=1 is constant-px (type
//           overruns the map), DAMP=0 freezes world size (perfect proportion,
//           names dissolve). 0.55 splits the difference: worst-case label width
//           drops 89% → ~46% of the map. `near` is already the distance at which
//           a tier is meant to be read, so this self-calibrates — basins damp
//           late, city names early — and no call site declares anything new.
// LABEL_FLOOR_PX  …but never damp a name below legibility; it holds here.
// ---------------------------------------------------------------------------
// WASD/QE flight. Speed is a fraction of the visible viewport PER SECOND, not
// a world-unit speed: zoomed in you inch along, zoomed out you cross the basin,
// which is what makes the same key feel right at every scale.
const FLY_SPEED = 0.55;
const FLY_BOOST = 2.6;   // held Shift, like creative-mode sprint

const LABEL_PX = 0.62;
const LABEL_MIN = 0.04;
const LABEL_MAX = 24.0;
const LABEL_GROW = 1.15;
const LABEL_DAMP = 0.55;
const LABEL_FLOOR_PX = 13;
// Type draws after every map layer (slice 20, isosurf 21, water 38, frame 46)
// with depth testing off — see the note in makeTextSprite.
const LABEL_ORDER = 60;
// Screen-space gutter (px) added around a label's text box during collision
// resolution — labels that merely touch still read as a collision.
const LABEL_GUTTER = 5;
// Casing weight as a fraction of type size. Deliberately restrained: a single
// crisp stroke, no glow. See the note in makeTextSprite.
const LABEL_CASE = 0.15;
// Screen-space leading (px) between the lines of one stacked callout.
const LABEL_LEAD = 3;

// ---------------------------------------------------------------------------
// Contrast floor for label fills.
//
// Every label is cased in near-black, so the glyph's own luminance decides
// whether it reads. Semantic colours (IMD storm categories, variable accents)
// are not chosen for luminance, and the darker ones sat around 4.5:1 — visible
// as a shape, unreadable as text. liftForContrast() raises a fill toward white
// along its own hue until it clears the target ratio, so the colour still
// carries its meaning but the text is always readable.
// ---------------------------------------------------------------------------
const SRGB = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
const relLum = (r, g, b) => 0.2126 * SRGB(r) + 0.7152 * SRGB(g) + 0.0722 * SRGB(b);

function liftForContrast(css, target = 7.5, casingLum = 0.006) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(css).trim());
  if (!m) return css;                              // rgba()/named — leave alone
  const n = parseInt(m[1], 16);
  let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const need = target * (casingLum + 0.05) - 0.05;
  // blend toward white in 6% steps; ≤17 iterations, and only at build time
  for (let i = 0; i < 17 && relLum(r, g, b) < need; i++) {
    r += (255 - r) * 0.06; g += (255 - g) * 0.06; b += (255 - b) * 0.06;
  }
  const h = v => Math.round(Math.min(255, v)).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

export const Scene = {
  renderer: null, scene: null, camera: null, controls: null,
  terrainMat: null, waterMat: null, skirtMat: null, bathyTex: null,
  ve: 12, landScale: 1.5,
  clock: new THREE.Clock(),
  dispGrid: null,

  init(canvas) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(innerWidth, innerHeight);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.12;

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(0x050b14, 0.0026);

    this.camera = new THREE.PerspectiveCamera(46, innerWidth / innerHeight, 0.1, 4000);
    this.camera.position.set(-16, 56, 74);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.06;
    this.controls.target.set(0, -6, 0);
    this.controls.maxDistance = 260;
    this.controls.minDistance = 4;
    this.controls.maxPolarAngle = Math.PI * 0.62;
    this.controls.zoomSpeed = 1.1;

    // lights (affect standard materials — markers etc.)
    const hemi = new THREE.HemisphereLight(0x9fc4e0, 0x18283a, 0.75);
    const sun = new THREE.DirectionalLight(0xfff4e0, 1.7);
    sun.position.set(-90, 130, 60);
    const fill = new THREE.DirectionalLight(0x3070b0, 0.4);
    fill.position.set(80, 40, -90);
    this.scene.add(hemi, sun, fill);

    this.buildSky();
    this.buildBathyTexture();
    this.buildDisplayGrid();
    this.buildTerrain();
    this.buildSkirt();
    this.buildWater();
    this.buildCoastline();
    this.buildGraticule();
    this.buildLabels();

    addEventListener('resize', () => {
      this.camera.aspect = innerWidth / innerHeight;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(innerWidth, innerHeight);
    });
    return this;
  },

  // -------------------------------------------------------------- sky dome
  buildSky() {
    const geo = new THREE.SphereGeometry(1600, 32, 24);
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, fog: false,
      uniforms: { uTime: { value: 0 } },
      vertexShader: `varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
      fragmentShader: `
        varying vec3 vP; uniform float uTime;
        float hash(vec3 p){ return fract(sin(dot(p, vec3(12.9898,78.233,45.164)))*43758.5453); }
        void main(){
          vec3 d = normalize(vP);
          float h = d.y;
          vec3 deep  = vec3(0.008, 0.016, 0.035);
          vec3 mid   = vec3(0.020, 0.055, 0.105);
          vec3 hor   = vec3(0.055, 0.135, 0.20);
          vec3 col = mix(hor, mid, smoothstep(-0.05, 0.28, h));
          col = mix(col, deep, smoothstep(0.28, 0.9, h));
          // subtle stars above horizon
          if (h > 0.12) {
            vec3 sp = floor(d * 260.0);
            float s = hash(sp);
            if (s > 0.9975) {
              float tw = 0.6 + 0.4*sin(uTime*1.4 + s*90.0);
              col += vec3(0.5, 0.62, 0.72) * (s - 0.9975) * 320.0 * tw * smoothstep(0.12,0.3,h);
            }
          }
          // horizon glow band
          col += vec3(0.03, 0.10, 0.13) * exp(-abs(h+0.02)*14.0);
          gl_FragColor = vec4(col, 1.0);
        }`
    });
    this.skyMat = mat;
    this.scene.add(new THREE.Mesh(geo, mat));
  },

  // ------------------------------------------------- bathymetry as texture
  buildBathyTexture() {
    const tex = new THREE.DataTexture(Bathy.floatData(), Bathy.nx, Bathy.ny, THREE.RedFormat, THREE.FloatType);
    tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearFilter;
    tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
    this.bathyTex = tex;
  },

  // ---------------------------------------- smoothed display elevation grid
  // Raw 0.125° ETOPO samples make needle peaks & jagged walls. For DISPLAY we
  // build a gently smoothed grid with tanh-compressed land peaks; the raw
  // grid still drives all science (probes, slices, coastline, water mask).
  buildDisplayGrid() {
    const nx = Bathy.nx, ny = Bathy.ny, src = Bathy.data;
    const a = new Float32Array(nx * ny);
    for (let i = 0; i < a.length; i++) {
      let e = src[i];
      if (e > 0) e = 3200 * Math.tanh(e / 3200);   // compress extreme peaks (Himalaya 6355 → ~3090)
      a[i] = e;
    }
    // two passes of separable 5-tap gaussian
    const k = [1, 4, 6, 4, 1], tmp = new Float32Array(nx * ny);
    for (let pass = 0; pass < 2; pass++) {
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        let s = 0;
        for (let o = -2; o <= 2; o++) s += a[j * nx + Math.min(nx - 1, Math.max(0, i + o))] * k[o + 2];
        tmp[j * nx + i] = s / 16;
      }
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        let s = 0;
        for (let o = -2; o <= 2; o++) s += tmp[Math.min(ny - 1, Math.max(0, j + o)) * nx + i] * k[o + 2];
        a[j * nx + i] = s / 16;
      }
    }
    // keep sign agreement with raw grid so coasts stay crisp
    for (let i = 0; i < a.length; i++) {
      if (src[i] < 0 && a[i] > -1) a[i] = -1;
      else if (src[i] >= 0 && a[i] < 1) a[i] = 1;
    }
    this.dispGrid = a;
  },

  /** Bilinear sample of the smoothed display grid (meters). */
  dispAt(lon, lat) {
    const m = Bathy.meta, nx = Bathy.nx, ny = Bathy.ny, d = this.dispGrid;
    const fx = (lon - m.lon0) / (m.lon1 - m.lon0) * (nx - 1);
    const fy = (lat - m.lat0) / (m.lat1 - m.lat0) * (ny - 1);
    const x0 = Math.max(0, Math.min(nx - 2, Math.floor(fx)));
    const y0 = Math.max(0, Math.min(ny - 2, Math.floor(fy)));
    const ax = Math.min(1, Math.max(0, fx - x0)), ay = Math.min(1, Math.max(0, fy - y0));
    const v00 = d[y0 * nx + x0], v10 = d[y0 * nx + x0 + 1], v01 = d[(y0 + 1) * nx + x0], v11 = d[(y0 + 1) * nx + x0 + 1];
    return (v00 * (1 - ax) + v10 * ax) * (1 - ay) + (v01 * (1 - ax) + v11 * ax) * ay;
  },

  // ------------------------------------------------------------- terrain
  buildTerrain() {
    const nx = 480, ny = 376;
    const geo = new THREE.PlaneGeometry(W, H, nx - 1, ny - 1);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position;
    const elev = new Float32Array(pos.count);
    const grad = new Float32Array(pos.count * 2);   // dE/d(world x), dE/d(world z) in m per world unit
    const h = 0.16;
    for (let i = 0; i < pos.count; i++) {
      const lon = pos.getX(i) + DOMAIN.cx;
      const lat = -pos.getZ(i) + DOMAIN.cz;
      elev[i] = this.dispAt(lon, lat);
      const ex = (this.dispAt(lon + h, lat) - this.dispAt(lon - h, lat)) / (2 * h);
      const ey = (this.dispAt(lon, lat + h) - this.dispAt(lon, lat - h)) / (2 * h);
      grad[i * 2] = ex;          // world x == lon direction
      grad[i * 2 + 1] = -ey;     // world z == -lat direction
    }
    geo.setAttribute('elev', new THREE.BufferAttribute(elev, 1));
    geo.setAttribute('grad', new THREE.BufferAttribute(grad, 2));

    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uVE: { value: this.ve }, uLand: { value: this.landScale },
        uSun: { value: new THREE.Vector3(-0.55, 0.72, 0.42).normalize() },
        uFogColor: { value: new THREE.Color(0x050b14) }, uFogDensity: { value: 0.0026 }
      },
      vertexShader: `
        attribute float elev; attribute vec2 grad;
        uniform float uVE; uniform float uLand;
        varying float vElev; varying vec3 vWorld; varying vec3 vN;
        void main(){
          vElev = elev;
          float s = elev < 0.0 ? uVE/1000.0 : uLand/1000.0;
          vec3 p = position;
          p.y = elev * s;
          vN = normalize(vec3(-grad.x*s, 1.0, -grad.y*s));
          vWorld = p;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: `
        uniform vec3 uSun; uniform vec3 uFogColor; uniform float uFogDensity;
        varying float vElev; varying vec3 vWorld; varying vec3 vN;
        float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7)))*43758.5453); }
        float noise(vec2 p){
          vec2 i = floor(p), f = fract(p);
          f = f*f*(3.0-2.0*f);
          return mix(mix(hash(i), hash(i+vec2(1,0)), f.x),
                     mix(hash(i+vec2(0,1)), hash(i+vec2(1,1)), f.x), f.y);
        }
        vec3 oceanRamp(float d){
          vec3 shelf = vec3(0.16, 0.46, 0.52);
          vec3 upper = vec3(0.08, 0.28, 0.40);
          vec3 midd  = vec3(0.048, 0.16, 0.27);
          vec3 abyss = vec3(0.022, 0.06, 0.135);
          vec3 hadal = vec3(0.010, 0.024, 0.062);
          vec3 c = mix(shelf, upper, smoothstep(0.0, 250.0, d));
          c = mix(c, midd, smoothstep(250.0, 1800.0, d));
          c = mix(c, abyss, smoothstep(1800.0, 4200.0, d));
          c = mix(c, hadal, smoothstep(4200.0, 6800.0, d));
          return c;
        }
        vec3 landRamp(float e, float slope){
          vec3 sand = vec3(0.74, 0.66, 0.45);
          vec3 veg  = vec3(0.21, 0.36, 0.17);
          vec3 dveg = vec3(0.15, 0.26, 0.13);
          vec3 dry  = vec3(0.50, 0.41, 0.26);
          vec3 rock = vec3(0.40, 0.36, 0.33);
          vec3 snow = vec3(0.90, 0.91, 0.94);
          vec3 c = mix(sand, veg, smoothstep(3.0, 160.0, e));
          c = mix(c, dveg, smoothstep(300.0, 900.0, e));
          c = mix(c, dry, smoothstep(900.0, 1700.0, e));
          c = mix(c, rock, smoothstep(1700.0, 2600.0, e));
          c = mix(c, snow, smoothstep(2700.0, 3100.0, e));
          // steep faces read as rock regardless of altitude
          c = mix(c, rock*0.92, clamp(slope*1.4 - 0.25, 0.0, 0.6));
          return c;
        }
        void main(){
          vec3 n = normalize(vN);
          float slope = 1.0 - n.y;
          float diff = clamp(dot(n, uSun), 0.0, 1.0);
          // soft wrap lighting + cool fill from the opposite side
          float wrap = clamp((dot(n, uSun) + 0.35) / 1.35, 0.0, 1.0);
          float fillL = clamp(dot(n, normalize(vec3(0.6, 0.35, -0.7))), 0.0, 1.0);
          vec3 col;
          if (vElev < 0.0) {
            float d = -vElev;
            col = oceanRamp(d);
            // fine sediment texture breaks up flat areas
            float tex = noise(vWorld.xz*3.1) * 0.5 + noise(vWorld.xz*9.7) * 0.5;
            col *= 0.92 + 0.16*tex;
            // depth contours — only on near-horizontal floor, never on steep walls
            float floorness = pow(clamp(n.y, 0.0, 1.0), 3.0);
            float band = abs(fract(vElev/1000.0) - 0.5);
            col += vec3(0.18, 0.45, 0.55) * smoothstep(0.014, 0.0, band) * 0.09 * floorness;
            // gentle blue AO in steep canyons
            col = mix(col, col*vec3(0.55,0.75,0.95), clamp(slope*0.9, 0.0, 0.45));
          } else {
            col = landRamp(vElev, slope);
            float tex = noise(vWorld.xz*4.3);
            col *= 0.93 + 0.14*tex;
            // faint snow sparkle on peaks
            col += vec3(0.10) * smoothstep(2800.0, 3150.0, vElev) * diff;
          }
          col *= (0.40 + 0.72*wrap + 0.14*fillL);
          // atmospheric fog
          float dist = length(vWorld - cameraPosition);
          float f = 1.0 - exp(-uFogDensity*uFogDensity*dist*dist);
          col = mix(col, uFogColor, clamp(f, 0.0, 1.0));
          gl_FragColor = vec4(col, 1.0);
        }`
    });
    this.terrainMat = mat;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = 1;
    this.scene.add(mesh);
  },

  // ----------------------- diorama skirt: aquarium-glass water walls +
  // opaque geological base. The water column is TRANSPARENT (you see the
  // terrain, slices and instruments through it, like a museum tank); only
  // the earth below the seafloor is solid. A thin frame closes the block.
  _edgeGeometry() {
    // shared perimeter sampling for both wall meshes
    const M = 300;
    const positions = [], elevs = [], elevRs = [], ts = [], along = [], normals = [], indices = [];
    const edges = [
      { from: [DOMAIN.lon0, DOMAIN.lat0], to: [DOMAIN.lon1, DOMAIN.lat0], n: [0, 1] },   // south → +z
      { from: [DOMAIN.lon1, DOMAIN.lat0], to: [DOMAIN.lon1, DOMAIN.lat1], n: [1, 0] },   // east  → +x
      { from: [DOMAIN.lon1, DOMAIN.lat1], to: [DOMAIN.lon0, DOMAIN.lat1], n: [0, -1] },  // north → -z
      { from: [DOMAIN.lon0, DOMAIN.lat1], to: [DOMAIN.lon0, DOMAIN.lat0], n: [-1, 0] }   // west  → -x
    ];
    let vi = 0;
    for (const e of edges) {
      // smooth the edge profile so the silhouette is a calm cross-section
      let prof = new Float32Array(M);
      for (let i = 0; i < M; i++) {
        const t = i / (M - 1);
        prof[i] = this.dispAt(
          e.from[0] + (e.to[0] - e.from[0]) * t,
          e.from[1] + (e.to[1] - e.from[1]) * t);
      }
      for (let pass = 0; pass < 3; pass++) {
        const src = prof.slice();
        for (let i = 0; i < M; i++) {
          let s = 0, w = 0;
          for (let k = -3; k <= 3; k++) {
            const j = Math.min(M - 1, Math.max(0, i + k));
            const g = [1, 3, 6, 7, 6, 3, 1][k + 3];
            s += src[j] * g; w += g;
          }
          prof[i] = s / w;
        }
      }
      for (let i = 0; i < M; i++) {
        const t = i / (M - 1);
        const lon = e.from[0] + (e.to[0] - e.from[0]) * t;
        const lat = e.from[1] + (e.to[1] - e.from[1]) * t;
        const [x, z] = toWorld(lon, lat);
        const el = prof[i];
        const elR = this.dispAt(lon, lat);   // exact terrain-edge elevation
        positions.push(x, 0, z, x, 0, z);
        elevs.push(el, el);
        elevRs.push(elR, elR);
        ts.push(0, 1);
        along.push(lon + lat, lon + lat);
        normals.push(e.n[0], e.n[1], e.n[0], e.n[1]);
        if (i < M - 1) {
          const a = vi, b = vi + 1, c = vi + 2, d = vi + 3;
          indices.push(a, b, c, b, d, c);
        }
        vi += 2;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('elev', new THREE.Float32BufferAttribute(elevs, 1));
    geo.setAttribute('elevR', new THREE.Float32BufferAttribute(elevRs, 1));
    geo.setAttribute('t', new THREE.Float32BufferAttribute(ts, 1));
    geo.setAttribute('along', new THREE.Float32BufferAttribute(along, 1));
    geo.setAttribute('edgeN', new THREE.Float32BufferAttribute(normals, 2));
    geo.setIndex(indices);
    return geo;
  },

  buildSkirt() {
    const FOG = `
      float dist = length(vWorld - cameraPosition);
      float f = 1.0 - exp(-uFogDensity*uFogDensity*dist*dist);
      col = mix(col, uFogColor, clamp(f, 0.0, 1.0));`;

    // ============ 1 · GEOLOGICAL BASE (opaque): seafloor → block bottom ======
    const sedGeo = this._edgeGeometry();
    const sedMat = new THREE.ShaderMaterial({
      side: THREE.DoubleSide,
      uniforms: {
        uVE: { value: this.ve }, uLand: { value: this.landScale }, uBase: { value: BASE_KM },
        uFogColor: { value: new THREE.Color(0x050b14) }, uFogDensity: { value: 0.0026 }
      },
      vertexShader: `
        attribute float elev; attribute float elevR; attribute float t; attribute float along;
        uniform float uVE; uniform float uLand; uniform float uBase;
        varying float vDepthM; varying vec3 vWorld; varying float vAlong; varying float vTopM;
        void main(){
          // top = seafloor (ocean) or land surface — clamp up to the exact
          // terrain edge so no see-through gap opens behind the glass wall
          float e = max(elev, elevR);
          float yTop = e < 0.0 ? e * uVE/1000.0 : e * uLand/1000.0;
          float yBot = -uBase * uVE;
          vec3 p = position;
          p.y = mix(yTop, yBot, t);
          vDepthM = p.y < 0.0 ? -p.y * 1000.0 / uVE : -p.y * 1000.0 / uLand;
          vTopM = elev;
          vAlong = along;
          vWorld = p;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: `
        uniform vec3 uFogColor; uniform float uFogDensity;
        varying float vDepthM; varying vec3 vWorld; varying float vAlong; varying float vTopM;
        float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7)))*43758.5453); }
        void main(){
          vec3 col;
          float floorD = max(0.0, -vTopM);
          float sub = vDepthM >= 0.0 ? max(0.0, vDepthM - floorD) : 0.0;
          if (vDepthM >= 0.0) {
            // layered geological cross-section below the seafloor
            vec3 sed0 = vec3(0.295, 0.242, 0.186);
            vec3 sed1 = vec3(0.196, 0.156, 0.120);
            vec3 sed2 = vec3(0.108, 0.086, 0.072);
            col = mix(sed0, sed1, smoothstep(0.0, 1500.0, sub));
            col = mix(col, sed2, smoothstep(1500.0, 5400.0, sub));
            float s1 = abs(fract(sub/300.0) - 0.5);
            float s2 = abs(fract(sub/1050.0 + 0.3) - 0.5);
            col *= 1.0 - smoothstep(0.09, 0.0, s1) * 0.10;
            col *= 1.0 - smoothstep(0.045, 0.0, s2) * 0.17;
            // sediment blanket highlight at the seafloor contact
            col += vec3(0.085, 0.062, 0.030) * exp(-sub/260.0);
            col *= 0.965 + 0.06 * hash(vec2(floor(vAlong*8.0), floor(sub/260.0)));
          } else {
            // land cliff faces above sea level
            float hM = -vDepthM;
            vec3 s0 = vec3(0.345, 0.285, 0.208);
            vec3 s1 = vec3(0.262, 0.220, 0.170);
            col = mix(s0, s1, smoothstep(0.0, 2500.0, hM));
            float b = abs(fract(hM/420.0) - 0.5);
            col *= 1.0 - smoothstep(0.05, 0.0, b) * 0.10;
          }
          ${'${FOG}'}
          gl_FragColor = vec4(col, 1.0);
        }`.replace("${FOG}", FOG)
    });
    this.skirtMat = sedMat;
    const sedMesh = new THREE.Mesh(sedGeo, sedMat);
    sedMesh.renderOrder = 2;
    this.scene.add(sedMesh);

    // ============ 2 · WATER WALLS (transparent aquarium glass) ==============
    const wGeo = this._edgeGeometry();
    const wMat = new THREE.ShaderMaterial({
      side: THREE.DoubleSide, transparent: true, depthWrite: false,
      uniforms: {
        uVE: { value: this.ve },
        uFogColor: { value: new THREE.Color(0x050b14) }, uFogDensity: { value: 0.0026 }
      },
      vertexShader: `
        attribute float elev; attribute float elevR; attribute float t; attribute vec2 edgeN;
        uniform float uVE;
        varying float vDepthM; varying float vFloorM; varying vec3 vWorld; varying vec3 vN;
        void main(){
          // spans sea surface → seafloor; degenerate (invisible) over land.
          // clamp down to the exact terrain edge so glass meets the floor
          float yFloor = min(min(elev, elevR), 0.0) * uVE/1000.0;
          vec3 p = position;
          p.y = mix(0.0, yFloor, t);
          vDepthM = -p.y * 1000.0 / uVE;
          vFloorM = max(0.0, -elev);
          vN = normalize(vec3(edgeN.x, 0.0, edgeN.y));
          vWorld = p;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: `
        uniform vec3 uFogColor; uniform float uFogDensity;
        varying float vDepthM; varying float vFloorM; varying vec3 vWorld; varying vec3 vN;
        void main(){
          if (vFloorM < 2.0) discard;                 // land column → no water pane
          vec3 V = normalize(cameraPosition - vWorld);
          float fres = pow(1.0 - abs(dot(V, vN)), 2.0);
          // clear glass tint: pale aqua near surface → deep indigo at depth
          vec3 c0 = vec3(0.16, 0.44, 0.52);
          vec3 c1 = vec3(0.05, 0.19, 0.30);
          vec3 c2 = vec3(0.018, 0.075, 0.165);
          vec3 col = mix(c0, c1, smoothstep(0.0, 700.0, vDepthM));
          col = mix(col, c2, smoothstep(700.0, 4200.0, vDepthM));
          // faint isobath strata every 1000 m — barely-there engineering lines
          float b2 = abs(fract(vDepthM/1000.0) - 0.5);
          float strata = smoothstep(0.016, 0.0, b2) * smoothstep(120.0, 600.0, vDepthM);
          col += vec3(0.16, 0.36, 0.44) * strata * 0.10;
          // luminous waterline right at the surface
          float rim = exp(-vDepthM/60.0);
          col += vec3(0.22, 0.52, 0.60) * rim * 0.5;
          // transparency: glassy — read-through everywhere, denser with depth
          float alpha = 0.055
                      + 0.16 * smoothstep(0.0, 3500.0, vDepthM)
                      + fres * 0.14
                      + strata * 0.05
                      + rim * 0.18;
          ${'${FOG}'}
          gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.5));
        }`.replace("${FOG}", FOG)
    });
    this.waterWallMat = wMat;
    const wMesh = new THREE.Mesh(wGeo, wMat);
    wMesh.renderOrder = 38;             // after slices/particles, before surface
    this.scene.add(wMesh);

    // ============ 3 · bottom cap + block frame ==============================
    const capGeo = new THREE.PlaneGeometry(W, H);
    capGeo.rotateX(-Math.PI / 2);
    const capMat = new THREE.MeshBasicMaterial({ color: 0x0b0906, side: THREE.DoubleSide, fog: true });
    this.bottomCap = new THREE.Mesh(capGeo, capMat);
    this.bottomCap.position.y = -BASE_KM * this.ve;
    this.bottomCap.renderOrder = 0;
    this.scene.add(this.bottomCap);
    this.buildFrame();
  },

  /** Thin architectural frame: top waterline rectangle + corner posts + base. */
  buildFrame() {
    if (this.frameLines) { this.scene.remove(this.frameLines); this.frameLines.geometry.dispose(); }
    const x0 = DOMAIN.lon0 - DOMAIN.cx, x1 = DOMAIN.lon1 - DOMAIN.cx;
    const z0 = -(DOMAIN.lat1 - DOMAIN.cz), z1 = -(DOMAIN.lat0 - DOMAIN.cz);
    const yb = -BASE_KM * this.ve;
    const v = [];
    const rect = (y) => v.push(x0, y, z0, x1, y, z0, x1, y, z0, x1, y, z1, x1, y, z1, x0, y, z1, x0, y, z1, x0, y, z0);
    rect(0.02); rect(yb);
    for (const [cx, cz] of [[x0, z0], [x1, z0], [x1, z1], [x0, z1]]) v.push(cx, 0.02, cz, cx, yb, cz);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
    this.frameLines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({
      color: 0x3d5f80, transparent: true, opacity: 0.55
    }));
    this.frameLines.renderOrder = 46;
    this.scene.add(this.frameLines);
  },

  // --------------------------------------------------------------- water
  buildWater() {
    const geo = new THREE.PlaneGeometry(W, H, 220, 172);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      uniforms: {
        uTime: { value: 0 }, uBathy: { value: this.bathyTex },
        uOpacity: { value: 0.5 }
      },
      vertexShader: `
        uniform float uTime; uniform sampler2D uBathy;
        varying vec3 vW; varying vec3 vN; varying vec2 vUVb;
        const vec2 LL0 = vec2(38.0, -28.0); const vec2 LLS = vec2(74.0, 58.0);
        // sum of gentle directional waves (world units)
        float wv(vec2 p, float t){
          float w = 0.0;
          w += sin(dot(p, vec2(0.42, 0.31)) + t*0.60) * 0.55;
          w += sin(dot(p, vec2(-0.27, 0.51)) - t*0.48 + 1.7) * 0.35;
          w += sin(dot(p, vec2(0.93, -0.64)) + t*0.95 + 4.1) * 0.16;
          w += sin(dot(p, vec2(1.71, 1.32)) - t*1.30 + 2.3) * 0.07;
          return w;
        }
        void main(){
          vec2 ll = vec2(position.x + 75.0, -position.z + 1.0);
          vUVb = (ll - LL0) / LLS;
          float b = texture2D(uBathy, vUVb).r;
          // amplitude fades toward shore, zero over land
          float a = 0.050 * smoothstep(-2.0, -55.0, b);
          vec3 p = position;
          // float slightly above the surface field slice to avoid z-fighting
          p.y = 0.22 + wv(position.xz, uTime) * a;
          float e = 0.35;
          float hx = (wv(position.xz + vec2(e,0.0), uTime) - wv(position.xz - vec2(e,0.0), uTime)) * a / (2.0*e);
          float hz = (wv(position.xz + vec2(0.0,e), uTime) - wv(position.xz - vec2(0.0,e), uTime)) * a / (2.0*e);
          vN = normalize(vec3(-hx, 1.0, -hz));
          vW = p;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: `
        uniform float uTime; uniform float uOpacity; uniform sampler2D uBathy;
        varying vec3 vW; varying vec3 vN; varying vec2 vUVb;
        float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7)))*43758.5453); }
        void main(){
          // per-fragment land mask → crisp coastline
          float b = texture2D(uBathy, vUVb).r;
          if (b > -1.0) discard;
          vec3 V = normalize(cameraPosition - vW);
          vec3 N = normalize(vN);
          if (V.y < 0.0) N = -N;   // looking from underneath
          float fres = pow(1.0 - abs(dot(V, N)), 3.0);
          // thin glass sheet: nearly clear at nadir, silvered at grazing angles
          vec3 shallow = vec3(0.10, 0.34, 0.40);
          vec3 deepc   = vec3(0.030, 0.13, 0.22);
          vec3 base = mix(shallow, deepc, smoothstep(-8.0, -650.0, b));
          vec3 sky = vec3(0.34, 0.58, 0.68);
          vec3 col = mix(base, sky, fres*0.9);
          // sun glint
          vec3 L = normalize(vec3(-0.55, 0.72, 0.42));
          vec3 Hv = normalize(L + V);
          float spec = pow(max(dot(N, Hv), 0.0), 300.0);
          col += vec3(1.0, 0.96, 0.84) * spec * 0.9;
          // micro-sparkle glitter (sparse, subtle)
          float g = hash(floor(vW.xz*14.0) + floor(uTime*3.0));
          col += vec3(0.9, 0.95, 1.0) * step(0.9975, g) * 0.18 * smoothstep(0.3, 0.7, dot(N, L));
          // narrow shore foam band only
          float foam = smoothstep(-9.0, -1.2, b);
          float fpat = 0.55 + 0.45*sin(b*0.9 + uTime*1.6 + vW.x*2.0 + vW.z*1.7);
          col += vec3(0.72, 0.84, 0.86) * foam * fpat * 0.30;
          // transparent: the model fields below must stay readable
          float alpha = uOpacity * (0.10 + 0.62*fres) + foam*0.18 + spec*0.30;
          gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.72));
        }`
    });
    this.waterMat = mat;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = 40;
    this.scene.add(mesh);
  },

  // --------------------------------------------- coastline via marching squares
  buildCoastline() {
    const nx = Bathy.nx, ny = Bathy.ny, d = Bathy.data;
    const verts = [];
    const m = Bathy.meta;
    const lx = (m.lon1 - m.lon0) / (nx - 1), ly = (m.lat1 - m.lat0) / (ny - 1);
    const val = (i, j) => d[j * nx + i];
    const ip = (a, b) => a / (a - b); // zero crossing fraction
    for (let j = 0; j < ny - 1; j++) {
      for (let i = 0; i < nx - 1; i++) {
        const v00 = val(i, j), v10 = val(i + 1, j), v01 = val(i, j + 1), v11 = val(i + 1, j + 1);
        const c = (v00 > 0 ? 1 : 0) | (v10 > 0 ? 2 : 0) | (v11 > 0 ? 4 : 0) | (v01 > 0 ? 8 : 0);
        if (c === 0 || c === 15) continue;
        const lon = m.lon0 + i * lx, lat = m.lat0 + j * ly;
        const pts = [];
        if ((c & 1) !== ((c >> 1) & 1)) pts.push([lon + ip(v00, v10) * lx, lat]);
        if (((c >> 1) & 1) !== ((c >> 2) & 1)) pts.push([lon + lx, lat + ip(v10, v11) * ly]);
        if (((c >> 3) & 1) !== ((c >> 2) & 1)) pts.push([lon + ip(v01, v11) * lx, lat + ly]);
        if ((c & 1) !== ((c >> 3) & 1)) pts.push([lon, lat + ip(v00, v01) * ly]);
        if (pts.length >= 2) {
          const [x1, z1] = toWorld(pts[0][0], pts[0][1]);
          const [x2, z2] = toWorld(pts[1][0], pts[1][1]);
          verts.push(x1, 0.06, z1, x2, 0.06, z2);
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    const mat = new THREE.LineBasicMaterial({ color: 0xbfe8e2, transparent: true, opacity: 0.75 });
    const lines = new THREE.LineSegments(geo, mat);
    lines.renderOrder = 45;
    this.scene.add(lines);
  },

  // ------------------------------------------------------------ graticule
  buildGraticule() {
    const verts = [];
    for (let lon = 40; lon <= 110; lon += 10) {
      const [x] = toWorld(lon, 0);
      verts.push(x, 0.04, -(DOMAIN.lat1 - DOMAIN.cz), x, 0.04, -(DOMAIN.lat0 - DOMAIN.cz));
    }
    for (let lat = -20; lat <= 30; lat += 10) {
      const [, z] = toWorld(0, lat);
      verts.push(DOMAIN.lon0 - DOMAIN.cx, 0.04, z, DOMAIN.lon1 - DOMAIN.cx, 0.04, z);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    const grat = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: 0x2e4a66, transparent: true, opacity: 0.35 }));
    grat.renderOrder = 44;
    this.graticule = grat;
    this.scene.add(grat);
    // equator highlight
    const eq = new THREE.BufferGeometry();
    const [, ze] = toWorld(0, 0);
    eq.setAttribute('position', new THREE.Float32BufferAttribute([DOMAIN.lon0 - DOMAIN.cx, 0.05, ze, DOMAIN.lon1 - DOMAIN.cx, 0.05, ze], 3));
    const eql = new THREE.Line(eq, new THREE.LineBasicMaterial({ color: 0x38607f, transparent: true, opacity: 0.6 }));
    this.scene.add(eql);
  },

  /**
   * Map-grade text sprite.
   *
   * Labels sit on top of the field colormaps (thermal runs near-white/yellow at
   * the hot end, algae near-white at the top), so flat tinted text disappeared
   * over large parts of the domain. Every label is therefore CASED: one crisp
   * dark stroke behind the fill, which reads against ANY underlying colour —
   * pale yellow ocean, dark abyss or green land — without an opaque plate over
   * the data.
   *
   * The casing is deliberately THIN (15% of type size, single stroke, no glow).
   * An earlier pass stacked a blurred glow plus a doubled heavy stroke at 22%,
   * chasing legibility that had actually been lost to a paint-order bug
   * elsewhere. With that bug fixed the heavy treatment was pure surplus: at 22%
   * the stroke of one letter merges into the next, so the counters of 'a', 'e',
   * 'B' silt up and the whole word reads as a dark rounded plate with light
   * scratches in it. A stroke is a casing only while it stays narrower than the
   * space between the strokes of the type.
   */
  makeTextSprite(text, {
    size = 44, color = '#9db8d4', bg = null, weight = 600, font = 'Inter',
    halo = true, haloColor = 'rgba(6,10,16,0.92)', haloWidth = null, track = 0
  } = {}) {
    // Legibility floor. Callers legitimately want semantic colour — an IMD
    // category tint, a variable's accent — but several of those hues (the blue
    // 'D'/'DD' greys, the deep red 'SuCS') are dark enough that against the
    // near-black casing the glyph had barely 4.5:1 and read as mud. Rather than
    // audit every call site, the fill is lifted here until it clears WCAG AAA
    // against the casing, preserving hue and saturation. No caller can now
    // produce an illegible label.
    color = liftForContrast(color);
    // Authoring resolution is matched to the RENDERED size, with a small
    // supersample for edge quality. The label pass draws a cap height of
    // size·LABEL_PX screen pixels, so authoring at the nominal `size` would mean
    // ~1.8× minification — and minification averages the thin dark casing into
    // the light fill, which is exactly how the labels ended up as mid-grey mush
    // over the warm ramp. Canvas text is vector, so authoring smaller costs
    // nothing in sharpness.
    const DPR = LABEL_PX * 1.35;
    const fontSpec = w => `${weight} ${w}px ${font}`;
    const meas = document.createElement('canvas').getContext('2d');
    meas.font = fontSpec(size);
    meas.letterSpacing = `${track}px`;
    const tw = Math.ceil(meas.measureText(text).width);
    // Casing width, and the canvas padding that has to contain it. `strokeText`
    // centres the stroke on the outline, so only half of it lies outside the
    // glyph — hence hw/2 plus a little optical margin. The old padding budgeted
    // for the (now removed) blur and left every sprite with a large transparent
    // border, which inflated the collision boxes and the apparent size alike.
    const hw = haloWidth ?? Math.max(2, size * LABEL_CASE);
    const pad = Math.ceil(hw * 0.5 + size * 0.16);
    const w = tw + pad * 2, h = Math.ceil(size * 1.18) + pad;

    const c = document.createElement('canvas');
    c.width = w * DPR; c.height = h * DPR;
    const ctx = c.getContext('2d');
    ctx.scale(DPR, DPR);
    if (bg) { ctx.fillStyle = bg; ctx.beginPath(); ctx.roundRect(0, 0, w, h, size * 0.28); ctx.fill(); }
    ctx.font = fontSpec(size);
    ctx.letterSpacing = `${track}px`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const cx = w / 2, cy = h / 2;
    if (halo) {
      // ONE stroke. Round joins so corners do not spike, and full opacity so
      // there is nothing for filtering to dilute — that, not width or blur, is
      // what makes a casing hold up when the label is minified.
      ctx.lineWidth = hw;
      ctx.lineJoin = 'round'; ctx.lineCap = 'round'; ctx.miterLimit = 2;
      ctx.strokeStyle = 'rgba(4,7,12,0.95)';
      ctx.strokeText(text, cx, cy);
    }
    ctx.fillStyle = color;
    ctx.fillText(text, cx, cy);

    const tex = new THREE.CanvasTexture(c);
    tex.anisotropy = 8;
    // Linear (no mipmaps): mip levels are pre-averaged, so a mipped label blends
    // its dark casing into its light fill and turns grey the moment it is
    // minified at all. The label pass holds the sprite at a near-1:1 texel ratio
    // anyway, so mipmaps buy nothing and cost legibility.
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    // Labels are MAP TYPE, not scene objects: they must be legible over the
    // field, not shaded by it. The real reason the old labels washed out was
    // paint order — a label at the default renderOrder 0 was overpainted by the
    // semi-transparent slice (20) and water surface (38), so anything sitting
    // over ocean got a yellow veil while the same label over dark land stayed
    // crisp. Drawing last with depth testing off puts type on top of the map,
    // which is where cartographic type belongs.
    const mat = new THREE.SpriteMaterial({
      map: tex, transparent: true, depthWrite: false, depthTest: false });
    const spr = new THREE.Sprite(mat);
    spr.renderOrder = LABEL_ORDER;
    const sx = w / size * 1.5, sy = h / size * 1.5;
    spr.scale.set(sx, sy, 1);
    // Geometry bookkeeping for the constant-screen-size pass in update():
    //   baseScale — world size at scale factor 1 (aspect is preserved from it)
    //   textPx    — the declared type size, i.e. the design intent
    //   capFrac   — what fraction of the sprite's height is actual glyph, so
    //               the pass can target a true on-screen cap height rather than
    //               the padded canvas height
    spr.userData.baseScale = [sx, sy];
    spr.userData.textPx = size;
    spr.userData.capFrac = size / h;
    // Ink extents as a fraction of the sprite, so the collision pass can use the
    // real text box instead of a guessed fraction of the padded canvas. These
    // were hard-coded constants tuned against the old (much larger) padding, and
    // silently became wrong the moment the casing was slimmed down.
    spr.userData.inkFrac = [tw / w, (size * 1.02) / h];
    return spr;
  },

  /**
   * Register a sprite with the adaptive-label pass in update().
   *
   *   near / far — the camera-distance band the label lives in (world units).
   *                Fades in past `near`, out toward `far`.
   *   base       — peak opacity inside the band.
   *   ref        — camera distance at which the label draws at its natural
   *                size; the pass compensates around it so apparent size stays
   *                near-constant instead of ballooning as you zoom in.
   *   prio       — collision priority. When two labels overlap on screen the
   *                lower-priority one is suppressed, so a crowded basin (seven
   *                historical cyclone tracks, say) thins out to the storms that
   *                matter instead of overprinting into an unreadable pile.
   *   stack      — optional group id. Labels sharing a stack id are the lines of
   *                one multi-line callout, are meant to touch, and so are exempt
   *                from colliding with each other.
   *
   * Exposed on Scene so other modules (hazard tracks, markers) get the same
   * declutter + constant-apparent-size behaviour as the basemap labels.
   */
  registerLabel(spr, near, far, base = 1, ref = null, prio = 0, stack = null) {
    spr.userData.band = [near, far, base];
    spr.userData.refDist = ref ?? near * 1.85;
    spr.userData.prio = prio;
    spr.userData.stack = stack;
    (this._adaptive ||= []).push(spr);
    return spr;
  },

  /**
   * Lay out the lines of one multi-line callout, top line first.
   *
   * THIS is what produced "SCS · Se**ARNAV**ic Storm". The lines were given
   * separate WORLD positions a fixed number of world units apart, while the
   * label pass sizes them in SCREEN space. Those two laws disagree with zoom:
   * the gap between the lines scales as 1/d while the type does not, so there is
   * exactly one distance at which the spacing is right. Closer in the lines drift
   * apart; further out the gap collapses and the lines print through each other.
   * The collision pass could never catch it either — lines of one callout share a
   * `stack` id and are exempt from each other by design, which is correct: you do
   * not want a storm's own category line suppressing its name.
   *
   * The fix is to stop describing the layout in world units. All lines share ONE
   * anchor position and are separated in SCREEN space, via each sprite's
   * `center` — the same transform that carries the sizing, so the stack is rigid
   * at every zoom by construction.
   *
   * This function only records the ORDER. The leading itself has to be applied in
   * the frame loop (see the stack pass in update) because the relative-size
   * damping scales each line independently: a name at size 30 and its category
   * line at size 23 do not stay in proportion once one of them is damped and the
   * other is held by the legibility floor. Measured, the size-30 line rendered at
   * 13.2 px cap while the size-23 line under it rendered at 14.7 px — so leading
   * derived from the DESIGNED sizes put the second line 2.8 px inside the first.
   * Only the actual rendered heights can be trusted.
   */
  stackLabels(sprites) {
    sprites.forEach((s, i) => {
      s.userData.stackOrder = i;                       // 0 = top line
      s.center.y = 0.5;                                // set per-frame in update
      s.userData.centerY = 0.5;
    });
    return sprites;
  },

  /**
   * PR 9 sprite renderer, VERBATIM — used only for the basemap geographic
   * names. Plain canvas text at 1:1 resolution, no supersampling, no casing
   * stroke, no contrast lifting, mipmapped texture, PR 9's exact canvas
   * padding and world-scale law (w/size·1.5). This is what gives the names
   * their PR 9 apparent size and weight; the overhauled makeTextSprite above
   * (thick casing + near-white lift + tight padding) reads visibly bigger
   * and heavier at the same nominal size, and stays for hazard callouts only.
   *
   * The ONLY addition is the paint-order visibility fix: depthTest off and a
   * top render order, so the semi-transparent water/slice layers can no
   * longer overpaint the type with a yellow veil. Nothing about the glyphs
   * themselves is altered.
   */
  makeBasemapSprite(text, { size = 44, color = '#9db8d4', bg = null, weight = 600, font = 'Inter' } = {}) {
    const c = document.createElement('canvas');
    const ctx = c.getContext('2d');
    ctx.font = `${weight} ${size}px ${font}`;
    const w = Math.ceil(ctx.measureText(text).width) + 26, h = size + 22;
    c.width = w; c.height = h;
    const ctx2 = c.getContext('2d');
    if (bg) { ctx2.fillStyle = bg; ctx2.beginPath(); ctx2.roundRect(0, 0, w, h, 12); ctx2.fill(); }
    ctx2.font = `${weight} ${size}px ${font}`;
    ctx2.fillStyle = color; ctx2.textAlign = 'center'; ctx2.textBaseline = 'middle';
    ctx2.fillText(text, w / 2, h / 2 + 2);
    const tex = new THREE.CanvasTexture(c);
    tex.anisotropy = 4;
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, depthTest: false });
    const spr = new THREE.Sprite(mat);
    spr.renderOrder = LABEL_ORDER;
    spr.scale.set(w / size * 1.5, h / size * 1.5, 1);
    return spr;
  },

  buildLabels() {
    const group = new THREE.Group();
    // BASEMAP labels are the PR 9 implementation, verbatim: PR 9 sprites
    // (makeBasemapSprite above — same text scale, font size, colours, canvas
    // metrics and world-scale law) that are deliberately NOT registered with
    // the adaptive constant-screen-size engine. They scale in WORLD units, so
    // the names shrink naturally with the map as you zoom — classic
    // cartographic type, exactly as PR 9 renders it.
    //
    // Each label carries a zoom band [near, far] in world units of
    // camera-to-label distance: fully visible inside the band, smooth fade at
    // both ends, so the screen never clutters:
    //   · far view  → only ocean basins & INDIA
    //   · mid view  → seas, islands, ridges appear; giant basin text fades
    //   · close view→ cities & local features; regional text gone
    // The band fade is applied by the simple basemap pass in update().
    //
    // The only non-PR-9 element is the paint-order visibility fix inside
    // makeBasemapSprite (depth test off + top render order) — the fix for the
    // yellow water-layer veil, with zero effect on glyph size or weight.
    const setBand = (s, near, far, base = 1) => {
      s.userData.band = [near, far, base];
      (this._banded ||= []).push(s);
    };

    // graticule labels — mid band only (useless when very far or very close)
    for (let lon = 40; lon <= 110; lon += 10) {
      const s = this.makeBasemapSprite(`${lon}°E`, { size: 40, color: '#5a7896' });
      const [x, z] = toWorld(lon, DOMAIN.lat0 + 0.4);
      s.position.set(x, 0.6, z + 1.6);
      setBand(s, 14, 150, 0.9);
      group.add(s);
    }
    for (let lat = -20; lat <= 30; lat += 10) {
      const s = this.makeBasemapSprite(lat === 0 ? 'EQ' : `${Math.abs(lat)}°${lat > 0 ? 'N' : 'S'}`,
        { size: 40, color: '#5a7896' });
      const [x, z] = toWorld(DOMAIN.lon0 + 0.4, lat);
      s.position.set(x - 1.8, 0.6, z);
      setBand(s, 14, 150, 0.9);
      group.add(s);
    }
    // geographic labels — tiered zoom bands
    //   [name, lon, lat, color, size, near, far]
    const geoNames = [
      // tier 0 · basins: only from afar
      ['ARABIAN SEA',       64,   14,   '#7fa3c0', 62, 46, 900],
      ['BAY OF BENGAL',     87.5, 12.5, '#7fa3c0', 62, 46, 900],
      ['INDIAN OCEAN',      78,  -15,   '#7fa3c0', 70, 52, 900],
      ['INDIA',             78.6, 21.5, '#c9b896', 66, 46, 900],
      // tier 1 · seas & islands: mid zoom
      ['Andaman Sea',       96.5,  9.5, '#6b8aa8', 42, 16, 90],
      ['Laccadive Sea',     74,    6.5, '#6b8aa8', 38, 16, 80],
      ['Somali Basin',      52,    2,   '#6b8aa8', 40, 16, 90],
      ['Sri Lanka',         80.8,  7.8, '#b8a888', 34, 12, 70],
      ['Sumatra',          100.5, -1.5, '#b8a888', 40, 14, 80],
      ['Madagascar',        47,  -20.5, '#b8a888', 42, 14, 80],
      // tier 2 · seafloor features: mid-close zoom
      ['Ninety East Ridge', 90.2, -8,   '#5a7896', 34, 12, 60],
      ['Carlsberg Ridge',   61,    4,   '#5a7896', 34, 12, 60]
    ];
    for (const [name, lon, lat, color, sz, near, far] of geoNames) {
      const s = this.makeBasemapSprite(name, { size: sz, color, weight: 700 });
      const [x, z] = toWorld(lon, lat);
      const e = this.dispAt(lon, lat);
      s.position.set(x, e > 0 ? (e / 1000) * this.landScale + 1.3 : 0.9, z);
      setBand(s, near, far);
      group.add(s);
    }
    // city markers — close zoom only
    const cities = [
      ['Mumbai', 72.87, 19.07], ['Chennai', 80.27, 13.08], ['Visakhapatnam · INCOIS', 83.3, 17.7],
      ['Kochi', 76.26, 9.93], ['Colombo', 79.86, 6.93], ['Port Blair', 92.75, 11.66]
    ];
    for (const [name, lon, lat] of cities) {
      const [x, z] = toWorld(lon, lat);
      const e = Math.max(0, this.dispAt(lon, lat));
      const y = (e / 1000) * this.landScale + 0.25;
      const dot = new THREE.Mesh(new THREE.SphereGeometry(0.16, 10, 8),
        new THREE.MeshBasicMaterial({ color: 0xffd9a0, transparent: true }));
      dot.position.set(x, y, z);
      const s = this.makeBasemapSprite(name, { size: 34, color: '#e8d5b0', weight: 600 });
      s.position.set(x, y + 1.1, z);
      setBand(s, 6, 46);
      s.userData.dot = dot;          // dot follows its label's visibility
      group.add(dot, s);
    }
    this.labelGroup = group;
    this.scene.add(group);
  },

  setVE(ve) {
    this.ve = ve;
    this.terrainMat.uniforms.uVE.value = ve;
    this.skirtMat.uniforms.uVE.value = ve;
    if (this.waterWallMat) this.waterWallMat.uniforms.uVE.value = ve;
    if (this.bottomCap) this.bottomCap.position.y = -BASE_KM * ve;
    this.buildFrame();
  },

  // ------------------------------------------------------------------- pan
  //
  // OrbitControls' own right-drag pan is there, but it is undiscoverable and,
  // more importantly, WRONG for a fixed-extent map: it pans along the camera's
  // local axes, so with a tilted camera "left" drifts in altitude and the
  // diorama slides out of frame with no way back except a full view reset.
  //
  // These helpers pan the ORBIT TARGET across the sea-surface plane instead, so
  // panning always means "move the map centre", stays in the horizontal plane
  // regardless of pitch, and cannot lose the model:
  //   · direction is taken from the camera's azimuth, so "left" is left ON SCREEN
  //   · the step scales with camera distance, so one nudge moves the same
  //     fraction of the viewport at every zoom (a fixed world step would be a
  //     twitch when zoomed out and a leap when zoomed in)
  //   · the target is clamped to the domain plus a small margin, so the map can
  //     be re-centred but never pushed off screen
  panBy(dxFrac, dzFrac) {
    const t = this.controls.target;
    const cam = this.camera.position;
    // camera azimuth: angle of the camera's ground offset from +Z toward +X
    const az = Math.atan2(cam.x - t.x, cam.z - t.z);
    // one unit of `frac` = this many world units, i.e. a share of the visible
    // height at the current distance — the same law the labels use
    const d = Math.hypot(cam.x - t.x, cam.y - t.y, cam.z - t.z);
    const span = 2 * d * Math.tan(this.camera.fov * Math.PI / 360);
    // screen-right and screen-up(=into the scene) in the ground plane
    const sx = dxFrac * span, sz = dzFrac * span;
    const before = t.clone();
    t.x += sx * Math.cos(az) + sz * Math.sin(az);
    t.z += -sx * Math.sin(az) + sz * Math.cos(az);
    this.clampTarget();
    // Carry the camera by the SAME delta. OrbitControls does not do this for us:
    // it derives the camera from its own spherical state and only re-reads the
    // target as the point it aims AT, so moving the target alone swings the
    // camera's aim instead of translating the view — the map skews and the
    // distance drifts (measured 82.1 -> 83.1 world units on a single nudge).
    // Translating both keeps the offset rigid, which is what panning means.
    // Applied after clampTarget so a clamped nudge moves the camera by the
    // distance actually travelled, not the distance requested.
    this.camera.position.add(t.clone().sub(before));
  },

  /** Keep the orbit target within the domain (plus margin) so the map is never lost. */
  clampTarget() {
    const t = this.controls.target;
    const mx = 10;                                  // world units of overscroll
    const x0 = DOMAIN.lon0 - DOMAIN.cx - mx, x1 = DOMAIN.lon1 - DOMAIN.cx + mx;
    const z0 = -(DOMAIN.lat1 - DOMAIN.cz) - mx, z1 = -(DOMAIN.lat0 - DOMAIN.cz) + mx;
    t.x = Math.min(x1, Math.max(x0, t.x));
    t.z = Math.min(z1, Math.max(z0, t.z));
  },

  /** Geographic coordinates of the current map centre (the orbit target). */
  centerGeo() {
    const t = this.controls.target;
    return toGeo(t.x, t.z);
  },

  /**
   * Flush leftover inertia from OrbitControls.
   *
   * With enableDamping the controls keep an internal panOffset/sphericalDelta
   * that update() keeps applying for ~2s after the mouse is released. Measured
   * after a single left-drag pan: the target kept coasting 6.26 -> 7.43 world
   * units. That residue also fights any animation we drive ourselves, which is
   * what made a recentre land at 77.8°E instead of 74°E.
   *
   * Running one update() with damping off consumes those deltas and zeroes
   * them, which is the only way to clear them without touching private fields.
   */
  stopMomentum() {
    const damp = this.controls.enableDamping;
    this.controls.enableDamping = false;
    this.controls.update();          // applies and clears the pending deltas
    this.controls.enableDamping = damp;
  },

  /**
   * Recentre on a lon/lat, keeping the CURRENT camera distance and orientation.
   * Distinct from flyTo, which also imposes a distance and a canned bearing —
   * re-centring must not throw away a view the user has set up.
   */
  centerOn(lon, lat, dur = 700) {
    // Clear inertia first, or coasting from a just-finished drag is added on
    // top of the lerp and the recentre overshoots its target.
    this.stopMomentum();
    const [x, z] = toWorld(lon, lat);
    const t0 = this.controls.target.clone();
    const off = this.camera.position.clone().sub(t0);   // preserve dist + bearing
    const t1 = new THREE.Vector3(x, t0.y, z);
    const tStart = performance.now();
    const ease = s => s < 0.5 ? 4 * s * s * s : 1 - Math.pow(-2 * s + 2, 3) / 2;
    const step = () => {
      const s = Math.min(1, (performance.now() - tStart) / dur);
      const e = ease(s);
      this.controls.target.lerpVectors(t0, t1, e);
      this.camera.position.copy(this.controls.target).add(off);
      if (s < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  },

  /**
   * Raise/lower the view, keeping the camera's offset to the target rigid —
   * the vertical counterpart of panBy, for Q/E.
   *
   * Clamped to the camera's own Y rather than the target's: the target sits at
   * y=-6 and the camera far above it, so bounding the target would let the
   * camera climb past maxDistance and the map would shrink to nothing.
   */
  liftBy(dyFrac) {
    const t = this.controls.target, cam = this.camera.position;
    const d = Math.hypot(cam.x - t.x, cam.y - t.y, cam.z - t.z);
    const span = 2 * d * Math.tan(this.camera.fov * Math.PI / 360);
    let dy = dyFrac * span;
    // keep the camera between just above the sea surface and the orbit ceiling
    const yMin = 6, yMax = 300;
    dy = Math.min(yMax - cam.y, Math.max(yMin - cam.y, dy));
    t.y += dy;
    cam.y += dy;
  },

  /**
   * Continuous WASD/QE flight, driven once per frame from the animate loop.
   * `keys` is the live set of held keys; dt keeps the speed frame-rate
   * independent, so it feels the same at 30 and 144 fps.
   *
   * Movement is expressed as a fraction of the viewport per second and routed
   * through panBy/liftBy, so it inherits their screen-relative direction and
   * zoom scaling: close in you creep, far out you cover ground, exactly as the
   * D-pad and drag do.
   */
  flyTick(keys, dt, fast = false) {
    if (!keys || keys.size === 0) return false;
    let x = 0, z = 0, y = 0;
    if (keys.has('w')) z -= 1;
    if (keys.has('s')) z += 1;
    if (keys.has('a')) x -= 1;
    if (keys.has('d')) x += 1;
    if (keys.has('q')) y -= 1;
    if (keys.has('e')) y += 1;
    if (!x && !z && !y) return false;
    // normalise the ground vector so diagonals are not ~1.41x faster
    if (x && z) { const k = Math.SQRT1_2; x *= k; z *= k; }
    const v = FLY_SPEED * (fast ? FLY_BOOST : 1) * Math.min(dt, 0.05);
    if (x || z) this.panBy(x * v, z * v);
    if (y) this.liftBy(y * v);
    return true;
  },

  /** Toggle drag-to-pan on the left mouse button (rotate moves to the right). */
  setPanMode(on) {
    // Flush inertia BEFORE remapping the buttons: coasting from a pan drag
    // would otherwise keep sliding the map after the user has switched back to
    // orbiting, making the mode change feel like it half-applied.
    this.stopMomentum();
    this.panMode = !!on;
    const mb = THREE.MOUSE;
    // In pan mode the primary button pans and the secondary rotates; otherwise
    // the stock mapping. Touch follows suit: one finger pans, two still rotate.
    this.controls.mouseButtons = on
      ? { LEFT: mb.PAN, MIDDLE: mb.DOLLY, RIGHT: mb.ROTATE }
      : { LEFT: mb.ROTATE, MIDDLE: mb.DOLLY, RIGHT: mb.PAN };
    this.controls.touches = on
      ? { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_ROTATE }
      : { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
    // Screen-space panning keeps the drag in the horizontal plane rather than
    // sliding along the camera's tilted local axes — same reason as panBy.
    this.controls.screenSpacePanning = false;
    return this.panMode;
  },

  flyTo(lon, lat, dist = 22, dur = 1400) {
    const [x, z] = toWorld(lon, lat);
    const startT = this.controls.target.clone();
    const startP = this.camera.position.clone();
    const endT = new THREE.Vector3(x, -2, z);
    const dir = new THREE.Vector3(0.25, 0.62, 0.74).normalize();
    const endP = endT.clone().add(dir.multiplyScalar(dist));
    const t0 = performance.now();
    const ease = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    const step = () => {
      const t = Math.min(1, (performance.now() - t0) / dur);
      const e = ease(t);
      this.controls.target.lerpVectors(startT, endT, e);
      this.camera.position.lerpVectors(startP, endP, e);
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  },

  update(dt, elapsed) {
    this.waterMat.uniforms.uTime.value = elapsed;
    this.skyMat.uniforms.uTime.value = elapsed;
    // ---- basemap labels (plain world-scaled sprites) ------------------------
    // Geographic names deliberately live OUTSIDE the adaptive engine below:
    // they scale with the map like classic cartographic type (big basin names
    // from afar that shrink as you zoom), with only the zoom-band fade applied
    // here. See the note in buildLabels().
    if (this._banded && this.labelGroup && this.labelGroup.visible) {
      const cp = this.camera.position;
      const sm = (e0, e1, x) => {
        const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
        return t * t * (3 - 2 * t);
      };
      for (const ch of this._banded) {
        const [near, far, base = 1] = ch.userData.band;
        const d = ch.position.distanceTo(cp);
        // ease in past `near`, ease out toward `far`
        const a = sm(near * 0.72, near, d) * (1 - sm(far * 0.78, far, d)) * base;
        ch.material.opacity = a;
        ch.visible = a > 0.02;
        const dot = ch.userData.dot;
        if (dot) { dot.material.opacity = Math.max(a, 0.15); dot.visible = a > 0.02 || d < 60; }
      }
    }
    // ---- adaptive labels ---------------------------------------------------
    // Two jobs, both per-frame:
    //
    // 1 · DECLUTTER. Each sprite carries a zoom band [near, far] in world units
    //     of camera-to-label distance: fully visible inside, smooth fade at
    //     both ends. Far view → basins only; mid → seas, islands, ridges;
    //     close → cities and local features.
    //
    // 2 · CONSTANT SCREEN SIZE. Sprites are scaled in WORLD units, so their
    //     on-screen size grows as 1/distance — zooming into the Bay of Bengal
    //     used to leave a single label spanning the viewport. We solve the
    //     perspective projection exactly for the world height that renders at a
    //     fixed pixel cap height:
    //
    //         px = worldH / (2·d·tan(fov/2)) · viewportH
    //     ⇒   worldH = targetPx / viewportH · 2·d·tan(fov/2)
    //
    //     so the label holds its designed type size at every zoom level, the
    //     way type behaves on a real map. `capFrac` converts between the padded
    //     canvas height and the glyph cap height so the target really is the
    //     size of the letters, not of the transparent margin.
    //
    // 2b · RELATIVE-SIZE CEILING. Constant screen size is only the right law in
    //     one direction. Zooming out, the feature shrinks toward a thumbnail
    //     while its name stays 25 px, so BAY OF BENGAL ends up wider than the
    //     bay. Past `near · LABEL_GROW` the world height is therefore frozen and
    //     the label shrinks with the map, holding its proportion to the feature —
    //     down to a legibility floor, below which it holds instead.
    //
    // 3 · COLLISION DECLUTTER. Because sizing is now constant in SCREEN space,
    //     crowding is a screen-space problem: seven cyclone callouts in one
    //     basin overprint into an unreadable pile. Labels are projected to
    //     screen rects and the lower-priority one of any overlapping pair is
    //     dropped — the standard cartographic label-placement rule.
    if (this._adaptive) {
      const cp = this.camera.position;
      const sm = (e0, e1, x) => {
        const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
        return t * t * (3 - 2 * t);
      };
      const cv = this.renderer.domElement;
      const vw = cv.clientWidth || 1600, vh = cv.clientHeight || 900;
      const tanH = Math.tan(this.camera.fov * Math.PI / 360);
      const k = 2 * tanH / vh;                    // world units per pixel, per unit distance
      const wp = new THREE.Vector3();
      const live = [];
      // A label inside a hidden group (hazard tracks switched off, say) is not
      // on screen, so it must neither be measured nor allowed to claim a
      // collision box — otherwise an invisible label suppresses a visible one.
      const shown = o => { for (let n = o.parent; n; n = n.parent) if (!n.visible) return false; return true; };
      for (const ch of this._adaptive) {
        if (!ch.parent || !shown(ch)) continue;     // detached or hidden — skip
        const [near, far, base = 1] = ch.userData.band;
        ch.getWorldPosition(wp);
        const d = wp.distanceTo(cp);
        // ease in past `near`, ease out toward `far`
        const a = sm(near * 0.72, near, d) * (1 - sm(far * 0.78, far, d)) * base;
        ch.material.opacity = a;
        ch.visible = a > 0.02;
        const bs = ch.userData.baseScale;
        let hPx = 0;
        if (ch.visible && bs) {
          // desired cap height on screen, in CSS pixels
          const capPx = (ch.userData.textPx || 34) * LABEL_PX;
          const totalPx = capPx / (ch.userData.capFrac || 0.7);
          // Distance used for sizing. Beyond the hold distance we deliberately
          // STOP tracking the camera: the world height freezes at its value
          // there, so from that point outward the label shrinks on screen at the
          // same 1/d rate as the terrain it labels, and can never grow to
          // dominate its own feature. Pulling back to a legibility floor is
          // preferable to letting the type outgrow the map.
          //   Past `hold` we damp how fast the sizing distance tracks the camera:
          //   ds = hold·(d/hold)^LABEL_DAMP. The exponent is the whole knob, and
          //   the tradeoff it sets is unavoidable — with px = capPx·ds/d, the
          //   pixel size falls by exactly the factor the relative size is held
          //   back by. 1 is the old law (constant px, type overruns the map: the
          //   basin names reached 89% of the map's width at full zoom-out); 0
          //   freezes world size (perfect proportion, but the names shrink away).
          //   0.55 splits it: the widest label drops from 89% to ~46% of the map
          //   while still ceding half the shrink to legibility. Smooth, with no
          //   discontinuity at the join, because ds is continuous at d = hold.
          const hold = near * LABEL_GROW;
          let ds = d <= hold ? d : hold * Math.pow(d / hold, LABEL_DAMP);
          // Legibility floor. px = capPx·ds/d, so pinning px at the floor means
          // ds = d·LABEL_FLOOR_PX/capPx — a name that has damped its way down to
          // unreadable holds there rather than dissolving.
          ds = Math.max(ds, d * (LABEL_FLOOR_PX / capPx));
          // exact world height for that pixel height at the sizing distance…
          let f = (totalPx * k * ds) / bs[1];
          // …clamped so a label can never eat the viewport up close nor vanish
          // to sub-pixel mush far out (it fades via the band anyway)
          f = Math.min(f, LABEL_MAX / bs[1]);
          f = Math.max(f, LABEL_MIN / bs[1]);
          ch.scale.set(bs[0] * f, bs[1] * f, 1);
          hPx = (bs[1] * f) / (k * d);
          // project the anchor to screen space for the collision pass
          wp.project(this.camera);
          if (wp.z < 1) {
            // A label displaced from its anchor via sprite.center does not draw
            // its ink at the anchor, so the collision box has to follow. Stacked
            // lines are excluded here and offset by the stack pass below instead:
            // their centerY is a leftover from LAST frame at this point, so
            // applying it now would double-count once the stack pass runs.
            const offY = ch.userData.stackOrder === undefined
              ? ((ch.userData.centerY ?? 0.5) - 0.5) * hPx : 0;
            live.push({
              ch, a,
              x: (wp.x * 0.5 + 0.5) * vw,
              y: (-wp.y * 0.5 + 0.5) * vh + offY,
              w: hPx * (bs[0] / bs[1]), h: hPx,
              ink: ch.userData.inkFrac || [0.94, 0.62],
              prio: ch.userData.prio || 0, d,
              stack: ch.userData.stack || null
            });
          }
        }
        const dot = ch.userData.dot;
        if (dot) { dot.material.opacity = Math.max(a, 0.15); dot.visible = a > 0.02 || d < 60; }
      }
      // ---- stacked callouts: lay the lines out from MEASURED heights --------
      // Each line has just been scaled independently (the damping and the
      // legibility floor do not preserve the ratio between a size-30 name and
      // its size-23 category line), so the leading can only be computed now,
      // from what the lines actually measure this frame. Build upward from the
      // shared anchor, giving every line its own true height plus LABEL_LEAD.
      const stacks = new Map();
      for (const L of live) {
        if (L.ch.userData.stackOrder === undefined) continue;
        if (!stacks.has(L.stack)) stacks.set(L.stack, []);
        stacks.get(L.stack).push(L);
      }
      for (const lines of stacks.values()) {
        lines.sort((p, q) => q.ch.userData.stackOrder - p.ch.userData.stackOrder);
        let cursor = 0;                                  // px above the anchor
        for (const L of lines) {
          const inkH = L.h * (L.ink ? L.ink[1] : 0.62);
          const up = cursor + inkH / 2;
          // center.y is in sprite-height units; +y moves the sprite up-screen.
          L.ch.center.y = 0.5 - up / L.h;
          L.ch.userData.centerY = L.ch.center.y;
          L.y -= up;                                     // collision box follows
          cursor += inkH + LABEL_LEAD;
        }
      }
      // Resolve overlaps: strongest claim first (priority, then proximity, then
      // opacity), and suppress anything whose box intersects an already-placed
      // one. A little vertical slack keeps stacked callout lines together.
      live.sort((p, q) => q.prio - p.prio || p.d - q.d || q.a - p.a);
      const placed = [];
      for (const L of live) {
        // The glyph box plus a little breathing room: two labels that merely
        // touch still read as a collision. The sprite canvas carries transparent
        // padding, so the box is the measured INK box, not the canvas.
        const bw = L.w * L.ink[0] + LABEL_GUTTER, bh = L.h * L.ink[1] + LABEL_GUTTER;
        const x0 = L.x - bw / 2, x1 = L.x + bw / 2;
        const y0 = L.y - bh / 2, y1 = L.y + bh / 2;
        let hit = false;
        for (const P of placed) {
          // Lines of the same callout (a storm's NAME / category / wind stack)
          // are one logical label and are MEANT to sit tight against each other,
          // so they never suppress one another.
          if (P.stack && P.stack === L.stack) continue;
          if (x0 < P.x1 && x1 > P.x0 && y0 < P.y1 && y1 > P.y0) { hit = true; break; }
        }
        if (hit) L.ch.visible = false;
        else placed.push({ x0, x1, y0, y1, stack: L.stack });
      }
    }
    this.controls.update();
  }
};
