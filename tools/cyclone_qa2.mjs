// Closer QA of the cyclone model + cone from multiple angles.
import { chromium } from 'playwright';

const browser = await chromium.launch({ args: ['--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
page.on('pageerror', e => console.log('PAGE EXC:', e.message));

await page.goto('http://localhost:3000', { waitUntil: 'networkidle' });
await page.waitForFunction(() => window.VARUNA && document.getElementById('boot-screen').classList.contains('hidden'), { timeout: 60000 });
await page.waitForTimeout(1200);

await page.evaluate(() => {
  const V = window.VARUNA;
  V.actions.setTimeIndex(28);
  V.actions.openHazards();
  // hide panels for a clean scene shot
  document.getElementById('hazard-panel').classList.remove('open');
  document.body.classList.add('rail-collapsed');
});
await page.waitForTimeout(800);

// place camera manually — oblique close view of the primary system
const s = await page.evaluate(() => {
  const V = window.VARUNA;
  const sys = V.Hazard._systemsFor(V.state.timeIdx)[0];
  const { toWorld } = { toWorld: null };
  const st = sys.seed;
  const [x, z] = [st.lon - 75, -(st.lat - 1)];   // toWorld
  V.Scene.controls.target.set(x, 0, z);
  V.Scene.camera.position.set(x + 6, 5.5, z + 9);
  V.Scene.controls.update();
  return { id: sys.id, kt: Math.round(sys.peak.wind_kt) };
});
console.log(s);
await page.waitForTimeout(1400);
await page.screenshot({ path: '/tmp/qa2_oblique.png' });

// top-down
await page.evaluate(() => {
  const V = window.VARUNA;
  const st = V.Hazard._systemsFor(V.state.timeIdx)[0].seed;
  const [x, z] = [st.lon - 75, -(st.lat - 1)];
  V.Scene.camera.position.set(x + 0.01, 14, z + 0.01);
  V.Scene.controls.update();
});
await page.waitForTimeout(1000);
await page.screenshot({ path: '/tmp/qa2_top.png' });

// wide view of full cone
await page.evaluate(() => {
  const V = window.VARUNA;
  const st = V.Hazard._systemsFor(V.state.timeIdx)[0].seed;
  const [x, z] = [st.lon - 75, -(st.lat - 1)];
  V.Scene.controls.target.set(x - 2, 0, z - 1);
  V.Scene.camera.position.set(x + 10, 18, z + 16);
  V.Scene.controls.update();
});
await page.waitForTimeout(1000);
await page.screenshot({ path: '/tmp/qa2_wide.png' });

// low horizon angle — silhouette test
await page.evaluate(() => {
  const V = window.VARUNA;
  const st = V.Hazard._systemsFor(V.state.timeIdx)[0].seed;
  const [x, z] = [st.lon - 75, -(st.lat - 1)];
  V.Scene.controls.target.set(x, 0.6, z);
  V.Scene.camera.position.set(x + 9, 1.6, z + 3);
  V.Scene.controls.update();
});
await page.waitForTimeout(1000);
await page.screenshot({ path: '/tmp/qa2_low.png' });

await browser.close();
console.log('done');
