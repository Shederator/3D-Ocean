// ============================================================================
// VARUNA — Regional context world
//
// The study domain (38–112°E, 28°S–30°N) is the science block. On its own it
// looked like a cube amputated from the planet: Africa stopped mid-continent,
// Sumatra fell off the edge. This module surrounds the block with the *rest of
// the Indian Ocean rim* — Africa, Arabia, the Himalaya, Indochina, Australia —
// rendered as a low, desaturated relief map that:
//
//   · sits slightly BELOW the domain's sea level so the block still reads as
//     the raised "specimen" on a map table
//   · is punched out under the domain (no z-fighting, no double coastline)
//   · fades to nothing with distance from the domain edge → the world dissolves
//     into the fog instead of ending at a hard rectangle
//   · shares the atmosphere's sun, so the terminator and monsoon cloud shadows
//     sweep across the whole region continuously
// ============================================================================
import * as THREE from 'three';
import { DOMAIN, toWorld } from './ocean-model.js';
import { Atmos, SOLAR_GLSL } from './atmosphere.js';

export const World = {
  meta: null, data: null, tex: null, mesh: null, mat: null,
  ringMat: null, ring: null, loaded: false,

  async load() {
    try {
      const [m, b] = await Promise.all([
        fetch('/static/data/world_meta.json'),
        fetch('/static/data/world.bin')
      ]);
      if (!m.ok || !b.ok) throw new Error('context grid unavailable');
      this.meta = await m.json();
      this.data = new Int16Array(await b.arrayBuffer());
      this.loaded = true;
    } catch (e) {
      console.warn('[world] context map disabled:', e.message);
      this.loaded = false;
    }
    return this;
  },

  elevTexture() {
    const n = this.meta.nx * this.meta.ny;
    const f = new Float32Array(n);
    for (let i = 0; i < n; i++) f[i] = this.data[i];
    const tex = new THREE.DataTexture(f, this.meta.nx, this.meta.ny, THREE.RedFormat, THREE.FloatType);
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearFilter;
    tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
    return tex;
  },

  /** Build the context relief plate. */
  build(scene, { landScale = 1.5 } = {}) {
    if (!this.loaded) return null;
    const m = this.meta;
    this.tex = this.elevTexture();

    // world-space extent of the context grid
    const [x0, z1] = toWorld(m.lon0, m.lat0);
    const [x1, z0] = toWorld(m.lon1, m.lat1);
    const wx = x1 - x0, wz = z1 - z0;
    const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;

    // resolution: enough for readable coastlines at the zoom levels where the
    // plate is actually visible, but ~4x cheaper than a naive dense grid
    const geo = new THREE.PlaneGeometry(wx, wz, 240, 156);
    geo.rotateX(-Math.PI / 2);

    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: true, side: THREE.DoubleSide,
      uniforms: Atmos.inject({
        uElev: { value: this.tex },
        uLand: { value: landScale },
        uDrop: { value: 0.55 },        // how far below domain sea level the plate sits
        uReveal: { value: 1 },
        uFogColor: { value: new THREE.Color(0x050b14) },
        uFogDensity: { value: 0.0026 },
        uGrid: { value: new THREE.Vector4(m.lon0, m.lat0, m.lon1, m.lat1) },
        uDomain: { value: new THREE.Vector4(DOMAIN.lon0, DOMAIN.lat0, DOMAIN.lon1, DOMAIN.lat1) }
      }),
      vertexShader: `
        uniform sampler2D uElev; uniform float uLand; uniform float uDrop;
        uniform vec4 uGrid; uniform vec4 uDomain;
        varying vec3 vW; varying vec2 vLL; varying float vE; varying float vFade; varying vec2 vG;
        varying float vSlope;
        void main(){
          vec2 ll = vec2(position.x + 75.0, -position.z + 1.0);
          vLL = ll;
          vec2 uv = (ll - uGrid.xy) / (uGrid.zw - uGrid.xy);
          vG = uv;
          float e = texture2D(uElev, uv).r;
          vE = e;
          // slope from neighbouring taps → relief shading without normals attr
          vec2 tx = 1.0 / vec2(textureSize(uElev, 0));
          float ex = texture2D(uElev, uv + vec2(tx.x, 0.0)).r - texture2D(uElev, uv - vec2(tx.x, 0.0)).r;
          float ez = texture2D(uElev, uv + vec2(0.0, tx.y)).r - texture2D(uElev, uv - vec2(0.0, tx.y)).r;
          vSlope = length(vec2(ex, ez)) / 900.0;
          // land is gently raised; ocean is flat at plate level
          float y = -uDrop + (e > 0.0 ? (e / 1000.0) * uLand * 0.55 : 0.0);
          vec3 p = vec3(position.x, y, position.z);
          // distance-from-domain fade (in degrees, normalised)
          vec2 d = max(max(uDomain.xy - ll, ll - uDomain.zw), vec2(0.0));
          float dd = length(d);
          vFade = 1.0 - smoothstep(2.0, 46.0, dd);
          // radial vignette toward the grid border so the plate has no visible
          // rectangular edge — the world dissolves into the fog
          vec2 q = (uv - 0.5) * 2.0;
          vFade *= 1.0 - smoothstep(0.62, 1.0, max(abs(q.x), abs(q.y)));
          vFade *= 1.0 - smoothstep(0.80, 1.18, length(q));
          vW = p;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: `
        uniform vec3 uFogColor; uniform float uFogDensity; uniform vec4 uDomain;
        uniform float uReveal;
        varying vec3 vW; varying vec2 vLL; varying float vE; varying float vFade;
        varying vec2 vG; varying float vSlope;
        ${SOLAR_GLSL}
        void main(){
          // punch a hole under the science block — it owns that footprint
          vec2 inside = step(uDomain.xy, vLL) * step(vLL, uDomain.zw);
          if (inside.x * inside.y > 0.5) discard;
          if (vG.x < 0.001 || vG.x > 0.999 || vG.y < 0.001 || vG.y > 0.999) discard;

          vec3 col;
          if (vE > 0.0) {
            // muted continental relief: sand → olive → dry → rock → snow
            vec3 c0 = vec3(0.255, 0.232, 0.176);
            vec3 c1 = vec3(0.175, 0.212, 0.140);
            vec3 c2 = vec3(0.236, 0.206, 0.144);
            vec3 c3 = vec3(0.225, 0.208, 0.196);
            vec3 c4 = vec3(0.72, 0.74, 0.78);
            col = mix(c0, c1, smoothstep(2.0, 320.0, vE));
            col = mix(col, c2, smoothstep(700.0, 1700.0, vE));
            col = mix(col, c3, smoothstep(1900.0, 3200.0, vE));
            col = mix(col, c4, smoothstep(3900.0, 5200.0, vE));
            col *= 0.86 + 0.5 * clamp(vSlope, 0.0, 0.45);      // relief pop
          } else {
            // surrounding ocean: dark, calm, with faint abyssal structure
            float d = -vE;
            vec3 o0 = vec3(0.055, 0.125, 0.180);
            vec3 o1 = vec3(0.028, 0.070, 0.122);
            vec3 o2 = vec3(0.013, 0.036, 0.072);
            col = mix(o0, o1, smoothstep(0.0, 1800.0, d));
            col = mix(col, o2, smoothstep(1800.0, 5200.0, d));
            col += vec3(0.05, 0.11, 0.14) * clamp(vSlope * 1.4, 0.0, 0.5);
          }
          // shoreline definition
          float coast = 1.0 - smoothstep(0.0, 70.0, abs(vE));
          col += vec3(0.16, 0.26, 0.28) * coast * 0.5;

          // shared sun: terminator + monsoon cloud shadows sweep the region too
          col *= solarLight(vLL, 1.0) * 0.92;

          float dist = length(vW - cameraPosition);
          float f = 1.0 - exp(-uFogDensity*uFogDensity*dist*dist);
          col = mix(col, uFogColor, clamp(f, 0.0, 1.0));

          float alpha = vFade * 0.94 * uReveal;
          if (alpha < 0.006) discard;
          gl_FragColor = vec4(col, alpha);
        }`
    });
    this.mat = mat;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(cx, 0, cz);
    mesh.renderOrder = -5;              // behind everything in the block
    this.mesh = mesh;
    scene.add(mesh);

    this.buildHalo(scene);
    this.buildLabels(scene);
    return mesh;
  },

  /** Soft luminous ring hugging the domain footprint — "you are here". */
  buildHalo(scene) {
    const pad = 9;
    const [ax, az1] = toWorld(DOMAIN.lon0 - pad, DOMAIN.lat0 - pad);
    const [bx, az0] = toWorld(DOMAIN.lon1 + pad, DOMAIN.lat1 + pad);
    const geo = new THREE.PlaneGeometry(bx - ax, az1 - az0, 1, 1);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      uniforms: {
        uDomain: { value: new THREE.Vector4(DOMAIN.lon0, DOMAIN.lat0, DOMAIN.lon1, DOMAIN.lat1) },
        uTime: { value: 0 }, uReveal: { value: 1 }
      },
      vertexShader: `
        varying vec2 vLL;
        void main(){
          vLL = vec2(position.x + 75.0, -position.z + 1.0);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        uniform vec4 uDomain; uniform float uTime; uniform float uReveal;
        varying vec2 vLL;
        void main(){
          // signed distance (deg) to the domain rectangle
          vec2 d = max(uDomain.xy - vLL, vLL - uDomain.zw);
          float outside = length(max(d, vec2(0.0)));
          float inside = min(max(d.x, d.y), 0.0);
          float sd = outside + inside;
          float glow = exp(-max(sd, 0.0) / 3.4) * step(-0.15, sd);
          float pulse = 0.80 + 0.20 * sin(uTime * 1.05);
          vec3 col = vec3(0.30, 0.72, 0.86);
          gl_FragColor = vec4(col, glow * 0.30 * pulse * uReveal);
        }`
    });
    this.ringMat = mat;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.y = -0.52;
    mesh.renderOrder = -4;
    this.ring = mesh;
    scene.add(mesh);
  },

  /** Sparse context place names, only readable when zoomed out. */
  buildLabels(scene) {
    const group = new THREE.Group();
    const names = [
      ['AFRICA', 24, -4, 72, 150, 1400],
      ['ARABIA', 45, 23, 54, 120, 1000],
      ['HIMALAYA', 84, 33.5, 50, 110, 900],
      ['SOUTHEAST ASIA', 105, 17, 50, 120, 1000],
      ['AUSTRALIA', 133, -25, 66, 150, 1400],
      ['SOUTHERN OCEAN', 82, -47, 58, 150, 1400],
      ['PACIFIC', 160, 8, 54, 150, 1400]
    ];
    for (const [name, lon, lat, size, near, far] of names) {
      const s = this.makeSprite(name, size);
      const [x, z] = toWorld(lon, lat);
      s.position.set(x, -0.2, z);
      s.userData.band = [near, far, 0.75];
      group.add(s);
    }
    this.labelGroup = group;
    group.renderOrder = -3;
    scene.add(group);
  },

  makeSprite(text, size) {
    const c = document.createElement('canvas');
    let ctx = c.getContext('2d');
    ctx.font = `700 ${size}px Inter`;
    const tracked = text.split('').join('\u2009');
    const w = Math.ceil(ctx.measureText(tracked).width) + 40, h = size + 28;
    c.width = w; c.height = h;
    ctx = c.getContext('2d');
    ctx.font = `700 ${size}px Inter`;
    ctx.fillStyle = 'rgba(120,152,184,0.62)';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(tracked, w / 2, h / 2);
    const tex = new THREE.CanvasTexture(c);
    tex.anisotropy = 4;
    const spr = new THREE.Sprite(new THREE.SpriteMaterial({
      map: tex, transparent: true, depthWrite: false, depthTest: false, opacity: 0
    }));
    spr.scale.set(w / size * 2.1, h / size * 2.1, 1);
    return spr;
  },

  setVisible(on) {
    if (this.mesh) this.mesh.visible = on;
    if (this.ring) this.ring.visible = on;
    if (this.labelGroup) this.labelGroup.visible = on;
  },

  setReveal(r) {
    if (this.mat) this.mat.uniforms.uReveal.value = r;
    if (this.ringMat) this.ringMat.uniforms.uReveal.value = r;
  },

  update(dt, elapsed, camera) {
    if (this.ringMat) this.ringMat.uniforms.uTime.value = elapsed;
    if (this.labelGroup && this.labelGroup.visible) {
      const cp = camera.position;
      for (const s of this.labelGroup.children) {
        const [near, far, base] = s.userData.band;
        const d = s.position.distanceTo(cp);
        const t0 = Math.min(1, Math.max(0, (d - near * 0.6) / (near * 0.4)));
        const t1 = 1 - Math.min(1, Math.max(0, (d - far * 0.8) / (far * 0.2)));
        const a = t0 * t0 * (3 - 2 * t0) * t1 * base;
        s.material.opacity = a;
        s.visible = a > 0.02;
      }
    }
  }
};
