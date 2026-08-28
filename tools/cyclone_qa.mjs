// QA: screenshot the predicted-system 3D cyclone + cone, and the year selector.
import { chromium } from 'playwright';

const browser = await chromium.launch({ args: ['--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
page.on('console', m => { if (m.type() === 'error') console.log('PAGE ERR:', m.text()); });
page.on('pageerror', e => console.log('PAGE EXC:', e.message));

await page.goto('http://localhost:3000', { waitUntil: 'networkidle' });
await page.waitForFunction(() => window.VARUNA && document.getElementById('boot-screen').classList.contains('hidden'), { timeout: 60000 });
await page.waitForTimeout(1500);

// open hazards and jump to a high-probability pentad (late May, idx ~28)
await page.evaluate(() => {
  const V = window.VARUNA;
  V.actions.openHazards();
  V.actions.setTimeIndex(28);
});
await page.waitForTimeout(1200);

// fly the camera to the first predicted system
const sys = await page.evaluate(() => {
  const V = window.VARUNA;
  const s = V.Hazard.systems[0];
  if (s) V.actions.flyTo(s.seed.lon, s.seed.lat, 16);
  return s ? { id: s.id, lon: s.seed.lon, lat: s.seed.lat, prob: s.probPct } : null;
});
console.log('predicted system:', sys);
await page.waitForTimeout(2500);
await page.screenshot({ path: '/tmp/qa_cyclone_close.png' });

// wider view showing cone
await page.evaluate(() => {
  const V = window.VARUNA;
  const s = V.Hazard.systems[0];
  if (s) V.actions.flyTo(s.seed.lon + 2, s.seed.lat - 2, 38);
});
await page.waitForTimeout(2500);
await page.screenshot({ path: '/tmp/qa_cyclone_cone.png' });

// dock closeup with year selector
await page.screenshot({ path: '/tmp/qa_dock.png', clip: { x: 0, y: 810, width: 1600, height: 90 } });

// switch year to 2024 (past year → all analysis)
await page.evaluate(() => window.VARUNA.actions.setYear(2024));
await page.waitForTimeout(1200);
const y2024 = await page.evaluate(() => {
  const d = document.getElementById('tl-date').textContent;
  const y = document.getElementById('yr-val').value;
  const shade = !!document.querySelector('.tl-outlook-shade');
  const badge = document.getElementById('hz-badge').textContent;
  return { date: d, year: y, outlookShade: shade, hzBadge: badge };
});
console.log('after setYear(2024):', y2024);
await page.screenshot({ path: '/tmp/qa_year2024.png', clip: { x: 0, y: 810, width: 1600, height: 90 } });

// future year 2027 → all outlook
await page.evaluate(() => window.VARUNA.actions.setYear(2027));
await page.waitForTimeout(1200);
const y2027 = await page.evaluate(() => ({
  date: document.getElementById('tl-date').textContent,
  year: document.getElementById('yr-val').value,
  shadeLeft: document.querySelector('.tl-outlook-shade')?.style.left,
  hzTimestamp: document.querySelector('.hz-timestamp')?.textContent?.trim()
}));
console.log('after setYear(2027):', y2027);
await page.screenshot({ path: '/tmp/qa_year2027_full.png' });

await browser.close();
console.log('QA done');
