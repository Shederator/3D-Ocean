// ============================================================================
// VARUNA — main orchestrator
// ============================================================================
import * as THREE from 'three';
import {
  VARIABLES, VAR_INDEX, TIME, tNorm, fieldSampleJS, toGeo, ANOM_PALETTE, DOMAIN
} from './ocean-model.js';
import { Bathy } from './bathy.js';
import { buildFleet, Fleet } from './instruments.js';
import { Scene } from './scene.js';
import { Fields } from './fields.js';
import { Particles } from './particles.js';
import { Markers } from './markers.js';
import { cmapBytes, evalColormap } from './colormaps.js';
import {
  buildUI, refreshVariableUI, refreshColorbar, refreshDepthUI, refreshTimeUI,
  refreshAnomalyUI, refreshIso, renderInspector, refreshStats, activeRange, toast
} from './ui.js';
import { createTour } from './tour.js';
import { Analysis } from './analysis.js';
import { Hazard } from './hazard.js';

const bootStatus = (msg, pct) => {
  document.getElementById('boot-status').textContent = msg;
  document.getElementById('boot-progress').style.width = pct + '%';
};

const state = {
  varId: 'temp', mode: 'slice', depth: 2, timeIdx: TIME.nowIndex,
  palette: 'thermal', reversed: false, anomaly: false,
  playing: false, playSpeed: 1, playAcc: 0, loop: true,
  opacity: 0.85, selected: null, inspTab: 'profile',
  isoValue: 20, isoDirty: true, section: 'somali',
  cmapAt(t) { return evalColormap(this.palette, t, this.reversed); }
};

// One D-pad press moves the map centre by this fraction of the viewport height.
// Scaled by distance inside Scene.panBy, so the nudge feels identical at every
// zoom; 0.18 is large enough to make progress, small enough to stay orienting.
const PAN_STEP = 0.18;

// Held Shift sprints, like creative-mode flight. Tracked here rather than read
// off a keydown event because flight is driven per frame, and Shift may be held
// down without generating further key events.
let flyBoost = false;
addEventListener('keydown', e => { if (e.key === 'Shift') flyBoost = true; });
addEventListener('keyup', e => { if (e.key === 'Shift') flyBoost = false; });
addEventListener('blur', () => { flyBoost = false; });

const fmtLonLat = (lon, lat) =>
  `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon).toFixed(1)}°${lon >= 0 ? 'E' : 'W'}`;

const SECTIONS = {
  somali: [[41, 9], [78, 9]],
  eq: [[42, 0], [100, 0]],
  bob: [[88, 22], [88, -8]],
  as: [[65, 25], [65, -10]]
};

let UI, tour;

/** Push the currently active colour range (anomaly-aware) into the shaders */
function syncRange() {
  const v = VARIABLES[VAR_INDEX[state.varId]];
  const [mn, mx, log] = activeRange(state, v);
  Fields.setRange(mn, mx, log);
}

// ------------------------------------------------------------------ actions
const actions = {
  setVariable(id) {
    state.varId = id;
    const v = VARIABLES[VAR_INDEX[id]];
    state.palette = state.anomaly ? ANOM_PALETTE : (v.userPal || v.palette);
    Fields.setVariable(id);
    Fields.setCmap(cmapBytes(state.palette, state.reversed));
    syncRange();
    state.isoDirty = true;
    refreshVariableUI(UI);
    refreshStats(UI);
  },
  toggleAnomaly() {
    state.anomaly = !state.anomaly;
    const v = VARIABLES[VAR_INDEX[state.varId]];
    state.palette = state.anomaly ? ANOM_PALETTE : (v.userPal || v.palette);
    Fields.setAnomaly(state.anomaly);
    Fields.setCmap(cmapBytes(state.palette, state.reversed));
    syncRange();
    state.isoDirty = true;
    refreshAnomalyUI(UI);
    refreshStats(UI);
    toast(state.anomaly
      ? `${v.name} shown as departure from the annual mean`
      : `${v.name} shown as absolute value`, state.anomaly ? 'fa-arrow-right-arrow-left' : 'fa-circle-check');
  },
  setMode(mode) {
    state.mode = mode;
    Fields.setMode(mode);
    document.querySelectorAll('.mode-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
    UI.$('iso-panel').hidden = mode !== 'iso';
    UI.$('section-panel').hidden = mode !== 'section';
    if (mode === 'iso') state.isoDirty = true;
    if (mode === 'section' && SECTIONS[state.section]) actions.setSection(state.section);
  },
  setDepth(d) {
    state.depth = Math.round(d);
    Fields.setDepth(state.depth);
    Particles.setDepth(Math.max(2, state.depth));
    refreshDepthUI(UI);
    refreshStats(UI);
    Analysis.refresh();
  },
  animateDepth(target, dur = 1800) {
    const d0 = state.depth, t0 = performance.now();
    const ease = t => t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    const step = () => {
      const t = Math.min(1, (performance.now() - t0) / dur);
      actions.setDepth(d0 + (target - d0) * ease(t));
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  },
  setTimeIndex(i) {
    state.timeIdx = Math.max(0, Math.min(TIME.steps - 1, i));
    const tn = tNorm(state.timeIdx);
    Fields.setTime(tn);
    Particles.setTime(tn);
    if (state.mode === 'iso') state.isoDirty = true;
    refreshTimeUI(UI);
    refreshStats(UI);
    if (state.selected && state.inspTab === 'compare') renderInspector(UI, state.selected);
    if (!state.playing) { Analysis.refresh(); Hazard.onTimeChange(); }
  },
  /** Step by n pentads, wrapping around the year */
  stepTime(n) {
    const i = (state.timeIdx + n + TIME.steps) % TIME.steps;
    actions.setTimeIndex(i);
  },
  togglePlay() { state.playing = !state.playing; state.playAcc = 0; refreshTimeUI(UI); },
  play(on) { state.playing = on; refreshTimeUI(UI); },
  setSpeed(sp) { state.playSpeed = sp; refreshTimeUI(UI); },
  toggleLoop() {
    state.loop = !state.loop;
    refreshTimeUI(UI);
    toast(state.loop ? 'Looping the annual cycle' : 'Playback stops at 31 December', 'fa-repeat');
  },
  setOpacity(op) {
    state.opacity = op;
    Fields.setOpacity(op);
    UI.$('op-val').textContent = Math.round(op * 100) + '%';
  },
  setVE(ve) {
    Scene.setVE(ve);
    Fields.setVE(ve);
    UI.$('ve-val').textContent = ve + '×';
    state.isoDirty = true;
    Particles.setDepth(Math.max(2, state.depth));
    if (state.selected) Markers.showTracks(state.selected);
    if (state.mode === 'section') actions.setSection(state.section);
  },
  setParticleDensity(f) {
    Particles.setDensity(f);
    UI.$('pt-val').textContent = f === 0 ? 'off' : (Particles.activeN / 1000).toFixed(1) + 'k';
    if (f <= 0.01) actions.setLayer('particles', false);
    else if (!Particles.showParticles) actions.setLayer('particles', true);
  },
  setLayer(layer, on) {
    if (layer === 'currents' || layer === 'particles') Particles.setLayer('particles', on);
    else if (layer === 'streamlines') Particles.setLayer('streamlines', on);
    else if (layer === 'vectors') Particles.setLayer('vectors', on);
    else if (layer === 'labels') Scene.labelGroup.visible = on;
    else Markers.setLayer(layer, on);
    const key = layer === 'currents' ? 'particles' : layer;
    const tog = document.querySelector(`.tog[data-layer="${key}"]`);
    if (tog) tog.classList.toggle('on', on);
  },
  setPalette(p) {
    state.palette = p;
    if (state.anomaly) { /* anomaly palette is a session choice, not per-variable */ }
    else VARIABLES[VAR_INDEX[state.varId]].userPal = p;
    Fields.setCmap(cmapBytes(p, state.reversed));
    state.isoDirty = true;
    refreshColorbar(UI);
  },
  toggleReverse() {
    state.reversed = !state.reversed;
    Fields.setCmap(cmapBytes(state.palette, state.reversed));
    refreshColorbar(UI);
  },
  toggleLog() {
    if (state.anomaly) { toast('Log scaling is unavailable in anomaly mode', 'fa-circle-info'); return; }
    const v = VARIABLES[VAR_INDEX[state.varId]];
    v.userLog = !(v.userLog ?? v.log);
    syncRange();
    refreshColorbar(UI);
  },
  setRange(mn, mx) {
    const v = VARIABLES[VAR_INDEX[state.varId]];
    if (state.anomaly) v.anom = Math.max(Math.abs(mn), Math.abs(mx));
    else { v.userMin = mn; v.userMax = mx; }
    syncRange();
    state.isoDirty = true;
    refreshColorbar(UI);
    toast(`Range set: ${v.fmt(mn)} – ${v.fmt(mx)} ${v.unit}`, 'fa-sliders');
  },
  autoRange() {
    const v = VARIABLES[VAR_INDEX[state.varId]];
    let mn = Infinity, mx = -Infinity;
    const tn = tNorm(state.timeIdx);
    for (let la = -26; la <= 29; la += 2.5) for (let lo = 40; lo <= 110; lo += 2.5) {
      const bd = Bathy.at(lo, la);
      if (bd > -state.depth - 5) continue;
      const val = fieldSampleJS(state.varId, lo, la, state.depth, tn, bd, state.anomaly);
      if (val < mn) mn = val;
      if (val > mx) mx = val;
    }
    if (mn < mx) {
      if (state.anomaly) {
        const a = Math.max(Math.abs(mn), Math.abs(mx)) * 1.04;
        actions.setRange(-(+a.toFixed(2)), +a.toFixed(2));
      } else {
        const pad = (mx - mn) * 0.04;
        actions.setRange(+((mn - pad).toFixed(2)), +((mx + pad).toFixed(2)));
      }
    }
  },
  setIsoValue(v) {
    state.isoValue = v;
    state.isoDirty = true;
    const vr = VARIABLES[VAR_INDEX[state.varId]];
    UI.$('iso-val').textContent = `${vr.fmt(v)} ${vr.unit}`;
    UI.$('iso-slider').value = Math.round((v - vr.isoMin) / (vr.isoMax - vr.isoMin) * 100);
  },
  setSection(name) {
    state.section = name;
    Fields.setSection(SECTIONS[name][0], SECTIONS[name][1]);
    document.querySelectorAll('#section-presets button').forEach(b => b.classList.toggle('active', b.dataset.sec === name));
  },
  /** custom user-drawn transect (from the Transect analysis tool) */
  setCustomSection(A, B) {
    state.section = 'custom';                 // must be set BEFORE setMode so the
    if (state.mode !== 'section') actions.setMode('section');  // preset re-apply is skipped
    Fields.setSection(A, B);
    document.querySelectorAll('#section-presets button').forEach(b => b.classList.remove('active'));
  },
  // ---------------------------------------------------- analysis tools
  setAnalysisMode(mode) { Analysis.setMode(mode); },
  clearAnalysis() { Analysis.clearAll(); },
  // ---------------------------------------------------- hazards
  openHazards() {
    Hazard.setEnabled(true);
    Hazard.renderPanel();
  },
  setHazardMode(on) { Hazard.setEnabled(on); },
  selectInstrument(inst, fly = false) {
    state.selected = inst;
    Markers.select(inst);
    const insp = document.getElementById('inspector');
    if (inst) {
      document.getElementById('stats-panel').classList.remove('open');
      document.getElementById('btn-stats').classList.remove('active');
      renderInspector(UI, inst);
      insp.classList.add('open');
      if (fly) Scene.flyTo(inst.lon, inst.lat, 16);
      toast(`${inst.name || inst.label} selected`, 'fa-location-crosshairs');
    } else {
      insp.classList.remove('open');
    }
  },
  reinspect() { if (state.selected) renderInspector(UI, state.selected); },
  flyTo(lon, lat, dist) { Scene.flyTo(lon, lat, dist); },
  resetView() { Scene.flyTo(74, 2, 105, 1500); },

  // ---------------------------------------------------- pan / recentre
  /** Nudge the map centre by a fraction of the viewport (screen-relative). */
  pan(dx, dz) { Scene.panBy(dx * PAN_STEP, dz * PAN_STEP); },
  /** Recentre without disturbing the current distance or bearing. */
  centerOn(lon, lat) {
    Scene.centerOn(lon, lat);
    toast(`Centred on ${fmtLonLat(lon, lat)}`, 'fa-crosshairs');
  },
  /** Recentre on the whole domain, keeping the user's distance and bearing. */
  centerHome() {
    Scene.centerOn(DOMAIN.cx - 1, DOMAIN.cz + 5);
    toast('Centred on full domain', 'fa-crosshairs');
  },
  /** Arm/disarm drag-to-pan on the primary mouse button. */
  togglePanDrag(force) {
    const on = force === undefined ? !Scene.panMode : !!force;
    Scene.setPanMode(on);
    // WASD flight is independent of this toggle and always live, so nothing
    // here touches it — this switch only remaps the mouse buttons.
    document.getElementById('gl').classList.toggle('pan-cursor', on);
    // The corner button IS the switch, so it carries the pressed state.
    const b = document.getElementById('pan-btn');
    if (b) {
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    // Says only what this switch does. WASD is always on, so promising "fly
    // mode" here would imply the keys had just been enabled by the click.
    toast(on ? 'Drag to pan — right button orbits'
             : 'Drag to orbit — right button pans',
      on ? 'fa-hand' : 'fa-rotate');
    return on;
  },
  startTour() { tour.start(); }
};

/** Restore a shared view from the URL hash (#v=temp&m=slice&d=120&t=31&…) */
function restoreFromHash() {
  if (!location.hash || location.hash.length < 3) return false;
  try {
    const p = new URLSearchParams(location.hash.slice(1));
    if (p.get('a') === '1') actions.toggleAnomaly();
    if (p.has('v') && VAR_INDEX[p.get('v')] !== undefined) actions.setVariable(p.get('v'));
    if (p.has('p')) actions.setPalette(p.get('p'));
    if (p.has('m')) actions.setMode(p.get('m'));
    if (p.has('d')) actions.setDepth(+p.get('d'));
    if (p.has('t')) actions.setTimeIndex(+p.get('t'));
    return true;
  } catch { return false; }
}

// ------------------------------------------------------------------ boot
async function boot() {
  try {
    bootStatus('Loading real bathymetry (ETOPO grid)…', 12);
    await Bathy.load();

    bootStatus('Deploying observation fleet…', 30);
    buildFleet();

    bootStatus('Building 3D scene — terrain & water…', 45);
    const canvas = document.getElementById('gl');
    Scene.init(canvas);

    bootStatus('Compiling GPU field shaders…', 62);
    Fields.init(state);
    Fields.setMode('slice');
    Fields.setDepth(state.depth);
    Fields.setTime(tNorm(state.timeIdx));

    bootStatus('Spinning up current particles…', 76);
    Particles.init();
    Particles.setTime(tNorm(state.timeIdx));

    bootStatus('Placing Argo floats, gliders, moorings…', 84);
    Markers.init();

    bootStatus('Loading real IBTrACS cyclone archive…', 88);
    Analysis.init(state, actions);
    await Hazard.init(state, actions);

    bootStatus('Wiring the bridge console…', 92);
    UI = buildUI(state, actions);
    tour = createTour(state, actions);
    syncRange();
    refreshVariableUI(UI);
    refreshDepthUI(UI);
    refreshTimeUI(UI);
    refreshAnomalyUI(UI);
    actions.setIsoValue(20);
    actions.setSection('somali');
    actions.setParticleDensity(0.65);
    restoreFromHash();

    setupPicking(canvas);

    // Debug/QA handle — lets the headless visual-regression harnesses in
    // tools/dock_qa.mjs and tools/visual_qa.mjs drive the timeline, camera,
    // labels and hazard layer without synthesising input events.
    window.VARUNA = { state, actions, UI, Scene, Hazard, Fields };
    window.__scene = Scene;
    window.__hazard = Hazard;

    bootStatus('Ready.', 100);
    setTimeout(() => {
      document.getElementById('boot-screen').classList.add('hidden');
      document.getElementById('app').removeAttribute('aria-hidden');
      toast('Press play to run the annual monsoon cycle · G for the guided tour', 'fa-water');
    }, 450);

    Scene.renderer.compile(Scene.scene, Scene.camera);
    animate();
  } catch (err) {
    console.error(err);
    bootStatus('Error: ' + err.message, 100);
  }
}

// ------------------------------------------------------------------ picking
function setupPicking(canvas) {
  const ray = new THREE.Raycaster();
  ray.params.Points = { threshold: 0.5 };
  const mouse = new THREE.Vector2();
  const probe = document.getElementById('probe');
  let downPos = null;

  canvas.addEventListener('pointerdown', e => { downPos = [e.clientX, e.clientY]; });
  canvas.addEventListener('pointerup', e => {
    if (!downPos) return;
    const dx = e.clientX - downPos[0], dy = e.clientY - downPos[1];
    downPos = null;
    if (dx * dx + dy * dy > 25) return;   // it was a drag
    mouse.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    ray.setFromCamera(mouse, Scene.camera);
    // analysis tools claim the click first (surface-plane intersection)
    if (Analysis.mode) {
      const surfPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
      const p = new THREE.Vector3();
      if (ray.ray.intersectPlane(surfPlane, p)) {
        const [lon, lat] = toGeo(p.x, p.z);
        if (lon >= 38 && lon <= 112 && lat >= -28 && lat <= 30) {
          if (Analysis.handleClick(lon, lat)) return;
        }
      }
    }
    const inst = Markers.pick(ray);
    if (inst) actions.selectInstrument(inst);
  });

  const plane = new THREE.Plane();
  const hit = new THREE.Vector3();
  let probeTick = 0;
  canvas.addEventListener('pointermove', e => {
    if (++probeTick % 2) return;
    mouse.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    ray.setFromCamera(mouse, Scene.camera);
    const inst = Markers.pick(ray);
    canvas.style.cursor = inst ? 'pointer' : 'default';
    if (state.mode !== 'slice' && state.mode !== 'volume') { probe.style.display = 'none'; return; }
    const y = -(state.depth / 1000) * Scene.ve;
    plane.set(new THREE.Vector3(0, 1, 0), -y);
    if (ray.ray.intersectPlane(plane, hit)) {
      const [lon, lat] = toGeo(hit.x, hit.z);
      if (lon >= 38 && lon <= 112 && lat >= -28 && lat <= 30 && Bathy.at(lon, lat) < -state.depth - 2) {
        const v = VARIABLES[VAR_INDEX[state.varId]];
        const val = fieldSampleJS(state.varId, lon, lat, state.depth, tNorm(state.timeIdx), Bathy.at(lon, lat), state.anomaly);
        const s = v.fmt(val);
        probe.innerHTML = `<div class="p-val">${state.anomaly && val > 0 ? '+' + s : s} ${v.unit}</div>
          <div class="p-loc">${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon).toFixed(2)}°E · ${Math.round(state.depth)} m · floor ${Math.round(Bathy.oceanDepth(lon, lat))} m</div>`;
        probe.style.display = 'block';
        probe.style.left = Math.min(innerWidth - 250, e.clientX + 16) + 'px';
        probe.style.top = Math.max(8, e.clientY - 56) + 'px';
        return;
      }
    }
    probe.style.display = 'none';
  });
  canvas.addEventListener('pointerleave', () => probe.style.display = 'none');
}

// ------------------------------------------------------------------ loop
let statsTick = 0;
let lastAz = null;            // null, not NaN: every comparison against NaN is
let roseAngle = 0;            // false, which wedged the update gate shut forever
let compassRose = null;
function animate() {
  if (!compassRose) compassRose = document.getElementById('compass-rose');
  requestAnimationFrame(animate);
  const dt = Math.min(Scene.clock.getDelta(), 0.05);
  const elapsed = Scene.clock.elapsedTime;

  // annual playback — ~3.2 pentads/s at 1× (≈ 23 s for the full year)
  if (state.playing) {
    state.playAcc += dt * state.playSpeed * 3.2;
    if (state.playAcc >= 1) {
      state.playAcc -= 1;
      const next = state.timeIdx + 1;
      if (next > TIME.steps - 1) {
        if (state.loop) actions.setTimeIndex(0);
        else { state.playing = false; refreshTimeUI(UI); }
      } else actions.setTimeIndex(next);
    }
  }

  // deferred isosurface rebuild
  if (state.mode === 'iso' && state.isoDirty) {
    state.isoDirty = false;
    const tris = Fields.buildIsosurface(state.varId, state.isoValue, tNorm(state.timeIdx), state.anomaly);
    if (UI) {
      const v = VARIABLES[VAR_INDEX[state.varId]];
      UI.$('iso-val').textContent = `${v.fmt(state.isoValue)} ${v.unit} · ${(tris / 1000).toFixed(1)}k tris`;
    }
  }

  // WASD/QE flight, applied BEFORE Scene.update so the controls settle the new
  // camera position in the same frame the keys were read — running it after
  // would show the movement one frame late.
  if (actions.flyKeys) {
    Scene.flyTick(actions.flyKeys, dt, flyBoost);
  }

  Particles.update(dt, elapsed);
  Markers.update(elapsed);
  Hazard.update(elapsed);
  Scene.update(dt, elapsed);

  // compass — the rose rotates rigidly so its N marker points at true north on screen.
  // world north is -Z (see toWorld), camera azimuth is measured from +Z toward +X,
  // which makes the on-screen clockwise angle of north exactly the azimuth itself.
  const az = Math.atan2(
    Scene.camera.position.x - Scene.controls.target.x,
    Scene.camera.position.z - Scene.controls.target.z
  );
  const azDeg = az * 180 / Math.PI;
  if (lastAz === null || Math.abs(azDeg - lastAz) > 0.1) {
    // atan2 wraps at ±180°, so a camera crossing due south would otherwise send
    // the rose spinning the long way round. Accumulate the shortest signed delta.
    let delta = lastAz === null ? 0 : azDeg - lastAz;
    if (delta > 180) delta -= 360;
    else if (delta < -180) delta += 360;
    roseAngle = lastAz === null ? azDeg : roseAngle + delta;
    lastAz = azDeg;
    // Set the SVG transform ATTRIBUTE with an explicit pivot instead of a CSS
    // transform: CSS transforms on an SVG <g> depend on transform-box/-origin
    // support and read back as "none" in some engines, freezing the rose.
    // rotate(deg cx cy) is honoured by every SVG renderer.
    if (compassRose) compassRose.setAttribute('transform', `rotate(${roseAngle.toFixed(2)} 17 17)`);
  }

  if (++statsTick % 90 === 0) refreshStats(UI);

  Scene.renderer.render(Scene.scene, Scene.camera);
}

boot();
