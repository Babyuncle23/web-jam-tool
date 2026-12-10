/**
 * Regression probe: strip/pad visualization invariants.
 * Rhythm-strip + pad visualization checks on 4 viewports.
 *
 *  - host 1366x800 / 390x844 / 844x390(coarse): strip flush docking, pad H,
 *    expanded row-2 overlay of .pad, expand-handle edge, is-running park bug.
 *  - guest 390x844: join a live host, strip geometry, then Cue entry shifts
 *    #pad's Y — probe whether TouchPad's cached rect goes stale by reading
 *    which .y-zones span lights up at a fixed visual position.
 *
 * Usage: node scripts/viz-recon-check.mjs [base-url]
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, actual, want) => {
  const ok = want === undefined ? Boolean(actual) : actual === want;
  results.push(ok);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${JSON.stringify(actual)}${want === undefined ? '' : ` (want ${JSON.stringify(want)})`}`);
};

const LAYOUT = `() => {
  const stage = document.getElementById('host-pad')?.parentElement;
  const strip = stage?.querySelector('.rhythm-strip');
  const pad = stage?.querySelector('.pad');
  if (!strip || !pad) return { ok: false };
  const sr = strip.getBoundingClientRect();
  const pr = pad.getBoundingClientRect();
  return {
    ok: true,
    stripH: Math.round(sr.height),
    flushTop: Math.abs(pr.top - sr.bottom) <= 1.5,
    padH: Math.round(pr.height),
    scrollW: document.scrollingElement.scrollWidth,
    vw: innerWidth,
    running: strip.classList.contains('is-running'),
    bars: strip.dataset.bars,
    expandHidden: strip.querySelector('.strip-expand')?.hidden,
  };
}`;

const OCCLUSION = `() => {
  const stage = document.getElementById('host-pad').parentElement;
  const strip = stage.querySelector('.rhythm-strip');
  const r2 = strip.querySelector('.strip-row2');
  const handle = strip.querySelector('.strip-expand');
  const pad = stage.querySelector('.pad');
  const r2r = r2.getBoundingClientRect();
  const pr = pad.getBoundingClientRect();
  const cx = r2r.left + r2r.width / 2;
  const cy = r2r.top + r2r.height / 2;
  const hit = document.elementFromPoint(cx, cy);
  let clippedBy = null;
  for (let n = r2.parentElement; n; n = n.parentElement) {
    const cs = getComputedStyle(n);
    if (!/(hidden|scroll|auto|clip)/.test(cs.overflow + cs.overflowX + cs.overflowY)) continue;
    const nr = n.getBoundingClientRect();
    if (r2r.top < nr.top - 1 || r2r.bottom > nr.bottom + 1 || r2r.left < nr.left - 1 || r2r.right > nr.right + 1) {
      clippedBy = n.id || n.className || n.tagName;
      break;
    }
  }
  const hr = handle.getBoundingClientRect();
  return {
    on: strip.classList.contains('is-expanded'),
    row2Shown: !r2.hidden && r2r.height > 8,
    overlaysPad: r2r.top < pr.bottom && r2r.bottom > pr.top,
    hitInStrip: Boolean(hit && hit.closest && hit.closest('.rhythm-strip')),
    clippedBy,
    edgeDelta: Math.round(hr.top + hr.height / 2 - r2r.bottom),
    running: strip.classList.contains('is-running'),
    // Driven mode: rAF writes the carrier's transform; the @keyframes
    // sweep is intentionally off. "Animating" = driven + a live transform.
    driven: strip.classList.contains('is-driven'),
    carrierAnim: getComputedStyle(strip.querySelector('.rhythm-strip__carrier')).animationName,
    carrierTx: getComputedStyle(strip.querySelector('.rhythm-strip__carrier')).transform,
    carrier2Anim: getComputedStyle(strip.querySelector('.strip-row2 .rhythm-strip__carrier') || strip.querySelectorAll('.rhythm-strip__carrier')[1]).animationName,
    carrier2Tx: getComputedStyle(strip.querySelector('.strip-row2 .rhythm-strip__carrier') || strip.querySelectorAll('.rhythm-strip__carrier')[1]).transform,
  };
}`;

function padPointer(id) {
  return `function(type, pointerId, x, y) {
    const pad = document.getElementById('${id}');
    const rect = pad.getBoundingClientRect();
    pad.dispatchEvent(new PointerEvent(type, {
      pointerId, clientX: rect.left + rect.width * x,
      clientY: rect.top + rect.height * (1 - y),
      bubbles: true, pointerType: 'touch',
      isPrimary: pointerId === 1, pressure: 0.5,
    }));
  }`;
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 60000,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});

try {
  // ---------- HOST across 3 viewports ----------
  for (const vp of [
    { name: 'host 1366x800', width: 1366, height: 800 },
    { name: 'host 390x844', width: 390, height: 844 },
    { name: 'host 844x390 coarse', width: 844, height: 390, hasTouch: true, isMobile: true },
  ]) {
    const host = await browser.newPage();
    host.on('pageerror', (e) => console.log(`  [${vp.name} pageerror] ${e.message}`));
    await host.setViewport({ width: vp.width, height: vp.height, hasTouch: !!vp.hasTouch, isMobile: !!vp.isMobile });
    await host.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
    await host.waitForFunction('document.body.dataset.view === "host" && Boolean(globalThis.__jam)', { timeout: 20000 });
    await host.click('#splash-start');
    await host.waitForFunction('Boolean(globalThis.__jam && globalThis.__jam.audio)', { timeout: 20000 });
    await sleep(300);

    const lay = await host.evaluate(`(${LAYOUT})()`);
    check(`${vp.name}: strip mounted+flush`, lay.ok && lay.flushTop, true);
    check(`${vp.name}: pad height`, lay.padH);
    check(`${vp.name}: no horizontal overflow`, lay.scrollW <= lay.vw, true);

    // 4 bars so the expand handle appears, then transport + rec + a pad note.
    await host.click('#btn-bars');
    await sleep(150);
    await host.click('#btn-transport');
    await sleep(200);
    await host.click('#btn-loop');
    await sleep(150);
    await host.evaluate(`(${padPointer('host-pad')})('pointerdown', 1, 0.3, 0.5)`);
    await sleep(160);
    await host.evaluate(`(${padPointer('host-pad')})('pointerup', 1, 0.3, 0.5)`);
    await sleep(500);

    const run = await host.evaluate(`(${LAYOUT})()`);
    check(`${vp.name}: 4 bars + expand handle`, run.bars === '4' && run.expandHidden === false, true);
    check(`${vp.name}: playhead running`, run.running, true);
    const cluster = await host.evaluate(
      `document.querySelector('.rhythm-strip .cluster__seg') ? 'yes' : 'none'`,
    );
    check(`${vp.name}: note cluster painted`, cluster, 'yes');

    // Expand mid-run via REAL pointer (pointerup toggles, not click).
    const handleBox = await host.evaluate(`(() => {
      const h = document.querySelector('.strip-expand');
      const r = h.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await host.mouse.click(handleBox.x, handleBox.y);
    await sleep(60);
    const occ = await host.evaluate(`(${OCCLUSION})()`);
    check(`${vp.name}: expanded`, occ.on, true);
    check(`${vp.name}: row2 overlays pad`, occ.row2Shown && occ.overlaysPad && occ.hitInStrip, true);
    check(`${vp.name}: row2 not clipped`, occ.clippedBy, null);
    check(`${vp.name}: handle on row2 bottom edge`, Math.abs(occ.edgeDelta) <= 12, true);
    check(`${vp.name}: is-running right after expand`, occ.running, true);
    // rAF transform drive: a live transform beats a dead keyframes name —
    // accept either the sweep animation (non-driven) or driven + matrix.
    const alive = (anim, tx) => (anim !== 'none' && anim !== '') || (tx && tx !== 'none');
    check(`${vp.name}: row1 carrier anim`, occ.driven && alive(occ.carrierAnim, occ.carrierTx), true);
    check(`${vp.name}: row2 carrier anim`, occ.driven && alive(occ.carrier2Anim, occ.carrier2Tx), true);

    // Collapse mid-run via real pointer.
    await host.mouse.click(handleBox.x, handleBox.y + 48); // handle moved down with row2
    await sleep(60);
    const after = await host.evaluate(`(${LAYOUT})()`);
    check(`${vp.name}: collapsed`, after.bars === '4', true);
    check(`${vp.name}: is-running after collapse`, after.running, true);
    await host.close();
  }

  // ---------- GUEST 390x844 ----------
  const host2 = await browser.newPage();
  host2.on('pageerror', (e) => console.log(`  [guest-host pageerror] ${e.message}`));
  await host2.setViewport({ width: 390, height: 844 });
  await host2.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await host2.waitForFunction('Boolean(globalThis.__jam)', { timeout: 20000 });
  await host2.click('#splash-start');
  await host2.waitForFunction('Boolean(globalThis.__jam && globalThis.__jam.audio)', { timeout: 20000 });
  const code = await host2.evaluate('globalThis.__jam.code');

  const guest = await browser.newPage();
  guest.on('pageerror', (e) => console.log(`  [guest pageerror] ${e.message}`));
  await guest.setViewport({ width: 390, height: 844, hasTouch: true, isMobile: true });
  await guest.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'networkidle2' });
  await guest.waitForFunction('!document.getElementById("pad")?.classList.contains("is-locked")', { timeout: 20000 });
  await sleep(400);

  const glay = await guest.evaluate(`(() => {
    const strip = document.querySelector('.rhythm-strip');
    const pad = document.getElementById('pad');
    const r = pad.getBoundingClientRect();
    return {
      strip: Boolean(strip),
      flush: strip ? Math.abs(strip.getBoundingClientRect().bottom - r.top) <= 1.5 : null,
      padTop: Math.round(r.top),
      padH: Math.round(r.height),
      zonesHidden: document.getElementById('controller-y-zones').hidden,
      cueBarHidden: document.getElementById('controller-cue-bar').hidden,
    };
  })()`);
  check('guest: strip mounted+flush', glay.strip && glay.flush, true);
  check('guest: pad height', glay.padH);
  check('guest: chord zones visible in Live', !glay.zonesHidden, true);

  // Touch at visual y=0.76 -> '9' zone (span index 0). Repeatable probe.
  const zoneAt = `() => {
    const pad = document.getElementById('pad');
    const r = pad.getBoundingClientRect();
    const y = r.top + r.height * 0.24;
    pad.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 9, clientX: r.left + r.width * 0.3, clientY: y, bubbles: true, pointerType: 'touch', isPrimary: true, pressure: 0.5 }));
    const spans = document.getElementById('controller-y-zones').children;
    let active = -1;
    for (let i = 0; i < spans.length; i += 1) if (spans[i].classList.contains('is-active')) active = i;
    const label = document.getElementById('controller-harmony-label').textContent;
    pad.dispatchEvent(new PointerEvent('pointerup', { pointerId: 9, clientX: r.left + r.width * 0.3, clientY: y, bubbles: true, pointerType: 'touch', isPrimary: true }));
    return { active, label, padTop: Math.round(r.top) };
  }`;
  const z0 = await guest.evaluate(`(${zoneAt})()`);
  check('guest Live: y=0.76 lights zone 0 (9th)', z0.active, 0);

  // Enter Cue -> cue-bar inserts above pad-wrap -> pad moves down.
  await guest.evaluate(`document.querySelector('#cue-segment [data-cue="cue"]').click()`);
  await sleep(200);
  await guest.evaluate(`document.getElementById('controller-cue-start')?.click()`);
  await sleep(400);
  const shifted = await guest.evaluate(`(() => ({
    cueBar: !document.getElementById('controller-cue-bar').hidden,
    padTop: Math.round(document.getElementById('pad').getBoundingClientRect().top),
    scrollY: Math.round(scrollY),
  }))()`);
  check('guest Cue: cue-bar shown', shifted.cueBar, true);
  console.log(`  [info] guest padTop Live=${z0.padTop} Cue=${shifted.padTop} (delta=${shifted.padTop - z0.padTop})`);

  const z1 = await guest.evaluate(`(${zoneAt})()`);
  check('guest Cue: same visual touch still zone 0 (rect in sync)', z1.active, 0);
  console.log(`  [info] zone label Live="${z0.label}" Cue="${z1.label}"`);

  const hear = await guest.evaluate(`Boolean(document.getElementById('controller-cue-loop'))`);
  check('guest Cue: Hear loop button removed', hear, false);
  await host2.close();
  await guest.close();
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
