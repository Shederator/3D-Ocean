// ============================================================================
// VARUNA — pan / recentre regression harness
//
// Exercises the pan control the way a user does: through the DOM. Checks the
// behaviours that are easy to get wrong and invisible in a screenshot:
//   · the button exists BESIDE the compass (the actual request) and does not
//     overlap it
//   · D-pad direction is SCREEN-relative at any camera bearing — a world-axis
//     implementation looks right only while the camera faces north
//   · the step scales with zoom, so one nudge covers a constant share of screen
//   · the target is clamped, so the map can never be pushed off view
//   · recentring preserves camera distance and bearing (it is not a flyTo)
//   · drag-to-pan remaps the mouse buttons and restores them
//   · SHIFT+arrows pan WITHOUT scrubbing the timeline (shared binding)
//
// Usage: node tools/pan_qa.mjs [url] [outDir]
// ============================================================================
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const URL = process.argv[2] || 'http://localhost:3000';
const OUT = process.argv[3] || '/tmp/panqa';
mkdirSync(OUT, { recursive: true });

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  ok ? pass++ : fail++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

const browser = await chromium.launch({
  args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox']
});
const p = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const errors = [];
p.on('pageerror', e => errors.push(String(e)));
p.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

console.log(`→ ${URL}\n`);
await p.goto(URL, { waitUntil: 'networkidle' });
// Wait for the boot overlay to be dismissed rather than sleeping a guessed
// interval: it keeps pointer-events until it gains .hidden, so under software
// GL a fixed wait leaves it intercepting every click on the controls.
await p.waitForFunction(
  () => document.getElementById('boot-screen')?.classList.contains('hidden'),
  null, { timeout: 30000 });
await p.waitForTimeout(600);
const shot = async n => { await p.screenshot({ path: `${OUT}/${n}.png` }); console.log(`  · ${n}.png`); };

// ------------------------------------------------------------- 1. placement
console.log('=== pan button · placement beside the compass ===');
const geom = await p.evaluate(() => {
  const r = id => {
    const el = document.getElementById(id);
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { x: b.x, y: b.y, w: b.width, h: b.height, cx: b.x + b.width / 2, cy: b.y + b.height / 2 };
  };
  return { compass: r('compass'), pan: r('pan-btn') };
});
check('pan button exists', !!geom.pan);
check('compass still exists', !!geom.compass);
if (geom.pan && geom.compass) {
  const gap = Math.hypot(geom.pan.cx - geom.compass.cx, geom.pan.cy - geom.compass.cy);
  // "beside" = adjacent in the same cluster, not merely present somewhere
  check('pan button sits adjacent to the compass', gap > 0 && gap < 80,
    `centre-to-centre ${gap.toFixed(0)}px`);
  // rectangles must not intersect, or one control eats the other's clicks
  const a = geom.pan, b = geom.compass;
  const overlap = a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
  check('pan button does not overlap the compass', !overlap);
  check('pan button matches the compass footprint',
    Math.abs(a.w - b.w) < 2 && Math.abs(a.h - b.h) < 2,
    `${a.w.toFixed(0)}×${a.h.toFixed(0)} vs ${b.w.toFixed(0)}×${b.h.toFixed(0)}`);
  check('pan button is inside the viewport',
    a.x >= 0 && a.y >= 0 && a.x + a.w <= 1600 && a.y + a.h <= 900);
}

// -------------------------------------------------- 2. the button IS the toggle
// The control must arm panning directly. A regression here would be it opening
// a sub-panel again, so we assert no extra surface appears on click.
console.log('\n=== pan button · toggles drag-to-pan directly ===');
const surfacesBefore = await p.evaluate(() =>
  document.querySelectorAll('.surface.open, #pan-panel').length);
await p.click('#pan-btn', { timeout: 120000 });
await p.waitForTimeout(400);
const armed = await p.evaluate(() => ({
  panMode: !!window.__scene.panMode,
  pressed: document.getElementById('pan-btn').getAttribute('aria-pressed'),
  active: document.getElementById('pan-btn').classList.contains('active'),
  cursor: document.getElementById('gl').classList.contains('pan-cursor'),
  surfaces: document.querySelectorAll('.surface.open, #pan-panel').length
}));
check('one click arms drag-to-pan', armed.panMode === true);
check('button reports its own pressed state', armed.pressed === 'true' && armed.active);
check('canvas advertises panning with a grab cursor', armed.cursor);
check('no extra panel is opened by the button',
  armed.surfaces === surfacesBefore, `${armed.surfaces} open surfaces`);
await shot('pan-armed');

// clicking again must disarm, so the control is a true toggle
await p.click('#pan-btn', { timeout: 120000 });
await p.waitForTimeout(400);
const disarmed = await p.evaluate(() => ({
  panMode: !!window.__scene.panMode,
  pressed: document.getElementById('pan-btn').getAttribute('aria-pressed'),
  cursor: document.getElementById('gl').classList.contains('pan-cursor')
}));
check('clicking again disarms it', disarmed.panMode === false
  && disarmed.pressed === 'false' && !disarmed.cursor);

// ------------------------------------------------- 3. screen-relative panning
// The real trap: panning must follow the camera's bearing. A world-axis
// implementation passes when the camera faces north and silently fails at every
// other bearing, so each direction is tested from two different bearings.
console.log('\n=== pan · direction is screen-relative at any bearing ===');
const dirs = await p.evaluate(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const sc = window.__scene, A = window.VARUNA.actions;
  const out = [];
  for (const bearing of [0, 90, 180, 270]) {
    // place the camera at a known azimuth around the target
    const t = sc.controls.target.clone();
    const rad = bearing * Math.PI / 180, d = 60;
    sc.camera.position.set(t.x + Math.sin(rad) * d, 40, t.z + Math.cos(rad) * d);
    sc.camera.lookAt(t);
    sc.controls.update();
    await sleep(40);
    for (const [name, dx, dz] of [['right', 1, 0], ['left', -1, 0], ['up', 0, -1], ['down', 0, 1]]) {
      const before = sc.controls.target.clone();
      const q0 = before.clone().project(sc.camera);
      A.pan(dx, dz);
      const after = sc.controls.target.clone();
      // Where did the OLD centre go on screen? Panning right must push the old
      // centre left, etc. This is the screen-space assertion, bearing-agnostic.
      // panBy translates the camera itself, so only the matrices need refreshing.
      sc.camera.updateMatrixWorld();
      const q1 = before.clone().project(sc.camera);
      out.push({
        bearing, name,
        moved: after.distanceTo(before),
        // screen delta of the previous centre, in NDC
        sx: +(q1.x - q0.x).toFixed(4),
        sy: +(q1.y - q0.y).toFixed(4)
      });
    }
  }
  return out;
});
let dirOk = 0, dirBad = [];
for (const r of dirs) {
  // expected screen motion of the old centre, opposite to the pan direction
  const want = { right: [-1, 0], left: [1, 0], up: [0, -1], down: [0, 1] }[r.name];
  const got = Math.abs(want[0]) > 0 ? r.sx : r.sy;
  const sign = Math.abs(want[0]) > 0 ? want[0] : want[1];
  // dominant axis must move the right way, and by a visible amount
  const ok = Math.sign(got) === Math.sign(sign) && Math.abs(got) > 0.05 && r.moved > 0.01;
  ok ? dirOk++ : dirBad.push(`${r.name}@${r.bearing}° sx=${r.sx} sy=${r.sy}`);
}
check('every pan direction moves the map the right way at every bearing',
  dirBad.length === 0, `${dirOk}/${dirs.length} correct${dirBad.length ? ' · bad: ' + dirBad.slice(0, 4).join(', ') : ''}`);

// --------------------------------------------------------- 4. zoom-scaled step
console.log('\n=== pan · step scales with zoom ===');
const steps = await p.evaluate(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const sc = window.__scene, A = window.VARUNA.actions;
  const rows = [];
  for (const d of [20, 60, 140]) {
    sc.controls.target.set(0, -6, 0);
    sc.camera.position.set(0, d * 0.7, d * 0.7);
    sc.camera.lookAt(sc.controls.target);
    sc.controls.update();
    await sleep(40);
    const before = sc.controls.target.clone();
    const q0 = before.clone().project(sc.camera);
    A.pan(1, 0);
    sc.camera.updateMatrixWorld();
    const q1 = before.clone().project(sc.camera);
    rows.push({
      dist: d,
      world: +sc.controls.target.distanceTo(before).toFixed(3),
      screenNDC: +Math.abs(q1.x - q0.x).toFixed(4)
    });
  }
  return rows;
});
console.table(steps);
const worlds = steps.map(s => s.world);
const screens = steps.map(s => s.screenNDC);
check('world step grows with camera distance',
  worlds[0] < worlds[1] && worlds[1] < worlds[2],
  worlds.map(w => w.toFixed(2)).join(' → '));
const screenSpread = Math.max(...screens) / Math.min(...screens);
check('on-screen step is constant across a 7× zoom range',
  screenSpread < 1.25, `max/min = ${screenSpread.toFixed(2)}×`);

// ------------------------------------------- 4b. pan translates, never swings
// Regression guard. OrbitControls derives the camera from its own spherical
// state and treats `target` only as the point it aims AT, so moving the target
// alone swings the camera's aim: the map skews and the viewing distance drifts
// instead of the view translating. This is exactly the bug this harness caught
// (82.1 → 83.1 world units on one nudge), so it is asserted directly.
console.log('\n=== pan · translates the view rather than swinging the camera ===');
const rigid = await p.evaluate(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const sc = window.__scene, A = window.VARUNA.actions;
  sc.controls.target.set(0, -6, 0);
  sc.camera.position.set(0, 55, 55);
  sc.camera.lookAt(sc.controls.target);
  sc.controls.update();
  await sleep(120);
  const t0 = sc.controls.target.clone(), c0 = sc.camera.position.clone();
  const off0 = c0.clone().sub(t0);
  let worstDist = 0, worstOff = 0;
  for (const [dx, dz] of [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1]]) {
    A.pan(dx, dz);
    await sleep(60);
    const off = sc.camera.position.clone().sub(sc.controls.target);
    worstDist = Math.max(worstDist, Math.abs(off.length() - off0.length()));
    worstOff = Math.max(worstOff, off.distanceTo(off0));
  }
  const moved = sc.controls.target.distanceTo(t0);
  return { worstDist, worstOff, moved, camMoved: sc.camera.position.distanceTo(c0) };
});
check('camera travels with the target (offset stays rigid)',
  rigid.worstOff < 0.01, `worst offset drift ${rigid.worstOff.toFixed(3)} world units`);
check('viewing distance is unchanged by panning',
  rigid.worstDist < 0.01, `worst drift ${rigid.worstDist.toFixed(3)} world units`);
check('the camera actually moved', rigid.camMoved > 0.5,
  `camera ${rigid.camMoved.toFixed(1)}, target ${rigid.moved.toFixed(1)}`);

// ------------------------------------------------------------- 5. clamping
console.log('\n=== pan · target stays within the domain ===');
const clamp = await p.evaluate(async () => {
  const sc = window.__scene, A = window.VARUNA.actions;
  sc.controls.target.set(0, -6, 0);
  sc.camera.position.set(0, 60, 60); sc.camera.lookAt(sc.controls.target);
  sc.controls.update();
  // hammer one direction far past the edge
  for (let i = 0; i < 120; i++) A.pan(1, 1);
  const a = sc.controls.target.clone();
  for (let i = 0; i < 240; i++) A.pan(-1, -1);
  const b = sc.controls.target.clone();
  return { maxX: a.x, maxZ: a.z, minX: b.x, minZ: b.z };
});
// domain is lon 38..112 (cx 75) → x ∈ [-37, 37]; lat -28..30 (cz 1) → z ∈ [-29, 29]
// plus the 10-unit overscroll margin
check('target is clamped on the +X/+Z side',
  clamp.maxX <= 47.5 && clamp.maxZ <= 39.5,
  `x=${clamp.maxX.toFixed(1)} z=${clamp.maxZ.toFixed(1)}`);
check('target is clamped on the -X/-Z side',
  clamp.minX >= -47.5 && clamp.minZ >= -39.5,
  `x=${clamp.minX.toFixed(1)} z=${clamp.minZ.toFixed(1)}`);

// ----------------------------------------------- 6. recentre preserves view
// centerOn must NOT be a flyTo: it changes what is centred, keeping the
// distance and bearing the user set up.
console.log('\n=== recentre · preserves distance and bearing ===');
const rec = await p.evaluate(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const sc = window.__scene, A = window.VARUNA.actions;
  sc.controls.target.set(0, -6, 0);
  sc.camera.position.set(14, 38, 44); sc.camera.lookAt(sc.controls.target);
  sc.controls.update();
  await sleep(40);
  const off0 = sc.camera.position.clone().sub(sc.controls.target);
  const d0 = off0.length();
  const az0 = Math.atan2(off0.x, off0.z) * 180 / Math.PI;
  A.centerOn(88, 12);                       // Bay of Bengal
  // Poll for arrival instead of sleeping a fixed 1000ms: the tween runs on
  // requestAnimationFrame and under software GL frames can be seconds apart,
  // so a fixed wait can sample before the ease has even started.
  const t0 = performance.now();
  while (performance.now() - t0 < 15000) {
    const g = sc.centerGeo();
    if (Math.abs(g[0] - 88) < 0.4 && Math.abs(g[1] - 12) < 0.4) break;
    await sleep(50);
  }
  const off1 = sc.camera.position.clone().sub(sc.controls.target);
  const geo = sc.centerGeo();
  return {
    d0, d1: off1.length(),
    az0, az1: Math.atan2(off1.x, off1.z) * 180 / Math.PI,
    lon: geo[0], lat: geo[1]
  };
});
check('recentres on the requested coordinates',
  Math.abs(rec.lon - 88) < 0.6 && Math.abs(rec.lat - 12) < 0.6,
  `centre ${rec.lon.toFixed(1)}°E ${rec.lat.toFixed(1)}°N`);
check('camera distance is preserved', Math.abs(rec.d1 - rec.d0) < 0.5,
  `${rec.d0.toFixed(1)} → ${rec.d1.toFixed(1)}`);
check('camera bearing is preserved', Math.abs(rec.az1 - rec.az0) < 1.0,
  `${rec.az0.toFixed(1)}° → ${rec.az1.toFixed(1)}°`);

// ------------------------------------------------------- 7. drag-to-pan mode
console.log('\n=== drag-to-pan · button remapping ===');
const drag = await p.evaluate(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const sc = window.__scene;
  const snap = () => ({
    left: sc.controls.mouseButtons.LEFT,
    right: sc.controls.mouseButtons.RIGHT,
    mode: !!sc.panMode,
    cursor: document.getElementById('gl').classList.contains('pan-cursor'),
    pressed: document.getElementById('pan-btn').getAttribute('aria-pressed')
  });
  const off0 = snap();
  document.getElementById('pan-btn').click();
  await sleep(80);
  const on = snap();
  document.getElementById('pan-btn').click();
  await sleep(80);
  return { off0, on, off1: snap(), PAN: window.THREE_PAN ?? null };
});
check('drag mode swaps the primary button to pan',
  drag.on.left !== drag.off0.left && drag.on.right !== drag.off0.right,
  `LEFT ${drag.off0.left}→${drag.on.left}, RIGHT ${drag.off0.right}→${drag.on.right}`);
check('drag mode sets the grab cursor', drag.on.cursor && !drag.off0.cursor);
check('drag mode reports pressed state', drag.on.pressed === 'true' && drag.off1.pressed === 'false');
check('disarming restores the original mapping',
  drag.off1.left === drag.off0.left && drag.off1.right === drag.off0.right && !drag.off1.mode);

// -------------------------------------------- 8. SHIFT+arrows don't scrub time
// The arrow keys were already bound to the timeline; the pan binding shares
// them via SHIFT, so this asserts the two do not interfere in EITHER direction.
console.log('\n=== keyboard · SHIFT+arrows pan without scrubbing time ===');
await p.evaluate(() => { document.activeElement?.blur(); });
// Numbers only: anything returned from p.evaluate crosses a JSON boundary, so a
// cloned Vector3 arrives as a plain {x,y,z} object with no methods.
const kb = await p.evaluate(() => ({
  t: window.VARUNA.state.timeIdx,
  len: window.__scene.controls.target.length()
}));
await p.keyboard.down('Shift');
for (const k of ['ArrowRight', 'ArrowRight', 'ArrowUp']) await p.keyboard.press(k);
await p.keyboard.up('Shift');
await p.waitForTimeout(160);
const afterShift = await p.evaluate(() => ({
  t: window.VARUNA.state.timeIdx,
  moved: window.__scene.controls.target.length()
}));
check('SHIFT+arrow does not change the pentad', afterShift.t === kb.t,
  `timeIdx ${kb.t} → ${afterShift.t}`);
check('SHIFT+arrow moves the map centre', Math.abs(afterShift.moved - kb.len) > 0.01,
  `|target| ${kb.len.toFixed(2)} → ${afterShift.moved.toFixed(2)}`);
// and the bare arrows must still work
const beforeBare = await p.evaluate(() => window.VARUNA.state.timeIdx);
await p.keyboard.press('ArrowRight');
await p.waitForTimeout(140);
const afterBare = await p.evaluate(() => window.VARUNA.state.timeIdx);
check('bare arrow still steps the timeline', afterBare !== beforeBare,
  `timeIdx ${beforeBare} → ${afterBare}`);
// 'V' must arm the same toggle, and Escape must disarm it
await p.evaluate(async () => {
  if (window.__scene.panMode) window.VARUNA.actions.togglePanDrag(false);
  document.activeElement?.blur();
});
await p.waitForTimeout(120);
await p.keyboard.press('v');
await p.waitForTimeout(300);
check('“V” arms drag-to-pan',
  await p.evaluate(() => !!window.__scene.panMode));
await p.keyboard.press('Escape');
await p.waitForTimeout(300);
check('Escape disarms drag-to-pan',
  await p.evaluate(() => !window.__scene.panMode));

// ------------------------------------------------ 9. real mouse drag pans/orbits
// This is now the primary interaction, so it is tested with an actual drag
// rather than through the API: press, move, release on the canvas.
console.log('\n=== real mouse drag · pans when armed, orbits when not ===');
const resetCam = () => p.evaluate(() => {
  const sc = window.__scene;
  sc.controls.target.set(0, -6, 0);
  sc.camera.position.set(0, 55, 55);
  sc.camera.lookAt(sc.controls.target);
  sc.controls.update();
});
const dragCanvas = async () => {
  await p.mouse.move(800, 450);
  await p.mouse.down();
  for (let i = 1; i <= 6; i++) { await p.mouse.move(800 - i * 25, 450); await p.waitForTimeout(30); }
  await p.mouse.up();
  await p.waitForTimeout(500);
};

// (a) armed: a left-drag must MOVE THE CENTRE and hold the camera distance
await p.evaluate(() => window.VARUNA.actions.togglePanDrag(true));
await resetCam();
const pa = await p.evaluate(() => {
  const sc = window.__scene, t = sc.controls.target, c = sc.camera.position;
  return { t: [t.x, t.z], d: Math.hypot(c.x - t.x, c.y - t.y, c.z - t.z) };
});
await dragCanvas();
const pb = await p.evaluate(() => {
  const sc = window.__scene, t = sc.controls.target, c = sc.camera.position;
  return { t: [t.x, t.z], d: Math.hypot(c.x - t.x, c.y - t.y, c.z - t.z) };
});
const panMoved = Math.hypot(pb.t[0] - pa.t[0], pb.t[1] - pa.t[1]);
check('left-drag pans the map when armed', panMoved > 1,
  `centre moved ${panMoved.toFixed(2)} world units`);
check('panning by drag does not change the viewing distance',
  Math.abs(pb.d - pa.d) < 0.5, `${pa.d.toFixed(2)} → ${pb.d.toFixed(2)}`);
await shot('pan-after-drag');

// (b) disarmed: the same drag must ORBIT instead — centre stays put
await p.evaluate(() => window.VARUNA.actions.togglePanDrag(false));
await resetCam();
const oa = await p.evaluate(() => {
  const sc = window.__scene, t = sc.controls.target, c = sc.camera.position;
  return { t: [t.x, t.z], az: Math.atan2(c.x - t.x, c.z - t.z) };
});
await dragCanvas();
const ob = await p.evaluate(() => {
  const sc = window.__scene, t = sc.controls.target, c = sc.camera.position;
  return { t: [t.x, t.z], az: Math.atan2(c.x - t.x, c.z - t.z) };
});
const orbitMoved = Math.hypot(ob.t[0] - oa.t[0], ob.t[1] - oa.t[1]);
const azChange = Math.abs((ob.az - oa.az) * 180 / Math.PI);
check('left-drag still orbits when not armed', azChange > 2,
  `bearing changed ${azChange.toFixed(1)}°`);
check('orbiting leaves the map centre alone', orbitMoved < 1,
  `centre moved ${orbitMoved.toFixed(2)} world units`);

// Recentring on a named region still works via the API the search box uses.
// POLLED, not slept on: the 700ms tween is driven by requestAnimationFrame, and
// under software GL the first frame can take seconds to arrive. A fixed 950ms
// wait sampled the target before it had moved at all and read a false failure —
// the animation itself is exact (verified landing on 88/12, 55/-15, 74/6).
await p.evaluate(() => window.VARUNA.actions.centerHome());
const landed = await p.waitForFunction(() => {
  const g = window.__scene.centerGeo();
  return Math.abs(g[0] - 74) < 1 && Math.abs(g[1] - 6) < 1;
}, null, { timeout: 15000 }).then(() => true).catch(() => false);
const home = await p.evaluate(() => window.__scene.centerGeo());
check('recentre on the full domain lands on target', landed,
  `${home[0].toFixed(1)}°E ${home[1].toFixed(1)}°N`);
await shot('pan-after-recentre');

// ------------------------------------------------------------- 10. console
console.log('\n=== console ===');
const real = errors.filter(e => !/favicon|net::ERR_|Download the React/i.test(e));
check('no JavaScript errors', real.length === 0, real.slice(0, 3).join(' | '));

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass}/${pass + fail} PASS   → ${OUT}`);
await browser.close();
process.exit(fail === 0 ? 0 : 1);
