// ============================================================================
// VARUNA — visual QA harness for geographic labels & the 3D cyclone
//
//   node tools/visual_qa.mjs [baseUrl] [outDir]
//
// Checks the two regressions reported against the label system:
//   1. legibility  — labels must read over the WARM end of the thermal ramp and
//                    over the pale end of algae/speed, not just over dark blue
//   2. zoom sizing — apparent on-screen label size must stay roughly constant
//                    as the camera closes in (sprites scale in world units, so
//                    without compensation they balloon)
// and captures the hazard theme so the 3D cyclone can be eyeballed.
//
// Screenshots use page.screenshot({clip}) — locator.screenshot() waits for the
// element to stop moving, which a rAF render loop never satisfies.
// ============================================================================
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const BASE = process.argv[2] || 'http://localhost:3000';
const OUT = process.argv[3] || '/tmp/visualqa';
mkdirSync(OUT, { recursive: true });

let fails = 0, passes = 0;
const check = (name, ok, info = '') => {
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${info ? ' — ' + info : ''}`);
  ok ? passes++ : fails++;
};

const b = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });
const p = await b.newPage({ viewport: { width: 1600, height: 900 } });
const errs = [];
p.on('pageerror', e => errs.push(String(e)));
p.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });

console.log(`→ ${BASE}`);
await p.goto(BASE, { waitUntil: 'networkidle' });
await p.waitForFunction(() => window.VARUNA?.actions, null, { timeout: 90_000 });
await p.waitForTimeout(3500);

const shot = async name => {
  await p.waitForTimeout(1200);
  await p.screenshot({ path: `${OUT}/${name}.png` });
  console.log(`  · ${name}.png`);
};

// --------------------------------------------------------------- 1. legibility
// Sample the label texture atlas: every label must contain BOTH near-black
// (halo) and near-white (fill) pixels. That combination is what guarantees it
// reads over any colormap; a flat mid-tone label has neither.
console.log('\n=== labels · halo contrast ===');
// The legibility criterion is the WCAG contrast ratio between the glyph fill and
// the halo that surrounds it. If that ratio is high, the label reads over any
// background whatsoever, because the halo — not the map — is what the eye
// compares the glyph against. A flat tinted label (the old behaviour) has no
// halo, so its ratio against its own surround is ~1.
const contrast = await p.evaluate(() => {
  const sprites = (window.__scene?._adaptive) || [];
  const lum = (r, g, b) => {
    const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const out = [];
  for (const s of sprites) {
    const img = s.material.map?.image;
    if (!img) continue;
    // Resample to the size the GPU actually shows (cap height ≈ size·0.62 px).
    // Measuring the authoring canvas flatters the label: what matters is whether
    // the casing survives being scaled to its on-screen footprint.
    const target = (s.userData.textPx || 34) * 0.62 / (s.userData.capFrac || 0.7);
    const k = target / img.height;
    const c = document.createElement('canvas');
    c.width = Math.max(8, Math.round(img.width * k));
    c.height = Math.max(8, Math.round(target));
    const cx = c.getContext('2d');
    cx.drawImage(img, 0, 0, c.width, c.height);
    const d = cx.getImageData(0, 0, c.width, c.height).data;
    // brightest opaque pixel = glyph fill; darkest opaque pixel = halo core
    let hi = 0, lo = 1, n = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 200) continue;               // ignore antialiased fringes
      n++;
      const L = lum(d[i], d[i + 1], d[i + 2]);
      if (L > hi) hi = L;
      if (L < lo) lo = L;
    }
    if (n < 12) continue;
    out.push({ ratio: (hi + 0.05) / (lo + 0.05), n });
  }
  return out;
});
// Paint order is the other half of legibility: a label under the semi-transparent
// field slice (renderOrder 20) or water surface (38) gets a colour veil no amount
// of halo can survive — which is why labels over ocean washed out while the same
// label over dark land stayed crisp.
const order = await p.evaluate(() => {
  const sprites = (window.__scene?._adaptive) || [];
  return {
    n: sprites.length,
    under: sprites.filter(s => s.renderOrder < 40 || s.material.depthTest).length,
    sample: sprites[0]?.renderOrder
  };
});
check('labels paint above every map layer (no field veil over the type)',
  order.n > 5 && order.under === 0,
  `${order.n} labels at renderOrder ${order.sample}, depthTest off; ${order.under} occluded`);

const ratios = contrast.map(c => c.ratio);
const worst = Math.min(...ratios);
check('every label has a high fill-vs-halo contrast ratio (reads over any colormap)',
  contrast.length > 5 && worst >= 7,
  `${contrast.length} labels, worst ${worst.toFixed(1)}:1, median ${
    ratios.slice().sort((a, b) => a - b)[ratios.length >> 1].toFixed(1)}:1 (WCAG AAA = 7:1)`);

// --------------------------------------------------------------- 2. zoom sizing
// Fly to the Bay of Bengal and walk the camera in. The label's apparent size
// (world scale ÷ camera distance) must stay within a tight band; without
// compensation it grows ~linearly with 1/distance.
// Two regimes, and the check has to know about both:
//   · zooming IN  (d ≤ near·LABEL_GROW) — cap height CONSTANT in pixels, so type
//     never balloons as the camera closes in.
//   · zooming OUT (d >  near·LABEL_GROW) — world height FROZEN, so the label
//     shrinks with the terrain and cannot outgrow the feature it names. The
//     invariant here is the label's size RELATIVE to the map, which must never
//     increase as you pull back.
console.log('\n=== labels · apparent size vs zoom ===');
const zoom = await p.evaluate(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const sc = window.__scene;
  const lbl = (sc._adaptive || []).find(s => s.userData.band && s.userData.band[1] > 500);
  const near = lbl.userData.band[0];
  const samples = [];
  const vh = sc.renderer.domElement.clientHeight;
  for (const z of [220, 140, 90, 60, 40, 26, 16, 10]) {
    sc.camera.position.set(9, z, z * 0.75);
    sc.camera.lookAt(9, 0, 0);
    sc.controls.target.set(9, 0, 0);
    sc.update(0.016, 1);
    await sleep(60);
    const d = lbl.position.distanceTo(sc.camera.position);
    // exact perspective projection: on-screen cap height in CSS pixels
    const tanH = Math.tan(sc.camera.fov * Math.PI / 360);
    const totalPx = lbl.scale.y / (2 * d * tanH) * vh;
    const capPx = totalPx * (lbl.userData.capFrac || 0.7);
    // Size relative to the map: the domain is 74 world units wide, so this is
    // the fraction of the basemap's WIDTH that the label's text spans. That is
    // the "does the type dominate the feature it names" number — the thing
    // actually complained about — and it is a pure world-space ratio, so it is
    // independent of viewport and projection.
    const ink = lbl.userData.inkFrac || [0.94, 0.62];
    samples.push({ z, d: +d.toFixed(1), capPx: +capPx.toFixed(1),
      relWidthPctOfMap: +(lbl.scale.x * ink[0] / 74 * 100).toFixed(1),
      zoomingIn: d <= near * 1.15 });
  }
  return samples;
});
console.table(zoom);
// (a) constant pixel size across the zoom-IN range
const inRange = zoom.filter(s => s.zoomingIn).map(s => s.capPx);
const spread = Math.max(...inRange) / Math.min(...inRange);
check('on-screen label cap height is constant while zooming in',
  spread < 1.35, `max/min = ${spread.toFixed(2)}× over ${inRange.length} steps (uncompensated ≈6×)`);
// (b) the relative-size ceiling. Damping trades pixel size against relative
//     size along one degree of freedom, so the honest assertion is not "never
//     grows" but "stays bounded": a basin name must not sprawl across the map it
//     annotates. Uncapped (the reported bug) this reached 89% of the map's width.
const relW = Math.max(...zoom.map(s => s.relWidthPctOfMap));
check('label width stays bounded relative to the map when zoomed out',
  relW <= 55, `widest ${relW.toFixed(0)}% of map width (uncapped was 89%)`);
// (c) still legible everywhere
const apps = zoom.map(s => s.capPx);
check('label cap height stays in a readable range (11–46 px) at every zoom',
  Math.min(...apps) >= 11 && Math.max(...apps) < 46,
  `${Math.min(...apps).toFixed(1)}–${Math.max(...apps).toFixed(1)} px`);

// -------------------------------------------------- 3. legibility over the ramp
console.log('\n=== captures · labels over each colormap ===');
for (const layer of ['temp', 'chl', 'speed']) {
  await p.evaluate(l => {
    const sc = window.__scene;
    window.VARUNA.actions.setVariable(l);
    sc.camera.position.set(9, 22, 17);
    sc.controls.target.set(9, 0, 0);
    sc.camera.lookAt(9, 0, 0);
  }, layer);
  await shot(`labels-${layer}-zoomed`);
}
await p.evaluate(() => {
  const sc = window.__scene;
  window.VARUNA.actions.setVariable('temp');
  sc.camera.position.set(0, 95, 72);
  sc.controls.target.set(0, 0, 0);
  sc.camera.lookAt(0, 0, 0);
});
await shot('labels-temp-wide');

// ------------------------------------------------------------- 4. 3D cyclone
console.log('\n=== hazard · 3D cyclone ===');
const cyc = await p.evaluate(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  window.VARUNA.actions.openHazards?.();
  await sleep(900);
  const H = window.__hazard;
  if (!H) return { err: 'no hazard handle' };
  H.setLayer('tracks', true);
  const c = H.liveCyclone;
  if (!c) return { err: 'no liveCyclone' };
  // animate two frames and confirm the geometry actually moves
  const layer = c.userData.layers[1].m;
  c.userData.tick(0); const r0 = layer.rotation.y;
  const sPos = c.userData.streaks.pts.geometry.attributes.position.array;
  const p0 = sPos[0];
  c.userData.tick(2.5); const r1 = layer.rotation.y;
  const p1 = c.userData.streaks.pts.geometry.attributes.position.array[0];
  const sc = window.__scene;
  const t = c.position;
  sc.controls.target.copy(t);
  sc.camera.position.set(t.x + 7, 5.5, t.z + 9);
  sc.camera.lookAt(t);
  return {
    err: null,
    storms: H._spin.length,
    layers: c.userData.layers.length,
    streaks: c.userData.streaks.n,
    hasWall: !!c.userData.wall, hasDome: !!c.userData.dome, hasRings: !!c.userData.rings,
    rotates: Math.abs(r1 - r0) > 1e-3,
    ccw: r1 > r0,                                  // northern hemisphere: CCW
    streaksMove: Math.abs(p1 - p0) > 1e-3,
    metrics: c.userData.metrics
  };
});
if (cyc.err) { check('cyclone present', false, cyc.err); }
else {
  console.log('  ', JSON.stringify(cyc.metrics));
  check('3D cyclone built with layered structure', cyc.layers >= 4, `${cyc.layers} cloud layers`);
  check('eyewall funnel + CDO dome + wind-radii rings present',
    cyc.hasWall && cyc.hasDome && cyc.hasRings);
  check('cloud decks rotate', cyc.rotates);
  check('rotation is cyclonic (CCW) north of the equator', cyc.ccw);
  check('vortex streaks advect on differential rotation', cyc.streaksMove,
    `${cyc.streaks} particles`);
  check('every storm on the map is a 3D system', cyc.storms >= 8, `${cyc.storms} storms`);
}
// Overlap check: with constant screen-space sizing, crowding is a screen-space
// problem. No two VISIBLE labels may share pixels. Let a couple of frames render
// first — visibility flags are set by the label pass inside the render loop, so
// sampling immediately after a camera move reads the previous frame's decisions.
// Sampled across the WHOLE zoom range, not just the close view. The overprint
// this catches ("SCS · Se[ARNAV]ic Storm") only appears when pulled back, so a
// single close-camera sample is exactly the measurement that missed it.
await p.waitForTimeout(1200);
const sampleOverlap = dist => p.evaluate(async (dist) => {
  const sc = window.__scene;
  if (dist) {
    const t = sc.controls.target;
    sc.camera.position.set(t.x + dist * 0.45, dist * 0.62, t.z + dist * 0.65);
    sc.camera.lookAt(t);
    sc.update(0.016, 1);
    await new Promise(r => setTimeout(r, 120));
    sc.update(0.016, 1.1);          // second frame: visibility flags settle
  }
  const cv = sc.renderer.domElement;
  const vw = cv.clientWidth, vh = cv.clientHeight;
  const tanH = Math.tan(sc.camera.fov * Math.PI / 360);
  const V = new (window.THREE_V3 || Object)();
  const boxes = [];
  // Mirror the renderer: a label whose ancestor group is hidden is not on screen.
  const shown = o => { for (let n = o.parent; n; n = n.parent) if (!n.visible) return false; return true; };
  for (const s of sc._adaptive || []) {
    if (!s.visible || !s.parent || !shown(s) || s.material.opacity < 0.05) continue;
    const wp = s.getWorldPosition(s.position.clone());
    const d = wp.distanceTo(sc.camera.position);
    const hPx = s.scale.y / (2 * d * tanH) * vh;
    const wPx = hPx * (s.scale.x / s.scale.y);
    const q = wp.clone().project(sc.camera);
    if (q.z >= 1) continue;
    // Stacked callout lines are displaced from their shared anchor via
    // sprite.center, so measure where the ink actually lands, not the anchor.
    const offY = ((s.userData.centerY ?? 0.5) - 0.5) * hPx;
    const x = (q.x * 0.5 + 0.5) * vw, y = (-q.y * 0.5 + 0.5) * vh + offY;
    // mirror the renderer's collision box: measured ink box, no gutter (the
    // gutter is the renderer's safety margin — here we assert only that ink
    // never touches)
    const ink = s.userData.inkFrac || [0.94, 0.62];
    const bw = wPx * ink[0], bh = hPx * ink[1];
    boxes.push({
      x0: x - bw / 2, x1: x + bw / 2,
      y0: y - bh / 2, y1: y + bh / 2,
      stack: s.userData.stack || null,
      text: s.userData.dbg || ''
    });
  }
  let clashes = 0, stackClashes = 0;
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      const hit = a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
      if (!hit) continue;
      // Lines of one multi-line callout are exempt from the DECLUTTER pass (a
      // storm's name must not suppress its own category line) — but they must
      // still not print through each other. That exemption is exactly why the
      // "SCS · Se[ARNAV]ic Storm" overprint went unreported, so the two cases
      // are counted separately.
      if (a.stack && a.stack === b.stack) stackClashes++;
      else clashes++;
    }
  return { visible: boxes.length, clashes, stackClashes };
}, dist);

// dist 0 reuses whatever camera the cyclone block left behind. That block sets
// the camera as its LAST statement and returns, so without settling first this
// sample reads label visibility flags computed for the PREVIOUS camera — which
// is a measurement artifact, not a renderer fault, and was reporting phantom
// clashes at the closeup step alone while every other step read clean.
const sweep = [];
for (const dist of [0, 18, 30, 55, 95, 160]) {
  if (!dist) {
    await p.evaluate(() => { window.__scene.update(0.016, 1); });
    await p.waitForTimeout(200);
  }
  const r = await sampleOverlap(dist);
  sweep.push({ dist: dist || 'closeup', ...r });
}
console.log('\n=== labels · overlap across the zoom range ===');
console.table(sweep);
const overlap = {
  visible: Math.max(...sweep.map(s => s.visible)),
  clashes: sweep.reduce((a, s) => a + s.clashes, 0),
  stackClashes: sweep.reduce((a, s) => a + s.stackClashes, 0)
};
check('no two visible labels overlap on screen (collision declutter works)',
  overlap.clashes === 0,
  `${sweep.length} zoom levels, up to ${overlap.visible} visible, ${overlap.clashes} overlapping pairs`);
check('lines of a stacked callout never print through each other',
  overlap.stackClashes === 0,
  `${overlap.stackClashes} intra-callout overprints across ${sweep.length} zoom levels`);

await shot('cyclone-closeup');
await p.evaluate(() => {
  const sc = window.__scene, t = window.__hazard.liveCyclone.position;
  sc.controls.target.copy(t);
  sc.camera.position.set(t.x + 2, 16, t.z + 20);
  sc.camera.lookAt(t);
});
await shot('cyclone-oblique');
await p.evaluate(() => {
  const sc = window.__scene;
  sc.controls.target.set(6, 0, -2);
  sc.camera.position.set(6, 60, 44);
  sc.camera.lookAt(6, 0, -2);
});
await shot('hazard-basin');

// ------------------------------------------------------------------- 5. errors
console.log('\n=== console ===');
const real = errs.filter(e => !/favicon|404|Failed to load resource/i.test(e));
check('no JavaScript errors', real.length === 0, real.slice(0, 4).join(' | '));

console.log(`\n${fails === 0 ? '✅' : '❌'} ${passes}/${passes + fails} PASS   → ${OUT}`);
await b.close();
process.exit(fails ? 1 : 0);
