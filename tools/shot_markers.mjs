#!/usr/bin/env node
// Visual verification of the marker engine v2: wide (clusters), mid, close (models)
import { chromium } from 'playwright';
const URL = process.argv[2] || 'http://localhost:3000';
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-gl=swiftshader', '--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
const errors = [];
page.on('pageerror', e => errors.push(String(e)));
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
await page.goto(URL, { waitUntil: 'networkidle', timeout: 90000 });
await page.waitForFunction(() => window.VARUNA && document.getElementById('boot-screen').classList.contains('hidden'), { timeout: 90000 });
await page.waitForTimeout(2500);
const stats = await page.evaluate(async () => {
  const { Markers } = await import('/static/js/markers.js');
  const { Scene } = await import('/static/js/scene.js');
  let calls = 0; const gl = Scene.renderer;
  return {
    markers: Markers.markers.length,
    clusters: Markers.clusters.length,
    drawCalls: gl.info.render.calls,
    triangles: gl.info.render.triangles
  };
});
console.log('WIDE:', JSON.stringify(stats));
await page.screenshot({ path: '/tmp/markers_wide.png' });
// fly close over an Argo cluster region
await page.evaluate(async () => {
  const { Scene } = await import('/static/js/scene.js');
  Scene.flyTo(87, 12, 14, 400);
});
await page.waitForTimeout(2200);
const close = await page.evaluate(async () => {
  const { Markers } = await import('/static/js/markers.js');
  const { Scene } = await import('/static/js/scene.js');
  const counts = {};
  for (const k of ['argo','glider','mooring','ctd']) counts[k] = Markers.instMesh[k]?.count ?? 0;
  return { clusters: Markers.clusters.length, instances: counts, drawCalls: Scene.renderer.info.render.calls };
});
console.log('CLOSE:', JSON.stringify(close));
await page.screenshot({ path: '/tmp/markers_close.png' });
// hover test: move mouse over a marker screen position
const hoverOK = await page.evaluate(async () => {
  const { Markers } = await import('/static/js/markers.js');
  const m = Markers.markers.find(x => x.on && !x.clustered);
  if (!m) return 'no-onscreen-marker';
  const hit = Markers.hover(m.sx, m.sy);
  return hit && hit.inst ? 'hover-ok:' + hit.inst.id : 'hover-miss';
});
console.log('HOVER:', hoverOK);
await page.screenshot({ path: '/tmp/markers_hover.png' });
console.log('ERRORS:', errors.length ? errors : 'none');
await browser.close();
