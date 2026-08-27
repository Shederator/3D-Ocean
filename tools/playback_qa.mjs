// Headless end-to-end QA: real-data boot, playback-driven platform movement,
// every variable + anomaly sampling real values at the selected time.
import puppeteer from 'puppeteer';

const URL = process.env.QA_URL || 'http://localhost:3000';
const browser = await puppeteer.launch({
  headless: 'new',
  args: ['--no-sandbox', '--use-gl=swiftshader', '--enable-unsafe-swiftshader']
});
const page = await browser.newPage();
await page.setViewport({ width: 1500, height: 900 });
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error' && !m.text().includes('502')) errors.push('console: ' + m.text()); });

await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
await page.waitForFunction(() => window.VARUNA && window.VARUNA.state, { timeout: 120000 });
await page.waitForFunction(() =>
  document.getElementById('boot-screen')?.classList.contains('hidden'), { timeout: 120000 });

const r = await page.evaluate(async () => {
  const { state, actions } = window.VARUNA;
  const out = { checks: [], fail: [] };
  const ok = (name, cond, info = '') => (cond ? out.checks : out.fail).push(`${name}${info ? ' — ' + info : ''}`);

  const om = await import('/static/js/ocean-model.js');
  const inst = await import('/static/js/instruments.js');
  const mk = await import('/static/js/markers.js');
  const { Fleet, positionAt, profileAtTime } = inst;
  const { Markers } = mk;

  // 1) real data loaded via the compact v3 path
  ok('atlas encoding', /i8/.test(om.REAL.encoding || ''), om.REAL.encoding);
  ok('fleet counts', Fleet.argo.length > 300 && Fleet.moorings.length >= 11 && Fleet.gliders.length >= 2 && Fleet.ctd.length >= 50,
    `argo=${Fleet.argo.length} moor=${Fleet.moorings.length} glider=${Fleet.gliders.length} ctd=${Fleet.ctd.length}`);

  // 2) every mooring has a real monthly series
  const withSeries = Fleet.moorings.filter(m => m.series?.length).length;
  ok('mooring series', withSeries === Fleet.moorings.length, `${withSeries}/${Fleet.moorings.length}`);

  // 3) playback moves platforms — sample marker positions at two pentads
  const argosWithFixes = Fleet.argo.filter(f => f._fixes?.length > 3);
  ok('argo movement histories', argosWithFixes.length > 250, `${argosWithFixes.length} floats with >3 real fixes`);
  actions.setTimeIndex(10);
  const pos10 = argosWithFixes.slice(0, 60).map(f => {
    const g = Markers.byId[f.id]; return [g.position.x, g.position.z];
  });
  actions.setTimeIndex(60);
  const pos60 = argosWithFixes.slice(0, 60).map(f => {
    const g = Markers.byId[f.id]; return [g.position.x, g.position.z];
  });
  let moved = 0;
  for (let i = 0; i < pos10.length; i++) {
    const dx = pos10[i][0] - pos60[i][0], dz = pos10[i][1] - pos60[i][1];
    if (Math.hypot(dx, dz) > 0.01) moved++;
  }
  ok('argo markers move with playback', moved > 30, `${moved}/60 moved between pentad 10 and 60`);

  // 3b) OUTLOOK honesty — future positions are unknowable: between two future
  // pentads NO platform may move; markers hold at their newest real fix.
  const fut1 = Math.min(72, om.TIME.nowIndex + 5), fut2 = 72;
  if (fut1 < fut2) {
    actions.setTimeIndex(fut1);
    const pf1 = argosWithFixes.slice(0, 60).map(f => { const g = Markers.byId[f.id]; return [g.position.x, g.position.z]; });
    const heldF = argosWithFixes.slice(0, 60).every(f => f._playback?.held === 'future');
    actions.setTimeIndex(fut2);
    const pf2 = argosWithFixes.slice(0, 60).map(f => { const g = Markers.byId[f.id]; return [g.position.x, g.position.z]; });
    let movedFut = 0;
    for (let i = 0; i < pf1.length; i++)
      if (Math.hypot(pf1[i][0] - pf2[i][0], pf1[i][1] - pf2[i][1]) > 1e-6) movedFut++;
    ok('no platform moves in the outlook (future)', movedFut === 0 && heldF,
      `${movedFut}/60 moved between future pentads ${fut1}→${fut2}; held=future flags ${heldF ? 'set' : 'MISSING'}`);
    const gf = inst.positionAt(Fleet.gliders[0], fut2);
    ok('glider held at newest fix in outlook', gf.held === 'future', `held=${gf.held}`);
  }

  // glider movement
  const gl = Fleet.gliders[0];
  const g10 = positionAt(gl, 10), g60 = positionAt(gl, 60);
  ok('glider playback position', Math.hypot(g10.lon - g60.lon, g10.lat - g60.lat) > 0.01 || g10.held !== g60.held,
    `p10=(${g10.lon.toFixed(2)},${g10.lat.toFixed(2)},${g10.held}) p60=(${g60.lon.toFixed(2)},${g60.lat.toFixed(2)},${g60.held})`);

  // mooring stays fixed but its profile follows the playback month
  const mo = Fleet.moorings.find(m => m.series?.length > 3);
  if (mo) {
    const pJan = profileAtTime(mo, 3), pJul = profileAtTime(mo, 40);
    ok('mooring time-resolved profile', pJan && pJul && (pJan.label !== pJul.label || mo.series.length === 1),
      `Jan→${pJan?.label} Jul→${pJul?.label}`);
  }

  // 3c) CURRENTS layers — streamlines / vectors / particles all integrate the
  // SAME real GODAS field at the playback time, and rebuild when time changes.
  try {
    const pm = await import('/static/js/particles.js');
    const P = pm.Particles;
    actions.setVariable('speed');
    actions.setLayer('streamlines', true);
    actions.setLayer('vectors', true);
    const waitRebuild = () => new Promise(res => {
      const t0 = performance.now();
      const tick = () => (!P._streamDirty && !P._vecDirty) || performance.now() - t0 > 8000 ? res() : requestAnimationFrame(tick);
      tick();
    });
    actions.setTimeIndex(8);            // Feb (NE monsoon)
    await waitRebuild();
    const posA = P.streamMesh.geometry.getAttribute('position').array.slice(0, 3000);
    const tnA = P.tn;
    actions.setTimeIndex(40);           // mid-Jul (SW monsoon)
    await waitRebuild();
    const posB = P.streamMesh.geometry.getAttribute('position').array.slice(0, 3000);
    const tnB = P.tn;
    let sdiff = 0;
    for (let i = 0; i < Math.min(posA.length, posB.length); i++)
      if (Math.abs(posA[i] - posB[i]) > 1e-4) sdiff++;
    ok('streamlines rebuild at playback time', tnA !== tnB && sdiff > 500,
      `tn ${tnA.toFixed(3)}→${tnB.toFixed(3)}, ${sdiff}/3000 coords changed`);
    // the field they integrate shows the real Somali Jet monsoon reversal
    const [uJan] = om.currentF(52.5, 8, 10, om.tNorm(3));
    const [uJul] = om.currentF(52.5, 8, 10, om.tNorm(40));
    ok('streamline field = real GODAS (Somali Jet reversal)', uJan < 0 && uJul > 0.2,
      `Jan u=${uJan.toFixed(3)} → Jul u=${uJul.toFixed(3)} m/s`);
    // outlook: tn keeps advancing (seasonal climatology, badged OUTLOOK by UI)
    actions.setTimeIndex(Math.min(72, om.TIME.nowIndex + 10));
    await waitRebuild();
    ok('streamlines outlook = climatology tn', Math.abs(P.tn - om.tNorm(state.timeIdx)) < 1e-9,
      `P.tn=${P.tn.toFixed(3)} at outlook pentad ${state.timeIdx}`);
    ok('vector glyphs present', P.vecMesh.count > 50, `${P.vecMesh.count} darts`);
    // particles advect in the same field
    const p0 = P.pos.slice(0, 40);
    P.updateParticles(0.5);
    let movedP = 0;
    for (let k = 0; k < 20; k++)
      if (Math.abs(P.pos[k * 2] - p0[k * 2]) + Math.abs(P.pos[k * 2 + 1] - p0[k * 2 + 1]) > 1e-6) movedP++;
    ok('particles advected by real currents', movedP >= 18, `${movedP}/20 moved`);
    actions.setLayer('streamlines', false);
    actions.setLayer('vectors', false);
  } catch (e) { ok('currents layers playback', false, e.message); }

  // 4) all variables + anomaly give real, physically sane values at t
  const probes = [];
  for (const [id, lo, hi] of [['temp', -5, 36], ['sal', 24, 43], ['speed', 0, 4], ['chl', 0, 40], ['oxy', 0, 400]]) {
    const v1 = om.fieldSampleJS(id, 67, 12, 50, om.tNorm(10), -4000, false);
    const v2 = om.fieldSampleJS(id, 67, 12, 50, om.tNorm(46), -4000, false);
    const a = om.fieldSampleJS(id, 67, 12, 50, om.tNorm(10), -4000, true);
    probes.push(`${id}: t10=${v1.toFixed(3)} t46=${v2.toFixed(3)} anom=${a.toFixed(3)}`);
    ok(`var ${id} real+seasonal`, isFinite(v1) && isFinite(v2) && v1 > lo && v1 < hi && Math.abs(v1 - v2) > 1e-4 && isFinite(a));
  }
  out.probes = probes;

  // 5) full mode & variable sweep with playback running — no exceptions
  try {
    for (const mode of ['slice', 'volume', 'iso', 'section']) {
      actions.setMode(mode);
      for (const v of ['temp', 'sal', 'speed', 'chl', 'oxy']) actions.setVariable(v);
      actions.setTimeIndex(20 + Math.floor(Math.random() * 30));
    }
    actions.setMode('slice'); actions.setVariable('temp');
    actions.toggleAnomaly(); actions.setTimeIndex(33); actions.toggleAnomaly();
    ok('mode/variable/anomaly sweep', true);
  } catch (e) { ok('mode/variable/anomaly sweep', false, e.message); }

  // 6) select an argo float and run playback — inspector stays consistent
  try {
    actions.selectInstrument(argosWithFixes[0]);
    actions.setTimeIndex(15);
    const sub1 = document.getElementById('insp-sub').textContent;
    actions.setTimeIndex(55);
    const sub2 = document.getElementById('insp-sub').textContent;
    ok('inspector tracks playback position', sub1 !== sub2 || argosWithFixes[0]._playback?.held, `"${sub1}" vs "${sub2}"`);
    actions.selectInstrument(null);
  } catch (e) { ok('inspector tracks playback position', false, e.message); }

  // 7) honest wall-clock anchoring
  ok('TIME year is real', om.TIME.year >= 2026, `year=${om.TIME.year} now=${om.TIME.nowIndex}`);
  return out;
});

console.log('== PASS ==');
for (const c of r.checks) console.log('  ✓', c);
console.log('== PROBES =='); 
for (const p of r.probes) console.log('  ', p);
if (r.fail.length) { console.log('== FAIL =='); for (const f of r.fail) console.log('  ✗', f); }
if (errors.length) { console.log('== JS ERRORS =='); for (const e of errors) console.log('  !', e); }
await browser.close();
process.exit(r.fail.length || errors.length ? 1 : 0);
