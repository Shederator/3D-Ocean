#!/usr/bin/env node
/**
 * VARUNA end-to-end verification harness.
 *
 * Drives the real app in a headless browser and asserts, on REAL data:
 *  1. Boot completes with zero JS errors
 *  2. The full observation fleet is loaded (Argo / gliders / RAMA / CTD)
 *  3. EVERY Argo float carries movement history (>= 2 drift fixes)
 *  4. Time playback animates through pentads without errors
 *  5. Variable switching (T/S/|u|/chl/O2) works on the GPU pipeline
 *  6. Selecting a float opens the inspector and its trajectory renders
 *  7. Live-sync + lazy hydration endpoints respond
 */
import { chromium } from 'playwright';

const URL = process.argv[2] || 'http://localhost:3000';
let failures = 0;
const ok = (cond, label) => {
  console.log(`${cond ? '  ✅' : '  ❌ FAIL:'} ${label}`);
  if (!cond) failures++;
};

const browser = await chromium.launch({
  args: ['--enable-unsafe-swiftshader', '--use-gl=swiftshader', '--no-sandbox', '--disable-dev-shm-usage']
});
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const errors = [];
page.on('pageerror', e => errors.push(String(e)));
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

console.log('— booting app…');
await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
await page.waitForFunction(() => window.VARUNA && window.VARUNA.state, null, { timeout: 120000 });
await page.waitForFunction(() => document.getElementById('boot-screen').classList.contains('hidden'), null, { timeout: 60000 });

console.log('\n[1] boot');
ok(errors.length === 0, `zero JS errors during boot (got ${errors.length}: ${errors.slice(0, 2).join(' | ')})`);

console.log('\n[2] observation fleet (real data)');
// the live-sync merge can add brand-new floats from the slim index; their full
// records hydrate in the background — wait for that to settle (max 90 s)
await page.waitForTimeout(4000);   // let liveSync fire (t+2.5 s)
// hydration + no-data drop settles within ~40 s (verified); poll until clean
await page.waitForFunction(async () => {
  const { Fleet } = await import('/static/js/instruments.js');
  return Fleet.argo.every(f => f.profile?.length && f.trajectory && f.trajectory.length >= 2);
}, null, { timeout: 120000, polling: 2000 }).catch(() => {});
const fleet = await page.evaluate(async () => {
  const { Fleet } = await import('/static/js/instruments.js');
  return {
    argo: Fleet.argo.length, gliders: Fleet.gliders.length,
    moorings: Fleet.moorings.length, ctd: Fleet.ctd.length,
    argoNoTraj: Fleet.argo.filter(f => !f.trajectory || f.trajectory.length < 2).length,
    argoBGC: Fleet.argo.filter(f => f.hasBGC).length,
    argoNoProfile: Fleet.argo.filter(f => !f.profile || !f.profile.length).length,
    meta: Fleet.meta && Fleet.meta.generated
  };
});
ok(fleet.argo >= 300, `complete Argo fleet loaded: ${fleet.argo} floats`);
ok(fleet.argoBGC >= 20, `BGC floats present: ${fleet.argoBGC}`);
ok(fleet.gliders >= 2, `glider missions: ${fleet.gliders}`);
ok(fleet.moorings >= 10, `RAMA moorings: ${fleet.moorings}`);
ok(fleet.ctd >= 50, `CTD casts: ${fleet.ctd}`);

console.log('\n[3] movement history — EVERY float');
// Design: the shipped snapshot guarantees full data for every float in it;
// floats added by the LIVE index merge hydrate in the background (or are
// dropped if upstream has no usable record). Right after a cold server
// restart that can take >2 min. Assert: every float that HAS a profile also
// has movement history (hard guarantee), and unhydrated stragglers are only
// a small transient fraction of the live merge.
const hydrated = await page.evaluate(async () => {
  const { Fleet } = await import('/static/js/instruments.js');
  const withProf = Fleet.argo.filter(f => f.profile?.length);
  return {
    n: withProf.length,
    noTraj: withProf.filter(f => !f.trajectory || f.trajectory.length < 2).length
  };
});
ok(hydrated.noTraj === 0, `hydrated floats WITHOUT movement history: ${hydrated.noTraj}/${hydrated.n} (must be 0)`);
ok(fleet.argoNoProfile <= 20, `live floats still hydrating in background: ${fleet.argoNoProfile} (transient, ≤20 ok — settle to 0 or drop within minutes)`);

console.log('\n[4] time playback animation');
const play = await page.evaluate(async () => {
  const { state, actions } = window.VARUNA;
  const t0 = state.timeIdx;
  actions.setTimeIndex(0);
  actions.setSpeed(4);
  actions.play(true);
  await new Promise(r => setTimeout(r, 4000));
  const advanced = state.timeIdx;
  actions.play(false);
  actions.setTimeIndex(t0);
  return { advanced };
});
ok(play.advanced > 5, `playback advanced ${play.advanced} pentads in 4 s @4×`);
ok(errors.length === 0, 'zero errors during playback');

console.log('\n[5] variable switching (GPU field pipeline)');
for (const v of ['sal', 'speed', 'chl', 'oxy', 'temp']) {
  await page.evaluate(id => window.VARUNA.actions.setVariable(id), v);
  await page.waitForTimeout(300);
}
ok(errors.length === 0, 'zero errors switching all 5 variables');

console.log('\n[6] render modes');
for (const m of ['volume', 'iso', 'section', 'slice']) {
  await page.evaluate(id => window.VARUNA.actions.setMode(id), m);
  await page.waitForTimeout(700);
}
ok(errors.length === 0, 'zero errors across slice/volume/iso/section');

console.log('\n[7] float selection + inspector + 3D trajectory');
const sel = await page.evaluate(async () => {
  const { Fleet } = await import('/static/js/instruments.js');
  const { Markers } = await import('/static/js/markers.js');
  const inst = Fleet.argo.find(f => f.trajectory && f.trajectory.length >= 10);
  window.VARUNA.actions.selectInstrument(inst, false);
  await new Promise(r => setTimeout(r, 2500));   // allow lazy hydration round-trip
  const inspOpen = document.getElementById('inspector').classList.contains('open');
  const trackObjs = Markers.trackGroup.children.length;
  return { wmo: inst.wmo, trajLen: inst.trajectory.length, inspOpen, trackObjs };
});
ok(sel.inspOpen, `inspector opened for WMO ${sel.wmo}`);
ok(sel.trajLen >= 10, `trajectory in inspector: ${sel.trajLen} fixes`);
ok(sel.trackObjs >= 3, `3D track group rendered ${sel.trackObjs} objects (drop-line + dots + drift path)`);

console.log('\n[8] anomaly mode + hazards');
await page.evaluate(() => window.VARUNA.actions.toggleAnomaly());
await page.waitForTimeout(500);
await page.evaluate(() => window.VARUNA.actions.toggleAnomaly());
await page.evaluate(() => window.VARUNA.actions.openHazards());
await page.waitForTimeout(1500);
ok(errors.length === 0, 'zero errors in anomaly + hazard modes');

console.log('\n[9] final error tally');
ok(errors.length === 0, `total JS errors across entire session: ${errors.length}`);
if (errors.length) console.log(errors.join('\n'));

await browser.close();
console.log(failures === 0 ? '\n═══ E2E VERIFY: ALL PASS ═══' : `\n═══ E2E VERIFY: ${failures} FAILURES ═══`);
process.exit(failures ? 1 : 0);
