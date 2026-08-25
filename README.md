# VARUNA — 3D Ocean Intelligence Platform

**SIH Problem Statement 26067 (INCOIS / Ministry of Earth Sciences)** — a web-based interactive 3D visualization platform integrating numerical ocean model outputs and in-situ observations for the Indian Ocean.

## Project Overview
- **Name**: VARUNA (Visualization & Analysis of Regional Underwater Numerical-model Assets)
- **Goal**: Give oceanographers, forecasters and students an immersive, judge-ready way to explore 4-D ocean state (lon × lat × depth × time) with real bathymetry, model fields and observation platforms — entirely in the browser.
- **Stack**: Hono + Vite + Cloudflare Pages · Three.js 0.160 (CDN importmap) · Chart.js · zero build-time bundling of frontend JS (ES modules)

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
| Guidance | 10-step guided tour, compass, place labels with distance fade |

## URLs
- **Local dev**: http://localhost:3000 (PM2 → `wrangler pages dev dist`)
- **Public sandbox URL**: obtained via GetServiceUrl (1-hour sandbox lifetime)

## Data Architecture
- **Data models**: analytic ocean model implemented twice — in JS (`ocean-model.js`) for probes/charts and in GLSL for shaders — kept strictly in sync; realistic structures (thermocline, equatorial undercurrent, coastal upwelling, monsoon currents, OMZ)
- **Storage**: static assets only (bathymetry binary + JSON metadata in `public/static/data/`); no backend state — frontend-only prototype by design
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
```

## Deployment
- **Platform**: Cloudflare Pages (frontend-only, no bindings needed)
- **Status**: ✅ Active in sandbox
- **Tech Stack**: Hono + TypeScript + Three.js + TailwindCSS-free custom dark UI
- **Last Updated**: 2026-08-25
