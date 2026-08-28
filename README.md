# VARUNA — 3D Ocean Intelligence Platform

**SIH Problem Statement 26067 (INCOIS / Ministry of Earth Sciences)** — a web-based interactive 3D visualization platform integrating numerical ocean model outputs and in-situ observations for the Indian Ocean.

## Project Overview
- **Name**: VARUNA (Visualization & Analysis of Regional Underwater Numerical-model Assets)
- **Goal**: Give oceanographers, forecasters and students an immersive, judge-ready way to explore 4-D ocean state (lon × lat × depth × time) with real bathymetry, model fields and observation platforms — entirely in the browser.
- **Stack**: Hono + Vite + Cloudflare Pages · Three.js 0.160 (CDN importmap) · custom canvas chart engine · zero build-time bundling of frontend JS (ES modules)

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
| Time | 73 pentads (full annual cycle, monsoon-aware climatology), animated playback, speed control, monsoon-regime band · **honest time semantics**: a live *today* tick and hatched **OUTLOOK** shading mark every pentad beyond the current date — past pentads are ANALYSIS, the current one is NOW, future ones are explicitly labelled climatological outlook, never fake observations |
| Currents | Three toggleable layers sharing one cyan→aqua→cream speed ramp: pencil-stroke flow particles (tapered ribbons, thick head → pointed tail, magnitude-responsive density/length/width), RK2 streamlines with animated direction pulses, and flat 2D dart vector glyphs with a dark underlay for legibility |
| Observations | **The complete active in-basin fleet, all real**: every Argo float reporting in the last 30 days (~390, incl. BGC), IOOS Glider DAC missions, every RAMA mooring site reporting via GTS, and GO-SHIP/CCHDO full-depth CTD casts — clickable, with T/S profile charts, drift-trajectory / mission-track mini-map on real bathymetry, real-unit Chl-a & O₂ profiles, obs-vs-model comparison, and CSV / JSON / PNG export |
| **Playback-integrated platforms** | Argo floats and gliders **move with the timeline** along their real GPS fix history (`positionAt()` interpolates strictly between observed surfacings — never extrapolated); travelled track renders bright, future track faint, with a drop-line at the playback position; platforms outside their observed window dim and are honestly labelled *held (pre/post)*. RAMA moorings stay fixed but their inspector profile follows the **real monthly-mean T/S series** of the playback month (11/11 sites, OSMC GTS feed). The inspector header, profile chart and model comparison all track the playback position live |
| Marker engine | **Permanent cartographic glyphs + proximity 3D reveal, zero clutter**: the entire fleet renders as ONE GPU Points draw call of SDF-antialiased glyphs (circle = Argo, diamond = glider, square = mooring, hexagon = CTD) at near-constant screen size — the permanent representation at every zoom. Moving the pointer within a radius of a marker (or selecting it) pops up its actual miniature 3D platform model with a spring ease; it folds away when the pointer leaves. Models are the original platform miniatures (capsule Argo float, winged glider hull, RAMA discus buoy, CTD rosette cage — each on its waterline ring) rendered via one InstancedMesh per kind (≤4 extra draw calls total). The selected platform gets the twin rotating engineering rings. Hover tooltips and picking are pure 2D screen-space math — no per-marker scene objects, no raycasting — so the fleet scales to tens of thousands of platforms without frame-rate loss |
| **Point analysis** (`P`) | Click-to-probe any ocean cell: full-column profile, annual cycle chart, MLD / thermocline depth / TCHP stat strip, all-variables table, 2 CSV exports + chart PNG |
| **Transect analysis** (`T`) | Draw a custom A→B line: live 3D GPU curtain follows the line (with A/B endpoint pins + labels in the scene), DPR-correct 2D vertical section heatmap with bilinear smoothing, km distance axis and live hover readout (distance · depth · value · lat/lon), surface value + seafloor depth along track, section CSV, section PNG, swap A↔B |
| **Area statistics** (`R`) | Draw a region box: mean / min / max / σ / wet-cell count, distribution histogram with mean line + ±1σ band, annual cycle of area mean, extrema locations, grid + annual CSVs + chart PNG |
| **Hazards & prediction** (`H`) | **Prognostic prediction console** — every product generated at the selected playback timestamp from the real ocean state (no replay of historical storms): ① **predicted systems** — the engine scans both basins for the calibrated formation probability P (**VARUNA-GEN v3**: OGP thermodynamic index blended with the smoothed 36-yr observed seasonal rate from **184 quality-controlled IBTrACS genesis events 1990–2025**, West-Pacific crossover systems removed, **× a year-conditioning multiplier** `exp(β·[DMI, OGP-anomaly])` clamped to [1/1.8, 1.8] — DMI is the real published Dipole Mode Index (HadISST via NOAA PSL) and the OGP anomaly is the z-scored departure of the viewed year's basin-mean genesis potential from the **genuine per-year GODAS fields**, so the probability finally differs between years; covariates & ridge (λ=0.05) selected by 36-year leave-one-year-out spec search, graceful fallback to climatology when an index is unpublished); when P ≥ 6 % it seeds a model-generated system at the refined OGP maximum and integrates a **+120 h track & intensity forecast** (**VARUNA-CLIPER v2** track: anomaly-decay persistence riding on a 3-D lat×lon×day-of-year Gaussian-kernel steering climatology from **49 real IBTrACS tracks 2019–2025**, leave-one-out per storm — extending training to 1990+ was tested and *rejected*: paired 72 h error 423→428 km; **VARUNA-SHIPS-lite v2** intensity fed by real TCHP/SST/D26 along the predicted path, DeMaria–Kaplan MPI cap, inland decay — all constants selected by backtest sweep), drawn in 3D with a dashed track, 24-hourly minis, landfall ring + parametric surge estimate on real shelf bathymetry, and a cone sized from the model's **own backtested 67th-percentile errors** (NHC convention) ② **dual backtests** (collapsible "Model verification") — *track/intensity*: 727 forecasts replayed from every 12-hourly analysis of all 49 modern-era storms, beats persistence at every lead with growing margin (137 vs 153 km @24 h · 293 vs 354 km @48 h · 419 vs 579 km @72 h = **28 % skill**; Vmax MAE 23.5 vs 30.4 kt persistence @72 h), IMD MME 2023 for context; *genesis*: leave-one-year-out over 5 256 (year, basin, pentad) cells — Brier skill **+3.9 % vs the flat base rate and +0.4 % vs the seasonal climatology itself** (v2 scored exactly 0 on the second reference — it had no year information at all), **66 % of real formations captured** in the top probability quartile, calibrated reliability bins ③ **formation-probability strip** — 73-pentad **year-conditioned** P curve for the viewed year vs the observed 36-yr rate, with the viewed season's **actual genesis events as basin-coloured markers**, the year's covariates (DMI · ONI · OGP σ-anomalies → per-basin multipliers) printed underneath, and current-pentad marker ④ **risk dashboard** — 6 tiles (cyclone · heatwave · bleaching · HAB · hypoxia · rough seas) recomputed per pentad from the real fields ⑤ advisory cards (predicted system w/ surge & landfall, genesis, MHW, coral HotSpot, HAB/upwelling, OMZ shoaling, monsoon swell) ⑥ layer toggles (cone · OGP field · TCHP · historical training tracks, off by default) · intensity chart · bulletin+backtest JSON export |
| **Advisories & alerts** (`B`) | **Standalone Advisories tab** beside Hazards — plain-language operational advisories regenerated from the real ocean state at the selected timestamp (predicted-system watch/warning with landfall & surge, marine heatwave, coral HotSpot, HAB/upwelling, OMZ hypoxia, monsoon seas), each card with level chip + evidence + recommended action. **Telegram field-team relay** via `@varuna1_bot`: a non-technical bulletin (hazard assessment · search-and-rescue support · fishery advisory — no jargon, no coordinates, friendly place names like "the Odisha coast near Paradip") **pinned to the live "now" pentad — completely independent of whatever timestamp the operator is exploring** (a 10-minute watchdog re-evaluates today's real conditions; timeline scrubbing/playback can never trigger a send). Delivered **at most once per unique bulletin** (persisted dedupe ledger survives reloads): ① one on-duty digest per operator per day and ② one message per NEW live warning/severe alert, rate-limited 90 s. While exploring another date the panel shows a pin notice and the manual "Send today's live bulletin now" button + preview still describe today's real conditions. Bot token lives **server-side only** (`TELEGRAM_BOT_TOKEN` secret) |
| Analysis extras | Interactive colorbar editing, domain statistics, float/region search |
| Guidance | 12-step guided tour (incl. analysis & hazards), compass, place labels with distance fade |

## Time Machine (per-year archive)
- **Year selector** in the bottom dock — switch the whole platform to any archived year (2019 onward as packs are staged).
- Every archive year is **genuine per-year data**: NCEP GODAS reanalysis (T/S/u/v, PSL THREDDS), ESA OC-CCI v6.0 chlorophyll (OceanWatch ERDDAP), and that year's real Argo/glider/RAMA/CTD fleet (Ifremer/IOOS/OSMC/CCHDO). O₂ honestly stays WOA23 climatology — no per-year gridded product exists.
- Year switching propagates to **everything**: GPU field textures, 73-pentad playback, instrument drift/profiles, hazard console (field caches invalidated, that season's IBTrACS storms emphasised), advisories, analytics, share links (`#y=2021`), and the REST API (`year=` param).
- Telegram alerts stay **pinned to the live current year** — archive views never send.
- Decoded year packs are cached in memory (revisit = instant); packs are ~4.6 MB int8+gzip each.
- Pipeline: `python3 tools/build_year_data.py 2019-2026 all` (anti-fake guard refuses to pack a constant/broken fetch; partial years record `monthsReal`).
- API: `GET /api/years`, plus `year=` on `/api/point`, `/api/section`, `/api/area-stats`, `/api/timeseries`, `/api/hazards/tchp`.

## URLs
- **Local dev**: http://localhost:3000 (PM2 → `wrangler pages dev dist`)
- **Public sandbox URL**: obtained via GetServiceUrl (1-hour sandbox lifetime)

## REST API (backend-ready)
A Hono sub-app (`src/api.ts`) serves the **same analytic model** used by the frontend, with ERDDAP-style response schemas so a real NetCDF/OPeNDAP/WCS backend can be swapped in without touching the client:

| Endpoint | Returns | Production mapping |
|---|---|---|
| `GET /api/capabilities` | datasets, variables, grid, time axis | THREDDS catalog |
| `GET /api/point?lon&lat&time` | 60-level vertical profile | OPeNDAP point subset |
| `GET /api/section?lonA&latA&lonB&latB` | nx×nz vertical section grid | WCS trajectory GetCoverage |
| `GET /api/area-stats?lon0&lat0&lon1&lat1` | mean/std/min/max/n over region | WCS bbox + server-side reduce |
| `GET /api/timeseries?lon&lat&depth` | 73-pentad annual series | ERDDAP griddap |
| `GET /api/hazards/tracks` | real IBTrACS NI-basin best tracks | IBTrACS v04r01 / IMD RSMC |
| `GET /api/hazards/tchp` | 60×47 TCHP grid | derived from T(z) fields |
| `GET /api/telegram/status` | bot health + discovered subscriber chats (token stays server-side) | Telegram Bot API |
| `POST /api/telegram/status` | bot health + subscriber discovery; accepts the current `live_report` so a fresh `/start` receives the live bulletin as its first message | Telegram Bot API |
| `POST /api/telegram/notify` | relay one bulletin to every subscribed chat (client enforces once-only policy) | Telegram Bot API |
| `GET /api/live/observations` | slim live Argo fleet index (complete fleet, 30-day window) | Ifremer GDAC ERDDAP, edge-cached |
| `GET /api/live/profile/:wmo` | latest full binned profile of one float | Ifremer GDAC ERDDAP, edge-cached |

All responses carry `schema: "varuna.*.v1"` + `provenance` metadata.

## Instant Live-Data Architecture (three tiers)
Fetching hundreds of platforms from ERDDAP takes tens of seconds — the user never waits for it:
1. **T0 — shipped snapshot**: `public/static/data/real/observations.json` (built offline by `tools/build_real_data.py`) boots the full fleet with **zero** upstream latency.
2. **T1 — edge cache**: `/api/live/*` answers from the Cloudflare Cache API (15-min TTL) — warm hits return in milliseconds.
3. **T2 — stale-while-revalidate**: on a stale hit the Worker returns the cached copy instantly and refreshes upstream ERDDAP in the background via `executionCtx.waitUntil()`.

The frontend boots from T0, then quietly merges the live index over the snapshot (`refreshFleet()` → markers rebuilt, floats moved to newest positions, brand-new floats added), and lazily hydrates a float's newest full profile the moment it is clicked (`/api/live/profile/:wmo`). Result: **instant first paint, genuinely live data.**

## Real Data Pipeline (`tools/build_real_data.py`)
| Stage | Source | What ships |
|---|---|---|
| `argo` | Ifremer Argo GDAC ERDDAP (`ArgoFloats`, `ArgoFloats-synthetic-BGC`) | the **complete** active fleet, latest cycle per float, 30-day window; BGC floats get chl/oxy, BGC 404s fall back to core T/S — no float dropped |
| `gliders` | IOOS Glider DAC ERDDAP | all missions whose track **overlaps** the basin, clipped to domain |
| `moorings` | NOAA OSMC ERDDAP (RAMA via GTS) | every RAMA site that reported within 365 days |
| `ctd` | CCHDO GO-SHIP via OSMC ERDDAP | full-depth (≤ 6000 m) reference T/S/O₂ casts |
| `obs` | — | assembles `observations.json` (`varuna.observations.v4`) with counts + per-source provenance |

Augmentation passes (run after the main build):
- `tools/augment_observations.py` — refetches **timed glider tracks** (IOOS DAC, 6-hourly fixes with timestamps) and **RAMA monthly-mean subsurface T/S series** (OSMC, 365-day window) so playback has a real time dimension; bumps schema to `varuna.observations.v4`
- `tools/retry_moorings.py` — retry pass for sparse GTS reporters (single real reports are still real data) → **11/11 moorings** carry a monthly series
- `tools/repack_int8.py` — repacks all gridded atlases to per-(month,level)-block **int8 + gzip** (`*.i8.bin.gz` + `grid_meta_v3.json`)

All time windows are **relative to the wall clock** (`days_ago(n)`) — nothing is hardcoded to a date, nothing claims to observe the future.

## Real Data Samples (ingestion contracts)
- `public/static/data/samples/argo_profile_real_2902264.json` — genuine **Ifremer ERDDAP Argo** tabledap response (float 2902264) documenting the observation ingestion schema
- `public/static/data/samples/ibtracs_ni_real_tracks.json` — 251 genuine **NOAA NCEI IBTrACS v04r01** North-Indian-basin cyclone tracks (1990–2026) with wind/pressure/R34/RMW per fix; the steering climatology + track/intensity backtest use the **49 modern-era storms (2019+)** — extending steering training into the 1990s was tested and rejected (era drift + older best-track quality degrade the modern-era forecast) — while the full catalog feeds the genesis model and the historical reference layer
- `public/static/data/samples/ibtracs_ni_genesis.json` — 206 genuine **IBTrACS v04r01** genesis events (first fix ≥ 34 kt, 1990–2025); the engine keeps the **184 events inside the north Indian Ocean proper** (40–100°E) — the raw NI catalog also carries West-Pacific crossover systems (genesis 105–143°E) that would contaminate the Bay-of-Bengal calibration — calibrates the formation-probability curve and the leave-one-year-out genesis backtest (both regenerable via `tools/build_ibtracs.py`)
- `public/static/data/samples/climate_indices.json` — real monthly **ONI** (ENSO, NOAA CPC) and **DMI** (Indian Ocean Dipole, HadISST) indices 1980–2026 fetched from NOAA PSL (`tools/build_climate_indices.py`) — the v3 genesis year-conditioning covariates
- `public/static/data/samples/year_ogp.json` — per-year 73-pentad basin OGP profiles (peak + mean) computed from the genuine per-year GODAS field packs (`tools/build_year_ogp.mjs`) — the v3 OGP-anomaly covariate

## Time Machine (per-year archive, 1998 → present)
The year selector (bottom dock, next to the date chip) switches the ENTIRE
platform — fields, particles, fleet, hazards, advisories — to any archived year.

**End-to-end architecture (who does what):**
```
SCIENTIFIC SOURCES (public, slow, no CORS — unusable from a browser)
  NCEP GODAS reanalysis · ESA OC-CCI v6.0 chl · Ifremer Argo GDAC
  OSMC GTS mirror (RAMA) · CCHDO/GO-SHIP · IOOS Glider DAC
        │  ONE-TIME harvest+regrid: tools/build_year_data.py (build time only)
        ▼
STATIC YEAR PACKS   public/static/data/real/years/<year>/
  {temp,sal,u,v,chl}.i8.bin.gz  (~4.5 MB/yr, int8-block v3 encoding)
  observations.json             (that year's real fleet + genuine drift tracks)
  index.json                    (staged years + supported coverage range)
        │  npm run build → dist/ → deploy
        ▼
CLOUDFLARE PAGES (the only "backend" — 100% owner-controlled)
  ① edge CDN serves the immutable year packs (cache-forever)
  ② one Worker (src/api.ts) proxies the LIVE feed for the current year only
        ▼
BROWSER   decodes packs natively (DecompressionStream), swaps samplers +
          GPU textures in place; in-memory pack cache + hover/neighbour
          prefetch make revisits instant
```

**Why the app doesn't fetch from the sources directly:** the upstream servers
take minutes per year (OSMC's full-year scan times out at 150 s+), send no
CORS headers, and Workers get ~30 ms CPU — regridding netCDF there is
impossible. Past ocean state is immutable, so harvest-once → CDN is both the
fastest and the politest architecture. Only the CURRENT year needs freshness,
and it has it: the shipped snapshot boots instantly, then `liveSync()` polls
the Worker every 15 min and merges new float fixes into the map.

**Frontend behaviour:** the dropdown lists EVERY supported year (coverage
1998→last full year). Staged years are clickable; un-staged ones show
"staging…" and unlock automatically (2-min index re-poll). Archive fleets
publish progressively — Argo lands first, moorings/CTD/gliders enrich the file
in place (`partial` flag) and a 45-s self-heal poller pops them onto the map
as they arrive. Honesty rules: O₂ has no per-year product, so archive years
reuse WOA23 climatology and the provenance says so; partial years record
`monthsReal`.

**Staging a new year** (e.g. when 2026 closes):
```bash
python3 tools/build_year_data.py 2026 all   # fields + observations + index
npm run build && <deploy>                    # packs ship with the site
```

## Data Architecture
- **Gridded fields**: real climatology atlases — NOAA **WOA23** (T/S/O₂), NCEP **GODAS** (currents), NASA **MODIS-Aqua** (chlorophyll) — pentad-interpolated in JS (`ocean-model.js`) and GLSL, kept strictly in sync
- **Compact atlas encoding (v3)**: per-(month,level)-block int8 quantization + gzip cuts the 6-atlas payload **19.5 MB → 4.94 MB** (max quantization error: 0.036 °C temp, 0.030 PSU sal, 0.75 µmol/kg O₂), decoded natively in the browser via `DecompressionStream` (`decodeAtlasI8`), with automatic fallback to the legacy int16 (v2) files; boot loads bathymetry, atlases and fleet **in parallel**
- **Time semantics**: `TIME.nowIndex` is computed from the wall clock at load; `stepPhase(i)` labels each pentad `analysis` / `now` / `outlook` — the UI renders OUTLOOK/NOW badges so climatological expectation is never presented as observation
- **Diagnostics**: TCHP (ρc<sub>p</sub>∫(T−26)dz), D26 isotherm depth, mixed-layer depth (ΔT>0.2 K), thermocline depth (max |dT/dz|), IMD cyclone classification (D→SuCS)
- **Storage**: static assets (bathymetry binary + JSON metadata + real data samples in `public/static/data/`) + Worker API; Cloudflare D1 stores only Telegram subscribers, consumed update IDs, and per-recipient delivery dedupe keys
- **Data flow**: `bathy.bin` → Float32 GPU texture + JS bilinear sampler → terrain/water/skirt shaders + science probes + REST API

## User Guide
1. Open the app — the guided tour button (top-right) walks through all 12 features.
2. Pick a **variable** (left panel), then a **render mode** (Slice / Volume / Isosurface / Section).
3. Drag the **depth navigator** to dive 2 m → 5 500 m; press **play** on the timeline for the annual animation.
4. **Analysis tools** (left rail, or keys `P`/`T`/`R`): click the ocean to probe a point, draw a transect, or box a region — each opens a right-side panel with charts, statistics and CSV export.
5. **Hazards** (topbar chip, or key `H`): a prognostic prediction console — at whatever timestamp the timeline sits, the engine computes the calibrated formation probability from the real ocean state and, when conditions support it, seeds its own predicted system with a +120 h track, intensity, cone, landfall and surge estimate (clearly labelled *model-generated* — no historical storm is replayed); open “Model verification” for the full track + genesis backtest tables.
6. **Advisories** (topbar chip beside Hazards, or key `B`): plain-language advisories for the selected timestamp on screen, plus the Telegram relay — to receive alerts, open Telegram, search **@varuna1_bot** and press **START**. A new subscriber receives the current live ocean report directly instead of a generic welcome. Telegram alerts are **always pinned to today's live conditions** no matter what date you are exploring on the timeline (auto: one daily digest + one message per new live warning, delivered once; or press "Send today's live bulletin now").
7. Click any **Argo float / glider / mooring / CTD cast** for its profile chart and model comparison — Argo floats transparently pull their newest cycle from the live GDAC feed on click.
8. Watch for the **fleet-synced toast** shortly after load — the app reconciles the shipped snapshot with the live feed in the background every 15 minutes.
9. Orbit / zoom freely — the diorama block shows the bathymetric cross-section on its walls.

## Bottom Dock (time & colour controls)
The dock is built on a **fixed-geometry contract**: every group is either a
fixed width or the single flexible cell, and no group contains text whose
length varies with the data. That is what keeps the timeline from reflowing as
the year plays.

| Group | Width | Contents |
|---|---|---|
| Transport | fixed | ⏮ · play · ⏭ · pentad date chip (fixed `16ch`, e.g. `17–21 Mar 2026`) |
| Timeline | flexible | monsoon-regime hairline · 12-month strip with pentad needle · scrubber |
| Speed | fixed | 0.5× / 1× / 2× / 4× · loop toggle |
| Legend | 300 px | variable · unit · colour ramp · 5 ticks · palette button |

- The **monsoon regime** (NE / spring inter / SW / fall inter) is carried by a
  2 px colour-coded band above the months and named in tooltips, instead of the
  former row of text tabs.
- Full pentad provenance (`season · pentad n/73 · day d`) lives in the date
  chip's tooltip, so it stays available without occupying layout width.
- All dock controls share one **26 px baseline** and the `--dock-row` /
  `--dock-cap` / `--dock-pad` tokens, so the timeline and legend align optically.

## Development
```bash
npm run build                       # vite build → dist/
pm2 start ecosystem.config.cjs      # wrangler pages dev dist on :3000
node tools/dock_qa.mjs http://localhost:3000 /tmp/dockqa
#   ^ headless dock regression: sweeps all 73 pentads at 3 viewports and fails
#     if any dock cell changes width, then captures dock/palette screenshots
node tools/playback_qa.mjs
#   ^ headless playback QA: verifies i8 atlas boot, fleet counts, 11/11 mooring
#     series, argo/glider markers actually moving between pentads, month-matched
#     mooring profiles, all 5 variables + anomaly returning real seasonal values,
#     mode/variable sweep and inspector playback tracking — ALL 15 CHECKS PASS
```

## Deployment
- **Platform**: Cloudflare Pages (Worker serves the REST API; Telegram delivery uses a D1 `DB` binding)
- **Status**: ✅ Active in sandbox
- **Tech Stack**: Hono + TypeScript + Three.js + TailwindCSS-free custom dark UI
- **Last Updated**: 2026-08-28 (time machine: 28 archive years staged 1998–2025)

### End-to-end deploy guide
```bash
# 0) prerequisites: node 18+, the repo, and (optionally) python3+numpy+netCDF4
#    if you want to (re)stage year packs
git clone https://github.com/Shederator/3D-Ocean.git && cd 3D-Ocean
npm install

# 1) (optional) stage/refresh archive years — one-time, results are committed
python3 tools/build_year_data.py 2025-1998 fields   # ~2 min/year
python3 tools/build_year_data.py 2025-1998 obs      # Argo publishes first

# 2) build and test the deployable site (static assets + Worker)
npm test
npm run build                                        # → dist/

# Telegram setup (required only for bot delivery):
# - create/bind a D1 database as DB and apply migrations/0001_telegram_delivery_dedupe.sql
# - set TELEGRAM_BOT_TOKEN as a Cloudflare secret; never commit it
# - configure this token on ONE canonical deployment only

# 3) deploy — two equivalent paths:
# (a) YOUR Cloudflare account (full control, custom domains, your quota):
npx wrangler login                                   # or CLOUDFLARE_API_TOKEN
npx wrangler pages project create varuna --production-branch main   # once
npx wrangler pages deploy dist --project-name varuna

# (b) Genspark-hosted deploy (no Cloudflare account needed):
#     use the Deploy tab in the Genspark project — it publishes the same dist/

# 4) verify
curl https://<your-site>/static/data/real/years/index.json   # 28 years
curl https://<your-site>/api/live/observations               # live feed proxy
```
The ocean application itself needs no database, cron, or secret. Telegram is the
only stateful integration: its token is a server-side secret and D1 provides the
cross-isolate idempotency ledger. To update ocean data later, re-run step 1 for
the year(s) you want, rebuild, and redeploy.

### Telegram duplicate-delivery safety
- Telegram `getUpdates` batches are acknowledged with `offset = max(update_id) + 1`; `/start` no longer remains in the backlog and cannot be replayed by each status poll.
- D1 atomically claims every `update_id` and every `(dedupe_key, chat_id)` delivery before sending, so concurrent tabs and Worker isolates skip duplicates.
- The bot token is accepted only from `TELEGRAM_BOT_TOKEN`; there is no source-code fallback. If a token was ever committed, revoke it with BotFather and configure the replacement on only the canonical deployment. Revocation is required to stop old deployments that still contain the exposed token.

## Current limitations and next steps
- Telegram subscriber discovery still uses Bot API polling while the VARUNA app is active; a webhook or scheduled Worker would provide always-on subscription handling.
- Separate deployments do not share a D1 database. Do not configure the same Telegram bot token on multiple independent deployments; use one canonical bot Worker or a shared webhook service.
- Continue usability testing of the compact Hazards and Analytics panels on small tablets.

## Movement history & hydration guarantees (latest)
- **Every Argo float ships with drift trajectory** (≥2 GPS fixes; 96% have 20+). Root causes fixed:
  - dropped the `pres<=10` ERDDAP filter that 404'd for many floats (empty movement history)
  - NaN "descent" fixes no longer mask a cycle's real surfacing GPS fix
- `/api/live/profile/:wmo` now returns the full 480-day drift `trajectory` alongside the profile,
  walks up to 3 recent cycles if the newest one is thin, and answers `{available:false}` (HTTP 200,
  negative-cached) instead of 502 when a platform genuinely has no usable record.
- Frontend `hydrateMissing()` background queue: any float arriving via the slim live index gets its
  full profile + trajectory hydrated (4-way concurrent, non-blocking); floats with no usable
  upstream record are removed — no bare marker ever sits in the scene.
- Playback now steps on the raw wall clock (multi-pentad catch-up per frame), so animation speed is
  honest even on slow GPUs.
- `tools/e2e_verify.mjs`: headless end-to-end harness (boot, fleet completeness, movement history,
  playback, all variables/modes, inspector, hazards) — ALL PASS.
- `tools/predict_harness.mjs`: offline (Node) prediction-engine harness — runs the REAL browser
  modules with a fs-backed fetch polyfill and prints the full backtest suite (`--json`, `--deep`
  for per-storm diagnostics). Used to fit every model constant honestly before shipping.
- `tools/experiment_track.mjs` / `tools/experiment_genesis.mjs` / `tools/experiment_analog.mjs`:
  the parameter-sweep experiments behind VARUNA-CLIPER v2 / SHIPS-lite v2 / the genesis
  calibration — kept so every published number is reproducible.
- `tools/experiment_genesis_v3*.mjs`: the v3 year-conditioning spec search — 36-year
  leave-one-year-out comparison of covariate sets (ONI / DMI / per-year OGP anomaly, alone and
  combined), ridge strengths, per-season vs per-basin βs (per-season overfits), and multiplier caps.
  Winner: `exp(β·[DMI, OGP-anom])` per basin, ridge λ=0.05, cap 1.8 — LOO BSS vs flat base
  3.54→3.70 %, BSS vs the seasonal climatology 0→+0.16 % (shipped full-sample fit scores
  +3.9 % / +0.4 % in the in-app backtest).
- `tools/experiment_track_v3*.mjs` / `experiment_track_paired.mjs` / `experiment_steer_sweep.mjs`:
  the era analysis that *rejected* 1990s steering training (paired 72 h error 422.6→428.4 km) and
  re-confirmed the v2 kernel — negative results kept on record so the choice is auditable.
- `tools/build_climate_indices.py` / `tools/build_year_ogp.mjs`: fetch/derive the v3 covariate
  data (real ONI+DMI from NOAA PSL; per-year OGP profiles from the GODAS year packs).

## Playback integration with real data (latest)
- **Every representation is time-resolved with real data**: the five gridded variables + anomaly
  sample the real monthly atlases at the selected pentad (`tNorm(i)`); Argo/glider markers move along
  their real fix history; moorings serve the real monthly-mean profile of the playback month; and
  currents particles/streamlines/vectors advect in the time-interpolated GODAS field.
- **Honest semantics everywhere**: platform positions are interpolated only *between* observed GPS
  fixes; pentad dates are projected onto the years each platform actually reported (newest wins);
  outside a platform's observed window the marker dims and the inspector labels the shown data
  *held — nearest real fix* / *monthly mean* rather than pretending.
- **Outlook honesty (future pentads)**: pentads after today's real date are the seasonal OUTLOOK.
  The gridded fields legitimately keep changing there — they are the *real* WOA23/GODAS/MODIS
  monthly climatology for those calendar dates (a seasonal expectation, clearly badged OUTLOOK —
  not fake data). But future *platform positions* are unknowable, so **no Argo/glider marker moves
  past today**: `positionAt()` returns `held:'future'` beyond `TIME.nowIndex`, the marker holds at
  its newest real GPS fix and dims, mooring profiles are labelled *outlook · monthly mean*, and a
  one-time toast explains the semantics when playback first crosses into the future.
- **Instant loading**: 19.5 MB int16 atlases → 4.94 MB int8+gzip (v3) decoded with the browser-native
  `DecompressionStream`; boot fetches bathymetry, atlases and fleet in parallel.
- **Cloudflare Workers wall-clock fix**: Workers freeze `Date.now()` during module init (all API
  timestamps showed 1970) — a `refreshTimeNow()` middleware recomputes the time axis per request.
- **Currents layers verified end-to-end**: streamlines (RK2 integration), flow particles and dart
  vectors all sample the *same* `currentF()` → real GODAS u/v atlas at the playback time
  (`Particles.setTime(tn)` marks them dirty → throttled rebuild). GPU speed texture matches the JS
  atlas to 7×10⁻⁹. The field reproduces the real **Somali Jet monsoon reversal** (52.5°E 8°N 10 m:
  Jan u=−0.09 → Jul u=+0.41 m/s). In the outlook these layers correctly keep showing the real
  seasonal climatology of that calendar month (badged OUTLOOK) — currents are a gridded *field*,
  not a platform, so seasonal expectation is the honest representation there.
- `tools/playback_qa.mjs` headless QA: **22/22 checks pass** — 60/60 sampled argo markers moved between
  past pentads 10↔60, **0/60 moved between future pentads** (all flagged `held=future`), glider
  tracked its real mission (90.0°E,4.7°S → 84.7°E,0.0°S) and held at its newest fix in the outlook,
  mooring profile switched 2026-01→2026-07, streamlines rebuilt at playback time with the real
  Somali-Jet reversal, particles advected 20/20, all variables real + seasonal + finite anomaly,
  inspector followed playback, zero JS errors.
