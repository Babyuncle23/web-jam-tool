/**
 * Drum history + DRUMS-section layout test: host + one guest.
 * - Single chronological stack: global ↶ hits whichever kind is newest.
 * - Local drum ↶/↷ splice the newest drums-kind entry, never note entries.
 * - Kind-scoped futures: a notes edit keeps a pending drum redo alive.
 * - Kit stays out of history; Clear is one undoable entry.
 * - Guest drum-undo/redo ride the shared stack via control messages.
 * - The section rows carry no ↶/↷ — undo/redo live on the sheet stage only.
 * - Layout: one-line action row + 3×3 preset grid at 320/390/844/1366.
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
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

const gridJson = `JSON.stringify(Object.fromEntries(Object.entries(globalThis.__jam.audio.drums.grid).map(([t, row]) => [t, row.slice(0, 32).map((c) => c && c.on ? 1 : 0)])))`;
const histJson = `(() => { const h = globalThis.__jam.history; return { own: h.own, global: h.global, future: h.future }; })()`;
const enabled = (id) => `document.getElementById('${id}') && !document.getElementById('${id}').disabled`;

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

  const guest = await browser.newPage();
  guest.on('pageerror', (e) => errors.push(`guest pageerror: ${e.message}`));
  await guest.setViewport({ width: 390, height: 844 });
  await guest.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
  await pollExpr(guest, '({ ok: document.getElementById("controller-splash").hidden })');

  // S1 — host writes a drum cell → local drum ↶ restores it; the guest's
  //      note entry written after it is untouched by the splice.
  await clickSelector(host, '#btn-drums');
  await pollExpr(host, `({ ok: !document.getElementById('host-drums-sheet').hidden })`);
  await pollExpr(host, `({ ok: document.querySelectorAll('#sequencer .step').length > 0 })`);

  const hist0 = await host.evaluate(histJson);
  // break has no cowbell — tap one on (single entry, tap gesture).
  await clickSelector(host, '#sequencer .step[data-track="cowbell"][data-step="0"]');
  await sleep(250);
  const cowOn = await host.evaluate(`globalThis.__jam.audio.drums.grid.cowbell[0].on`);
  if (!cowOn) throw new Error('drum tap did not write');
  const hist1 = await host.evaluate(histJson);
  if (hist1.global !== hist0.global + 1) throw new Error(`drum write should push 1 entry (${hist0.global}→${hist1.global})`);
  console.log('S1 drum write pushed:', JSON.stringify(hist1));

  // Guest writes a note → a notes entry lands on top of the drums entry.
  await guest.evaluate(`globalThis.__jam.socket.sendControl({ addNote: { step: 4, x: 0.25, y: 0.55, instrument: 'pad' } })`);
  await sleep(400);
  const hist2 = await host.evaluate(histJson);
  if (hist2.global !== hist1.global + 1) throw new Error('guest addNote should push 1 entry');
  console.log('S1 guest note pushed:', JSON.stringify(hist2));

  // Local drum ↶ splices the newest drums entry — the note stays.
  await clickSelector(host, '#host-drum-sheet-undo');
  await sleep(250);
  const s1 = await host.evaluate(`({
    cow: globalThis.__jam.audio.drums.grid.cowbell[0].on,
    hist: ${histJson},
    guestNotes: [...globalThis.__jam.audio.loops.values()].map((l) => l.exportEvents()?.length ?? 0),
  })`);
  if (s1.cow !== false) throw new Error('drum undo should restore cowbell[0]');
  if (s1.hist.global !== hist1.global) throw new Error(`splice left global at ${s1.hist.global}, expected ${hist1.global}`);
  if (!s1.guestNotes.some((n) => n > 0)) throw new Error('guest note should survive the drum splice');
  console.log('S1 splice ok:', JSON.stringify(s1.hist), 'guest notes:', JSON.stringify(s1.guestNotes));

  // ↷ re-applies the same drums entry.
  await clickSelector(host, '#host-drum-sheet-redo');
  await sleep(250);
  if (!(await host.evaluate(`globalThis.__jam.audio.drums.grid.cowbell[0].on`))) {
    throw new Error('drum redo did not re-apply');
  }
  console.log('S1 redo ok');

  // S2 — chronological ↶ (top bar) now undoes the DRUMS entry (it's on top).
  //      The sheet overlays the topbar — DOM click respects `disabled`.
  await host.evaluate(`document.getElementById('btn-loop-undo').click()`);
  await sleep(250);
  const s2 = await host.evaluate(`({ cow: globalThis.__jam.audio.drums.grid.cowbell[0].on, hist: ${histJson} })`);
  if (s2.cow !== false) throw new Error('global undo should have hit the drums entry first');
  console.log('S2 global undo hit drums:', JSON.stringify(s2.hist));

  // Next chronological ↶ undoes the guest's note.
  const loopsBefore = await host.evaluate(`[...globalThis.__jam.audio.loops.values()].map((l) => l.exportEvents()?.length ?? 0)`);
  await host.evaluate(`document.getElementById('btn-loop-undo').click()`);
  await sleep(250);
  const loopsAfter = await host.evaluate(`[...globalThis.__jam.audio.loops.values()].map((l) => l.exportEvents()?.length ?? 0)`);
  if (JSON.stringify(loopsBefore) === JSON.stringify(loopsAfter)) throw new Error('second global undo did not touch the note entry');
  console.log('S2 note undone:', JSON.stringify(loopsBefore), '→', JSON.stringify(loopsAfter));

  // S3 — kind-scoped future clearing: notes edit must NOT kill a pending
  //      drum redo. Undo the note-redo state first: two futures exist now
  //      (drums + notes). A drum write clears only drum futures.
  const fut0 = await host.evaluate(`(${enabled('host-drum-sheet-undo')}),(${enabled('host-drum-sheet-redo')}),(${enabled('btn-loop-redo')})`);
  console.log('S3 buttons before:', JSON.stringify(fut0));
  // Write a drum cell — drums futures die, the notes future survives.
  await clickSelector(host, '#sequencer .step[data-track="cowbell"][data-step="1"]');
  await sleep(250);
  const drumRedoDead = await host.evaluate(`(${enabled('host-drum-sheet-redo')})`);
  const noteRedoAlive = await host.evaluate(`(${enabled('btn-loop-redo')})`);
  if (drumRedoDead) throw new Error('a new drums edit should clear drums redos');
  if (!noteRedoAlive) throw new Error('a drums edit must not clear notes redos');
  console.log('S3 kind-scoped clearing ok (drum redo dead, note redo alive)');

  // The surviving future is the guest note's — chronological ↷ replays it.
  await host.evaluate(`document.getElementById('btn-loop-redo').click()`);
  await sleep(250);
  const loopsRedo = await host.evaluate(`[...globalThis.__jam.audio.loops.values()].map((l) => l.exportEvents()?.length ?? 0)`);
  if (!loopsRedo.some((n) => n > 0)) throw new Error('chronological redo should have replayed the note entry');
  console.log('S3 chronological redo ok');

  // S4 — kit + preset exclusions: kit switch is not a history entry; preset
  //      pick is; undo restores preset + grid but leaves the kit alone.
  await clickSelector(host, '#host-drum-kit [data-kit="kit2"]');
  await sleep(400);
  const hist3 = await host.evaluate(histJson);
  await clickSelector(host, '#drum-presets .chip[data-preset="house"]');
  await sleep(250);
  const hist4 = await host.evaluate(histJson);
  if (hist4.global !== hist3.global + 1) throw new Error('preset pick should push exactly 1 entry');
  const picked = await host.evaluate(`document.querySelector('#drum-presets .chip.is-picked')?.dataset.preset`);
  if (picked !== 'house') throw new Error(`house chip not picked: ${picked}`);
  await clickSelector(host, '#host-drum-sheet-undo');
  await sleep(250);
  const s4 = await host.evaluate(`({
    kit: [...document.querySelectorAll('#host-drum-kit [data-kit]')].find((c) => c.classList.contains('is-picked'))?.dataset.kit,
    preset: document.querySelector('#drum-presets .chip.is-picked')?.dataset.preset,
    value: document.getElementById('sec-drums-value')?.textContent,
    cow1: globalThis.__jam.audio.drums.grid.cowbell[1].on,
  })`);
  if (s4.kit !== 'kit2') throw new Error(`undo must not touch the kit (got ${s4.kit})`);
  if (s4.preset === 'house') throw new Error('undo should restore the pre-preset state');
  if (s4.cow1 !== true) throw new Error('undo should restore the pre-preset grid');
  console.log('S4 exclusions ok:', JSON.stringify(s4));

  // S5 — Clear is one entry; undo restores the whole grid.
  await clickSelector(host, '#host-drum-sheet-clear');
  await sleep(250);
  const cleared = await host.evaluate(`globalThis.__jam.drumHits('kick') + globalThis.__jam.drumHits('snare') + globalThis.__jam.drumHits('hat')`);
  if (cleared !== 0) throw new Error(`clear should empty the grid (${cleared} hits left)`);
  await clickSelector(host, '#host-drum-sheet-undo');
  await sleep(250);
  const back = await host.evaluate(`globalThis.__jam.drumHits('kick')`);
  if (back < 3) throw new Error(`undo should restore the grid (kick hits ${back})`);
  console.log('S5 clear+undo ok');

  // S6 — guest drum undo/redo through the shared stack. Guest taps a cell.
  await clickSelector(guest, '#controller-drums');
  await pollExpr(guest, `({ ok: !document.getElementById('controller-drums-sheet').hidden })`);
  await pollExpr(guest, `({ ok: document.querySelectorAll('#controller-sequencer .step').length > 0 })`);
  const hist5 = await host.evaluate(histJson);
  await clickSelector(guest, '#controller-sequencer .step[data-track="cowbell"][data-step="5"]');
  await sleep(400); // cell write lands fast; the history cluster commits ~1.2 s later
  const cowGuest = await pollExpr(host, `(() => {
    const on = globalThis.__jam.audio.drums.grid.cowbell[5].on;
    return { ok: on === true, on };
  })()`);
  console.log('S6 guest cell on host:', JSON.stringify(cowGuest));
  await sleep(1400); // cluster window must close before undo targets it
  const hist6 = await host.evaluate(histJson);
  if (hist6.global !== hist5.global + 1) throw new Error(`guest gesture should fold into 1 entry (${hist5.global}→${hist6.global})`);

  // Guest drum ↶ enabled by the pack flag; pressing it undoes their bit.
  // (undo/redo live on the drums sheet's stage — the section row has none)
  await pollExpr(guest, `({ ok: ${enabled('controller-drum-sheet-undo')} })`);
  await clickSelector(guest, '#controller-drum-sheet-undo');
  await sleep(400);
  if (await host.evaluate(`globalThis.__jam.audio.drums.grid.cowbell[5].on`)) {
    throw new Error('guest drum-undo should revert their cell');
  }
  await pollExpr(guest, `({ ok: ${enabled('controller-drum-sheet-redo')} })`);
  await clickSelector(guest, '#controller-drum-sheet-redo');
  await sleep(400);
  if (!(await host.evaluate(`globalThis.__jam.audio.drums.grid.cowbell[5].on`))) {
    throw new Error('guest drum-redo should re-apply their cell');
  }
  console.log('S6 guest drum undo/redo ok');

  // S7 — layout: one-line action row, head kit chips don't wrap, 3×3 grid.
  for (const [w, h] of [[320, 568], [390, 844], [844, 390], [1366, 800]]) {
    await host.setViewport({ width: w, height: h });
    await sleep(350);
    const box = await host.evaluate(`(() => {
      const head = document.querySelector('#sec-drums .tool-sec__head');
      const row = document.querySelector('#sec-drums .drum-sec__row');
      const chips = [...document.querySelectorAll('#host-drum-presets .chip')];
      const kids = row ? [...row.children] : [];
      return {
        headH: head?.getBoundingClientRect().height,
        rowKids: kids.map((k) => Math.round(k.getBoundingClientRect().top)),
        chipTops: chips.slice(0, 9).map((c) => Math.round(c.getBoundingClientRect().top)),
        chips: chips.length,
      };
    })()`);
    const oneLine = box.rowKids.length > 0 && box.rowKids.every((t) => t === box.rowKids[0]);
    const grid3 = box.chipTops.length === 9
      && box.chipTops[0] === box.chipTops[1] && box.chipTops[1] === box.chipTops[2]
      && box.chipTops[2] !== box.chipTops[3]
      && box.chipTops[3] === box.chipTops[4] && box.chipTops[4] === box.chipTops[5]
      && box.chipTops[5] !== box.chipTops[6];
    console.log(`S7 ${w}x${h}: head=${box.headH}px oneLine=${oneLine} grid3x3=${grid3} chips=${box.chips}`);
    if (!oneLine) throw new Error(`action row wraps at ${w}x${h}: ${JSON.stringify(box.rowKids)}`);
    if (!grid3 || box.chips !== 9) throw new Error(`preset grid not 3x3 at ${w}x${h}`);
    if (box.headH > 72) throw new Error(`head wrapped at ${w}x${h}: ${box.headH}px`);
  }
  // S7b — the section rows carry S | M | 🗑 | Edit drums only — no ↶/↷.
  const noUndo = await host.evaluate(`(() => {
    const row = document.querySelector('#sec-drums .drum-sec__row');
    return {
      host: !row.querySelector('[id$="drum-undo"], [id$="drum-redo"]'),
      gone: document.getElementById('host-drum-undo') === null && document.getElementById('host-drum-redo') === null,
    };
  })()`);
  if (!noUndo.host || !noUndo.gone) throw new Error('host drum row still has ↶/↷');
  console.log('S7b host row has no ↶/↷');
  await host.setViewport({ width: 1360, height: 900 });
  await sleep(250);

  // S8 — guest section mirrors the same chrome at 390.
  const guestBox = await guest.evaluate(`(() => {
    const head = document.querySelector('#sec-guest-drums .tool-sec__head');
    const row = document.querySelector('#sec-guest-drums .drum-sec__row');
    const kids = row ? [...row.children] : [];
    return {
      headH: head?.getBoundingClientRect().height,
      rowKids: kids.map((k) => Math.round(k.getBoundingClientRect().top)),
      chips: document.querySelectorAll('#controller-drum-presets-main .chip').length,
    };
  })()`);
  console.log('S8 guest 390:', JSON.stringify(guestBox));
  const guestNoUndo = await guest.evaluate(`(() => {
    const row = document.querySelector('#sec-guest-drums .drum-sec__row');
    return {
      none: !row.querySelector('[id$="drum-undo"], [id$="drum-redo"]'),
      gone: document.getElementById('guest-drum-undo') === null && document.getElementById('guest-drum-redo') === null,
    };
  })()`);
  if (!guestNoUndo.none || !guestNoUndo.gone) throw new Error('guest drum row still has ↶/↷');
  console.log('S8 guest row has no ↶/↷');
  if (guestBox.chips !== 9) throw new Error(`guest grid should show 9 chips (${guestBox.chips})`);
  if (!guestBox.rowKids.every((t) => t === guestBox.rowKids[0])) throw new Error('guest action row wraps');
  if (guestBox.headH > 72) throw new Error(`guest head wrapped: ${guestBox.headH}px`);

  if (errors.length) throw new Error(errors.join('\n'));
  console.log('DRUM UNDO OK');
} finally {
  await browser.close();
}
