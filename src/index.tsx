import { Hono } from 'hono'
import { api } from './api'

const app = new Hono()

app.route('/api', api)

const page = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0" />
<title>VARUNA · 3D Ocean Data Visualization — INCOIS</title>
<meta name="description" content="Web-based interactive 3D visualization platform integrating numerical ocean model outputs and in-situ observations. SIH 26067 · INCOIS, Ministry of Earth Sciences." />
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🌊</text></svg>" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet" />
<link href="https://cdn.jsdelivr.net/npm/@fortawesome/fontawesome-free@6.5.2/css/all.min.css" rel="stylesheet" />
<link href="/static/css/style.css" rel="stylesheet" />
<script type="importmap">
{
  "imports": {
    "three": "https://cdn.jsdelivr.net/npm/three@0.160.1/build/three.module.js",
    "three/addons/": "https://cdn.jsdelivr.net/npm/three@0.160.1/examples/jsm/"
  }
}
</script>
</head>
<body>
  <div id="boot-screen">
    <div class="boot-inner">
      <div class="boot-logo"><i class="fa-solid fa-water"></i></div>
      <div class="boot-title">VARUNA</div>
      <div class="boot-sub">Volumetric Analysis &amp; Rendering of Underwater Numerical Assets</div>
      <div class="boot-org">INCOIS · Ministry of Earth Sciences · SIH 26067</div>
      <div class="boot-bar"><div id="boot-progress"></div></div>
      <div class="boot-status" id="boot-status">Initializing WebGL context…</div>
    </div>
  </div>
  <div id="app" aria-hidden="true">
    <canvas id="gl"></canvas>
    <div id="hud"></div>
  </div>
  <script type="module" src="/static/js/main.js"></script>
</body>
</html>`

// The 3D explorer lives at /app — the root (/) serves the static landing page
// (public/index.html, Next.js export) directly from the Pages CDN via
// _routes.json exclusion. Trailing-slash variant covered too.
app.get('/app', (c) => c.html(page))
app.get('/app/', (c) => c.html(page))

// LOCAL DEV ONLY (vite / wrangler pages dev): the dev servers route "/"
// through this worker, but the landing page is a static file. Redirect to
// it so localhost works. In production _routes.json keeps "/" off the
// worker entirely (CDN serves public/index.html), so this never runs there.
app.get('/', (c) => c.redirect('/index.html', 302))

export default app
