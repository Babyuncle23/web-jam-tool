/**
 * Visual checks for the scale-label rail on the XY pad: layout collisions
 * (TRIAD zone label, hint pill vs the 24px bottom rail), the hint's
 * hide-after-first-touch behavior, root/octave label updates on host and
 * guest, and the new 'Touch pad' help section.
 * Needs `node server/server.js` running on :43117.
 */
import puppeteer from 'puppeteer-core';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const URL = 'http://127.0.0.1:43117';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const OUT = join(tmpdir(), 'scale-labels-shots');
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? ' ok ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
};

/** Pixel probe inside the pad canvas (same-context getImageData, bitmap px). */
const RAIL_FN = `function railProbe(canvasId, col) {
  const canvas = document.getElementById(canvasId);
  const ctx = canvas.getContext('2d');
  const rect = canvas.getBoundingClientRect();
  const ratio = canvas.width / Math.max(1, rect.width);
  const w = canvas.width, h = canvas.height;
  const stripH = Math.ceil(22 * ratio);
  const x0 = col == null ? 0 : Math.floor((w / 12) * col);
  const x1 = col == null ? w : Math.floor((w / 12) * (col + 1));
  const data = ctx.getImageData(x0, Math.floor(h - stripH), Math.max(1, x1 - x0), stripH).data;
  let gold = 0, bright = 0, painted = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
    if (a < 60) continue;
    painted++;
    if (r > g + 15 && g > b + 25 && r > 120 && g > 90) gold++;
    if (r > 245 && g > 235 && b > 215) bright++;
  }
  const cw = w / 12;
  const midY = Math.floor(h * 0.72);
  const t0 = ctx.getImageData(Math.floor(cw * 0.5), midY, 1, 1).data;
  const t1 = ctx.getImageData(Math.floor(cw * 1.5), midY, 1, 1).data;
  return {
    gold, bright, painted,
    tintDelta: Math.abs(t0[0] - t1[0]) + Math.abs(t0[1] - t1[1]) + Math.abs(t0[2] - t1[2]),
    hash: data.length + ':' + gold + ':' + bright + ':' + painted,
  };
}`;

const RECTS_FN = `function rects(ids) {
  const out = {};
  for (const id of ids) {
    const el = document.getElementById(id);
    if (!el) { out[id] = null; continue; }
    const r = el.getBoundingClientRect();
    out[id] = { top: r.top, bottom: r.bottom, left: r.left, right: r.right, visible: !el.hidden && r.width > 0 };
  }
  return out;
}`;

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 120000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
});

async function shot(page, name) {
  try {
    await page.screenshot({ path: join(OUT, `${name}.png`) });
  } catch (error) {
    console.log(`shot ${name} skipped: ${error.message}`);
  }
}

async function newHostPage(width, height, mobile = false) {
  const page = await browser.newPage();
  await page.setViewport(mobile
    ? { width, height, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }
    : { width, height });
  page.on('pageerror', (e) => console.log('pageerror:', e.message));
  await page.goto(`${URL}?role=host`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => /^[A-Z2-9]{4}$/.test(document.getElementById('host-code')?.textContent || ''),
    { timeout: 15000, polling: 100 },
  );
  await page.evaluate(() => document.getElementById('splash-start')?.click());
  await page.waitForFunction(
    () => !document.getElementById('host-pad')?.classList.contains('is-locked'),
    { timeout: 30000, polling: 100 },
  );
  await sleep(400);
  return page;
}

/** Layout asserts shared by every pad variant. ids: pad/hint/zones element ids. */
async function checkPadLayout(page, padId, hintId, zonesId, tag) {
  const r = await page.evaluate((padId, hintId, zonesId) => {
    const pad = document.getElementById(padId).getBoundingClientRect();
    const hint = document.getElementById(hintId)?.getBoundingClientRect();
    const zones = document.getElementById(zonesId);
    const triad = zones && !zones.hidden ? zones.lastElementChild.getBoundingClientRect() : null;
    const hintStyle = document.getElementById(hintId) ? getComputedStyle(document.getElementById(hintId)) : null;
    return {
      pad: { bottom: pad.bottom, width: pad.width, height: pad.height },
      hint: hint && { top: hint.top, bottom: hint.bottom, left: hint.left, right: hint.right, opacity: Number(hintStyle.opacity) },
      triad: triad && { top: triad.top, bottom: triad.bottom, left: triad.left, right: triad.right },
    };
  }, padId, hintId, zonesId);
  const railTop = r.pad.bottom - 24;
  if (r.triad) ok(`${tag}: TRIAD clears 24px rail`, r.triad.bottom <= railTop + 0.5, `triad.bottom=${r.triad.bottom.toFixed(1)} railTop=${railTop.toFixed(1)}`);
  ok(`${tag}: hint clears 24px rail`, r.hint.bottom <= railTop + 0.5, `hint.bottom=${r.hint.bottom.toFixed(1)} railTop=${railTop.toFixed(1)}`);
  if (r.triad) {
    const overlap = r.hint.right > r.triad.left && r.hint.left < r.triad.right && r.hint.bottom > r.triad.top && r.hint.top < r.triad.bottom;
    ok(`${tag}: hint and TRIAD don't overlap`, !overlap);
  }
  return r;
}

/* ================= host, desktop ================= */
{
  const page = await newHostPage(1366, 800);
  await checkPadLayout(page, 'host-pad', 'host-pad-hint', 'host-y-zones', 'host-desktop');

  // Chords mode is default: tonic tint + dimmed labels baked in.
  let p = await page.evaluate(`(${RAIL_FN})('host-pad-canvas')`);
  ok('host: tonic tint baked (notes/chords grid)', p.tintDelta > 8, `delta=${p.tintDelta}`);
  ok('host: gold labels in rail', p.gold > 30, `gold=${p.gold}`);

  // Hold a finger mid-pad → its column label turns bright #fff6e4.
  const pad = await page.evaluate(() => {
    const r = document.getElementById('host-pad').getBoundingClientRect();
    return { x: r.left + (r.width / 12) * 4.5, y: r.top + r.height * 0.5 };
  });
  await page.mouse.move(pad.x, pad.y);
  await page.mouse.down();
  await sleep(250);
  p = await page.evaluate(`(${RAIL_FN})('host-pad-canvas', 4)`);
  ok('host: held column label highlights #fff6e4', p.bright > 4, `bright=${p.bright}`);
  await page.mouse.up();
  await sleep(400);

  let hintOpacity = await page.evaluate(() => Number(getComputedStyle(document.getElementById('host-pad-hint')).opacity));
  ok('host: hint hidden after first touch', hintOpacity === 0, `opacity=${hintOpacity}`);

  // FX: labels layer gone, hint text visible again.
  await page.evaluate(() => document.querySelector('#host-pad-mode [data-padmode="fx"]').click());
  await sleep(350);
  p = await page.evaluate(`(${RAIL_FN})('host-pad-canvas')`);
  ok('host: no gold labels in FX', p.gold === 0, `gold=${p.gold}`);
  ok('host: no tonic tint in FX', p.tintDelta <= 8, `delta=${p.tintDelta}`);
  hintOpacity = await page.evaluate(() => Number(getComputedStyle(document.getElementById('host-pad-hint')).opacity));
  ok('host: hint visible again in FX', hintOpacity > 0.9, `opacity=${hintOpacity}`);

  // SMP: canvas covered, hint pill pinned to the top.
  await page.evaluate(() => document.querySelector('#host-pad-mode [data-padmode="sampler"]').click());
  await sleep(350);
  const smp = await page.evaluate(() => {
    const hint = document.getElementById('host-pad-hint').getBoundingClientRect();
    const pad = document.getElementById('host-pad').getBoundingClientRect();
    return { top: hint.top - pad.top, opacity: Number(getComputedStyle(document.getElementById('host-pad-hint')).opacity) };
  });
  ok('host: SMP hint at top, visible', smp.top < 30 && smp.opacity > 0.9, JSON.stringify(smp));

  // Back to notes; hint stays hidden (hintSeen survives the round-trip).
  await page.evaluate(() => document.querySelector('#host-pad-mode [data-padmode="notes"]').click());
  await sleep(350);
  hintOpacity = await page.evaluate(() => Number(getComputedStyle(document.getElementById('host-pad-hint')).opacity));
  ok('host: hint still hidden back in Notes', hintOpacity === 0, `opacity=${hintOpacity}`);

  // Root change re-bakes labels.
  const before = await page.evaluate(`(${RAIL_FN})('host-pad-canvas').hash`);
  await page.evaluate(() => document.getElementById('root-next').click());
  await sleep(300);
  const after = await page.evaluate(`(${RAIL_FN})('host-pad-canvas').hash`);
  ok('host: rail repaints on root change', before !== after, `${before} -> ${after}`);

  // Octave slider (More sheet) re-bakes labels too.
  await page.evaluate(() => document.querySelector('#instrument-row [data-more="pad"]').click());
  await sleep(300);
  await page.evaluate(() => {
    const slider = document.querySelector('#host-fx-sheet .fx-slider--octave input');
    slider.value = '5';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await sleep(300);
  const afterOct = await page.evaluate(`(${RAIL_FN})('host-pad-canvas').hash`);
  ok('host: rail repaints on octave change', after !== afterOct, `${after} -> ${afterOct}`);

  // Help has the new section.
  await page.evaluate(() => document.getElementById('host-fx-close').click());
  await page.evaluate(() => document.querySelector('#host-screen [data-action="help"]').click());
  await sleep(250);
  const helpTitles = await page.evaluate(() => [...document.querySelectorAll('#help-body .help-sec__title')].map((t) => t.textContent));
  ok('host: help shows Touch pad section', helpTitles.includes('Touch pad'), helpTitles.join(','));
  await page.evaluate(() => document.getElementById('help-close').click());
  await shot(page, 'host-desktop');
  await page.close();
}

/* ================= host + guest, phone portrait ================= */
{
  const host = await newHostPage(390, 844, true);
  const code = await host.$eval('#host-code', (el) => el.textContent);

  const guest = await browser.newPage();
  await guest.emulate({ viewport: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, userAgent: UA });
  guest.on('pageerror', (e) => console.log('guest pageerror:', e.message));
  await guest.goto(`${URL}?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
  await guest.waitForFunction(
    () => document.getElementById('controller-status')?.dataset.state === 'online',
    { timeout: 15000, polling: 100 },
  );
  await guest.waitForFunction(
    () => !document.getElementById('pad')?.classList.contains('is-locked'),
    { timeout: 30000, polling: 100 },
  );
  await sleep(400);

  await checkPadLayout(guest, 'pad', 'pad-hint', 'controller-y-zones', 'guest-phone');
  let p = await guest.evaluate(`(${RAIL_FN})('pad-canvas')`);
  ok('guest: tonic tint + gold labels', p.tintDelta > 8 && p.gold > 20, `delta=${p.tintDelta} gold=${p.gold}`);

  // First tap hides the hint on the guest too.
  const padRect = await guest.evaluate(() => {
    const r = document.getElementById('pad').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await guest.touchscreen.tap(padRect.x, padRect.y);
  await sleep(500);
  const gOpacity = await guest.evaluate(() => Number(getComputedStyle(document.getElementById('pad-hint')).opacity));
  ok('guest: hint hidden after first touch', gOpacity === 0, `opacity=${gOpacity}`);

  // Host root change repaints the guest rail (host:state → syncScaleGrid).
  const gBefore = await guest.evaluate(`(${RAIL_FN})('pad-canvas').hash`);
  await host.evaluate(() => document.getElementById('root-next').click());
  await sleep(600);
  const gAfter = await guest.evaluate(`(${RAIL_FN})('pad-canvas').hash`);
  ok('guest: rail follows host root change', gBefore !== gAfter, `${gBefore} -> ${gAfter}`);

  // Guest octave slider re-bakes its own rail.
  await guest.evaluate(() => document.querySelector('#controller-instruments [data-more="pad"]').click());
  await sleep(300);
  await guest.evaluate(() => {
    const slider = document.querySelector('#controller-fx-sheet .fx-slider--octave input');
    slider.value = '5';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await sleep(400);
  const gAfterOct = await guest.evaluate(`(${RAIL_FN})('pad-canvas').hash`);
  ok('guest: rail repaints on local octave change', gAfter !== gAfterOct, `${gAfter} -> ${gAfterOct}`);
  await guest.evaluate(() => document.getElementById('controller-fx-close').click());

  // Guest FX + hint back, then Notes keeps it hidden.
  await guest.evaluate(() => document.querySelector('#controller-pad-mode [data-padmode="fx"]').click());
  await sleep(350);
  const fxOpacity = await guest.evaluate(() => Number(getComputedStyle(document.getElementById('pad-hint')).opacity));
  ok('guest: hint visible again in FX', fxOpacity > 0.9, `opacity=${fxOpacity}`);
  p = await guest.evaluate(`(${RAIL_FN})('pad-canvas')`);
  ok('guest: no gold labels in FX', p.gold === 0, `gold=${p.gold}`);
  await guest.evaluate(() => document.querySelector('#controller-pad-mode [data-padmode="notes"]').click());
  await sleep(350);

  // Help on the guest too.
  await guest.evaluate(() => document.querySelector('#controller-screen [data-action="help"]').click());
  await sleep(250);
  const gHelp = await guest.evaluate(() => [...document.querySelectorAll('#help-body .help-sec__title')].map((t) => t.textContent));
  ok('guest: help shows Touch pad section', gHelp.includes('Touch pad'), gHelp.join(','));
  await guest.evaluate(() => document.getElementById('help-close').click());

  await shot(guest, 'guest-phone');
  await shot(host, 'host-phone');
  await guest.close();
  await host.close();
}

/* ================= host, narrow 320px, F# minor ================= */
{
  const page = await newHostPage(320, 568, true);
  await page.evaluate(() => {
    document.querySelector('#root-chips [data-root="F#"]')?.click();
    document.querySelector('#harmony-row [data-scale="minor"]')?.click();
  });
  await sleep(350);
  const p = await page.evaluate(`(${RAIL_FN})('host-pad-canvas')`);
  ok('320px F#m: gold labels present', p.gold > 20, `gold=${p.gold}`);
  const fit = await page.evaluate(() => {
    const w = document.getElementById('host-pad').getBoundingClientRect().width / 12;
    const fontSize = Math.max(9.5, Math.min(11, Math.floor(w * 0.34)));
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.font = `700 ${fontSize}px system-ui, sans-serif`;
    return { colW: w, fontSize, textW: ctx.measureText('F#4').width };
  });
  ok('320px: F#4 fits its column', fit.textW < fit.colW, JSON.stringify(fit));
  await shot(page, 'host-320-fsm');
  await page.close();
}

/* ================= host, phone landscape 844×390 ================= */
{
  const page = await newHostPage(844, 390, true);
  await checkPadLayout(page, 'host-pad', 'host-pad-hint', 'host-y-zones', 'host-landscape');
  const p = await page.evaluate(`(${RAIL_FN})('host-pad-canvas')`);
  ok('landscape: gold labels present', p.gold > 20, `gold=${p.gold}`);
  const padRect = await page.evaluate(() => {
    const r = document.getElementById('host-pad').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await page.touchscreen.tap(padRect.x, padRect.y);
  await sleep(500);
  const o = await page.evaluate(() => Number(getComputedStyle(document.getElementById('host-pad-hint')).opacity));
  ok('landscape: hint hidden after first touch', o === 0, `opacity=${o}`);
  await shot(page, 'host-landscape');
  await page.close();
}

await browser.close();
rmSync(OUT, { recursive: true, force: true });
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
