// ============================================================================
// VARUNA — Instrument markers, redesigned
// Professional cartographic pins: slender mast + miniature platform model +
// waterline ring. Distance-adaptive scaling keeps the scene calm at wide
// zoom and detailed up close. No additive glow blobs.
//   · Argo float  : orange capsule float with antenna
//   · Glider      : yellow winged hull, nose along track
//   · RAMA mooring: violet discus buoy with instrument mast
//   · CTD cast    : teal rosette frame lowered from a station marker
// ============================================================================
import * as THREE from 'three';
import { toWorld, TIME } from './ocean-model.js';
import { Fleet, positionAt } from './instruments.js';
import { Scene } from './scene.js';

const COLORS = { argo: 0xe0975f, glider: 0xd4bc5c, mooring: 0xa294c9, ctd: 0x5fb8b0 };

function bodyMat(color, emissiveScale = 0.35) {
  return new THREE.MeshStandardMaterial({
    color, emissive: color, emissiveIntensity: emissiveScale,
    roughness: 0.38, metalness: 0.25
  });
}
const DARK = new THREE.MeshStandardMaterial({ color: 0x22303e, roughness: 0.5, metalness: 0.4 });

export const Markers = {
  group: null, pickables: [], byId: {},
  halo: null, haloTarget: null, trackGroup: null,
  layers: { argo: true, glider: true, mooring: true, ctd: true },
  timeIdx: TIME.nowIndex,

  init() {
    this.group = new THREE.Group();
    this.trackGroup = new THREE.Group();
    Scene.scene.add(this.group, this.trackGroup);

    for (const inst of Fleet.all) this.addInstrument(inst);

    // selection halo — twin rotating rings, engineering style
    const haloGroup = new THREE.Group();
    const mkRing = (r0, r1, op) => {
      const g = new THREE.RingGeometry(r0, r1, 48);
      g.rotateX(-Math.PI / 2);
      return new THREE.Mesh(g, new THREE.MeshBasicMaterial({
        color: 0x6bd4dd, transparent: true, opacity: op, side: THREE.DoubleSide, depthWrite: false
      }));
    };
    const r1 = mkRing(0.85, 0.92, 0.9);
    const r2 = mkRing(1.10, 1.13, 0.45);
    haloGroup.add(r1, r2);
    haloGroup.visible = false;
    haloGroup.renderOrder = 60;
    this.halo = haloGroup;
    Scene.scene.add(haloGroup);
  },

  // ------------------------------------------------------- platform models
  _buildArgoModel(color) {
    const g = new THREE.Group();
    const mat = bodyMat(color);
    // float hull — slim vertical capsule
    const hull = new THREE.Mesh(new THREE.CapsuleGeometry(0.13, 0.34, 4, 12), mat);
    hull.position.y = 0.30;
    // sensor collar
    const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.155, 0.155, 0.055, 14), DARK);
    collar.position.y = 0.145;
    // antenna
    const ant = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.30, 5), DARK);
    ant.position.y = 0.66;
    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.035, 8, 6),
      new THREE.MeshBasicMaterial({ color: 0xffffff }));
    tip.position.y = 0.82;
    g.add(hull, collar, ant, tip);
    g.userData.beacon = tip;
    return g;
  },

  _buildGliderModel(color, heading = 0) {
    const g = new THREE.Group();
    const mat = bodyMat(color);
    // hull — streamlined ellipsoid
    const hull = new THREE.Mesh(new THREE.SphereGeometry(0.15, 14, 10), mat);
    hull.scale.set(2.5, 0.85, 0.85);
    // swept wings
    const wingGeo = new THREE.BoxGeometry(0.34, 0.02, 0.72);
    const wing = new THREE.Mesh(wingGeo, DARK);
    wing.position.x = -0.02;
    // tail fin + antenna
    const fin = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.22, 0.02), DARK);
    fin.position.set(-0.30, 0.12, 0);
    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.032, 8, 6),
      new THREE.MeshBasicMaterial({ color: 0xffffff }));
    tip.position.set(-0.30, 0.26, 0);
    g.add(hull, wing, fin, tip);
    g.rotation.y = heading;
    g.position.y = 0.34;
    const wrap = new THREE.Group();
    wrap.add(g);
    wrap.userData.beacon = tip;
    return wrap;
  },

  _buildCTDModel(color) {
    const g = new THREE.Group();
    const mat = bodyMat(color);
    // rosette frame — open cylinder cage of sampling bottles
    const cage = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.16, 0.26, 8, 1, true),
      new THREE.MeshStandardMaterial({ color, roughness: 0.4, metalness: 0.35, side: THREE.DoubleSide, transparent: true, opacity: 0.85 }));
    cage.position.y = 0.20;
    // bottles around the ring
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      const b = new THREE.Mesh(new THREE.CylinderGeometry(0.030, 0.030, 0.20, 6), mat);
      b.position.set(Math.cos(a) * 0.115, 0.20, Math.sin(a) * 0.115);
      g.add(b);
    }
    // lifting bail + wire termination
    const bail = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.18, 6), DARK);
    bail.position.y = 0.42;
    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.032, 8, 6),
      new THREE.MeshBasicMaterial({ color: 0xffffff }));
    tip.position.y = 0.53;
    g.add(cage, bail, tip);
    g.userData.beacon = tip;
    return g;
  },

  _buildMooringModel(color) {
    const g = new THREE.Group();
    const mat = bodyMat(color);
    // discus buoy
    const buoy = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.19, 0.12, 18), mat);
    buoy.position.y = 0.16;
    // instrument tower (tripod-ish mast)
    const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.024, 0.36, 6), DARK);
    mast.position.y = 0.40;
    const vane = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.05, 0.02), DARK);
    vane.position.y = 0.545;
    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.035, 8, 6),
      new THREE.MeshBasicMaterial({ color: 0xffffff }));
    tip.position.y = 0.60;
    g.add(buoy, mast, vane, tip);
    g.userData.beacon = tip;
    return g;
  },

  addInstrument(inst) {
    const color = COLORS[inst.kind];
    const [x, z] = toWorld(inst.lon, inst.lat);
    const g = new THREE.Group();
    g.position.set(x, 0, z);

    // platform miniature
    let model;
    if (inst.kind === 'argo') model = this._buildArgoModel(color);
    else if (inst.kind === 'ctd') model = this._buildCTDModel(color);
    else if (inst.kind === 'glider') {
      // orient glider nose along its recent track
      let heading = 0;
      if (inst.track && inst.track.length > 2) {
        const a = inst.track[inst.track.length - 3], b = inst.track[inst.track.length - 1];
        heading = Math.atan2(-(b.lat - a.lat), b.lon - a.lon) + Math.PI; // nose forward
      }
      model = this._buildGliderModel(color, heading);
    } else model = this._buildMooringModel(color);
    g.add(model);
    g.userData.model = model;

    // waterline ring — subtle position anchor
    const ringGeo = new THREE.RingGeometry(0.20, 0.255, 28);
    ringGeo.rotateX(-Math.PI / 2);
    const ring = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({
      color, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthWrite: false
    }));
    ring.position.y = 0.02;
    ring.renderOrder = 47;
    g.add(ring);
    g.userData.ring = ring;

    // beacon halo — tiny soft dot at antenna tip (breathes very gently)
    const spr = new THREE.Sprite(new THREE.SpriteMaterial({
      map: dotTexture(), color, transparent: true, opacity: 0.75,
      depthWrite: false, blending: THREE.AdditiveBlending
    }));
    const beaconY = inst.kind === 'argo' ? 0.82 : inst.kind === 'ctd' ? 0.53 : 0.60;
    spr.scale.set(0.42, 0.42, 1);
    spr.position.y = beaconY;
    spr.userData.pulsePhase = Math.random() * Math.PI * 2;
    g.add(spr);
    g.userData.beaconSprite = spr;

    // invisible pick proxy — generous click target
    const proxy = new THREE.Mesh(new THREE.SphereGeometry(0.55, 8, 6),
      new THREE.MeshBasicMaterial({ visible: false }));
    proxy.position.y = 0.35;
    proxy.userData.inst = inst;
    g.add(proxy);
    this.pickables.push(proxy);

    g.userData.inst = inst;
    g.userData.kind = inst.kind;
    this.group.add(g);
    this.byId[inst.id] = g;
    inst._group = g;
    this.applyTimeTo(inst, this.timeIdx);
  },

  // ------------------------------------------------- playback-time dynamics
  /**
   * Reposition every mobile platform to where it REALLY was at playback
   * pentad `i` — linear interpolation between its real GPS fixes only
   * (Argo per-cycle surfacings, glider timed track). Moorings and CTD
   * stations are fixed platforms and never move. Markers whose observed
   * window doesn't cover the playback date hold at their nearest real fix,
   * dimmed, so nothing is ever faked.
   */
  setTime(i) {
    this.timeIdx = i;
    for (const inst of Fleet.all) {
      if (inst.kind !== 'argo' && inst.kind !== 'glider') continue;
      this.applyTimeTo(inst, i);
    }
    if (this.haloTarget) {
      const inst = this.haloTarget.userData.inst;
      if (inst && (inst.kind === 'argo' || inst.kind === 'glider')) this.showTracks(inst);
    }
  },

  applyTimeTo(inst, i) {
    if (inst.kind !== 'argo' && inst.kind !== 'glider') return;
    const g = this.byId[inst.id];
    if (!g) return;
    const p = positionAt(inst, i);
    const [x, z] = toWorld(p.lon, p.lat);
    g.position.set(x, 0, z);
    inst._playback = p;                       // inspector reads this for honest labels
    // held markers dim slightly: outside the platform's real observed window,
    // or in the OUTLOOK (future positions are unknowable — marker holds at its
    // newest real fix)
    const dim = p.held === 'pre' || p.held === 'post' || p.held === 'future';
    const model = g.userData.model;
    if (model && g.userData._dimmed !== dim) {
      g.userData._dimmed = dim;
      g.traverse(o => {
        if (o.material && o.material !== DARK && o.material.opacity !== undefined) {
          if (o.userData._baseOp === undefined) o.userData._baseOp = o.material.opacity ?? 1;
          o.material.transparent = true;
          o.material.opacity = dim ? o.userData._baseOp * 0.45 : o.userData._baseOp;
        }
      });
    }
    // glider nose follows the REAL local track direction at this instant
    if (inst.kind === 'glider' && inst._fixes?.length > 1) {
      const k = Math.max(1, Math.min(inst._fixes.length - 1, Math.round(p.frac)));
      const a = inst._fixes[k - 1], b = inst._fixes[k];
      const heading = Math.atan2(-(b.lat - a.lat), b.lon - a.lon) + Math.PI;
      const inner = model?.children?.[0];
      if (inner) inner.rotation.y = heading;
    }
  },

  /** dashed measurement drop-line + trajectory for selected instrument.
   *  Drawn at the platform's PLAYBACK position; the drift path splits into
   *  travelled (bright) and not-yet-travelled (faint) at the playback time. */
  showTracks(inst) {
    this.trackGroup.clear();
    if (!inst) return;
    const ve = Scene.ve;
    const pb = inst._playback;
    const [x, z] = toWorld(pb ? pb.lon : inst.lon, pb ? pb.lat : inst.lat);
    // profile drop line
    const dropGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(x, 0, z),
      new THREE.Vector3(x, -(inst.maxDepth / 1000) * ve, z)
    ]);
    const drop = new THREE.Line(dropGeo, new THREE.LineDashedMaterial({
      color: COLORS[inst.kind], dashSize: 0.35, gapSize: 0.22, transparent: true, opacity: 0.95
    }));
    drop.computeLineDistances();
    this.trackGroup.add(drop);
    // measurement level dots (sampled)
    const lvls = inst.profile.filter((_, i) => i % Math.ceil(inst.profile.length / 26) === 0);
    const dotGeo = new THREE.BufferGeometry();
    const pts = [];
    for (const r of lvls) pts.push(x, -(r.d / 1000) * ve, z);
    dotGeo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    const dots = new THREE.Points(dotGeo, new THREE.PointsMaterial({
      color: 0xffffff, size: 0.14, transparent: true, opacity: 0.9, sizeAttenuation: true
    }));
    this.trackGroup.add(dots);

    const splitAt = pb && !pb.held ? pb.frac : (pb?.held === 'pre' ? 0 : Infinity);
    if (inst.kind === 'argo' && inst.trajectory) {
      const pts = inst.trajectory.map(p => { const [px, pz] = toWorld(p.lon, p.lat); return new THREE.Vector3(px, 0.15, pz); });
      this._addSplitPath(pts, splitAt, COLORS.argo, 0.15);
      const cyc = new THREE.Points(new THREE.BufferGeometry().setFromPoints(pts),
        new THREE.PointsMaterial({ color: COLORS.argo, size: 0.22, transparent: true, opacity: 0.8 }));
      this.trackGroup.add(cyc);
    }
    if (inst.kind === 'glider' && inst.track) {
      const pts = inst.track.map(p => { const [px, pz] = toWorld(p.lon, p.lat); return new THREE.Vector3(px, -(p.d / 1000) * ve, pz); });
      this._addSplitPath(pts, splitAt, COLORS.glider, null);
    }
    if (inst.kind === 'mooring') {
      const anchGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(x, 0, z), new THREE.Vector3(x, -(500 / 1000) * ve, z)
      ]);
      const anch = new THREE.Line(anchGeo, new THREE.LineBasicMaterial({ color: COLORS.mooring, transparent: true, opacity: 0.7 }));
      this.trackGroup.add(anch);
    }
    if (inst.kind === 'ctd') {
      // full-depth cast wire down to the deepest sample
      const wireGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(x, 0, z), new THREE.Vector3(x, -(inst.maxDepth / 1000) * ve, z)
      ]);
      const wire = new THREE.Line(wireGeo, new THREE.LineBasicMaterial({ color: COLORS.ctd, transparent: true, opacity: 0.65 }));
      this.trackGroup.add(wire);
    }
  },

  /** trajectory rendered as travelled (bright, solid) + remaining (faint) */
  _addSplitPath(pts, splitAt, color) {
    if (pts.length < 2) return;
    const k = Math.max(0, Math.min(pts.length - 1, splitAt));
    const ki = Math.floor(k);
    const travelled = pts.slice(0, ki + 1);
    if (isFinite(k) && k > ki && ki < pts.length - 1) {
      travelled.push(new THREE.Vector3().lerpVectors(pts[ki], pts[ki + 1], k - ki));
    }
    const future = pts.slice(Math.min(ki + (k > ki ? 1 : 0), pts.length - 1));
    if (isFinite(k) && k > ki && future.length && travelled.length) {
      future.unshift(travelled[travelled.length - 1]);
    }
    if (travelled.length > 1) {
      this.trackGroup.add(new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(travelled),
        new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.9 })));
    }
    if (future.length > 1) {
      this.trackGroup.add(new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(future),
        new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.22 })));
    }
  },

  select(inst) {
    this.haloTarget = inst ? this.byId[inst.id] : null;
    this.halo.visible = !!inst;
    this.showTracks(inst);
  },

  setLayer(kind, on) {
    this.layers[kind] = on;
    for (const g of this.group.children) if (g.userData.kind === kind) g.visible = on;
  },

  /** Rebuild every marker after a live fleet refresh (positions/cycles moved) */
  rebuild() {
    this.group.clear();
    this.trackGroup.clear();
    this.pickables = [];
    this.byId = {};
    this.haloTarget = null;
    this.halo.visible = false;
    for (const inst of Fleet.all) this.addInstrument(inst);
    for (const kind of Object.keys(this.layers)) this.setLayer(kind, this.layers[kind]);
    this.setTime(this.timeIdx);
  },

  update(elapsed) {
    // distance-adaptive scale: readable from afar, unobtrusive up close
    const cp = Scene.camera.position;
    for (const g of this.group.children) {
      if (!g.visible) continue;
      const dist = g.position.distanceTo(cp);
      const s = Math.min(2.6, Math.max(0.55, dist / 34));
      g.scale.setScalar(s);
      const spr = g.userData.beaconSprite;
      if (spr) {
        // gentle breathing, fades out when the camera is close (model visible)
        const pulse = 0.72 + 0.16 * Math.sin(elapsed * 1.8 + spr.userData.pulsePhase);
        spr.material.opacity = pulse * Math.min(1, Math.max(0.15, (dist - 6) / 22));
      }
    }
    if (this.haloTarget) {
      const s = this.haloTarget.scale.x;
      this.halo.position.copy(this.haloTarget.position);
      this.halo.position.y = 0.06;
      this.halo.scale.setScalar(s * (1 + 0.06 * Math.sin(elapsed * 2.6)));
      this.halo.rotation.y = elapsed * 0.5;
      this.halo.children[0].material.opacity = 0.75 + 0.2 * Math.sin(elapsed * 2.6);
    }
  },

  pick(raycaster) {
    const visible = this.pickables.filter(m => m.parent.visible);
    const hits = raycaster.intersectObjects(visible, false);
    return hits.length ? hits[0].object.userData.inst : null;
  }
};

let _dotTex = null;
function dotTexture() {
  if (_dotTex) return _dotTex;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.18, 'rgba(255,255,255,0.85)');
  g.addColorStop(0.45, 'rgba(255,255,255,0.22)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  _dotTex = new THREE.CanvasTexture(c);
  return _dotTex;
}
