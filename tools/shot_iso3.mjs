import { chromium } from 'playwright';
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
page.on('pageerror', e => console.log('PAGE EXCEPTION:', e.message));
await page.goto('http://localhost:3000', { waitUntil: 'networkidle', timeout: 60000 });
await page.waitForSelector('#boot-screen.hidden', { timeout: 60000 });
await page.waitForTimeout(1200);
await page.click('.mode-btn[data-mode="iso"]');
await page.evaluate(() => { document.querySelectorAll('[data-var]').forEach(b => { if (b.dataset.var === 'chl') b.click(); }); });
await page.waitForTimeout(4000);
await page.screenshot({ path: 'tools/shots/iso_chl.png' });
console.log('chl:', await page.textContent('#iso-val'));
// O2 OMZ boundary at 60
await page.evaluate(() => { document.querySelectorAll('[data-var]').forEach(b => { if (b.dataset.var === 'oxy') b.click(); }); });
await page.waitForTimeout(700);
await page.evaluate(() => { const s = document.getElementById('iso-slider'); s.value = 28; s.dispatchEvent(new Event('input')); });
await page.waitForTimeout(4000);
await page.screenshot({ path: 'tools/shots/iso_oxy60.png' });
console.log('oxy:', await page.textContent('#iso-val'));
// time step change while in iso mode (playback rebuild path)
await page.evaluate(() => { document.querySelector('#tl-next, [id*="next"]')?.click(); });
await page.waitForTimeout(3000);
await page.screenshot({ path: 'tools/shots/iso_oxy60_t2.png' });
await browser.close();
