/**
 * Loop-length sheets + bar display check: host + one guest.
 * - #btn-bars opens #host-length-sheet: 3 size chips, an always-visible grow
 *   block (Repeat | Empty — Restore only while hidden bars sit in the stash),
 *   Escape/backdrop/Done close.
 * - Grow modes: 'auto'/Restore recalls parked cells+notes, Repeat stamps the
 *   bars in play, Empty leaves honest blanks and drops the stash.
 * - Shrinking is non-destructive: tail cells park in drumStash, notes in the
 *   recorder's #dropped — a regrow's Restore brings both back.
 * - The drums sheet's length chips keep tap=resize / hold=stamp.
 * - Guest: #controller-bars opens #controller-length-sheet; size taps send
 *   {drumLength, duplicate, clearTail}; Cue blocks them with a toast.
 * - The rhythm strip's ruler shows numbered bar compartments and the drum
 *   ruler marks mirrors under repeat — unchanged by the new sheets.
 * - Layouts verified at 320/390/844/1366 host + guest.
 * - Screenshots land in scripts/shots for eyeballing.
 */
import puppeteer from 'puppeteer-core';
import { mkdirSync } from 'node:fs';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const OUT = 'C:/Users/nikit/Desktop/coding and game dev/collaborative music/scripts/shots';
mkdirSync(OUT, { recursive: true });
const errors = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

const sheetState = (id) => `(() => {
  const sheet = document.getElementById('${id}');
  if (!sheet) return { ok: false, missing: true };
  const sizes = [...sheet.querySelectorAll('[data-length]')].map((c) => ({
    len: c.dataset.length, picked: c.classList.contains('is-picked'),
  }));
  const grow = [...sheet.querySelectorAll('[data-grow]')].map((c) => ({
    mode: c.dataset.grow, picked: c.classList.contains('is-picked'),
    hidden: c.hidden, off: c.getAttribute('aria-disabled') === 'true',
  }));
  return {
    ok: !sheet.hidden,
    open: !sheet.hidden,
    sizes,
    grow,
    growOff: sheet.querySelector('.length-sheet__grow')?.classList.contains('is-disabled'),
    hint: sheet.querySelector('.length-sheet__grow .seq-hint')?.textContent.trim(),
  };
})()`;

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 20000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
});

try {
  const host = await browser.newPage();
  host.on('pageerror', (e) => errors.push(`host pageerror: ${e.message}`));
  await host.setViewport({ width: 1360, height: 900 });
  await host.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await pollExpr(host, '({ ok: document.body.dataset.view === "host" && Boolean(globalThis.__jam) })');
  await host.click('#splash-start');
  await pollExpr(host, `(() => {
    const jam = globalThis.__jam;
    return { ok: Boolean(jam && jam.audio && document.getElementById('host-code').textContent.length === 4) };
  })()`);
  const code = await host.evaluate(`document.getElementById('host-code').textContent`);
  // Test wire tap: every control message the guest sends lands here.
  await host.evaluate(() => {
    window.__wire = { control: [] };
    window.__jam.socket.socket.on('controller:control', (m) => window.__wire.control.push(m));
  });

  const guest = await browser.newPage();
  guest.on('pageerror', (e) => errors.push(`guest pageerror: ${e.message}`));
  await guest.setViewport({ width: 390, height: 844 });
  await guest.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
  await pollExpr(guest, '({ ok: document.getElementById("controller-splash").hidden })');
  // A foreground second page parks the host tab (visibilitychange →
  // beginPark stops the drums). Real usage keeps the host focused — bring
  // it back so beginWake restarts the drum sequence.
  await host.bringToFront();

  // 1. Parked readout: the strip parks its playhead at the transport
  //    position (step 0) with a static transform and numbered bar cells.
  const parked = await pollExpr(host, `(() => {
    const strip = document.querySelector('.rhythm-strip');
    const carrier = strip?.querySelector('.rhythm-strip__carrier');
    if (!strip || !carrier) return { ok: false };
    return {
      ok: true,
      running: strip.classList.contains('is-running'),
      transform: carrier.style.transform || getComputedStyle(carrier).transform,
      bars: [...strip.querySelectorAll('.strip-bar > span')].map((s) => s.textContent).join(','),
    };
  })()`);
  console.log('idle:', JSON.stringify(parked));
  if (parked.running) throw new Error('parked strip should not be running');
  if (parked.bars !== '1,2') throw new Error(`expected bars 1,2 got "${parked.bars}"`);

  // 2. Bars button starts on "2 bars"; a tap opens the length sheet.
  const barsLabel = await host.evaluate(`document.getElementById('btn-bars').textContent.trim()`);
  if (!/2\s*bars/i.test(barsLabel)) throw new Error(`bars button should read "2 bars", got "${barsLabel}"`);
  await clickSelector(host, '#btn-bars');
  let sheet = await pollExpr(host, sheetState('host-length-sheet'));
  console.log('host sheet @2bars:', JSON.stringify(sheet));
  if (!sheet.open) throw new Error('#btn-bars should open the length sheet');
  if (sheet.sizes.length !== 3) throw new Error(`expected 3 size chips, got ${sheet.sizes.length}`);
  if (!sheet.sizes.find((s) => s.len === '32')?.picked) throw new Error('2 bars should be picked');
  // No stash yet → Restore hidden, Repeat auto-picked.
  const restoreChip = sheet.grow.find((g) => g.mode === 'restore');
  if (!restoreChip?.hidden) throw new Error('Restore should hide without a stash');
  if (sheet.grow.length !== 3) throw new Error(`expected 3 grow chips, got ${sheet.grow.length}`);
  if (!sheet.grow.find((g) => g.mode === 'repeat')?.picked) throw new Error('Repeat should be auto-picked');
  await host.screenshot({ path: `${OUT}/length-sheet-host.png` });

  // 3. Pick 4 bars — loop grows (default mode: no stash → repeat tile).
  await clickSelector(host, '#host-length-sheet [data-length="64"]');
  const grown = await pollExpr(host, `(() => {
    const bars = document.querySelectorAll('.strip-bar').length;
    const btn = document.getElementById('btn-bars').textContent.trim();
    return { ok: bars === 4 && /4\\s*bars/i.test(btn), bars, btn };
  })()`);
  console.log('4 bars via sheet:', JSON.stringify(grown));
  sheet = await host.evaluate(sheetState('host-length-sheet'));
  if (sheet.growOff !== true) throw new Error('grow block should dim at 4 bars');
  // Escape closes; backdrop closes; Done closes.
  await host.keyboard.press('Escape');
  await pollExpr(host, `({ ok: document.getElementById('host-length-sheet').hidden })`);
  await clickSelector(host, '#btn-bars');
  await host.mouse.click(8, 8); // backdrop corner
  await pollExpr(host, `({ ok: document.getElementById('host-length-sheet').hidden })`);
  await clickSelector(host, '#btn-bars');
  await clickSelector(host, '#host-length-close');
  await pollExpr(host, `({ ok: document.getElementById('host-length-sheet').hidden })`);
  console.log('sheet close paths ok (Escape, backdrop, Done)');

  // 4. Stash flow — mark a cowbell at step 40 (bar 3), add a note past bar 2,
  //    shrink 4→2: the tail parks instead of vanishing. (Notes need a
  //    recorder: open the roll once and tap so the host loop exists.)
  await clickSelector(host, '#btn-notes');
  await pollExpr(host, `({ ok: !document.getElementById('host-notes-sheet').hidden })`);
  {
    const spot = await host.evaluate(`(() => {
      const roll = document.getElementById('host-note-tape');
      const rollRect = roll.getBoundingClientRect();
      const keys = [...roll.querySelectorAll('.roll__key:not(.is-blocked)')];
      for (const key of keys) {
        const r = key.getBoundingClientRect();
        if (r.top > rollRect.top + 60 && r.bottom < rollRect.bottom - 20) {
          return { x: rollRect.left + rollRect.width * 0.4, y: (r.top + r.bottom) / 2 };
        }
      }
      return null;
    })()`);
    if (spot) await host.mouse.click(spot.x, spot.y);
    await sleep(300);
  }
  await clickSelector(host, '#host-notes-close');
  await pollExpr(host, `({ ok: Boolean(globalThis.__jam.loopFor('host')) })`);
  await clickSelector(host, '#btn-drums');
  await pollExpr(host, `({ ok: !document.getElementById('host-drums-sheet').hidden })`);
  await clickSelector(host, '#sequencer .step[data-track="cowbell"][data-step="40"]');
  await sleep(250);
  if (!(await host.evaluate(`globalThis.__jam.audio.drums.grid.cowbell[40].on`))) {
    throw new Error('cowbell@40 did not write');
  }
  await host.evaluate(`globalThis.__jam.loopFor('host')?.addNote({ step: 48, duration: 4, x: 0.5, y: 0.5, instrument: 'pad', degree: 0 })`);
  await clickSelector(host, '#host-drums-close');
  await clickSelector(host, '#btn-bars');
  await clickSelector(host, '#host-length-sheet [data-length="32"]');
  const shrunk = await host.evaluate(`({
    cow: globalThis.__jam.audio.drums.grid.cowbell[40]?.on === true,
    stash: globalThis.__jam.lengthStash,
    steps: globalThis.__jam.drumSteps,
    notes: globalThis.__jam.loopFor('host').notes().map((n) => n.step).join(','),
  })`);
  console.log('shrunk 4→2:', JSON.stringify(shrunk));
  if (shrunk.steps !== 32) throw new Error(`drumSteps should be 32 (${shrunk.steps})`);
  if (shrunk.cow) throw new Error('cowbell@40 should be cut by the shrink');
  if (!shrunk.stash.drums) throw new Error('the shrink should park the tail in drumStash');
  if (!shrunk.stash.notes) throw new Error('the note past bar 2 should park in the recorder stash');
  sheet = await host.evaluate(sheetState('host-length-sheet'));
  if (sheet.grow.find((g) => g.mode === 'restore')?.hidden) throw new Error('Restore should show with a stash');
  if (!sheet.grow.find((g) => g.mode === 'restore')?.picked) throw new Error('Restore should auto-pick with a stash');
  if (sheet.hint !== 'Hidden bars saved — Restore brings them back') throw new Error(`bad restore hint "${sheet.hint}"`);
  await host.screenshot({ path: `${OUT}/length-sheet-restore.png` });

  // 5. Restore — tapping 4 bars brings the parked tail AND the note back.
  await clickSelector(host, '#host-length-sheet [data-length="64"]');
  const restored = await host.evaluate(`({
    cow: globalThis.__jam.audio.drums.grid.cowbell[40]?.on === true,
    stash: globalThis.__jam.lengthStash,
    notes: globalThis.__jam.loopFor('host').notes().map((n) => n.step).join(','),
  })`);
  console.log('restored 2→4:', JSON.stringify(restored));
  if (!restored.cow) throw new Error('Restore should bring back cowbell@40');
  if (restored.stash.drums !== 0) throw new Error('the drum stash should empty after Restore');
  if (!restored.notes.split(',').includes('48')) throw new Error('the parked note should be restored at 48');

  // 6. Empty — shrink again, pick Empty, grow: the tail stays blank and the
  //    stash is honestly dropped.
  await clickSelector(host, '#host-length-sheet [data-length="32"]');
  await clickSelector(host, '#host-length-sheet [data-grow="empty"]');
  sheet = await host.evaluate(sheetState('host-length-sheet'));
  if (!sheet.grow.find((g) => g.mode === 'empty')?.picked) throw new Error('Empty should be picked');
  if (sheet.hint !== 'Empty adds blank bars') throw new Error(`bad empty hint "${sheet.hint}"`);
  await clickSelector(host, '#host-length-sheet [data-length="64"]');
  const emptied = await host.evaluate(`({
    tail: Object.values(globalThis.__jam.audio.drums.grid).map((r) => r.slice(32).some((c) => c?.on)).join(','),
    stash: globalThis.__jam.lengthStash,
    notes: globalThis.__jam.loopFor('host').notes().map((n) => n.step).join(','),
  })`);
  console.log('empty grow:', JSON.stringify(emptied));
  if (emptied.tail.split(',').includes('true')) throw new Error('Empty should leave the added bars blank');
  if (emptied.stash.drums !== 0 || emptied.stash.notes !== 0) throw new Error('Empty should drop the whole stash');
  if (emptied.notes.split(',').includes('48')) throw new Error('the parked note should be dropped by Empty');

  // 7. Repeat — put a cowbell at step 0, shrink 4→2, pick Repeat, grow:
  //    bars 1–2 stamp into 3–4 and the stash stays cleared.
  await clickSelector(host, '#btn-drums');
  await clickSelector(host, '#sequencer .step[data-track="cowbell"][data-step="0"]');
  await sleep(200);
  await clickSelector(host, '#host-drums-close');
  await clickSelector(host, '#btn-bars');
  await clickSelector(host, '#host-length-sheet [data-length="32"]');
  await clickSelector(host, '#host-length-sheet [data-grow="repeat"]');
  sheet = await host.evaluate(sheetState('host-length-sheet'));
  if (!/Repeat copies/.test(sheet.hint)) throw new Error(`bad repeat hint "${sheet.hint}"`);
  await clickSelector(host, '#host-length-sheet [data-length="64"]');
  const stamped = await host.evaluate(`({
    head: globalThis.__jam.audio.drums.grid.cowbell.slice(0, 32).map((c) => (c?.on ? 1 : 0)).join(''),
    tail: globalThis.__jam.audio.drums.grid.cowbell.slice(32).map((c) => (c?.on ? 1 : 0)).join(''),
    stash: globalThis.__jam.lengthStash.drums,
  })`);
  console.log('repeat stamp:', JSON.stringify(stamped));
  if (stamped.head !== stamped.tail) throw new Error('Repeat should copy bars 1–2 into 3–4');
  if (stamped.stash !== 0) throw new Error('Repeat drops the stash');
  await clickSelector(host, '#host-length-close');

  // 8. Held #btn-bars still quick-grows with copies (the alt gesture).
  await clickSelector(host, '#btn-bars');
  await clickSelector(host, '#host-length-sheet [data-length="16"]');
  await clickSelector(host, '#host-length-close');
  {
    const box = await (await host.$('#btn-bars')).boundingBox();
    await host.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await host.mouse.down();
    await sleep(700);
    await host.mouse.up();
    await sleep(200);
  }
  const held = await host.evaluate(`({
    steps: globalThis.__jam.drumSteps,
    head: globalThis.__jam.audio.drums.grid.cowbell.slice(0, 16).map((c) => (c?.on ? 1 : 0)).join(''),
    tail: globalThis.__jam.audio.drums.grid.cowbell.slice(16).map((c) => (c?.on ? 1 : 0)).join(''),
  })`);
  console.log('held grow:', JSON.stringify(held));
  if (held.steps !== 32 || held.head !== held.tail) throw new Error('held bars should stamp the bar into the grown half');

  // 9. Play: the carrier animation runs and a bar compartment lights on
  //    bar boundaries (the old Bar X/Y readout's replacement).
  await pollExpr(host, `({ ok: !document.getElementById('btn-transport').disabled })`);
  await host.evaluate(`globalThis.__jam.audio.engine.startTransport()`);
  await pollExpr(host, `({ ok: Boolean(globalThis.__jam?.audio?.engine?.transportRunning) })`);
  const playing = await pollExpr(host, `(() => {
    const strip = document.querySelector('.rhythm-strip');
    const carrier = strip?.querySelector('.rhythm-strip__carrier');
    const cs = carrier ? getComputedStyle(carrier) : null;
    return {
      ok: Boolean(strip?.classList.contains('is-running') && cs?.animationName === 'strip-loop'),
      anim: cs?.animationName,
      barOn: Boolean(strip?.querySelector('.strip-bar.is-bar-on')),
    };
  })()`);
  console.log('playing strip:', JSON.stringify(playing));
  await host.screenshot({ path: `${OUT}/bars-host-pad.png` });

  // The transport actually advances — the drum step counter is the hard
  // signal; the carrier's CSS animation sweeps on the compositor.
  let lastStep = -1;
  let stepAdvanced = false;
  for (let i = 0; i < 60; i += 1) {
    const cur = await host.evaluate(`globalThis.__jam?.audio?.drums?.currentStep ?? -1`);
    if (cur >= 0 && lastStep >= 0 && cur !== lastStep) stepAdvanced = true;
    lastStep = cur;
    if (stepAdvanced) break;
    await sleep(100);
  }
  console.log('stepAdvanced:', stepAdvanced);
  if (!stepAdvanced) throw new Error('transport ticks but the drum step is frozen');

  // 10. Guest mirrors: its strip runs the same carrier from the pulse.
  const guestStrip = await pollExpr(guest, `(() => {
    const strip = document.querySelector('.rhythm-strip');
    const carrier = strip?.querySelector('.rhythm-strip__carrier');
    const cs = carrier ? getComputedStyle(carrier) : null;
    return {
      ok: Boolean(strip?.classList.contains('is-running') && cs?.animationName === 'strip-loop'),
      anim: cs?.animationName,
      bars: strip?.querySelectorAll('.strip-bar').length,
    };
  })()`);
  console.log('guest strip:', JSON.stringify(guestStrip));

  // 11. Drum ruler: 2 bars with repeat 1 → marks "1" and "2 ← 1".
  await clickSelector(host, '#btn-bars');
  await clickSelector(host, '#host-length-sheet [data-length="32"]');
  await clickSelector(host, '#host-length-close');
  await clickSelector(host, '#btn-drums');
  await pollExpr(host, `({ ok: !document.getElementById('host-drums-sheet').hidden })`);
  const ruler2 = await pollExpr(host, `(() => {
    const marks = [...document.querySelectorAll('#sequencer .seq-ruler__bar')].map((m) => m.textContent.trim());
    const barlines = document.querySelectorAll('#sequencer .seq-barline').length;
    return { ok: marks.length === 2 && barlines === 3, marks, barlines };
  })()`);
  console.log('drum ruler @2bars:', JSON.stringify(ruler2));
  if (ruler2.marks[1] !== '2 ← 1') throw new Error(`mirror mark should read "2 ← 1", got "${ruler2.marks[1]}"`);
  await clickSelector(host, '#host-drums-close');

  // 12. Guest sheet: #controller-bars opens it; a size tap reaches the host.
  await clickSelector(guest, '#controller-bars');
  let gsheet = await pollExpr(guest, sheetState('controller-length-sheet'));
  console.log('guest sheet:', JSON.stringify(gsheet));
  if (!gsheet.open) throw new Error('guest length sheet should open');
  if (!gsheet.sizes.find((s) => s.len === '32')?.picked) throw new Error('guest should mirror the host length');
  await host.evaluate(() => { window.__wire.control.length = 0; });
  await clickSelector(guest, '#controller-length-sheet [data-length="16"]');
  await sleep(350);
  const wire = await host.evaluate(`window.__wire.control.map((m) => JSON.stringify(m)).join('|')`);
  if (!/drumLength.:16/.test(wire)) throw new Error(`guest size tap should send drumLength:16 (${wire})`);
  await pollExpr(host, `({ ok: globalThis.__jam.drumSteps === 16 })`);
  gsheet = await guest.evaluate(sheetState('controller-length-sheet'));
  if (!gsheet.sizes.find((s) => s.len === '16')?.picked) throw new Error('guest sheet should follow the new length');
  await guest.screenshot({ path: `${OUT}/length-sheet-guest.png` });
  await clickSelector(guest, '#controller-length-sheet [data-length="32"]');
  await sleep(300);
  await clickSelector(guest, '#controller-length-close');

  // 13. Cue blocks every length path with 'Loop length stays in Live'.
  await clickSelector(guest, '#cue-segment [data-cue="cue"]');
  const confirmUp = await guest.evaluate(`!document.getElementById('controller-cue-confirm').hidden`);
  if (confirmUp) await clickSelector(guest, '#controller-cue-start');
  await pollExpr(guest, `({ ok: globalThis.__jam.cue.on === true })`, { timeout: 8000 });
  await host.evaluate(() => { window.__wire.control.length = 0; });
  await clickSelector(guest, '#controller-bars');
  await sleep(250);
  const cueBlock = await guest.evaluate(`({
    toast: document.getElementById('controller-cue-toast').textContent,
    toastUp: !document.getElementById('controller-cue-toast').hidden,
    sheetUp: !document.getElementById('controller-length-sheet').hidden,
  })`);
  if (!cueBlock.toastUp || cueBlock.toast !== 'Loop length stays in Live' || cueBlock.sheetUp) {
    throw new Error(`Cue bars tap should toast and stay closed: ${JSON.stringify(cueBlock)}`);
  }
  await clickSelector(guest, '#controller-drums');
  await clickSelector(guest, '#controller-drum-adv-check');
  await clickSelector(guest, '#controller-drum-length [data-steps="16"]');
  await sleep(250);
  const cueChip = await guest.evaluate(`({
    toast: document.getElementById('controller-cue-toast').textContent,
    toastUp: !document.getElementById('controller-cue-toast').hidden,
  })`);
  if (!cueChip.toastUp || cueChip.toast !== 'Loop length stays in Live') {
    throw new Error(`Cue length chip should toast: ${JSON.stringify(cueChip)}`);
  }
  const wireCue = await host.evaluate(`window.__wire.control.map((m) => JSON.stringify(m)).join('|')`);
  if (/drumLength/.test(wireCue)) throw new Error(`Cue must not send drumLength (${wireCue})`);
  await clickSelector(guest, '#controller-drums-close');
  await guest.evaluate(`document.getElementById('controller-cue-exit')?.click()`);
  await pollExpr(guest, `({ ok: globalThis.__jam.cue.on === false })`, { timeout: 8000 });
  console.log('Cue blocks ok');

  // 14. Note-roll ruler: bar numbers 1,2 and a heavy line every 16 steps.
  await clickSelector(host, '#btn-notes');
  await pollExpr(host, `({ ok: !document.getElementById('host-notes-sheet').hidden })`);
  const roll = await pollExpr(host, `(() => {
    const tape = document.getElementById('host-note-tape');
    const bars = [...tape.querySelectorAll('.roll__bar')].map((b) => b.textContent);
    const lines = [...tape.querySelectorAll('.roll__beat--bar')].map((l) => Number(l.dataset.step));
    return { ok: bars.join(',') === '1,2' && lines.join(',') === '0,16,32', bars, lines };
  })()`);
  console.log('roll ruler:', JSON.stringify(roll));
  await host.screenshot({ path: `${OUT}/bars-roll.png` });
  await clickSelector(host, '#host-notes-close');

  // 15. Layouts — the length sheet stays usable at every breakpoint.
  for (const [w, h] of [[320, 568], [390, 844], [844, 390], [1366, 800]]) {
    await host.setViewport({ width: w, height: h });
    await sleep(350);
    await clickSelector(host, '#btn-bars');
    const box = await host.evaluate(`(() => {
      const sheet = document.getElementById('host-length-sheet');
      const card = sheet.querySelector('.fx-sheet__card').getBoundingClientRect();
      const sizes = [...sheet.querySelectorAll('[data-length]')].map((c) => {
        const r = c.getBoundingClientRect();
        return { top: Math.round(r.top), h: Math.round(r.height) };
      });
      const grow = sheet.querySelector('.length-sheet__grow').getBoundingClientRect();
      return { cardW: Math.round(card.width), cardH: Math.round(card.height), sizes, growTop: Math.round(grow.top), overflow: sheet.querySelector('.fx-sheet__card').scrollWidth - sheet.querySelector('.fx-sheet__card').clientWidth };
    })()`);
    const oneRow = box.sizes.length === 3 && box.sizes.every((s) => s.top === box.sizes[0].top);
    console.log(`layout ${w}x${h}:`, JSON.stringify(box));
    if (!oneRow) throw new Error(`size chips wrap at ${w}x${h}: ${JSON.stringify(box.sizes)}`);
    if (box.overflow > 1) throw new Error(`length card overflows horizontally at ${w}x${h}`);
    if (box.sizes[0].h < 44) throw new Error(`size chip too small at ${w}x${h}`);
    await clickSelector(host, '#host-length-close');
  }
  await host.setViewport({ width: 1360, height: 900 });
  await sleep(250);
  await clickSelector(guest, '#controller-bars');
  const gbox = await guest.evaluate(`(() => {
    const sheet = document.getElementById('controller-length-sheet');
    const card = sheet.querySelector('.fx-sheet__card').getBoundingClientRect();
    const sizes = [...sheet.querySelectorAll('[data-length]')].map((c) => {
      const r = c.getBoundingClientRect();
      return { top: Math.round(r.top), h: Math.round(r.height) };
    });
    return { cardW: Math.round(card.width), sizes };
  })()`);
  if (!gbox.sizes.every((s) => s.top === gbox.sizes[0].top)) throw new Error('guest size chips wrap at 390');
  await clickSelector(guest, '#controller-length-close');
  console.log('guest sheet layout ok at 390');

  // 16. Stop: the carrier parks with a static transform at the start step.
  await clickSelector(host, '#btn-transport');
  await sleep(400);
  const stopped = await host.evaluate(`(() => {
    const strip = document.querySelector('.rhythm-strip');
    return { running: strip.classList.contains('is-running'), transform: strip.querySelector('.rhythm-strip__carrier').style.transform };
  })()`);
  console.log('stopped:', JSON.stringify(stopped));
  if (stopped.running) throw new Error('stopped strip should not keep running');

  if (errors.length) throw new Error(errors.join('\n'));
  console.log('BARS OK');
} finally {
  await browser.close();
}
