/**
 * Dynamic lite smoke: mid-session Full → Lite → Full on a running host.
 * Covers the interactive pill toggle, live sheet re-renders, guest-side
 * lite flip via host:state, lookAhead retune, loop survival and the
 * two-stage auto-adaptation fed through the __jam.autoLiteSample hook.
 *
 * Run: node scripts/verify-dynamic-lite.mjs [baseUrl]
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

async function openHost(browser, url) {
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(`host pageerror: ${e.message}`));
  await page.setViewport({ width: 1360, height: 900 });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await pollExpr(page, '({ ok: document.body.dataset.view === "host" && Boolean(globalThis.__jam) })');
  await page.click('#splash-start');
  await pollExpr(page, '({ ok: Boolean(globalThis.__jam && globalThis.__jam.audio) })');
  return page;
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 30000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
});

try {
  // Full host, auto-adapt left on — every tick below is synthetic via the hook.
  const host = await openHost(browser, `${BASE}/?role=host&lite=0`);

  // --- Baseline: Full rig ---------------------------------------------
  const base = await host.evaluate(`({
    pillText: document.getElementById('host-lite-pill')?.textContent?.trim(),
    pillDisabled: document.getElementById('host-lite-pill')?.getAttribute('aria-disabled') === 'true',
    lookAhead: globalThis.__jam.audio.engine.tone.getContext().lookAhead,
    updateInterval: globalThis.__jam.audio.engine.tone.getContext().updateInterval,
    liteMode: globalThis.__jam.liteMode,
  })`);
  console.log('baseline full:', JSON.stringify(base));
  if (base.liteMode !== false) errors.push('baseline: liteMode should be false');
  if (!/full/i.test(base.pillText || '')) errors.push(`baseline: pill should read "full", got "${base.pillText}"`);

  // Record one note into the host loop: Rec → tap on the pad → Rec off.
  await host.evaluate(() => document.getElementById('btn-transport').click());
  await host.evaluate(() => document.getElementById('btn-loop').click());
  await sleep(200);
  await host.evaluate(() => {
    const pad = document.getElementById('host-pad');
    const rect = pad.getBoundingClientRect();
    const opts = { pointerId: 1, clientX: rect.left + rect.width * 0.5, clientY: rect.top + rect.height * 0.5, bubbles: true, pointerType: 'touch', pressure: 0.5 };
    pad.dispatchEvent(new PointerEvent('pointerdown', opts));
    pad.dispatchEvent(new PointerEvent('pointerup', opts));
  });
  await sleep(400);
  await host.evaluate(() => document.getElementById('btn-loop').click());
  await sleep(200);
  const loopBefore = await host.evaluate(() => globalThis.__jam.loopFor('host')?.notes().length ?? 0);
  if (!(loopBefore > 0)) errors.push(`loop: expected ≥1 recorded note, got ${loopBefore}`);

  // --- Auto-adaptation via the test hook (BEFORE any manual Full return —
  // a manual return locks auto out for the rest of the session) -----------
  // Two distressed windows → stage 1 = auto soft lite (FX parked, lookAhead
  // 0.05/0.02, pill flags auto, the toast offers Back-to-full). A manual
  // return then locks auto out. Two MORE windows after that would rebuild
  // onto the hard-lite context — covered by verify-auto-lite-stages.mjs.
  const auto = async (n) => {
    for (let i = 0; i < n; i += 1) {
      await host.evaluate(() => globalThis.__jam.autoLiteSample({ underrunEvents: 6, underrunDurationMs: 80 }));
      await sleep(60);
    }
    return host.evaluate(`({
      liteMode: globalThis.__jam.liteMode,
      stage: globalThis.__jam.autoLiteStage ?? null,
      lookAhead: globalThis.__jam.audio.engine.tone.getContext().lookAhead,
      updateInterval: globalThis.__jam.audio.engine.tone.getContext().updateInterval,
      pillText: document.getElementById('host-lite-pill')?.textContent?.trim(),
      toast: document.getElementById('host-toast')?.textContent?.trim() ?? '',
      toastAction: document.querySelector('#host-toast .toast__action')?.textContent?.trim() ?? null,
      lastLog: document.querySelector('#host-log li b')?.textContent ?? document.querySelector('#host-log li')?.textContent ?? '',
    })`);
  };
  const s1 = await auto(1);
  if (s1.liteMode !== false) errors.push('auto1: lite engaged on a single distressed window');
  const s2 = await auto(1);
  console.log('auto stage1:', JSON.stringify(s2));
  if (s2.liteMode !== true) errors.push('auto1: lite did not engage on two distressed windows');
  if (!(s2.lookAhead >= 0.045 && s2.lookAhead < 0.055)) errors.push(`auto1: lookAhead ${s2.lookAhead} — want ~0.05`);
  if (!(s2.updateInterval >= 0.015 && s2.updateInterval < 0.03)) errors.push(`auto1: updateInterval ${s2.updateInterval} — want ~0.02`);
  if (!/auto/i.test(s2.pillText || '')) errors.push(`auto1: pill should flag auto, got "${s2.pillText}"`);
  if (!s2.toastAction) errors.push('auto1: toast should offer a Back-to-full action');

  // Manual return to Full locks auto-adaptation for the session.
  await host.evaluate(() => globalThis.__jam.setLiteMode(false));
  await sleep(300);
  const locked = await auto(3);
  if (locked.liteMode !== false) errors.push('lock: auto re-engaged after a manual Full');
  console.log('auto locked:', JSON.stringify(locked));

  // Arm audible FX first — at default 0 a lite probe could read zeros
  // without proving anything actually parked.
  await host.evaluate(() => {
    const a = globalThis.__jam.audio;
    a.bus.setEffect('pad', 'reverb', 1);
    a.bus.setEffect('pad', 'chorus', 1);
    a.bus.setEffect('organ', 'room', 0.8);
    a.bus.setEffect('kalimba', 'reverb', 0.6);
    a.bus.setEffect('synth', 'room', 0.5);
    a.bus.setEffect('synth', 'chorus', 0.6);
    a.engine.masterFx?.setCrush(0.7);
    a.engine.masterFx?.setWah(0.8);
  });
  await sleep(300);
  const armed = await host.evaluate(`({
    bus: globalThis.__jam.audio.bus.liteProbe?.() ?? {},
    fx: globalThis.__jam.audio.engine.masterFx?.liteProbe?.() ?? {},
  })`);
  console.log('fx armed:', JSON.stringify(armed));
  if (!(armed.bus.padSend > 0.01)) errors.push(`probe: pad reverb send not live before lite (${armed.bus.padSend})`);
  if (!(armed.bus.padChorusWet > 0.01)) errors.push(`probe: pad chorus not wet before lite (${armed.bus.padChorusWet})`);
  if (!(armed.fx.crushIn > 0.01)) errors.push(`probe: 8-bit not engaged before lite (${armed.fx.crushIn})`);
  if (!(armed.fx.wahIn > 0.01)) errors.push(`probe: wah not engaged before lite (${armed.fx.wahIn})`);

  // --- Full → Lite mid-session ----------------------------------------
  await host.evaluate(() => document.getElementById('host-lite-pill').click());
  await sleep(400);
  const litHost = await host.evaluate(`({
    liteMode: globalThis.__jam.liteMode,
    isLite: document.getElementById('host-screen').classList.contains('is-lite'),
    pillText: document.getElementById('host-lite-pill')?.textContent?.trim(),
    lookAhead: globalThis.__jam.audio.engine.tone.getContext().lookAhead,
    updateInterval: globalThis.__jam.audio.engine.tone.getContext().updateInterval,
    loopNotes: globalThis.__jam.loopFor('host')?.notes().length ?? 0,
    transport: globalThis.__jam.audio.engine.transportRunning,
    busProbe: globalThis.__jam.audio.bus.liteProbe?.() ?? {},
    fxProbe: globalThis.__jam.audio.engine.masterFx?.liteProbe?.() ?? {},
    drumFx: document.querySelectorAll('#host-drum-fx .fx-slider').length,
    fxSliders: (() => {
      document.querySelector('#instrument-cards [data-more="pad"]')?.click();
      const fx = [...document.querySelectorAll('#host-fx-sliders [data-fx]')].length;
      const all = document.querySelectorAll('#host-fx-sliders .fx-slider').length;
      document.getElementById('host-fx-sheet').hidden = true;
      return { fx, all };
    })(),
    masterSliders: (() => {
      document.getElementById('btn-master')?.click();
      const n = document.querySelectorAll('#host-master-sliders .fx-slider').length;
      return n; // master sheet left OPEN for the lite→full re-render check below
    })(),
  })`);
  console.log('host after lite toggle:', JSON.stringify(litHost));
  if (litHost.liteMode !== true) errors.push('lite: liteMode should be true');
  if (!litHost.isLite) errors.push('lite: #host-screen missing .is-lite');
  if (!/lite/i.test(litHost.pillText || '')) errors.push(`lite: pill should read "lite", got "${litHost.pillText}"`);
  if (!(litHost.lookAhead >= 0.045 && litHost.lookAhead < 0.06)) errors.push(`lite: lookAhead ${litHost.lookAhead}, expected ~0.05 (soft-lite tier)`);
  if (litHost.loopNotes !== loopBefore) errors.push(`lite: loop notes ${litHost.loopNotes} ≠ ${loopBefore}`);
  if (litHost.transport !== true) errors.push('lite: transport stopped');
  if (litHost.drumFx !== 0) errors.push(`lite: drum fx sliders still rendered (${litHost.drumFx})`);
  if (litHost.fxSliders.fx !== 0 || litHost.fxSliders.all !== 2) errors.push(`lite: fx sheet ${JSON.stringify(litHost.fxSliders)} — want 0 fx / 2 sliders`);
  if (litHost.masterSliders !== 1) errors.push(`lite: master sheet ${litHost.masterSliders} sliders — want 1`);
  // Audible check: the soft-lite park must drive every send/wet/gate node
  // to 0 in the audio graph — a pill badge alone would be cosmetic.
  for (const [key, value] of Object.entries(litHost.busProbe)) {
    if (value != null && Math.abs(value) > 0.001) errors.push(`lite: bus.${key} still live at ${value}`);
  }
  for (const [key, value] of Object.entries(litHost.fxProbe)) {
    if (value != null && Math.abs(value) > 0.001) errors.push(`lite: masterFx.${key} still live at ${value}`);
  }

  // Guest on a soft-lite host: is-lite + trimmed sheets.
  const code = await host.evaluate(() => document.getElementById('host-code').textContent);
  const guest = await browser.newPage();
  guest.on('pageerror', (e) => errors.push(`guest pageerror: ${e.message}`));
  await guest.setViewport({ width: 390, height: 844 });
  await guest.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
  await pollExpr(guest, '({ ok: document.getElementById("controller-splash").hidden })');
  await sleep(400);
  const guestLite = await guest.evaluate(`({
    isLite: document.getElementById('controller-screen').classList.contains('is-lite'),
    fx: (() => {
      document.querySelector('#controller-cards [data-more="pad"]')?.click();
      const ids = [...document.querySelectorAll('#controller-fx-sliders [data-fx]')].map((i) => i.dataset.fx);
      document.getElementById('controller-fx-sheet').hidden = true;
      return ids;
    })(),
    master: (() => {
      document.getElementById('controller-master')?.click();
      const n = document.querySelectorAll('#controller-master-sliders .fx-slider').length;
      document.getElementById('controller-master-sheet').hidden = true;
      return n;
    })(),
  })`);
  console.log('guest on lite host:', JSON.stringify(guestLite));
  if (!guestLite.isLite) errors.push('guest: missing .is-lite');
  if (guestLite.fx.length !== 0) errors.push(`guest: fx sliders ${JSON.stringify(guestLite.fx)} — want none`);
  if (guestLite.master !== 1) errors.push(`guest: master sliders ${guestLite.master} — want 1`);

  // --- Lite → Full: both ends restore ----------------------------------
  await host.evaluate(() => document.getElementById('host-lite-pill').click());
  await sleep(500);
  const backHost = await host.evaluate(`({
    liteMode: globalThis.__jam.liteMode,
    isLite: document.getElementById('host-screen').classList.contains('is-lite'),
    lookAhead: globalThis.__jam.audio.engine.tone.getContext().lookAhead,
    loopNotes: globalThis.__jam.loopFor('host')?.notes().length ?? 0,
    // The master sheet stayed open across the toggle — it must have re-rendered.
    masterSlidersOpen: document.querySelectorAll('#host-master-sliders .fx-slider').length,
    drumFx: document.querySelectorAll('#host-drum-fx .fx-slider').length,
    busProbe: globalThis.__jam.audio.bus.liteProbe?.() ?? {},
    fxProbe: globalThis.__jam.audio.engine.masterFx?.liteProbe?.() ?? {},
  })`);
  console.log('host back to full:', JSON.stringify(backHost));
  if (backHost.liteMode !== false) errors.push('back: liteMode should be false');
  if (backHost.isLite) errors.push('back: .is-lite still on');
  if (!(Math.abs(backHost.lookAhead - 0.025) < 0.001)) errors.push(`back: lookAhead ${backHost.lookAhead}, expected ~0.025`);
  if (backHost.loopNotes !== loopBefore) errors.push(`back: loop notes ${backHost.loopNotes} ≠ ${loopBefore}`);
  if (backHost.masterSlidersOpen !== 3) errors.push(`back: open master sheet shows ${backHost.masterSlidersOpen} sliders — want 3`);
  if (backHost.drumFx !== 1) errors.push(`back: drum fx sliders ${backHost.drumFx} — want 1`);
  // The parked amounts come back — a soft-lite session must not eat the mix.
  if (!(backHost.busProbe.padSend > 0.01)) errors.push(`back: pad reverb send did not restore (${backHost.busProbe.padSend})`);
  if (!(backHost.busProbe.padChorusWet > 0.01)) errors.push(`back: pad chorus did not restore (${backHost.busProbe.padChorusWet})`);
  if (!(backHost.fxProbe.crushIn > 0.01)) errors.push(`back: 8-bit did not restore (${backHost.fxProbe.crushIn})`);
  if (!(backHost.fxProbe.wahIn > 0.01)) errors.push(`back: wah did not restore (${backHost.fxProbe.wahIn})`);

  await sleep(500);
  const guestBack = await guest.evaluate(`({
    isLite: document.getElementById('controller-screen').classList.contains('is-lite'),
    master: (() => {
      document.getElementById('controller-master')?.click();
      const n = document.querySelectorAll('#controller-master-sliders .fx-slider').length;
      document.getElementById('controller-master-sheet').hidden = true;
      return n;
    })(),
  })`);
  console.log('guest back to full:', JSON.stringify(guestBack));
  if (guestBack.isLite) errors.push('guest back: .is-lite still on');
  if (guestBack.master !== 3) errors.push(`guest back: master sliders ${guestBack.master} — want 3`);

  await guest.close();
  await host.close();
} finally {
  await browser.close();
}

if (errors.length) {
  console.error('FAIL:', errors.join('; '));
  process.exit(1);
}
console.log('verify-dynamic-lite: OK');
