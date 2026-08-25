// ============================================================================
// VARUNA — Atmosphere & solar environment
//
// The diorama used to float in a static void lit by one fixed lamp. This module
// gives it a *sky and a sun that obey the model clock*:
//
//   · NOAA solar-position algorithm → subsolar point for every model timestep
//   · procedural sky: day gradient → twilight → night starfield, sun disk,
//     Mie/Rayleigh-ish horizon glow, all driven by true solar elevation
//   · a real day/night terminator sweeping the domain as the timeline plays
//     (per-fragment solar zenith from lon/lat — physically correct, ~10 ops)
//   · August SW-monsoon cloud canopy (ITCZ band, Western-Ghats & Bay-of-Bengal
//     convection) drifting on the monsoon jet, casting soft shadows on the
//     ocean and terrain
//
// Everything is exposed as *shared uniform objects* so terrain / water / walls /
// context map all read the same sun without per-frame bookkeeping.
// ============================================================================
import * as THREE from 'three';
import { TIME, timeOfStep } from './ocean-model.js';

const DEG = Math.PI / 180;

// ---------------------------------------------------------------------------
// Solar position (NOAA / Spencer approximation, accurate to ~0.1° — far beyond
// what the visuals need, and it makes the terminator trustworthy).
// ---------------------------------------------------------------------------
export function solarPosition(date) {
  const start = Date.UTC(date.getUTCFullYear(), 0, 1);
  const doy = Math.floor((date.getTime() - start) / 86400000) + 1;
  const hours = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  const g = 2 * Math.PI / 365 * (doy - 1 + (hours - 12) / 24);

  const eqTime = 229.18 * (0.000075
    + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g)
    - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));   // minutes

  const decl = 0.006918
    - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g)
    - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g)
    - 0.002697 * Math.cos(3 * g) + 0.001480 * Math.sin(3 * g);    // radians

  // longitude where the sun is overhead
  let subLon = -15 * (hours + eqTime / 60 - 12);
  while (subLon > 180) subLon -= 360;
  while (subLon < -180) subLon += 360;
  return { subLon, subLat: decl / DEG, decl, eqTime };
}

/** Solar elevation & azimuth (deg) for an observer at lon/lat. */
export function solarAngles(lon, lat, subLon, subLat) {
  const la = lat * DEG, d = subLat * DEG;
  const HH = (lon - subLon) * DEG;                       // hour angle (east +)
  const cosZ = Math.sin(la) * Math.sin(d) + Math.cos(la) * Math.cos(d) * Math.cos(HH);
  const el = Math.asin(Math.max(-1, Math.min(1, cosZ))) / DEG;
  // azimuth from north, clockwise
  const y = -Math.cos(d) * Math.sin(HH);
  const x = Math.sin(d) * Math.cos(la) - Math.cos(d) * Math.sin(la) * Math.cos(HH);
  let az = Math.atan2(y, x) / DEG;
  if (az < 0) az += 360;
  return { el, az, cosZ };
}

// ---------------------------------------------------------------------------
// Shared GLSL — solar terminator + monsoon clouds.
// Any material that knows its own lon/lat can drop this in and get correct
// daylight, sunrise/sunset warmth, night moonlight and cloud shade.
// ---------------------------------------------------------------------------
export const SOLAR_GLSL = /* glsl */`
uniform vec2  uSubSolar;    // lon, lat (deg) of the subsolar point
uniform vec3  uSunDir;      // world-space sun direction (unit)
uniform vec3  uSunTint;     // sun colour at current elevation
uniform float uSunEl;       // solar elevation at domain centre (deg)
uniform float uCloudTime;   // animated cloud drift
uniform float uCloudAmt;    // 0..1 cloud coverage master
uniform float uSolarOn;     // 1 = model-time sun, 0 = studio lamp

const float RAD = 0.017453292;

/** cos(solar zenith) at a geographic point — the terminator, for free. */
float solarCosZ(vec2 ll) {
  float la = ll.y * RAD, d = uSubSolar.y * RAD, H = (ll.x - uSubSolar.x) * RAD;
  return sin(la) * sin(d) + cos(la) * cos(d) * cos(H);
}
/** 0 = night, 1 = full day, with a soft civil-twilight ramp. */
float daylight(vec2 ll) {
  float c = solarCosZ(ll);
  return smoothstep(-0.105, 0.115, c) * uSolarOn + (1.0 - uSolarOn);
}
/** 1 exactly on the terminator — used for golden-hour warmth. */
float goldenBand(vec2 ll) {
  float c = solarCosZ(ll);
  return exp(-pow(c / 0.13, 2.0)) * uSolarOn;
}

float ahash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float anoise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(ahash(i), ahash(i + vec2(1.0, 0.0)), f.x),
             mix(ahash(i + vec2(0.0, 1.0)), ahash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float afbm(vec2 p){
  // 3 octaves is the sweet spot: cloudField is evaluated by the terrain, water
  // and context-map shaders for every fragment, so each octave is expensive.
  float v = anoise(p) * 0.5;
  v += anoise(p * 2.03) * 0.30;
  v += anoise(p * 4.11) * 0.20;
  return v;
}

/** August SW-monsoon climatological cloudiness at lon/lat (0..1). */
float monsoonCover(vec2 ll) {
  float itcz = exp(-pow((ll.y - 11.0) / 11.0, 2.0));                 // ITCZ band
  float ghats = exp(-pow((ll.x - 73.0) / 9.0, 2.0) - pow((ll.y - 14.0) / 7.5, 2.0));
  float bob   = exp(-pow((ll.x - 89.0) / 11.0, 2.0) - pow((ll.y - 17.0) / 8.0, 2.0));
  float mari  = exp(-pow((ll.x - 100.0) / 12.0, 2.0) - pow((ll.y - 2.0) / 10.0, 2.0));
  float dry   = exp(-pow((ll.y + 22.0) / 13.0, 2.0));                // subtropical high
  return clamp(0.30 * itcz + 0.55 * ghats + 0.50 * bob + 0.40 * mari - 0.28 * dry, 0.0, 1.0);
}

/** Cloud optical density at lon/lat — shared by canopy and shadows. */
float cloudField(vec2 ll) {
  vec2 drift = vec2(uCloudTime * 0.85, uCloudTime * 0.22);           // monsoon jet, WSW→ENE
  float base = afbm(ll * 0.20 + drift * 0.11);
  float detail = afbm(ll * 0.62 - drift * 0.19);
  float cover = monsoonCover(ll) * uCloudAmt;
  float d = base * 0.68 + detail * 0.32;
  return clamp(smoothstep(0.60 - 0.42 * cover, 0.86 - 0.30 * cover, d), 0.0, 1.0);
}

/** Soft shadow factor (1 = full sun) at a surface point, offset toward the sun.
 *  Deliberately cheaper than cloudField: shadows are low-frequency, so one
 *  noise band is indistinguishable from three at a fraction of the cost. */
float cloudShade(vec2 ll) {
  if (uCloudAmt < 0.01) return 1.0;
  vec2 off = -uSunDir.xz * 2.6 / max(0.30, abs(uSunDir.y));
  vec2 q = ll + vec2(off.x, -off.y);
  vec2 drift = vec2(uCloudTime * 0.85, uCloudTime * 0.22);
  float base = anoise(q * 0.20 + drift * 0.11) * 0.62
             + anoise(q * 0.41 + drift * 0.11) * 0.38;
  float cover = monsoonCover(q) * uCloudAmt;
  float c = smoothstep(0.58 - 0.40 * cover, 0.84 - 0.28 * cover, base);
  return 1.0 - c * 0.42;
}

/** Combined lighting multiplier + tint for any diorama surface. */
vec3 solarLight(vec2 ll, float shadeMul) {
  float day = daylight(ll);
  float gold = goldenBand(ll);
  float shade = cloudShade(ll);
  // night is moonlit, never black — the data must stay readable
  vec3 nightC = vec3(0.30, 0.42, 0.66);
  vec3 dayC   = vec3(1.06, 1.02, 0.94);
  vec3 goldC  = vec3(1.30, 0.82, 0.52);
  vec3 c = mix(nightC, dayC, day);
  c = mix(c, goldC, gold * 0.55 * day);
  return c * mix(0.52, 1.0, day) * mix(1.0, shade, day) * shadeMul;
}
`;

// ---------------------------------------------------------------------------
export const Atmos = {
  // shared uniforms — handed by reference to every material that wants sun
  U: {
    uSubSolar: { value: new THREE.Vector2(90, 12) },
    uSunDir: { value: new THREE.Vector3(-0.55, 0.72, 0.42).normalize() },
    uSunTint: { value: new THREE.Color(1, 0.97, 0.9) },
    uSunEl: { value: 45 },
    uCloudTime: { value: 0 },
    uCloudAmt: { value: 0.85 },
    uSolarOn: { value: 1 }
  },
  mode: 'solar',            // 'solar' | 'studio'
  clouds: null, sky: null, skyMat: null, cloudMat: null,
  _target: { subLon: 90, subLat: 12 },
  _cur: { subLon: 90, subLat: 12 },
  _lastDate: null,

  /** Attach the shared solar uniforms onto a material's uniform block. */
  inject(uniforms) {
    for (const k in this.U) uniforms[k] = this.U[k];
    return uniforms;
  },

  // ----------------------------------------------------------------- sky
  buildSky(scene) {
    const geo = new THREE.SphereGeometry(1600, 48, 32);
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, fog: false,
      uniforms: this.inject({ uTime: { value: 0 } }),
      vertexShader: `varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
      fragmentShader: `
        varying vec3 vP; uniform float uTime;
        ${SOLAR_GLSL}
        float shash(vec3 p){ return fract(sin(dot(p, vec3(12.9898,78.233,45.164)))*43758.5453); }
        void main(){
          vec3 d = normalize(vP);
          float h = d.y;
          float sunEl = uSunEl;
          // ---- three sky states blended by true solar elevation -----------
          float dayF   = smoothstep(-2.0, 8.0, sunEl);
          float twiF   = exp(-pow((sunEl - 0.5)/7.5, 2.0));
          // night
          vec3 nZen = vec3(0.006, 0.013, 0.032);
          vec3 nHor = vec3(0.030, 0.062, 0.105);
          vec3 night = mix(nHor, nZen, smoothstep(-0.02, 0.55, h));
          // day
          vec3 dZen = vec3(0.055, 0.150, 0.330);
          vec3 dHor = vec3(0.400, 0.560, 0.680);
          vec3 day = mix(dHor, dZen, pow(smoothstep(-0.05, 0.85, h), 0.72));
          // twilight
          vec3 tZen = vec3(0.045, 0.075, 0.185);
          vec3 tHor = vec3(0.520, 0.245, 0.150);
          vec3 twi = mix(tHor, tZen, pow(smoothstep(-0.06, 0.60, h), 0.55));

          vec3 col = mix(night, day, dayF);
          col = mix(col, twi, twiF * 0.85);

          // ---- sun disk + forward glow ------------------------------------
          float sd = max(dot(d, normalize(uSunDir)), 0.0);
          float disk = smoothstep(0.99955, 0.99985, sd);
          float glow = pow(sd, 220.0) * 0.55 + pow(sd, 12.0) * 0.16 + pow(sd, 3.0) * 0.05;
          vec3 sunCol = mix(vec3(1.0, 0.52, 0.26), vec3(1.0, 0.96, 0.88), smoothstep(-1.0, 12.0, sunEl));
          col += sunCol * (disk * 14.0 + glow) * smoothstep(-6.0, 1.0, sunEl) * uSolarOn;
          // studio mode keeps a tasteful key-light bloom
          col += vec3(0.35,0.40,0.46) * glow * 0.5 * (1.0 - uSolarOn);

          // ---- stars: fade with daylight ----------------------------------
          float starV = (1.0 - dayF) * smoothstep(0.02, 0.22, h);
          if (starV > 0.01) {
            vec3 sp = floor(d * 300.0);
            float s = shash(sp);
            if (s > 0.9970) {
              float tw = 0.55 + 0.45*sin(uTime*1.5 + s*90.0);
              col += vec3(0.62, 0.72, 0.86) * (s - 0.9970) * 300.0 * tw * starV;
            }
          }
          // ---- horizon haze band -----------------------------------------
          col += mix(vec3(0.03,0.09,0.12), vec3(0.16,0.19,0.22), dayF) * exp(-abs(h+0.02)*13.0);
          gl_FragColor = vec4(col, 1.0);
        }`
    });
    this.skyMat = mat;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = -1000;
    this.sky = mesh;
    scene.add(mesh);
    return mesh;
  },

  // -------------------------------------------------------------- clouds
  // A single lit canopy plane high above the block. Cheap (one draw call, no
  // volumetrics) but reads as real weather because coverage follows the August
  // monsoon climatology and it drifts on the monsoon jet.
  buildClouds(scene, { y = 7.4, ext = 1.9 } = {}) {
    const geo = new THREE.PlaneGeometry(74 * ext, 58 * ext, 1, 1);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      uniforms: this.inject({ uTime: { value: 0 }, uReveal: { value: 1 } }),
      vertexShader: `
        varying vec3 vW; varying vec2 vLL; varying vec2 vUVc;
        void main(){
          vW = position;
          vLL = vec2(position.x + 75.0, -position.z + 1.0);
          vUVc = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        varying vec3 vW; varying vec2 vLL; varying vec2 vUVc;
        uniform float uTime; uniform float uReveal;
        ${SOLAR_GLSL}
        void main(){
          float c = cloudField(vLL);
          if (c < 0.004) discard;
          // fake self-shadowing: density gradient toward the sun
          vec2 sd = -uSunDir.xz * 1.7;
          float cs = cloudField(vLL + vec2(sd.x, -sd.y));
          float lit = clamp(1.0 - (cs - c) * 1.8, 0.35, 1.0);
          float day = daylight(vLL);
          float gold = goldenBand(vLL);
          vec3 top  = vec3(1.00, 0.99, 0.97);
          vec3 base = vec3(0.42, 0.50, 0.62);
          vec3 col = mix(base, top, lit);
          col = mix(col * vec3(0.30, 0.38, 0.58), col, day);          // night clouds
          col = mix(col, vec3(1.26, 0.74, 0.48), gold * 0.55 * lit);  // sunset rim
          // thin at the edges, denser in the core
          float alpha = smoothstep(0.0, 0.55, c) * 0.62 * uReveal;
          // elliptical falloff → the canopy dissolves instead of ending in a
          // hard rectangle (this is a plane, and it must not look like one)
          vec2 q = (vUVc - 0.5) * 2.0;
          alpha *= 1.0 - smoothstep(0.55, 0.99, length(q));
          // fade near grazing view so it never curtains the data
          vec3 V = normalize(cameraPosition - vW);
          alpha *= 0.35 + 0.65 * smoothstep(0.03, 0.42, abs(V.y));
          gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.72));
        }`
    });
    this.cloudMat = mat;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.y = y;
    mesh.renderOrder = 52;
    this.clouds = mesh;
    scene.add(mesh);
    return mesh;
  },

  setCloudAmount(a) {
    this.U.uCloudAmt.value = a;
    if (this.clouds) this.clouds.visible = a > 0.01;
  },
  setMode(mode) {
    this.mode = mode;
    this.U.uSolarOn.value = mode === 'solar' ? 1 : 0;
    if (mode === 'studio') {
      this.U.uSunDir.value.set(-0.55, 0.72, 0.42).normalize();
      this.U.uSunEl.value = 42;
      this.U.uSunTint.value.setRGB(1.0, 0.96, 0.88);
    }
  },

  /** Point the sun at the model timestep (smoothly interpolated). */
  setModelTime(stepIndex, snap = false) {
    const date = timeOfStep(stepIndex);
    this._lastDate = date;
    const s = solarPosition(date);
    // keep the interpolation on the short arc across the ±180° seam
    let dl = s.subLon - this._target.subLon;
    while (dl > 180) dl -= 360;
    while (dl < -180) dl += 360;
    this._target = { subLon: this._target.subLon + dl, subLat: s.subLat };
    if (snap || !this._primed) {
      this._cur = { subLon: this._target.subLon, subLat: this._target.subLat };
      this._primed = true;
    }
  },

  /** Current solar readout at the domain centre (for the HUD). */
  readout(lon = 75, lat = 1) {
    const a = solarAngles(lon, lat, this._cur.subLon, this._cur.subLat);
    let phase = 'Night';
    if (a.el > 12) phase = 'Day';
    else if (a.el > 0) phase = 'Golden hour';
    else if (a.el > -6) phase = 'Civil twilight';
    else if (a.el > -12) phase = 'Nautical twilight';
    return {
      el: a.el, az: a.az, phase,
      subLon: ((this._cur.subLon + 540) % 360) - 180,
      subLat: this._cur.subLat,
      date: this._lastDate
    };
  },

  update(dt, elapsed) {
    // ease the subsolar point → the terminator glides instead of teleporting
    const k = 1 - Math.exp(-dt * 2.4);
    this._cur.subLon += (this._target.subLon - this._cur.subLon) * k;
    this._cur.subLat += (this._target.subLat - this._cur.subLat) * k;

    const subLon = ((this._cur.subLon + 540) % 360) - 180;
    this.U.uSubSolar.value.set(subLon, this._cur.subLat);

    if (this.mode === 'solar') {
      const { el, az } = solarAngles(75, 1, subLon, this._cur.subLat);
      this.U.uSunEl.value = el;
      // world axes: +x east, -z north, +y up
      const elR = Math.max(el, -9) * DEG, azR = az * DEG;
      this.U.uSunDir.value.set(
        Math.sin(azR) * Math.cos(elR),
        Math.max(Math.sin(elR), 0.055),
        -Math.cos(azR) * Math.cos(elR)
      ).normalize();
      const warm = 1 - Math.min(1, Math.max(0, (el + 2) / 14));
      this.U.uSunTint.value.setRGB(1.0, 0.97 - warm * 0.30, 0.90 - warm * 0.52);
    }

    this.U.uCloudTime.value = elapsed * 0.055;
    if (this.skyMat) this.skyMat.uniforms.uTime.value = elapsed;
    if (this.cloudMat) this.cloudMat.uniforms.uTime.value = elapsed;
  }
};
