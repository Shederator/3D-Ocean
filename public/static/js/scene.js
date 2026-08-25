// ============================================================================
// VARUNA — Core 3D scene: sky, real-bathymetry terrain (smoothed + analytic
// normals), diorama skirt walls, physically-inspired water, coastline,
// graticule, place labels. The visual foundation.
// ============================================================================
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { DOMAIN, toWorld } from './ocean-model.js';
import { Bathy } from './bathy.js';
import { Atmos, SOLAR_GLSL } from './atmosphere.js';
import { World } from './world.js';

export const W = DOMAIN.lon1 - DOMAIN.lon0;   // 74
export const H = DOMAIN.lat1 - DOMAIN.lat0;   // 58
const BASE_KM = 7.9;                          // diorama block bottom (km)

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

    // lights (affect standard materials — markers etc.). The directional light
    // is slaved to the solar model so instruments are lit like everything else.
    const hemi = new THREE.HemisphereLight(0x9fc4e0, 0x18283a, 0.75);
    const sun = new THREE.DirectionalLight(0xfff4e0, 1.7);
    sun.position.set(-90, 130, 60);
    const fill = new THREE.DirectionalLight(0x3070b0, 0.4);
    fill.position.set(80, 40, -90);
    this.hemiLight = hemi; this.sunLight = sun; this.fillLight = fill;
    this.scene.add(hemi, sun, fill);

    Atmos.buildSky(this.scene);
    this.skyMat = Atmos.skyMat;
    this.buildBathyTexture();
    this.buildDisplayGrid();
    this.buildTerrain();
    this.buildSkirt();
    this.buildWater();
    this.buildCoastline();
    this.buildGraticule();
    this.buildLabels();
    // regional context: the rest of the Indian Ocean rim, fading into the fog
    World.build(this.scene, { landScale: this.landScale });
    // monsoon cloud canopy above the block
    Atmos.buildClouds(this.scene, { y: 7.6, ext: 1.35 });

    addEventListener('resize', () => {
      this.camera.aspect = innerWidth / innerHeight;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(innerWidth, innerHeight);
    });
    return this;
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
      uniforms: Atmos.inject({
        uVE: { value: this.ve }, uLand: { value: this.landScale },
        uFogColor: { value: new THREE.Color(0x050b14) }, uFogDensity: { value: 0.0026 }
      }),
      vertexShader: `
        attribute float elev; attribute vec2 grad;
        uniform float uVE; uniform float uLand;
        varying float vElev; varying vec3 vWorld; varying vec3 vN; varying vec2 vLL;
        void main(){
          vElev = elev;
          vLL = vec2(position.x + 75.0, -position.z + 1.0);
          float s = elev < 0.0 ? uVE/1000.0 : uLand/1000.0;
          vec3 p = position;
          p.y = elev * s;
          vN = normalize(vec3(-grad.x*s, 1.0, -grad.y*s));
          vWorld = p;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: `
        uniform vec3 uFogColor; uniform float uFogDensity;
        varying float vElev; varying vec3 vWorld; varying vec3 vN; varying vec2 vLL;
        ${SOLAR_GLSL}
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
          vec3 uSun = normalize(uSunDir);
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
          // ---- model-time sun: day/night terminator + monsoon cloud shadows
          col *= solarLight(vLL, 1.0);
          // specular sheen on wet shelf & snow when the sun is low
          vec3 Vv = normalize(cameraPosition - vWorld);
          float spec = pow(max(dot(normalize(uSun + Vv), n), 0.0), 42.0);
          col += uSunTint * spec * 0.10 * daylight(vLL) * step(0.0, -vElev);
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
      uniforms: Atmos.inject({
        uVE: { value: this.ve }, uLand: { value: this.landScale }, uBase: { value: BASE_KM },
        uFogColor: { value: new THREE.Color(0x050b14) }, uFogDensity: { value: 0.0026 }
      }),
      vertexShader: `
        attribute float elev; attribute float elevR; attribute float t; attribute float along;
        uniform float uVE; uniform float uLand; uniform float uBase;
        varying float vDepthM; varying vec3 vWorld; varying float vAlong; varying float vTopM;
        varying vec2 vLLs;
        void main(){
          vLLs = vec2(position.x + 75.0, -position.z + 1.0);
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
        varying vec2 vLLs;
        ${SOLAR_GLSL}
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
          // the block is a physical object in the world: its walls catch the sun
          col *= mix(vec3(1.0), solarLight(vLLs, 1.0), 0.42);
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
      uniforms: Atmos.inject({
        uVE: { value: this.ve },
        uFogColor: { value: new THREE.Color(0x050b14) }, uFogDensity: { value: 0.0026 }
      }),
      vertexShader: `
        attribute float elev; attribute float elevR; attribute float t; attribute vec2 edgeN;
        uniform float uVE;
        varying float vDepthM; varying float vFloorM; varying vec3 vWorld; varying vec3 vN;
        varying vec2 vLLg;
        void main(){
          vLLg = vec2(position.x + 75.0, -position.z + 1.0);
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
        varying vec2 vLLg;
        ${SOLAR_GLSL}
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
          // luminous waterline right at the surface — tinted by the real sun
          float rim = exp(-vDepthM/60.0);
          float dayg = daylight(vLLg);
          col += mix(vec3(0.10, 0.22, 0.34), vec3(0.22, 0.52, 0.60), dayg) * rim * 0.5;
          col += uSunTint * rim * 0.22 * dayg * smoothstep(-2.0, 6.0, uSunEl);
          // sunlight penetrating the upper water column
          col += uSunTint * exp(-vDepthM/220.0) * 0.055 * dayg;
          col *= mix(0.62, 1.0, dayg);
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
      uniforms: Atmos.inject({
        uTime: { value: 0 }, uBathy: { value: this.bathyTex },
        uOpacity: { value: 0.5 }
      }),
      vertexShader: `
        uniform float uTime; uniform sampler2D uBathy;
        varying vec3 vW; varying vec3 vN; varying vec2 vUVb; varying vec2 vLLw;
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
          vLLw = ll;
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
        varying vec3 vW; varying vec3 vN; varying vec2 vUVb; varying vec2 vLLw;
        ${SOLAR_GLSL}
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
          float day = daylight(vLLw);
          float gold = goldenBand(vLLw);
          // the sky the water mirrors changes with the sun
          vec3 skyDay   = vec3(0.34, 0.58, 0.68);
          vec3 skyNight = vec3(0.055, 0.10, 0.19);
          vec3 skyGold  = vec3(0.72, 0.42, 0.28);
          vec3 sky = mix(skyNight, skyDay, day);
          sky = mix(sky, skyGold, gold * 0.6 * day);
          vec3 col = mix(base * mix(0.45, 1.0, day), sky, fres*0.9);
          // sun glint — follows the real solar azimuth, so it sweeps at dawn/dusk
          vec3 L = normalize(uSunDir);
          vec3 Hv = normalize(L + V);
          float spec = pow(max(dot(N, Hv), 0.0), 300.0);
          float broad = pow(max(dot(N, Hv), 0.0), 26.0);
          float sunUp = smoothstep(-3.0, 4.0, uSunEl) * uSolarOn + (1.0 - uSolarOn);
          col += uSunTint * (spec * 1.15 + broad * 0.16) * sunUp * mix(0.25, 1.0, day);
          // micro-sparkle glitter (sparse, subtle) — only in the sun's glitter path
          float g = hash(floor(vW.xz*14.0) + floor(uTime*3.0));
          col += vec3(0.9, 0.95, 1.0) * step(0.9975, g) * 0.22 * smoothstep(0.3, 0.7, dot(N, L)) * sunUp;
          // moonlit sheen so night water still reads as water
          col += vec3(0.16, 0.24, 0.38) * pow(max(dot(N, Hv), 0.0), 90.0) * (1.0 - day) * 0.8;
          // cloud shadows dapple the surface
          col *= mix(1.0, cloudShade(vLLw), day * 0.9);
          // narrow shore foam band only
          float foam = smoothstep(-9.0, -1.2, b);
          float fpat = 0.55 + 0.45*sin(b*0.9 + uTime*1.6 + vW.x*2.0 + vW.z*1.7);
          col += vec3(0.72, 0.84, 0.86) * foam * fpat * 0.30;
          // transparent: the model fields below must stay readable
          float alpha = uOpacity * (0.10 + 0.62*fres) + foam*0.18 + spec*0.30 + broad*0.05;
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

  makeTextSprite(text, { size = 44, color = '#9db8d4', bg = null, weight = 600, font = 'Inter' } = {}) {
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
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false });
    const spr = new THREE.Sprite(mat);
    spr.scale.set(w / size * 1.5, h / size * 1.5, 1);
    return spr;
  },

  buildLabels() {
    const group = new THREE.Group();
    // Each label carries a zoom band [near, far] in world units of
    // camera-to-label distance. It is fully visible inside the band and
    // fades out smoothly beyond it — so the screen never clutters:
    //   · far view  → only ocean basins & INDIA
    //   · mid view  → seas, islands, ridges appear; giant basin text fades
    //   · close view→ cities & local features; regional text gone
    const setBand = (s, near, far, base = 1) => { s.userData.band = [near, far, base]; };

    // graticule labels — mid band only (useless when very far or very close)
    for (let lon = 40; lon <= 110; lon += 10) {
      const s = this.makeTextSprite(`${lon}°E`, { size: 40, color: '#5a7896' });
      const [x, z] = toWorld(lon, DOMAIN.lat0 + 0.4);
      s.position.set(x, 0.6, z + 1.6);
      setBand(s, 14, 150, 0.9);
      group.add(s);
    }
    for (let lat = -20; lat <= 30; lat += 10) {
      const s = this.makeTextSprite(lat === 0 ? 'EQ' : `${Math.abs(lat)}°${lat > 0 ? 'N' : 'S'}`, { size: 40, color: '#5a7896' });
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
      const s = this.makeTextSprite(name, { size: sz, color, weight: 700 });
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
      const s = this.makeTextSprite(name, { size: 34, color: '#e8d5b0', weight: 600 });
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
    Atmos.update(dt, elapsed);
    World.update(dt, elapsed, this.camera);
    // slave the three.js lights (markers, instruments) to the solar model
    if (this.sunLight) {
      const sd = Atmos.U.uSunDir.value, tint = Atmos.U.uSunTint.value;
      const el = Atmos.U.uSunEl.value;
      const solar = Atmos.U.uSolarOn.value > 0.5;
      const day = solar ? Math.min(1, Math.max(0, (el + 6) / 14)) : 1;
      this.sunLight.position.set(sd.x * 140, sd.y * 140, sd.z * 140);
      this.sunLight.color.copy(tint);
      this.sunLight.intensity = 0.35 + 1.45 * day;
      this.hemiLight.intensity = 0.30 + 0.50 * day;
      this.fillLight.intensity = 0.22 + 0.22 * day;
    }
    // adaptive labels: each sprite has a zoom band [near, far] — fully
    // visible inside, smooth fade at both ends. Keeps the screen uncluttered
    // at every zoom level (basins from afar, cities up close).
    if (this.labelGroup && this.labelGroup.visible) {
      const cp = this.camera.position;
      const sm = (e0, e1, x) => {
        const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
        return t * t * (3 - 2 * t);
      };
      for (const ch of this.labelGroup.children) {
        if (!ch.isSprite || !ch.userData.band) continue;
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
    this.controls.update();
  }
};
