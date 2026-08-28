// ============================================================================
// VARUNA — main orchestrator
// ============================================================================
import * as THREE from 'three';
import {
  VARIABLES, VAR_INDEX, TIME, tNorm, fieldSampleJS, toGeo, ANOM_PALETTE, DOMAIN, loadRealData,
  loadYearData, loadYearsIndex, isCurrentYearView, YEARS, REAL, prefetchYear, yearStaged
} from './ocean-model.js';
import { invalidateFieldCaches } from './predict.js';
import { Bathy } from './bathy.js';
import { buildFleet, refreshFleet, refreshFixes, Fleet } from './instruments.js';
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
import { Advisory } from './advisory.js';

const bootStatus = (msg, pct) => {
  document.getElementById('boot-status').textContent = msg;
  document.getElementById('boot-progress').style.width = pct + '%';
};

const state = {
  varId: 'temp', mode: 'slice', depth: 2, timeIdx: TIME.nowIndex,
  year: TIME.year, yearLoading: false,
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
    const wasOutlook = isCurrentYearView() && state.timeIdx > TIME.nowIndex;
    state.timeIdx = Math.max(0, Math.min(TIME.steps - 1, i));
    const tn = tNorm(state.timeIdx);
    Fields.setTime(tn);
    Particles.setTime(tn);
    Markers.setTime(state.timeIdx);   // platforms move along their REAL fixes
    // Honest-semantics notice the first time playback crosses into the future
    const isOutlookNow = isCurrentYearView() && state.timeIdx > TIME.nowIndex;
    if (isOutlookNow && !wasOutlook && !state._outlookToastShown) {
      state._outlookToastShown = true;
      toast('Seasonal OUTLOOK — fields show the real WOA/GODAS/MODIS monthly climatology for these dates; platforms hold at their newest real fix (future positions are unknowable)', 'fa-cloud-sun');
    }
    if (state.mode === 'iso') state.isoDirty = true;
    refreshTimeUI(UI);
    refreshStats(UI);
    if (state.selected) {
      // keep the inspector honest during playback (throttled while playing)
      const now = performance.now();
      if (!state.playing || now - (state._inspAt || 0) > 400) {
        state._inspAt = now;
        renderInspector(UI, state.selected);
      }
    }
    if (!state.playing) Analysis.refresh();
    // Hazard predictions re-sync on EVERY time change (playback included) —
    // the 3D forecast rebuild is per-pentad guarded and the panel re-render is
    // throttled inside onTimeChange, so playing the year stays smooth.
    Hazard.onTimeChange();
    Advisory.onTimeChange();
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
  openAdvisories() { Advisory.renderPanel(); },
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
      hydrateProfile(inst);   // lazy live-profile fetch for Argo floats (non-blocking)
    } else {
      insp.classList.remove('open');
    }
  },
  reinspect() { if (state.selected) renderInspector(UI, state.selected); },
  refreshCounts() {
    if (!UI) return;
    UI.$('cnt-argo').textContent = Fleet.argo.length;
    UI.$('cnt-glider').textContent = Fleet.gliders.length;
    UI.$('cnt-mooring').textContent = Fleet.moorings.length;
    UI.$('cnt-ctd').textContent = Fleet.ctd.length;
  },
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
  startTour() { tour.start(); },

  // ---------------------------------------------------- TIME MACHINE
  /**
   * Switch the whole platform to a different year. Everything follows:
   * fields (T/S/currents/chl — GODAS + ESA CCI for that year), particles,
   * observation fleet (that year's archived Argo/glider/RAMA/CTD), hazard
   * predictions (field caches invalidated, observed storms of that season),
   * advisories and the timeline chrome. Passing the current wall-clock year
   * restores the live view.
   */
  async setYear(y) {
    y = +y;
    if (state.yearLoading || y === TIME.viewYear) return;
    const live = y === TIME.year;
    state.yearLoading = true;
    refreshTimeUI(UI);
    if (typeof UI.refreshYearUI === 'function') UI.refreshYearUI();  // spinner on
    const wasPlaying = state.playing;
    state.playing = false;
    try {
      // 1) fields + fleet stream in parallel (decoded year packs are cached
      //    in memory — revisiting a year is instant)
      const [, fleet] = await Promise.all([
        loadYearData(live ? null : y),
        buildFleet(live ? null : y)
      ]);
      state.year = TIME.viewYear;
      // 2) swap the fleet arrays in place (buildFleet already mutated Fleet)
      void fleet;
      // 3) GPU textures now read the new REAL atlases
      Fields.rebuildDataTextures();
      Fields.setVariable(state.varId);
      state.isoDirty = true;
      // 4) every field-derived prediction cache is stale
      invalidateFieldCaches();
      Hazard.onYearChange();
      // 5) markers rebuild from the new fleet; selection can't survive a swap
      state.selected = null;
      document.getElementById('inspector').classList.remove('open');
      Markers.rebuild();
      Markers.setTime(state.timeIdx);
      // 6) particles re-sample the new current field
      Particles.setTime(tNorm(state.timeIdx));
      Particles.setDepth(Math.max(2, state.depth));
      // 7) UI refresh — timeline chrome, stats, analysis, advisories
      actions.refreshCounts();
      refreshTimeUI(UI);
      refreshVariableUI(UI);   // legend honesty label (O₂ = climatology in archive years)
      refreshStats(UI);
      Analysis.refresh();
      Advisory.onTimeChange();
      if (typeof UI.refreshYearUI === 'function') UI.refreshYearUI();
      const mr = REAL.meta?.monthsReal;
      toast(live
        ? `Back to ${TIME.year} — live analysis + seasonal outlook`
        : Fleet.obsMissing
          ? `Year ${y} — real GODAS/ESA-CCI fields${mr && mr < 12 ? ` (${mr} months of data)` : ''} · observation archive still being staged`
          : `Year ${y} — real GODAS/ESA-CCI fields${mr && mr < 12 ? ` (${mr} months of data)` : ''} · ${Fleet.argo.length} Argo · ${Fleet.moorings.length} RAMA · ${Fleet.ctd.length} CTD from the ${y} archive`,
        'fa-clock-rotate-left');
      // Speculatively warm the neighbouring years — users browsing the time
      // machine overwhelmingly step ±1, so the next click is instant.
      if (!live) setTimeout(() => { prefetchYear(y - 1); prefetchYear(y + 1); }, 1200);
    } catch (e) {
      console.error('year switch failed:', e);
      toast(`Year ${y}: ${e.message}`, 'fa-triangle-exclamation');
    } finally {
      state.yearLoading = false;
      state.playing = wasPlaying;
      refreshTimeUI(UI);
      if (typeof UI.refreshYearUI === 'function') UI.refreshYearUI();  // spinner off
    }
  }
};

// ------------------------------------------------------- live data sync
// The app boots instantly from the shipped GDAC snapshot, then transparently
// reconciles the fleet against the live ERDDAP feed (edge-cached by the API).
async function liveSync() {
  // Live GDAC sync only makes sense for the CURRENT year's fleet — a
  // historical archive must never be polluted with today's positions.
  if (!isCurrentYearView()) return;
  try {
    const updated = await refreshFleet();
    if (!updated) { hydrateMissing(); return; }   // snapshot current — still backfill any gaps
    Markers.rebuild();
    if (state.selected) {
      // re-bind selection to the refreshed instrument object (same id)
      const again = Fleet.all.find(i => i.id === state.selected.id) || null;
      state.selected = again;
      if (again) { Markers.select(again); renderInspector(UI, again); }
      else document.getElementById('inspector').classList.remove('open');
    }
    actions.refreshCounts();
    refreshStats(UI);
    toast(`Fleet synced with live GDAC feed — ${Fleet.argo.length} Argo · ${Fleet.gliders.length} gliders · ${Fleet.moorings.length} RAMA · ${Fleet.ctd.length} CTD`, 'fa-satellite-dish');
    // floats that arrived via the slim live index have no profile / movement
    // history yet — hydrate them in the background so NO float ever sits in
    // the scene without full data (the user should never see a bare marker)
    hydrateMissing();
  } catch (e) {
    console.warn('live sync skipped:', e.message);
  }
}

// Background hydration queue: any Argo float missing a profile or drift
// trajectory gets its full record pulled from the edge-cached live API,
// a few at a time, without ever blocking the UI thread.
let _hydratingAll = false;
async function hydrateMissing() {
  if (_hydratingAll || !isCurrentYearView()) return;
  _hydratingAll = true;
  try {
    const pending = Fleet.argo.filter(f =>
      !f.noLiveProfile &&
      (f.needsHydration || !f.profile?.length || !f.trajectory || f.trajectory.length < 2));
    if (!pending.length) return;
    const CONCURRENCY = 4;
    let done = 0;
    const worker = async () => {
      while (pending.length) {
        const inst = pending.shift();
        await hydrateProfile(inst);
        done++;
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    // floats that STILL lack a usable profile after hydration (upstream data
    // too thin — the same reason the snapshot pipeline skipped them) are
    // removed: a marker with no data behind it must never sit in the scene
    const before = Fleet.argo.length;
    const drop = new Set(Fleet.argo.filter(f => !f.profile?.length).map(f => f.id));
    if (drop.size) {
      Fleet.argo = Fleet.argo.filter(f => !drop.has(f.id));
      Fleet.all = [...Fleet.argo, ...Fleet.gliders, ...Fleet.moorings, ...Fleet.ctd];
      if (state.selected && drop.has(state.selected.id)) {
        state.selected = null;
        document.getElementById('inspector').classList.remove('open');
      }
      console.info(`fleet: dropped ${drop.size}/${before} live floats with no usable upstream profile`);
    }
    if (done || drop.size) {
      Markers.rebuild();
      if (state.selected) {
        const again = Fleet.all.find(i => i.id === state.selected.id) || null;
        if (again) { state.selected = again; Markers.select(again); }
      }
      actions.refreshCounts();
    }
  } finally {
    _hydratingAll = false;
  }
}

// Lazy hydration: when the user opens an Argo float, quietly ask the live API
// for a newer cycle than the one in the snapshot; if found, swap it in.
// Also backfills the drift trajectory — a float must NEVER sit in the scene
// without movement history when the live GDAC has fixes for it.
const _hydrated = new Set();
async function hydrateProfile(inst) {
  // archived fleets are frozen history — never overwrite them with live data
  if (inst.kind !== 'argo' || !inst.wmo || !isCurrentYearView()) return;
  const thinTraj = !inst.trajectory || inst.trajectory.length < 2;
  if (_hydrated.has(inst.wmo) && !inst.needsHydration && !thinTraj) return;
  _hydrated.add(inst.wmo);
  try {
    const r = await fetch(`/api/live/profile/${inst.wmo}`);
    if (!r.ok) return;
    const p = await r.json();
    if (p && p.available === false) { inst.noLiveProfile = true; return; }
    if (!p || !p.profile || p.profile.length < 6) return;
    let changed = false;
    // 1) drift trajectory backfill — independent of profile freshness
    if (Array.isArray(p.trajectory) && p.trajectory.length > (inst.trajectory?.length || 0)) {
      inst.trajectory = p.trajectory.map(q => ({ lon: q.lon, lat: q.lat, cycle: q.cycle, time: q.time }));
      refreshFixes(inst);                      // playback interpolation stays real
      Markers.applyTimeTo(inst, state.timeIdx);
      changed = true;
    }
    // 2) profile swap only when the live cycle is genuinely newer
    const newer = inst.needsHydration || !inst.profile?.length ||
      p.cycle > (inst.cycle || 0) || new Date(p.time) > inst.time;
    inst.needsHydration = false;
    if (newer) {
      inst.cycle = p.cycle;
      inst.time = new Date(p.time);
      inst.profile = p.profile;
      inst.maxDepth = p.profile[p.profile.length - 1].d;
      if (p.lat !== undefined && p.lon !== undefined) { inst.lat = p.lat; inst.lon = p.lon; }
      inst.dataMode = p.dataMode || inst.dataMode;
      changed = true;
    }
    if (changed && state.selected === inst) {
      Markers.select(inst);        // redraw drop-line + refreshed drift track in 3D
      renderInspector(UI, inst);
      if (newer) toast(`WMO ${inst.wmo} — newer cycle ${p.cycle} pulled from the live GDAC`, 'fa-rotate');
    }
  } catch { /* offline / feed down — snapshot remains authoritative */ }
}

/** Restore a shared view from the URL hash (#v=temp&m=slice&d=120&t=31&…) */
function restoreFromHash() {
  if (!location.hash || location.hash.length < 3) return false;
  try {
    const p = new URLSearchParams(location.hash.slice(1));
    if (p.has('y')) {
      const y = +p.get('y');
      if (y && y !== TIME.year) actions.setYear(y);   // async — fields swap in when loaded
    }
    if (p.get('a') === '1') actions.toggleAnomaly();
    if (p.has('v') && VAR_INDEX[p.get('v')] !== undefined) actions.setVariable(p.get('v'));
    if (p.has('p')) actions.setPalette(p.get('p'));
    if (p.has('m')) actions.setMode(p.get('m'));
    if (p.has('d')) actions.setDepth(+p.get('d'));
    if (p.has('t')) actions.setTimeIndex(+p.get('t'));
    if (p.get('hz') === '1') {           // restore an open hazard console
      actions.openHazards();
      document.getElementById('btn-hazard')?.classList.add('active');
    }
    return true;
  } catch { return false; }
}

// ------------------------------------------------------------------ boot
async function boot() {
  try {
    // All three real datasets stream IN PARALLEL — bathymetry, the packed
    // climatology atlases (int8+gzip, ~5 MB total) and the observation fleet.
    bootStatus('Streaming real data — ETOPO · WOA23 · GODAS · MODIS · Argo GDAC · RAMA…', 10);
    let loaded = 0;
    const tick = (label) => {
      loaded++;
      bootStatus(label, 10 + loaded * 10);
    };
    await Promise.all([
      Bathy.load().then(() => tick('Real bathymetry ready (ETOPO)')),
      loadRealData().then(() => tick('Real climatology atlases ready (WOA23 · GODAS · MODIS)')),
      buildFleet().then(() => tick('Real observation fleet ready (Argo · gliders · RAMA · CTD)')),
      loadYearsIndex().catch(() => [])   // time-machine year list (non-fatal)
    ]);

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

    bootStatus('Placing Argo floats, gliders, moorings, CTD casts…', 84);
    Markers.init();

    bootStatus('Loading real IBTrACS cyclone archive…', 88);
    Analysis.init(state, actions);
    await Hazard.init(state, actions);
    Advisory.init(state, actions);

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
    window.VARUNA = { state, actions, UI, Scene, Hazard, Advisory, Fields };
    window.__scene = Scene;
    window.__hazard = Hazard;

    bootStatus('Ready.', 100);
    setTimeout(() => {
      document.getElementById('boot-screen').classList.add('hidden');
      document.getElementById('app').removeAttribute('aria-hidden');
      toast('Press play to run the annual monsoon cycle · G for the guided tour', 'fa-water');
    }, 450);

    // background live sync — never blocks first paint; refresh every 15 min
    setTimeout(liveSync, 2500);
    setInterval(liveSync, 15 * 60 * 1000);
    // time-machine index re-poll — the archive pipeline publishes years
    // incrementally, so "staging…" entries in the year menu become clickable
    // without a page reload. Cheap (one tiny JSON) and non-fatal.
    setInterval(() => loadYearsIndex('/static/data/real', true).catch(() => {}),
                2 * 60 * 1000);
    // archive-fleet self-heal: if the user is IN an archive year whose
    // observation file wasn't staged yet (fields-only view), keep retrying —
    // the moment the pipeline publishes it, the floats/moorings/CTDs appear
    // on the map without any user action.
    setInterval(async () => {
      if (isCurrentYearView() || !Fleet.obsMissing || state.yearLoading) return;
      const y = TIME.viewYear;
      const before = Fleet.all.length;
      try {
        const fleet = await buildFleet(y);
        if (TIME.viewYear !== y || state.yearLoading) return;
        // render every progressive update (Argo lands first, then moorings,
        // CTDs, gliders as the pipeline publishes them component by component)
        if (Fleet.all.length !== before) {
          Markers.rebuild();
          Markers.setTime(state.timeIdx);
          actions.refreshCounts();
          refreshStats(UI);
        }
        if (!fleet.obsMissing && Fleet.all.length)
          toast(`${y} observation archive complete — ${Fleet.argo.length} Argo · ${Fleet.moorings.length} RAMA · ${Fleet.ctd.length} CTD on the map`, 'fa-satellite-dish');
      } catch { /* still staging — try again next tick */ }
    }, 45 * 1000);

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
    // marker engine: screen-space pick — click a glyph to select its platform
    const hit = Markers.pickScreen(e.clientX, e.clientY);
    if (hit?.inst) actions.selectInstrument(hit.inst);
  });

  const plane = new THREE.Plane();
  const hit = new THREE.Vector3();
  let probeTick = 0;
  canvas.addEventListener('pointermove', e => {
    if (++probeTick % 2) return;
    // marker engine: hover tooltip + cursor (pure 2D math, no raycast).
    // Stands down while an analysis drawing tool owns the clicks.
    const over = Analysis.mode ? Markers.hover(-999, -999) : Markers.hover(e.clientX, e.clientY);
    canvas.style.cursor = over ? 'pointer' : 'default';
    if (over || (state.mode !== 'slice' && state.mode !== 'volume')) { probe.style.display = 'none'; return; }
    mouse.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    ray.setFromCamera(mouse, Scene.camera);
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
  canvas.addEventListener('pointerleave', () => { probe.style.display = 'none'; Markers.hover(-999, -999); });
}

// ------------------------------------------------------------------ loop
let statsTick = 0;
let lastAz = null;            // null, not NaN: every comparison against NaN is
let roseAngle = 0;            // false, which wedged the update gate shut forever
let compassRose = null;
function animate() {
  if (!compassRose) compassRose = document.getElementById('compass-rose');
  requestAnimationFrame(animate);
  const dtRaw = Scene.clock.getDelta();
  const dt = Math.min(dtRaw, 0.05);          // physics/visual updates stay stable
  const elapsed = Scene.clock.elapsedTime;

  // annual playback — ~3.2 pentads/s at 1× (≈ 23 s for the full year).
  // Uses the RAW wall-clock delta so playback speed is honest even when the
  // render loop is slow (heavy scene / weak GPU): time never lags the clock.
  // Multiple pentads can be consumed per frame; the visible field always
  // lands on the final pentad of the batch (single GPU uniform update).
  if (state.playing) {
    state.playAcc += Math.min(dtRaw, 1.0) * state.playSpeed * 3.2;
    let steps = Math.floor(state.playAcc);
    if (steps > 0) {
      state.playAcc -= steps;
      let next = state.timeIdx + steps;
      if (next > TIME.steps - 1) {
        if (state.loop) next = next % TIME.steps;
        else { next = TIME.steps - 1; state.playing = false; refreshTimeUI(UI); }
      }
      actions.setTimeIndex(next);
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
