// ============================================================================
// VARUNA — 3D tropical-cyclone renderer  (GPU procedural storm)
//
// Full rewrite: the old storm was a stack of translucent sprite planes whose
// canvas textures moiréd against each other and read as a flat smudge from
// most angles. This version renders the storm the way a satellite loop looks:
//
//   · ONE domed polar mesh whose fragment shader computes the whole cloud
//     field procedurally — FBM cloud texture sheared into logarithmic spiral
//     rain bands by DIFFERENTIAL rotation (inner air laps outer air, the
//     defining motion cue of a real cyclone), a clear eye, a bright eyewall
//     ring, and sun-shaded cloud tops (screen-space gradient lighting).
//   · The dome geometry itself dips into the eye (stadium effect) and bulges
//     over the CDO, so the silhouette is right from any camera angle.
//   · A high thin cirrus canopy (same shader, different uniforms) rotates
//     slower above the shield — the parallax between the two sells depth.
//   · A soft sea-surface shadow grounds the storm over any colormap.
//   · RSMC wind-radii rings (R34/R50/R64) + pulsing eyewall glow annulus.
//
// Intensity (max sustained wind, kt) drives everything: a Depression is a
// loose ragged swirl with no eye; a Super Cyclonic Storm is a tight, deep,
// clear-eyed buzzsaw. Geometry and textures are cached & shared.
//
// Public API is unchanged:  makeCyclone({windKt, lat, color, detail, scale})
//   → THREE.Group with userData.{metrics, tick(elapsed)}.
// ============================================================================
import * as THREE from 'three';

// ---------------------------------------------------------------------------
// Shared geometry — unit polar disc (uv.x = radius 0..1, uv.y = angle 0..1),
// displaced vertically in the vertex shader. One geometry serves every storm.
// ---------------------------------------------------------------------------
let _geo = null;
function stormGeo() {
  if (_geo) return _geo;
  const RINGS = 48, SEC = 108;
  const pos = [], uv = [], idx = [];
  for (let j = 0; j <= RINGS; j++) {
    // denser rings near the core where the eyewall needs resolution
    const r = Math.pow(j / RINGS, 1.35);
    for (let i = 0; i <= SEC; i++) {
      const a = (i / SEC) * Math.PI * 2;
      pos.push(Math.cos(a) * r, 0, Math.sin(a) * r);
      uv.push(r, i / SEC);
    }
  }
  const W = SEC + 1;
  for (let j = 0; j < RINGS; j++) for (let i = 0; i < SEC; i++) {
    const a = j * W + i, b = a + 1, c = a + W, d = c + 1;
    idx.push(a, c, b, b, c, d);
  }
  _geo = new THREE.BufferGeometry();
  _geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  _geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  _geo.setIndex(idx);
  return _geo;
}

// ---------------------------------------------------------------------------
// Storm shader — all cloud structure is procedural; no textures.
// ---------------------------------------------------------------------------
const VERT = /* glsl */`
  uniform float uEye;     // clear-eye radius (fraction of shield radius)
  uniform float uH;       // shield depth in world units (mesh is scaled R,1,R)
  uniform float uFlat;    // 1 = flat canopy layer (no dome relief)
  varying vec2 vUv;
  varying float vH;
  void main() {
    vUv = uv;
    float r = uv.x;
    // dome profile: dips into the eye, peaks just outside the eyewall,
    // relaxes toward the rim — the "stadium" silhouette
    float wall   = smoothstep(uEye * 0.45, uEye * 1.7, r);
    float shield = 1.0 - 0.62 * pow(r, 1.5);
    float dome   = 0.22 * exp(-pow((r - uEye * 2.2) / 0.42, 2.0));
    float h = uH * (0.10 + 0.90 * wall) * shield + uH * dome;
    h = mix(h, uH, uFlat);
    vH = h;
    vec3 p = position;
    p.y = h;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }
`;

const FRAG = /* glsl */`
  precision highp float;
  uniform float uTime;
  uniform float uEye;      // eye radius fraction
  uniform float uTight;    // log-spiral tightness (smaller = tighter wrap)
  uniform float uArms;     // number of principal rain bands
  uniform float uSpin;     // +1 NH (CCW from above), -1 SH
  uniform float uDens;     // overall cloud density  (organisation)
  uniform float uOpac;     // layer opacity
  uniform float uRagged;   // 1 = weak disorganised storm, 0 = tight monster
  uniform vec3  uTint;     // category colour, tints the core
  varying vec2 vUv;
  varying float vH;

  #define TAU 6.28318530718

  // -- value noise + fbm ----------------------------------------------------
  float hash(vec2 p) {
    p = fract(p * vec2(234.34, 435.345));
    p += dot(p, p + 34.23);
    return fract(p.x * p.y);
  }
  float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x),
               mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
  }
  float fbm(vec2 p) {
    float v = 0.0, a = 0.55;
    mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
    for (int i = 0; i < 5; i++) { v += a * noise(p); p = m * p; a *= 0.5; }
    return v;
  }

  // cloud density at polar point (r, ang) — shared by colour + lighting taps
  float cloud(float r, float sa, vec2 jitter) {
    vec2 q = vec2(cos(sa), sin(sa)) * (r * 3.1) + jitter;
    float n  = fbm(q + vec2(7.31, 2.17));
    float n2 = fbm(q * 2.6 - vec2(3.7, 9.2) + uTime * 0.015);
    float band = 0.5 + 0.5 * sin(sa * uArms - r * 4.0);
    band = pow(band, mix(2.4, 1.1, uRagged));            // crisp bands when organised
    float d = n * 0.85 + n2 * 0.38 + band * mix(0.62, 0.30, uRagged) - 0.50;
    return d;
  }

  void main() {
    float r = vUv.x;
    float ang = vUv.y * TAU;

    // Differential rotation (inner air laps outer air) with BOUNDED winding:
    // two staggered phase samples cross-faded (flow-map trick), so the cloud
    // texture rotates forever without ever shearing itself into mush.
    float omega = 0.55 / (0.18 + r);            // rad/s, faster toward the core
    float base  = ang + log(max(r, 0.02)) / uTight;   // static log-spiral shear
    float P = 9.0;                               // seconds per crossfade cycle
    float f0 = fract(uTime / P), f1 = fract(uTime / P + 0.5);
    float w  = abs(f0 * 2.0 - 1.0);              // 0 → sample A crisp, 1 → sample B crisp
    float saA = base - uSpin * omega * (f0 - 0.5) * P;
    float saB = base - uSpin * omega * (f1 - 0.5) * P;
    float d  = mix(cloud(r, saA, vec2(0.0)), cloud(r, saB, vec2(0.0)), w);
    float sa = mix(saA, saB, w);                 // for the lighting tap

    // eye + eyewall
    float eyeMask  = smoothstep(uEye * 0.40, uEye * 1.08, r);
    float wallGlow = exp(-pow((r - uEye * 1.28) / (uEye * 0.52 + 0.015), 2.0));
    wallGlow *= (1.0 - uRagged * 0.85);                  // weak storms: no eyewall

    float dens = (d * uDens + 0.30) * eyeMask + wallGlow * 1.2;

    // outer rim: ragged noisy edge, not a hard circle
    float rimNoise = fbm(vec2(cos(ang), sin(ang)) * 2.8 + 11.0) * 0.22;
    float rim = smoothstep(1.0, 0.60 + rimNoise, r);
    float alpha = clamp(dens * 1.35, 0.0, 1.0) * rim * uOpac;
    if (alpha < 0.012) discard;

    // sun-shaded cloud tops: finite-difference of the cloud field ≈ normal
    float dL = mix(cloud(r, saA, vec2(0.09, 0.05)), cloud(r, saB, vec2(0.09, 0.05)), w);
    float lit = clamp(0.62 + (d - dL) * 7.0, 0.22, 1.35);
    // height cue: high CDO tops brighter, low feeder bands darker
    lit *= 0.80 + 0.42 * clamp(vH * 2.2, 0.0, 1.0);

    vec3 shadowCol = vec3(0.30, 0.37, 0.50);
    vec3 litCol    = vec3(1.00, 0.99, 0.965);
    vec3 col = mix(shadowCol, litCol, clamp(lit, 0.0, 1.0));
    col = mix(col, vec3(1.0), wallGlow * 0.7);           // blazing eyewall ring
    col = mix(col, uTint, wallGlow * 0.20 + (1.0 - eyeMask) * 0.10);

    gl_FragColor = vec4(col, alpha);
  }
`;

function stormMaterial(u) {
  return new THREE.ShaderMaterial({
    vertexShader: VERT, fragmentShader: FRAG,
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
    uniforms: {
      uTime:   { value: 0 },
      uEye:    { value: u.eye },
      uH:      { value: u.H },
      uFlat:   { value: u.flat || 0 },
      uTight:  { value: u.tight },
      uArms:   { value: u.arms },
      uSpin:   { value: u.spin },
      uDens:   { value: u.dens },
      uOpac:   { value: u.opac },
      uRagged: { value: u.ragged },
      uTint:   { value: new THREE.Color(u.tint) }
    }
  });
}

// ---------------------------------------------------------------------------
// Cached helper textures (shadow disc, eyewall glow annulus)
// ---------------------------------------------------------------------------
const _tex = {};
function radialTex(key, stops) {
  if (_tex[key]) return _tex[key];
  const S = 128, c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  for (const [o, col] of stops) g.addColorStop(o, col);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);
  const t = new THREE.CanvasTexture(c);
  _tex[key] = t;
  return t;
}
const shadowTex = () => radialTex('shadow', [
  [0, 'rgba(4,10,18,0.85)'], [0.55, 'rgba(4,10,18,0.55)'], [1, 'rgba(4,10,18,0)']
]);
const ringGlowTex = () => radialTex('ring', [
  [0, 'rgba(255,255,255,0)'], [0.42, 'rgba(255,255,255,0)'],
  [0.62, 'rgba(255,255,255,0.95)'], [0.78, 'rgba(255,255,255,0.35)'], [1, 'rgba(255,255,255,0)']
]);

let _plane = null;
function planeGeo() {
  if (!_plane) { _plane = new THREE.PlaneGeometry(2, 2, 1, 1); _plane.rotateX(-Math.PI / 2); }
  return _plane;
}

// ---------------------------------------------------------------------------
// Wind-radii rings — RSMC/JTWC convention: R34 gale, R50 storm, R64 hurricane
// ---------------------------------------------------------------------------
function ringLine(radius, color, opacity, dashed) {
  const pts = [];
  const N = 128;
  for (let i = 0; i <= N; i++) {
    const a = (i / N) * Math.PI * 2;
    pts.push(new THREE.Vector3(Math.cos(a) * radius, 0, Math.sin(a) * radius));
  }
  const geo = new THREE.BufferGeometry().setFromPoints(pts);
  const mat = dashed
    ? new THREE.LineDashedMaterial({ color, transparent: true, opacity, dashSize: 0.35, gapSize: 0.28 })
    : new THREE.LineBasicMaterial({ color, transparent: true, opacity });
  const l = new THREE.Line(geo, mat);
  if (dashed) l.computeLineDistances();
  return l;
}

/**
 * Build a 3D cyclone.
 *
 * @param windKt  max sustained wind — drives size, tightness, eye clarity
 * @param lat     latitude: sets rotation sense (CCW north of the equator)
 * @param color   IMD category colour (hex int) used for rings & core tint
 * @param detail  'full' for the live/forecast storm, 'compact' for track minis
 * @param scale   overall multiplier in world units (1 unit ≈ 1° ≈ 111 km)
 */
export function makeCyclone({ windKt = 55, lat = 12, color = 0xd98a6a, detail = 'full', scale = 1 } = {}) {
  const g = new THREE.Group();
  const kt = Math.max(20, windKt || 20);
  // 0 at a depression, 1 at a super cyclonic storm
  const p = Math.min(1, Math.max(0, (kt - 25) / 115));
  const R = (2.3 + p * 2.4) * scale;               // cloud-shield radius
  const H = R * (0.36 + p * 0.30);                 // shield depth
  const eye = 0.05 + p * 0.13;                     // clear-eye fraction
  const tight = 3.2 - p * 1.4;                     // spiral wrap (smaller = tighter)
  const arms = p > 0.55 ? 3 : p > 0.3 ? 4 : 5;     // weak storms look messier
  const spin = (lat >= 0 ? 1 : -1);
  const ragged = 1 - Math.min(1, p * 1.9);         // depressions are disorganised
  const full = detail === 'full';

  g.userData.spin = spin;
  const shaderMats = [];

  // 0 · sea-surface shadow — grounds the storm over any bright colormap
  {
    const sh = new THREE.Mesh(planeGeo(), new THREE.MeshBasicMaterial({
      map: shadowTex(), transparent: true, opacity: full ? 0.62 : 0.48, depthWrite: false
    }));
    sh.scale.set(R * 1.05, 1, R * 1.05);
    sh.position.y = 0.04;
    sh.renderOrder = 38;
    g.add(sh);
  }

  // 1 · main storm dome — the procedural shader does all the work
  {
    const mat = stormMaterial({
      eye, H, tight, arms, spin,
      dens: 1.25 + p * 0.3,
      opac: full ? 1.0 : 0.94,
      ragged, tint: color
    });
    const dome = new THREE.Mesh(stormGeo(), mat);
    dome.scale.set(R, 1, R);
    dome.position.y = 0.10;
    dome.renderOrder = 41;
    g.add(dome);
    shaderMats.push(mat);
  }

  // 2 · high cirrus canopy — wider, thinner, slower (parallax = depth)
  if (full) {
    const mat = stormMaterial({
      eye: eye * 1.6, H: H * 1.04, flat: 1, tight: tight * 1.7, arms: Math.max(2, arms - 2),
      spin: spin * 0.45, dens: 0.55, opac: 0.34, ragged: Math.min(1, ragged + 0.25), tint: 0xdce8f6
    });
    const canopy = new THREE.Mesh(stormGeo(), mat);
    canopy.scale.set(R * 1.32, 1, R * 1.32);
    canopy.position.y = 0.12;
    canopy.renderOrder = 42;
    g.add(canopy);
    shaderMats.push(mat);
  }

  // 3 · sea-surface wind-radii rings + pulsing eyewall glow
  let glow = null;
  if (full) {
    const rings = new THREE.Group();
    const R34 = R * 0.92, R50 = R * 0.60, R64 = R * 0.38;
    rings.add(ringLine(R34, color, 0.55, true));
    if (kt >= 50) rings.add(ringLine(R50, color, 0.42, false));
    if (kt >= 64) rings.add(ringLine(R64, 0xffd9c0, 0.5, false));
    rings.position.y = 0.06;
    g.add(rings);
    g.userData.rings = { g: rings, R34, R50, R64 };

    glow = new THREE.Mesh(planeGeo(), new THREE.MeshBasicMaterial({
      map: ringGlowTex(), color, transparent: true, opacity: 0.5, depthWrite: false
    }));
    glow.scale.set(R * Math.max(eye, 0.07) * 2.8, 1, R * Math.max(eye, 0.07) * 2.8);
    glow.position.y = 0.09;
    glow.renderOrder = 43;
    g.add(glow);
    g.userData.glow = glow;
  }

  g.userData.metrics = { R, H, eye, p, kt, R34: R * 0.92, R50: R * 0.60, R64: R * 0.38 };

  /** advance the storm — called every frame from Hazard.update(elapsed) */
  g.userData.tick = (elapsed) => {
    for (const m of shaderMats) m.uniforms.uTime.value = elapsed;
    if (glow) glow.material.opacity = 0.42 + Math.sin(elapsed * 1.6) * 0.13;
  };

  return g;
}
