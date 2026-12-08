// E2E: the tempo pill (− | BPM | +), the Tempo Sheet, the two-phase
// preview/commit protocol between guest and host, and the per-mode pad hints
// (Part B). Runs against the dev server on 127.0.0.1:43117.
import puppeteer from 'puppeteer-core';

const URL = 'http://127.0.0.1:43117';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const OUT = 'C:/Users/nikit/Desktop/coding and game dev/collaborative music/scripts/shots';

let failures = 0;
const check = (cond, msg) => {
  if (cond) console.log(`  ok: ${msg}`);
  else {
    failures++;
    console.log(`  FAIL: ${msg}`);
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (text) => Number(String(text).replace(/[^0-9]/g, ''));

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  protocolTimeout: 120000,
  args: [
    '--no-sandbox',
    '--autoplay-policy=no-user-gesture-required',
    // Hidden headless targets get occlusion-throttled (no BeginFrames) and
    // their task queues can stall — that wedged page.evaluate + screenshots
    // here until the tab came forward.
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=IntensiveWakeUpThrottling',
  ],
});

/* ---------- geometry: pill fits at every target size ---------- */
console.log('geometry');
const geo = await browser.newPage();
geo.on('pageerror', (e) => console.log('[geo pageerror]', e.message));
await geo.goto(`${URL}?role=host`, { waitUntil: 'networkidle2' });
await geo.evaluate(() => {
  const splash = document.getElementById('audio-splash');
  if (splash) splash.hidden = true;
});
const GEO_VIEWS = [
  { name: '320x568 touch', width: 320, height: 568, hasTouch: true, isMobile: true },
  { name: '390x844 touch', width: 390, height: 844, hasTouch: true, isMobile: true },
  { name: '1366x800 desktop', width: 1366, height: 800 },
  { name: '844x390 landscape', width: 844, height: 390, hasTouch: true, isMobile: true },
];
for (const view of GEO_VIEWS) {
  await geo.setViewport(view);
  await sleep(150);
  const m = await geo.evaluate(() => {
    const bar = document.querySelector('#host-screen .ctrl-bar');
    if (!bar) return { missing: true };
    const rect = bar.getBoundingClientRect();
    const segs = [...bar.querySelectorAll('.ctrl-bar__seg')].map((b) => b.getBoundingClientRect());
    const value = bar.querySelector('[data-tempo-open]').getBoundingClientRect();
    return {
      overflow: bar.scrollWidth - bar.clientWidth,
      w: Math.round(rect.width),
      stepOk: segs.every((r) => r.height >= 44),
      valueOk: value.height >= 44,
      text: bar.querySelector('[data-tempo-open]').textContent.trim(),
    };
  });
  console.log(`  ${view.name}:`, JSON.stringify(m));
  check(!m.missing, `${view.name}: ctrl-bar present`);
  check(m.overflow <= 0, `${view.name}: no horizontal clip (scrollWidth <= clientWidth)`);
  check(m.stepOk && m.valueOk, `${view.name}: all three targets >= 44px`);
  check(/^\d+ BPM$/.test(m.text || ''), `${view.name}: readout shows "N BPM"`);
}
await geo.close();

/* ---------- host session ---------- */
console.log('host session');
const host = await browser.newPage();
host.on('pageerror', (e) => console.log('[host pageerror]', e.message));
host.on('error', (e) => console.log('[host CRASH]', e.message));
await host.setViewport({ width: 1366, height: 800 });
await host.goto(`${URL}?role=host`, { waitUntil: 'networkidle2' });
await host.waitForFunction(() => /^[A-Z2-9]{4}$/.test(document.getElementById('host-code')?.textContent || ''), { timeout: 10000 });
const code = await host.evaluate(() => document.getElementById('host-code').textContent);
await host.click('#splash-start');
await host.waitForFunction(() => document.getElementById('audio-splash')?.hidden === true, { timeout: 30000 });
console.log('  host ready, code', code);

await host.evaluate(() => {
  const jam = globalThis.__jam;
  const engine = jam.audio.engine;
  globalThis.__spies = { preview: [], set: [], mfx: [], samp: [], pulse: [] };
  const wrap = (obj, key, bag) => {
    const orig = obj[key].bind(obj);
    obj[key] = (...args) => {
      bag.push(args[0]);
      return orig(...args);
    };
  };
  wrap(engine, 'previewBpm', __spies.preview);
  wrap(engine, 'setBpm', __spies.set);
  wrap(engine.masterFx, 'setBpm', __spies.mfx);
  wrap(jam.audio.sampler, 'setBpm', __spies.samp);
  wrap(jam.socket, 'pulse', __spies.pulse);
});
const spies = () => host.evaluate(() => JSON.parse(JSON.stringify(globalThis.__spies)));
const hostState = () =>
  host.evaluate(() => ({
    bpm: globalThis.__jam?.bpm,
    preview: globalThis.__jam?.tempoPreview,
    transport: Math.round(globalThis.__jam?.audio?.engine?.tone?.getTransport?.().bpm.value ?? -1),
  }));
const pillText = () => host.evaluate(() => document.querySelector('#host-screen .ctrl-bar [data-tempo-open]')?.textContent.trim());
const setInput = (page, sel, value, events = ['input']) =>
  page.evaluate(
    (s, v, evts) => {
      const input = document.querySelector(s);
      input.value = String(v);
      for (const type of evts) input.dispatchEvent(new Event(type, { bubbles: true }));
    },
    sel,
    value,
    events,
  );

/* ---------- stepper taps (inside the tempo sheet now) ---------- */
console.log('stepper taps');
await host.evaluate(() => document.querySelector('#host-screen .ctrl-bar [data-tempo-open]').click());
await sleep(150);
check(await host.evaluate(() => !document.getElementById('host-tempo-sheet')?.hidden), 'sheet opens for the steppers');
let s0 = await spies();
await host.click('#host-tempo-sheet [data-bpm-step="1"]');
await sleep(200);
let st = await hostState();
check(st.bpm === 121, `tap + commits 121 (got ${st.bpm})`);
check((await pillText()) === '121 BPM', `pill shows 121 BPM`);
check(st.preview == null, 'no preview left after tap');
check(st.transport === 121, `transport committed at 121 (got ${st.transport})`);
await host.click('#host-tempo-sheet [data-bpm-step="-1"]');
await sleep(200);
st = await hostState();
check(st.bpm === 120, `tap - commits back to 120 (got ${st.bpm})`);
let s1 = await spies();
check(s1.set.length === s0.set.length + 2, `two taps → two engine commits (${s1.set.length - s0.set.length})`);
check(s1.mfx.length === s0.mfx.length + 2, 'each commit reaches masterFx');
check(s1.samp.length === s0.samp.length + 2, 'each commit reaches the sampler stretch fit');

/* ---------- stepper hold: accelerating repeat, one commit ---------- */
console.log('stepper hold');
s0 = await spies();
const stepBtn = await (await host.$('#host-tempo-sheet [data-bpm-step="1"]')).boundingBox();
await host.mouse.move(stepBtn.x + stepBtn.width / 2, stepBtn.y + stepBtn.height / 2);
await host.mouse.down();
await sleep(1800);
await host.mouse.up();
await sleep(300);
s1 = await spies();
st = await hostState();
const label = await pillText();
console.log(`  hold → preview calls ${s1.preview.length}, commits ${s1.set.length - s0.set.length}, bpm ${st.bpm}`);
check(s1.preview.length >= 8, `hold repeats preview the engine (${s1.preview.length} ramps)`);
check(st.bpm > 128, `hold landed well above the start (got ${st.bpm})`);
check(s1.set.length - s0.set.length === 1, 'exactly one commit on release — no trailing tap');
check(label === `${st.bpm} BPM`, `pill agrees with committed bpm (${label})`);
check(st.transport === st.bpm, 'transport ends on the commit, not a stale preview');

/* ---------- tempo sheet: open, slider two-phase, close paths ---------- */
console.log('tempo sheet');
await host.evaluate(() => document.getElementById('host-tempo-close').click());
await sleep(150);
check(await host.evaluate(() => document.getElementById('host-tempo-sheet')?.hidden === true), 'Done closed the sheet before the bar test');
await host.click('#host-screen .ctrl-bar [data-tempo-open]');
await sleep(150);
check(await host.evaluate(() => !document.getElementById('host-tempo-sheet')?.hidden), 'sheet opens from the ctrl-bar segment');
await host.screenshot({ path: `${OUT}/tempo-sheet-host.png` });

s0 = await spies();
await setInput(host, '#host-tempo-range', 150);
await setInput(host, '#host-tempo-range', 160);
await setInput(host, '#host-tempo-range', 172);
await sleep(120);
st = await hostState();
s1 = await spies();
check(st.preview === 172, `slider scrub previews 172 (got ${st.preview})`);
check(st.bpm !== 172, `commit untouched during scrub (bpm ${st.bpm})`);
check(s1.preview.length > s0.preview.length, 'engine ramps on preview');
check(s1.mfx.length === s0.mfx.length && s1.samp.length === s0.samp.length, 'no masterFx/sampler work mid-scrub');
await setInput(host, '#host-tempo-range', 172, ['change']);
await sleep(150);
st = await hostState();
s1 = await spies();
check(st.bpm === 172 && st.preview == null, `release commits 172 (bpm ${st.bpm})`);
check(s1.set.length === s0.set.length + 1 && s1.mfx.length === s0.mfx.length + 1 && s1.samp.length === s0.samp.length + 1, 'one heavyweight commit on release');

/* ÷2 / ×2 musical bounds */
console.log('half/double time');
await setInput(host, '#host-tempo-range', 120, ['input', 'change']);
await sleep(150);
st = await hostState();
check(st.bpm === 120, 'reset to 120 for scale checks');
const scaleFlags = () =>
  host.evaluate(() => ({
    halve: document.getElementById('host-tempo-halve')?.getAttribute('aria-disabled') === 'true',
    double: document.getElementById('host-tempo-double')?.getAttribute('aria-disabled') === 'true',
  }));
let flags = await scaleFlags();
check(flags.double === true, 'x2 disabled at 120 (would clamp)');
check(flags.halve === false, '÷2 enabled at 120');
await host.click('#host-tempo-halve');
await sleep(150);
st = await hostState();
check(st.bpm === 60, `÷2 at 120 commits 60 (got ${st.bpm})`);
flags = await scaleFlags();
check(flags.halve === true, '÷2 disabled at 60 (half would dip under 40)');
check(flags.double === false, 'x2 enabled at 60');
const setCount0 = (await spies()).set.length;
await host.click('#host-tempo-halve'); // disabled — must be a no-op
await sleep(120);
st = await hostState();
check(st.bpm === 60 && (await spies()).set.length === setCount0, 'a disabled ÷2 click does nothing');
await host.click('#host-tempo-double');
await sleep(150);
st = await hostState();
check(st.bpm === 120, `x2 at 60 commits 120 (got ${st.bpm})`);
await setInput(host, '#host-tempo-range', 96, ['input', 'change']);
await sleep(150);
await host.click('#host-tempo-double');
await sleep(150);
st = await hostState();
check(st.bpm === 192, `96 x2 commits 192 (got ${st.bpm})`);

/* presets */
await host.click('#host-tempo-sheet [data-tempo="80"]');
await sleep(150);
st = await hostState();
check(st.bpm === 80, `preset 80 commits (got ${st.bpm})`);

/* TAP TEMPO — four taps near 120 */
console.log('tap tempo');
s0 = await spies();
const tapBtn = await (await host.$('#host-tempo-tap')).boundingBox();
for (let i = 0; i < 4; i++) {
  await host.mouse.click(tapBtn.x + tapBtn.width / 2, tapBtn.y + tapBtn.height / 2);
  if (i < 3) await sleep(500);
}
s1 = await spies();
st = await hostState();
// After the 4th tap the 350ms trailing timer is armed — the commit may have
// landed already by the time these reads return, so accept either phase.
const tapLanded = st.preview == null && st.bpm >= 80 && st.bpm <= 160;
const tapPreviewing = st.preview != null && st.preview >= 80 && st.preview <= 160;
check(tapLanded || tapPreviewing, `taps move tempo near 120 (preview ${st.preview}, bpm ${st.bpm})`);
check(s1.preview.length > s0.preview.length, 'taps ramp the engine');
await sleep(700);
s1 = await spies();
st = await hostState();
check(st.preview == null && s1.set.length > s0.set.length, `trailing commit lands (${st.bpm})`);
check(st.bpm >= 80 && st.bpm <= 160, `committed tempo near the tapped rate (got ${st.bpm})`);

/* close paths: Done, backdrop, Escape — and pending preview commits */
console.log('sheet close paths');
await setInput(host, '#host-tempo-range', 140);
await sleep(80);
await host.click('#host-tempo-close');
await sleep(150);
st = await hostState();
check(await host.evaluate(() => document.getElementById('host-tempo-sheet')?.hidden === true), 'Done closes');
check(st.bpm === 140, `Done commits the pending scrub (bpm ${st.bpm})`);
await host.click('#host-screen .ctrl-bar [data-tempo-open]');
await sleep(120);
await host.mouse.click(30, 30); // backdrop, outside the card
await sleep(120);
check(await host.evaluate(() => document.getElementById('host-tempo-sheet')?.hidden === true), 'backdrop closes');
await host.click('#host-screen .ctrl-bar [data-tempo-open]');
await sleep(120);
await host.keyboard.press('Escape');
await sleep(120);
check(await host.evaluate(() => document.getElementById('host-tempo-sheet')?.hidden === true), 'Escape closes');

/* ---------- guest joins ---------- */
console.log('guest');
const guest = await browser.newPage();
guest.on('pageerror', (e) => console.log('[guest pageerror]', e.message));
guest.on('error', (e) => console.log('[guest CRASH]', e.message));
await guest.setViewport({ width: 390, height: 844, hasTouch: true, isMobile: true });
await guest.goto(`${URL}?role=controller&code=${code}`, { waitUntil: 'networkidle2' });
await guest.waitForFunction(() => !document.getElementById('pad')?.classList.contains('is-locked'), { timeout: 15000 });
await sleep(500);
await guest.click('#controller-drums');
await sleep(250);
const gPill = await guest.evaluate(() => {
  const pill = document.querySelector('#controller-drums-sheet .tempo-pill');
  if (!pill) return { missing: true };
  const rect = pill.getBoundingClientRect();
  const steps = [...pill.querySelectorAll('.tempo-pill__step')].map((b) => b.getBoundingClientRect());
  return { overflow: pill.scrollWidth - pill.clientWidth, stepOk: steps.every((r) => r.width >= 44 && r.height >= 44), text: pill.querySelector('.tempo-pill__value').textContent.trim() };
});
console.log('  guest pill:', JSON.stringify(gPill));
check(!gPill.missing && gPill.overflow <= 0 && gPill.stepOk, 'guest pill: fits, targets >= 44px');
check(num(gPill.text) === (await hostState()).bpm, 'guest pill echoes the committed tempo');

await guest.evaluate(() => {
  const sock = globalThis.__jam?.socket;
  globalThis.__gsent = { preview: [], commit: [] };
  if (sock) {
    const th = sock.sendControlThrottled.bind(sock);
    sock.sendControlThrottled = (c) => {
      if (c?.bpmPreview != null) __gsent.preview.push(c.bpmPreview);
      return th(c);
    };
    const sc = sock.sendControl.bind(sock);
    sock.sendControl = (c) => {
      if (c?.bpm != null) __gsent.commit.push(c.bpm);
      return sc(c);
    };
  }
});

/* guest opens its own tempo sheet */
await guest.click('#controller-drums-sheet [data-tempo-open]');
await sleep(200);
check(await guest.evaluate(() => !document.getElementById('controller-tempo-sheet')?.hidden), 'guest tempo sheet opens');
await guest.screenshot({ path: `${OUT}/tempo-sheet-guest.png` });

/* guest scrubs → host previews, commits once */
console.log('guest two-phase sync');
s0 = await spies();
await setInput(guest, '#controller-tempo-range', 142);
await sleep(80);
await setInput(guest, '#controller-tempo-range', 146);
await sleep(80);
await setInput(guest, '#controller-tempo-range', 148);
await sleep(250);
st = await hostState();
let s1g = await spies();
const gsent = () => guest.evaluate(() => JSON.parse(JSON.stringify(globalThis.__gsent)));
let sent = await gsent();
console.log('  host preview', st.preview, 'bpm', st.bpm, 'guest sent', JSON.stringify(sent));
check(st.preview === 148, 'guest scrub previews on the host');
check(st.bpm !== 148, 'host commit untouched mid-scrub');
check(s1g.preview.length > s0.preview.length, 'host engine ramps on the remote preview');
check(s1g.mfx.length === s0.mfx.length && s1g.samp.length === s0.samp.length, 'no heavyweight path mid-scrub');
check(sent.preview.length >= 2, `volatile previews streamed (${sent.preview.length})`);
await setInput(guest, '#controller-tempo-range', 148, ['change']);
await sleep(400);
st = await hostState();
s1g = await spies();
sent = await gsent();
check(st.bpm === 148 && st.preview == null, `release commits 148 on the host (bpm ${st.bpm})`);
check(s1g.set.length === s0.set.length + 1, 'exactly one engine commit');
check(s1g.mfx.length === s0.mfx.length + 1 && s1g.samp.length === s0.samp.length + 1, 'masterFx + sampler commit once');
check(sent.commit.at(-1) === 148, 'the reliable commit carried the final value');
await sleep(300);
const gAfter = await guest.evaluate(() => ({
  text: document.querySelector('#controller-drums-sheet .tempo-pill__value')?.textContent.trim(),
  preview: globalThis.__jam?.tempoPreview,
}));
check(num(gAfter.text) === 148 && gAfter.preview == null, 'guest label settles on the echoed commit');

/* rapid scrub + commit stress: the tail must not resurrect a stale preview */
console.log('preview/commit race');
for (const v of [150, 160, 170]) {
  await setInput(guest, '#controller-tempo-range', v);
  await sleep(30);
}
await setInput(guest, '#controller-tempo-range', 170, ['change']);
await sleep(600);
st = await hostState();
check(st.bpm === 170 && st.transport === 170, `rapid scrub+commit lands 170 clean (bpm ${st.bpm}, transport ${st.transport})`);

/* ---------- Part B: pad hints ---------- */
console.log('part B — pad hints');
// Bring the host tab forward — guest focus occluded it, and occluded
// headless pages stop producing frames (screenshots/evaluates can stall).
await host.bringToFront();
// Diagnose hang: watch for context death / navigation — a callFunctionOn on a
// dead contextId hangs exactly like the stalls we've seen.
const hostCdp = await host.target().createCDPSession();
await hostCdp.send('Debugger.enable');
await hostCdp.send('Runtime.enable');
hostCdp.on('Runtime.executionContextDestroyed', (e) => console.log('  [cdp] executionContextDestroyed', JSON.stringify(e.executionContextId)));
hostCdp.on('Runtime.executionContextsCleared', () => console.log('  [cdp] executionContextsCleared'));
hostCdp.on('Runtime.executionContextCreated', (e) => console.log('  [cdp] executionContextCreated', e.context?.origin, e.context?.name));
host.on('framenavigated', (f) => console.log('  [nav] framenavigated ->', f.url()));
host.on('load', () => console.log('  [nav] load event'));

/* Runtime.evaluate on a fresh session + Input-domain clicks only — the
   puppeteer session's callFunctionOn has wedged on us here before, so Part B
   stays off it. */
const hostEval = async (fn) => {
  const src = typeof fn === 'string' ? fn : `(${fn.toString()})()`;
  const r = await hostCdp.send('Runtime.evaluate', { expression: src, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'evaluate failed');
  return r.result?.value;
};
const clickSel = async (sel) => {
  const pt = await hostEval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (!pt) throw new Error(`no element: ${sel}`);
  await host.mouse.click(pt.x, pt.y);
};
const rectOf = (sel) => hostEval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);

await clickSel('#host-pad-mode [data-padmode="sampler"]');
await sleep(250);
const smp = await hostEval(() => {
  const pad = document.getElementById('host-pad');
  const hint = document.getElementById('host-pad-hint');
  const pads = [...document.querySelectorAll('#host-sampler .sampler-pad')];
  const hintR = hint.getBoundingClientRect();
  const firstTop = Math.min(...pads.map((p) => p.getBoundingClientRect().top));
  const padRect = pads[0]?.getBoundingClientRect();
  return {
    isSampler: pad.classList.contains('is-sampler'),
    seen: pad.classList.contains('is-hint-seen'),
    opacity: getComputedStyle(hint).opacity,
    hintTop: Math.round(hintR.top),
    padTop: Math.round(pad.getBoundingClientRect().top),
    events: getComputedStyle(hint).pointerEvents,
    z: getComputedStyle(hint).zIndex,
    padY: padRect ? Math.round(padRect.y) : -1,
  };
});
console.log('  smp hint:', JSON.stringify(smp));
check(smp.isSampler, 'pad wears is-sampler in SMP');
check(smp.opacity === '1', 'SMP hint visible on first entry');
check(Number(smp.z) >= 4, `hint paints above the grid (z ${smp.z})`);
// The full-bleed grid leaves no hint lane — the pill overlays the top pads as
// a pass-through float pinned to the pad's top edge.
check(smp.hintTop - smp.padTop <= 14, `hint parked at the pad top edge (${smp.hintTop - smp.padTop}px)`);
check(smp.events === 'none', 'hint overlay never steals a pad tap');

/* zero layout shift when the hint fades */
const firstPad = await rectOf('#host-sampler .sampler-pad');
await host.mouse.click(firstPad.x + firstPad.width / 2, firstPad.y + firstPad.height / 2);
await sleep(450);
const smp2 = await hostEval(() => {
  const pad = document.getElementById('host-pad');
  const hint = document.getElementById('host-pad-hint');
  const padRect = document.querySelector('#host-sampler .sampler-pad')?.getBoundingClientRect();
  return {
    seen: pad.classList.contains('is-hint-seen'),
    opacity: getComputedStyle(hint).opacity,
    padY: padRect ? Math.round(padRect.y) : -1,
  };
});
check(smp2.seen && smp2.opacity === '0', 'first SMP tap fades the hint');
check(smp2.padY === smp.padY, `zero layout shift (pad y ${smp.padY} -> ${smp2.padY})`);

/* FX: hint back (per-mode) and parked above the lane labels */
await clickSel('#host-pad-mode [data-padmode="fx"]');
await sleep(250);
const fx = await hostEval(() => {
  const pad = document.getElementById('host-pad');
  const hint = document.getElementById('host-pad-hint');
  const padR = pad.getBoundingClientRect();
  const hintR = hint.getBoundingClientRect();
  return {
    isFx: pad.classList.contains('is-fx'),
    isSampler: pad.classList.contains('is-sampler'),
    seen: pad.classList.contains('is-hint-seen'),
    opacity: getComputedStyle(hint).opacity,
    gap: Math.round(padR.bottom - hintR.bottom),
  };
});
console.log('  fx hint:', JSON.stringify(fx));
check(fx.isFx && !fx.isSampler, 'pad wears is-fx in FX');
check(fx.opacity === '1', 'FX hint still shows — per-mode memory');
check(Math.abs(fx.gap - 82) <= 4, `hint rides above the lane labels (bottom gap ${fx.gap}px)`);
await host.screenshot({ path: `${OUT}/pad-hint-fx.png` });
const padBox = await rectOf('#host-pad');
await host.mouse.click(padBox.x + padBox.width * 0.5, padBox.y + padBox.height * 0.4);
await sleep(400);
check(await hostEval(() => document.getElementById('host-pad').classList.contains('is-hint-seen')), 'first FX touch fades its hint');

/* back to SMP — hint stays seen; Edit opens its own hint */
await clickSel('#host-pad-mode [data-padmode="sampler"]');
await sleep(250);
const smp3 = await hostEval(() => ({
  opacity: getComputedStyle(document.getElementById('host-pad-hint')).opacity,
}));
check(smp3.opacity === '0', 'SMP hint stays gone after the FX roundtrip');
await clickSel('#host-sample-edit');
await sleep(250);
const edit1 = await hostEval(() => ({
  text: document.getElementById('host-pad-hint').textContent,
  opacity: getComputedStyle(document.getElementById('host-pad-hint')).opacity,
}));
check(edit1.opacity === '1' && /edit/i.test(edit1.text), 'edit mode shows its own hint');
await host.mouse.click(firstPad.x + firstPad.width / 2, firstPad.y + firstPad.height / 2);
await sleep(400);
const edit2 = await hostEval(() => ({
  opacity: getComputedStyle(document.getElementById('host-pad-hint')).opacity,
}));
check(edit2.opacity === '0', 'first edit action fades the edit hint');
await clickSel('#host-sample-edit'); // leave edit mode
await clickSel('#host-pad-mode [data-padmode="notes"]');
await sleep(200);

/* help coverage */
await clickSel('[data-action="help"]');
await sleep(250);
const help = await hostEval(() => document.getElementById('help-body')?.textContent || '');
check(/In SMP, tap pads to play/i.test(help), 'help covers SMP taps');
check(/opens tuning/i.test(help), 'help covers SMP edit');
check(/only filters/i.test(help), 'help covers the FX filters lane');
await clickSel('#help-close');

await browser.close();
console.log(failures ? `FAILURES: ${failures}` : 'all checks passed');
process.exit(failures ? 1 : 0);
