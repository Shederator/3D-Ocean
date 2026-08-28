import { chromium } from 'playwright';
const b = await chromium.launch({ args: ['--use-gl=angle', '--enable-unsafe-swiftshader'] });
const p = await b.newPage();
p.on('console', m => { if (m.type() === 'error') console.log('PAGE-ERR:', m.text().slice(0, 140)); });
await p.goto('http://localhost:3000/', { waitUntil: 'domcontentloaded' });
await p.waitForSelector('#boot-screen.hidden', { timeout: 120000 });
await p.evaluate(() => document.getElementById('yr-btn').click());
await p.waitForTimeout(1500); // menu build + forced index refresh
const items = await p.$$eval('#yr-menu .yr-item', els => els.map(e => ({
  y: e.dataset.year, sub: e.querySelector('.yr-sub').textContent.trim(), disabled: e.disabled })));
console.log('menu items:', items.length);
console.log('top 5:', JSON.stringify(items.slice(0, 5)));
console.log('bottom 2:', JSON.stringify(items.slice(-2)));
console.log('clickable:', items.filter(i => !i.disabled).map(i => i.y).join(','));
// click 2019
await p.evaluate(() => document.querySelector('.yr-item[data-year="2019"]').click());
await p.waitForFunction(() => window.VARUNA && !window.VARUNA.state.yearLoading
  && document.getElementById('yr-label').textContent === '2019', null, { timeout: 90000 });
const counts = await p.evaluate(() => ({
  label: document.getElementById('yr-label').textContent,
  argo: window.VARUNA ? (window.VARUNA.state ? undefined : undefined) : undefined }));
console.log('switched:', JSON.stringify(counts));
const fleet = await p.evaluate(async () => {
  const m = await import('/static/js/instruments.js');
  return { argo: m.Fleet.argo.length, moor: m.Fleet.moorings.length, ctd: m.Fleet.ctd.length, year: m.Fleet.year, obsMissing: m.Fleet.obsMissing };
});
console.log('fleet 2019:', JSON.stringify(fleet));
// back to live, then cached revisit timing
await p.evaluate(() => { document.getElementById('yr-btn').click(); });
await p.waitForTimeout(300);
await p.evaluate(y => document.querySelector(`.yr-item[data-year="${y}"]`).click(), String(new Date().getFullYear()));
await p.waitForFunction(() => !window.VARUNA.state.yearLoading, null, { timeout: 90000 });
const t0 = Date.now();
await p.evaluate(() => { document.getElementById('yr-btn').click(); });
await p.waitForTimeout(200);
await p.evaluate(() => document.querySelector('.yr-item[data-year="2019"]').click());
await p.waitForFunction(() => !window.VARUNA.state.yearLoading
  && document.getElementById('yr-label').textContent === '2019', null, { timeout: 90000 });
console.log('cached revisit:', Date.now() - t0, 'ms');
// switch to a freshly-staged fields-only year (2025) — must not error
await p.evaluate(() => { document.getElementById('yr-btn').click(); });
await p.waitForTimeout(200);
const has2025 = await p.evaluate(() => { const b = document.querySelector('.yr-item[data-year="2025"]'); if (b && !b.disabled) { b.click(); return true; } return false; });
if (has2025) {
  await p.waitForFunction(() => !window.VARUNA.state.yearLoading
    && document.getElementById('yr-label').textContent === '2025', null, { timeout: 90000 });
  const f25 = await p.evaluate(async () => {
    const m = await import('/static/js/instruments.js');
    return { year: m.Fleet.year, obsMissing: m.Fleet.obsMissing, argo: m.Fleet.argo.length };
  });
  console.log('2025 switch OK:', JSON.stringify(f25));
} else console.log('2025 not clickable yet');
await b.close();
console.log('QA PASS');
