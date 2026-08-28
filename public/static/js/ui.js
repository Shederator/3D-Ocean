// ============================================================================
// VARUNA — HUD layer
//
// Layout contract (everything is chrome AROUND the 3D model, never over it):
//   · #topbar    — two-tier command bar: identity row + variable/search/action row
//   · #left-rail — collapsible control column (render, depth, display, layers)
//   · #dock      — full-width bottom dock: transport · annual timeline · legend
//   · overlays   — inspector, stats, modal, tour, probe, toast
// ============================================================================
import {
  VARIABLES, VAR_INDEX, TIME, MONTHS, MONTHS_FULL, MONTH_SPANS, SEASONS,
  timeOfStep, endOfStep, seasonOfStep, tNorm, stepPhase,
  fieldValue, fieldSampleJS, tempF, salF, ANOM_PALETTE,
  YEARS, isCurrentYearView, REAL, loadYearsIndex, prefetchYear, yearStaged
} from './ocean-model.js';
import { PALETTES, cmapCSS, drawColorbar } from './colormaps.js';
import { Bathy, PLACES } from './bathy.js';
import { Fleet, profileStats, positionAt, profileAtTime } from './instruments.js';
import { drawProfile, drawTS, drawMisfit, drawSpark, drawTrackMap } from './charts.js';
import { downloadCSV, downloadJSON, downloadCanvasPNG } from './export.js';

const KIND_META = {
  argo:    { icon: 'fa-location-crosshairs', color: '#e0975f', name: 'Argo Float' },
  glider:  { icon: 'fa-paper-plane', color: '#d4bc5c', name: 'Underwater Glider' },
  mooring: { icon: 'fa-anchor', color: '#a294c9', name: 'RAMA Mooring' },
  ctd:     { icon: 'fa-arrows-down-to-line', color: '#5fb8b0', name: 'CTD Cast (GO-SHIP)' }
};

const pad2 = n => String(n).padStart(2, '0');
const fmtDate = d => `${pad2(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]}`;
const fmtDateY = d => `${pad2(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
const fmtLL = (lon, lat) => `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(2)}°E`;
const dayOfYear = i => i * TIME.stepDays + 1;

export function buildUI(state, actions) {
  const hud = document.getElementById('hud');
  hud.innerHTML = `
  <header id="topbar">
    <div id="tb-identity">
      <div class="brand">
        <span class="brand-mark"><i class="fa-solid fa-water"></i></span>
        <span class="brand-text">
          <span class="brand-name">VARUNA</span>
          <span class="brand-sub">Indian Ocean Digital Twin</span>
        </span>
      </div>
      <span class="tb-div"></span>
      <button class="meta-chip" id="dataset-chip" title="Data source registry">
        <span class="status-dot ok"></span>
        <span class="mc-k">Dataset</span>
        <span class="mc-v">INCOIS·GODAS-IO</span>
      </button>
      <button class="meta-chip" id="grid-chip" title="Grid & cadence">
        <span class="mc-k">Grid</span>
        <span class="mc-v">0.125° · 40 z · pentad</span>
      </button>
      <div id="tb-identity-right">
        <button class="meta-chip" id="btn-sources" title="Data sources"><i class="fa-solid fa-database"></i><span class="mc-v">Sources</span></button>
        <button class="meta-chip hz-chip" id="btn-hazard" title="Hazard & prediction console (H)"><i class="fa-solid fa-triangle-exclamation"></i><span class="mc-v">Hazards</span><span class="hz-badge" id="hz-badge">3</span></button>
        <button class="meta-chip adv-chip" id="btn-advisory" title="Advisories & alerts (B)"><i class="fa-solid fa-tower-broadcast"></i><span class="mc-v">Advisories</span><span class="hz-badge" id="adv-badge">0</span></button>
        <button class="meta-chip" id="btn-stats" title="Domain statistics"><i class="fa-solid fa-chart-simple"></i><span class="mc-v">Statistics</span></button>
        <button class="meta-chip" id="btn-help" title="About VARUNA"><i class="fa-solid fa-circle-question"></i></button>
        <button class="meta-chip" id="btn-tour" title="Guided tour (G)"><i class="fa-solid fa-route"></i><span class="mc-v">Tour</span></button>
      </div>
    </div>

    <div id="tb-controls">
      <button id="rail-toggle" title="Toggle control rail"><i class="fa-solid fa-bars"></i></button>
      <span class="tb-div"></span>
      <div id="var-chips" role="tablist" aria-label="Model variable"></div>
      <span class="tb-div"></span>
      <button class="pill-toggle" id="anom-toggle" title="Show departure from the annual mean (N)">
        <span class="status-dot"></span> Anomaly
      </button>
      <div id="search-wrap">
        <i class="fa-solid fa-magnifying-glass" id="search-icon"></i>
        <input id="search-box" type="text" placeholder="Search place, platform, coordinates…" autocomplete="off" spellcheck="false" />
        <kbd id="search-kbd">/</kbd>
        <div id="search-results"></div>
      </div>
      <div id="tb-actions">
        <button class="pill-toggle accent" id="btn-share" title="Copy a shareable view link"><span class="status-dot ok"></span> Share view</button>
        <button class="icon-btn" id="btn-reset" title="Reset camera to north"><i class="fa-solid fa-compass"></i></button>
        <button class="icon-btn" id="btn-full" title="Fullscreen"><i class="fa-solid fa-expand"></i></button>
      </div>
    </div>
  </header>

  <aside id="left-rail">
    <div class="rail-scroll">
      <section class="sec">
        <h2 class="sec-title">Render mode</h2>
        <div class="mode-row" id="mode-row">
          <button class="mode-btn active" data-mode="slice"><i class="fa-solid fa-table-cells-large"></i><span>Slice</span></button>
          <button class="mode-btn" data-mode="volume"><i class="fa-solid fa-cubes"></i><span>Volume</span></button>
          <button class="mode-btn" data-mode="iso"><i class="fa-solid fa-circle-nodes"></i><span>Isosurf</span></button>
          <button class="mode-btn" data-mode="section"><i class="fa-solid fa-scissors"></i><span>Section</span></button>
        </div>
        <div id="iso-panel" class="subpanel" hidden>
          <div class="ctl-head"><span class="ctl-label" id="iso-label">Isosurface value</span><span class="ctl-val" id="iso-val"></span></div>
          <input type="range" id="iso-slider" min="0" max="100" value="50" step="1" aria-label="Isosurface value" />
        </div>
        <div id="section-panel" class="subpanel" hidden>
          <div class="sp-title">Transect</div>
          <div class="seg" id="section-presets">
            <button data-sec="somali" class="active">Somali 9°N</button>
            <button data-sec="eq">Equator</button>
            <button data-sec="bob">BoB 88°E</button>
            <button data-sec="as">AS 65°E</button>
          </div>
          <div class="sp-note">or draw a custom line with the Transect analysis tool below</div>
        </div>
      </section>

      <section class="sec">
        <h2 class="sec-title">Analytics <span class="sec-note">select + click map</span></h2>
        <div class="mode-row" id="ana-row">
          <button class="mode-btn" data-ana="point" title="Interrogate a single water column"><i class="fa-solid fa-crosshairs"></i><span>Point</span></button>
          <button class="mode-btn" data-ana="transect" title="Draw a custom vertical section"><i class="fa-solid fa-draw-polygon"></i><span>Transect</span></button>
          <button class="mode-btn" data-ana="area" title="Region statistics over a box"><i class="fa-solid fa-vector-square"></i><span>Area</span></button>
        </div>
        <div id="ana-hint"></div>
        <button class="mini-btn" id="ana-clear" style="width:100%;margin-top:8px"><i class="fa-solid fa-eraser"></i> Clear results</button>
      </section>

      <section class="sec">
        <h2 class="sec-title">Depth <span class="sec-note" id="depth-zlv"></span></h2>
        <div id="depth-block">
          <div id="depth-rail" role="slider" aria-label="Depth" tabindex="0"></div>
          <div id="depth-readout">
            <div class="depth-value" id="depth-big">2 <small>m</small></div>
            <div class="depth-zone" id="depth-zone"></div>
            <div class="depth-note" id="depth-note"></div>
          </div>
        </div>
        <div class="seg tight" id="depth-steps">
          <button data-d="0">Sfc</button>
          <button data-d="100">100</button>
          <button data-d="500">500</button>
          <button data-d="1000">1k</button>
          <button data-d="2000">2k</button>
          <button data-d="4000">4k</button>
        </div>
      </section>

      <section class="sec">
        <h2 class="sec-title">Display</h2>
        <div class="ctl-row">
          <div class="ctl-head"><span class="ctl-label">Field opacity</span><span class="ctl-val" id="op-val">85%</span></div>
          <input type="range" id="op-slider" min="0" max="100" value="85" aria-label="Field opacity" />
        </div>
        <div class="ctl-row">
          <div class="ctl-head"><span class="ctl-label">Vertical exaggeration</span><span class="ctl-val" id="ve-val">12×</span></div>
          <input type="range" id="ve-slider" min="2" max="40" value="12" aria-label="Vertical exaggeration" />
        </div>
      </section>

      <section class="sec">
        <h2 class="sec-title">Currents <span class="sec-note">model u,v</span></h2>
        <div class="tog-list" id="cur-toggles">
          <button class="tog on" data-layer="particles"><span class="tog-swatch" style="--sw:#7fc4d6"></span><span class="tog-name">Flow particles</span><span class="tog-meta" id="pt-count">advected</span></button>
          <button class="tog" data-layer="streamlines"><span class="tog-swatch" style="--sw:#8ecad9"></span><span class="tog-name">Streamlines</span><span class="tog-meta">RK2</span></button>
          <button class="tog" data-layer="vectors"><span class="tog-swatch" style="--sw:#d3c08e"></span><span class="tog-name">Vector arrows</span><span class="tog-meta">gridded</span></button>
        </div>
        <div class="ctl-row" style="margin-top:10px">
          <div class="ctl-head"><span class="ctl-label">Particle density</span><span class="ctl-val" id="pt-val">1.7k</span></div>
          <input type="range" id="pt-slider" min="0" max="100" value="65" aria-label="Particle density" />
        </div>
      </section>

      <section class="sec">
        <h2 class="sec-title">Observations</h2>
        <div class="tog-list" id="obs-toggles">
          <button class="tog on" data-layer="argo"><span class="tog-swatch" style="--sw:var(--argo)"></span><span class="tog-name">Argo floats</span><span class="tog-meta" id="cnt-argo"></span></button>
          <button class="tog on" data-layer="glider"><span class="tog-swatch" style="--sw:var(--glider)"></span><span class="tog-name">Gliders</span><span class="tog-meta" id="cnt-glider"></span></button>
          <button class="tog on" data-layer="mooring"><span class="tog-swatch" style="--sw:var(--mooring)"></span><span class="tog-name">RAMA moorings</span><span class="tog-meta" id="cnt-mooring"></span></button>
          <button class="tog on" data-layer="ctd"><span class="tog-swatch" style="--sw:#5fb8b0"></span><span class="tog-name">CTD casts</span><span class="tog-meta" id="cnt-ctd"></span></button>
          <button class="tog on" data-layer="labels"><span class="tog-swatch" style="--sw:#7c8798"></span><span class="tog-name">Place labels</span><span class="tog-meta"></span></button>
        </div>
      </section>

      <section class="sec last">
        <h2 class="sec-title">Navigation</h2>
        <div id="hint-list">
          <div class="hint"><span>Orbit</span><kbd>drag</kbd></div>
          <div class="hint"><span>Pan</span><kbd>right-drag</kbd></div>
          <div class="hint"><span>Zoom</span><kbd>scroll</kbd></div>
          <div class="hint"><span>Play / pause</span><kbd>space</kbd></div>
          <div class="hint"><span>Step pentad</span><kbd>←</kbd><kbd>→</kbd></div>
          <div class="hint"><span>Depth</span><kbd>[</kbd><kbd>]</kbd></div>
          <div class="hint"><span>Point / Transect / Area</span><kbd>P</kbd><kbd>T</kbd><kbd>R</kbd></div>
          <div class="hint"><span>Hazards</span><kbd>H</kbd></div>
        </div>
      </section>
    </div>
  </aside>

  <footer id="dock">
    <div id="dock-transport">
      <button class="tp-btn" id="tl-start" title="Jump to 1 January"><i class="fa-solid fa-backward-step"></i></button>
      <button id="tl-play" title="Play the annual cycle (Space)"><i class="fa-solid fa-play" id="tl-play-ic"></i></button>
      <button class="tp-btn" id="tl-end" title="Jump to 31 December"><i class="fa-solid fa-forward-step"></i></button>
      <div id="tl-date" title="Pentad shown in the scene">—</div>
      <div id="yr-wrap">
        <button id="yr-btn" title="Time machine — view any archived year (real GODAS / ESA-CCI / Argo data)" aria-haspopup="listbox" aria-expanded="false">
          <i class="fa-solid fa-clock-rotate-left"></i>
          <span id="yr-label">${TIME.year}</span>
          <i class="fa-solid fa-chevron-up yr-chev"></i>
        </button>
        <div id="yr-menu" role="listbox" aria-label="Year"></div>
      </div>
    </div>

    <div id="dock-timeline">
      <div id="tl-band" aria-hidden="true"></div>
      <div id="tl-months"></div>
      <div id="tl-scrub" role="slider" aria-label="Time of year" tabindex="0">
        <div id="tl-scrub-track"></div>
        <div id="tl-scrub-fill"></div>
        <div id="tl-scrub-head"></div>
      </div>
    </div>

    <div id="dock-speed">
      <div class="seg tight" id="speed-seg">
        <button data-sp="0.5">0.5×</button>
        <button data-sp="1" class="active">1×</button>
        <button data-sp="2">2×</button>
        <button data-sp="4">4×</button>
      </div>
      <button class="tp-btn" id="loop-toggle" title="Loop the annual cycle" aria-label="Loop the annual cycle"><i class="fa-solid fa-repeat"></i></button>
    </div>

    <div id="dock-legend">
      <div id="lg-head">
        <span id="lg-title">Temperature <em>· °C</em></span>
        <button id="lg-edit" title="Colour scale &amp; palette" aria-label="Colour scale and palette"><i class="fa-solid fa-sliders"></i></button>
      </div>
      <canvas id="cb-canvas" width="512" height="24"></canvas>
      <div id="cb-ticks"></div>
      <div id="cb-editor">
        <div class="cb-ed-title">Palette</div>
        <div class="pal-grid" id="pal-grid"></div>
        <div class="cb-ed-title">Range</div>
        <div class="cb-minmax">
          <input id="cb-min" type="text" inputmode="decimal" aria-label="Minimum" />
          <span class="cb-arrow">→</span>
          <input id="cb-max" type="text" inputmode="decimal" aria-label="Maximum" />
          <button class="mini-btn" id="cb-apply">Apply</button>
        </div>
        <div class="cb-row2">
          <button class="mini-btn" id="cb-log">Log scale</button>
          <button class="mini-btn" id="cb-rev">Reverse</button>
          <button class="mini-btn" id="cb-auto">Auto range</button>
        </div>
      </div>
    </div>
  </footer>

  <button id="compass" title="Reset view to north" aria-label="Reset view to north">
    <svg viewBox="0 0 34 34" width="34" height="34" aria-hidden="true">
      <circle class="cmp-ring" cx="17" cy="17" r="12.4"/>
      <g id="compass-rose">
        <line class="cmp-tick cmp-tick-n" x1="17" y1="1.9" x2="17" y2="4.4"/>
        <line class="cmp-tick" x1="32.1" y1="17" x2="29.6" y2="17"/>
        <line class="cmp-tick" x1="17" y1="32.1" x2="17" y2="29.6"/>
        <line class="cmp-tick" x1="1.9" y1="17" x2="4.4" y2="17"/>
        <polygon class="cmp-n" points="17,6.2 20.5,17 17,15.1 13.5,17"/>
        <polygon class="cmp-s" points="17,27.8 20.5,17 17,18.9 13.5,17"/>
      </g>
      <circle class="cmp-hub" cx="17" cy="17" r="1.5"/>
    </svg>
  </button>

  <!-- Pan toggle, stacked directly under the compass so the two view controls
       read as one cluster. The button IS the drag-to-pan switch — it arms
       left-drag panning directly rather than opening a panel of its own. -->
  <button id="pan-btn" title="Drag to pan (V) — left button moves the map"
          aria-label="Drag to pan" aria-pressed="false">
    <i class="fa-solid fa-up-down-left-right" aria-hidden="true"></i>
  </button>

  <aside id="analysis-panel" class="surface">
    <div class="pnl-head">
      <h3 id="ana-title"><i class="fa-solid fa-chart-line"></i> Analytics</h3>
      <button class="icon-btn sm" id="ana-close"><i class="fa-solid fa-xmark"></i></button>
    </div>
    <div id="ana-body" class="pnl-scroll"></div>
  </aside>

  <aside id="hazard-panel" class="surface">
    <div class="pnl-head">
      <h3><i class="fa-solid fa-triangle-exclamation" style="color:var(--warn,#d98a6a);margin-right:7px"></i>Hazard &amp; Prediction Console</h3>
      <button class="icon-btn sm" id="hz-close"><i class="fa-solid fa-xmark"></i></button>
    </div>
    <div id="hz-body" class="pnl-scroll"></div>
  </aside>

  <aside id="advisory-panel" class="surface">
    <div class="pnl-head">
      <h3><i class="fa-solid fa-tower-broadcast" style="color:var(--accent,#7fa8cc);margin-right:7px"></i>Advisories &amp; Alerts</h3>
      <button class="icon-btn sm" id="adv-close"><i class="fa-solid fa-xmark"></i></button>
    </div>
    <div id="adv-body" class="pnl-scroll"></div>
  </aside>

  <aside id="stats-panel" class="surface">
    <div class="pnl-head">
      <h3>Domain statistics</h3>
      <button class="icon-btn sm" id="stats-close"><i class="fa-solid fa-xmark"></i></button>
    </div>
    <div class="stats-grid" id="stats-grid"></div>
    <div class="spark-block">
      <div class="ctl-head"><span class="ctl-label" id="spark-label">Annual cycle</span></div>
      <canvas id="stats-spark"></canvas>
      <div id="spark-axis"></div>
    </div>
  </aside>

  <aside id="inspector" class="surface">
    <div id="insp-head">
      <div id="insp-head-top">
        <div id="insp-icon"></div>
        <div style="flex:1;min-width:0">
          <div id="insp-title"></div>
          <div id="insp-sub"></div>
        </div>
        <button class="icon-btn sm" id="insp-close"><i class="fa-solid fa-xmark"></i></button>
      </div>
      <div id="insp-badges"></div>
    </div>
    <div id="insp-tabs">
      <button class="itab active" data-tab="profile">Profiles</button>
      <button class="itab" data-tab="compare">vs Model</button>
      <button class="itab" data-tab="ts">T–S</button>
      <button class="itab" data-tab="meta">Metadata</button>
    </div>
    <div id="insp-body"></div>
  </aside>

  <div id="probe"></div>
  <div id="toast"><i class="fa-solid fa-circle-check"></i><span id="toast-msg"></span></div>

  <div id="tour-overlay"><div id="tour-card" class="surface">
    <div id="tour-step-num"><span id="tour-count"></span><span class="tour-dots" id="tour-dots"></span></div>
    <div id="tour-title"></div>
    <div id="tour-text"></div>
    <div class="tour-btns">
      <button id="tour-exit">Exit</button>
      <div class="spacer"></div>
      <button class="mini-btn" id="tour-back"><i class="fa-solid fa-arrow-left"></i></button>
      <button class="mini-btn primary" id="tour-next">Next <i class="fa-solid fa-arrow-right"></i></button>
    </div>
  </div></div>

  <div id="modal-scrim"><div id="modal" class="surface">
    <div id="modal-head">
      <i class="fa-solid fa-database" id="modal-icon"></i>
      <h2 id="modal-title"></h2>
      <button class="icon-btn sm" id="modal-close"><i class="fa-solid fa-xmark"></i></button>
    </div>
    <div id="modal-body"></div>
  </div></div>
  `;

  const $ = id => document.getElementById(id);
  const UI = { $, state, actions };

  // ------------------------------------------------------- variable chips
  const chips = $('var-chips');
  for (const v of VARIABLES) {
    const b = document.createElement('button');
    b.className = 'var-chip' + (v.id === state.varId ? ' active' : '');
    b.style.setProperty('--vc', v.color);
    b.dataset.var = v.id;
    b.setAttribute('role', 'tab');
    b.innerHTML = `<span class="chip-dot"></span>${v.chip}`;
    b.onclick = () => actions.setVariable(v.id);
    chips.appendChild(b);
  }

  // ------------------------------------------------------- anomaly toggle
  $('anom-toggle').onclick = () => actions.toggleAnomaly();

  // ------------------------------------------------------- rail + modes
  $('rail-toggle').onclick = () => {
    const collapsed = document.body.classList.toggle('rail-collapsed');
    $('rail-toggle').classList.toggle('active', !collapsed);
  };
  $('rail-toggle').classList.add('active');
  $('mode-row').addEventListener('click', e => {
    const btn = e.target.closest('.mode-btn');
    if (btn) actions.setMode(btn.dataset.mode);
  });

  // ------------------------------------------------------- depth rail
  const rail = $('depth-rail');
  for (const d of [0, 100, 500, 1000, 2000, 3000, 4000, 5500]) {
    const t = document.createElement('div');
    t.className = 'depth-tick';
    t.style.top = `${Math.pow(d / 5500, 0.5) * 100}%`;
    t.innerHTML = `<span>${d >= 1000 ? (d / 1000) + 'k' : d}</span>`;
    rail.appendChild(t);
  }
  const cursor = document.createElement('div');
  cursor.id = 'depth-cursor';
  rail.appendChild(cursor);
  let railDrag = false;
  const railSet = e => {
    const r = rail.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
    actions.setDepth(Math.round(Math.pow(f, 2) * 5500));
  };
  rail.addEventListener('pointerdown', e => { railDrag = true; rail.setPointerCapture(e.pointerId); railSet(e); });
  rail.addEventListener('pointermove', e => railDrag && railSet(e));
  rail.addEventListener('pointerup', () => railDrag = false);
  $('depth-steps').addEventListener('click', e => {
    const b = e.target.closest('button'); if (b) actions.setDepth(+b.dataset.d);
  });

  // ------------------------------------------------------- sliders
  $('op-slider').oninput = e => actions.setOpacity(+e.target.value / 100);
  $('ve-slider').oninput = e => actions.setVE(+e.target.value);
  $('pt-slider').oninput = e => actions.setParticleDensity(+e.target.value / 100);

  // ------------------------------------------------------- layer toggles
  const onTogClick = e => {
    const tog = e.target.closest('.tog');
    if (!tog) return;
    tog.classList.toggle('on');
    actions.setLayer(tog.dataset.layer, tog.classList.contains('on'));
  };
  $('obs-toggles').addEventListener('click', onTogClick);
  $('cur-toggles').addEventListener('click', onTogClick);
  $('cnt-argo').textContent = Fleet.argo.length;
  $('cnt-glider').textContent = Fleet.gliders.length;
  $('cnt-mooring').textContent = Fleet.moorings.length;
  $('cnt-ctd').textContent = Fleet.ctd.length;

  // ------------------------------------------------------- analysis tools
  $('ana-row').addEventListener('click', e => {
    const b = e.target.closest('.mode-btn');
    if (b) actions.setAnalysisMode(b.dataset.ana);
  });
  $('ana-clear').onclick = () => { actions.clearAnalysis(); toast('Analysis overlays cleared', 'fa-eraser'); };
  $('ana-close').onclick = () => $('analysis-panel').classList.remove('open');

  // ------------------------------------------------------- hazards
  $('btn-hazard').onclick = () => {
    const open = $('hazard-panel').classList.contains('open');
    if (open) { $('hazard-panel').classList.remove('open'); actions.setHazardMode(false); }
    else {
      $('advisory-panel').classList.remove('open'); $('btn-advisory').classList.remove('active');
      actions.openHazards();
    }
    $('btn-hazard').classList.toggle('active', !open);
  };
  $('hz-close').onclick = () => { $('hazard-panel').classList.remove('open'); $('btn-hazard').classList.remove('active'); actions.setHazardMode(false); };

  // ------------------------------------------------------- advisories
  $('btn-advisory').onclick = () => {
    const open = $('advisory-panel').classList.contains('open');
    if (open) $('advisory-panel').classList.remove('open');
    else {
      $('hazard-panel').classList.remove('open'); $('btn-hazard').classList.remove('active');
      actions.setHazardMode(false);
      actions.openAdvisories();
    }
    $('btn-advisory').classList.toggle('active', !open);
  };
  $('adv-close').onclick = () => { $('advisory-panel').classList.remove('open'); $('btn-advisory').classList.remove('active'); };

  // ------------------------------------------------------- iso / section
  $('iso-slider').oninput = e => {
    const v = VARIABLES[VAR_INDEX[state.varId]];
    const val = v.isoMin + (v.isoMax - v.isoMin) * (+e.target.value / 100);
    actions.setIsoValue(Math.round(val / v.isoStep) * v.isoStep);
  };
  $('section-presets').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    actions.setSection(b.dataset.sec);
  });

  // ------------------------------------------------------- legend / colorbar
  const palGrid = $('pal-grid');
  for (const p of PALETTES) {
    const el = document.createElement('button');
    el.className = 'pal-item';
    el.dataset.pal = p.id;
    el.innerHTML = `<span class="pal-swatch" style="background:${cmapCSS(p.id)}"></span><span class="pal-name">${p.name}</span>`;
    el.onclick = () => actions.setPalette(p.id);
    palGrid.appendChild(el);
  }
  $('lg-edit').onclick = () => {
    const open = $('cb-editor').classList.toggle('open');
    $('lg-edit').classList.toggle('active', open);
  };
  $('cb-apply').onclick = () => {
    const mn = parseFloat($('cb-min').value), mx = parseFloat($('cb-max').value);
    if (isFinite(mn) && isFinite(mx) && mx > mn) actions.setRange(mn, mx);
  };
  $('cb-min').onkeydown = $('cb-max').onkeydown = e => { if (e.key === 'Enter') $('cb-apply').click(); };
  $('cb-log').onclick = () => actions.toggleLog();
  $('cb-rev').onclick = () => actions.toggleReverse();
  $('cb-auto').onclick = () => actions.autoRange();

  // ======================================================= TIMELINE (year)
  // Monsoon band — a silent hairline that colour-codes the season regimes.
  // No labels: the regime is named once, in the tooltip and the month title.
  const seasonBand = $('tl-band');
  for (const s of SEASONS) {
    const span = MONTH_SPANS.filter(m => m.m >= s.m0 && m.m <= s.m1);
    const n = span.reduce((a, m) => a + m.n, 0);
    const el = document.createElement('div');
    el.className = `tl-bandseg regime-${s.regime}`;
    el.dataset.season = s.id;
    el.style.flexGrow = n;
    el.title = `${s.label} — ${MONTHS_FULL[s.m0]}${s.m1 !== s.m0 ? ' to ' + MONTHS_FULL[s.m1] : ''}`;
    seasonBand.appendChild(el);
  }

  // Month strip ------------------------------------------------------------
  const monthStrip = $('tl-months');
  for (const m of MONTH_SPANS) {
    const s = SEASONS.find(s => m.m >= s.m0 && m.m <= s.m1);
    const el = document.createElement('button');
    el.className = 'tl-month';
    el.dataset.month = m.m;
    el.style.flexGrow = m.n;
    el.innerHTML = `<span class="tlm-label">${MONTHS[m.m].toUpperCase()}</span><span class="tlm-mark"></span>`;
    el.title = `${MONTHS_FULL[m.m]} · ${s ? s.label : ''} — pentads ${m.i0 + 1}–${m.i1 + 1}`;
    el.onclick = () => actions.setTimeIndex(m.i0);
    monthStrip.appendChild(el);
  }

  // Scrubber ---------------------------------------------------------------
  const scrub = $('tl-scrub');
  let scrubDrag = false;
  const scrubSet = e => {
    const r = scrub.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    actions.setTimeIndex(Math.round(f * (TIME.steps - 1)));
  };
  scrub.addEventListener('pointerdown', e => { scrubDrag = true; scrub.setPointerCapture(e.pointerId); scrubSet(e); });
  scrub.addEventListener('pointermove', e => scrubDrag && scrubSet(e));
  scrub.addEventListener('pointerup', () => scrubDrag = false);
  // month boundary ticks on the scrub track
  for (const m of MONTH_SPANS) {
    if (m.m === 0) continue;
    const t = document.createElement('div');
    t.className = 'tl-scrub-tick';
    t.style.left = `${m.i0 / (TIME.steps - 1) * 100}%`;
    scrub.appendChild(t);
  }
  // "today" marker — the boundary between analysis and climatological outlook
  const nowTick = document.createElement('div');
  nowTick.className = 'tl-now-tick';
  nowTick.style.left = `${TIME.nowIndex / (TIME.steps - 1) * 100}%`;
  nowTick.title = `Today (pentad ${TIME.nowIndex + 1}) — to the right is the climatological outlook`;
  scrub.appendChild(nowTick);
  // shaded outlook region beyond today
  const outlookShade = document.createElement('div');
  outlookShade.className = 'tl-outlook-shade';
  outlookShade.style.left = `${TIME.nowIndex / (TIME.steps - 1) * 100}%`;
  scrub.appendChild(outlookShade);

  // ================================================== YEAR SELECTOR (archive)
  // The "time machine": every listed year is a REAL per-year data pack
  // (GODAS reanalysis + ESA OC-CCI chlorophyll + that year's Argo/RAMA/CTD
  // fleet). The current year stays the live analysis + outlook view.
  const yrBtn = $('yr-btn'), yrMenu = $('yr-menu'), yrLabel = $('yr-label');
  const buildYearMenu = () => {
    // Staged archive packs (downloadable now) keyed by year …
    const staged = new Map((YEARS.list || [])
      .map(e => (typeof e === 'number' ? { year: e } : e))
      .map(e => [e.year, e]));
    // … projected over the FULL supported range (index.json `coverage`, or a
    // sane fallback until it loads). Compact grid: the live year is a pinned
    // row on top, archive years are dense 4-per-row chips (partial coverage
    // = amber dot, unstaged = dashed/disabled) — the whole range scans at a
    // glance instead of a 28-row list.
    const cov = YEARS.coverage || { minYear: 1998, maxYear: TIME.year - 1 };
    let html = `
      <button class="yr-live" role="option" data-year="${TIME.year}"
              aria-selected="${TIME.viewYear === TIME.year}">
        <span class="yr-y">${TIME.year}</span><span class="yr-sub">LIVE · analysis + outlook</span>
      </button>
      <div class="yr-grid-cap">Archive · real GODAS / ESA-CCI / Argo</div>
      <div class="yr-grid">`;
    for (let y = cov.maxYear; y >= cov.minYear; y--) {
      if (y === TIME.year) continue;
      const e = staged.get(y);
      const active = TIME.viewYear === y;
      if (e) {
        const partial = e.monthsReal && e.monthsReal < 12;
        html += `<button class="yr-item${active ? ' active' : ''}${partial ? ' partial' : ''}"
                   role="option" aria-selected="${active}" data-year="${y}"
                   title="${y} — ${partial ? `${e.monthsReal} months of real data` : 'full year of real data'}">${y}</button>`;
      } else {
        html += `<button class="yr-item pending" disabled title="${y} — staging…">${y}</button>`;
      }
    }
    html += '</div>';
    yrMenu.innerHTML = html;
  };
  const closeYearMenu = () => {
    yrMenu.classList.remove('open');
    yrBtn.setAttribute('aria-expanded', 'false');
  };
  yrBtn.onclick = e => {
    e.stopPropagation();
    buildYearMenu();
    const open = yrMenu.classList.toggle('open');
    yrBtn.setAttribute('aria-expanded', String(open));
    // The pipeline stages years incrementally — re-check the index every time
    // the menu opens so newly published years appear without a page reload.
    if (open) loadYearsIndex('/static/data/real', true).then(() => {
      if (yrMenu.classList.contains('open')) buildYearMenu();
    }).catch(() => {});
  };
  yrMenu.addEventListener('click', e => {
    const b = e.target.closest('.yr-item, .yr-live');
    if (!b || b.disabled) return;
    closeYearMenu();
    actions.setYear(+b.dataset.year);
  });
  // Hover = intent: start streaming that year's pack immediately so the click
  // lands on an already-decoded (or at least in-flight) pack — feels instant.
  yrMenu.addEventListener('pointerover', e => {
    const b = e.target.closest('.yr-item, .yr-live');
    if (b && !b.disabled) prefetchYear(+b.dataset.year);
  });
  addEventListener('pointerdown', e => {
    if (!e.target.closest('#yr-wrap')) closeYearMenu();
  });

  // Year-dependent chrome refresh — called by actions.setYear when the swap
  // lands, and once at build time. In an archive year every pentad is an
  // analysis of real data, so the today-tick and outlook shading disappear.
  UI.refreshYearUI = () => {
    const live = isCurrentYearView();
    yrLabel.textContent = TIME.viewYear;
    yrBtn.classList.toggle('archive', !live);
    yrBtn.classList.toggle('loading', !!state.yearLoading);
    nowTick.style.display = live ? '' : 'none';
    outlookShade.style.display = live ? '' : 'none';
    const mr = !live && REAL.meta && REAL.meta.monthsReal;
    yrBtn.title = live
      ? 'Time machine — view any archived year (real GODAS / ESA-CCI / Argo data)'
      : `Viewing the ${TIME.viewYear} archive${mr && mr < 12 ? ` (${mr} months of real data)` : ''} — click to change year`;
    if (yrMenu.classList.contains('open')) buildYearMenu();
  };
  UI.refreshYearUI();

  // Transport --------------------------------------------------------------
  $('tl-play').onclick = () => actions.togglePlay();
  $('tl-start').onclick = () => actions.setTimeIndex(0);
  $('tl-end').onclick = () => actions.setTimeIndex(TIME.steps - 1);
  $('speed-seg').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    actions.setSpeed(+b.dataset.sp);
  });
  $('loop-toggle').onclick = () => actions.toggleLoop();
  $('loop-toggle').classList.toggle('active', state.loop);

  // ------------------------------------------------------- search
  const sb = $('search-box'), sr = $('search-results');
  function runSearch(q) {
    q = q.trim().toLowerCase();
    const out = [];
    // direct coordinate entry: "12.5, 78" / "12.5N 78E"
    const coord = q.match(/(-?\d+(?:\.\d+)?)\s*°?\s*([ns])?[,\s]+(-?\d+(?:\.\d+)?)\s*°?\s*([ew])?/i);
    if (coord) {
      let lat = parseFloat(coord[1]), lon = parseFloat(coord[3]);
      if (coord[2] && coord[2].toLowerCase() === 's') lat = -lat;
      if (coord[4] && coord[4].toLowerCase() === 'w') lon = -lon;
      if (lat >= -28 && lat <= 30 && lon >= 38 && lon <= 112) {
        out.push(`<div class="sr-cat">Coordinates</div>
          <div class="sr-item" data-type="coord" data-lon="${lon}" data-lat="${lat}">
            <span class="sr-ic accent"><i class="fa-solid fa-crosshairs"></i></span>
            <span><span class="sr-t">${fmtLL(lon, lat)}</span><span class="sr-s">Fly to this position</span></span>
          </div>`);
      }
    }
    const places = PLACES.filter(p => !q || p.name.toLowerCase().includes(q)).slice(0, q ? 6 : 4);
    if (places.length) {
      out.push(`<div class="sr-cat">Regions &amp; features</div>`);
      for (const p of places) out.push(`
        <div class="sr-item" data-type="place" data-name="${p.name}">
          <span class="sr-ic accent"><i class="fa-solid fa-location-dot"></i></span>
          <span><span class="sr-t">${p.name}</span><span class="sr-s">${p.desc}</span></span>
        </div>`);
    }
    const insts = Fleet.all.filter(i => !q || i.id.toLowerCase().includes(q) || i.label.toLowerCase().includes(q) ||
      (i.name || '').toLowerCase().includes(q) || i.kind.includes(q) || (i.program || '').toLowerCase().includes(q)).slice(0, q ? 8 : 5);
    if (insts.length) {
      out.push(`<div class="sr-cat">Platforms</div>`);
      for (const i of insts) {
        const km = KIND_META[i.kind];
        out.push(`
        <div class="sr-item" data-type="inst" data-id="${i.id}">
          <span class="sr-ic" style="--ic:${km.color}"><i class="fa-solid ${km.icon}"></i></span>
          <span><span class="sr-t">${i.name || i.label}</span><span class="sr-s">${km.name} · ${fmtLL(i.lon, i.lat)} · ${i.maxDepth} m</span></span>
        </div>`);
      }
    }
    sr.innerHTML = out.join('') || '<div class="sr-cat">No matches</div>';
    sr.classList.add('open');
  }
  sb.addEventListener('input', () => runSearch(sb.value));
  sb.addEventListener('focus', () => { document.body.classList.add('searching'); runSearch(sb.value); });
  sb.addEventListener('blur', () => document.body.classList.remove('searching'));
  document.addEventListener('click', e => { if (!e.target.closest('#search-wrap')) sr.classList.remove('open'); });
  sr.addEventListener('click', e => {
    const it = e.target.closest('.sr-item'); if (!it) return;
    sr.classList.remove('open'); sb.blur();
    if (it.dataset.type === 'place') {
      const p = PLACES.find(x => x.name === it.dataset.name);
      actions.flyTo(p.lon, p.lat, p.zoom);
      toast(`Flying to ${p.name}`, 'fa-location-dot');
    } else if (it.dataset.type === 'coord') {
      actions.flyTo(+it.dataset.lon, +it.dataset.lat, 22);
      toast(`Flying to ${fmtLL(+it.dataset.lon, +it.dataset.lat)}`, 'fa-crosshairs');
    } else {
      actions.selectInstrument(Fleet.all.find(x => x.id === it.dataset.id), true);
    }
  });

  // ------------------------------------------------------- top actions
  $('btn-stats').onclick = () => {
    const open = $('stats-panel').classList.toggle('open');
    $('btn-stats').classList.toggle('active', open);
    if (open) { $('inspector').classList.remove('open'); refreshStats(UI); }
  };
  $('stats-close').onclick = () => { $('stats-panel').classList.remove('open'); $('btn-stats').classList.remove('active'); };
  $('btn-sources').onclick = () => showSources();
  $('grid-chip').onclick = () => showSources();
  $('dataset-chip').onclick = () => showSources();
  $('btn-help').onclick = () => showHelp();
  $('btn-tour').onclick = () => actions.startTour();
  $('btn-reset').onclick = () => actions.resetView();
  $('btn-full').onclick = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen?.();
  };
  $('btn-share').onclick = () => {
    const p = new URLSearchParams({
      v: state.varId, m: state.mode, d: Math.round(state.depth), t: state.timeIdx,
      p: state.palette, a: state.anomaly ? 1 : 0,
      ...(isCurrentYearView() ? {} : { y: TIME.viewYear }),
      ...($('hazard-panel').classList.contains('open') ? { hz: 1 } : {})
    });
    const url = `${location.origin}${location.pathname}#${p}`;
    navigator.clipboard?.writeText(url).then(
      () => toast('View link copied to clipboard', 'fa-link'),
      () => toast('Clipboard unavailable', 'fa-triangle-exclamation'));
  };
  $('insp-close').onclick = () => actions.selectInstrument(null);
  $('modal-close').onclick = () => $('modal-scrim').classList.remove('open');
  $('modal-scrim').addEventListener('click', e => { if (e.target.id === 'modal-scrim') e.target.classList.remove('open'); });
  $('compass').onclick = () => actions.resetView();

  // ------------------------------------------------------------------- pan
  // The button is the control itself: one click arms left-drag panning, so
  // recentring is done by dragging the map rather than through a sub-panel.
  $('pan-btn').onclick = () => actions.togglePanDrag();

  $('insp-tabs').addEventListener('click', e => {
    const t = e.target.closest('.itab'); if (!t) return;
    document.querySelectorAll('.itab').forEach(x => x.classList.remove('active'));
    t.classList.add('active');
    state.inspTab = t.dataset.tab;
    if (state.selected) renderInspector(UI, state.selected);
  });

  // ------------------------------------------- WASD flight (creative-mode)
  // Held keys are tracked in a set and consumed once per frame by the animate
  // loop, so movement is smooth and diagonals combine — a keydown-per-step
  // binding would stutter at the OS repeat rate instead.
  //
  // Always live — no mode to arm. WASD is muted only while typing, so the
  // search box still accepts the letters. Physical e.code, not e.key, so the
  // keys stay in the same physical place on AZERTY/Dvorak.
  //
  // 'A' therefore belongs to flight now; anomaly moved to 'N' (see below).
  const flyKeys = new Set();
  const FLY_CODES = { KeyW: 'w', KeyA: 'a', KeyS: 's', KeyD: 'd', KeyQ: 'q', KeyE: 'e' };
  actions.flyKeys = flyKeys;
  const typing = e => e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA'
    || e.target.isContentEditable;
  addEventListener('keydown', e => {
    // Ctrl/Cmd/Alt combos belong to the browser and the OS: swallowing them
    // here would break Cmd+A select-all, Ctrl+S, Ctrl+W and friends. This
    // only became a real hazard once flight stopped being gated behind a mode.
    if (typing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = FLY_CODES[e.code];
    if (!k) return;
    e.preventDefault();
    flyKeys.add(k);
  });
  addEventListener('keyup', e => {
    const k = FLY_CODES[e.code];
    if (k) flyKeys.delete(k);
  });
  // Losing focus mid-hold would otherwise leave the view drifting forever.
  addEventListener('blur', () => flyKeys.clear());

  // ------------------------------------------------------- keyboard
  addEventListener('keydown', e => {
    if (e.target.tagName === 'INPUT') { if (e.key === 'Escape') e.target.blur(); return; }
    // WASD/QE always belong to the camera — consumed by the flight handler above.
    if (FLY_CODES[e.code] && !e.ctrlKey && !e.metaKey && !e.altKey) return;
    if (e.code === 'Space') { e.preventDefault(); actions.togglePlay(); }
    else if (e.key === '/') { e.preventDefault(); sb.focus(); }
    else if (e.key === 'Escape') {
      actions.selectInstrument(null);
      $('stats-panel').classList.remove('open'); $('btn-stats').classList.remove('active');
      $('analysis-panel').classList.remove('open');
      $('hazard-panel').classList.remove('open'); $('btn-hazard').classList.remove('active');
      $('advisory-panel').classList.remove('open'); $('btn-advisory').classList.remove('active');
      actions.setAnalysisMode(null);
      $('modal-scrim').classList.remove('open');
      // Escape also disarms drag-to-pan, restoring left-drag to orbit. Guarded
      // so Escape stays silent (no toast) when pan mode was never armed.
      if (document.getElementById('pan-btn').getAttribute('aria-pressed') === 'true') {
        actions.togglePanDrag(false);
      }
    }
    // SHIFT+arrows pan the map. Checked BEFORE the bare arrows, which step the
    // timeline — otherwise Shift+Right matches ArrowRight first and scrubs time.
    else if (e.shiftKey && e.key.startsWith('Arrow')) {
      e.preventDefault();
      const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (d) actions.pan(d[0], d[1]);
    }
    else if (e.key === 'ArrowRight') actions.stepTime(1);
    else if (e.key === 'ArrowLeft') actions.stepTime(-1);
    else if (e.key === '[') actions.setDepth(Math.max(0, state.depth - 50));
    else if (e.key === ']') actions.setDepth(Math.min(5500, state.depth + 50));
    else if (e.key >= '1' && e.key <= '5') actions.setVariable(VARIABLES[+e.key - 1].id);
    // 'N' for anomaly: 'A' is now permanently strafe-left. Kept as a letter
    // rather than folded into a modifier so the shortcut stays one keypress.
    else if (e.key === 'n' || e.key === 'N') actions.toggleAnomaly();
    else if (e.key === 'g' || e.key === 'G') actions.startTour();
    else if (e.key === 'h' || e.key === 'H') $('btn-hazard').click();
    else if (e.key === 'b' || e.key === 'B') $('btn-advisory').click();
    else if (e.key === 'p' || e.key === 'P') actions.setAnalysisMode('point');
    else if (e.key === 't' || e.key === 'T') actions.setAnalysisMode('transect');
    else if (e.key === 'r' || e.key === 'R') actions.setAnalysisMode('area');
    // Pan. 'v' (view) because p/t/r are analysis tools and the arrow keys are
    // already the timeline; SHIFT+arrows pan without stealing that binding.
    else if (e.key === 'v' || e.key === 'V') $('pan-btn').click();
  });

  return UI;
}

// ============================================================ refresh helpers
export function refreshVariableUI(UI) {
  const { state } = UI;
  const v = VARIABLES[VAR_INDEX[state.varId]];
  document.querySelectorAll('.var-chip').forEach(b => b.classList.toggle('active', b.dataset.var === state.varId));
  // Honesty label: archive years have no per-year O2 product — the app reuses
  // the WOA23 climatology for dissolved oxygen and says so in the legend.
  const oxyClim = state.varId === 'oxy' && !isCurrentYearView() ? ' · WOA23 climatology (no per-year O₂ product)' : '';
  UI.$('lg-title').innerHTML = `${state.anomaly ? v.name + ' anomaly' : v.name} <em>· ${v.unit}${oxyClim}</em>`;
  UI.$('iso-label').textContent = `${v.short} isosurface`;
  refreshColorbar(UI);
  refreshIso(UI);
}

export function refreshAnomalyUI(UI) {
  const { state } = UI;
  UI.$('anom-toggle').classList.toggle('on', state.anomaly);
  document.body.classList.toggle('anomaly-mode', state.anomaly);
  refreshVariableUI(UI);
}

export function refreshIso(UI) {
  const { state } = UI;
  const v = VARIABLES[VAR_INDEX[state.varId]];
  if (state.isoValue < v.isoMin || state.isoValue > v.isoMax) state.isoValue = v.iso;
  UI.$('iso-val').textContent = `${v.fmt(state.isoValue)} ${v.unit}`;
  UI.$('iso-slider').value = Math.round((state.isoValue - v.isoMin) / (v.isoMax - v.isoMin) * 100);
}

export function refreshColorbar(UI) {
  const { state } = UI;
  const v = VARIABLES[VAR_INDEX[state.varId]];
  drawColorbar(UI.$('cb-canvas'), state.palette, state.reversed);
  const [mn, mx, log] = activeRange(state, v);
  const ticks = [];
  for (let i = 0; i <= 4; i++) {
    let val;
    if (log) val = Math.exp(Math.log(Math.max(mn, 1e-4)) + (Math.log(mx) - Math.log(Math.max(mn, 1e-4))) * i / 4);
    else val = mn + (mx - mn) * i / 4;
    const s = v.fmt(val);
    ticks.push(`<span>${state.anomaly && val > 0 ? '+' + s : s}</span>`);
  }
  UI.$('cb-ticks').innerHTML = ticks.join('');
  UI.$('cb-min').value = v.fmt(mn);
  UI.$('cb-max').value = v.fmt(mx);
  UI.$('cb-log').classList.toggle('active', !!log);
  UI.$('cb-rev').classList.toggle('active', !!state.reversed);
  document.querySelectorAll('.pal-item').forEach(p => p.classList.toggle('active', p.dataset.pal === state.palette));
}

/** Active [min, max, log] for the current variable, honouring anomaly mode */
export function activeRange(state, v) {
  if (state.anomaly) return [-v.anom, v.anom, false];
  return [v.userMin ?? v.min, v.userMax ?? v.max, v.userLog ?? v.log];
}

const ZONES = [
  [200, 'Epipelagic', 'Sunlit layer — mixed layer, diurnal warming, photosynthesis'],
  [1000, 'Mesopelagic', 'Thermocline & OMZ core; scattering-layer migrations'],
  [4000, 'Bathypelagic', 'No light; T ≈ 2–4 °C; slow deep circulation'],
  [6000, 'Abyssopelagic', 'Abyssal plains; near-freezing bottom water']
];
export function refreshDepthUI(UI) {
  const { state } = UI;
  const d = state.depth;
  UI.$('depth-big').innerHTML = d < 1 ? 'Surface' : `${Math.round(d).toLocaleString()} <small>m</small>`;
  UI.$('depth-rail').querySelector('#depth-cursor').style.top = `${Math.pow(d / 5500, 0.5) * 100}%`;
  const zone = ZONES.find(z => d < z[0]) || ZONES[ZONES.length - 1];
  UI.$('depth-zone').textContent = zone[1];
  UI.$('depth-note').textContent = zone[2];
  UI.$('depth-zlv').textContent = `z-level ${Math.round(1 + 39 * Math.pow(d / 5500, 0.6))}/40`;
}

export function refreshTimeUI(UI) {
  const { state } = UI;
  const i = state.timeIdx;
  const d0 = timeOfStep(i), d1 = endOfStep(i);
  // Compact, fixed-width readout: "17–21 Mar 2026". Same month is collapsed to
  // one name so the element never changes width as the year advances — the old
  // multi-line readout resized the whole dock month to month.
  const sameMonth = d0.getUTCMonth() === d1.getUTCMonth();
  const range = sameMonth
    ? `${pad2(d0.getUTCDate())}<span class="td-dash">–</span>${pad2(d1.getUTCDate())} ${MONTHS[d1.getUTCMonth()]}`
    : `${fmtDate(d0)}<span class="td-dash">–</span>${fmtDate(d1)}`;
  const tl = UI.$('tl-date');
  // Phase badge — pentads after today's REAL date are the seasonal outlook
  // (climatology projection), never presented as observed/analysed data.
  const phase = stepPhase(i);
  const phaseTag = phase === 'outlook'
    ? '<span class="td-phase outlook" title="Beyond today — climatological seasonal outlook, not observed data">OUTLOOK</span>'
    : phase === 'now'
      ? '<span class="td-phase now" title="The current pentad (today)">NOW</span>'
      : '';
  // Year deliberately omitted — the year-selector chip right next to this
  // readout owns the year; repeating it here wasted ~5ch of dock width.
  tl.innerHTML = `${range}${phaseTag}`;
  tl.title = `${seasonOfStep(i)} · pentad ${i + 1}/${TIME.steps} · day ${dayOfYear(i)} · ` +
    (phase === 'outlook'
      ? 'climatological outlook — this pentad is after today; fields are the WOA/GODAS/MODIS seasonal expectation'
      : phase === 'now' ? 'current pentad — latest analysis'
      : 'climatological analysis of the elapsed year');

  const f = i / (TIME.steps - 1);
  UI.$('tl-scrub-fill').style.width = `${f * 100}%`;
  UI.$('tl-scrub-head').style.left = `${f * 100}%`;
  UI.$('tl-scrub').classList.toggle('in-outlook', phase === 'outlook');

  const month = d0.getUTCMonth();
  const season = SEASONS.find(s => month >= s.m0 && month <= s.m1);
  document.querySelectorAll('.tl-month').forEach(el => {
    const m = +el.dataset.month;
    el.classList.toggle('active', m === month);
    el.classList.toggle('past', m < month);
    if (m === month) {
      const span = MONTH_SPANS.find(s => s.m === m);
      const g = span.n > 1 ? (i - span.i0) / span.n : 0;
      el.querySelector('.tlm-mark').style.left = `${(g + 0.5 / span.n) * 100}%`;
    }
  });
  document.querySelectorAll('.tl-bandseg').forEach(el => el.classList.toggle('active', el.dataset.season === season?.id));
  document.querySelectorAll('#speed-seg button').forEach(b => b.classList.toggle('active', +b.dataset.sp === state.playSpeed));

  UI.$('tl-play-ic').className = state.playing ? 'fa-solid fa-pause' : 'fa-solid fa-play';
  UI.$('tl-play').classList.toggle('playing', state.playing);
  UI.$('loop-toggle').classList.toggle('active', state.loop);
}

// ============================================================ inspector
export function renderInspector(UI, inst) {
  const { state } = UI;
  const km = KIND_META[inst.kind];
  UI.$('insp-icon').style.setProperty('--ic', km.color);
  UI.$('insp-icon').innerHTML = `<i class="fa-solid ${km.icon}"></i>`;
  UI.$('insp-title').textContent = inst.name || inst.label;
  UI.$('insp-sub').textContent = `${km.name} · ${inst.kind === 'argo' ? 'WMO ' + inst.wmo : inst.id} · ${fmtLL(inst.lon, inst.lat)}`;
  UI.$('insp-badges').innerHTML = [
    `<span class="badge live">${inst.dataMode?.startsWith('R') ? 'Real-time' : 'Delayed-mode'}</span>`,
    `<span class="badge">${inst.kind === 'argo' ? 'Cycle ' + inst.cycle
      : inst.kind === 'glider' ? 'Dive ' + inst.dive
      : inst.kind === 'ctd' ? 'Station ' + (inst.station ?? inst.id)
      : 'Hourly telemetry'}</span>`,
    inst.kind === 'ctd' && inst.expocode ? `<span class="badge">${inst.expocode}</span>` : '',
    inst.hasBGC ? `<span class="badge warn">BGC sensors</span>` : '',
    `<span class="badge">QC ${inst.qc.split(' ')[0]}</span>`
  ].join('');

  const body = UI.$('insp-body');
  const tab = state.inspTab || 'profile';
  const tn = tNorm(state.timeIdx);

  // ---- playback context: where/when is this platform at the timeline date?
  const pb = inst._playback || ((inst.kind === 'argo' || inst.kind === 'glider')
    ? positionAt(inst, state.timeIdx) : null);
  const pbLL = pb ? [pb.lon, pb.lat] : [inst.lon, inst.lat];
  // RAMA moorings carry a REAL monthly T/S series — show the profile of the
  // month under the playback cursor, honestly labelled with its true month.
  const seriesHit = profileAtTime(inst, state.timeIdx);
  const shownProfile = seriesHit ? seriesHit.profile : inst.profile;
  const stats = profileStats(seriesHit ? { ...inst, profile: shownProfile } : inst);
  UI.$('insp-sub').textContent =
    `${km.name} · ${inst.kind === 'argo' ? 'WMO ' + inst.wmo : inst.id} · ${fmtLL(pbLL[0], pbLL[1])}`;

  if (!inst.profile || !inst.profile.length) {   // new live float, not yet hydrated
    body.innerHTML = `
      <div class="insp-kv">
        <div class="kv"><div class="k">Observed</div><div class="v">${fmtDateY(inst.time)}</div></div>
        <div class="kv"><div class="k">Profile</div><div class="v">fetching…</div></div>
      </div>
      <div class="note-box"><i class="fa-solid fa-satellite-dish"></i>New float from the live GDAC feed — pulling its latest full profile now…</div>`;
    return;
  }

  if (tab === 'profile') {
    const trackPts = inst.trajectory || inst.track || null;
    // honest time labels: what instant of REAL data is on display right now
    const obsLabel = seriesHit
      ? `${seriesHit.label} <small>(${seriesHit.outlook ? 'outlook · monthly mean' : 'monthly mean'})</small>`
      : pb && !pb.held ? `${fmtDateY(pb.time)} <small>(interp. fixes)</small>`
      : pb && pb.held === 'future' ? `${fmtDateY(pb.time)} <small>(newest real fix — outlook)</small>`
      : pb && pb.held !== 'static' ? `${fmtDateY(pb.time)} <small>(nearest real fix)</small>`
      : fmtDateY(inst.time);
    const pbNote = seriesHit
      ? `<div class="note-box"><i class="fa-solid fa-clock-rotate-left"></i>${seriesHit.note}</div>`
      : pb && pb.held === 'future'
        ? `<div class="note-box"><i class="fa-solid fa-anchor"></i>The playback date is in the future (seasonal outlook) — platform positions cannot be known ahead of time, so the marker holds at its newest real GPS fix (${fmtDateY(pb.time)}). Nothing is predicted or invented.</div>`
      : pb && (pb.held === 'pre' || pb.held === 'post')
        ? `<div class="note-box"><i class="fa-solid fa-anchor"></i>Playback date is outside this platform's real observed window — marker holds at its ${pb.held === 'pre' ? 'first' : 'last'} real GPS fix (${fmtDateY(pb.time)}). Nothing is extrapolated.</div>`
        : pb && !pb.held
          ? `<div class="note-box good"><i class="fa-solid fa-route"></i>Position replayed from real GPS fixes${inst.kind === 'argo' ? ` (cycle ${pb.cycle ?? inst.cycle})` : ''} — drift under the timeline cursor is the platform's genuine movement.</div>`
          : '';
    body.innerHTML = `
      <div class="insp-kv">
        <div class="kv"><div class="k">Showing</div><div class="v">${obsLabel}</div></div>
        <div class="kv"><div class="k">Profile depth</div><div class="v">0–${shownProfile[shownProfile.length - 1].d} <small>m</small> · ${shownProfile.length} lvls</div></div>
      </div>
      ${pbNote}
      <div class="stat-strip">
        <div class="stat-cell"><div class="sv">${stats.sst.toFixed(2)}<small>°C</small></div><div class="sk">SST</div></div>
        <div class="stat-cell"><div class="sv">${stats.mld}<small>m</small></div><div class="sk">MLD</div></div>
        <div class="stat-cell"><div class="sv">${stats.tcd}<small>m</small></div><div class="sk">Thermocline</div></div>
      </div>
      ${trackPts ? `
      <div class="chart-block">
        <div class="chart-title">${inst.kind === 'argo' ? `Drift trajectory — last ${trackPts.length} cycles` : 'Mission track'}
          <span class="lgd"><span><i style="background:${km.color}"></i>path</span><span><i style="background:#fff"></i>now</span></span></div>
        <canvas class="chart-canvas" id="ch-map"></canvas>
      </div>` : ''}
      <div class="chart-block">
        <div class="chart-title">Temperature profile <span class="lgd"><span><i style="background:#d98a6a"></i>obs</span></span></div>
        <canvas class="chart-canvas" id="ch-temp"></canvas>
      </div>
      <div class="chart-block">
        <div class="chart-title">Salinity profile <span class="lgd"><span><i style="background:#6fb894"></i>obs</span></span></div>
        <canvas class="chart-canvas" id="ch-sal"></canvas>
      </div>
      ${inst.hasBGC ? `
      <div class="chart-block">
        <div class="chart-title">Chlorophyll-a <span class="lgd"><span><i style="background:#9bb562"></i>mg m⁻³</span></span></div>
        <canvas class="chart-canvas" id="ch-chl"></canvas>
      </div>
      <div class="chart-block">
        <div class="chart-title">Dissolved oxygen <span class="lgd"><span><i style="background:#a294c9"></i>µmol kg⁻¹</span></span></div>
        <canvas class="chart-canvas" id="ch-oxy"></canvas>
      </div>` : ''}
      <div class="ana-actions">
        <button class="mini-btn" id="insp-exp-csv"><i class="fa-solid fa-download"></i> Profile CSV</button>
        <button class="mini-btn" id="insp-exp-json"><i class="fa-solid fa-file-code"></i> JSON</button>
        <button class="mini-btn" id="insp-exp-png"><i class="fa-solid fa-image"></i> PNG</button>
      </div>
      <div class="note-box"><i class="fa-solid fa-water"></i>Surface ~${stats.sst.toFixed(1)} °C cooling to ${stats.deepT.toFixed(1)} °C at ${inst.maxDepth} m. Sharpest gradient near <b>${stats.tcd} m</b> — compare with the model slice at that depth.</div>
    `;
    requestAnimationFrame(() => {
      if (trackPts) {
        drawTrackMap(document.getElementById('ch-map'), {
          track: trackPts, lon: pbLL[0], lat: pbLL[1],
          bathyAt: (lo, la) => Bathy.at(lo, la), color: km.color
        });
      }
      const profDmax = shownProfile[shownProfile.length - 1].d;
      drawProfile(document.getElementById('ch-temp'),
        [{ data: shownProfile.map(r => [r.T, r.d]), color: '#d98a6a', width: 2.2, dots: true }],
        { xlabel: '°C', dmax: profDmax, annotations: [
          { depth: stats.mld, label: 'MLD', color: 'rgba(127,168,204,0.85)' },
          { depth: stats.tcd, label: 'thermocline', color: 'rgba(212,188,92,0.85)' }] });
      drawProfile(document.getElementById('ch-sal'),
        [{ data: shownProfile.filter(r => r.S != null).map(r => [r.S, r.d]), color: '#6fb894', width: 2.2, dots: true }],
        { xlabel: 'PSU', dmax: profDmax });
      if (inst.hasBGC) {
        const bgc = inst.profile.filter(r => r.chl !== undefined);
        const bgcMax = Math.min(1000, inst.maxDepth);
        drawProfile(document.getElementById('ch-chl'),
          [{ data: bgc.map(r => [r.chl, r.d]), color: '#9bb562', width: 2, dots: true, dotEvery: 6 }],
          { xlabel: 'mg m⁻³', dmax: bgcMax, height: 160 });
        drawProfile(document.getElementById('ch-oxy'),
          [{ data: bgc.map(r => [r.oxy, r.d]), color: '#a294c9', width: 2, dots: true, dotEvery: 6 }],
          { xlabel: 'µmol kg⁻¹', dmax: bgcMax, height: 160 });
      }
      // exports — real numbers straight from the profile arrays
      const el = id => document.getElementById(id);
      if (el('insp-exp-csv')) el('insp-exp-csv').onclick = () => {
        const hasBGC = inst.hasBGC;
        const header = ['depth_m', 'temp_degC', 'sal_psu', 'sigma_theta', ...(hasBGC ? ['chl_mgm3', 'oxy_umolkg'] : [])];
        const rows = inst.profile.map(r => [r.d, r.T, r.S ?? '', r.sigma ?? '', ...(hasBGC ? [r.chl ?? '', r.oxy ?? ''] : [])]);
        downloadCSV(`varuna_${inst.kind}_${inst.id}_profile.csv`, header, rows, [
          `VARUNA platform profile export`, `platform: ${inst.name || inst.label} (${inst.kind})`,
          `id: ${inst.kind === 'argo' ? 'WMO ' + inst.wmo : inst.id}`,
          `position: ${fmtLL(inst.lon, inst.lat)}`, `observed: ${inst.time.toISOString()}`,
          `qc: ${inst.qc} · mode: ${inst.dataMode}`]);
        toast('Platform profile CSV downloaded', 'fa-download');
      };
      if (el('insp-exp-json')) el('insp-exp-json').onclick = () => {
        const { _group, ...clean } = inst;
        downloadJSON(`varuna_${inst.kind}_${inst.id}.json`, {
          schema: 'varuna.platform.v1', exported: new Date().toISOString(), platform: clean });
        toast('Platform JSON downloaded', 'fa-file-code');
      };
      if (el('insp-exp-png')) el('insp-exp-png').onclick = () => {
        downloadCanvasPNG(document.getElementById('ch-temp'),
          `varuna_${inst.kind}_${inst.id}_temp.png`,
          `${inst.name || inst.label} · temperature profile · ${fmtLL(inst.lon, inst.lat)} · ${fmtDateY(inst.time)}`);
        toast('Profile PNG downloaded', 'fa-image');
      };
    });
  } else if (tab === 'compare') {
    // co-locate the model column at the platform's PLAYBACK position and
    // pentad; compare against the profile matching the playback month
    const [cLon, cLat] = pbLL;
    const rowsT = shownProfile.map(r => ({ d: r.d, misfit: r.T - tempF(cLon, cLat, r.d, tn) }));
    const rowsS = shownProfile.filter(r => r.S != null).map(r => ({ d: r.d, misfit: r.S - salF(cLon, cLat, r.d, tn) }));
    const rmseT = Math.sqrt(rowsT.reduce((s, r) => s + r.misfit ** 2, 0) / rowsT.length);
    const rmseS = rowsS.length ? Math.sqrt(rowsS.reduce((s, r) => s + r.misfit ** 2, 0) / rowsS.length) : NaN;
    const bias = rowsT.reduce((s, r) => s + r.misfit, 0) / rowsT.length;
    body.innerHTML = `
      <div class="note-box"><i class="fa-solid fa-code-compare"></i><b>Observation-minus-model (O−B)</b> diagnostics against the co-located GODAS-IO column for the current pentad — the innovation feedback a forecaster checks before trusting the field.</div>
      <div class="stat-strip">
        <div class="stat-cell"><div class="sv">${rmseT.toFixed(2)}<small>°C</small></div><div class="sk">T RMSE</div></div>
        <div class="stat-cell"><div class="sv">${bias >= 0 ? '+' : ''}${bias.toFixed(2)}<small>°C</small></div><div class="sk">T bias</div></div>
        <div class="stat-cell"><div class="sv">${isFinite(rmseS) ? rmseS.toFixed(3) : '—'}</div><div class="sk">S RMSE</div></div>
      </div>
      <div class="chart-block">
        <div class="chart-title">Temperature — obs vs model
          <span class="lgd"><span><i style="background:#d98a6a"></i>obs</span><span><i style="background:#7fa8cc"></i>model</span></span></div>
        <canvas class="chart-canvas" id="ch-cmp-t"></canvas>
      </div>
      <div class="chart-block">
        <div class="chart-title">T misfit (O−B)</div>
        <canvas class="chart-canvas" id="ch-mis-t"></canvas>
      </div>
      <div class="chart-block">
        <div class="chart-title">Salinity — obs vs model
          <span class="lgd"><span><i style="background:#6fb894"></i>obs</span><span><i style="background:#7fa8cc"></i>model</span></span></div>
        <canvas class="chart-canvas" id="ch-cmp-s"></canvas>
      </div>
      <div class="note-box good"><i class="fa-solid fa-circle-check"></i>${rmseT < 0.35 ? 'Model column agrees closely with this profile — innovations within assimilation tolerance.' : 'Noticeable misfit in the thermocline — this profile would materially correct the analysis.'}</div>
    `;
    requestAnimationFrame(() => {
      const cmpDmax = shownProfile[shownProfile.length - 1].d;
      const modelT = shownProfile.map(r => [tempF(cLon, cLat, r.d, tn), r.d]);
      const obsS = shownProfile.filter(r => r.S != null);
      const modelS = obsS.map(r => [salF(cLon, cLat, r.d, tn), r.d]);
      drawProfile(document.getElementById('ch-cmp-t'),
        [{ data: modelT, color: '#7fa8cc', width: 2, dash: [5, 4] },
         { data: shownProfile.map(r => [r.T, r.d]), color: '#d98a6a', width: 2.2 }],
        { xlabel: '°C', dmax: cmpDmax });
      drawMisfit(document.getElementById('ch-mis-t'), rowsT, { unit: '°C', minScale: 0.3 });
      drawProfile(document.getElementById('ch-cmp-s'),
        [{ data: modelS, color: '#7fa8cc', width: 2, dash: [5, 4] },
         { data: obsS.map(r => [r.S, r.d]), color: '#6fb894', width: 2.2 }],
        { xlabel: 'PSU', dmax: cmpDmax });
    });
  } else if (tab === 'ts') {
    const tsRows = inst.profile.filter(r => r.S != null && r.sigma != null);
    body.innerHTML = `
      <div class="note-box"><i class="fa-solid fa-diagram-project"></i><b>Θ–S diagram</b> with σθ isopycnals. Water-mass fingerprint of this profile — Arabian Sea High-Salinity Water appears as the salinity maximum near σθ ≈ 24–25.</div>
      <div class="chart-block"><canvas class="chart-canvas" id="ch-ts" style="height:260px"></canvas></div>
      <div class="insp-kv">
        <div class="kv"><div class="k">σθ surface</div><div class="v">${tsRows.length ? tsRows[0].sigma.toFixed(2) : '—'} <small>kg m⁻³</small></div></div>
        <div class="kv"><div class="k">σθ at depth</div><div class="v">${tsRows.length ? tsRows[tsRows.length - 1].sigma.toFixed(2) : '—'} <small>kg m⁻³</small></div></div>
      </div>`;
    requestAnimationFrame(() => drawTS(document.getElementById('ch-ts'), tsRows, { height: 260 }));
  } else {
    const rows = inst.kind === 'argo' ? [
      ['Platform type', 'Argo profiling float'], ['WMO ID', inst.wmo], ['Programme', inst.program],
      ['GDAC source', 'Argo GDAC · Ifremer ERDDAP'], ['Cycle number', inst.cycle], ['Park depth', '1000 dbar'],
      ['Profile depth', inst.maxDepth + ' dbar'], ['Cycle period', '10 days'],
      ['Sensors', inst.hasBGC ? 'CTD + Chl-a fluor., O₂ optode (BGC synthetic profile)' : 'CTD'],
      ['Data mode', inst.dataMode], ['QC status', inst.qc],
      ['Telemetry', 'Iridium SBD'], ['Format', 'Argo NetCDF v3.1 (CF-1.8)'],
      ['Fetched from', inst.source || 'erddap.ifremer.fr/erddap · ArgoFloats']
    ] : inst.kind === 'glider' ? [
      ['Platform type', 'Slocum G2 glider (ru29)'], ['Mission', inst.name || inst.id],
      ['Operator', 'Rutgers University · IOOS Glider DAC'],
      ['Surfacings in track', inst.dive], ['Max profile depth', inst.maxDepth + ' m'],
      ['Sensors', 'CTD (pumped)'], ['Data mode', inst.dataMode], ['QC status', inst.qc],
      ['Telemetry', 'Iridium RUDICS'], ['Format', 'IOOS Glider DAC NetCDF (CF-1.8)'],
      ['Fetched from', inst.source || 'gliders.ioos.us/erddap']
    ] : [
      ['Platform type', 'RAMA surface mooring (ATLAS/T-Flex)'], ['Array', inst.program],
      ['WMO ID', inst.id.replace('RAMA-', '')],
      ['Nominal position', fmtLL(inst.lon, inst.lat)], ['Subsurface sensors', 'T/C at fixed depths to ' + inst.maxDepth + ' m'],
      ['Met sensors', 'Wind, AT, RH, SWR, rain'], ['Telemetry', 'GTS hourly'],
      ['Data mode', inst.dataMode], ['QC status', inst.qc], ['Format', 'OceanSITES NetCDF'],
      ['Fetched from', inst.source || 'osmc.noaa.gov/erddap · OSMCV4_DUO_PROFILES']
    ];
    body.innerHTML = `
      <table class="meta-table">${rows.map(r => `<tr><td>${r[0]}</td><td>${r[1]}</td></tr>`).join('')}</table>
      <div class="note-box" style="margin-top:14px"><i class="fa-solid fa-plug"></i>Ingested via the platform's <b>plugin parser registry</b> — new instrument types (CTD casts, HF-radar, ADCP) register a parser + marker style and appear here with zero core-code change.</div>`;
  }
}

// ============================================================ stats
export function refreshStats(UI) {
  const { state } = UI;
  if (!UI.$('stats-panel').classList.contains('open')) return;
  const v = VARIABLES[VAR_INDEX[state.varId]];
  const tn = tNorm(state.timeIdx);
  let sum = 0, mn = Infinity, mx = -Infinity, n = 0, mnLoc = null, mxLoc = null;
  for (let la = -27; la <= 29; la += 2.2) {
    for (let lo = 39; lo <= 111; lo += 2.2) {
      const bd = Bathy.at(lo, la);
      if (bd > -state.depth - 5 || bd > -10) continue;
      const val = fieldSampleJS(state.varId, lo, la, state.depth, tn, bd, state.anomaly);
      sum += val; n++;
      if (val < mn) { mn = val; mnLoc = [lo, la]; }
      if (val > mx) { mx = val; mxLoc = [lo, la]; }
    }
  }
  const mean = n ? sum / n : 0;
  const sgn = x => (state.anomaly && x > 0 ? '+' : '') + v.fmt(x);
  UI.$('stats-grid').innerHTML = `
    <div class="sg-cell wide"><div class="v" style="color:${v.color}">${sgn(mean)}<small> ${v.unit}</small></div>
      <div class="k">domain mean${state.anomaly ? ' anomaly' : ''} @ ${Math.round(state.depth)} m</div></div>
    <div class="sg-cell"><div class="v cool">${sgn(mn)}</div><div class="k">min · ${mnLoc ? fmtLL(mnLoc[0], mnLoc[1]) : '—'}</div></div>
    <div class="sg-cell"><div class="v warm">${sgn(mx)}</div><div class="k">max · ${mxLoc ? fmtLL(mxLoc[0], mxLoc[1]) : '—'}</div></div>
    <div class="sg-cell"><div class="v">${n.toLocaleString()}<small> cells</small></div><div class="k">wet cells sampled</div></div>
    <div class="sg-cell"><div class="v">${Fleet.all.length}<small> plat.</small></div><div class="k">${Fleet.argo.length} Argo · ${Fleet.gliders.length} glider · ${Fleet.moorings.length} RAMA · ${Fleet.ctd.length} CTD</div></div>
  `;
  UI.$('spark-label').textContent =
    `Domain-mean ${v.name.toLowerCase()} @ ${Math.round(state.depth)} m — full annual cycle`;
  const vals = [];
  for (let i = 0; i < TIME.steps; i += 2) {
    let s = 0, c = 0;
    for (let la = -24; la <= 28; la += 5.5) for (let lo = 42; lo <= 108; lo += 5.5) {
      const bd = Bathy.at(lo, la);
      if (bd > -state.depth - 5) continue;
      s += fieldSampleJS(state.varId, lo, la, state.depth, tNorm(i), bd, state.anomaly); c++;
    }
    vals.push(c ? s / c : 0);
  }
  drawSpark(UI.$('stats-spark'), vals, { color: v.color, fill: v.color + '22', marker: Math.round(state.timeIdx / 2) });
  UI.$('spark-axis').innerHTML = ['J', 'A', 'J', 'O', 'D'].map(m => `<span>${m}</span>`).join('');
}

// ============================================================ modals & toast
export function toast(msg, icon = 'fa-circle-check') {
  const t = document.getElementById('toast');
  t.querySelector('i').className = `fa-solid ${icon}`;
  document.getElementById('toast-msg').textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2600);
}

function openModal(title, icon, html) {
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-icon').className = `fa-solid ${icon}`;
  document.getElementById('modal-body').innerHTML = html;
  document.getElementById('modal-scrim').classList.add('open');
}

function showSources() {
  const m = Fleet.meta || {};
  const gen = m.generated ? new Date(m.generated).toUTCString().replace(' GMT', ' UTC') : '—';
  const sync = m.liveSync ? ` · live sync ${new Date(m.liveSync.at).toUTCString().replace(' GMT', ' UTC')} (${m.liveSync.moved} moved, ${m.liveSync.added} new)` : '';
  openModal('Data source registry', 'fa-database', `
    <h4>In-situ observations — real data, end to end</h4>
    <p style="margin-bottom:8px">Every platform below is a genuine observation ingested from its authoritative archive. Snapshot built <b>${gen}</b>${sync}.</p>
    <div class="src-item"><span class="si-ic" style="--ic:#e0975f"><i class="fa-solid fa-location-crosshairs"></i></span>
      <span><div class="si-name">Argo GDAC — complete active fleet (${Fleet.argo.length} floats)</div><div class="si-desc">Ifremer GDAC ERDDAP (<code>erddap.ifremer.fr</code>) · latest cycle per float, 30-day window · core + BGC synthetic profiles · live re-sync via <code>/api/live/observations</code></div></span>
      <span class="badge live">live</span></div>
    <div class="src-item"><span class="si-ic" style="--ic:#d4bc5c"><i class="fa-solid fa-paper-plane"></i></span>
      <span><div class="si-name">Underwater gliders (${Fleet.gliders.length} missions)</div><div class="si-desc">IOOS Glider DAC ERDDAP (<code>gliders.ioos.us</code>) · full mission tracks clipped to the basin · CTD + BGC sensor suites</div></span>
      <span class="badge live">real</span></div>
    <div class="src-item"><span class="si-ic" style="--ic:#a294c9"><i class="fa-solid fa-anchor"></i></span>
      <span><div class="si-name">RAMA mooring array (${Fleet.moorings.length} sites)</div><div class="si-desc">NOAA PMEL RAMA via OSMC ERDDAP (<code>osmc.noaa.gov</code>) · GTS profile reports · 365-day window covers every reporting site</div></span>
      <span class="badge live">real</span></div>
    <div class="src-item"><span class="si-ic" style="--ic:#5fb8b0"><i class="fa-solid fa-arrows-down-to-line"></i></span>
      <span><div class="si-name">CTD casts — GO-SHIP / CCHDO (${Fleet.ctd.length} stations)</div><div class="si-desc">CCHDO hydrography via OSMC ERDDAP · full-depth (to 6000 m) temperature, salinity &amp; oxygen · delayed-mode reference quality</div></span>
      <span class="badge live">real</span></div>
    <h4>Gridded fields</h4>
    <div class="src-item"><span class="si-ic accent"><i class="fa-solid fa-cube"></i></span>
      <span><div class="si-name">Ocean climatology — WOA23 · GODAS · MODIS-Aqua</div><div class="si-desc">Real gridded T/S/O₂/nutrients (NOAA WOA23), currents (NCEP GODAS), chlorophyll (NASA MODIS) · packed int16 atlases, pentad-interpolated · pentads beyond today are labelled <b>OUTLOOK</b> (climatological expectation, not observation)</div></span>
      <span class="badge live">loaded (real)</span></div>
    <div class="src-item"><span class="si-ic" style="--ic:#6fb894"><i class="fa-solid fa-mountain"></i></span>
      <span><div class="si-name">Bathymetry — ETOPO-derived 0.125° grid</div><div class="si-desc">Real elevation grid shipped in-app</div></span>
      <span class="badge live">loaded (real)</span></div>
    <div class="src-item"><span class="si-ic" style="--ic:#d98a6a"><i class="fa-solid fa-hurricane"></i></span>
      <span><div class="si-name">Cyclone best tracks — IBTrACS v04r01 (NOAA NCEI)</div><div class="si-desc">Real North-Indian-basin tracks (MOCHA, BIPARJOY, MICHAUNG, REMAL, TEJ, DANA, FENGAL)</div></span>
      <span class="badge live">loaded (real)</span></div>
    <h4>Instant-data architecture</h4>
    <p style="margin-bottom:8px">Three tiers make live data feel instant: <b>T0</b> a pre-packed snapshot ships with the app (zero-latency boot) → <b>T1</b> the edge API answers from Cloudflare's cache → <b>T2</b> stale-while-revalidate refreshes upstream ERDDAP in the background, never blocking a request.</p>
    <table class="meta-table">
      <tr><td><code>GET /api/live/observations</code></td><td>slim live Argo fleet index · edge-cached 15 min · SWR</td></tr>
      <tr><td><code>GET /api/live/profile/:wmo</code></td><td>latest full profile of one float · lazy hydration on click</td></tr>
      <tr><td><code>GET /api/capabilities</code></td><td>datasets, variables, grid, time axis</td></tr>
      <tr><td><code>GET /api/point</code> · <code>/api/section</code> · <code>/api/area-stats</code></td><td>field extraction endpoints</td></tr>
      <tr><td><code>GET /api/platforms</code></td><td>Argo/glider/mooring/CTD registry + profiles</td></tr>
      <tr><td><code>GET /api/hazards/tracks</code></td><td>IBTrACS best tracks</td></tr>
    </table>
    <h4>Provenance</h4>
    <p>${m.provenance ? String(m.provenance).replace(/</g, '&lt;') : 'See observations.json provenance block — every record carries its source dataset id.'}</p>
  `);
}

function showHelp() {
  openModal('About VARUNA', 'fa-circle-info', `
    <p><b>VARUNA</b> — Volumetric Analysis &amp; Rendering of Underwater Numerical Assets — is a browser-native 3D platform that unifies INCOIS numerical ocean model fields with in-situ observations (Argo, gliders, moorings) in one interactive environment. Built for SIH problem statement <code>26067</code> (MoES / INCOIS).</p>
    <h4>The annual cycle</h4>
    <p>The timeline spans a <b>full climatological year in 73 pentads</b> (5-day means). Press play to watch the monsoon system turn over: the Somali Current reverses, the Great Whirl spins up and decays, Wyrtki jets fire at both inter-monsoon transitions, upwelling blooms flare along Somalia and Oman, and the Bay of Bengal freshens after the rains.</p>
    <h4>Anomaly mode</h4>
    <p>Toggle <b>Anomaly</b> (<span class="kbd">N</span>) to render every field as a departure from its own annual mean on a diverging scale — the fastest way to see what the season is actually doing.</p>
    <h4>Controls</h4>
    <p><span class="kbd">drag</span> orbit · <span class="kbd">right-drag</span> pan · <span class="kbd">scroll</span> zoom · <span class="kbd">click</span> a platform to inspect<br/>
    <span class="kbd">Space</span> play/pause · <span class="kbd">←</span><span class="kbd">→</span> pentad · <span class="kbd">[</span><span class="kbd">]</span> depth · <span class="kbd">1–5</span> variables · <span class="kbd">N</span> anomaly · <span class="kbd">/</span> search · <span class="kbd">G</span> tour</p>
    <h4>Panning &amp; recentring</h4>
    <p>The <b>pan button</b> under the compass arms drag-to-pan: click it once and the left mouse button moves the map instead of orbiting it (right button still orbits). Click again, or press <span class="kbd">Esc</span>, to go back to orbiting. You can also nudge the centre with <b>Shift</b>+arrows, where the step scales with zoom so one nudge always covers the same share of the screen.</p>
    <h4>Creative-mode flight</h4>
    <p><b>Always live</b> — nothing to arm. <span class="kbd">W</span><span class="kbd">A</span><span class="kbd">S</span><span class="kbd">D</span> moves across the basin, <span class="kbd">Q</span>/<span class="kbd">E</span> drop and lift the view, and holding <span class="kbd">Shift</span> sprints. Speed scales with zoom, so the same keys inch along up close and cover the whole basin from far out. Direction is relative to where you are looking, so <span class="kbd">W</span> is always “away from you” whatever the bearing.</p>
    <p><span class="kbd">WASD</span> move · <span class="kbd">Q</span>/<span class="kbd">E</span> height · <span class="kbd">Shift</span> sprint · <span class="kbd">Shift</span>+<span class="kbd">←</span><span class="kbd">→</span><span class="kbd">↑</span><span class="kbd">↓</span> nudge · <span class="kbd">V</span> drag-to-pan · the compass resets the view</p>
    <h4>Technology</h4>
    <p>Three.js WebGL2 volumetrics &amp; GPU field shaders · real ETOPO bathymetry grid · marching-cubes isosurfaces · CPU particle advection for currents · zero client-side install.</p>
    <h4>Data provenance — all real</h4>
    <p><b>T / S / O₂</b>: World Ocean Atlas 2023 monthly climatology (NOAA NCEI). <b>Currents</b>: NCEP GODAS reanalysis 2019–2024 monthly climatology. <b>Chlorophyll</b>: MODIS-Aqua satellite monthly climatology, projected in depth with Uitz et al. (2006). <b>Observations</b>: live Argo GDAC profiles (Ifremer ERDDAP), a real IOOS glider mission, and real RAMA moorings via the GTS (OSMC ERDDAP). <b>Cyclones</b>: real IBTrACS v04r01 best tracks. <b>Bathymetry</b>: real ETOPO grid.</p>
  `);
}
