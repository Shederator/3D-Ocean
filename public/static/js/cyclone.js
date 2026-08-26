// ============================================================================
// VARUNA — 3D tropical-cyclone renderer
//
// Replaces the old flat rotating spiral sprite with an actual volumetric storm
// built the way a cyclone is actually structured, so it reads as a real system
// from any camera angle:
//
//   · outflow cirrus      — wide, faint, highest layer, slowest rotation
//   · CDO dome            — central dense overcast bulging over the core
//   · eyewall funnel      — a lathed wall that FLARES outward with height
//                           (the observed "stadium effect"), fastest rotation
//   · spiral rain bands   — several stacked band layers at different heights,
//                           scales and rates; the parallax between them is what
//                           sells the depth
//   · inflow layer        — dark, low, wide feeder bands under the shield
//   · vortex streaks      — points on differential rotation (inner air laps the
//                           outer air), the strongest realism cue in motion
//   · wind-radii rings    — RSMC-style R34/R50/R64 gale/storm/hurricane radii
//                           drawn on the sea surface with radius callouts
//
// Everything is driven by max sustained wind (kt) so a Depression looks like a
// sloppy swirl and a Super Cyclonic Storm looks like a tight, deep, clear-eyed
// monster. Geometry and textures are module-cached and shared between storms.
// ============================================================================
import * as THREE from 'three';

// ---------------------------------------------------------------------------
// Procedural cloud textures (generated once, shared by every storm)
// ---------------------------------------------------------------------------
const _tex = {};

/** value noise-ish soft blob stamp used to fake turbulent cloud texture */
function stamp(ctx, x, y, r, a, warm) {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  const c = warm ? '255,246,236' : '255,255,255';
  g.addColorStop(0, `rgba(${c},${a})`);
  g.addColorStop(0.55, `rgba(${c},${a * 0.42})`);
  g.addColorStop(1, `rgba(${c},0)`);
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, 7);
  ctx.fill();
}

/**
 * Spiral rain-band layer.
 *   arms       — number of principal bands (weak storms are messier: more arms)
 *   tight      — logarithmic-spiral tightness (intense storms wrap tighter)
 *   eye        — clear radius fraction at the centre
 *   seed       — decorrelates the stacked layers so they don't moiré
 */
function bandTexture(key, { arms, tight, eye, seed, warm = false }) {
  if (_tex[key]) return _tex[key];
  const S = 512, H = S / 2;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d');
  ctx.translate(H, H);

  // deterministic PRNG so the storm looks identical between reloads
  let s = seed * 9301 + 49297;
  const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);

  for (let arm = 0; arm < arms; arm++) {
    const phase = (arm / arms) * Math.PI * 2 + seed * 0.7;
    // walk out along a logarithmic spiral, stamping cloud puffs
    for (let t = 0; t < 3.0; t += 0.012) {
      const r = (eye + 0.06) * H * Math.exp(t * tight);
      if (r > H * 0.99) break;
      const a = phase + t * 2.5;
      const jx = (rnd() - 0.5) * H * 0.06;
      const jy = (rnd() - 0.5) * H * 0.06;
      const x = Math.cos(a) * r + jx;
      const y = Math.sin(a) * r + jy;
      const rr = H * (0.045 + 0.085 * (r / H)) * (0.7 + rnd() * 0.6);
      // bands thin out toward the periphery
      const fade = 1 - Math.pow(r / H, 1.7);
      stamp(ctx, x, y, rr, 0.30 * fade + 0.05, warm);
    }
  }
  // inner eyewall cloud ring — brightest, most compact structure
  for (let i = 0; i < 220; i++) {
    const a = rnd() * Math.PI * 2;
    const r = H * eye * (1.05 + rnd() * 0.42);
    stamp(ctx, Math.cos(a) * r, Math.sin(a) * r, H * (0.05 + rnd() * 0.05), 0.34, warm);
  }
  // punch the eye clear so the sea/colormap shows through the centre
  ctx.globalCompositeOperation = 'destination-out';
  const hole = ctx.createRadialGradient(0, 0, 0, 0, 0, H * eye * 1.02);
  hole.addColorStop(0, 'rgba(0,0,0,1)');
  hole.addColorStop(0.72, 'rgba(0,0,0,0.95)');
  hole.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = hole;
  ctx.beginPath(); ctx.arc(0, 0, H * eye * 1.02, 0, 7); ctx.fill();
  // and feather the outer rim so the layer has no hard square edge
  ctx.beginPath();
  ctx.rect(-H, -H, S, S);
  ctx.arc(0, 0, H * 0.985, 0, 7);
  ctx.fill('evenodd');
  ctx.globalCompositeOperation = 'source-over';

  const t = new THREE.CanvasTexture(c);
  t.anisotropy = 8;
  _tex[key] = t;
  return t;
}

/** vertical gradient for the eyewall funnel wall */
function wallTexture() {
  if (_tex.wall) return _tex.wall;
  const c = document.createElement('canvas');
  c.width = 8; c.height = 128;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 128, 0, 0);
  g.addColorStop(0.00, 'rgba(150,170,190,0.00)');   // sea level: fades out
  g.addColorStop(0.18, 'rgba(214,226,238,0.42)');
  g.addColorStop(0.55, 'rgba(244,248,252,0.72)');
  g.addColorStop(0.88, 'rgba(255,255,255,0.55)');
  g.addColorStop(1.00, 'rgba(255,255,255,0.00)');   // tropopause: fades out
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 8, 128);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = THREE.RepeatWrapping;
  _tex.wall = t;
  return t;
}

/**
 * Annulus (ring) glow — used for the eyewall.
 *
 * A filled radial gradient here was the bug that turned the storm into a white
 * blob: it put maximum brightness exactly where the eye must be CLEAR. A real
 * cyclone's brightest cloud is the eyewall ring, with a dark hole inside it.
 */
function ringGlowTexture() {
  if (_tex.ring) return _tex.ring;
  const S = 128, H = S / 2;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(H, H, 0, H, H, H);
  g.addColorStop(0.00, 'rgba(255,255,255,0)');     // clear eye
  g.addColorStop(0.42, 'rgba(255,255,255,0)');
  g.addColorStop(0.62, 'rgba(255,255,255,0.95)');  // eyewall ring
  g.addColorStop(0.78, 'rgba(255,255,255,0.35)');
  g.addColorStop(1.00, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);
  const t = new THREE.CanvasTexture(c);
  _tex.ring = t;
  return t;
}

/** soft radial disc used for the vortex streak points */
function dotTexture() {
  if (_tex.dot) return _tex.dot;
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(16, 16, 0, 16, 16, 16);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.4, 'rgba(255,252,246,0.55)');
  g.addColorStop(1, 'rgba(255,250,240,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 32, 32);
  const t = new THREE.CanvasTexture(c);
  _tex.dot = t;
  return t;
}

// shared unit geometry for every band layer
let _plane = null;
function planeGeo() {
  if (!_plane) {
    _plane = new THREE.PlaneGeometry(2, 2, 1, 1);
    _plane.rotateX(-Math.PI / 2);                  // lie flat on the sea
  }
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
 * @param detail  'full' for the live/forecast storm, 'compact' for historical
 *                track markers (fewer layers, no rings, no particles)
 * @param scale   overall multiplier in world units (1 unit ≈ 1° ≈ 111 km)
 */
export function makeCyclone({ windKt = 55, lat = 12, color = 0xd98a6a, detail = 'full', scale = 1 } = {}) {
  const g = new THREE.Group();
  const kt = Math.max(20, windKt || 20);
  // 0 at a depression, 1 at a super cyclonic storm
  const p = Math.min(1, Math.max(0, (kt - 25) / 115));
  // strong storms are physically SMALLER-cored but taller and better organised
  const R = (2.3 + p * 2.4) * scale;               // cloud-shield radius
  const H = R * (0.34 + p * 0.30);                 // shield depth
  const eye = 0.09 + p * 0.10;                     // clear-eye fraction
  const tight = 0.44 - p * 0.14;                   // tighter wrap when intense
  const arms = p > 0.55 ? 4 : p > 0.3 ? 5 : 6;     // weak storms look messier
  const spin = (lat >= 0 ? 1 : -1);                // CCW in the northern hemisphere
  const full = detail === 'full';

  g.userData.spin = spin;
  g.userData.layers = [];

  const addLayer = (rad, y, tex, opacity, rate, tint = 0xffffff) => {
    const m = new THREE.Mesh(planeGeo(), new THREE.MeshBasicMaterial({
      map: tex, transparent: true, opacity, depthWrite: false,
      color: tint, side: THREE.DoubleSide
    }));
    m.scale.set(rad, 1, rad);
    m.position.y = y;
    m.renderOrder = 40;
    g.add(m);
    g.userData.layers.push({ m, rate: rate * spin, y0: y });
    return m;
  };

  // 1 · low inflow / feeder bands — darker, widest, under the shield
  addLayer(R * 1.12, H * 0.10,
    bandTexture(`b0-${arms}`, { arms: arms + 1, tight: tight + 0.06, eye: eye * 1.3, seed: 3 }),
    0.34, 0.055, 0x9fb4c8);

  // 2 · mid rain-band decks — the main spiral structure
  addLayer(R * 0.94, H * 0.42,
    bandTexture(`b1-${arms}`, { arms, tight, eye, seed: 7, warm: true }), 0.58, 0.10, 0xeef4fb);
  if (full) {
    addLayer(R * 0.80, H * 0.66,
      bandTexture(`b2-${arms}`, { arms: Math.max(3, arms - 1), tight: tight - 0.03, eye: eye * 0.92, seed: 11, warm: true }),
      0.50, 0.145, 0xf6fafe);
  }

  // 3 · high outflow cirrus — widest and slowest, canopy over everything
  addLayer(R * 1.30, H * 0.98,
    bandTexture('bc', { arms: 7, tight: 0.60, eye: eye * 1.5, seed: 19 }), 0.20, 0.035, 0xdce8f6);

  // 4 · eyewall funnel — flares outward with height (stadium effect)
  {
    const prof = [];
    const N = 14;
    for (let i = 0; i <= N; i++) {
      const t = i / N;
      const rr = R * eye * (1.0 + Math.pow(t, 0.72) * 1.45);   // outward slope
      prof.push(new THREE.Vector2(rr, t * H * 1.06));
    }
    // Normal (not additive) blending: additive over the warm end of the thermal
    // ramp saturated the whole storm to a white blob. Normal blending keeps the
    // cloud reading as cloud over any colormap.
    // BackSide only: a DoubleSide lathe draws the far wall AND the near wall over
    // the eye, and two stacked translucent surfaces summed to an opaque white
    // plug. Rendering only the inside of the funnel gives the correct "looking
    // into the stadium" read and leaves the eye clear.
    const wall = new THREE.Mesh(
      new THREE.LatheGeometry(prof, 48),
      new THREE.MeshBasicMaterial({
        map: wallTexture(), transparent: true, opacity: full ? 0.55 : 0.38,
        depthWrite: false, side: THREE.BackSide
      })
    );
    wall.renderOrder = 41;
    g.add(wall);
    g.userData.layers.push({ m: wall, rate: 0.30 * spin, y0: 0 });
    g.userData.wall = wall;
  }

  // 5 · CDO dome — the overshooting cold cloud top above the core
  if (full) {
    const dome = new THREE.Mesh(
      new THREE.SphereGeometry(R * 0.52, 32, 16, 0, Math.PI * 2, 0, Math.PI * 0.46),
      new THREE.MeshBasicMaterial({
        color: 0xeaf2fc, transparent: true, opacity: 0.20,
        depthWrite: false, side: THREE.DoubleSide
      })
    );
    dome.scale.y = (H * 1.12) / (R * 0.52);
    dome.position.y = H * 0.30;
    dome.renderOrder = 42;
    g.add(dome);
    g.userData.dome = dome;
    g.userData.layers.push({ m: dome, rate: 0.07 * spin, y0: H * 0.30 });
  }

  // 6 · vortex streaks on differential rotation (inner air laps the outer air)
  if (full) {
    const N = 420;
    const pos = new Float32Array(N * 3);
    const st = new Float32Array(N * 3);            // r, a0, omega
    // Streaks start OUTSIDE the eyewall (1.6·eye), never inside it: seeding them
    // from the centre outward packed hundreds of sprites into the eye and filled
    // in the one part of the storm that has to stay clear.
    const r0 = eye * 1.6;
    for (let i = 0; i < N; i++) {
      const rr = R * (r0 + Math.pow(Math.random(), 0.5) * (1 - r0));
      const a0 = Math.random() * Math.PI * 2;
      const om = spin * (0.95 / Math.pow(rr / (R * 0.28), 0.85));   // ~v/r shear
      st[i * 3] = rr; st[i * 3 + 1] = a0; st[i * 3 + 2] = om;
      pos[i * 3] = Math.cos(a0) * rr;
      pos[i * 3 + 1] = H * (0.14 + Math.random() * 0.62);
      pos[i * 3 + 2] = Math.sin(a0) * rr;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const pts = new THREE.Points(geo, new THREE.PointsMaterial({
      map: dotTexture(), size: 0.22 * scale, transparent: true, opacity: 0.34,
      depthWrite: false, sizeAttenuation: true
    }));
    pts.renderOrder = 43;
    g.add(pts);
    g.userData.streaks = { pts, st, n: N };
  }

  // 7 · sea-surface wind-radii rings + a core glow marking the eye
  if (full) {
    const rings = new THREE.Group();
    const R34 = R * 0.92, R50 = R * 0.60, R64 = R * 0.38;
    rings.add(ringLine(R34, color, 0.55, true));
    if (kt >= 50) rings.add(ringLine(R50, color, 0.42, false));
    if (kt >= 64) rings.add(ringLine(R64, 0xffd9c0, 0.5, false));
    rings.position.y = 0.06;
    g.add(rings);
    g.userData.rings = { g: rings, R34, R50, R64 };

    // Eyewall glow is an ANNULUS, not a disc — the eye itself stays clear so the
    // sea and its colormap read straight through the centre of the storm, which
    // is both what a satellite image looks like and what keeps the marker from
    // becoming an opaque white dot.
    const glow = new THREE.Mesh(planeGeo(), new THREE.MeshBasicMaterial({
      map: ringGlowTexture(), color, transparent: true, opacity: 0.5,
      depthWrite: false
    }));
    glow.scale.set(R * eye * 2.6, 1, R * eye * 2.6);
    glow.position.y = 0.09;
    g.add(glow);
    g.userData.glow = glow;
  }

  g.userData.metrics = { R, H, eye, p, kt, R34: R * 0.92, R50: R * 0.60, R64: R * 0.38 };

  /** advance the storm — called every frame from Hazard.update(elapsed) */
  g.userData.tick = (elapsed) => {
    for (const l of g.userData.layers) l.m.rotation.y = elapsed * l.rate;
    const s = g.userData.streaks;
    if (s) {
      const a = s.pts.geometry.attributes.position;
      for (let i = 0; i < s.n; i++) {
        const rr = s.st[i * 3], ang = s.st[i * 3 + 1] + elapsed * s.st[i * 3 + 2];
        a.array[i * 3] = Math.cos(ang) * rr;
        a.array[i * 3 + 2] = Math.sin(ang) * rr;
      }
      a.needsUpdate = true;
    }
    // gentle convective breathing so the storm never looks frozen
    const b = 1 + Math.sin(elapsed * 0.55) * 0.022;
    if (g.userData.wall) g.userData.wall.scale.set(b, 1 + Math.sin(elapsed * 0.4) * 0.03, b);
    if (g.userData.dome) g.userData.dome.scale.set(b, g.userData.dome.scale.y, b);
    if (g.userData.glow) g.userData.glow.material.opacity = 0.42 + Math.sin(elapsed * 1.6) * 0.13;
  };

  return g;
}
