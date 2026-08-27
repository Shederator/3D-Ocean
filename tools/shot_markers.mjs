#!/usr/bin/env node
// Visual verification of marker engine v3: permanent glyphs + proximity reveal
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
const wide = await page.evaluate(async () => {
  const { Markers } = await import('/static/js/markers.js');
  const { Scene } = await import('/static/js/scene.js');
  return { markers: Markers.markers.length, drawCalls: Scene.renderer.info.render.calls };
});
console.log('WIDE:', JSON.stringify(wide));
await page.screenshot({ path: '/tmp/markers_wide.png' });

// --- proximity reveal: move real mouse near an on-screen glyph
const target = await page.evaluate(async () => {
  const { Markers } = await import('/static/js/markers.js');
  const m = Markers.markers.find(x => x.on && x.sx > 400 && x.sx < 1200 && x.sy > 200 && x.sy < 700);
  return m ? { sx: m.sx, sy: m.sy, id: m.inst.id } : null;
});
if (!target) { console.log('REVEAL: no-onscreen-marker'); }
else {
  await page.mouse.move(target.sx + 40, target.sy + 30);   // inside radius, not on glyph
  await page.waitForTimeout(150);
  await page.mouse.move(target.sx + 30, target.sy + 22);
  await page.waitForTimeout(700);
  const rev = await page.evaluate(async id => {
    const { Markers } = await import('/static/js/markers.js');
    const m = Markers.byId[id];
    const counts = {};
    for (const k of ['argo','glider','mooring','ctd']) counts[k] = Markers.instMesh[k]?.count ?? 0;
    return { reveal: +m.reveal.toFixed(2), modelAmt: +m.modelAmt.toFixed(2), instances: counts };
  }, target.id);
  console.log('REVEAL near:', JSON.stringify(rev));
  await page.screenshot({ path: '/tmp/markers_reveal.png' });
  // direct hover → tooltip
  await page.mouse.move(target.sx, target.sy);
  await page.waitForTimeout(500);
  const tip = await page.evaluate(() => {
    const t = document.getElementById('marker-tip');
    return { visible: t.style.opacity === '1', text: t.textContent.slice(0, 60) };
  });
  console.log('TOOLTIP:', JSON.stringify(tip));
  await page.screenshot({ path: '/tmp/markers_hover.png' });
  // move away → model folds down
  await page.mouse.move(target.sx + 400, target.sy + 300);
  await page.waitForTimeout(900);
  const gone = await page.evaluate(async id => {
    const { Markers } = await import('/static/js/markers.js');
    return +Markers.byId[id].modelAmt.toFixed(2);
  }, target.id);
  console.log('FOLDED (modelAmt after leave):', gone);
}
console.log('ERRORS:', errors.length ? errors : 'none');
await browser.close();
