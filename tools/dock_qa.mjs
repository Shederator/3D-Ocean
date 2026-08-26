#!/usr/bin/env node
/**
 * Dock QA — verifies the bottom dock is geometrically STABLE across the year.
 *
 * The bug this guards against: the transport readout used to contain variable
 * length text ("Spring Inter-monsoon · pentad 16/73 · day 76"), so the flex
 * dock re-laid-out on every pentad — the timeline visibly jumped month to
 * month. This walks all 73 pentads and asserts every dock cell keeps a
 * constant width, then captures screenshots for visual review.
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const URL = process.argv[2] || 'http://localhost:3000';
const OUT = process.argv[3] || '/tmp/dockqa';
mkdirSync(OUT, { recursive: true });

const CELLS = ['#dock-transport', '#dock-timeline', '#dock-speed', '#dock-legend', '#tl-date'];

const browser = await chromium.launch({
  args: ['--enable-unsafe-swiftshader', '--use-gl=swiftshader', '--no-sandbox', '--disable-dev-shm-usage']
});

let failed = 0;

for (const [label, w, h] of [['desktop', 1680, 950], ['laptop', 1366, 820], ['narrow', 1200, 760]]) {
  const p = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 2 });
  const errors = [];
  p.on('pageerror', e => errors.push(String(e)));
  p.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  console.log(`[${label}] loading…`);
  await p.goto(URL, { waitUntil: 'load', timeout: 120_000 });
  try { await p.waitForSelector('#boot-screen.hidden', { timeout: 120_000 }); }
  catch { console.log(`[${label}] boot screen never cleared`); }
  await p.waitForTimeout(2500);
  console.log(`[${label}] booted, sweeping year…`);

  // ---- sweep the whole year, recording the box of every dock cell ----------
  // Done in ONE page.evaluate: refreshTimeUI is synchronous and getBoundingClientRect
  // forces layout, so widths are exact without waiting for a rendered frame —
  // which matters because the 3D scene runs on software GL here.
  const res = await p.evaluate(sels => {
    const widths = {}, labels = [];
    for (const s of sels) widths[s] = [];
    for (let i = 0; i < 73; i++) {
      window.VARUNA.actions.setTimeIndex(i);
      for (const s of sels) {
        const el = document.querySelector(s);
        widths[s].push(el ? Math.round(el.getBoundingClientRect().width * 100) / 100 : null);
      }
      labels.push(`${String(i).padStart(2, '0')} ${document.querySelector('#tl-date')?.textContent.trim()}`);
    }
    return { widths, labels };
  }, CELLS);

  console.log(`\n=== ${label} (${w}×${h}) ===`);
  for (const s of CELLS) {
    const vals = [...new Set(res.widths[s])];
    const ok = vals.length === 1;
    if (!ok) failed++;
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${s.padEnd(16)} widths: ${vals.join(', ')}`);
  }
  const L = res.labels;
  console.log(`  sample labels: ${L[0]} | ${L[15]} | ${L[40]} | ${L[72]}`);
  if (errors.length) { failed++; console.log('  JS ERRORS:', errors.slice(0, 5)); }

  // ---- screenshots at four seasons ----------------------------------------
  // page.screenshot with an explicit clip, NOT locator.screenshot: the latter
  // waits for the element to stop moving, and the rAF render loop on software
  // GL never satisfies that, so it always times out.
  const box = await p.locator('#dock').boundingBox();
  for (const [name, idx] of [['jan', 0], ['mar', 15], ['aug', 47], ['dec', 70]]) {
    await p.evaluate(i => window.VARUNA.actions.setTimeIndex(i), idx);
    await p.waitForTimeout(260);
    await p.screenshot({ path: `${OUT}/${label}-dock-${name}.png`, clip: box });
  }
  // palette editor open — checks the settings popover has room to breathe
  await p.evaluate(() => document.querySelector('#lg-edit').click());
  await p.waitForTimeout(400);
  await p.screenshot({
    path: `${OUT}/${label}-palette-open.png`,
    clip: { x: Math.max(0, w - 420), y: Math.max(0, h - 460), width: Math.min(420, w), height: Math.min(460, h) }
  });
  await p.evaluate(() => document.querySelector('#lg-edit').click());
  await p.waitForTimeout(250);
  await p.screenshot({ path: `${OUT}/${label}-full.png` });
  await p.close();
}

await browser.close();
console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll dock geometry checks PASSED');
process.exit(failed ? 1 : 0);
