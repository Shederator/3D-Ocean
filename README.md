# VARUNA — 3D Ocean Intelligence Platform

**SIH Problem Statement 26067 (INCOIS / Ministry of Earth Sciences)** — a web-based interactive 3D visualization platform integrating numerical ocean model outputs and in-situ observations for the Indian Ocean.

## Project Overview
- **Name**: VARUNA (Visualization & Analysis of Regional Underwater Numerical-model Assets)
- **Goal**: Give oceanographers, forecasters and students an immersive, judge-ready way to explore 4-D ocean state (lon × lat × depth × time) with real bathymetry, model fields and observation platforms — entirely in the browser.
- **Stack**: Hono + Vite + Cloudflare Pages · Three.js 0.160 (CDN importmap) · Chart.js · zero build-time bundling of frontend JS (ES modules)

## The World Around the Block (new)
The study domain used to render as a hard-edged block floating in an empty void — Africa was amputated mid-continent and the lighting was a single fixed lamp. It is now a **specimen block sitting in a real, lit world**:

- **Regional context map** — a second ETOPO grid (`world.bin`, 0.3°, ‑12→172°E, 60°S→56°N: Africa, Arabia, the Himalaya, Indochina, Australia) renders as a muted relief plate slightly *below* domain sea level, punched out under the block so there is no z-fighting or doubled coastline. It fades with distance from the domain edge **and** with a radial vignette, so the world dissolves into the fog instead of ending at a rectangle. A soft pulsing halo hugs the domain footprint ("you are here"), and sparse tracked labels (AFRICA, HIMALAYA, AUSTRALIA…) fade in only when zoomed out.
- **A real sun** — `atmosphere.js` implements the **NOAA/Spencer solar-position algorithm**. The subsolar point is computed for the *current model timestep*, so the **day/night terminator physically sweeps the domain as the timeline plays**. Solar elevation drives the sky (day gradient → twilight → night starfield), a real sun disk with forward glow, water reflection colour, sun-glitter azimuth, and golden-hour warmth on the terminator. Night is deliberately *moonlit*, never black — the data must stay readable.
- **Monsoon cloud canopy** — a single lit plane whose coverage follows **August SW-monsoon climatology** (ITCZ band, Western-Ghats and Bay-of-Bengal convection, subtropical dry zone), drifting on the monsoon jet with fake self-shadowing and sunset rim light. It casts **soft shadows that dapple the ocean, terrain and context map**, and thins at grazing angles so it never curtains the data.
- **One shared sun, everywhere** — terrain, ocean surface, diorama walls, water glass, context map *and* the three.js lights that shade the instrument models all read the same `Atmos.U` uniform block, so nothing can drift out of sync.
- **Cinematic layer** — an arrival shot (the world fades up while the camera pulls from an orbital establishing view down to the working three-quarter, ~4.6 s, cancelled by any input) plus an opt-in **turntable orbit** for kiosk/demo mode that yields instantly to the operator.
- **Environment panel** — Model-sun ⇄ Studio lighting, a live solar readout (elevation dial, phase, azimuth, subsolar point), monsoon cloud-cover slider, context-map toggle and the cinematic-orbit button.

> Perf note: the added shaders are deliberately cheap — cloud *shadows* use one low-frequency noise band rather than the full 3-octave field, and the context plate is coarsely tessellated since it is only ever a fading backdrop. Whole scene: **~500 draw calls, 630 k triangles, 22 programs**. Both clouds and the context map can be switched off from the UI.

## The 3D Scene (crown jewel)
- **Real bathymetry**: ETOPO-derived 592×464 int16 grid at 0.125° (lon 38–112°E, lat 28°S–30°N), streamed as `bathy.bin` + metadata
- **Dual-grid architecture**: a smoothed *display* grid (tanh peak compression + separable gaussian) drives rendering, while the *raw* grid drives all science (probes, coastline, water masks) — beauty without sacrificing accuracy
- **Analytic terrain normals**: per-vertex gradients → buttery-smooth shading on a 480×376 displaced mesh (hypsometric land ramp, slope-rock blending, depth contours, value-noise detail)
- **Diorama skirt**: the domain renders as a museum block — perimeter walls show a stratified water column (surface rim glow, 500/1000 m depth strata) above a smoothed seafloor contact line, and warm layered sediment/crust/basement below it; closed with a bottom cap at 7 900 m
- **Ocean surface**: 4-directional wave synthesis, per-fragment coastline mask, depth-tinted color, fresnel, sun glitter, animated coastal foam
- **Sky**: procedural star dome; ACES tonemapping; exponential fog

## Feature Set (all functional)
| Area | Details |
|---|---|
| Variables | Temperature, Salinity, Current Speed, Chlorophyll-a, Dissolved O₂ |
| Render modes | Depth slice · Volume · Isosurface · Vertical section |
| Depth navigator | 40 stretched z-levels, 2 m – 5 500 m, zone labels (epipelagic → abyssal) |
| Time | 41 steps × 6 h from 19 Aug 2026 00Z, animated playback, speed control |
| Currents | Three toggleable layers sharing one cyan→aqua→cream speed ramp: pencil-stroke flow particles (tapered ribbons, thick head → pointed tail, magnitude-responsive density/length/width), RK2 streamlines with animated direction pulses, and flat 2D dart vector glyphs with a dark underlay for legibility |
| Observations | Argo floats, gliders, moorings — clickable, with T/S profile charts and obs-vs-model comparison |
| Analysis | Interactive colorbar editing, domain statistics, float/region search |
| Environment | Model-time sun (NOAA solar geometry) with live day/night terminator · monsoon cloud canopy + shadows · regional context map · studio-light fallback |
| Cinematics | Arrival reveal, optional turntable orbit for demos |
| Guidance | 11-step guided tour, compass, place labels with distance fade |

## URLs
- **Local dev**: http://localhost:3000 (PM2 → `wrangler pages dev dist`)
- **Public sandbox URL**: obtained via GetServiceUrl (1-hour sandbox lifetime)

## Data Architecture
- **Data models**: analytic ocean model implemented twice — in JS (`ocean-model.js`) for probes/charts and in GLSL for shaders — kept strictly in sync; realistic structures (thermocline, equatorial undercurrent, coastal upwelling, monsoon currents, OMZ)
- **Storage**: static assets only (domain bathymetry + regional context grid as binaries + JSON metadata in `public/static/data/`); no backend state — frontend-only prototype by design
- **Solar model**: NOAA/Spencer equation-of-time + declination → subsolar point → per-fragment solar zenith in GLSL (the terminator costs ~10 ops, no shadow maps)
- **Data flow**: `bathy.bin` → Float32 GPU texture + JS bilinear sampler → terrain/water/skirt shaders + science probes

## User Guide
1. Open the app — the guided tour button (top-right) walks through all 10 features.
2. Pick a **variable** (left panel), then a **render mode** (Slice / Volume / Isosurface / Section).
3. Drag the **depth navigator** to dive 2 m → 5 500 m; press **play** on the timeline for the 10-day animation.
4. Click any **Argo float / glider / mooring** for its profile chart and model comparison.
5. Orbit / zoom freely — the diorama block shows the bathymetric cross-section on its walls.

## Development
```bash
npm run build                       # vite build → dist/
pm2 start ecosystem.config.cjs      # wrangler pages dev dist on :3000

python3 tools/make_bathy.py         # rebuild domain bathymetry  (public/static/data/bathy.bin)
python3 tools/make_world.py         # rebuild regional context   (public/static/data/world.bin)
node tools/shot_quick.mjs far       # headless visual check → tools/shots/
```

### Frontend module map
| Module | Responsibility |
|---|---|
| `scene.js` | terrain, diorama skirt, water surface, coastline, graticule, labels |
| `atmosphere.js` | solar geometry, sky, cloud canopy, shared `SOLAR_GLSL` chunk |
| `world.js` | regional context relief plate, domain halo, context labels |
| `cinematic.js` | arrival reveal, turntable orbit |
| `fields.js` · `particles.js` · `markers.js` | model fields, currents, instruments |
| `ocean-model.js` | analytic ocean model (JS + GLSL, kept in sync) |

## Deployment
- **Platform**: Cloudflare Pages (frontend-only, no bindings needed)
- **Status**: ✅ Active in sandbox
- **Tech Stack**: Hono + TypeScript + Three.js + TailwindCSS-free custom dark UI
- **Last Updated**: 2026-08-25
