// ============================================================================
// VARUNA — HUD / UI layer: panels, timeline, colorbar, inspector, search, tour
// ============================================================================
import { VARIABLES, VAR_INDEX, TIME, timeOfStep, fieldValue, tempF, salF, chlF, oxyF } from './ocean-model.js';
import { PALETTES, cmapCSS, drawColorbar, cssColor } from './colormaps.js';
import { Bathy, PLACES } from './bathy.js';
import { Atmos } from './atmosphere.js';
import { Fleet, profileStats } from './instruments.js';
import { drawProfile, drawTS, drawMisfit, drawSpark } from './charts.js';

const KIND_META = {
  argo:    { icon: 'fa-location-crosshairs', color: '#fb923c', name: 'Argo Float' },
  glider:  { icon: 'fa-paper-plane', color: '#facc15', name: 'Underwater Glider' },
  mooring: { icon: 'fa-anchor', color: '#c084fc', name: 'RAMA Mooring' }
};
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const fmtUTC = d => `${String(d.getUTCDate()).padStart(2,'0')} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} · ${String(d.getUTCHours()).padStart(2,'0')}:00`;
const fmtLL = (lon, lat) => `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(2)}°E`;

export function buildUI(state, actions) {
  const hud = document.getElementById('hud');
  hud.innerHTML = `
  <header id="topbar" class="glass">
    <div class="brand">
      <div class="brand-icon"><i class="fa-solid fa-water"></i></div>
      <div>
        <div class="brand-name">VARUNA</div>
        <div class="brand-sub">INCOIS · 3D Ocean Intelligence</div>
      </div>
    </div>
    <button class="dataset-chip" id="dataset-chip" title="Data source registry">
      <span class="dot"></span> INCOIS-GODAS-IO · 0.125° · 41×6h
    </button>
    <div id="search-wrap">
      <i class="fa-solid fa-magnifying-glass"></i>
      <input id="search-box" type="text" placeholder="Search floats, gliders, regions…  ( / )" autocomplete="off" />
      <div id="search-results" class="glass"></div>
    </div>
    <div class="topbtns">
      <button class="tbtn" id="btn-stats" title="Domain statistics"><i class="fa-solid fa-chart-simple"></i><span class="tbtn-lbl">Stats</span></button>
      <button class="tbtn" id="btn-sources" title="Data sources"><i class="fa-solid fa-database"></i></button>
      <button class="tbtn" id="btn-help" title="About / help"><i class="fa-solid fa-circle-info"></i></button>
      <button class="tbtn primary" id="btn-tour"><i class="fa-solid fa-wand-magic-sparkles"></i> Guided Tour</button>
    </div>
  </header>

  <button id="panel-toggle" title="Show controls"><i class="fa-solid fa-sliders"></i></button>

  <aside id="left-panel" class="glass">
    <div class="panel-scroll">
      <div class="sec">
        <div class="sec-title"><i class="fa-solid fa-layer-group"></i> Model Variable <span class="sec-right" id="var-src">GODAS-IO an.</span></div>
        <div class="var-grid" id="var-grid"></div>
      </div>
      <div class="sec">
        <div class="sec-title"><i class="fa-solid fa-cube"></i> Render Mode</div>
        <div class="mode-row" id="mode-row">
          <button class="mode-btn active" data-mode="slice"><i class="fa-solid fa-table-cells-large"></i><span>Slice</span></button>
          <button class="mode-btn" data-mode="volume"><i class="fa-solid fa-cubes"></i><span>Volume</span></button>
          <button class="mode-btn" data-mode="iso"><i class="fa-solid fa-circle-nodes"></i><span>Isosurface</span></button>
          <button class="mode-btn" data-mode="section"><i class="fa-solid fa-scissors"></i><span>Section</span></button>
        </div>
        <div id="iso-panel" class="subpanel" style="display:none; margin-top:10px;">
          <div class="sp-title">Isosurface value</div>
          <div class="ctl-head"><span class="ctl-label" id="iso-label">T = 20 °C</span><span class="ctl-val" id="iso-val"></span></div>
          <input type="range" id="iso-slider" min="0" max="100" value="50" step="1" />
        </div>
        <div id="section-panel" class="subpanel" style="display:none; margin-top:10px;">
          <div class="sp-title">Transect</div>
          <div class="seg" id="section-presets">
            <button data-sec="somali" class="active">Somali 9°N</button>
            <button data-sec="eq">Equator</button>
            <button data-sec="bob">BoB 88°E</button>
            <button data-sec="as">AS 65°E</button>
          </div>
        </div>
      </div>
      <div class="sec">
        <div class="sec-title"><i class="fa-solid fa-arrow-down-up-across-line"></i> Depth Navigator <span class="sec-right" id="depth-zlv"></span></div>
        <div id="depth-rail-wrap">
          <div id="depth-rail"></div>
          <div id="depth-info">
            <div>
              <div class="di-big" id="depth-big">50 <small>m</small></div>
              <div class="di-sub" id="depth-sub"></div>
              <span class="di-zone" id="depth-zone"></span>
            </div>
            <div class="di-sub" id="depth-note"></div>
          </div>
        </div>
        <div class="depth-steps">
          <button class="dstep" data-d="0">Sfc</button>
          <button class="dstep" data-d="100">100</button>
          <button class="dstep" data-d="500">500</button>
          <button class="dstep" data-d="1000">1k</button>
          <button class="dstep" data-d="2000">2k</button>
          <button class="dstep" data-d="4000">4k</button>
        </div>
      </div>
      <div class="sec">
        <div class="sec-title"><i class="fa-solid fa-sliders"></i> Display</div>
        <div class="ctl-row">
          <div class="ctl-head"><span class="ctl-label">Layer opacity</span><span class="ctl-val" id="op-val">85%</span></div>
          <input type="range" id="op-slider" min="0" max="100" value="85" />
        </div>
        <div class="ctl-row">
          <div class="ctl-head"><span class="ctl-label">Vertical exaggeration</span><span class="ctl-val" id="ve-val">12×</span></div>
          <input type="range" id="ve-slider" min="2" max="40" value="12" />
        </div>
      </div>
      <div class="sec">
        <div class="sec-title"><i class="fa-solid fa-wind"></i> Ocean Currents <span class="sec-right">model u,v</span></div>
        <div class="tog-list" id="cur-toggles">
          <div class="tog on" data-layer="particles"><span class="tog-ic"><i class="fa-solid fa-braille" style="color:#7dd9e8"></i></span><span class="tog-name">Flow particles</span><span class="tog-count">advected</span><span class="tswitch"></span></div>
          <div class="tog" data-layer="streamlines"><span class="tog-ic"><i class="fa-solid fa-bezier-curve" style="color:#9ef0ff"></i></span><span class="tog-name">Streamlines</span><span class="tog-count">RK2 field lines</span><span class="tswitch"></span></div>
          <div class="tog" data-layer="vectors"><span class="tog-ic"><i class="fa-solid fa-arrow-right-long" style="color:#ffe9b8"></i></span><span class="tog-name">Vector arrows</span><span class="tog-count">gridded</span><span class="tswitch"></span></div>
        </div>
        <div class="ctl-row" style="margin-top:8px">
          <div class="ctl-head"><span class="ctl-label">Particle density</span><span class="ctl-val" id="pt-val">1.7k</span></div>
          <input type="range" id="pt-slider" min="0" max="100" value="65" />
        </div>
      </div>
      <div class="sec">
        <div class="sec-title"><i class="fa-solid fa-satellite-dish"></i> Observations</div>
        <div class="tog-list" id="obs-toggles">
          <div class="tog on" data-layer="argo"><span class="tog-ic"><i class="fa-solid fa-location-crosshairs" style="color:#fb923c"></i></span><span class="tog-name">Argo floats</span><span class="tog-count" id="cnt-argo"></span><span class="tswitch"></span></div>
          <div class="tog on" data-layer="glider"><span class="tog-ic"><i class="fa-solid fa-paper-plane" style="color:#facc15"></i></span><span class="tog-name">Gliders</span><span class="tog-count" id="cnt-glider"></span><span class="tswitch"></span></div>
          <div class="tog on" data-layer="mooring"><span class="tog-ic"><i class="fa-solid fa-anchor" style="color:#c084fc"></i></span><span class="tog-name">RAMA moorings</span><span class="tog-count" id="cnt-mooring"></span><span class="tswitch"></span></div>
          <div class="tog on" data-layer="labels"><span class="tog-ic"><i class="fa-solid fa-tag" style="color:#7d93b2"></i></span><span class="tog-name">Geographic labels</span><span class="tog-count"></span><span class="tswitch"></span></div>
          <div class="tog on" data-layer="context"><span class="tog-ic"><i class="fa-solid fa-earth-asia" style="color:#6f9ab5"></i></span><span class="tog-name">Regional context map</span><span class="tog-count">ETOPO 0.3°</span><span class="tswitch"></span></div>
        </div>
      </div>
      <div class="sec">
        <div class="sec-title"><i class="fa-solid fa-sun"></i> Environment <span class="sec-right" id="env-src">NOAA solar</span></div>
        <div class="seg" id="sun-mode">
          <button data-sun="solar" class="active"><i class="fa-solid fa-earth-americas"></i> Model sun</button>
          <button data-sun="studio"><i class="fa-solid fa-lightbulb"></i> Studio</button>
        </div>
        <div id="solar-readout">
          <div class="sr-row">
            <div class="sr-dial"><div id="sr-horizon"></div><div id="sr-sun"></div></div>
            <div class="sr-info">
              <div class="sr-phase" id="sr-phase">—</div>
              <div class="sr-nums"><span id="sr-el">—</span> elev · <span id="sr-az">—</span> az</div>
              <div class="sr-sub">subsolar <span id="sr-sub">—</span></div>
            </div>
          </div>
        </div>
        <div class="ctl-row" style="margin-top:9px">
          <div class="ctl-head"><span class="ctl-label">Monsoon cloud cover</span><span class="ctl-val" id="cloud-val">85%</span></div>
          <input type="range" id="cloud-slider" min="0" max="100" value="85" />
        </div>
        <button class="env-btn" id="btn-orbit"><i class="fa-solid fa-arrows-rotate"></i> Cinematic orbit</button>
      </div>
    </div>
  </aside>

  <div id="compass" title="Reset view north"><i class="fa-solid fa-location-arrow" id="compass-needle"></i><span>N</span></div>

  <section id="colorbar-card" class="glass">
    <div id="cb-head">
      <div id="cb-varname">Temperature <small>°C</small></div>
      <button id="cb-edit-btn" title="Edit colorbar"><i class="fa-solid fa-pen"></i> edit</button>
    </div>
    <canvas id="cb-canvas" width="512" height="28"></canvas>
    <div id="cb-ticks"></div>
    <div id="cb-editor">
      <div class="pal-grid" id="pal-grid"></div>
      <div class="cb-minmax">
        <input id="cb-min" type="text" inputmode="decimal" />
        <span style="color:var(--text-faint)">→</span>
        <input id="cb-max" type="text" inputmode="decimal" />
        <button class="cb-mini-btn" id="cb-apply">Set</button>
      </div>
      <div class="cb-row2">
        <button class="cb-mini-btn" id="cb-log">log scale</button>
        <button class="cb-mini-btn" id="cb-rev">reverse</button>
        <button class="cb-mini-btn" id="cb-auto">auto range</button>
      </div>
    </div>
  </section>

  <div id="hint-bar" class="glass">
    <span><i class="fa-solid fa-rotate"></i><b>Drag</b> orbit</span>
    <span><i class="fa-solid fa-up-down-left-right"></i><b>Right-drag</b> pan</span>
    <span><i class="fa-solid fa-magnifying-glass-plus"></i><b>Scroll</b> zoom</span>
    <span><i class="fa-solid fa-hand-pointer"></i><b>Click beacon</b> inspect profile</span>
    <span><i class="fa-solid fa-keyboard"></i><span class="kbd">Space</span> play <span class="kbd">/</span> search</span>
  </div>

  <footer id="timeline" class="glass">
    <div id="tl-top">
      <div id="tl-datetime">— <span class="tz">UTC</span></div>
      <div id="tl-controls">
        <button class="tl-btn" id="tl-start" title="Jump to start"><i class="fa-solid fa-backward-fast"></i></button>
        <button class="tl-btn" id="tl-prev" title="Previous step"><i class="fa-solid fa-backward-step"></i></button>
        <button id="tl-play" title="Play / pause (Space)"><i class="fa-solid fa-play" id="tl-play-ic"></i></button>
        <button class="tl-btn" id="tl-next" title="Next step"><i class="fa-solid fa-forward-step"></i></button>
        <button class="tl-btn" id="tl-end" title="Jump to end"><i class="fa-solid fa-forward-fast"></i></button>
        <button id="tl-speed" title="Playback speed">1×</button>
      </div>
      <div id="tl-meta">
        <div class="tlm"><div class="k">Analysis</div><div class="v">t+0h · IC 19 Aug 06Z</div></div>
        <div class="tlm"><div class="k">Cadence</div><div class="v">6-hourly</div></div>
        <div class="tlm"><div class="k">Horizon</div><div class="v" id="tl-horizon">—</div></div>
      </div>
    </div>
    <div id="tl-track">
      <div id="tl-track-bg"></div>
      <div id="tl-track-fill"></div>
      <div id="tl-thumb"></div>
    </div>
  </footer>

  <aside id="stats-panel" class="glass">
    <div class="sp-head"><h3><i class="fa-solid fa-chart-simple" style="color:var(--accent)"></i> Domain Statistics</h3>
      <button class="tl-btn" id="stats-close" style="width:26px;height:26px"><i class="fa-solid fa-xmark"></i></button></div>
    <div class="stats-grid" id="stats-grid"></div>
    <div style="margin-top:12px">
      <div class="ctl-head"><span class="ctl-label" id="spark-label">Domain-mean SST across forecast</span></div>
      <canvas id="stats-spark"></canvas>
    </div>
  </aside>

  <aside id="inspector" class="glass">
    <div id="insp-head">
      <div id="insp-head-top">
        <div id="insp-icon"></div>
        <div style="flex:1;min-width:0">
          <div id="insp-title"></div>
          <div id="insp-sub"></div>
        </div>
        <button id="insp-close"><i class="fa-solid fa-xmark"></i></button>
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
  <div id="toast" class="glass"><i class="fa-solid fa-circle-check"></i><span id="toast-msg"></span></div>

  <div id="tour-overlay"><div id="tour-card" class="glass">
    <div id="tour-step-num"><span id="tour-count"></span><span class="tour-dots" id="tour-dots"></span></div>
    <div id="tour-title"></div>
    <div id="tour-text"></div>
    <div class="tour-btns">
      <button id="tour-exit">Exit tour</button>
      <div class="spacer"></div>
      <button class="tbtn" id="tour-back"><i class="fa-solid fa-arrow-left"></i></button>
      <button class="tbtn primary" id="tour-next">Next <i class="fa-solid fa-arrow-right"></i></button>
    </div>
  </div></div>

  <div id="modal-scrim"><div id="modal" class="glass">
    <div id="modal-head"><i class="fa-solid fa-database" style="color:var(--accent)" id="modal-icon"></i><h2 id="modal-title"></h2>
      <button id="insp-close2" class="tl-btn" style="margin-left:auto;width:28px;height:28px"><i class="fa-solid fa-xmark"></i></button></div>
    <div id="modal-body"></div>
  </div></div>
  `;

  const $ = id => document.getElementById(id);
  const UI = { $ , state, actions };

  // ---------------------------------------------------------- variables
  const varGrid = $('var-grid');
  for (const v of VARIABLES) {
    const b = document.createElement('button');
    b.className = 'var-btn' + (v.id === state.varId ? ' active' : '');
    b.style.setProperty('--vc', v.color);
    b.dataset.var = v.id;
    b.innerHTML = `<i class="fa-solid ${v.icon}"></i><span class="vb-name">${v.name}</span><span class="vb-unit">${v.unit}</span>`;
    b.onclick = () => actions.setVariable(v.id);
    varGrid.appendChild(b);
  }

  // ---------------------------------------------------------- modes
  $('mode-row').addEventListener('click', e => {
    const btn = e.target.closest('.mode-btn');
    if (btn) actions.setMode(btn.dataset.mode);
  });

  // ---------------------------------------------------------- depth rail
  const rail = $('depth-rail');
  // ticks at real z-levels
  const zLevels = [0, 50, 100, 200, 500, 1000, 2000, 3000, 4000, 5500];
  const dToRail = d => Math.pow(d / 5500, 0.5);
  for (const d of zLevels) {
    const t = document.createElement('div');
    t.className = 'depth-tick';
    t.style.top = `${dToRail(d) * 100}%`;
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
  document.querySelectorAll('.dstep').forEach(b => b.onclick = () => actions.setDepth(+b.dataset.d));

  // ---------------------------------------------------------- sliders
  $('op-slider').oninput = e => actions.setOpacity(+e.target.value / 100);
  $('ve-slider').oninput = e => actions.setVE(+e.target.value);
  $('pt-slider').oninput = e => actions.setParticleDensity(+e.target.value / 100);
  $('cloud-slider').oninput = e => actions.setClouds(+e.target.value / 100);

  // ---------------------------------------------------------- toggles
  const onTogClick = e => {
    const tog = e.target.closest('.tog');
    if (!tog) return;
    tog.classList.toggle('on');
    actions.setLayer(tog.dataset.layer, tog.classList.contains('on'));
  };
  $('obs-toggles').addEventListener('click', onTogClick);
  $('cur-toggles').addEventListener('click', onTogClick);

  // ---------------------------------------------------------- environment
  $('sun-mode').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    actions.setSunMode(b.dataset.sun);
  });
  $('btn-orbit').onclick = () => actions.toggleAutoOrbit();
  $('cnt-argo').textContent = Fleet.argo.length + ' active';
  $('cnt-glider').textContent = Fleet.gliders.length + ' missions';
  $('cnt-mooring').textContent = Fleet.moorings.length + ' buoys';

  // ---------------------------------------------------------- iso / section
  $('iso-slider').oninput = e => {
    const v = VARIABLES[VAR_INDEX[state.varId]];
    const val = v.isoMin + (v.isoMax - v.isoMin) * (+e.target.value / 100);
    actions.setIsoValue(Math.round(val / v.isoStep) * v.isoStep);
  };
  $('section-presets').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    document.querySelectorAll('#section-presets button').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    actions.setSection(b.dataset.sec);
  });

  // ---------------------------------------------------------- colorbar
  const palGrid = $('pal-grid');
  for (const p of PALETTES) {
    const el = document.createElement('div');
    el.className = 'pal-item';
    el.dataset.pal = p.id;
    el.innerHTML = `<span class="pal-swatch" style="background:${cmapCSS(p.id)}"></span><span class="pal-name">${p.name}</span>`;
    el.onclick = () => actions.setPalette(p.id);
    palGrid.appendChild(el);
  }
  $('cb-edit-btn').onclick = () => $('cb-editor').classList.toggle('open');
  $('cb-apply').onclick = () => {
    const mn = parseFloat($('cb-min').value), mx = parseFloat($('cb-max').value);
    if (isFinite(mn) && isFinite(mx) && mx > mn) actions.setRange(mn, mx);
  };
  $('cb-min').onkeydown = $('cb-max').onkeydown = e => { if (e.key === 'Enter') $('cb-apply').click(); };
  $('cb-log').onclick = () => actions.toggleLog();
  $('cb-rev').onclick = () => actions.toggleReverse();
  $('cb-auto').onclick = () => actions.autoRange();

  // ---------------------------------------------------------- timeline
  $('tl-play').onclick = () => actions.togglePlay();
  $('tl-next').onclick = () => actions.setTimeIndex(Math.min(TIME.steps - 1, state.timeIdx + 1));
  $('tl-prev').onclick = () => actions.setTimeIndex(Math.max(0, state.timeIdx - 1));
  $('tl-start').onclick = () => actions.setTimeIndex(0);
  $('tl-end').onclick = () => actions.setTimeIndex(TIME.steps - 1);
  const speeds = [0.5, 1, 2, 4];
  $('tl-speed').onclick = () => {
    const i = (speeds.indexOf(state.playSpeed) + 1) % speeds.length;
    state.playSpeed = speeds[i];
    $('tl-speed').textContent = state.playSpeed + '×';
  };
  const track = $('tl-track');
  let tlDrag = false;
  const tlSet = e => {
    const r = track.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    actions.setTimeIndex(Math.round(f * (TIME.steps - 1)));
  };
  track.addEventListener('pointerdown', e => { tlDrag = true; track.setPointerCapture(e.pointerId); tlSet(e); });
  track.addEventListener('pointermove', e => tlDrag && tlSet(e));
  track.addEventListener('pointerup', () => tlDrag = false);
  // ticks
  for (let i = 0; i < TIME.steps; i++) {
    if (i % 2) continue;
    const major = i % 4 === 0;
    const t = document.createElement('div');
    t.className = 'tl-tick' + (major ? ' major' : '');
    t.style.left = `${i / (TIME.steps - 1) * 100}%`;
    track.appendChild(t);
    if (major && i % 8 === 0) {
      const lbl = document.createElement('div');
      lbl.className = 'tl-ticklabel';
      const d = timeOfStep(i);
      lbl.textContent = `${String(d.getUTCDate()).padStart(2, '0')} ${MONTHS[d.getUTCMonth()]}`;
      lbl.style.left = `${i / (TIME.steps - 1) * 100}%`;
      track.appendChild(lbl);
    }
  }

  // ---------------------------------------------------------- search
  const sb = $('search-box'), sr = $('search-results');
  function runSearch(q) {
    q = q.trim().toLowerCase();
    const out = [];
    const places = PLACES.filter(p => !q || p.name.toLowerCase().includes(q)).slice(0, q ? 6 : 4);
    if (places.length) {
      out.push(`<div class="sr-cat">Regions & features</div>`);
      for (const p of places) out.push(`
        <div class="sr-item" data-type="place" data-name="${p.name}">
          <span class="sr-ic" style="background:rgba(34,211,238,.12);color:var(--accent)"><i class="fa-solid fa-location-dot"></i></span>
          <span><div class="sr-t">${p.name}</div><div class="sr-s">${p.desc}</div></span>
        </div>`);
    }
    const insts = Fleet.all.filter(i => !q || i.id.toLowerCase().includes(q) || i.label.toLowerCase().includes(q) ||
      (i.name || '').toLowerCase().includes(q) || i.kind.includes(q) || (i.program || '').toLowerCase().includes(q)).slice(0, q ? 8 : 5);
    if (insts.length) {
      out.push(`<div class="sr-cat">Instruments</div>`);
      for (const i of insts) {
        const km = KIND_META[i.kind];
        out.push(`
        <div class="sr-item" data-type="inst" data-id="${i.id}">
          <span class="sr-ic" style="background:${km.color}22;color:${km.color}"><i class="fa-solid ${km.icon}"></i></span>
          <span><div class="sr-t">${i.name || i.label}</div><div class="sr-s">${km.name} · ${fmtLL(i.lon, i.lat)} · ${i.maxDepth} m</div></span>
        </div>`);
      }
    }
    sr.innerHTML = out.join('') || '<div class="sr-cat">No matches</div>';
    sr.classList.add('open');
  }
  sb.addEventListener('input', () => runSearch(sb.value));
  sb.addEventListener('focus', () => runSearch(sb.value));
  document.addEventListener('click', e => {
    if (!e.target.closest('#search-wrap')) sr.classList.remove('open');
  });
  sr.addEventListener('click', e => {
    const it = e.target.closest('.sr-item'); if (!it) return;
    sr.classList.remove('open'); sb.blur();
    if (it.dataset.type === 'place') {
      const p = PLACES.find(x => x.name === it.dataset.name);
      actions.flyTo(p.lon, p.lat, p.zoom);
      toast(`Flying to ${p.name}`);
    } else {
      const inst = Fleet.all.find(x => x.id === it.dataset.id);
      actions.selectInstrument(inst, true);
    }
  });

  // ---------------------------------------------------------- top buttons
  $('btn-stats').onclick = () => { $('stats-panel').classList.toggle('open'); $('inspector').classList.remove('open'); refreshStats(UI); };
  $('stats-close').onclick = () => $('stats-panel').classList.remove('open');
  $('btn-sources').onclick = () => showSources();
  $('btn-help').onclick = () => showHelp();
  $('btn-tour').onclick = () => actions.startTour();
  $('insp-close').onclick = () => actions.selectInstrument(null);
  $('insp-close2').onclick = () => $('modal-scrim').classList.remove('open');
  $('modal-scrim').addEventListener('click', e => { if (e.target.id === 'modal-scrim') e.target.classList.remove('open'); });
  $('dataset-chip').onclick = () => showSources();
  $('compass').onclick = () => actions.resetView();

  // inspector tabs
  $('insp-tabs').addEventListener('click', e => {
    const t = e.target.closest('.itab'); if (!t) return;
    document.querySelectorAll('.itab').forEach(x => x.classList.remove('active'));
    t.classList.add('active');
    state.inspTab = t.dataset.tab;
    if (state.selected) renderInspector(UI, state.selected);
  });

  // keyboard
  addEventListener('keydown', e => {
    if (e.target.tagName === 'INPUT') { if (e.key === 'Escape') e.target.blur(); return; }
    if (e.code === 'Space') { e.preventDefault(); actions.togglePlay(); }
    else if (e.key === '/') { e.preventDefault(); sb.focus(); }
    else if (e.key === 'Escape') { actions.selectInstrument(null); $('stats-panel').classList.remove('open'); $('modal-scrim').classList.remove('open'); }
    else if (e.key === 'ArrowRight') actions.setTimeIndex(Math.min(TIME.steps - 1, state.timeIdx + 1));
    else if (e.key === 'ArrowLeft') actions.setTimeIndex(Math.max(0, state.timeIdx - 1));
    else if (e.key === '[') actions.setDepth(Math.max(0, state.depth - 50));
    else if (e.key === ']') actions.setDepth(Math.min(5500, state.depth + 50));
    else if (e.key >= '1' && e.key <= '5') actions.setVariable(VARIABLES[+e.key - 1].id);
    else if (e.key === 'g') actions.startTour();
  });

  return UI;
}

// ============================================================ refresh helpers
export function refreshVariableUI(UI) {
  const { state } = UI;
  const v = VARIABLES[VAR_INDEX[state.varId]];
  document.querySelectorAll('.var-btn').forEach(b => b.classList.toggle('active', b.dataset.var === state.varId));
  UI.$('cb-varname').innerHTML = `${v.name} <small>${v.unit}</small>`;
  UI.$('iso-label').textContent = `${v.short} isosurface`;
  refreshColorbar(UI);
  refreshIso(UI);
}

export function refreshIso(UI) {
  const { state } = UI;
  const v = VARIABLES[VAR_INDEX[state.varId]];
  // clamp current iso value into this variable's iso range; snap to default
  if (state.isoValue < v.isoMin || state.isoValue > v.isoMax) state.isoValue = v.iso;
  UI.$('iso-val').textContent = `${v.fmt(state.isoValue)} ${v.unit}`;
  UI.$('iso-slider').value = Math.round((state.isoValue - v.isoMin) / (v.isoMax - v.isoMin) * 100);
}

export function refreshColorbar(UI) {
  const { state } = UI;
  const v = VARIABLES[VAR_INDEX[state.varId]];
  drawColorbar(UI.$('cb-canvas'), state.palette, state.reversed);
  const mn = v.userMin ?? v.min, mx = v.userMax ?? v.max;
  const log = v.userLog ?? v.log;
  const ticks = [];
  for (let i = 0; i <= 4; i++) {
    let val;
    if (log) val = Math.exp(Math.log(Math.max(mn, 1e-4)) + (Math.log(mx) - Math.log(Math.max(mn, 1e-4))) * i / 4);
    else val = mn + (mx - mn) * i / 4;
    ticks.push(`<span>${v.fmt(val)}</span>`);
  }
  UI.$('cb-ticks').innerHTML = ticks.join('');
  UI.$('cb-min').value = v.fmt(mn);
  UI.$('cb-max').value = v.fmt(mx);
  UI.$('cb-log').classList.toggle('active', !!log);
  UI.$('cb-rev').classList.toggle('active', !!state.reversed);
  document.querySelectorAll('.pal-item').forEach(p => p.classList.toggle('active', p.dataset.pal === state.palette));
}

const ZONES = [
  [200, 'Epipelagic · sunlight', '#38bdf8', 'Photosynthesis zone; mixed layer & diurnal warming'],
  [1000, 'Mesopelagic · twilight', '#818cf8', 'Thermocline & OMZ core; scattering layer migrations'],
  [4000, 'Bathypelagic · midnight', '#6d5bd0', 'No light; T ≈ 2–4 °C; slow deep circulation'],
  [6000, 'Abyssopelagic', '#4c3f94', 'Abyssal plains; near-freezing bottom water']
];
export function refreshDepthUI(UI) {
  const { state } = UI;
  const d = state.depth;
  UI.$('depth-big').innerHTML = d < 1 ? 'Surface' : `${d.toLocaleString()} <small>m</small>`;
  const f = Math.pow(d / 5500, 0.5);
  UI.$('depth-rail').querySelector('#depth-cursor').style.top = `${f * 100}%`;
  const zone = ZONES.find(z => d < z[0]) || ZONES[ZONES.length - 1];
  const zEl = UI.$('depth-zone');
  zEl.textContent = zone[1];
  zEl.style.background = zone[2] + '22'; zEl.style.color = zone[2]; zEl.style.border = `1px solid ${zone[2]}44`;
  UI.$('depth-note').textContent = zone[3];
  // model level indicator
  const lvl = Math.round(1 + 39 * Math.pow(d / 5500, 0.6));
  UI.$('depth-zlv').textContent = `z-level ${lvl}/40`;
  UI.$('depth-sub').textContent = `Slice plane @ ${d} m · vertical grid stretched`;
}

export function refreshTimeUI(UI) {
  const { state } = UI;
  const d = timeOfStep(state.timeIdx);
  UI.$('tl-datetime').innerHTML = `${fmtUTC(d)} <span class="tz">UTC</span>`;
  const f = state.timeIdx / (TIME.steps - 1);
  UI.$('tl-track-fill').style.width = `${f * 100}%`;
  UI.$('tl-thumb').style.left = `${f * 100}%`;
  const dh = (state.timeIdx - TIME.nowIndex) * TIME.stepHours;
  UI.$('tl-horizon').textContent = dh === 0 ? 'analysis (t0)' : dh > 0 ? `t+${dh}h forecast` : `t−${-dh}h hindcast`;
  UI.$('tl-play-ic').className = state.playing ? 'fa-solid fa-pause' : 'fa-solid fa-play';
}

// ============================================================ inspector
export function renderInspector(UI, inst) {
  const { state } = UI;
  const km = KIND_META[inst.kind];
  UI.$('insp-icon').style.background = km.color + '22';
  UI.$('insp-icon').style.color = km.color;
  UI.$('insp-icon').innerHTML = `<i class="fa-solid ${km.icon}"></i>`;
  UI.$('insp-title').textContent = inst.name || inst.label;
  UI.$('insp-sub').textContent = `${km.name} · ${inst.kind === 'argo' ? 'WMO ' + inst.wmo : inst.id} · ${fmtLL(inst.lon, inst.lat)}`;
  const badges = [
    `<span class="badge live">● ${inst.dataMode?.startsWith('R') ? 'Real-time' : 'Delayed-mode'}</span>`,
    `<span class="badge info">${inst.kind === 'argo' ? 'Cycle ' + inst.cycle : inst.kind === 'glider' ? 'Dive ' + inst.dive : 'Hourly telemetry'}</span>`,
    inst.hasBGC ? `<span class="badge warn">BGC sensors</span>` : '',
    `<span class="badge info">QC ${inst.qc.split(' ')[0]}</span>`
  ];
  UI.$('insp-badges').innerHTML = badges.join('');

  const body = UI.$('insp-body');
  const tab = state.inspTab || 'profile';
  const stats = profileStats(inst);
  const tn = state.timeIdx / (TIME.steps - 1);

  if (tab === 'profile') {
    body.innerHTML = `
      <div class="insp-kv">
        <div class="kv"><div class="k">Observed</div><div class="v">${fmtUTC(inst.time)} <small>UTC</small></div></div>
        <div class="kv"><div class="k">Profile depth</div><div class="v">0–${inst.maxDepth} <small>m</small> · ${inst.profile.length} lvls</div></div>
      </div>
      <div class="stat-strip">
        <div class="stat-cell"><div class="sv">${stats.sst.toFixed(2)}°</div><div class="sk">SST</div></div>
        <div class="stat-cell"><div class="sv">${stats.mld}m</div><div class="sk">MLD</div></div>
        <div class="stat-cell"><div class="sv">${stats.tcd}m</div><div class="sk">Thermocline</div></div>
      </div>
      <div class="chart-block">
        <div class="chart-title">TEMPERATURE PROFILE <span class="lgd"><span><i style="background:#fb7185"></i>obs</span></span></div>
        <canvas class="chart-canvas" id="ch-temp"></canvas>
      </div>
      <div class="chart-block">
        <div class="chart-title">SALINITY PROFILE <span class="lgd"><span><i style="background:#4ade80"></i>obs</span></span></div>
        <canvas class="chart-canvas" id="ch-sal"></canvas>
      </div>
      ${inst.hasBGC ? `
      <div class="chart-block">
        <div class="chart-title">BGC — CHLOROPHYLL-a &amp; DISSOLVED O₂
          <span class="lgd"><span><i style="background:#a3e635"></i>Chl</span><span><i style="background:#c084fc"></i>O₂</span></span></div>
        <canvas class="chart-canvas" id="ch-bgc"></canvas>
      </div>` : ''}
      <div class="note-box"><i class="fa-solid fa-water"></i>Surface ~${stats.sst.toFixed(1)} °C cooling to ${stats.deepT.toFixed(1)} °C at ${inst.maxDepth} m. Sharpest gradient (thermocline) near <b style="color:var(--accent2)">${stats.tcd} m</b> — compare with the model slice at this depth.</div>
    `;
    requestAnimationFrame(() => {
      drawProfile(document.getElementById('ch-temp'),
        [{ data: inst.profile.map(r => [r.T, r.d]), color: '#fb7185', width: 2.2, dots: true }],
        { xlabel: '°C', dmax: inst.maxDepth, annotations: [
          { depth: stats.mld, label: 'MLD', color: 'rgba(56,189,248,0.8)' },
          { depth: stats.tcd, label: 'thermocline', color: 'rgba(251,191,36,0.8)' }] });
      drawProfile(document.getElementById('ch-sal'),
        [{ data: inst.profile.map(r => [r.S, r.d]), color: '#4ade80', width: 2.2, dots: true }],
        { xlabel: 'PSU', dmax: inst.maxDepth });
      if (inst.hasBGC) {
        const chl = inst.profile.filter(r => r.chl !== undefined);
        drawProfile(document.getElementById('ch-bgc'),
          [{ data: chl.map(r => [r.chl / Math.max(...chl.map(x => x.chl)), r.d]), color: '#a3e635', width: 2 },
           { data: chl.map(r => [r.oxy / 240, r.d]), color: '#c084fc', width: 2 }],
          { xlabel: 'normalized', dmax: Math.min(1000, inst.maxDepth), vmin: 0, vmax: 1.05 });
      }
    });
  } else if (tab === 'compare') {
    const rowsT = inst.profile.map(r => ({ d: r.d, misfit: r.T - tempF(inst.lon, inst.lat, r.d, tn) }));
    const rowsS = inst.profile.map(r => ({ d: r.d, misfit: r.S - salF(inst.lon, inst.lat, r.d, tn) }));
    const rmseT = Math.sqrt(rowsT.reduce((s, r) => s + r.misfit ** 2, 0) / rowsT.length);
    const rmseS = Math.sqrt(rowsS.reduce((s, r) => s + r.misfit ** 2, 0) / rowsS.length);
    const bias = rowsT.reduce((s, r) => s + r.misfit, 0) / rowsT.length;
    body.innerHTML = `
      <div class="note-box"><i class="fa-solid fa-code-compare"></i><b>Observation-minus-Model (O−B)</b> diagnostics against the co-located GODAS-IO analysis column at the current time step — the innovation feedback a forecaster checks before trusting the field.</div>
      <div class="stat-strip">
        <div class="stat-cell"><div class="sv">${rmseT.toFixed(2)}°</div><div class="sk">T RMSE</div></div>
        <div class="stat-cell"><div class="sv">${bias >= 0 ? '+' : ''}${bias.toFixed(2)}°</div><div class="sk">T bias</div></div>
        <div class="stat-cell"><div class="sv">${rmseS.toFixed(3)}</div><div class="sk">S RMSE</div></div>
      </div>
      <div class="chart-block">
        <div class="chart-title">TEMPERATURE — OBS vs MODEL
          <span class="lgd"><span><i style="background:#fb7185"></i>obs</span><span><i style="background:#38bdf8"></i>model</span></span></div>
        <canvas class="chart-canvas" id="ch-cmp-t"></canvas>
      </div>
      <div class="chart-block">
        <div class="chart-title">T MISFIT (O−B)</div>
        <canvas class="chart-canvas" id="ch-mis-t"></canvas>
      </div>
      <div class="chart-block">
        <div class="chart-title">SALINITY — OBS vs MODEL
          <span class="lgd"><span><i style="background:#4ade80"></i>obs</span><span><i style="background:#38bdf8"></i>model</span></span></div>
        <canvas class="chart-canvas" id="ch-cmp-s"></canvas>
      </div>
      <div class="note-box" style="border-color:rgba(52,211,153,.25);background:rgba(52,211,153,.06)"><i class="fa-solid fa-circle-check" style="color:var(--good)"></i>${rmseT < 0.35 ? 'Model column agrees closely with this profile — innovations within assimilation tolerance.' : 'Noticeable misfit in the thermocline — this profile would materially correct the analysis.'}</div>
    `;
    requestAnimationFrame(() => {
      const modelT = inst.profile.map(r => [tempF(inst.lon, inst.lat, r.d, tn), r.d]);
      const modelS = inst.profile.map(r => [salF(inst.lon, inst.lat, r.d, tn), r.d]);
      drawProfile(document.getElementById('ch-cmp-t'),
        [{ data: modelT, color: '#38bdf8', width: 2, dash: [5, 4] },
         { data: inst.profile.map(r => [r.T, r.d]), color: '#fb7185', width: 2.2 }],
        { xlabel: '°C', dmax: inst.maxDepth });
      drawMisfit(document.getElementById('ch-mis-t'), inst.profile.map(r => ({ d: r.d, misfit: r.T - tempF(inst.lon, inst.lat, r.d, tn) })), { unit: '°C', minScale: 0.3 });
      drawProfile(document.getElementById('ch-cmp-s'),
        [{ data: modelS, color: '#38bdf8', width: 2, dash: [5, 4] },
         { data: inst.profile.map(r => [r.S, r.d]), color: '#4ade80', width: 2.2 }],
        { xlabel: 'PSU', dmax: inst.maxDepth });
    });
  } else if (tab === 'ts') {
    body.innerHTML = `
      <div class="note-box"><i class="fa-solid fa-diagram-project"></i><b>Θ–S diagram</b> with σθ isopycnals. Water-mass fingerprint of this profile — Arabian Sea High-Salinity Water appears as the salinity maximum near σθ ≈ 24–25.</div>
      <div class="chart-block">
        <canvas class="chart-canvas" id="ch-ts" style="height:260px"></canvas>
      </div>
      <div class="insp-kv">
        <div class="kv"><div class="k">σθ surface</div><div class="v">${inst.profile[0].sigma.toFixed(2)} <small>kg m⁻³</small></div></div>
        <div class="kv"><div class="k">σθ at depth</div><div class="v">${inst.profile[inst.profile.length - 1].sigma.toFixed(2)} <small>kg m⁻³</small></div></div>
      </div>`;
    requestAnimationFrame(() => drawTS(document.getElementById('ch-ts'), inst.profile, { height: 260 }));
  } else {
    const rows = inst.kind === 'argo' ? [
      ['Platform type', 'APEX-11 profiling float'], ['WMO ID', inst.wmo], ['Programme', inst.program],
      ['DAC', 'INCOIS, Hyderabad'], ['Cycle number', inst.cycle], ['Park depth', '1000 dbar'],
      ['Profile depth', inst.maxDepth + ' dbar'], ['Cycle period', '10 days'],
      ['Sensors', inst.hasBGC ? 'CTD (SBE-41CP) + Chl-a fluor., O₂ optode' : 'CTD (SBE-41CP)'],
      ['Battery', inst.battery + ' V'], ['Data mode', inst.dataMode], ['QC status', inst.qc],
      ['Telemetry', 'Iridium SBD'], ['Format', 'Argo NetCDF v3.1 (CF-1.8)'],
      ['GDAC sync', 'ftp.ifremer.fr · usgodae.org']
    ] : inst.kind === 'glider' ? [
      ['Platform type', 'Seaglider SG-series'], ['Mission', inst.program], ['Pilot', inst.pilot],
      ['Dive number', inst.dive], ['Max dive depth', inst.maxDepth + ' m'],
      ['Horizontal speed', inst.speed + ' m s⁻¹'], ['Sensors', 'CTD, Chl-a fluorometer, O₂ optode'],
      ['Battery', inst.battery + ' %'], ['Data mode', inst.dataMode], ['QC status', inst.qc],
      ['Telemetry', 'Iridium RUDICS'], ['Format', 'EGO NetCDF (CF-1.8)']
    ] : [
      ['Platform type', 'RAMA surface mooring (ATLAS/T-Flex)'], ['Array', inst.program],
      ['Nominal position', fmtLL(inst.lon, inst.lat)], ['Subsurface sensors', 'T/C at 12 depths to 500 m'],
      ['Met sensors', 'Wind, AT, RH, SWR, rain'], ['Telemetry', 'GTS hourly'],
      ['Data mode', inst.dataMode], ['QC status', inst.qc], ['Format', 'OceanSITES NetCDF']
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
  const tn = state.timeIdx / (TIME.steps - 1);
  // sample field on ocean points at current depth
  let sum = 0, mn = Infinity, mx = -Infinity, n = 0;
  let mnLoc = null, mxLoc = null;
  for (let la = -27; la <= 29; la += 2.2) {
    for (let lo = 39; lo <= 111; lo += 2.2) {
      const bd = Bathy.at(lo, la);
      if (bd > -state.depth - 5 || bd > -10) continue;
      const val = fieldValue(state.varId, lo, la, state.depth, tn, bd);
      sum += val; n++;
      if (val < mn) { mn = val; mnLoc = [lo, la]; }
      if (val > mx) { mx = val; mxLoc = [lo, la]; }
    }
  }
  const mean = n ? sum / n : 0;
  const grid = UI.$('stats-grid');
  grid.innerHTML = `
    <div class="sg-cell"><div class="v" style="color:${v.color}">${v.fmt(mean)}<small> ${v.unit}</small></div><div class="k">domain mean @ ${state.depth} m</div></div>
    <div class="sg-cell"><div class="v">${n.toLocaleString()}<small> px</small></div><div class="k">wet cells sampled</div></div>
    <div class="sg-cell"><div class="v" style="color:#38bdf8">${v.fmt(mn)}</div><div class="k">min · ${mnLoc ? fmtLL(mnLoc[0], mnLoc[1]) : ''}</div></div>
    <div class="sg-cell"><div class="v" style="color:#fb7185">${v.fmt(mx)}</div><div class="k">max · ${mxLoc ? fmtLL(mxLoc[0], mxLoc[1]) : ''}</div></div>
    <div class="sg-cell sg-wide"><div class="v">${Fleet.all.length}<small> platforms</small></div><div class="k">obs in domain · ${Fleet.argo.length} Argo / ${Fleet.gliders.length} gliders / ${Fleet.moorings.length} RAMA</div></div>
  `;
  UI.$('spark-label').textContent = `Domain-mean ${v.name} @ ${state.depth} m across the 10-day window`;
  const vals = [];
  for (let i = 0; i < TIME.steps; i += 2) {
    let s = 0, c = 0;
    for (let la = -24; la <= 28; la += 5.5) for (let lo = 42; lo <= 108; lo += 5.5) {
      const bd = Bathy.at(lo, la);
      if (bd > -state.depth - 5) continue;
      s += fieldValue(state.varId, lo, la, state.depth, i / (TIME.steps - 1), bd); c++;
    }
    vals.push(c ? s / c : 0);
  }
  drawSpark(UI.$('stats-spark'), vals, { color: v.color, fill: v.color + '20', marker: Math.round(state.timeIdx / 2) });
}

/** Live solar readout: elevation dial, phase, subsolar point. Cheap — called
 *  a few times a second from the render loop, not per frame. */
export function refreshSolar(UI) {
  if (!UI) return;
  const r = Atmos.readout(75, 1);
  const studio = Atmos.mode !== 'solar';
  UI.$('sr-phase').textContent = studio ? 'Studio light' : r.phase;
  UI.$('sr-el').textContent = studio ? '42.0°' : r.el.toFixed(1) + '°';
  UI.$('sr-az').textContent = studio ? '305°' : Math.round(r.az) + '°';
  UI.$('sr-sub').textContent = studio ? 'fixed key light'
    : `${Math.abs(r.subLat).toFixed(1)}°${r.subLat >= 0 ? 'N' : 'S'} ${Math.abs(r.subLon).toFixed(1)}°${r.subLon >= 0 ? 'E' : 'W'}`;
  // dial: sun dot rides an arc, elevation −20..90 mapped to the dial height
  const sun = UI.$('sr-sun');
  const el = studio ? 42 : r.el;
  const az = studio ? 305 : r.az;
  const f = Math.min(1, Math.max(0, (el + 20) / 110));
  const ang = (az - 90) * Math.PI / 180;
  const rad = 15 * Math.cos(Math.min(1, f) * Math.PI * 0.5) + 4;
  sun.style.left = `calc(50% + ${Math.cos(ang) * rad}px)`;
  sun.style.top = `calc(50% - ${f * 26 - 4}px)`;
  const night = el < -6, gold = el >= -6 && el < 8;
  sun.style.background = night ? '#5f7ea6' : gold ? '#ffb15e' : '#ffe6a8';
  sun.style.boxShadow = `0 0 ${night ? 6 : 14}px ${night ? '#4d6d94' : gold ? '#ff9a3c' : '#ffd77a'}`;
  UI.$('sr-phase').style.color = night ? '#7f9dc0' : gold ? '#ffb15e' : '#ffe6a8';
}

// ============================================================ modals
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
  document.getElementById('modal-icon').style.color = 'var(--accent)';
  document.getElementById('modal-body').innerHTML = html;
  document.getElementById('modal-scrim').classList.add('open');
}

function showSources() {
  openModal('Data Source Registry', 'fa-database', `
    <h4>Live pipelines (mock-fed in this prototype)</h4>
    <div class="src-item"><span class="si-ic" style="background:rgba(34,211,238,.12);color:var(--accent)"><i class="fa-solid fa-cube"></i></span>
      <span><div class="si-name">INCOIS-GODAS Indian Ocean Analysis</div><div class="si-desc">NetCDF-4 (CF-1.8) · 0.125° × 40 z-levels · 6-hourly · via OPeNDAP/THREDDS</div></span>
      <span class="si-status badge live">● connected</span></div>
    <div class="src-item"><span class="si-ic" style="background:rgba(251,146,60,.12);color:#fb923c"><i class="fa-solid fa-location-crosshairs"></i></span>
      <span><div class="si-name">Argo GDAC (INCOIS DAC mirror)</div><div class="si-desc">Argo NetCDF v3.1 profile files · real-time + delayed mode · ERDDAP tabledap</div></span>
      <span class="si-status badge live">● connected</span></div>
    <div class="src-item"><span class="si-ic" style="background:rgba(250,204,21,.12);color:#facc15"><i class="fa-solid fa-paper-plane"></i></span>
      <span><div class="si-name">INCOIS Glider Ops</div><div class="si-desc">EGO NetCDF + ASCII engineering telemetry · Iridium RUDICS feed</div></span>
      <span class="si-status badge live">● connected</span></div>
    <div class="src-item"><span class="si-ic" style="background:rgba(192,132,252,.12);color:#c084fc"><i class="fa-solid fa-anchor"></i></span>
      <span><div class="si-name">RAMA / OMNI mooring array</div><div class="si-desc">OceanSITES NetCDF · GTS hourly · NOAA PMEL–INCOIS</div></span>
      <span class="si-status badge live">● connected</span></div>
    <div class="src-item"><span class="si-ic" style="background:rgba(52,211,153,.12);color:#34d399"><i class="fa-solid fa-mountain"></i></span>
      <span><div class="si-name">Bathymetry — ETOPO / GEBCO subset</div><div class="si-desc">Real elevation grid (this prototype ships an actual 0.125° ETOPO1-derived grid)</div></span>
      <span class="si-status badge live">● loaded</span></div>
    <h4>Extensible parser registry</h4>
    <p>Each source is a plugin implementing <code>parse() → {geometry, levels, values, meta}</code>. Adding CTD casts, HF-radar surface currents, ADCP sections or ML-derived products requires only a new parser module — the 3D engine, colorbars and inspector UI bind automatically. Interfaces follow <code>OGC WMS/WCS</code> and <code>CF conventions</code> for interoperability with national/international portals.</p>
  `);
}

function showHelp() {
  openModal('About VARUNA', 'fa-circle-info', `
    <p><b style="color:var(--text)">VARUNA</b> — Volumetric Analysis &amp; Rendering of Underwater Numerical Assets — is a browser-native 3D platform that unifies INCOIS numerical ocean model fields with in-situ observations (Argo, gliders, moorings) in one interactive environment. Built for SIH Problem Statement <code>26067</code> (MoES / INCOIS).</p>
    <h4>Why it matters</h4>
    <p>Forecasters currently juggle desktop 2D tools to compare model output against instrument profiles. VARUNA renders the full water column — thermocline, OMZ, monsoon currents — and lets you click any float to see obs-vs-model diagnostics instantly. Faster correlation → faster advisories (hazards, SAR, fisheries, climate).</p>
    <h4>Controls</h4>
    <p>
    <span class="kbd">drag</span> orbit · <span class="kbd">right-drag</span> pan · <span class="kbd">scroll</span> zoom · <span class="kbd">click</span> beacons to inspect<br/>
    <span class="kbd">Space</span> play/pause · <span class="kbd">←</span><span class="kbd">→</span> time step · <span class="kbd">[</span><span class="kbd">]</span> depth · <span class="kbd">1–5</span> variables · <span class="kbd">/</span> search · <span class="kbd">G</span> guided tour</p>
    <h4>Technology</h4>
    <p>Three.js WebGL2 volumetrics &amp; GPU field shaders · real ETOPO bathymetry grid · marching-cubes isosurfaces · CPU particle advection for currents · zero client-side install. The mock data engine emulates a GODAS-style analysis; swapping in real NetCDF/OPeNDAP endpoints changes no UI code.</p>
    <h4>Prototype notice</h4>
    <p>All ocean fields and observations are physically-structured simulations for demonstration. Bathymetry/coastline are real (ETOPO1-derived).</p>
  `);
}
