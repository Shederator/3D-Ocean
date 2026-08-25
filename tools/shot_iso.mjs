import { chromium } from 'playwright';

const URL = 'http://localhost:3000';
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-gl=swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
page.on('console', m => { if (m.type() === 'error') console.log('PAGE ERROR:', m.text()); });
page.on('pageerror', e => console.log('PAGE EXCEPTION:', e.message));
await page.goto(URL, { waitUntil: 'networkidle', timeout: 60000 });
// wait for boot screen to vanish
await page.waitForSelector('#boot-screen.hidden', { timeout: 60000 });
await page.waitForTimeout(1500);
// click isosurface mode
await page.click('.mode-btn[data-mode="iso"]');
await page.waitForTimeout(4000);
await page.screenshot({ path: 'tools/shots/iso_default.png' });
// try a different variable: oxygen (matches user's screenshot)
await page.evaluate(() => {
  const btns = document.querySelectorAll('.var-btn, [data-var]');
  for (const b of btns) if ((b.dataset.var || '') === 'oxy') { b.click(); return 'clicked oxy'; }
  return 'no oxy button: ' + [...btns].map(b => b.dataset.var).join(',');
}).then(r => console.log(r));
await page.waitForTimeout(4000);
await page.screenshot({ path: 'tools/shots/iso_oxy.png' });
// move iso slider
await page.evaluate(() => {
  const s = document.getElementById('iso-slider');
  s.value = 25; s.dispatchEvent(new Event('input'));
});
await page.waitForTimeout(4000);
await page.screenshot({ path: 'tools/shots/iso_oxy_low.png' });
// read the iso-val text
console.log('iso-val:', await page.textContent('#iso-val'));
await browser.close();
