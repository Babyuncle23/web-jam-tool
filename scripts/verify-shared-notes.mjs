/**
 * Shared-notes check: a note a guest places in its roll must render in the
 * host's roll and in another guest's roll, be editable from anywhere, and
 * clr all must wipe every player's loop (drums aside) with an undo path.
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const errors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function watch(page, name) {
  page.on('pageerror', (error) => errors.push(`${name} pageerror: ${error.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`${name} console: ${msg.text()}`);
  });
}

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

/** Tap an empty in-scale cell of an open roll to place a note. */
async function placeNote(page, tapeSelector, step = 4) {
  const tap = await page.evaluate(`(() => {
    const tape = document.querySelector(${JSON.stringify(tapeSelector)});
    const grid = tape.querySelector('.roll__grid');
    const midis = tape.__midis;
    const row = midis.findIndex((m) => m % 12 === 0);
    tape.scrollTop = 26 + row * 28 - tape.clientHeight / 2;
    tape.scrollLeft = 0;
    const rect = grid.getBoundingClientRect();
    return { x: rect.left + ${step} * tape.__stepPx + tape.__stepPx / 2, y: rect.top + row * 28 + 14, midi: midis[row] };
  })()`);
  await page.mouse.click(tap.x, tap.y);
  return tap.midi;
}

/** Tap the first note strip of an open roll (deletes it). Narrow strips paint
   ~8px wide now, and a sheet repaint can move one between the rect read and
   the click — retry a few times with a fresh rect, aiming left of the grip,
   until the tapped strip's voiceId is really gone. */
async function tapFirstStrip(page, tapeSelector) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const point = await page.evaluate(`(() => {
      const strip = document.querySelector(${JSON.stringify(tapeSelector)} + ' .roll__note');
      if (!strip) return null;
      strip.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = strip.getBoundingClientRect();
      return { x: rect.x + Math.min(4, rect.width / 2), y: rect.y + rect.height / 2, voice: strip.dataset.voice };
    })()`);
    if (!point) return false;
    await page.mouse.click(point.x, point.y);
    await new Promise((r) => setTimeout(r, 350));
    const gone = await page.evaluate(
      `(() => ![...document.querySelectorAll(${JSON.stringify(tapeSelector)} + ' .roll__note')].some((s) => s.dataset.voice === ${JSON.stringify(point.voice)}))()`,
    );
    if (gone) return true;
  }
  return true;
}

const loopTotal = `(() => {
  const loops = window.__jam.audio?.loops;
  if (!loops) return 0;
  let total = 0;
  for (const recorder of loops.values()) total += recorder.notes().length;
  return total;
})()`;

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 30000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
});

try {
  const host = await browser.newPage();
  watch(host, 'host');
  await host.setViewport({ width: 1360, height: 860 });
  await host.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  // Wait for the host view to finish entering — resetScreen swaps the splash node during entry.
  await pollExpr(host, '({ ok: document.body.dataset.view === "host" && Boolean(globalThis.__jam) })');
  await host.click('#splash-start');
  const boot = await pollExpr(host, `(() => {
    const splash = document.getElementById('audio-splash');
    const phase = splash ? splash.dataset.phase : '';
    return { ok: (splash && splash.hidden) || phase === 'error' || phase === 'warn', phase };
  })()`, { timeout: 25000 });
  if (boot.phase === 'error') throw new Error('host audio failed');
  if (boot.phase === 'warn') await clickSelector(host, '#splash-continue');

  const code = await host.evaluate('window.__jam.code');

  const guestA = await browser.newPage();
  watch(guestA, 'guestA');
  await guestA.setViewport({ width: 390, height: 844 });
  await guestA.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
  await pollExpr(guestA, '({ ok: document.getElementById("controller-splash").hidden })');

  const guestB = await browser.newPage();
  watch(guestB, 'guestB');
  await guestB.setViewport({ width: 390, height: 844 });
  await guestB.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
  await pollExpr(guestB, '({ ok: document.getElementById("controller-splash").hidden })');

  // Guest A places a note; host and guest B must see it.
  await clickSelector(guestA, '#controller-notes');
  await pollExpr(guestA, '({ ok: Boolean(document.getElementById("controller-note-tape")?.__midis?.length) })');
  const midi = await placeNote(guestA, '#controller-note-tape');
  await pollExpr(host, `(() => ({ ok: ${loopTotal} >= 1, total: ${loopTotal} }))()`);

  await clickSelector(host, '#btn-notes');
  const hostSees = await pollExpr(host, `(() => ({
    ok: document.querySelectorAll('#host-note-tape .roll__note').length >= 1,
    all: document.querySelectorAll('#host-note-tape .roll__note').length,
  }))()`);

  await clickSelector(guestB, '#controller-notes');
  const guestBSees = await pollExpr(guestB, `(() => ({
    ok: document.querySelectorAll('#controller-note-tape .roll__note').length >= 1,
    all: document.querySelectorAll('#controller-note-tape .roll__note').length,
  }))()`);

  // The carousel switches what guest B edits: pad → bass, roll follows, back to pad.
  await clickSelector(guestB, '#controller-inst-next');
  await pollExpr(guestB, `(() => ({
    ok: document.querySelector('#controller-inst-name .chip-label')?.textContent.trim() === 'Bass'
      && document.getElementById('controller-note-tape').__instrument === 'bass'
      && document.querySelector('#controller-instruments [data-instrument="bass"]')?.classList.contains('is-on'),
  }))()`);
  await clickSelector(guestB, '#controller-inst-prev');
  await pollExpr(guestB, `(() => ({
    ok: document.querySelector('#controller-inst-name .chip-label')?.textContent.trim() === 'Pad'
      && document.getElementById('controller-note-tape').__instrument === 'pad',
  }))()`);

  // Guest B edits guest A's note: a tap deletes it.
  if (!(await tapFirstStrip(guestB, '#controller-note-tape'))) throw new Error('guest B found no strip to tap');
  await pollExpr(host, `(() => ({ ok: ${loopTotal} === 0, total: ${loopTotal} }))()`);

  // The host's Undo all brings it back on every screen.
  await clickSelector(host, '#host-undo-all');
  await pollExpr(host, `(() => ({ ok: ${loopTotal} >= 1, total: ${loopTotal} }))()`);
  await pollExpr(guestA, `(() => ({
    ok: document.querySelectorAll('#controller-note-tape .roll__note').length >= 1,
  }))()`);

  // Host also places a note. A tap on guest B's clr opens the scoped-clear
  // popover: with B's loop empty the instrument row is disabled and no loop
  // row shows — only the held clear-all row can wipe every loop.
  await placeNote(host, '#host-note-tape', 8);
  await pollExpr(host, `(() => ({ ok: ${loopTotal} >= 2, total: ${loopTotal} }))()`);
  await clickSelector(guestB, '#controller-notes-close');
  await clickSelector(guestB, '#controller-loop-clear');
  await pollExpr(guestB, '({ ok: Boolean(document.querySelector(".clear-pop")) })');
  const guestBRows = await guestB.evaluate(`(() => [...document.querySelectorAll('.clear-pop__row')]
    .map((row) => ({ id: row.dataset.row, disabled: row.getAttribute('aria-disabled') === 'true' })))()`);
  const rowsSig = guestBRows.map((row) => `${row.id}${row.disabled ? ':off' : ''}`).join(',');
  if (rowsSig !== 'inst:off,all') throw new Error(`unexpected guest popover rows: ${rowsSig}`);

  // A short tap on the hold row only disarms — the menu stays open and no
  // loop on the host moves.
  await clickSelector(guestB, '.clear-pop__row[data-row="all"]');
  await sleep(200);
  await pollExpr(guestB, '({ ok: Boolean(document.querySelector(".clear-pop")) })');
  await pollExpr(host, `(() => ({ ok: ${loopTotal} >= 2, total: ${loopTotal} }))()`);

  const holdRow = await guestB.evaluate(`(() => {
    const rect = document.querySelector('.clear-pop__row[data-row="all"]').getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await guestB.mouse.move(holdRow.x, holdRow.y);
  await guestB.mouse.down();
  await sleep(700);
  await guestB.mouse.up();
  await pollExpr(host, `(() => ({ ok: ${loopTotal} === 0, total: ${loopTotal} }))()`);
  await pollExpr(guestA, `(() => ({
    ok: document.querySelectorAll('#controller-note-tape .roll__note').length === 0,
  }))()`);

  // The held clear-all lands in the shared history: the guest's own undo
  // arrow restores it.
  await clickSelector(guestB, '#controller-loop-undo');
  await pollExpr(host, `(() => ({ ok: ${loopTotal} >= 2, total: ${loopTotal} }))()`);

  // A note crossing the loop seam renders as head+tail strips sharing one
  // voiceId — both visible halves delete together.
  const wrapVoice = await host.evaluate(() => {
    const instrument = document.getElementById('host-note-tape').__instrument || 'pad';
    globalThis.__jam.loopFor('host').addNote({ step: 30, duration: 4, x: 0.5, y: 0.5, instrument, degree: 0 });
    // addNote bypasses the view's dirty marking — re-run the sheet's paint
    // path so the tape picks the new note up.
    document.getElementById('btn-notes').click();
    return globalThis.__jam.loopFor('host').notes().find((n) => n.step === 30)?.voiceId ?? null;
  });
  const halves = await pollExpr(host, `(() => {
    const strips = [...document.querySelectorAll('#host-note-tape .roll__note')]
      .filter((s) => s.dataset.voice === ${JSON.stringify(wrapVoice)});
    const parts = strips.map((s) => s.dataset.part).sort().join(',');
    return { ok: strips.length === 2 && parts === 'head,tail', parts, count: strips.length };
  })()`);
  if (!halves.ok) throw new Error('wrapped-note split regression');

  // Both halves carry the resize grip now — dragging the HEAD half's grip
  // right grows the same note past the seam (duration 4 → 6, tail stretches).
  const dragged = await host.evaluate((voice) => {
    const roll = document.getElementById('host-note-tape');
    roll.scrollLeft = roll.scrollWidth;
    const head = [...roll.querySelectorAll('.roll__note')]
      .find((s) => s.dataset.voice === voice && s.dataset.part === 'head');
    const grip = head?.querySelector('.roll__resize');
    if (!grip) return { grip: false };
    const rect = grip.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const dx = 2 * roll.__stepPx;
    grip.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 9, button: 0, clientX: x, clientY: y, bubbles: true }));
    window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 9, button: 0, clientX: x + dx, clientY: y, bubbles: true }));
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 9, button: 0, clientX: x + dx, clientY: y, bubbles: true }));
    return { grip: true, dx, stepPx: roll.__stepPx };
  }, wrapVoice);
  if (!dragged.grip) throw new Error('wrapped head has no resize grip');
  const grown = await pollExpr(host, `(() => {
    const note = globalThis.__jam.loopFor('host').notes().find((n) => n.voiceId === ${JSON.stringify(wrapVoice)});
    const dur = note ? (note.endStep ?? note.step + (note.duration ?? 1)) - note.step : -1;
    const norm = dur <= 0 ? dur + 32 : dur;
    const strips = [...document.querySelectorAll('#host-note-tape .roll__note')]
      .filter((s) => s.dataset.voice === ${JSON.stringify(wrapVoice)});
    return { ok: norm === 6 && strips.length === 2, dur: norm, count: strips.length };
  })()`);
  console.log('  wrapped note halves:', halves.parts, '| head-grip resize → duration', grown.dur);
  if (!grown.ok) throw new Error(`head-grip resize failed: ${JSON.stringify({ ...dragged, ...grown })}`);

  // Tap the tail half — the whole wrapped note (both strips) is removed.
  await host.evaluate((voice) => {
    const roll = document.getElementById('host-note-tape');
    const tail = [...roll.querySelectorAll('.roll__note')]
      .find((s) => s.dataset.voice === voice && s.dataset.part === 'tail');
    tail.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 7, button: 0, clientX: 20, clientY: 20, bubbles: true }));
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7, button: 0, clientX: 20, clientY: 20, bubbles: true }));
  }, wrapVoice);
  const wrapGone = await pollExpr(host, `(() => ({
    ok: [...document.querySelectorAll('#host-note-tape .roll__note')]
      .filter((s) => s.dataset.voice === ${JSON.stringify(wrapVoice)}).length === 0,
  }))()`);
  console.log('  wrapped note halves:', halves.parts, '| tail tap removes both:', wrapGone.ok);
  if (!halves.ok || !wrapGone.ok) throw new Error('wrapped-note split regression');

  // ---- Foreign-instrument strips are inert context ----
  // A note of another instrument paints dimmed + pointer-events:none so taps,
  // drags and resize grips fall through to the grid — while same-instrument
  // strips (own or remote) keep editing normally.
  const foreignSetup = await host.evaluate(() => {
    const tape = document.getElementById('host-note-tape');
    const instrument = tape.__instrument || 'pad';
    // An in-scale row guaranteed by degree:0 (the root) — the strip must be
    // hittable, so pick a step that no strip already occupies.
    const occupied = new Set([...tape.querySelectorAll('.roll__note')].map((s) => Number(s.dataset.step)));
    let step = 12;
    while (occupied.has(step) && step < 30) step += 2;
    const voiceId = globalThis.__jam
      .loopFor('host')
      .addNote({ step, duration: 2, x: 0.5, y: 0.55, instrument: 'bass', degree: 0 });
    document.getElementById('btn-notes').click(); // re-paint path
    return { voiceId, step, instrument };
  });
  await sleep(300);
  const foreignMeta = await host.evaluate(({ voiceId }) => {
    const strip = [...document.querySelectorAll('#host-note-tape .roll__note')].find((s) => s.dataset.voice === voiceId);
    if (!strip) return { found: false };
    const cs = getComputedStyle(strip);
    return {
      found: true,
      foreign: strip.classList.contains('is-foreign'),
      pe: cs.pointerEvents,
      opacity: Number(cs.opacity),
      z: cs.zIndex,
    };
  }, foreignSetup);
  if (!foreignMeta.found) throw new Error('foreign bass strip did not render');
  if (!(foreignMeta.foreign && foreignMeta.pe === 'none' && foreignMeta.opacity < 0.8))
    throw new Error(`foreign strip must be is-foreign + pointer-events:none + dimmed: ${JSON.stringify(foreignMeta)}`);

  // Own-instrument strips (incl. a remote player's) must NOT be foreign.
  const ownMeta = await host.evaluate((instrument) => {
    const own = [...document.querySelectorAll('#host-note-tape .roll__note')].find((s) => s.dataset.instrument === instrument);
    if (!own) return { found: false };
    return {
      found: true,
      foreign: own.classList.contains('is-foreign'),
      remote: own.classList.contains('is-remote'),
      pe: getComputedStyle(own).pointerEvents,
    };
  }, foreignSetup.instrument);
  if (!ownMeta.found || ownMeta.foreign || ownMeta.pe !== 'auto')
    throw new Error(`own-instrument strip wrongly inert: ${JSON.stringify(ownMeta)}`);

  // A real tap on the foreign strip passes through to the grid: it places a
  // note of the VIEWED instrument in that cell and deletes nothing.
  const beforeTap = await host.evaluate(({ voiceId }) => {
    const notes = globalThis.__jam.loopFor('host').notes();
    const strip = [...document.querySelectorAll('#host-note-tape .roll__note')].find((s) => s.dataset.voice === voiceId);
    strip.scrollIntoView({ block: 'center', inline: 'center' });
    const r = strip.getBoundingClientRect();
    return {
      total: notes.length,
      bass: notes.find((n) => n.voiceId === voiceId),
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
    };
  }, foreignSetup);
  await host.mouse.click(beforeTap.x, beforeTap.y);
  const afterTap = await pollExpr(host, `(() => {
    const notes = globalThis.__jam.loopFor('host').notes();
    const bassAlive = notes.some((n) => n.voiceId === ${JSON.stringify(foreignSetup.voiceId)});
    const placed = notes.filter((n) => n.instrument === ${JSON.stringify(foreignSetup.instrument)} && n.voiceId !== ${JSON.stringify(foreignSetup.voiceId)});
    return { ok: bassAlive && placed.length >= 1 && notes.length === ${beforeTap.total} + 1, bassAlive, total: notes.length, placed: placed.map((n) => n.step) };
  })()`);
  console.log('  tap on foreign strip places own note:', JSON.stringify(afterTap.placed));

  // Foreign strips render no grip at all now — an inert handle on somebody
  // else's layer was a visual lie. If one ever comes back, its synthetic
  // drag must still be inert (CSS pointer-events:none + JS guard).
  const foreignGrip = await host.evaluate(({ voiceId }) => {
    const strip = [...document.querySelectorAll('#host-note-tape .roll__note')].find((s) => s.dataset.voice === voiceId);
    const grip = strip?.querySelector('.roll__resize');
    if (!grip) return { grip: false };
    const before = Number(strip.dataset.duration);
    const r = grip.getBoundingClientRect();
    grip.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 21, button: 0, clientX: r.left + 4, clientY: r.top + 4, bubbles: true }));
    window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 21, button: 0, clientX: r.left + 4 + 120, clientY: r.top + 4, bubbles: true }));
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 21, button: 0, clientX: r.left + 4 + 120, clientY: r.top + 4, bubbles: true }));
    return { grip: true, before, after: Number(strip.dataset.duration) };
  }, foreignSetup);
  if (foreignGrip.grip && foreignGrip.before !== foreignGrip.after)
    throw new Error(`foreign grip resized its note: ${JSON.stringify(foreignGrip)}`);

  // Switching the viewed instrument flips is-foreign immediately: the bass
  // strip becomes editable (tap deletes it) and pad strips turn inert.
  await host.evaluate(() => {
    for (let i = 0; i < 8; i += 1) {
      if (document.getElementById('host-note-tape').__instrument === 'bass') return;
      document.getElementById('host-inst-next')?.click();
    }
  });
  const flipped = await pollExpr(host, `(() => {
    const tape = document.getElementById('host-note-tape');
    const bass = [...tape.querySelectorAll('.roll__note')].find((s) => s.dataset.voice === ${JSON.stringify(foreignSetup.voiceId)});
    const pad = [...tape.querySelectorAll('.roll__note')].find((s) => s.dataset.instrument === ${JSON.stringify(foreignSetup.instrument)});
    return {
      ok: tape.__instrument === 'bass' && bass && !bass.classList.contains('is-foreign') && pad && pad.classList.contains('is-foreign'),
      inst: tape.__instrument,
      bassForeign: bass?.classList.contains('is-foreign'),
      padForeign: pad?.classList.contains('is-foreign'),
    };
  })()`);
  console.log('  instrument switch flipped is-foreign:', JSON.stringify(flipped));

  // Now editable: a tap on the bass strip deletes it.
  await host.evaluate(({ voiceId }) => {
    const strip = [...document.querySelectorAll('#host-note-tape .roll__note')].find((s) => s.dataset.voice === voiceId);
    strip.scrollIntoView({ block: 'center', inline: 'center' });
    const r = strip.getBoundingClientRect();
    strip.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 22, button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true }));
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 22, button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true }));
  }, foreignSetup);
  const bassGone = await pollExpr(host, `(() => ({
    ok: !globalThis.__jam.loopFor('host').notes().some((n) => n.voiceId === ${JSON.stringify(foreignSetup.voiceId)}),
  }))()`);
  console.log('  foreign→own strip editable after switch:', bassGone.ok);

  // Back to the original view so later suites see the expected instrument.
  await host.evaluate((instrument) => {
    for (let i = 0; i < 8; i += 1) {
      if (document.getElementById('host-note-tape').__instrument === instrument) return;
      document.getElementById('host-inst-next')?.click();
    }
  }, foreignSetup.instrument);
  await sleep(250);

  const serious = errors.filter((line) => /pageerror|TypeError|ReferenceError|is not a function/i.test(line));
  if (serious.length) throw new Error(serious.join('\n'));

  console.log(JSON.stringify({ ok: true, code, midi, hostSees, guestBSees, errors }, null, 2));
} finally {
  await browser.close();
}
