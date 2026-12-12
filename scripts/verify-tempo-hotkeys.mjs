/**
 * Tempo-hint pill + Undo/Redo hotkeys — host + one guest.
 *
 *  T1. auto-bass.js stays lazy: after PRESET_BPM moved onto DRUM_PRESETS the
 *      module must not appear in resource timing on a plain page boot.
 *  T2. Host tempo hint: shows on a preset tap with |Δbpm| > 3, not on
 *      |Δbpm| ≤ 3, hides on Set / manual BPM change / the 6 s timer, stays
 *      down on undo and on a REMOTE preset pick, and its fixed pill fits
 *      every viewport (320/390/844/1366).
 *  T3. Host hotkeys: Ctrl+Z matches on e.code (RU key 'я' works), works
 *      straight after focusing <input type=range>, ignores text inputs and
 *      repeat:true, hits drum history while the drums sheet is open and the
 *      global stack everywhere else.
 *  T4. Guest: hotkeys send the shared undo/redo, the drums sheet sends
 *      drum-undo/drum-redo and Cue blocks them with a toast; the guest's
 *      tempo hint shows, Set lands on the host as a normal BPM commit, and
 *      nothing shows while Cue is armed.
 *
 * Run: node scripts/verify-tempo-hotkeys.mjs [base-url]   (dev server must be up)
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const errors = [];
const check = (ok, msg) => {
  if (ok) console.log(`  ok  ${msg}`);
  else { errors.push(msg); console.log(`  FAIL ${msg}`); }
};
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

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 240000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
});

/** keydown on an element (or document) with full KeyboardEventInit control. */
const key = (sel, init) => `(() => {
  const target = ${sel ? `document.querySelector(${JSON.stringify(sel)})` : 'document'};
  target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ${init} }));
})()`;
const KEYZ = `code: 'KeyZ', key: 'я', ctrlKey: true`; // RU layout lands 'я' — e.code must still match
const HINT = (id) => `(() => {
  const el = document.getElementById('${id}');
  return { hidden: el.hidden, on: el.classList.contains('is-on'), text: el.querySelector('.tempo-hint__text')?.textContent };
})()`;
const hintShown = (v) => !v.hidden && v.on;

try {
  /* ================= T1 lazy load ======================================== */
  console.log('\n[T1] auto-bass.js is not fetched on page boot');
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
  const bassLoaded = await host.evaluate(`performance.getEntriesByType('resource').some((e) => e.name.includes('auto-bass'))`);
  check(!bassLoaded, 'auto-bass.js absent from resource timing after boot (PRESET_BPM lives on DRUM_PRESETS)');
  const code = await host.evaluate(`document.getElementById('host-code').textContent`);

  const guest = await browser.newPage();
  guest.on('pageerror', (e) => errors.push(`guest pageerror: ${e.message}`));
  await guest.setViewport({ width: 390, height: 844 });
  await guest.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
  await pollExpr(guest, '({ ok: document.getElementById("controller-splash").hidden })');

  /* ================= T2 host tempo hint ================================== */
  console.log('\n[T2] host tempo hint — show/Set/hide/timer rules');
  // Headless pages run rAF/timers throttled while backgrounded — the host
  // checks below mirror a user actually looking at the host tab.
  await host.bringToFront();
  // Pin the room to 120 BPM first: range 'input' previews, 'change' commits.
  await host.evaluate(`(() => {
    const r = document.getElementById('host-tempo-range');
    r.value = '120';
    r.dispatchEvent(new Event('input', { bubbles: true }));
    r.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(200);

  // |Δbpm| ≤ 3 → no hint (four = 120).
  await clickSelector(host, '#host-drum-presets .chip[data-preset="four"]');
  await sleep(300);
  let hint = await host.evaluate(HINT('host-tempo-hint'));
  check(!hintShown(hint), `|Δbpm| = 0 on 'four' → no hint (${JSON.stringify(hint)})`);

  // techno = 135 → shows 'Techno · 135 BPM'; Set commits through the shared path.
  await clickSelector(host, '#host-drum-presets .chip[data-preset="techno"]');
  await sleep(400);
  hint = await host.evaluate(HINT('host-tempo-hint'));
  check(hintShown(hint) && hint.text === 'Techno · 135 BPM', `techno pick shows hint "${hint.text}" (shown=${hintShown(hint)})`);
  await clickSelector(host, '#host-tempo-hint .tempo-hint__set');
  await sleep(400);
  hint = await host.evaluate(HINT('host-tempo-hint'));
  const bpmAfterSet = await host.evaluate(`document.querySelector('[data-group="bpm"] .tempo-pill__value').textContent`);
  check(!hintShown(hint) && bpmAfterSet === '135 BPM', `Set applies 135 BPM and hides (pill "${bpmAfterSet}")`);

  // Regression: a Set while the sheet was closed must leave range/value
  // synced — the old early-return left the modal showing the stale tempo.
  await host.evaluate(`document.querySelector('#host-screen [data-tempo-open]').click()`);
  await sleep(250);
  const sheetBpm = await host.evaluate(`({ v: document.getElementById('host-tempo-value').textContent, r: document.getElementById('host-tempo-range').value })`);
  check(sheetBpm.v === '135 BPM' && sheetBpm.r === '135', `Set→modal sync: value ${sheetBpm.v}, range ${sheetBpm.r}`);
  await host.evaluate(`document.getElementById('host-tempo-close').click()`);
  await sleep(150);

  // house = 124 → shows; a manual BPM scrub hides it instantly.
  await clickSelector(host, '#host-drum-presets .chip[data-preset="house"]');
  await sleep(300);
  hint = await host.evaluate(HINT('host-tempo-hint'));
  check(hintShown(hint), `house pick (Δ 11) shows hint "${hint.text}"`);
  await host.evaluate(`(() => {
    const r = document.getElementById('host-tempo-range');
    r.value = '122';
    r.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(150);
  hint = await host.evaluate(HINT('host-tempo-hint'));
  check(!hintShown(hint), 'manual BPM scrub hides the hint');
  // settle the preview back to a commit so later Δ math is deterministic
  await host.evaluate(`(() => {
    const r = document.getElementById('host-tempo-range');
    r.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(200);

  // drill = 142 → shows; the 6 s timer retires it (6 s + fade ≤ 7.2 s wait).
  await clickSelector(host, '#host-drum-presets .chip[data-preset="drill"]');
  await sleep(300);
  hint = await host.evaluate(HINT('host-tempo-hint'));
  check(hintShown(hint), `drill pick (Δ 20) shows hint "${hint.text}"`);
  await sleep(7200);
  hint = await host.evaluate(HINT('host-tempo-hint'));
  check(hint.hidden && !hintShown(hint), 'hint auto-hides on the 6 s timer');

  // An undo restoring a preset must not resurrect the hint.
  await host.evaluate(`document.getElementById('btn-loop-undo').click()`);
  await sleep(400);
  hint = await host.evaluate(HINT('host-tempo-hint'));
  check(!hintShown(hint), 'undo does not surface the hint');

  // A REMOTE preset pick (guest chip) must not surface it on the host either.
  await clickSelector(guest, '#controller-drum-presets-main .chip[data-preset="offbeat"]');
  await sleep(600);
  hint = await host.evaluate(HINT('host-tempo-hint'));
  check(!hintShown(hint), 'remote preset pick keeps the host hint hidden');

  // Viewport sweep — the fixed pill must fit the screen everywhere.
  await clickSelector(host, '#host-drum-presets .chip[data-preset="techno"]');
  await sleep(400);
  for (const [w, h] of [[320, 568], [390, 844], [844, 390], [1366, 900]]) {
    await host.setViewport({ width: w, height: h });
    await sleep(350);
    const rect = await host.evaluate(`(() => {
      const el = document.getElementById('host-tempo-hint');
      const r = el.getBoundingClientRect();
      return { l: r.left, r: r.right, b: r.bottom, w: r.width, shown: !el.hidden && el.classList.contains('is-on') };
    })()`);
    check(rect.shown && rect.l >= -1 && rect.r <= w + 1 && rect.b <= h + 1,
      `${w}x${h}: hint fits viewport (l=${Math.round(rect.l)} r=${Math.round(rect.r)} b=${Math.round(rect.b)})`);
  }
  await host.setViewport({ width: 1360, height: 900 });
  // Hide it for the hotkey stage — pick four (Δ |120−135| = 15 → shows, then
  // scrub hides it; a plain hide() via any change is enough).
  await host.evaluate(`(() => {
    const r = document.getElementById('host-tempo-range');
    r.value = '120'; r.dispatchEvent(new Event('input', { bubbles: true }));
    r.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(250);

  /* ================= T3 host hotkeys ===================================== */
  console.log('\n[T3] host Ctrl+Z/Y — e.code, range-safe, sheet context');
  const hostLoops = `[...globalThis.__jam.audio.loops.values()].map((l) => l.exportEvents()?.length ?? 0).join(',')`;

  // Stack: cowbell write (drums) → guest note (notes, on top).
  await clickSelector(host, '#btn-drums');
  await pollExpr(host, `({ ok: !document.getElementById('host-drums-sheet').hidden })`);
  await pollExpr(host, `({ ok: document.querySelectorAll('#sequencer .step').length > 0 })`);
  await clickSelector(host, '#sequencer .step[data-track="cowbell"][data-step="0"]');
  await sleep(300);
  check(await host.evaluate(`globalThis.__jam.audio.drums.grid.cowbell[0].on`), 'cowbell[0] written');
  await guest.evaluate(`globalThis.__jam.socket.sendControl({ addNote: { step: 4, x: 0.25, y: 0.55, instrument: 'pad' } })`);
  await sleep(500);
  const loops0 = await host.evaluate(hostLoops);

  // Sheet OPEN + Ctrl+я (RU layout) → drum-local undo: cowbell reverts,
  // the guest's note survives (undoAll would have eaten the note first).
  await host.evaluate(key(null, KEYZ));
  await sleep(400);
  let state = await host.evaluate(`({ cow: globalThis.__jam.audio.drums.grid.cowbell[0].on, loops: ${hostLoops} })`);
  check(state.cow === false, `sheet open + Ctrl+я: drum undo reverts cowbell (on=${state.cow})`);
  check(state.loops === loops0, `drum undo leaves the note stack intact (${state.loops})`);

  // Ctrl+Shift+я redoes the drum cell.
  await host.evaluate(key(null, `code: 'KeyZ', key: 'я', ctrlKey: true, shiftKey: true`));
  await sleep(400);
  state = await host.evaluate(`({ cow: globalThis.__jam.audio.drums.grid.cowbell[0].on, loops: ${hostLoops} })`);
  check(state.cow === true && state.loops === loops0, 'sheet open + Ctrl+Shift+я: drum redo re-applies, notes intact');

  // repeat:true must be ignored (the write would otherwise burn undo).
  await clickSelector(host, '#sequencer .step[data-track="cowbell"][data-step="1"]');
  await sleep(300);
  await host.evaluate(key(null, `code: 'KeyZ', key: 'z', ctrlKey: true, repeat: true`));
  await sleep(300);
  check(await host.evaluate(`globalThis.__jam.audio.drums.grid.cowbell[1].on`), 'repeat:true keydown ignored');

  // A text-input target swallows nothing — KeyZ there must NOT undo.
  await host.evaluate(key('#jam-paste', `code: 'KeyZ', key: 'z', ctrlKey: true`));
  await sleep(300);
  check(await host.evaluate(`globalThis.__jam.audio.drums.grid.cowbell[1].on`), 'KeyZ inside a text input does not undo');

  // Focused <input type=range> → the hotkey MUST still fire (drum pitch row).
  await host.evaluate(key('#host-drum-pitch', KEYZ));
  await sleep(400);
  state = await host.evaluate(`({ c0: globalThis.__jam.audio.drums.grid.cowbell[0].on, c1: globalThis.__jam.audio.drums.grid.cowbell[1].on })`);
  check(state.c1 === false && state.c0 === true, `range-focus Ctrl+я undoes cowbell[1] only (c0=${state.c0} c1=${state.c1})`);

  // Close the sheet → Ctrl+я now hits the CHRONOLOGICAL stack: newest entry
  // first — the cowbell[0] drum write (redone at step 5 sits on top), then
  // the guest's note on the second press.
  await host.evaluate(`document.getElementById('host-drums-close')?.click() ?? (document.getElementById('host-drums-sheet').hidden = true)`);
  await sleep(300);
  await host.evaluate(key(null, KEYZ));
  await sleep(400);
  state = await host.evaluate(`({ cow: globalThis.__jam.audio.drums.grid.cowbell[0].on, loops: ${hostLoops} })`);
  check(state.cow === false && state.loops === loops0, `sheet closed: Ctrl+я pops chronologically — drum cell first (cow=${state.cow})`);
  await host.evaluate(key(null, KEYZ));
  await sleep(400);
  const loops1 = await host.evaluate(hostLoops);
  check(loops1 !== loops0, `second Ctrl+я pops the note entry (${loops0} → ${loops1})`);

  /* ================= T4 guest side ======================================= */
  console.log('\n[T4] guest hint + hotkeys (shared undo, Cue block)');
  await guest.bringToFront();
  // Guest tempo hint: preset tap shows it (host committed 120).
  await clickSelector(guest, '#controller-drum-presets-main .chip[data-preset="techno"]');
  await sleep(400);
  hint = await guest.evaluate(HINT('controller-tempo-hint'));
  check(hintShown(hint) && hint.text === 'Techno · 135 BPM', `guest preset tap shows hint "${hint.text}"`);
  // Set → the standard guest commit path lands on the host as a bpm control.
  await clickSelector(guest, '#controller-tempo-hint .tempo-hint__set');
  await pollExpr(host, `({ ok: document.querySelector('[data-group="bpm"] .tempo-pill__value').textContent === '135 BPM' })`);
  console.log('  ok  guest Set commits 135 BPM on the host');
  hint = await guest.evaluate(HINT('controller-tempo-hint'));
  check(!hintShown(hint), 'guest hint hides after Set');

  // Same regression on the guest: Set→modal must show 135 on open.
  await guest.evaluate(`document.querySelector('#controller-ctrl-bar [data-tempo-open]').click()`);
  await sleep(250);
  const gSheetBpm = await guest.evaluate(`({ v: document.getElementById('controller-tempo-value').textContent, r: document.getElementById('controller-tempo-range').value })`);
  check(gSheetBpm.v === '135 BPM' && gSheetBpm.r === '135', `guest Set→modal sync: value ${gSheetBpm.v}, range ${gSheetBpm.r}`);
  await guest.evaluate(`document.getElementById('controller-tempo-close').click()`);
  await sleep(150);

  // Guest note → guest KeyZ (main screen) sends the shared undo on the host.
  await guest.evaluate(`globalThis.__jam.socket.sendControl({ addNote: { step: 8, x: 0.5, y: 0.5, instrument: 'pad' } })`);
  await sleep(500);
  const gLoops0 = await host.evaluate(hostLoops);
  await guest.evaluate(key(null, KEYZ));
  await sleep(500);
  const gLoops1 = await host.evaluate(hostLoops);
  check(gLoops1 !== gLoops0, `guest Ctrl+я → shared undo pops the note (${gLoops0} → ${gLoops1})`);

  // Guest drum sheet open → KeyZ sends drum-undo: their cell reverts.
  await clickSelector(guest, '#controller-drums');
  await pollExpr(guest, `({ ok: !document.getElementById('controller-drums-sheet').hidden })`);
  await pollExpr(guest, `({ ok: document.querySelectorAll('#controller-sequencer .step').length > 0 })`);
  await clickSelector(guest, '#controller-sequencer .step[data-track="cowbell"][data-step="7"]');
  await pollExpr(host, `({ ok: globalThis.__jam.audio.drums.grid.cowbell[7].on === true })`, { timeout: 8000 });
  await sleep(1500); // the gesture folds into one history entry after ~1.2 s
  await guest.evaluate(key(null, KEYZ));
  await pollExpr(host, `({ ok: globalThis.__jam.audio.drums.grid.cowbell[7].on === false })`, { timeout: 8000 });
  console.log('  ok  guest Ctrl+я in the drum sheet → drum-undo reverts their cell');

  // Cue armed: drum-sheet KeyZ is blocked locally with a toast — nothing sent.
  // The open sheet covers the header's cue segment — close it, arm Cue,
  // then reopen the sheet for the drum-sheet KeyZ case.
  await clickSelector(guest, '#controller-drums-close');
  await pollExpr(guest, `({ ok: document.getElementById('controller-drums-sheet').hidden })`);
  await clickSelector(guest, '#cue-segment [data-cue="cue"]');
  await pollExpr(guest, `({ ok: !document.getElementById('controller-cue-confirm').hidden || globalThis.__jam.cue.on })`);
  const confirmUp = await guest.evaluate(`!document.getElementById('controller-cue-confirm').hidden`);
  if (confirmUp) await clickSelector(guest, '#controller-cue-start');
  await pollExpr(guest, `({ ok: globalThis.__jam.cue.on === true })`, { timeout: 8000 });
  await clickSelector(guest, '#controller-drums');
  await pollExpr(guest, `({ ok: !document.getElementById('controller-drums-sheet').hidden })`);
  // Host picks a preset — the guest's hint stays down in Cue.
  await clickSelector(host, '#host-drum-presets .chip[data-preset="house"]');
  await sleep(500);
  hint = await guest.evaluate(HINT('controller-tempo-hint'));
  check(!hintShown(hint), 'Cue armed → guest tempo hint never shows');
  await clickSelector(guest, '#controller-sequencer .step[data-track="cowbell"][data-step="9"]');
  await sleep(400);
  await guest.evaluate(key(null, KEYZ));
  await sleep(400);
  const cueBlock = await guest.evaluate(`({
    toast: document.getElementById('controller-cue-toast').textContent,
    toastUp: !document.getElementById('controller-cue-toast').hidden,
    cell: globalThis.__jam.audio ? undefined : undefined,
  })`);
  const hostCell = await host.evaluate(`globalThis.__jam.audio.drums.grid.cowbell[9].on`);
  check(cueBlock.toastUp && cueBlock.toast === 'Drum history stays in Live', `Cue drum-sheet Ctrl+я → toast "${cueBlock.toast}", nothing sent`);
  check(hostCell === true, 'host grid untouched by the blocked guest undo');
  // Leave Cue for a clean exit — DOM click, the open sheet may cover the bar.
  await guest.evaluate(`document.getElementById('controller-cue-exit')?.click()`);
  await pollExpr(guest, `({ ok: globalThis.__jam.cue.on === false })`, { timeout: 8000 }).catch(() => {});

  if (errors.length) throw new Error(errors.join('\n'));
  console.log('\nTEMPO+HOTKEYS OK');
} finally {
  await browser.close();
}
