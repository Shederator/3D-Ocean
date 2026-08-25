import { chromium } from 'playwright';
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
page.on('pageerror', e => console.log('PAGE EXCEPTION:', e.message));
await page.goto('http://localhost:3000', { waitUntil: 'networkidle', timeout: 60000 });
await page.waitForSelector('#boot-screen.hidden', { timeout: 60000 });
await page.waitForTimeout(1200);
await page.click('.mode-btn[data-mode="iso"]');
// tilt camera low from the south to inspect coastline closure
const setCam = (x, y, z) => page.evaluate(([x,y,z]) => {
  const S = window.__SCENE__;
  if (!S) return 'no scene handle';
  S.camera.position.set(x, y, z); S.controls.target.set(0, -1, 0); S.controls.update();
  return 'ok';
}, [x, y, z]);
// expose scene if not already
await page.evaluate(() => { import('/static/js/scene.js').then(m => { window.__SCENE__ = m.Scene; }); });
await page.waitForTimeout(1000);
console.log(await setCam(-20, 8, 70));
await page.waitForTimeout(3500);
await page.screenshot({ path: 'tools/shots/iso_t20_side.png' });
// deep isotherm T=5
await page.evaluate(() => { const s = document.getElementById('iso-slider'); s.value = 11; s.dispatchEvent(new Event('input')); });
await page.waitForTimeout(3500);
await page.screenshot({ path: 'tools/shots/iso_t5_side.png' });
console.log('t5:', await page.textContent('#iso-val'));
// salinity 35.4
await page.evaluate(() => { document.querySelectorAll('[data-var]').forEach(b => { if (b.dataset.var === 'sal') b.click(); }); });
await page.waitForTimeout(700);
await page.evaluate(() => { const s = document.getElementById('iso-slider'); s.value = 72; s.dispatchEvent(new Event('input')); });
await page.waitForTimeout(3500);
await page.screenshot({ path: 'tools/shots/iso_sal_side.png' });
console.log('sal:', await page.textContent('#iso-val'));
// speed 0.4
await page.evaluate(() => { document.querySelectorAll('[data-var]').forEach(b => { if (b.dataset.var === 'speed') b.click(); }); });
await page.waitForTimeout(700);
await page.evaluate(() => { const s = document.getElementById('iso-slider'); s.value = 23; s.dispatchEvent(new Event('input')); });
await page.waitForTimeout(3500);
await page.screenshot({ path: 'tools/shots/iso_speed_side.png' });
console.log('speed:', await page.textContent('#iso-val'));
await browser.close();
