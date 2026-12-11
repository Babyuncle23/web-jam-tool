/**
 * Clear-popover probe (Task 3 diagnostic — promote or remove with the task):
 * tap on the trash button opens the anchored scoped menu; rows clear own
 * instrument / own loop / everyone's loops (600 ms hold). Checks all four
 * viewports for anchoring + clamping, the row visibility matrix, undo/redo,
 * host↔guest `scope:'inst'` sync, and touch-safe backdrop dismissal (zero
 * stray pad notes on real touch taps over the XY pad).
 *
 * Usage: node scripts/verify-clear-popover.mjs
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const QUERY = process.argv[3] ?? '?role=host';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const check = (name, actual, want = true) => {
  const ok = actual === want;
  results.push(ok);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${actual} (want ${want})`);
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

async function clickSelector(page, selector) {
  const point = await page.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    element.scrollIntoView({ block: 'center', inline: 'nearest' });
    const rect = element.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  })()`);
  if (!point) throw new Error(`missing ${selector}`);
  await page.mouse.click(point.x, point.y);
}

async function bootHost(browser, { width, height, hasTouch = false, isMobile = false } = {}) {
  const page = await browser.newPage();
  page.on('pageerror', (error) => console.log(`  [host pageerror] ${error.message}`));
  await page.setViewport({ width, height, hasTouch, isMobile });
  await page.goto(`${BASE}/${QUERY}`, { waitUntil: 'networkidle2' });
  await page.waitForSelector('#splash-start');
  await page.evaluate(() => document.getElementById('splash-start').click());
  await page.waitForFunction(() => document.getElementById('host-audio-status').dataset.state === 'online', {
    timeout: 25000,
  });
  return page;
}

async function bootGuest(browser, code) {
  const page = await browser.newPage();
  page.on('pageerror', (error) => console.log(`  [guest pageerror] ${error.message}`));
  await page.setViewport({ width: 390, height: 844, hasTouch: true, isMobile: true });
  await page.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
  await pollExpr(page, '({ ok: document.getElementById("controller-splash").hidden })');
  return page;
}

const loopTotal = `(() => {
  const loops = window.__jam.audio?.loops;
  if (!loops) return 0;
  let total = 0;
  for (const recorder of loops.values()) total += recorder.notes().length;
  return total;
})()`;

const instCount = (inst) => `(() => {
  const rec = window.__jam.audio?.loops.get('host');
  return rec ? rec.notes().filter((n) => n.instrument === ${JSON.stringify(inst)}).length : 0;
})()`;

const clearDisabled = `document.getElementById('btn-loop-clear').getAttribute('aria-disabled') === 'true'`;
const popOpen = `Boolean(document.querySelector('.clear-pop'))`;

function firePointer(type, pointerId, x, y) {
  const pad = document.getElementById('host-pad');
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

async function recordTap(page) {
  await page.evaluate(() => document.getElementById('btn-loop').click());
  await sleep(150);
  await page.evaluate(firePointer, 'pointerdown', 1, 0.4, 0.6);
  await sleep(350);
  await page.evaluate(firePointer, 'pointerup', 1, 0.4, 0.6);
  await page.evaluate(() => document.getElementById('btn-loop').click());
  await sleep(200);
}

/** addNote + rec toggles: the first toggle lazily creates the host recorder,
 * the trailing one re-runs refreshLoops so Trash re-arms. */
async function seedNote(page, instrument, sample) {
  await page.evaluate((inst, smp) => {
    const btn = document.getElementById('btn-loop');
    btn.click();
    btn.click();
    window.__jam.loopFor('host').addNote({ step: 0, duration: 1, x: 0.5, y: 0.5, instrument: inst, degree: 0, sample: smp });
    btn.click();
    btn.click();
  }, instrument, sample ?? null);
  await sleep(150);
}

const rowInfo = `(() => [...document.querySelectorAll('.clear-pop__row')].map((row) => ({
  id: row.dataset.row,
  disabled: row.getAttribute('aria-disabled') === 'true',
  label: row.textContent,
  badge: row.querySelector('.clear-pop__badge')?.textContent ?? null,
})))()`;

/** Anchoring + clamping + aria + zero extra play-bar children. */
async function checkAnchoring(page, trashSel, recSel, padSel, tag) {
  const before = await page.evaluate(`document.querySelector(${JSON.stringify(trashSel)}).closest('.play-bar').children.length`);
  await clickSelector(page, trashSel);
  await sleep(120);
  check(`${tag}: popover opens on tap`, await page.evaluate(popOpen), true);
  check(`${tag}: aria-expanded`, await page.evaluate(`document.querySelector(${JSON.stringify(trashSel)}).getAttribute('aria-expanded')`), 'true');
  check(`${tag}: haspopup`, await page.evaluate(`document.querySelector(${JSON.stringify(trashSel)}).getAttribute('aria-haspopup')`), 'menu');
  const after = await page.evaluate(`document.querySelector(${JSON.stringify(trashSel)}).closest('.play-bar').children.length`);
  check(`${tag}: play-bar children unchanged`, after === before, true);
  const geo = await page.evaluate(`(() => {
    const card = document.querySelector('.clear-pop').getBoundingClientRect();
    const trash = document.querySelector(${JSON.stringify(trashSel)}).getBoundingClientRect();
    const rec = document.querySelector(${JSON.stringify(recSel)}).getBoundingClientRect();
    return {
      card: { l: Math.round(card.left), r: Math.round(card.right), t: Math.round(card.top), b: Math.round(card.bottom) },
      trashR: Math.round(trash.right), trashB: Math.round(trash.bottom),
      recB: Math.round(rec.bottom), recL: Math.round(rec.left), recR: Math.round(rec.right),
      vw: window.innerWidth, vh: window.innerHeight,
    };
  })()`);
  const inside = geo.card.l >= 4 && geo.card.r <= geo.vw - 4 && geo.card.t >= 4 && geo.card.b <= geo.vh;
  check(`${tag}: card inside viewport ${JSON.stringify(geo.card)} in ${geo.vw}x${geo.vh}`, inside, true);
  const aligned = Math.abs(geo.card.r - geo.trashR) <= 2 || geo.card.r >= geo.vw - 10;
  check(`${tag}: right-aligned or clamped (card.r=${geo.card.r} trash.r=${geo.trashR} vw=${geo.vw})`, aligned, true);
  const clearsRec = geo.card.t >= geo.recB - 1 || geo.card.r <= geo.recL || geo.card.l >= geo.recR;
  check(`${tag}: does not cover Rec`, clearsRec, true);
  return geo;
}

/** Outside tap over the pad via the matching input path; returns pad point. */
async function tapOutside(page, padSel, touch) {
  const point = await page.evaluate(`(() => {
    const rect = document.querySelector(${JSON.stringify(padSel)}).getBoundingClientRect();
    return { x: rect.left + rect.width * 0.25, y: rect.top + rect.height * 0.72 };
  })()`);
  if (touch) await page.touchscreen.tap(point.x, point.y);
  else await page.mouse.click(point.x, point.y);
  await sleep(150);
  return point;
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'shell',
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});

/* ============ A. Host desktop 1360x860 ============ */
{
  const page = await bootHost(browser, { width: 1360, height: 860 });
  // Attack counter: every synth triggerAttack registers — a stray pad note
  // from a swallowed backdrop tap would show up here. On the native backend
  // (Hard-Lite) the counter reads nativeStats.started instead.
  await page.evaluate(() => {
    window.__attacks = 0;
    window.__attacksNow = () => {
      const synth = globalThis.__jam?.audio?.synth;
      if (synth?.backend === 'native') return synth.nativeStats?.started ?? 0;
      return window.__attacks;
    };
    for (const Ctor of [Tone.Synth, Tone.FMSynth]) {
      const orig = Ctor.prototype.triggerAttack;
      Ctor.prototype.triggerAttack = function (...args) {
        window.__attacks += 1;
        return orig.apply(this, args);
      };
    }
  });
  await page.evaluate(() => document.querySelector('#mode-row [data-mode="single"]')?.click());

  // Empty state: Trash disabled, click opens nothing.
  check('desktop: trash disabled with 0 notes', await page.evaluate(clearDisabled), true);
  await clickSelector(page, '#btn-loop-clear');
  await sleep(150);
  check('desktop: disabled trash opens nothing', await page.evaluate(popOpen), false);

  await recordTap(page);
  check('desktop: trash armed after recording', await page.evaluate(clearDisabled), false);
  await checkAnchoring(page, '#btn-loop-clear', '#btn-loop', '#host-pad', 'desktop');

  const rows1 = await page.evaluate(rowInfo);
  check('desktop: rows = [inst]', JSON.stringify(rows1.map((r) => r.id)), '["inst"]');
  check('desktop: inst row enabled + badge', rows1[0] && !rows1[0].disabled && Number(rows1[0].badge) >= 1, true);
  check('desktop: inst label names Pad', /Clear my Pad/.test(rows1[0]?.label ?? ''), true);

  // Outside tap over the pad (mouse path): closes, no stray attack.
  let attacks0 = await page.evaluate('window.__attacksNow()');
  await tapOutside(page, '#host-pad', false);
  check('desktop: outside tap closes', await page.evaluate(popOpen), false);
  check('desktop: no stray pad note', (await page.evaluate('window.__attacksNow()')) === attacks0, true);

  // Escape closes.
  await clickSelector(page, '#btn-loop-clear');
  await sleep(120);
  await page.keyboard.press('Escape');
  await sleep(120);
  check('desktop: Escape closes', await page.evaluate(popOpen), false);

  // Instrument switch closes — a real click can't reach the chips through the
  // backdrop, so fire the pick hook directly with a synthetic click.
  await clickSelector(page, '#btn-loop-clear');
  await sleep(120);
  await page.evaluate(() => document.querySelector('#instrument-row [data-instrument="bass"]')?.click());
  await sleep(120);
  check('desktop: instrument switch closes', await page.evaluate(popOpen), false);

  // Pad-mode switch closes too.
  await clickSelector(page, '#btn-loop-clear');
  await sleep(120);
  await page.evaluate(() => document.querySelector('#host-pad-mode [data-padmode="sampler"]')?.click());
  await sleep(120);
  check('desktop: padMode switch closes', await page.evaluate(popOpen), false);
  await page.evaluate(() => document.querySelector('#host-pad-mode [data-padmode="notes"]')?.click());
  await sleep(80);
  // Back on pad so the Row 1 clear below has something to target.
  await page.evaluate(() => document.querySelector('#instrument-row [data-instrument="pad"]')?.click());
  await sleep(80);

  // Re-tap on Trash closes (the backdrop swallows it as an outside tap).
  await clickSelector(page, '#btn-loop-clear');
  await sleep(120);
  await clickSelector(page, '#btn-loop-clear');
  await sleep(120);
  check('desktop: re-tap trash closes', await page.evaluate(popOpen), false);

  // Row 1 clears only that instrument; undo/redo ride the existing stacks.
  await clickSelector(page, '#btn-loop-clear');
  await sleep(120);
  await clickSelector(page, '.clear-pop__row[data-row="inst"]');
  await sleep(150);
  check('desktop: row1 cleared the loop', await page.evaluate(loopTotal), 0);
  check('desktop: trash disabled again', await page.evaluate(clearDisabled), true);
  check('desktop: popover closed after action', await page.evaluate(popOpen), false);
  await clickSelector(page, '#btn-loop-undo');
  await sleep(200);
  check('desktop: undo restores', (await page.evaluate(loopTotal)) >= 1, true);
  await clickSelector(page, '#btn-loop-redo');
  await sleep(200);
  check('desktop: redo clears again', await page.evaluate(loopTotal), 0);

  // Two instruments: Row 2 appears with a summary; Row 3 stays hidden solo.
  await recordTap(page); // records on pad (still selected)
  await clickSelector(page, '#instrument-row [data-instrument="bass"]');
  await recordTap(page); // and bass
  await clickSelector(page, '#btn-loop-clear');
  await sleep(120);
  const rows2 = await page.evaluate(rowInfo);
  check('desktop: 2-instr rows = [inst, loop]', JSON.stringify(rows2.map((r) => r.id)), '["inst","loop"]');
  check('desktop: loop summary lists both', /Bass/.test(rows2[1]?.label ?? '') && /Pad/.test(rows2[1]?.label ?? ''), true);
  check('desktop: no clear-all row solo', rows2.some((r) => r.id === 'all'), false);
  await clickSelector(page, '.clear-pop__row[data-row="loop"]');
  await sleep(200);
  check('desktop: row2 cleared everything own', await page.evaluate(loopTotal), 0);
  await clickSelector(page, '#btn-loop-undo');
  await sleep(200);
  check('desktop: undo restores row2 clear', (await page.evaluate(loopTotal)) >= 1, true);

  // Only-instrument ≠ selected: Row 1 disabled, Row 2 shown.
  await page.evaluate(() => {
    window.__jam.audio.loops.forEach((recorder) => recorder.clear());
    window.__jam.history; // stacks stay armed for undo; drop them for a clean matrix read
  });
  await seedNote(page, 'pad');
  await clickSelector(page, '#instrument-row [data-instrument="organ"]');
  await clickSelector(page, '#btn-loop-clear');
  await sleep(120);
  const rows3 = await page.evaluate(rowInfo);
  check('desktop: other-inst rows = [inst(off), loop]', JSON.stringify(rows3.map((r) => [r.id, r.disabled])), '[["inst",true],["loop",false]]');
  check('desktop: disabled row reads No Organ notes', /No Organ notes/.test(rows3[0]?.label ?? ''), true);
  await page.keyboard.press('Escape');

  // SMP mode: Row 1 targets the sampler lane view.
  await seedNote(page, 'sampler', 'brah');
  await clickSelector(page, '#host-pad-mode [data-padmode="sampler"]');
  await sleep(120);
  await clickSelector(page, '#btn-loop-clear');
  await sleep(120);
  const rows4 = await page.evaluate(rowInfo);
  check('desktop: smp row1 = Clear my Sampler', /Clear my Sampler/.test(rows4[0]?.label ?? '') && !rows4[0]?.disabled, true);
  await clickSelector(page, '.clear-pop__row[data-row="inst"]');
  await sleep(150);
  check('desktop: sampler notes cleared', await page.evaluate(instCount('sampler')), 0);
  await clickSelector(page, '#host-pad-mode [data-padmode="notes"]');
  await sleep(120);

  await page.close();
}

/* ============ B. Host mobile portrait 390x844 (touch) ============ */
{
  const page = await bootHost(browser, { width: 390, height: 844, hasTouch: true, isMobile: true });
  await page.evaluate(() => {
    window.__attacks = 0;
    window.__attacksNow = () => {
      const synth = globalThis.__jam?.audio?.synth;
      if (synth?.backend === 'native') return synth.nativeStats?.started ?? 0;
      return window.__attacks;
    };
    for (const Ctor of [Tone.Synth, Tone.FMSynth]) {
      const orig = Ctor.prototype.triggerAttack;
      Ctor.prototype.triggerAttack = function (...args) {
        window.__attacks += 1;
        return orig.apply(this, args);
      };
    }
  });
  await seedNote(page, 'pad');
  await checkAnchoring(page, '#btn-loop-clear', '#btn-loop', '#host-pad', 'mobile-p');

  // Real touch tap outside over the pad: backdrop swallows, zero attacks.
  const attacks0 = await page.evaluate('window.__attacksNow()');
  await tapOutside(page, '#host-pad', true);
  check('mobile-p: touch outside-tap closes', await page.evaluate(popOpen), false);
  check('mobile-p: zero stray attacks on touch', (await page.evaluate('window.__attacksNow()')) === attacks0, true);
  check('mobile-p: aria-expanded reset', await page.evaluate(`document.getElementById('btn-loop-clear').getAttribute('aria-expanded')`), 'false');
  await page.close();
}

/* ============ C. Host tight landscape 844x390 (touch) ============ */
{
  const page = await bootHost(browser, { width: 844, height: 390, hasTouch: true, isMobile: true });
  await page.evaluate(() => {
    window.__attacks = 0;
    window.__attacksNow = () => {
      const synth = globalThis.__jam?.audio?.synth;
      if (synth?.backend === 'native') return synth.nativeStats?.started ?? 0;
      return window.__attacks;
    };
    for (const Ctor of [Tone.Synth, Tone.FMSynth]) {
      const orig = Ctor.prototype.triggerAttack;
      Ctor.prototype.triggerAttack = function (...args) {
        window.__attacks += 1;
        return orig.apply(this, args);
      };
    }
  });
  check('landscape: grid layout matched', await page.evaluate(`matchMedia('(orientation: landscape) and (max-height: 560px) and (pointer: coarse)').matches`), true);
  await seedNote(page, 'pad');
  await checkAnchoring(page, '#btn-loop-clear', '#btn-loop', '#host-pad', 'landscape');
  const attacks0 = await page.evaluate('window.__attacksNow()');
  await tapOutside(page, '#host-pad', true);
  check('landscape: touch outside-tap closes', await page.evaluate(popOpen), false);
  check('landscape: zero stray attacks', (await page.evaluate('window.__attacksNow()')) === attacks0, true);
  await page.close();
}

/* ============ D. Host + guest: sync, scope:'inst', hold row ============ */
{
  const host = await bootHost(browser, { width: 1360, height: 860 });
  await host.evaluate(() => {
    window.__attacks = 0;
    window.__attacksNow = () => {
      const synth = globalThis.__jam?.audio?.synth;
      if (synth?.backend === 'native') return synth.nativeStats?.started ?? 0;
      return window.__attacks;
    };
    for (const Ctor of [Tone.Synth, Tone.FMSynth]) {
      const orig = Ctor.prototype.triggerAttack;
      Ctor.prototype.triggerAttack = function (...args) {
        window.__attacks += 1;
        return orig.apply(this, args);
      };
    }
  });
  await seedNote(host, 'pad');
  const code = await host.evaluate('window.__jam.code');
  const guest = await bootGuest(browser, code);

  // Host sees a connected peer → clear-all row appears even before guest notes.
  await clickSelector(host, '#btn-loop-clear');
  await sleep(150);
  const hostRows = await host.evaluate(rowInfo);
  check('sync: host sees clear-all row with peer', hostRows.some((r) => r.id === 'all'), true);
  await host.keyboard.press('Escape');

  // Guest records a take on pad through the real touch path.
  await guest.evaluate(() => document.getElementById('controller-loop').click());
  await sleep(150);
  const padBox = await guest.evaluate(`(() => {
    const r = document.getElementById('pad').getBoundingClientRect();
    return { x: r.left + r.width * 0.4, y: r.top + r.height * 0.4 };
  })()`);
  await guest.touchscreen.tap(padBox.x, padBox.y);
  await sleep(300);
  await guest.evaluate(() => document.getElementById('controller-loop').click());
  const peerId = JSON.stringify(await host.evaluate('window.__jam.lastRemote?.peerId'));
  await pollExpr(host, `(() => { const l = window.__jam.loopFor(${peerId})?.notes().length ?? 0; return { ok: l > 0, l }; })()`);
  await pollExpr(guest, `({ ok: document.getElementById('controller-loop-clear').getAttribute('aria-disabled') !== 'true' })`);

  // Guest popover: Row1 enabled (pad), Row3 visible (host has notes).
  await clickSelector(guest, '#controller-loop-clear');
  await sleep(150);
  const grows = await guest.evaluate(rowInfo);
  check('guest: rows = [inst, all]', JSON.stringify(grows.map((r) => r.id)), '["inst","all"]');
  check('guest: inst badge counts own take', Number(grows[0]?.badge) >= 1, true);

  // Short tap on Hold: no clear, popover stays open.
  const total0 = await host.evaluate(loopTotal);
  await clickSelector(guest, '.clear-pop__row[data-row="all"]');
  await sleep(150);
  check('guest: short tap on hold clears nothing', (await host.evaluate(loopTotal)) === total0, true);
  check('guest: popover stays open after short tap', await guest.evaluate(popOpen), true);

  // Slide-away cancels the arm.
  const rowBox = await guest.evaluate(`(() => {
    const r = document.querySelector('.clear-pop__row[data-row="all"]').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await guest.mouse.move(rowBox.x, rowBox.y);
  await guest.mouse.down();
  await sleep(150);
  await guest.mouse.move(rowBox.x, rowBox.y + 140, { steps: 4 });
  await sleep(700);
  await guest.mouse.up();
  await sleep(150);
  check('guest: slide-away cancels hold', (await host.evaluate(loopTotal)) === total0, true);
  check('guest: popover still open after slide-away', await guest.evaluate(popOpen), true);

  // Real 650 ms hold clears every loop and lands one shared undo entry.
  await guest.mouse.move(rowBox.x, rowBox.y);
  await guest.mouse.down();
  await sleep(700);
  await guest.mouse.up();
  await sleep(300);
  check('guest: held clear-all emptied everything', await host.evaluate(loopTotal), 0);
  check('guest: popover closed after hold', await guest.evaluate(popOpen), false);
  await pollExpr(host, `(() => { const h = window.__jam.history; return { ok: h.global >= 1, h }; })()`);
  await clickSelector(guest, '#controller-loop-undo');
  await pollExpr(host, `(() => { const l = ${loopTotal}; return { ok: l >= ${total0}, l, want: ${total0} }; })()`);
  check('guest: undo restored the shared clear', true, true);

  // scope:'inst' — guest clears only its own bass notes via Row 1.
  await guest.evaluate(() => document.querySelector('#controller-instruments [data-instrument="bass"]')?.click());
  await pollExpr(host, `(() => ({ ok: window.__jam.lastRemote?.instrument === 'bass', remote: window.__jam.lastRemote }))()`);
  await guest.evaluate(() => document.getElementById('controller-loop').click());
  await sleep(150);
  await guest.touchscreen.tap(padBox.x, padBox.y);
  await sleep(300);
  await guest.evaluate(() => document.getElementById('controller-loop').click());
  await pollExpr(host, `(() => { const l = window.__jam.loopFor(${peerId})?.notes().filter((n) => n.instrument === 'bass').length ?? 0; return { ok: l > 0, l }; })()`);
  const hostOwn0 = await host.evaluate(instCount('pad'));
  check('sync: host pad notes before inst clear', hostOwn0 >= 1, true);
  await pollExpr(host, `(() => ({ ok: window.__jam.lastRemote?.instrument === 'bass', remote: window.__jam.lastRemote }))()`);
  // The '→ inst' log only fires on real picks — a clear carrying `instrument`
  // must not add another arrow line.
  const logBefore = await host.evaluate(`document.getElementById('host-log').textContent`);
  await clickSelector(guest, '#controller-loop-clear');
  await sleep(150);
  const g2 = await guest.evaluate(rowInfo);
  check('guest: inst row targets bass', /Clear my Bass/.test(g2[0]?.label ?? ''), true);
  await clickSelector(guest, '.clear-pop__row[data-row="inst"]');
  await sleep(300);
  check('sync: guest bass notes gone on host', await host.evaluate(`window.__jam.loopFor(${peerId})?.notes().filter((n) => n.instrument === 'bass').length ?? 0`), 0);
  check('sync: host pad notes untouched', await host.evaluate(instCount('pad')), hostOwn0);
  const logAfter = await host.evaluate(`document.getElementById('host-log').textContent`);
  const arrowsBefore = (logBefore.match(/→/g) ?? []).length;
  const arrowsAfter = (logAfter.match(/→/g) ?? []).length;
  check('sync: no spurious guest→inst switch logged', arrowsAfter === arrowsBefore, true);
  check('sync: clear event logged', /cleared bass in their loop/.test(logAfter), true);
  check('sync: lastRemote.instrument unchanged', await host.evaluate('window.__jam.lastRemote?.instrument'), 'bass');

  // Rapid reopen never counts cleared notes (optimistic marks).
  await clickSelector(guest, '#controller-loop-clear');
  await sleep(80);
  const g3 = await guest.evaluate(rowInfo);
  check('guest: inst row disabled right after clear', g3[0]?.id === 'inst' && g3[0]?.disabled === true, true);
  check('guest: disabled label', /No Bass notes/.test(g3[0]?.label ?? ''), true);

  // Guest outside-tap over its pad: closes, no touch reaches the host.
  const attacks0 = await host.evaluate('window.__attacksNow()');
  await tapOutside(guest, '#pad', true);
  check('guest: touch outside-tap closes', await guest.evaluate(popOpen), false);
  await sleep(150);
  check('guest: zero stray attacks on host', (await host.evaluate('window.__attacksNow()')) === attacks0, true);

  // Escape + padMode switch close on guest too.
  await clickSelector(guest, '#controller-loop-clear');
  await sleep(120);
  await guest.keyboard.press('Escape');
  await sleep(120);
  check('guest: Escape closes', await guest.evaluate(popOpen), false);
  await clickSelector(guest, '#controller-loop-clear');
  await sleep(120);
  await guest.evaluate(() => document.querySelector('#controller-pad-mode [data-padmode="fx"]')?.click());
  await sleep(120);
  check('guest: padMode switch closes', await guest.evaluate(popOpen), false);

  // Guest mobile anchoring run (390x844) — Re-open only if any marks left.
  const gTotal = await host.evaluate(loopTotal);
  if (gTotal > 0) {
    await clickSelector(guest, '#controller-pad-mode [data-padmode="notes"]');
    await sleep(120);
    await checkAnchoring(guest, '#controller-loop-clear', '#controller-loop', '#pad', 'guest-p');
    await guest.keyboard.press('Escape');
  }

  await guest.close();
  await host.close();
}

await browser.close();
const pass = results.every(Boolean);
console.log(pass ? 'PASS' : 'FAIL');
process.exit(pass ? 0 : 1);
