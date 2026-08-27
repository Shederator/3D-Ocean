// ============================================================================
// VARUNA — Guided demo tour: the 10-step SIH judge flow
// ============================================================================
import { Fleet } from './instruments.js';
import { toast } from './ui.js';

export function createTour(state, actions) {
  const steps = [
    {
      title: 'The Indian Ocean, in true 3D',
      text: 'This is the full INCOIS model domain — <b>38–112°E, 28°S–30°N</b> — built on a <b>real ETOPO bathymetry grid</b>. India, the Arabian Sea, Bay of Bengal, ridges and trenches are all to scale. Drag to orbit; the seafloor is vertically exaggerated for readability.',
      pos: 'center',
      action: () => { actions.resetView(); actions.setMode('slice'); actions.setVariable('temp'); actions.setDepth(2); }
    },
    {
      title: 'A living model field',
      text: 'The coloured plane is <b>sea temperature from the numerical model</b>, evaluated on the GPU at every pixel. We have jumped to <b>late July — peak SW monsoon</b>: cold <b>Somali upwelling</b> filaments stand out against the warm pool, exactly as the summer monsoon dictates.',
      pos: 'left',
      action: () => { actions.setVariable('temp'); actions.setDepth(2); actions.setTimeIndex(41); actions.flyTo(60, 8, 46); }
    },
    {
      title: 'Descend through the water column',
      text: 'Now we dive to <b>120 m — into the thermocline</b>. Watch the field transform: the warm surface layer vanishes and sharp gradients appear. The depth navigator (left) shows which ocean zone you are in.',
      pos: 'left',
      action: () => { actions.animateDepth(120); }
    },
    {
      title: 'Ocean structure: the thermocline in 3D',
      text: 'Switching to a <b>vertical section</b> along 9°N slices the ocean like a cake: the warm mixed layer, the plunging thermocline, and the cold deep ocean below <b>1000 m</b> are all visible at once — exactly how oceanographers think.',
      pos: 'left',
      action: () => { actions.setMode('section'); actions.setSection('somali'); actions.flyTo(62, 9, 55, 1600); }
    },
    {
      title: 'Isosurfaces — the shape of temperature',
      text: 'The <b>20 °C isosurface</b> (extracted live via marching cubes) is the classic proxy for thermocline topography. Its bumps and dips reveal eddies and planetary waves. Try dragging the iso-value slider.',
      pos: 'left',
      action: () => { actions.setMode('iso'); actions.setIsoValue(20); actions.flyTo(75, 5, 70, 1600); }
    },
    {
      title: 'Currents in motion',
      text: 'Thousands of flow particles advect through the <b>model velocity field</b> — their density, speed and trail length all respond to current magnitude. The Somali Current jets along Africa, the Great Whirl spins near 8°N. Toggle <b>streamlines</b> and <b>vector arrows</b> in the Currents panel for two more views of the same field.',
      pos: 'left',
      action: () => { actions.setMode('slice'); actions.setVariable('speed'); actions.animateDepth(15); actions.flyTo(55, 5, 48, 1600); actions.setLayer('particles', true); actions.setLayer('streamlines', true); }
    },
    {
      title: 'The observing fleet',
      text: 'Every miniature platform is an <b>in-situ instrument</b>: orange <b>Argo floats</b> (capsule + antenna), yellow <b>gliders</b> (winged hull, nose along track), violet <b>RAMA moorings</b> (discus buoy). This is the fusion the problem statement demands: model + observations in one scene.',
      pos: 'left',
      action: () => { actions.setVariable('temp'); actions.resetView(); actions.setLayer('argo', true); actions.setLayer('glider', true); actions.setLayer('mooring', true); actions.setLayer('streamlines', false); }
    },
    {
      title: 'Click a float → its full story',
      text: 'We selected Argo float <b>' + (Fleet.argo[6]?.wmo || '2903756') + '</b>. The dashed line shows its 0–2000 m profiling path; dots are measurement levels. The inspector shows its <b>temperature & salinity profiles</b> — ~29 °C at surface, ~2 °C at depth.',
      pos: 'left',
      action: () => {
        const f = Fleet.argo[6] || Fleet.argo[0];
        actions.selectInstrument(f, true);
        state.inspTab = 'profile';
      }
    },
    {
      title: 'Observation vs Model diagnostics',
      text: 'The <b>“vs Model” tab</b> overlays this float\'s measured profile on the co-located model column and computes <b>RMSE, bias and O−B misfit</b> — instant validation that forecasters currently assemble by hand across multiple tools.',
      pos: 'left',
      action: () => {
        state.inspTab = 'compare';
        if (state.selected) actions.reinspect();
      }
    },
    {
      title: 'Analysis tools — interrogate anything',
      text: 'The <b>Analysis tools</b> (left rail) arm click-to-query modes: <b>Point</b> (<span class="kbd">P</span>) opens a full water-column report — profile, annual cycle, MLD, thermocline, TCHP — for any ocean point you click. <b>Transect</b> (<span class="kbd">T</span>) lets you draw a custom A→B line: the 3D curtain follows it and a 2D section chart appears. <b>Area</b> (<span class="kbd">R</span>) drags a box for regional statistics + histograms. Everything exports to <b>CSV</b>.',
      pos: 'left',
      action: () => { actions.selectInstrument(null); actions.setMode('slice'); actions.resetView(); }
    },
    {
      title: 'Hazard & Prediction console',
      text: 'Press <span class="kbd">H</span> for the <b>disaster-management view</b>: the engine reads the real ocean state at the selected timestamp and issues its own <b>cyclone formation probability</b> (calibrated on 30 years of real IBTrACS events), seeds <b>predicted systems</b> with a +120 h track, intensity, landfall &amp; surge forecast, and generates <b>marine-heatwave, bleaching, HAB, hypoxia and swell advisories</b> — every component backtested against real storms (open Verification in the panel).',
      pos: 'left',
      action: () => { actions.openHazards(); document.getElementById('btn-hazard')?.classList.add('active'); actions.flyTo(88, 12, 60, 1600); }
    },
    {
      title: 'Play the whole year',
      text: 'Press <b>play</b> and the ocean runs through <b>all 73 pentads of the climatological year</b> — the Somali Current reverses, the Great Whirl spins up and dies, Wyrtki jets fire at the transitions, blooms flare and fade. Switch variables (<span class="kbd">1–5</span>), toggle <b>Anomaly</b> (<span class="kbd">A</span>), scrub any month. <b>The full annual ocean state is now explorable.</b>',
      pos: 'center',
      action: () => {
        actions.selectInstrument(null);
        document.getElementById('hazard-panel')?.classList.remove('open');
        document.getElementById('btn-hazard')?.classList.remove('active');
        actions.setHazardMode(false);
        actions.resetView(); actions.setVariable('temp'); actions.animateDepth(5); actions.setTimeIndex(0); actions.play(true);
      }
    }
  ];

  let idx = -1;
  const overlay = document.getElementById('tour-overlay');
  const card = document.getElementById('tour-card');

  function render() {
    const s = steps[idx];
    document.getElementById('tour-count').textContent = `STEP ${idx + 1} / ${steps.length}`;
    document.getElementById('tour-dots').innerHTML = steps.map((_, i) =>
      `<span class="tour-dot ${i < idx ? 'done' : i === idx ? 'now' : ''}"></span>`).join('');
    document.getElementById('tour-title').textContent = s.title;
    document.getElementById('tour-text').innerHTML = s.text;
    document.getElementById('tour-back').style.visibility = idx === 0 ? 'hidden' : 'visible';
    document.getElementById('tour-next').innerHTML = idx === steps.length - 1
      ? 'Finish <i class="fa-solid fa-flag-checkered"></i>' : 'Next <i class="fa-solid fa-arrow-right"></i>';
    // position
    card.style.transition = 'none';
    requestAnimationFrame(() => { card.style.transition = ''; place(s.pos); });
  }
  function place(pos) {
    if (pos === 'center') {
      card.style.left = '50%'; card.style.top = 'auto'; card.style.bottom = 'calc(var(--dock-h) + 20px)';
      card.style.transform = 'translateX(-50%)';
    } else {
      card.style.left = 'calc(var(--rail-w) + var(--gutter) * 2)'; card.style.top = 'calc(var(--tb-h) + var(--gutter))'; card.style.bottom = 'auto';
      card.style.transform = 'none';
    }
  }
  function go(i) {
    idx = Math.max(0, Math.min(steps.length - 1, i));
    steps[idx].action();
    render();
  }
  function start() {
    overlay.classList.add('open');
    document.getElementById('stats-panel').classList.remove('open');
    go(0);
  }
  function stop() {
    overlay.classList.remove('open');
    idx = -1;
  }

  document.getElementById('tour-next').onclick = () => {
    if (idx >= steps.length - 1) { stop(); toast('Tour complete — explore freely!', 'fa-flag-checkered'); }
    else go(idx + 1);
  };
  document.getElementById('tour-back').onclick = () => go(idx - 1);
  document.getElementById('tour-exit').onclick = stop;

  return { start, stop, get active() { return idx >= 0; } };
}
