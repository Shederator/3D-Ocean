// ============================================================================
// VARUNA — main orchestrator
// ============================================================================
import * as THREE from 'three';
import { VARIABLES, VAR_INDEX, TIME, tNorm, fieldValue, toGeo, yToDepth } from './ocean-model.js';
import { Bathy } from './bathy.js';
import { World } from './world.js';
import { Atmos } from './atmosphere.js';
import { Cinematic } from './cinematic.js';
import { buildFleet, Fleet } from './instruments.js';
import { Scene } from './scene.js';
import { Fields } from './fields.js';
import { Particles } from './particles.js';
import { Markers } from './markers.js';
import { cmapBytes, evalColormap } from './colormaps.js';
import { buildUI, refreshVariableUI, refreshColorbar, refreshDepthUI, refreshTimeUI, renderInspector, refreshStats, refreshSolar, toast } from './ui.js';
import { createTour } from './tour.js';

const bootStatus = (msg, pct) => {
  document.getElementById('boot-status').textContent = msg;
  document.getElementById('boot-progress').style.width = pct + '%';
};

const state = {
  varId: 'temp', mode: 'slice', depth: 2, timeIdx: TIME.nowIndex,
  palette: 'thermal', reversed: false,
  playing: false, playSpeed: 1, playAcc: 0,
  opacity: 0.85, selected: null, inspTab: 'profile',
  isoValue: 20, isoDirty: true, section: 'somali',
  sunMode: 'solar', cloudAmt: 0.85, contextWorld: true, autoOrbit: false,
  cmapAt(t) { return evalColormap(this.palette, t, this.reversed); }
};

const SECTIONS = {
  somali: [[41, 9], [78, 9]],
  eq: [[42, 0], [100, 0]],
  bob: [[88, 22], [88, -8]],
  as: [[65, 25], [65, -10]]
};

let UI, tour;

// ------------------------------------------------------------------ actions
const actions = {
  setVariable(id) {
    state.varId = id;
    const v = VARIABLES[VAR_INDEX[id]];
    state.palette = v.userPal || v.palette;
    Fields.setVariable(id);
    Fields.setCmap(cmapBytes(state.palette, state.reversed));
    Fields.setRange(v.userMin ?? v.min, v.userMax ?? v.max, v.userLog ?? v.log);
    state.isoDirty = true;
    refreshVariableUI(UI);
    refreshStats(UI);
  },
  setMode(mode) {
    state.mode = mode;
    Fields.setMode(mode);
    document.querySelectorAll('.mode-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
    UI.$('iso-panel').style.display = mode === 'iso' ? '' : 'none';
    UI.$('section-panel').style.display = mode === 'section' ? '' : 'none';
    if (mode === 'iso') state.isoDirty = true;
    if (mode === 'section') actions.setSection(state.section);
  },
  setDepth(d) {
    state.depth = Math.round(d);
    Fields.setDepth(state.depth);
    Particles.setDepth(Math.max(2, state.depth));
    refreshDepthUI(UI);
    refreshStats(UI);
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
    state.timeIdx = i;
    const tn = tNorm(i);
    Fields.setTime(tn);
    Particles.setTime(tn);
    Atmos.setModelTime(i);          // sun & terminator follow the model clock
    if (state.mode === 'iso') state.isoDirty = true;
    refreshTimeUI(UI);
    refreshStats(UI);
    if (state.selected && state.inspTab === 'compare') renderInspector(UI, state.selected);
  },
  togglePlay() { state.playing = !state.playing; refreshTimeUI(UI); },
  play(on) { state.playing = on; refreshTimeUI(UI); },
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
    else if (layer === 'context') { state.contextWorld = on; World.setVisible(on); }
    else Markers.setLayer(layer, on);
    const key = layer === 'currents' ? 'particles' : layer;
    const tog = document.querySelector(`.tog[data-layer="${key}"]`);
    if (tog) tog.classList.toggle('on', on);
  },
  setPalette(p) {
    state.palette = p;
    VARIABLES[VAR_INDEX[state.varId]].userPal = p;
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
    const v = VARIABLES[VAR_INDEX[state.varId]];
    v.userLog = !(v.userLog ?? v.log);
    Fields.setRange(v.userMin ?? v.min, v.userMax ?? v.max, v.userLog);
    refreshColorbar(UI);
  },
  setRange(mn, mx) {
    const v = VARIABLES[VAR_INDEX[state.varId]];
    v.userMin = mn; v.userMax = mx;
    Fields.setRange(mn, mx, v.userLog ?? v.log);
    state.isoDirty = true;
    refreshColorbar(UI);
    toast(`Range set: ${v.fmt(mn)} – ${v.fmt(mx)} ${v.unit}`);
  },
  autoRange() {
    const v = VARIABLES[VAR_INDEX[state.varId]];
    // sample current depth
    let mn = Infinity, mx = -Infinity;
    const tn = tNorm(state.timeIdx);
    for (let la = -26; la <= 29; la += 2.5) for (let lo = 40; lo <= 110; lo += 2.5) {
      const bd = Bathy.at(lo, la);
      if (bd > -state.depth - 5) continue;
      const val = fieldValue(state.varId, lo, la, state.depth, tn, bd);
      if (val < mn) mn = val; if (val > mx) mx = val;
    }
    if (mn < mx) {
      const pad = (mx - mn) * 0.04;
      actions.setRange(+((mn - pad).toFixed(2)), +((mx + pad).toFixed(2)));
    }
  },
  setIsoValue(v) {
    state.isoValue = v;
    state.isoDirty = true;
    const vr = VARIABLES[VAR_INDEX[state.varId]];
    UI.$('iso-val').textContent = `${vr.fmt(v)} ${vr.unit}`;
    const f = (v - vr.isoMin) / (vr.isoMax - vr.isoMin);
    UI.$('iso-slider').value = Math.round(f * 100);
  },
  setSection(name) {
    state.section = name;
    Fields.setSection(SECTIONS[name][0], SECTIONS[name][1]);
    document.querySelectorAll('#section-presets button').forEach(b => b.classList.toggle('active', b.dataset.sec === name));
  },
  selectInstrument(inst, fly = false) {
    state.selected = inst;
    Markers.select(inst);
    const insp = document.getElementById('inspector');
    if (inst) {
      document.getElementById('stats-panel').classList.remove('open');
      renderInspector(UI, inst);
      insp.classList.add('open');
      if (fly) Scene.flyTo(inst.lon, inst.lat, 16);
      toast(`${inst.name || inst.label} selected`, 'fa-location-crosshairs');
    } else {
      insp.classList.remove('open');
    }
  },
  setSunMode(mode) {
    state.sunMode = mode;
    Atmos.setMode(mode);
    if (mode === 'solar') Atmos.setModelTime(state.timeIdx, true);
    document.querySelectorAll('#sun-mode button').forEach(b => b.classList.toggle('active', b.dataset.sun === mode));
    toast(mode === 'solar' ? 'Sun follows model time — terminator live' : 'Studio lighting — fixed key light', 'fa-sun');
  },
  setClouds(a) {
    state.cloudAmt = a;
    Atmos.setCloudAmount(a);
    const el = UI && UI.$('cloud-val');
    if (el) el.textContent = a < 0.01 ? 'clear' : Math.round(a * 100) + '%';
  },
  setContextWorld(on) {
    state.contextWorld = on;
    World.setVisible(on);
    const tog = document.querySelector('.tog[data-layer="context"]');
    if (tog) tog.classList.toggle('on', on);
  },
  toggleAutoOrbit(on) {
    state.autoOrbit = on === undefined ? !state.autoOrbit : on;
    Cinematic.setAutoOrbit(state.autoOrbit);
    const b = UI && UI.$('btn-orbit');
    if (b) b.classList.toggle('active', state.autoOrbit);
    toast(state.autoOrbit ? 'Cinematic orbit engaged' : 'Cinematic orbit released', 'fa-arrows-rotate');
  },
  reinspect() { if (state.selected) renderInspector(UI, state.selected); },
  flyTo(lon, lat, dist) { Scene.flyTo(lon, lat, dist); },
  resetView() { Scene.flyTo(74, 2, 105, 1500); },
  startTour() { tour.start(); }
};

// ------------------------------------------------------------------ boot
async function boot() {
  try {
    bootStatus('Loading real bathymetry (ETOPO grid)…', 10);
    await Bathy.load();

    bootStatus('Loading regional context topography…', 22);
    await World.load();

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

    bootStatus('Computing solar geometry & monsoon clouds…', 88);
    Atmos.setModelTime(state.timeIdx, true);
    Atmos.setCloudAmount(state.cloudAmt);
    Cinematic.init(Scene, state, actions);

    bootStatus('Wiring the bridge console…', 92);
    UI = buildUI(state, actions);
    tour = createTour(state, actions);
    refreshVariableUI(UI);
    refreshDepthUI(UI);
    refreshTimeUI(UI);
    actions.setIsoValue(20);
    actions.setSection('somali');
    actions.setParticleDensity(0.65);
    actions.setClouds(state.cloudAmt);
    refreshSolar(UI);

    // picking
    setupPicking(canvas);

    bootStatus('Ready.', 100);
    setTimeout(() => {
      document.getElementById('boot-screen').classList.add('hidden');
      document.getElementById('app').removeAttribute('aria-hidden');
      // cinematic arrival: the world assembles and the camera settles in
      Cinematic.playIntro();
    }, 450);

    // force one shader compile of every material up front
    Scene.renderer.compile(Scene.scene, Scene.camera);
    animate();
  } catch (err) {
    console.error(err);
    bootStatus('Error: ' + err.message, 100);
  }
}

// ------------------------------------------------------------------ picking & probe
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
    if (dx * dx + dy * dy > 25) return; // it was a drag
    mouse.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    ray.setFromCamera(mouse, Scene.camera);
    const inst = Markers.pick(ray);
    if (inst) actions.selectInstrument(inst);
  });

  // hover probe on slice plane
  const plane = new THREE.Plane();
  const hit = new THREE.Vector3();
  let probeTick = 0;
  canvas.addEventListener('pointermove', e => {
    if (++probeTick % 2) return;
    mouse.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    ray.setFromCamera(mouse, Scene.camera);
    // instrument hover -> pointer cursor
    const inst = Markers.pick(ray);
    canvas.style.cursor = inst ? 'pointer' : 'default';
    if (state.mode !== 'slice' && state.mode !== 'volume') { probe.style.display = 'none'; return; }
    const y = -(state.depth / 1000) * Scene.ve;
    plane.set(new THREE.Vector3(0, 1, 0), -y);
    if (ray.ray.intersectPlane(plane, hit)) {
      const [lon, lat] = toGeo(hit.x, hit.z);
      if (lon >= 38 && lon <= 112 && lat >= -28 && lat <= 30 && Bathy.at(lon, lat) < -state.depth - 2) {
        const v = VARIABLES[VAR_INDEX[state.varId]];
        const val = fieldValue(state.varId, lon, lat, state.depth, tNorm(state.timeIdx), Bathy.at(lon, lat));
        probe.innerHTML = `<div class="p-val">${v.fmt(val)} ${v.unit}</div>
          <div class="p-loc">${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon).toFixed(2)}°E · ${state.depth} m · seafloor ${Math.round(Bathy.oceanDepth(lon, lat))} m</div>`;
        probe.style.display = 'block';
        probe.style.left = Math.min(innerWidth - 240, e.clientX + 16) + 'px';
        probe.style.top = Math.max(8, e.clientY - 52) + 'px';
        return;
      }
    }
    probe.style.display = 'none';
  });
  canvas.addEventListener('pointerleave', () => probe.style.display = 'none');
}

// ------------------------------------------------------------------ loop
let statsTick = 0;
function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(Scene.clock.getDelta(), 0.05);
  const elapsed = Scene.clock.elapsedTime;

  // playback
  if (state.playing) {
    state.playAcc += dt * state.playSpeed * 2.2;
    if (state.playAcc >= 1) {
      state.playAcc = 0;
      const next = state.timeIdx + 1 > TIME.steps - 1 ? 0 : state.timeIdx + 1;
      actions.setTimeIndex(next);
    }
  }

  // deferred isosurface rebuild (throttled)
  if (state.mode === 'iso' && state.isoDirty) {
    state.isoDirty = false;
    const tris = Fields.buildIsosurface(state.varId, state.isoValue, tNorm(state.timeIdx));
    if (UI) {
      const v = VARIABLES[VAR_INDEX[state.varId]];
      UI.$('iso-val').textContent = `${v.fmt(state.isoValue)} ${v.unit} · ${(tris / 1000).toFixed(1)}k tris`;
    }
  }

  Particles.update(dt, elapsed);
  Markers.update(elapsed);
  Cinematic.update(dt, elapsed);
  Scene.update(dt, elapsed);

  // compass
  const az = Math.atan2(
    Scene.camera.position.x - Scene.controls.target.x,
    Scene.camera.position.z - Scene.controls.target.z
  );
  const needle = document.getElementById('compass-needle');
  if (needle) needle.style.transform = `rotate(${-az * 180 / Math.PI - 45}deg)`;

  if (++statsTick % 90 === 0) refreshStats(UI);
  if (statsTick % 12 === 0) refreshSolar(UI);

  Scene.renderer.render(Scene.scene, Scene.camera);
}

boot();
