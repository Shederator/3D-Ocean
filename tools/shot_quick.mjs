// Lean visual check: one boot, one view, small viewport (software GL is slow).
import { chromium } from 'playwright';

const view = process.argv[2] || 'default';
const VIEWS = {
  default: [-16, 56, 74, 0, -6, 0],
  far: [-40, 120, 190, 0, -6, 0],
  low: [-30, 16, 96, 0, -4, 0],
  close: [-26, 22, 40, -10, -6, 4]
};

const b = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-gl=swiftshader', '--no-sandbox'] });
const p = await b.newPage({ viewport: { width: 1000, height: 620 } });
p.on('pageerror', e => console.log('EXC:', e.message));
p.on('console', m => { if (m.type() === 'error') console.log('ERR:', m.text().slice(0, 300)); });
await p.goto('http://localhost:3000', { waitUntil: 'domcontentloaded', timeout: 120000 });
await p.waitForSelector('#boot-screen.hidden', { timeout: 120000 });
// skip the cinematic intro immediately so we don't wait it out
await p.evaluate(() => import('/static/js/cinematic.js').then(m => m.Cinematic.skipIntro()));
await p.evaluate(() => import('/static/js/scene.js').then(m => { window.__S__ = m.Scene; }));
await p.waitForTimeout(400);
const v = VIEWS[view];
await p.evaluate(a => {
  const S = window.__S__;
  S.camera.position.set(a[0], a[1], a[2]);
  S.controls.target.set(a[3], a[4], a[5]);
  S.controls.update();
}, v);
await p.waitForTimeout(3200);
await p.screenshot({ path: `tools/shots/q_${view}.png` });
const info = await p.evaluate(() => {
  const i = window.__S__.renderer.info;
  return { calls: i.render.calls, tris: i.render.triangles, progs: i.programs.length };
});
console.log('RENDERER', JSON.stringify(info));
await b.close();
