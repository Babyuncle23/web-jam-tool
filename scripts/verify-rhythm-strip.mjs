/**
 * E2E for the docked 1D rhythm strip replacing ‹ Last ▾ › + .bar-readout.
 *
 *  - Flush docking + 0px scrollH shift across host 1366×800 / 390×844 /
 *    320×568 / 844×390 and guest 390×844 / 844×390 / 320×568 (pad ≥210px).
 *  - Chords zone '9' regains its full quarter (y-zones top = pad.top + 12).
 *  - Cluster render + gestures: tap→capsule, drag-shift (atomic undo),
 *    hold-resize, hold+swipe-up delete; badge; empty-tap dismiss.
 *  - Guest cluster drag reaches the host recorder (own voices only).
 *  - Edit-notes snap row (1/16|1/8|1/4 + Snap apply) on host and guest.
 *  - Wrapped notes: symmetric seg insets, tail-piece hit test, seam-crossing
 *    drags both directions, desktop .cluster__grip resize.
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

/* Expanded 2-row occlusion probe: row 2 overlays .pad (0px layout shift)
   so it must win the paint stack, escape every ancestor clipper, and carry
   the ⌃ handle centered on its own bottom edge. */
const OCCLUSION = `(padSel) => {
  const stage = document.querySelector(padSel).parentElement;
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
  const hcy = hr.top + hr.height / 2;
  const hhit = document.elementFromPoint(hr.left + hr.width / 2, hcy);
  /* Non-seam segs (--main / no part class) must keep rounded corners in both
     rows; only --head/--tail/--body square their cut edges. */
  const radii = [...strip.querySelectorAll('.rhythm-strip__track .cluster__seg')]
    .filter((s) => !/seg--(head|tail|body)/.test(s.className))
    .map((s) => parseFloat(getComputedStyle(s).borderTopLeftRadius));
  const hparts = (getComputedStyle(handle).backgroundColor.match(/rgba?\(([^)]+)\)/)?.[1] || '')
    .split(/[\s,/]+/).filter(Boolean);
  /* Seam-cut pieces keep flat corners ONLY on their cut edges. */
  const seamSegs = [...strip.querySelectorAll('.cluster__seg--head,.cluster__seg--tail,.cluster__seg--body')];
  const seamFlat = seamSegs.every((s) => {
    const cs = getComputedStyle(s);
    if (s.classList.contains('cluster__seg--head')) return cs.borderTopRightRadius === '0px' && cs.borderBottomRightRadius === '0px';
    if (s.classList.contains('cluster__seg--tail')) return cs.borderTopLeftRadius === '0px' && cs.borderBottomLeftRadius === '0px';
    return cs.borderTopLeftRadius === '0px' && cs.borderTopRightRadius === '0px';
  });
  return {
    on: strip.classList.contains('is-expanded'),
    row2Shown: !r2.hidden && r2r.height > 8,
    hitClass: hit ? String(hit.className || hit.tagName).split(' ')[0] : 'none',
    hitInStrip: Boolean(hit && hit.closest && hit.closest('.rhythm-strip')),
    notPad: !(hit && hit.closest && hit.closest('.pad')),
    clippedBy,
    overlaysPad: r2r.top < pr.bottom && r2r.bottom > pr.top,
    barLabels: [...r2.querySelectorAll('.strip-bar > span')].map((s) => s.textContent).join(','),
    edgeDelta: Math.round(hcy - r2r.bottom),
    handleHit: hhit === handle || handle.contains(hhit),
    handleOpaque: parseFloat(hparts[3] ?? '1') >= 1,
    segMinRadius: radii.length ? Math.min(...radii) : null,
    segCount: radii.length,
    seamCount: seamSegs.length,
    seamFlat,
    scrollH: document.scrollingElement.scrollHeight,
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
    [390, 844, 1501],
    [320, 568, 1388],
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
    return { n: cls.length, steps: cls.map((c) => Number(c.dataset.step)), hintGone: !document.querySelector('.rhythm-strip__hint') };
  })()`);
  console.log('clusters:', JSON.stringify(clusterInfo), 'notes:', JSON.stringify(notes0));
  check('clusters == recorded note steps', clusterInfo.n, notes0.length);
  check('empty-state hint element removed', clusterInfo.hintGone, true);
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

  /* ---------- wrapped note: insets, tail-grab, seam drag, grip ---------- */
  /* Park a surviving note at 30 with duration 6 → wraps into a head 30..32
     plus a 0..4 tail piece (wide enough for the desktop grip even at 390px);
     stray voices move out of the hit-test zone. */
  await host.evaluate(`(() => {
    const rec = window.__jam.loopFor('host');
    const ns = rec.notes();
    window.__wrapId = ns[0].voiceId;
    rec.moveNote(ns[0].voiceId, { step: 30, duration: 6 });
    for (let i = 1; i < ns.length; i += 1) rec.moveNote(ns[i].voiceId, { step: 16 });
  })()`);
  await host.evaluate(`__jam.hydrateSession(__jam.sessionSnapshot())`);
  await sleep(400);

  /* Symmetric insets: painted segs keep ≥1px off the track content box, so a
     step-0 tail can no longer be clipped by the left border. */
  const inset = await host.evaluate(`(() => {
    const segs = [...document.querySelectorAll('.rhythm-strip__cluster .cluster__seg')];
    const lefts = segs.map((s) => parseFloat(s.style.left));
    return { n: segs.length, minLeft: Math.min(...lefts) };
  })()`);
  check('painted segs exist', inset.n > 0, true);
  check('segs keep ≥1px left inset', inset.minLeft >= 1, true);

  const wrapped = await host.evaluate(`(() => {
    const cls = [...document.querySelectorAll('.rhythm-strip__cluster')];
    return { steps: cls.map((c) => Number(c.dataset.step)), segs: cls.map((c) => c.querySelectorAll('.cluster__seg').length) };
  })()`);
  console.log('wrapped layout:', JSON.stringify(wrapped));
  check('wrapped cluster painted at 30', wrapped.steps.includes(30), true);

  /* Seam-edge regression: a wrap head is the note's ATTACK — its left edge
     must keep the regular 1px ink border + 5px radius (the old code painted
     an invisible 2px --bg-panel stripe → a flat-looking "cut" left edge).
     The separator is allowed only when a neighbour piece ends flush at the
     head's left (--abuts); cut edges are dashed like the note-roll. */
  const seamStyles = await host.evaluate(`(() => {
    const out = [];
    for (const s of document.querySelectorAll('.rhythm-strip__cluster .cluster__seg')) {
      const cs = getComputedStyle(s);
      out.push({
        part: s.className.replace('cluster__seg', '').trim(),
        rTL: cs.borderTopLeftRadius, rBL: cs.borderBottomLeftRadius,
        bL: cs.borderLeftWidth, sL: cs.borderLeftStyle,
        bR: cs.borderRightWidth, sR: cs.borderRightStyle,
        abuts: s.classList.contains('cluster__seg--abuts'),
      });
    }
    return out;
  })()`);
  console.log('seam styles:', JSON.stringify(seamStyles));
  for (const s of seamStyles) {
    if (/head/.test(s.part)) {
      check('wrap head keeps left radius', s.rTL === '5px' && s.rBL === '5px', true);
      check('wrap head keeps 1px ink border (isolated)', s.bL === '1px' && !s.abuts, true);
      check('wrap head cut edge dashed', s.sR === 'dashed', true);
    }
    if (/tail/.test(s.part)) {
      check('wrap tail flat left', s.rTL === '0px' && s.rBL === '0px', true);
      check('wrap tail cut edge dashed', s.sL === 'dashed' && s.bL === '1px', true);
    }
  }

  /* Tail-grab: pressing the 0..2 tail piece must grab THIS cluster (the old
     hit test missed tails and stole a neighbouring cluster). */
  await host.evaluate(stripPointer, 'pointerdown', 1, 1.0 / 32, 0.5);
  await sleep(80);
  await host.evaluate(stripPointer, 'pointermove', 1, 2.5 / 32, 0.5);
  await sleep(80);
  await host.evaluate(stripPointer, 'pointermove', 1, 4.0 / 32, 0.5);
  await sleep(150);
  await host.evaluate(stripPointer, 'pointerup', 1, 4.0 / 32, 0.5);
  await sleep(250);
  const tailDragged = await host.evaluate(
    `__jam.loopFor('host').notes().find((n) => n.voiceId === window.__wrapId).step`,
  );
  check('tail-grab dragged wrapped cluster forward', tailDragged, 1);

  /* Bidirectional seam: drag LEFT past the edge wraps to the high steps —
     the old edge-magnet pinned it at 0. */
  await host.evaluate(stripPointer, 'pointerdown', 1, 3.0 / 32, 0.5);
  await sleep(80);
  await host.evaluate(stripPointer, 'pointermove', 1, -1.0 / 32, 0.5);
  await sleep(150);
  await host.evaluate(stripPointer, 'pointerup', 1, -1.0 / 32, 0.5);
  await sleep(250);
  const seamWrapped = await host.evaluate(
    `__jam.loopFor('host').notes().find((n) => n.voiceId === window.__wrapId).step`,
  );
  check('drag past left edge wraps the seam', seamWrapped, 29);

  /* Desktop grip: mouse pointerdown on the painted .cluster__grip resizes. */
  const gripInfo = await host.evaluate(`(() => {
    const cl = [...document.querySelectorAll('.rhythm-strip__cluster')]
      .find((c) => Number(c.dataset.step) === 29);
    const grip = cl?.querySelector('.cluster__grip');
    if (!grip) return { ok: false };
    const r = grip.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    grip.dispatchEvent(new PointerEvent('pointerdown', {
      pointerId: 5, clientX: x, clientY: y, bubbles: true,
      pointerType: 'mouse', isPrimary: true, button: 0, pressure: 0.5,
    }));
    return { ok: true, x, y };
  })()`);
  check('desktop ew-resize grip painted', gripInfo.ok, true);
  await sleep(80);
  const pxStep = await host.evaluate(
    `document.querySelector('.rhythm-strip__track').getBoundingClientRect().width / 32`,
  );
  await host.evaluate(({ x, y, pxStep: dpx }) => {
    const strip = document.querySelector('.rhythm-strip');
    strip.dispatchEvent(new PointerEvent('pointermove', {
      pointerId: 5, clientX: x + dpx, clientY: y, bubbles: true, pointerType: 'mouse',
    }));
    strip.dispatchEvent(new PointerEvent('pointerup', {
      pointerId: 5, clientX: x + dpx, clientY: y, bubbles: true, pointerType: 'mouse',
    }));
  }, { x: gripInfo.x, y: gripInfo.y, pxStep });
  await sleep(250);
  const gripDur = await host.evaluate(`(() => {
    const n = __jam.loopFor('host').notes().find((m) => m.voiceId === window.__wrapId);
    return (n.endStep - n.step + 32) % 32;
  })()`);
  check('desktop grip resized +1 step', gripDur, 7);

  /* ---------- Edit notes snap row ---------- */
  await host.evaluate(`document.getElementById('btn-notes').click()`);
  await sleep(350);
  const row = await host.evaluate(`(() => {
    const r = document.querySelector('#host-notes-sheet .snap-row');
    const btns = [...r.querySelectorAll('.btn, .chip')].map((b) => b.getBoundingClientRect().height);
    const rr = r.getBoundingClientRect();
    return { shown: Boolean(r), heights: btns, noClip: rr.right <= document.getElementById('host-notes-sheet').getBoundingClientRect().right + 1 };
  })()`);
  check('host snap row mounted', row.shown, true);
  check('host snap row 44px controls', row.heights.every((h) => h >= 44), true);
  check('host snap row unclipped', row.noClip, true);
  check('snap apply disabled at 1/16', await host.evaluate(
    `document.getElementById('host-snap-apply').getAttribute('aria-disabled') === 'true'`,
  ), true);
  /* Park one note on an odd step so 1/8 has work — forward-only snap lifts it. */
  const snapTarget = await host.evaluate(`(() => {
    const rec = window.__jam.loopFor('host');
    const n = rec.notes()[0];
    rec.moveNote(n.voiceId, { step: (n.step % 2 === 0 ? n.step + 1 : n.step) % 32 });
    return rec.notes().find((m) => m.voiceId === n.voiceId).step;
  })()`);
  await host.evaluate(`document.querySelector('#host-notes-sheet [data-snap="2"]').click()`);
  await sleep(150);
  check('snap apply armed at 1/8', await host.evaluate(
    `document.getElementById('host-snap-apply').getAttribute('aria-disabled') !== 'true'`,
  ), true);
  /* The tempo sheet's Rec Snap row mirrors the same pick. */
  check('tempo sheet mirrors snap pick', await host.evaluate(
    `document.querySelector('#host-tempo-sheet [data-snap="2"]').classList.contains('is-on')`,
  ), true);
  await host.evaluate(`document.getElementById('host-snap-apply').click()`);
  await sleep(250);
  const snapped = await host.evaluate(ownNotes);
  check('snap 1/8 moved odd anchor forward', snapped.every((n) => n.step % 2 === 0), true);
  check('snap landed forward (+1 not −1)', snapped.some((n) => n.step === (snapTarget + 1) % 32), true);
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

  /* Expanded occlusion: row 2 overlays .pad with no layout shift, wins the
     stack against it, and the ⌃ handle centers on row 2's bottom edge. */
  const occl390 = await host.evaluate(`(${OCCLUSION})('#host-pad')`);
  console.log('host 390x844 expanded:', JSON.stringify(occl390));
  check('host 390x844 row2 painted over pad', occl390.row2Shown && occl390.overlaysPad, true);
  check('host 390x844 row2 hit-tests inside strip (not pad)', occl390.hitInStrip && occl390.notPad, true);
  check('host 390x844 row2 unclipped by ancestors', occl390.clippedBy === null, true);
  check('host 390x844 row2 labels bars 3,4', occl390.barLabels, '3,4');
  check('host 390x844 ⌃ centered on row2 edge + hittable', Math.abs(occl390.edgeDelta) <= 11 && occl390.handleHit, true);
  check('host 390x844 ⌃ opaque above row2', occl390.handleOpaque, true);
  check('host 390x844 non-seam segs rounded ≥4px', occl390.segMinRadius === null || occl390.segMinRadius >= 4, true);
  check('host 390x844 seam pieces keep flat cut edges', occl390.seamCount === 0 || occl390.seamFlat, true);
  check('host 390x844 expand adds 0px scrollH', occl390.scrollH, 1501);

  /* A row-2 cluster taps open the capsule docked BELOW row 2, and a real
     diagonal drag row2→row1 crosses the seam end-to-end. __wrapId is the
     surviving take voice (the earlier swipe-delete ate the other one). */
  const r2Voice = await host.evaluate(`window.__wrapId`);
  await host.evaluate(`window.__jam.loopFor('host').moveNote(${JSON.stringify(r2Voice)}, { step: 40 })`);
  /* moveNote writes the recorder without repainting the strip — force a
     session round-trip so row 2 actually shows the moved cluster. */
  await host.evaluate(`__jam.hydrateSession(__jam.sessionSnapshot())`);
  await sleep(300);
  const r2seg = await host.evaluate(`(() => {
    const t2 = document.querySelectorAll('.rhythm-strip__track')[1];
    const seg = t2.querySelector('.cluster__seg');
    if (!seg) return null;
    const r = seg.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  check('row 2 carries a cluster seg', Boolean(r2seg), true);
  /* The step-40 note is a single-piece 'main' seg in row 2 — rounded on all
     corners, no attack separator, full opacity (not a seam cut). */
  const r2segKind = await host.evaluate(`(() => {
    const t2 = document.querySelectorAll('.rhythm-strip__track')[1];
    const seg = t2.querySelector('.cluster__seg');
    const cs = getComputedStyle(seg);
    return { cls: seg.className, r: parseFloat(cs.borderTopLeftRadius), op: parseFloat(cs.opacity) };
  })()`);
  const r2dbg = await host.evaluate(`(() => ({
    wrapId: window.__wrapId,
    notes: __jam.loopFor('host').notes().map((n) => ({ id: n.voiceId, step: n.step, end: n.endStep })),
    t2: [...document.querySelectorAll('.rhythm-strip__track')[1].querySelectorAll('.rhythm-strip__cluster')].map((c) => c.dataset.step),
  }))()`);
  console.log('row2 seg kind:', JSON.stringify(r2segKind), JSON.stringify(r2dbg));
  check('row2 main seg rounded ≥4px', r2segKind.cls.includes('--main') && r2segKind.r >= 4 && r2segKind.op === 1, true);
  await host.mouse.click(r2seg.x, r2seg.y);
  await sleep(250);
  const cap2 = await host.evaluate(`(() => {
    const cap = document.querySelector('.strip-capsule');
    const r = cap.getBoundingClientRect();
    const r2b = document.querySelector('.strip-row2').getBoundingClientRect().bottom;
    return { shown: !cap.hidden, top: Math.round(r.top), r2bottom: Math.round(r2b) };
  })()`);
  console.log('row2 capsule:', JSON.stringify(cap2));
  check('row2 tap → capsule shown', cap2.shown, true);
  check('capsule docks below row 2', cap2.top >= cap2.r2bottom - 1, true);
  /* Diagonal drag: dx > MOVE_SLOP enters 'move', then the row the pointer
     lands in sets the step's row. Row2 (y) → row1 (y − stripH). */
  await host.mouse.move(r2seg.x, r2seg.y);
  await host.mouse.down();
  await host.mouse.move(r2seg.x + 24, r2seg.y - 48, { steps: 6 });
  await host.mouse.up();
  await sleep(300);
  const rowDrag = await host.evaluate(ownNotes);
  const r2dragged = rowDrag.find((n) => n.id === r2Voice);
  check('row2→row1 drag crossed the seam', r2dragged && r2dragged.step < 32, true);
  /* And back: row1 → row2 puts it in the second half again. */
  const r1seg = await host.evaluate(`(() => {
    const t1 = document.querySelectorAll('.rhythm-strip__track')[0];
    const seg = t1.querySelector('.cluster__seg');
    if (!seg) return null;
    const r = seg.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (r1seg) {
    await host.mouse.move(r1seg.x, r1seg.y);
    await host.mouse.down();
    await host.mouse.move(r1seg.x + 24, r1seg.y + 48, { steps: 6 });
    await host.mouse.up();
    await sleep(300);
    const rowDrag2 = await host.evaluate(ownNotes);
    const r1dragged = rowDrag2.find((n) => n.id === r2Voice);
    check('row1→row2 drag crossed the seam', r1dragged && r1dragged.step >= 32, true);
  }

  await host.setViewport({ width: 1366, height: 800 });
  await sleep(350);
  const occlD = await host.evaluate(`(${OCCLUSION})('#host-pad')`);
  console.log('host 1366x800 expanded:', JSON.stringify(occlD));
  check('host 1366 row2 painted over pad', occlD.row2Shown && occlD.overlaysPad, true);
  check('host 1366 row2 hit-tests inside strip (not pad)', occlD.hitInStrip && occlD.notPad, true);
  check('host 1366 row2 unclipped by ancestors', occlD.clippedBy === null, true);
  check('host 1366 ⌃ on row2 edge + hittable', Math.abs(occlD.edgeDelta) <= 11 && occlD.handleHit, true);
  check('host 1366 ⌃ opaque above row2', occlD.handleOpaque, true);
  check('host 1366 non-seam segs rounded ≥4px', occlD.segMinRadius === null || occlD.segMinRadius >= 4, true);
  check('host 1366 expand adds 0px scrollH', occlD.scrollH, 800);
  await host.setViewport({ width: 390, height: 844 });
  await sleep(250);

  await host.evaluate(tapExpand);
  await sleep(250);
  check('⌃ collapses back', await host.evaluate(`!document.querySelector('.rhythm-strip').classList.contains('is-expanded')`), true);
  const handleHome = await host.evaluate(`(() => {
    const h = document.querySelector('.strip-expand').getBoundingClientRect();
    const s = document.querySelector('.rhythm-strip').getBoundingClientRect();
    return Math.round(h.top + h.height / 2 - s.bottom);
  })()`);
  check('⌄ straddles row-1 bottom edge', Math.abs(handleHome) <= 1, true);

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
  /* Expanded occlusion on the landscape rail (44px strip). */
  await hostL.evaluate(`document.getElementById('btn-bars').click()`);
  await sleep(350);
  await pollExpr(hostL, `({ ok: !document.querySelector('.strip-expand')?.hidden })`);
  await hostL.evaluate(tapExpand);
  await sleep(250);
  const occlHL = await hostL.evaluate(`(${OCCLUSION})('#host-pad')`);
  console.log('host 844x390 expanded:', JSON.stringify(occlHL));
  check('host 844x390 row2 painted over pad', occlHL.row2Shown && occlHL.overlaysPad, true);
  check('host 844x390 row2 hit-tests inside strip (not pad)', occlHL.hitInStrip && occlHL.notPad, true);
  check('host 844x390 row2 unclipped by ancestors', occlHL.clippedBy === null, true);
  check('host 844x390 ⌃ on row2 edge + hittable', Math.abs(occlHL.edgeDelta) <= 11 && occlHL.handleHit, true);
  check('host 844x390 ⌃ opaque above row2', occlHL.handleOpaque, true);
  check('host 844x390 non-seam segs rounded ≥4px', occlHL.segMinRadius === null || occlHL.segMinRadius >= 4, true);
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

  /* Guest expanded occlusion (host is still at 4 bars — the guest mirrors
     the shared loop length, so its strip offers the same 2-row view). */
  await pollExpr(guest, `({ ok: !document.querySelector('.strip-expand')?.hidden })`);
  await guest.evaluate(tapExpand);
  await sleep(250);
  const occlG = await guest.evaluate(`(${OCCLUSION})('#pad')`);
  console.log('guest 390x844 expanded:', JSON.stringify(occlG));
  check('guest 390x844 row2 painted over pad', occlG.row2Shown && occlG.overlaysPad, true);
  check('guest 390x844 row2 hit-tests inside strip (not pad)', occlG.hitInStrip && occlG.notPad, true);
  check('guest 390x844 row2 unclipped by ancestors', occlG.clippedBy === null, true);
  check('guest 390x844 ⌃ on row2 edge + hittable', Math.abs(occlG.edgeDelta) <= 11 && occlG.handleHit, true);
  check('guest 390x844 ⌃ opaque above row2', occlG.handleOpaque, true);
  check('guest 390x844 non-seam segs rounded ≥4px', occlG.segMinRadius === null || occlG.segMinRadius >= 4, true);
  await guest.evaluate(tapExpand);
  await sleep(250);

  for (const [w, h, wantScroll] of [
    [390, 844, null],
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
  await pollExpr(guestL, `({ ok: !document.querySelector('.strip-expand')?.hidden })`);
  await guestL.evaluate(tapExpand);
  await sleep(250);
  const occlGL = await guestL.evaluate(`(${OCCLUSION})('#pad')`);
  console.log('guest 844x390 expanded:', JSON.stringify(occlGL));
  check('guest 844x390 row2 painted over pad', occlGL.row2Shown && occlGL.overlaysPad, true);
  check('guest 844x390 row2 hit-tests inside strip (not pad)', occlGL.hitInStrip && occlGL.notPad, true);
  check('guest 844x390 row2 unclipped by ancestors', occlGL.clippedBy === null, true);
  check('guest 844x390 ⌃ on row2 edge + hittable', Math.abs(occlGL.edgeDelta) <= 11 && occlGL.handleHit, true);
  check('guest 844x390 ⌃ opaque above row2', occlGL.handleOpaque, true);
  check('guest 844x390 non-seam segs rounded ≥4px', occlGL.segMinRadius === null || occlGL.segMinRadius >= 4, true);
  await guestL.close();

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

  /* guest undo parity + Edit-notes snap row */
  await guest.evaluate(`document.getElementById('controller-notes').click()`);
  await sleep(350);
  check('guest snap row mounted', await guest.evaluate(`Boolean(document.querySelector('#controller-notes-sheet .snap-row'))`), true);
  check('guest My Snap chips present', await guest.evaluate(
    `document.querySelectorAll('#controller-tempo-sheet [data-snap]').length === 3`,
  ), true);
  /* Park EVERY peer note on an odd step (host-side nudge — no undo entry):
     the take is a 4-member chord whose snap anchor is the min member step,
     so one odd member alone wouldn't move the group. */
  const gSteps = `(() => {
    for (const [id, rec] of globalThis.__jam.audio.loops) {
      if (id==='host') continue;
      return rec.notes().map((n) => n.step).sort((a, b) => a - b).join(',');
    }
    return '';
  })()`;
  const gPre = await host.evaluate(`(() => {
    for (const [id, rec] of globalThis.__jam.audio.loops) {
      if (id==='host') continue;
      for (const n of rec.notes()) {
        if (n.step % 2 === 0) rec.moveNote(n.voiceId, { step: n.step + 1 });
      }
      return rec.notes().map((n) => n.step).sort((a, b) => a - b).join(',');
    }
    return '';
  })()`);
  await guest.evaluate(`document.querySelector('#controller-notes-sheet [data-snap="2"]').click()`);
  await sleep(150);
  await guest.evaluate(`document.getElementById('controller-snap-apply').click()`);
  await sleep(400);
  const gPost = await host.evaluate(gSteps);
  const gWant = gPre.split(',').map((s) => String(Number(s) + 1)).sort((a, b) => a - b).join(',');
  check('guest snap snaps own recorder to 1/8', gPost, gWant);
  await guest.evaluate(`document.getElementById('controller-undo').click()`);
  await sleep(400);
  const gUndo = await host.evaluate(gSteps);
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
    const carrier = strip.querySelector('.rhythm-strip__carrier');
    let mutations = 0;
    const mo = new MutationObserver((list) => {
      for (const m of list) {
        if (m.target === strip) continue;
        // The driven playhead writes transform on the carrier every frame —
        // that IS the compositor work this check protects, not DOM churn.
        if (m.target.classList?.contains('rhythm-strip__carrier')) continue;
        mutations += 1;
      }
    });
    mo.observe(strip, { attributes: true, childList: true, subtree: true });
    const t0 = getComputedStyle(carrier).transform;
    await sleep(1300); // ≈ 5+ steps at 120bpm
    mo.disconnect();
    const t1 = getComputedStyle(carrier).transform;
    return {
      mutations,
      running: strip.classList.contains('is-running'),
      driven: strip.classList.contains('is-driven'),
      moved: t0 !== t1 && t1 !== 'none',
    };
  })()`);
  console.log('hard-lite:', JSON.stringify(liteCheck));
  check('hard-lite driven playhead moves', liteCheck.running && liteCheck.driven && liteCheck.moved, true);
  check('hard-lite 0 per-step DOM mutations', liteCheck.mutations, 0);
  await lite.close();
  await host.bringToFront();

  /* ---------- note-start edges: bar 2, wrap seam, no --abuts cut ---------- */
  const segInfo = await host.evaluate(`(() => {
    const strip = globalThis.__jam.strip;
    const mk = (voiceId, step, endStep) => ({ voiceId, step, endStep, instrument: 'pad', owner: 'host', midi: 60, x: 0.5, y: 0.5 });
    const read = () => [...document.querySelectorAll('.rhythm-strip__track .cluster__seg, .rhythm-strip__track--r2 .cluster__seg')].map((s) => {
      const cs = getComputedStyle(s);
      return {
        cls: s.className, left: s.style.left, row: s.closest('.rhythm-strip__track--r2') ? 1 : 0,
        borderLeftStyle: cs.borderLeftStyle, radiusL: parseFloat(cs.borderTopLeftRadius),
      };
    });
    // 32 steps (2 bars): a note opening bar 2, an abutting pair (16→20, 20→24), a wrap 28→4.
    strip.setData({
      notes: [mk('b2', 16, 20), mk('a1', 16, 20), mk('a2', 20, 24), mk('w', 28, 4)],
      steps: 32, mode: 'notes', instrument: 'pad', canEdit: () => true,
    });
    const flat = read();
    // 64 steps expanded: bar-2 note on row 0, bar-3 note on row 1, wrap 60→8.
    strip.setData({
      notes: [mk('b2x', 16, 20), mk('b3x', 40, 44), mk('wx', 60, 8)],
      steps: 64, mode: 'notes', instrument: 'pad', canEdit: () => true,
    });
    strip.setExpanded(true);
    const exp = read();
    strip.setExpanded(false);
    return { flat, exp };
  })()`);
  check('bar-2 note paints a main seg (1-row)', segInfo.flat.some((s) => s.cls.includes('--main')), true);
  check('abutting pair: no --abuts cut anywhere', segInfo.flat.every((s) => !s.cls.includes('--abuts')), true);
  const wrapHead = segInfo.flat.find((s) => s.cls.includes('--head'));
  const wrapTail = segInfo.flat.find((s) => s.cls.includes('--tail'));
  check('wrap note keeps a head piece at its start', Boolean(wrapHead), true);
  check('wrap note keeps a tail piece at step 0', Boolean(wrapTail) && parseFloat(wrapTail.left) <= 2, true);
  check('note-start edge: head/main left border solid ink', segInfo.flat.filter((s) => s.cls.includes('--main') || s.cls.includes('--head')).every((s) => s.borderLeftStyle === 'solid' && s.radiusL > 0), true);
  const row1Note = segInfo.exp.find((s) => s.row === 1 && (s.cls.includes('--main') || s.cls.includes('--head')));
  check('bar-3 note paints on expanded row 2 with a rounded left edge', Boolean(row1Note) && row1Note.radiusL > 0 && row1Note.borderLeftStyle === 'solid', true);
  const expWrap = segInfo.exp.filter((s) => s.cls.includes('--head') || s.cls.includes('--tail'));
  check('64-step wrap splits head(row1)→tail(row0)', expWrap.some((s) => s.row === 1 && s.cls.includes('--head')) && expWrap.some((s) => s.row === 0 && s.cls.includes('--tail')), true);
  // Restore the strip's real data before the suite moves on.
  await host.evaluate(`globalThis.__jam.strip.setData({ notes: [], steps: 32, mode: 'notes', instrument: 'pad', canEdit: () => true })`);
  await host.evaluate(`document.getElementById('btn-notes')?.click()`).catch(() => {});
  await host.evaluate(`document.getElementById('controller-notes-close')?.click?.() || document.getElementById('notes-close')?.click?.()`).catch(() => {});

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
