/**
 * E2E for the docked 1D rhythm strip replacing ‹ Last ▾ › + .bar-readout.
 *
 *  - Flush docking + 0px scrollH shift across host 1366×800 / 390×844 /
 *    320×568 / 844×390 and guest 390×844 / 844×390 / 320×568 (pad ≥210px).
 *  - Chords zone '9' regains its full quarter (y-zones top = pad.top + 12).
 *  - Cluster render + gestures: tap→capsule, drag-shift (atomic undo),
 *    hold-resize, hold+swipe-up delete; badge; empty-tap dismiss.
 *  - Guest cluster drag reaches the host recorder (own voices only).
 *  - Edit-notes bulk row (‹ scope › + Snap 1/8) on host and guest.
 *  - Hard-Lite: zero DOM mutations on clusters per step — carrier only.
 *
 * Usage: node scripts/verify-rhythm-strip.mjs  (dev server on :43117)
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const check = (name, actual, want) => {
  const ok = want === undefined ? Boolean(actual) : actual === want;
  results.push(ok);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${JSON.stringify(actual)}${want === undefined ? '' : ` (want ${JSON.stringify(want)})`}`);
};

async function pollExpr(page, expression, { timeout = 20000, interval = 250 } = {}) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    last = await page.evaluate(expression);
    if (last?.ok) return last;
    await sleep(interval);
  }
  throw new Error(`timeout ${timeout}ms: ${JSON.stringify(last)}`);
}

/** Pointer helpers — targets .rhythm-strip__track of the given pad root. */
function stripPointer(type, pointerId, x, y) {
  const track = document.querySelector('.rhythm-strip__track');
  const rect = track.getBoundingClientRect();
  track.dispatchEvent(
    new PointerEvent(type, {
      pointerId,
      clientX: rect.left + rect.width * x,
      clientY: rect.top + rect.height * y,
      bubbles: true,
      pointerType: 'touch',
      isPrimary: pointerId === 1,
      pressure: 0.5,
    }),
  );
}

function firePadPointer(type, pointerId, x, y) {
  /* Both screens' markup exists on every page — pick the pad for THIS view. */
  const pad = document.body.dataset.view === 'controller'
    ? document.getElementById('pad')
    : document.getElementById('host-pad');
  const rect = pad.getBoundingClientRect();
  pad.dispatchEvent(
    new PointerEvent(type, {
      pointerId,
      clientX: rect.left + rect.width * x,
      clientY: rect.top + rect.height * (1 - y),
      bubbles: true,
      pointerType: 'touch',
      isPrimary: pointerId === 1,
      pressure: 0.5,
    }),
  );
}

const LAYOUT = `(padSel) => {
  const stage = document.querySelector(padSel).parentElement;
  const strip = stage.querySelector('.rhythm-strip');
  const pad = stage.querySelector('.pad');
  const mode = stage.querySelector('.pad-mode');
  const sr = strip.getBoundingClientRect();
  const pr = pad.getBoundingClientRect();
  const mr = mode.getBoundingClientRect();
  return {
    stripH: Math.round(sr.height),
    flushTop: Math.abs(pr.top - sr.bottom) <= 1.5,
    flushBottom: Math.abs(mr.top - pr.bottom) <= 1.5,
    modeGap: Math.round(mr.top - pr.bottom),
    padH: Math.round(pr.height),
    scrollH: document.scrollingElement.scrollHeight,
    scrollW: document.scrollingElement.scrollWidth,
    vw: innerWidth,
    vh: innerHeight,
    bars: strip.dataset.bars,
  };
}`;

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 30000,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});

try {
  /* ---------- HOST: boot + layout across viewports ---------- */
  const host = await browser.newPage();
  host.on('pageerror', (e) => console.log(`  [host pageerror] ${e.message}`));
  await host.setViewport({ width: 390, height: 844 });
  await host.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await pollExpr(host, '({ ok: document.body.dataset.view === "host" && Boolean(globalThis.__jam) })');
  await host.click('#splash-start');
  await pollExpr(host, `({ ok: Boolean(globalThis.__jam && globalThis.__jam.audio) })`);
  await host.evaluate(`document.querySelector('#mode-row [data-mode="single"]')?.click()`);
  await sleep(250);

  check('host strip mounted', await host.evaluate(`Boolean(document.querySelector('.rhythm-strip'))`), true);
  check('host strip above pad', await host.evaluate(
    `document.querySelector('.rhythm-strip').nextElementSibling?.classList.contains('fx-modes')
      && document.getElementById('host-pad').previousElementSibling?.classList.contains('fx-playhead')`,
  ), true);
  check('old capsule gone', await host.evaluate(`!document.querySelector('.pad-nudge')`), true);
  check('old bar-readout gone', await host.evaluate(`!document.querySelector('.bar-readout')`), true);

  for (const [w, h, wantScroll] of [
    [1366, 800, 800],
    [390, 844, 1334],
    [320, 568, 1237],
  ]) {
    await host.setViewport({ width: w, height: h });
    await sleep(350);
    const m = await host.evaluate(`(${LAYOUT})('#host-pad')`);
    console.log(`host ${w}x${h}:`, JSON.stringify(m));
    check(`host ${w}x${h} strip height`, m.stripH, w <= 380 ? 44 : 48);
    check(`host ${w}x${h} flush dock`, m.flushTop && m.flushBottom, true);
    check(`host ${w}x${h} no h-overflow`, m.scrollW <= w + 1, true);
    check(`host ${w}x${h} scrollH 0-shift`, m.scrollH, wantScroll);
  }
  await host.setViewport({ width: 390, height: 844 });
  await sleep(350);
  /* Chords zone '9' regains the full quarter under the restored top:12. */
  await host.evaluate(`document.querySelector('#mode-row [data-mode="chords"]')?.click()`);
  await sleep(200);
  const zones = await host.evaluate(`(() => {
    const z = document.getElementById('host-y-zones');
    const pad = document.getElementById('host-pad');
    const zr = z.getBoundingClientRect();
    const pr = pad.getBoundingClientRect();
    return { hidden: z.hidden, topGap: Math.round(zr.top - pr.top), h: Math.round(zr.height) };
  })()`);
  console.log('y-zones:', JSON.stringify(zones));
  if (!zones.hidden) {
    check('zone 9 top == pad.top + 12 (+4 border)', zones.topGap, 16);
    check('zone 9 height restored', zones.h > 60, true);
  }
  await host.evaluate(`document.querySelector('#mode-row [data-mode="single"]')?.click()`);

  /* ---------- record a take → clusters ---------- */
  await host.evaluate(`document.getElementById('btn-loop').click()`);
  await sleep(150);
  await host.evaluate(firePadPointer, 'pointerdown', 1, 0.4, 0.6);
  await sleep(250);
  await host.evaluate(firePadPointer, 'pointerup', 1, 0.4, 0.6);
  await host.evaluate(firePadPointer, 'pointerdown', 1, 0.75, 0.6);
  await sleep(250);
  await host.evaluate(firePadPointer, 'pointerup', 1, 0.75, 0.6);
  await sleep(150);
  await host.evaluate(`document.getElementById('btn-loop').click()`);
  await sleep(300);

  const ownNotes = `(() => (window.__jam?.loopFor?.('host')?.notes() ?? []).map((n) => ({ id: n.voiceId, step: n.step, endStep: n.endStep })))()`;
  const notes0 = await host.evaluate(ownNotes);
  check('take recorded', notes0.length >= 2, true);
  const clusterInfo = await host.evaluate(`(() => {
    const cls = [...document.querySelectorAll('.rhythm-strip__cluster')];
    return { n: cls.length, steps: cls.map((c) => Number(c.dataset.step)), hidden: document.querySelector('.rhythm-strip__hint').hidden };
  })()`);
  console.log('clusters:', JSON.stringify(clusterInfo), 'notes:', JSON.stringify(notes0));
  check('clusters == recorded note steps', clusterInfo.n, notes0.length);
  check('empty hint hidden with notes', clusterInfo.hidden, true);
  check('ruler shows 2 bars', await host.evaluate(`document.querySelectorAll('.strip-bar').length`), 2);
  check('bar numbers painted', await host.evaluate(`[...document.querySelectorAll('.strip-bar > span')].map((s) => s.textContent).join(',')`), '1,2');

  /* ---------- tap → capsule ---------- */
  const c0 = clusterInfo.steps[0];
  const tapX = (c0 + 0.5) / 32;
  await host.evaluate(stripPointer, 'pointerdown', 1, tapX, 0.5);
  await sleep(80);
  await host.evaluate(stripPointer, 'pointerup', 1, tapX, 0.5);
  await sleep(120);
  const cap = await host.evaluate(`(() => {
    const cap = document.querySelector('.strip-capsule');
    const r = cap.getBoundingClientRect();
    const stage = document.querySelector('.pad-stage').getBoundingClientRect();
    const btn = cap.querySelector('.strip-cap-btn');
    const br = btn.getBoundingClientRect();
    return {
      shown: !cap.hidden,
      inStage: r.top >= stage.top - 1 && r.left >= stage.left - 1 && r.right <= stage.right + 1,
      belowStrip: Math.abs(r.top - (document.querySelector('.rhythm-strip').getBoundingClientRect().bottom + 4)) < 12,
      btnSize: Math.round(br.height),
      growShown: !cap.querySelector('[data-act="grow"]').hidden,
      delSvg: Boolean(cap.querySelector('[data-act="del"] svg')),
    };
  })()`);
  console.log('capsule:', JSON.stringify(cap));
  check('tap selects → capsule shown', cap.shown, true);
  check('capsule unclipped inside stage', cap.inStage, true);
  check('capsule docks below strip', cap.belowStrip, true);
  check('capsule buttons ≥44px', cap.btnSize >= 44, true);
  check('len controls shown for resizable', cap.growShown, true);
  check('capsule del is svg (no emoji)', cap.delSvg, true);

  /* capsule ▶ shifts only the selected cluster +1/16 */
  const before = await host.evaluate(ownNotes);
  await host.evaluate(`document.querySelector('.strip-capsule [data-act="fwd"]').click()`);
  await sleep(200);
  const after = await host.evaluate(ownNotes);
  const wantSteps = before
    .map((n) => (n.step === c0 ? (n.step + 1) % 32 : n.step))
    .sort((a, b) => a - b)
    .join(',');
  const gotSteps = after.map((n) => n.step).sort((a, b) => a - b).join(',');
  check('capsule ▶ shifts +1/16', gotSteps, wantSteps);

  /* tap empty track dismisses, creates nothing */
  await host.evaluate(stripPointer, 'pointerdown', 1, 0.999, 0.5);
  await sleep(60);
  await host.evaluate(stripPointer, 'pointerup', 1, 0.999, 0.5);
  await sleep(120);
  check('empty tap clears capsule', await host.evaluate(`document.querySelector('.strip-capsule').hidden`), true);
  check('empty tap created nothing', (await host.evaluate(ownNotes)).length, notes0.length);

  /* ---------- drag shift + atomic undo ---------- */
  const dragFrom = await host.evaluate(ownNotes);
  const dragStep = Math.min(...dragFrom.map((n) => n.step));
  await host.evaluate(stripPointer, 'pointerdown', 1, (dragStep + 0.5) / 32, 0.5);
  await sleep(60);
  /* 1:1 pointer mapping: land the finger 3 whole steps right → +3 */
  await host.evaluate(stripPointer, 'pointermove', 1, (dragStep + 3.6) / 32, 0.5);
  await sleep(120);
  const badge = await host.evaluate(`(() => {
    const b = document.querySelector('.strip-badge');
    return { shown: !b.hidden, text: b.textContent };
  })()`);
  console.log('badge:', JSON.stringify(badge));
  check('drag badge shows step label', badge.shown && /\(\+3\)/.test(badge.text), true);
  await host.evaluate(stripPointer, 'pointerup', 1, (dragStep + 3.6) / 32, 0.5);
  await sleep(200);
  const dragged = await host.evaluate(ownNotes);
  const draggedIds = dragFrom.filter((n) => n.step === dragStep).map((n) => n.id);
  check(
    'drag shifted cluster +3',
    draggedIds.every((id) => dragged.find((n) => n.id === id).step === (dragStep + 3) % 32),
    true,
  );
  /* one Undo restores the whole drag */
  await host.evaluate(`document.getElementById('btn-loop-undo').click()`);
  await sleep(250);
  const undone = await host.evaluate(ownNotes);
  check('single undo restores drag', undone.find((n) => n.id === draggedIds[0]).step === dragStep, true);

  /* ---------- hold → resize ---------- */
  const len0 = undone.find((n) => n.id === draggedIds[0]);
  await host.evaluate(stripPointer, 'pointerdown', 1, (dragStep + 0.5) / 32, 0.5);
  await sleep(380); // HOLD_MS = 320
  await host.evaluate(stripPointer, 'pointermove', 1, (dragStep + 2.5) / 32, 0.5);
  await sleep(150);
  await host.evaluate(stripPointer, 'pointerup', 1, (dragStep + 2.5) / 32, 0.5);
  await sleep(200);
  const resized = await host.evaluate(ownNotes);
  console.log('resize:', JSON.stringify({ len0, resized }));
  check('hold+drag lengthened the note', (resized[0].endStep - resized[0].step + 32) % 32 >= 2, true);

  /* ---------- hold + swipe-up delete ---------- */
  const remaining = await host.evaluate(ownNotes);
  await host.evaluate(stripPointer, 'pointerdown', 1, (remaining[0].step + 0.5) / 32, 0.5);
  await sleep(380);
  await host.evaluate(stripPointer, 'pointermove', 1, (remaining[0].step + 0.5) / 32, -0.6);
  await sleep(120);
  check('swipe-up arms danger', await host.evaluate(`Boolean(document.querySelector('.rhythm-strip__cluster.is-danger'))`), true);
  await host.evaluate(stripPointer, 'pointermove', 1, (remaining[0].step + 0.5) / 32, 0.4);
  await sleep(120);
  check('drag back down cancels delete', await host.evaluate(`!document.querySelector('.rhythm-strip__cluster.is-danger')`), true);
  await host.evaluate(stripPointer, 'pointermove', 1, (remaining[0].step + 0.5) / 32, -0.8);
  await sleep(120);
  await host.evaluate(stripPointer, 'pointerup', 1, (remaining[0].step + 0.5) / 32, -0.8);
  await sleep(250);
  const afterDelete = await host.evaluate(ownNotes);
  check('swipe-up released → cluster deleted', afterDelete.length, remaining.length - 1);

  /* ---------- Edit notes bulk row ---------- */
  await host.evaluate(`document.getElementById('btn-notes').click()`);
  await sleep(350);
  const row = await host.evaluate(`(() => {
    const r = document.querySelector('#host-notes-sheet .nudge-row');
    const btns = [...r.querySelectorAll('.btn')].map((b) => b.getBoundingClientRect().height);
    const rr = r.getBoundingClientRect();
    return { shown: Boolean(r), heights: btns, noClip: rr.right <= document.getElementById('host-notes-sheet').getBoundingClientRect().right + 1 };
  })()`);
  check('host nudge row mounted', row.shown, true);
  check('host nudge row 44px buttons', row.heights.every((h) => h >= 44), true);
  check('host nudge row unclipped', row.noClip, true);
  const preNudge = await host.evaluate(ownNotes);
  await host.evaluate(`document.getElementById('host-nudge-next').click()`);
  await sleep(200);
  const postNudge = await host.evaluate(ownNotes);
  check('sheet › nudges scope +1/16', postNudge.every((n, i) => n.step === (preNudge[i].step + 1) % 32), true);
  await host.evaluate(`document.getElementById('host-notes-close').click()`);
  await sleep(200);

  /* ---------- 4-bar 2-row expander ---------- */
  await host.evaluate(`document.getElementById('btn-bars').click()`);
  await sleep(350);
  const bars = await host.evaluate(`document.querySelector('.rhythm-strip').dataset.bars`);
  check('loop grew to 4 bars', bars, '4');
  check('expand handle visible at 4 bars', await host.evaluate(`!document.querySelector('.strip-expand').hidden`), true);
  const tapExpand = `(() => {
    const b = document.querySelector('.strip-expand');
    b.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 9, bubbles: true }));
    b.dispatchEvent(new PointerEvent('pointerup', { pointerId: 9, bubbles: true }));
  })()`;
  await host.evaluate(tapExpand);
  await sleep(250);
  const expanded = await host.evaluate(`(() => {
    const s = document.querySelector('.rhythm-strip');
    const r2 = document.querySelector('.strip-row2');
    const r2c = r2.querySelector('.rhythm-strip__carrier');
    return {
      on: s.classList.contains('is-expanded'),
      row2: !r2.hidden,
      carriers: [s.querySelector('.rhythm-strip__carrier'), r2c].filter(Boolean).length,
      label: document.querySelector('.strip-expand').getAttribute('aria-label'),
    };
  })()`);
  console.log('expanded:', JSON.stringify(expanded));
  check('⌄ expands to 2 rows', expanded.on && expanded.row2, true);
  check('dual playhead carriers when expanded', expanded.carriers, 2);
  check('handle becomes ⌃ collapse', expanded.label, 'Collapse to one row');
  await host.evaluate(tapExpand);
  await sleep(250);
  check('⌃ collapses back', await host.evaluate(`!document.querySelector('.rhythm-strip').classList.contains('is-expanded')`), true);
  /* Shared length propagates to guests — restore 2 bars so guest checks
     keep their /32 step math. */
  await host.evaluate(`(async () => {
    for (let i = 0; i < 3 && document.querySelector('.rhythm-strip').dataset.bars !== '2'; i += 1) {
      document.getElementById('btn-bars').click();
      await new Promise((r) => setTimeout(r, 300));
    }
  })()`);
  await sleep(400);
  check('loop restored to 2 bars', await host.evaluate(`document.querySelector('.rhythm-strip').dataset.bars`), '2');

  /* Landscape phone = touch device (pointer:coarse) + landscape viewport.
     `isMobile` emulation RELOADS the page (kills __jam.audio) → run the
     check on a separate page emulated before goto. */
  const hostL = await browser.newPage();
  hostL.on('pageerror', (e) => console.log(`  [hostL pageerror] ${e.message}`));
  await hostL.emulate({
    viewport: { width: 844, height: 390, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  });
  await hostL.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await pollExpr(hostL, '({ ok: document.body.dataset.view === "host" && Boolean(globalThis.__jam) })');
  await hostL.click('#splash-start');
  await pollExpr(hostL, `({ ok: Boolean(globalThis.__jam && globalThis.__jam.audio) })`);
  await sleep(400);
  check('host 844x390 coarse matches', await hostL.evaluate(`matchMedia('(pointer: coarse)').matches`), true);
  const lm = await hostL.evaluate(`(${LAYOUT})('#host-pad')`);
  console.log('host 844x390 (coarse):', JSON.stringify(lm));
  check('host 844x390 strip 44', lm.stripH, 44);
  check('host 844x390 flush dock', lm.flushTop && lm.flushBottom, true);
  check('host 844x390 no scroll', lm.scrollH <= 396 && lm.scrollW <= 845, true);
  await hostL.close();

  /* ---------- GUEST: own-strip gestures reach the host ---------- */
  const code = await host.evaluate(`document.getElementById('host-code').textContent`);
  const guest = await browser.newPage();
  guest.on('pageerror', (e) => console.log(`  [guest pageerror] ${e.message}`));
  await guest.setViewport({ width: 390, height: 844 });
  await guest.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
  await pollExpr(guest, '({ ok: document.getElementById("controller-splash").hidden })');
  await host.bringToFront();
  await sleep(400);

  for (const [w, h, wantScroll] of [
    [390, 844, 1181],
    [320, 568, null],
  ]) {
    await guest.setViewport({ width: w, height: h });
    await sleep(350);
    const m = await guest.evaluate(`(${LAYOUT})('#pad')`);
    console.log(`guest ${w}x${h}:`, JSON.stringify(m));
    /* .pad-wrap keeps its ~8px pad↔mode gap — docking only requires strip↔pad. */
    check(`guest ${w}x${h} flush dock`, m.flushTop, true);
    check(`guest ${w}x${h} pad↔mode gap ~8`, m.modeGap <= 9, true);
    check(`guest ${w}x${h} strip height`, m.stripH, w <= 380 ? 44 : 48);
    if (w === 320) check('guest 320x568 pad ≥210px', m.padH >= 210, true);
    if (wantScroll) check(`guest ${w}x${h} scrollH 0-shift`, m.scrollH, wantScroll);
  }
  /* Guest landscape = separate emulated page joining the same room. */
  const guestL = await browser.newPage();
  guestL.on('pageerror', (e) => console.log(`  [guestL pageerror] ${e.message}`));
  await guestL.emulate({
    viewport: { width: 844, height: 390, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  });
  await guestL.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
  await pollExpr(guestL, '({ ok: document.getElementById("controller-splash").hidden })');
  await sleep(400);
  const glm = await guestL.evaluate(`(${LAYOUT})('#pad')`);
  console.log('guest 844x390 (coarse):', JSON.stringify(glm));
  check('guest 844x390 strip 44', glm.stripH, 44);
  check('guest 844x390 flush dock', glm.flushTop, true);
  check('guest 844x390 no scroll', glm.scrollH <= 396 && glm.scrollW <= 845, true);
  await guestL.close();
  await guest.setViewport({ width: 390, height: 844 });
  await sleep(350);

  /* guest records then drags a cluster — host recorder follows.
     Rec stays disabled + pad is-locked until the peer fully joins. */
  await pollExpr(guest, '({ ok: !document.getElementById("controller-loop").disabled })');
  await pollExpr(guest, '({ ok: !document.getElementById("pad").classList.contains("is-locked") })');
  await guest.evaluate(`document.getElementById('controller-loop').click()`);
  await sleep(200);
  await guest.evaluate(firePadPointer, 'pointerdown', 1, 0.35, 0.6);
  await sleep(250);
  await guest.evaluate(firePadPointer, 'pointerup', 1, 0.35, 0.6);
  await sleep(150);
  await guest.evaluate(`document.getElementById('controller-loop').click()`);
  await sleep(400);

  const guestCluster = await pollExpr(guest, `(() => {
    const c = document.querySelector('.rhythm-strip__cluster');
    return c ? { ok: true, step: Number(c.dataset.step) } : { ok: false };
  })()`);
  console.log('guest cluster:', JSON.stringify(guestCluster));
  const hostSees = await pollExpr(host, `(() => {
    const loops = globalThis.__jam?.audio?.loops;
    if (!loops) return { ok: false };
    for (const [id, rec] of loops) {
      if (id === 'host') continue;
      const notes = rec.notes();
      if (notes.length) return { ok: true, peer: id, step: notes[0].step };
    }
    return { ok: false };
  })()`);
  check('host recorder mirrors guest take', hostSees.step === guestCluster.step, true);
  /* The peer's notes paint on the HOST strip but desaturated read-only —
     drag/delete must not touch them. */
  await sleep(300);
  check('peer cluster readonly on host strip', await host.evaluate(
    `Boolean(document.querySelector('.rhythm-strip__cluster.is-readonly'))`,
  ), true);

  await guest.evaluate(stripPointer, 'pointerdown', 1, (guestCluster.step + 0.5) / 32, 0.5);
  await sleep(60);
  await guest.evaluate(stripPointer, 'pointermove', 1, (guestCluster.step + 2.5) / 32, 0.5);
  await sleep(150);
  await guest.evaluate(stripPointer, 'pointerup', 1, (guestCluster.step + 2.5) / 32, 0.5);
  await sleep(400);
  const hostMoved = await host.evaluate(`(() => {
    for (const [id, rec] of globalThis.__jam.audio.loops) {
      if (id === 'host') continue;
      const notes = rec.notes();
      if (notes.length) return notes[0].step;
    }
    return -1;
  })()`);
  check('guest drag shifted host recorder +2', hostMoved, (guestCluster.step + 2) % 32);

  /* guest undo parity + Edit-notes row */
  await guest.evaluate(`document.getElementById('controller-notes').click()`);
  await sleep(350);
  check('guest nudge row mounted', await guest.evaluate(`Boolean(document.querySelector('#controller-notes-sheet .nudge-row'))`), true);
  const gPre = await host.evaluate(`(() => { for (const [id, rec] of globalThis.__jam.audio.loops) { if (id==='host') continue; const n = rec.notes(); if (n.length) return n[0].step; } return -1; })()`);
  await guest.evaluate(`document.getElementById('controller-nudge-next').click()`);
  await sleep(400);
  const gPost = await host.evaluate(`(() => { for (const [id, rec] of globalThis.__jam.audio.loops) { if (id==='host') continue; const n = rec.notes(); if (n.length) return n[0].step; } return -1; })()`);
  check('guest sheet › nudges own recorder', gPost, (gPre + 1) % 32);
  await guest.evaluate(`document.getElementById('controller-undo').click()`);
  await sleep(400);
  const gUndo = await host.evaluate(`(() => { for (const [id, rec] of globalThis.__jam.audio.loops) { if (id==='host') continue; const n = rec.notes(); if (n.length) return n[0].step; } return -1; })()`);
  check('guest undo parity restores', gUndo, gPre);
  await guest.evaluate(`document.getElementById('controller-notes-close').click()`);

  /* ---------- HARD-LITE: carrier-only compositor path (?lite=1) ---------- */
  const lite = await browser.newPage();
  lite.on('pageerror', (e) => console.log(`  [lite pageerror] ${e.message}`));
  await lite.setViewport({ width: 390, height: 844 });
  await lite.goto(`${BASE}/?role=host&lite=1`, { waitUntil: 'domcontentloaded' });
  await pollExpr(lite, '({ ok: document.body.dataset.view === "host" && Boolean(globalThis.__jam) })');
  await lite.click('#splash-start');
  await pollExpr(lite, `({ ok: Boolean(globalThis.__jam && globalThis.__jam.audio) })`);
  await lite.evaluate(`document.getElementById('btn-transport').click()`);
  await sleep(300);
  const liteCheck = await lite.evaluate(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const strip = document.querySelector('.rhythm-strip');
    let mutations = 0;
    const mo = new MutationObserver((list) => {
      for (const m of list) {
        // The strip element's own retune writes (--loop-seconds/is-running)
        // are one-shot; anything under it would be per-step work.
        if (m.target === strip) continue;
        mutations += 1;
      }
    });
    mo.observe(strip, { attributes: true, childList: true, subtree: true });
    await sleep(1300); // ≈ 5+ steps at 120bpm
    mo.disconnect();
    const anim = strip.querySelector('.rhythm-strip__carrier');
    const cs = getComputedStyle(anim);
    return { mutations, running: strip.classList.contains('is-running'), anim: cs.animationName };
  })()`);
  console.log('hard-lite:', JSON.stringify(liteCheck));
  check('hard-lite carrier animates', liteCheck.running && liteCheck.anim === 'strip-loop', true);
  check('hard-lite 0 per-step DOM mutations', liteCheck.mutations, 0);
  await lite.close();
  await host.bringToFront();

  /* quiet-touch: computed styles */
  const qt = await host.evaluate(`(() => {
    const t = document.querySelector('.rhythm-strip__track');
    const cs = getComputedStyle(t);
    return { touchAction: cs.touchAction, userSelect: cs.userSelect };
  })()`);
  check('track touch-action none', qt.touchAction, 'none');
  check('track user-select none', qt.userSelect, 'none');

  if (results.some((r) => !r)) throw new Error('assertion failures above');
  console.log(`\nRHYTHM STRIP OK (${results.filter(Boolean).length}/${results.length})`);
} finally {
  await browser.close();
}
