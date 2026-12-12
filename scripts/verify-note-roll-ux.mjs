/**
 * Note-roll UX regression sweep — the Phase-2 fixes:
 *  - stage-bar labels never clip at 320/390px (min-width wrap)
 *  - is-narrow strips paint near their logical width, not the 26px floor
 *  - a grip tap deletes/selects like a strip tap (no dead zone)
 *  - a 400ms+ resting finger does not place a note
 *  - delete shows an Undo toast lifted above the stage-bar, and the toast
 *    goes stale on the next edit
 *  - Escape peels the selection then closes the sheet; Delete/arrows/
 *    Shift+arrows edit a selection; ±8va buttons are contextual
 *  - a reopened sheet never slices a top note under the ruler
 *  - a two-finger pan does not leak into a zoom
 *  - the ruler carries a playhead tick; guest sheet mirrors the controls
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const fails = [];
const ok = (cond, name) => {
  console.log(cond ? `ok   ${name}` : `FAIL ${name}`);
  if (!cond) fails.push(name);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 30000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
});

async function openPage(width, height) {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('  pageerror:', e.message));
  await page.setViewport({ width, height, hasTouch: true, isMobile: width < 900 });
  const cdp = await page.createCDPSession();
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  return page;
}

async function openHost(width, height) {
  const page = await openPage(width, height);
  await page.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => Boolean(globalThis.__jam) && Boolean(document.getElementById('splash-start')),
    { timeout: 15000 },
  );
  await page.evaluate(() => document.getElementById('splash-start')?.click());
  await page.waitForFunction(() => Boolean(globalThis.__jam?.audio), { timeout: 25000 });
  await sleep(300);
  return page;
}

async function hostCode(page) {
  for (let i = 0; i < 40; i++) {
    const code = await page.evaluate(() => document.getElementById('host-code')?.textContent ?? '');
    if (code.length === 4) return code;
    await sleep(250);
  }
  return '';
}

async function openGuest(code, width, height) {
  const page = await openPage(width, height);
  await page.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
  for (let i = 0; i < 40; i++) {
    const ready = await page.evaluate(() => {
      const splash = document.getElementById('controller-splash');
      const notes = document.getElementById('controller-notes');
      return Boolean(splash?.hidden) && Boolean(notes && !notes.disabled);
    });
    if (ready) return page;
    await sleep(250);
  }
  return page;
}

async function tap(page, at) {
  const finger = await page.touchscreen.touchStart(at[0], at[1]);
  await finger.end();
}

/* Two fingers moving in parallel — a pan, never a zoom. */
async function twoFingerPan(page, from, to, spread = 80, steps = 6) {
  const a = await page.touchscreen.touchStart(from[0] - spread / 2, from[1]);
  const b = await page.touchscreen.touchStart(from[0] + spread / 2, from[1]);
  for (let i = 1; i <= steps; i++) {
    const dx = ((to[0] - from[0]) * i) / steps;
    const dy = ((to[1] - from[1]) * i) / steps;
    await a.move(from[0] - spread / 2 + dx, from[1] + dy);
    await b.move(from[0] + spread / 2 + dx, from[1] + dy);
  }
  await a.end();
  await b.end();
}

/** A visible, in-scale row's screen point at column `col` of the tape. */
function inScaleSpot(rollSel, col = 0.55) {
  const roll = document.querySelector(rollSel);
  const rollRect = roll.getBoundingClientRect();
  const keys = [...roll.querySelectorAll('.roll__key:not(.is-blocked)')];
  for (const key of keys) {
    const r = key.getBoundingClientRect();
    if (r.top > rollRect.top + 40 && r.bottom < rollRect.bottom - 20) {
      return { x: rollRect.left + rollRect.width * col, y: (r.top + r.bottom) / 2 };
    }
  }
  return null;
}

/* ---------- A. Host 320×568: labels, is-narrow, hold-guard, grip tap ---------- */
{
  const page = await openHost(320, 568);
  await page.evaluate(() => document.getElementById('btn-notes')?.click());
  await sleep(500);
  ok(await page.evaluate(() => !document.getElementById('host-notes-sheet').hidden), 'host notes sheet open (320px)');

  const clip = await page.evaluate(() => {
    const bar = document.querySelector('#host-notes-sheet .stage-bar');
    const bad = [];
    for (const btn of bar.querySelectorAll(':scope > .btn')) {
      if (btn.scrollWidth > btn.clientWidth + 1) bad.push(btn.id || btn.textContent);
    }
    return bad;
  });
  ok(clip.length === 0, `no clipped stage-bar buttons at 320px (${clip.join(',') || 'none'})`);

  const octaveHidden = await page.evaluate(
    () => document.getElementById('host-note-octave-down').hidden && document.getElementById('host-note-octave-up').hidden,
  );
  ok(octaveHidden, '±8va buttons hidden without a selection');

  // A resting finger is not a tap — hold 460ms on an empty cell.
  const spot = await page.evaluate(inScaleSpot, '#host-note-tape', 0.55);
  ok(Boolean(spot), 'found an in-scale row');
  if (spot) {
    const before = await page.evaluate(() => document.getElementById('host-note-tape').querySelectorAll('.roll__note').length);
    const finger = await page.touchscreen.touchStart(spot.x, spot.y);
    await sleep(460);
    await finger.end();
    await sleep(150);
    const held = await page.evaluate(() => document.getElementById('host-note-tape').querySelectorAll('.roll__note').length);
    ok(held === before, `a 460ms hold places no note (${before} → ${held})`);

    await tap(page, [spot.x, spot.y]);
    await sleep(200);
    const placed = await page.evaluate(() => document.getElementById('host-note-tape').querySelectorAll('.roll__note').length);
    ok(placed === before + 1, `a quick tap places a note (${before} → ${placed})`);

    // is-narrow: at ~7.5px steps a 1-step strip should paint near its
    // logical width — under 14px, not the old 26px border-box floor.
    const narrow = await page.evaluate(() => {
      const strip = document.querySelector('#host-note-tape .roll__note');
      if (!strip) return null;
      return {
        cls: strip.classList.contains('is-narrow'),
        painted: strip.getBoundingClientRect().width,
        declared: parseFloat(strip.style.width),
      };
    });
    ok(narrow && narrow.cls, 'short strip carries is-narrow');
    ok(narrow && narrow.painted < Math.max(14, narrow.declared + 3), `painted width tracks the step (${narrow?.painted}px)`);

    // Grip tap deletes — the right edge is part of the strip, not dead space.
    const grip = await page.evaluate(() => {
      const strip = document.querySelector('#host-note-tape .roll__note');
      const g = strip?.querySelector('.roll__resize');
      if (!g) return null;
      const r = g.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    ok(Boolean(grip), 'own strip renders a resize grip');
    if (grip) {
      await tap(page, [grip.x, grip.y]);
      await sleep(200);
      const after = await page.evaluate(() => document.getElementById('host-note-tape').querySelectorAll('.roll__note').length);
      ok(after === placed - 1, `grip tap deletes the note (${placed} → ${after})`);

      const toast = await page.evaluate(() => {
        const t = document.getElementById('host-toast');
        const bar = document.querySelector('#host-notes-sheet .stage-bar').getBoundingClientRect();
        const r = t.getBoundingClientRect();
        return {
          shown: !t.hidden,
          action: t.querySelector('.toast__action')?.textContent ?? '',
          aboveBar: r.bottom <= bar.top + 2,
        };
      });
      ok(toast.shown, 'delete toast shows');
      ok(toast.action === 'Undo', 'delete toast carries an Undo action');
      ok(toast.aboveBar, 'toast sits above the stage-bar');

      await page.evaluate(() => document.querySelector('#host-toast .toast__action')?.click());
      await sleep(250);
      const restored = await page.evaluate(() => document.getElementById('host-note-tape').querySelectorAll('.roll__note').length);
      ok(restored === placed, `toast Undo restores the note (${placed})`);
      ok(
        await page.evaluate(() => document.getElementById('host-toast').hidden),
        'toast hides after Undo',
      );
    }
  }
  await page.close();
}

/* ---------- B. Host 390×844: keyboard editing + ±8va ---------- */
{
  const page = await openHost(390, 844);
  await page.evaluate(() => document.getElementById('btn-notes')?.click());
  await sleep(500);

  const spot = await page.evaluate(inScaleSpot, '#host-note-tape', 0.5);
  const spot2 = await page.evaluate(inScaleSpot, '#host-note-tape', 0.7);
  ok(Boolean(spot) && Boolean(spot2), 'in-scale rows found');
  if (spot && spot2) {
    await tap(page, [spot.x, spot.y]);
    await sleep(150);
    await tap(page, [spot2.x, spot2.y]);
    await sleep(200);
    const placed = await page.evaluate(() => document.getElementById('host-note-tape').querySelectorAll('.roll__note').length);
    ok(placed === 2, `two notes placed (${placed})`);

    // select-and-move on, tap both strips to select them.
    await page.evaluate(() => document.getElementById('host-select-move')?.click());
    await sleep(150);
    const strips = await page.evaluate(() =>
      [...document.querySelectorAll('#host-note-tape .roll__note')].map((s) => {
        const r = s.getBoundingClientRect();
        return { x: r.left + Math.min(4, r.width / 2), y: r.top + r.height / 2 };
      }),
    );
    for (const s of strips) await tap(page, [s.x, s.y]);
    await sleep(200);
    const sel = await page.evaluate(() => document.getElementById('host-note-tape').__selected.size);
    ok(sel === 2, `taps select both strips (${sel})`);
    ok(
      await page.evaluate(() => !document.getElementById('host-note-octave-down').hidden && !document.getElementById('host-note-octave-up').hidden),
      '±8va buttons appear with a selection',
    );

    const before = await page.evaluate(() =>
      [...document.querySelectorAll('#host-note-tape .roll__note')].map((s) => ({
        step: Number(s.dataset.step),
        midi: Number(s.dataset.midi),
      })),
    );

    // ArrowRight nudges by snapSteps (default 1).
    await page.keyboard.press('ArrowRight');
    await sleep(200);
    const nudged = await page.evaluate(() =>
      [...document.querySelectorAll('#host-note-tape .roll__note')].map((s) => Number(s.dataset.step)),
    );
    ok(
      before.every((s, i) => nudged[i] === s.step + 1),
      `ArrowRight nudges selection right (${before.map((s) => s.step)} → ${nudged})`,
    );

    // ArrowDown walks to the next in-scale row (midi strictly decreases).
    await page.keyboard.press('ArrowDown');
    await sleep(200);
    const lowered = await page.evaluate(() =>
      [...document.querySelectorAll('#host-note-tape .roll__note')].map((s) => Number(s.dataset.midi)),
    );
    ok(
      before.every((s, i) => lowered[i] < s.midi),
      `ArrowDown drops to the next in-scale row (${before.map((s) => s.midi)} → ${lowered})`,
    );

    // ±8va: +12 semitones through the degree-safe path.
    await page.evaluate(() => document.getElementById('host-note-octave-up')?.click());
    await sleep(250);
    const octaved = await page.evaluate(() =>
      [...document.querySelectorAll('#host-note-tape .roll__note')].map((s) => Number(s.dataset.midi)),
    );
    ok(
      lowered.every((m, i) => octaved[i] === m + 12),
      `+8va shifts the selection an octave (${lowered} → ${octaved})`,
    );
    ok(
      await page.evaluate(() => document.getElementById('host-note-tape').__selected.size === 2),
      'selection survives ±8va',
    );

    // Escape peels the selection; the sheet stays open.
    await page.keyboard.press('Escape');
    await sleep(150);
    const peeled = await page.evaluate(() => ({
      sel: document.getElementById('host-note-tape').__selected.size,
      open: !document.getElementById('host-notes-sheet').hidden,
    }));
    ok(peeled.sel === 0 && peeled.open, 'Escape clears the selection, sheet stays open');

    // Reselect, Delete, undo via toast. The strips moved an octave since the
    // first tap set — scroll them into view, then tap fresh rects.
    await page.evaluate(() =>
      document.querySelector('#host-note-tape .roll__note')?.scrollIntoView({ block: 'center' }),
    );
    await sleep(150);
    const strips2 = await page.evaluate(() =>
      [...document.querySelectorAll('#host-note-tape .roll__note')].map((s) => {
        const r = s.getBoundingClientRect();
        return { x: r.left + Math.min(4, r.width / 2), y: r.top + r.height / 2 };
      }),
    );
    for (const s of strips2) await tap(page, [s.x, s.y]);
    await sleep(150);
    const sel2 = await page.evaluate(() => document.getElementById('host-note-tape').__selected.size);
    ok(sel2 === 2, `reselected both strips after ±8va (${sel2})`);
    await sleep(200);
    await page.keyboard.press('Delete');
    await sleep(250);
    const deleted = await page.evaluate(() => ({
      notes: document.getElementById('host-note-tape').querySelectorAll('.roll__note').length,
      toast: !document.getElementById('host-toast').hidden,
    }));
    ok(deleted.notes === 0 && deleted.toast, 'Delete removes the selection + shows Undo toast');
    await page.evaluate(() => document.querySelector('#host-toast .toast__action')?.click());
    await sleep(250);
    ok(
      await page.evaluate(() => document.getElementById('host-note-tape').querySelectorAll('.roll__note').length === 2),
      'toast Undo restores both notes',
    );

    // A fresh edit stales the toast: delete one, then place → toast gone.
    await page.evaluate(() => document.getElementById('host-select-move')?.click()); // select-mode off → strip taps delete again
    await sleep(150);
    const stripNow = await page.evaluate(() => {
      const s = document.querySelector('#host-note-tape .roll__note');
      s?.scrollIntoView({ block: 'center' });
      const r = s.getBoundingClientRect();
      return { x: r.left + Math.min(4, r.width / 2), y: r.top + r.height / 2 };
    });
    await tap(page, [stripNow.x, stripNow.y]);
    await sleep(200);
    ok(await page.evaluate(() => !document.getElementById('host-toast').hidden), 'toast re-arms on delete');
    await tap(page, [spot.x, spot.y]);
    await sleep(200);
    ok(await page.evaluate(() => document.getElementById('host-toast').hidden), 'the next edit stales the toast');

    // Escape with nothing selected closes the sheet.
    await page.keyboard.press('Escape');
    await sleep(150);
    ok(await page.evaluate(() => document.getElementById('host-notes-sheet').hidden), 'Escape closes the notes sheet');
  }
  await page.close();
}

/* ---------- C. Host 1366×800: top-note clip + ruler tick + pan latch ---------- */
{
  const page = await openHost(1366, 800);
  await page.evaluate(() => document.getElementById('btn-notes')?.click());
  await sleep(500);

  // Place a note on the topmost in-scale row — the old reveal sliced it under
  // the sticky ruler after a reopen.
  const topSpot = await page.evaluate(() => {
    const roll = document.getElementById('host-note-tape');
    const keys = roll.querySelectorAll('.roll__key');
    const rect = roll.getBoundingClientRect();
    const midis = roll.__midis;
    for (let i = 0; i < midis.length; i++) {
      if (roll.__inScale && !roll.__inScale(midis[i])) continue;
      const rowTop = rect.top + 26 + i * roll.__rowPx;
      return { x: rect.left + 60, y: rowTop + roll.__rowPx / 2 };
    }
    return null;
  });
  ok(Boolean(topSpot), 'top in-scale row located');
  if (topSpot) {
    await tap(page, [topSpot.x, topSpot.y]);
    await sleep(200);
    // Close + reopen — the reveal must not slice the strip under the ruler.
    await page.evaluate(() => document.getElementById('host-notes-close')?.click());
    await sleep(150);
    await page.evaluate(() => document.getElementById('btn-notes')?.click());
    await sleep(600);
    const clip = await page.evaluate(() => {
      const roll = document.getElementById('host-note-tape');
      const strip = roll.querySelector('.roll__note');
      if (!strip) return { missing: true };
      const r = strip.getBoundingClientRect();
      const ruler = roll.querySelector('.roll__ruler').getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, ruler: ruler.bottom };
    });
    ok(!clip.missing, 'top note still painted after reopen');
    ok(
      !clip.missing && (clip.top >= clip.ruler - 0.5 || clip.bottom <= clip.ruler + 0.5),
      `top note is not sliced by the ruler (top ${clip.top?.toFixed(1)}, ruler ${clip.ruler?.toFixed(1)})`,
    );
  }

  ok(
    await page.evaluate(() => Boolean(document.querySelector('#host-note-tape .roll__ruler-play'))),
    'ruler carries a playhead tick element',
  );

  // Two-finger pan: constant spread must not zoom (the old 12px dead-zone
  // leaked). At 1366px the tape fits horizontally, so pan down where the
  // rows actually overflow.
  const before = await page.evaluate(() => {
    const roll = document.getElementById('host-note-tape');
    return { step: roll.__stepPx, row: roll.__rowPx, top: roll.scrollTop };
  });
  const mid = await page.evaluate(() => {
    const r = document.getElementById('host-note-tape').getBoundingClientRect();
    return { x: r.left + r.width * 0.6, y: r.top + r.height * 0.7 };
  });
  await twoFingerPan(page, [mid.x, mid.y], [mid.x - 40, mid.y - 160]);
  await sleep(250);
  const after = await page.evaluate(() => {
    const roll = document.getElementById('host-note-tape');
    return { step: roll.__stepPx, row: roll.__rowPx, top: roll.scrollTop };
  });
  ok(
    Math.abs(after.step - before.step) < 0.5 && Math.abs(after.row - before.row) < 0.5,
    `two-finger pan does not zoom (${before.step}/${before.row} → ${after.step}/${after.row})`,
  );
  // Fingers slide up → the tape follows → the view's scrollTop grows.
  ok(after.top > before.top + 60, `two-finger pan scrolls (${before.top} → ${after.top})`);
  await page.close();
}

/* ---------- D. Guest 390×844: control parity ---------- */
{
  const host = await openHost(390, 844);
  const code = await hostCode(host);
  ok(code.length === 4, `host room code (${code})`);
  const guest = await openGuest(code, 390, 844);
  ok(Boolean(guest), 'guest joined');
  if (guest) {
    await guest.evaluate(() => document.getElementById('controller-notes')?.click());
    await sleep(500);
    const g = await guest.evaluate(() => ({
      open: !document.getElementById('controller-notes-sheet').hidden,
      toast: Boolean(document.getElementById('controller-toast')),
      octDown: document.getElementById('controller-note-octave-down')?.hidden,
      octUp: document.getElementById('controller-note-octave-up')?.hidden,
      clip: [...document.querySelectorAll('#controller-notes-sheet .stage-bar > .btn')].filter(
        (b) => b.scrollWidth > b.clientWidth + 1,
      ).length,
    }));
    ok(g.open, 'guest notes sheet open');
    ok(g.toast, 'guest toast element exists');
    ok(g.octDown && g.octUp, 'guest ±8va hidden without a selection');
    ok(g.clip === 0, `no clipped guest stage-bar buttons (${g.clip})`);
    await guest.keyboard.press('Escape');
    await sleep(150);
    ok(
      await guest.evaluate(() => document.getElementById('controller-notes-sheet').hidden),
      'guest Escape closes the notes sheet',
    );
    await guest.close();
  }
  await host.close();
}

console.log(fails.length ? `\n${fails.length} FAIL` : '\nall green');
await browser.close();
process.exit(fails.length ? 1 : 0);
