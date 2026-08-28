// ============================================================================
// VARUNA — Guided demo tour: the 10-step SIH judge flow
// ============================================================================
import { Fleet } from './instruments.js';
import { toast } from './ui.js';

export function createTour(state, actions) {
  const steps = [
    {
      title: 'The Indian Ocean in 3D',
      text: 'Full INCOIS domain on <b>real ETOPO bathymetry</b>. <b>Drag to orbit.</b>',
      pos: 'center',
      action: () => { actions.resetView(); actions.setMode('slice'); actions.setVariable('temp'); actions.setDepth(2); }
    },
    {
      title: 'A living model field',
      text: '<b>Model sea temperature</b>, GPU-rendered. Late July: cold <b>Somali upwelling</b> against the warm pool.',
      pos: 'left',
      action: () => { actions.setVariable('temp'); actions.setDepth(2); actions.setTimeIndex(41); actions.flyTo(60, 8, 46); }
    },
    {
      title: 'Descend the water column',
      text: 'Diving to <b>120 m — the thermocline</b>. The warm surface layer vanishes.',
      pos: 'left',
      action: () => { actions.animateDepth(120); }
    },
    {
      title: 'Vertical section',
      text: 'The ocean sliced along 9°N: mixed layer, thermocline, cold deep water — all at once.',
      pos: 'left',
      action: () => { actions.setMode('section'); actions.setSection('somali'); actions.flyTo(62, 9, 55, 1600); }
    },
    {
      title: 'Isosurfaces',
      text: 'The <b>20 °C isosurface</b> — thermocline topography. Bumps = eddies. Try the slider.',
      pos: 'left',
      action: () => { actions.setMode('iso'); actions.setIsoValue(20); actions.flyTo(75, 5, 70, 1600); }
    },
    {
      title: 'Currents in motion',
      text: 'Particles ride the <b>model velocity field</b> — Somali Current, Great Whirl. Toggle streamlines &amp; arrows in the rail.',
      pos: 'left',
      action: () => { actions.setMode('slice'); actions.setVariable('speed'); actions.animateDepth(15); actions.flyTo(55, 5, 48, 1600); actions.setLayer('particles', true); actions.setLayer('streamlines', true); }
    },
    {
      title: 'The observing fleet',
      text: 'Real instruments: orange <b>Argo</b>, yellow <b>gliders</b>, violet <b>RAMA moorings</b> — model + observations in one scene.',
      pos: 'left',
      action: () => { actions.setVariable('temp'); actions.resetView(); actions.setLayer('argo', true); actions.setLayer('glider', true); actions.setLayer('mooring', true); actions.setLayer('streamlines', false); }
    },
    {
      title: 'Click a float',
      text: 'Argo <b>' + (Fleet.argo[6]?.wmo || '2903756') + '</b>: its 0–2000 m path and real <b>T &amp; S profiles</b> in the inspector.',
      pos: 'left',
      action: () => {
        const f = Fleet.argo[6] || Fleet.argo[0];
        actions.selectInstrument(f, true);
        state.inspTab = 'profile';
      }
    },
    {
      title: 'Observation vs model',
      text: '<b>“vs Model”</b> overlays float vs model column: <b>RMSE, bias, O−B</b> — instant validation.',
      pos: 'left',
      action: () => {
        state.inspTab = 'compare';
        if (state.selected) actions.reinspect();
      }
    },
    {
      title: 'Analysis tools',
      text: '<b>Point</b> (<span class="kbd">P</span>) · <b>Transect</b> (<span class="kbd">T</span>) · <b>Area</b> (<span class="kbd">R</span>) — click the map to interrogate anything. All export to CSV.',
      pos: 'left',
      action: () => { actions.selectInstrument(null); actions.setMode('slice'); actions.resetView(); }
    },
    {
      title: 'Hazards &amp; prediction',
      text: '<span class="kbd">H</span>: <b>cyclone formation probability</b>, +120 h track &amp; surge, plus heat / bleaching / HAB advisories — all backtested on real storms.',
      pos: 'left',
      action: () => { actions.openHazards(); document.getElementById('btn-hazard')?.classList.add('active'); actions.flyTo(88, 12, 60, 1600); }
    },
    {
      title: 'Play the year',
      text: '<b>Play</b> runs all 73 pentads — monsoon reversal, Great Whirl, Wyrtki jets. Keys: <span class="kbd">1–5</span> variables · <span class="kbd">A</span> anomaly.',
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
