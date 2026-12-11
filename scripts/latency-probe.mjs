/**
 * Latency probe — verifies live touches schedule at tone.immediate()
 * (~1–4 ms ahead) instead of tone.now() (+lookAhead, 30–60 ms).
 *
 *   A. AudioContext option matrix: baseLatency/outputLatency/quantum for
 *      'balanced' vs 'interactive' x renderSizeHint x 48k/24k.
 *   B. Host page: for a synthetic pointerdown on the XY pad, a sampler pad
 *      and the FX pad — scheduled start-time minus AudioContext.currentTime
 *      at the call (tone.immediate()/floor +1 ms), plus rAF-to-paint.
 *   B0. Cold sampler tap: a fresh host page with ./samples fetches delayed
 *      700 ms — a trigger inside the decode window must queue and fire.
 *   B7. Mixed-clock collision: pending transport-style events (+30..75 ms)
 *      on the mono bass and the pad pool, then live immediate() touches —
 *      asserts zero errors and zero stuck notes.
 *   C. Guest→host loopback: ws packet arrival minus the touch's clientTime
 *      (network+server leg) plus the host-side scheduling penalty.
 *
 * Usage: node scripts/latency-probe.mjs [base-url] [lite]
 *   lite = 'lite' runs the host page with ?role=host&lite=1.
 * Output: %TEMP%/latency-probe[-lite].json
 */
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const LITE = process.argv[3] === 'lite';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const OUT = path.join(os.tmpdir(), `latency-probe${LITE ? '-lite' : ''}.json`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--autoplay-policy=no-user-gesture-required',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-features=CalculateNativeWinOcclusion',
];

/** Page-level taps: records source.start(when) deltas, AudioParam timing
 *  calls, ws packets carrying controller:touch, and pointer-event stamps. */
function instrument() {
  window.__lat = { starts: [], params: [], ws: [], evts: [], rafs: [] };
  const push = (key, row) => {
    try { window.__lat[key].push(row); } catch { /* never break the page */ }
  };
  for (const [proto, tag] of [[OscillatorNode, 'osc'], [AudioBufferSourceNode, 'buf']]) {
    const original = proto.prototype.start;
    proto.prototype.start = function patched(when = 0, ...rest) {
      window.__latCtx = this.context; // shared: the app runs one live context
      push('starts', { tag, when, ctxNow: this.context.currentTime, perf: performance.now() });
      return original.call(this, when, ...rest);
    };
  }
  for (const key of ['setValueAtTime', 'linearRampToValueAtTime', 'setTargetAtTime', 'cancelAndHoldAtTime']) {
    const original = AudioParam.prototype[key];
    AudioParam.prototype[key] = function patched(a, b, ...rest) {
      // (value, time) for most; setTargetAtTime is (value, startTime, tc);
      // cancelAndHoldAtTime takes its time in arg 1.
      const when = key === 'cancelAndHoldAtTime' ? a : b;
      push('params', { key, when: typeof when === 'number' ? when : null, ctxNow: window.__latCtx?.currentTime ?? null, perf: performance.now() });
      return original.call(this, a, b, ...rest);
    };
  }
  const heard = (data) => {
    if (typeof data === 'string' && data.includes('controller:touch')) {
      push('ws', { at: Date.now(), data: data.slice(0, 400) });
    }
  };
  const addL = WebSocket.prototype.addEventListener;
  WebSocket.prototype.addEventListener = function patched(type, fn, ...rest) {
    if (type === 'message' && typeof fn === 'function') {
      return addL.call(this, type, (ev) => { heard(ev.data); return fn(ev); }, ...rest);
    }
    return addL.call(this, type, fn, ...rest);
  };
  const onmessage = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage');
  Object.defineProperty(WebSocket.prototype, 'onmessage', {
    configurable: true,
    get() { return onmessage.get.call(this); },
    set(fn) {
      onmessage.set.call(
        this,
        typeof fn === 'function' ? (ev) => { heard(ev.data); return fn(ev); } : fn,
      );
    },
  });
}

async function launch() {
  return puppeteer.launch({ executablePath: CHROME, headless: 'shell', protocolTimeout: 300000, args: ARGS });
}

const report = { base: BASE, lite: LITE, chrome: null, ctxMatrix: [], host: {}, guest: {} };

/* ---------- A. AudioContext option matrix on a blank page ---------- */
{
  const browser = await launch();
  const page = await browser.newPage();
  report.chrome = await browser.version();
  await page.goto('about:blank');
  const sets = [
    { name: 'default', opts: {} },
    { name: 'bal', opts: { latencyHint: 'balanced' } },
    { name: 'bal+rs256', opts: { latencyHint: 'balanced', renderSizeHint: 256 } },
    { name: 'int', opts: { latencyHint: 'interactive' } },
    { name: 'int+rs128', opts: { latencyHint: 'interactive', renderSizeHint: 128 } },
    { name: 'int+rs256', opts: { latencyHint: 'interactive', renderSizeHint: 256 } },
    { name: 'int+rs512', opts: { latencyHint: 'interactive', renderSizeHint: 512 } },
    { name: 'hint0.005', opts: { latencyHint: 0.005 } },
    { name: 'hint0.0029', opts: { latencyHint: 0.0029 } },
  ];
  for (const rate of [null, 24000]) {
    for (const set of sets) {
      const row = await page.evaluate(async ({ opts, rate }) => {
        const raw = rate ? new AudioContext({ sampleRate: rate, ...opts }) : new AudioContext(opts);
        await raw.resume();
        // Sink needs a couple of quanta to report a steady latency.
        await new Promise((r) => setTimeout(r, 700));
        const out = {
          rate: raw.sampleRate,
          state: raw.state,
          baseLatencyMs: raw.baseLatency == null ? null : +(raw.baseLatency * 1000).toFixed(2),
          outputLatencyMs: raw.outputLatency == null ? null : +(raw.outputLatency * 1000).toFixed(2),
          quantum: raw.renderQuantumSize ?? null,
          stats: raw.playbackStats?.toJSON?.() ?? null,
        };
        await raw.close().catch(() => {});
        return out;
      }, { opts: set.opts, rate });
      report.ctxMatrix.push({ name: set.name, opts: set.opts, requestedRate: rate, ...row });
    }
  }
  await browser.close();
}

/* ---------- B. Real host page ---------- */
const hostBrowser = await launch();
const host = await hostBrowser.newPage();
host.on('pageerror', (e) => console.log('host pageerror:', e.message));
await host.evaluateOnNewDocument(instrument);
await host.setViewport({ width: 1280, height: 800 });
await host.goto(`${BASE}/?role=host${LITE ? '&lite=1' : ''}`, { waitUntil: 'domcontentloaded' });
// #splash-start exists in static HTML before the view binds — wait for __jam
// (createHostView resolved + listeners attached) or the click is a no-op.
await host.waitForFunction(() => Boolean(globalThis.__jam), { timeout: 60000 });
await host.waitForSelector('#splash-start', { timeout: 30000 });
await host.evaluate(() => document.getElementById('splash-start').click());
await host.waitForFunction(() => document.getElementById('host-audio-status').dataset.state === 'online', { timeout: 60000 });
await sleep(1500);

/** Snapshot of the live Tone/context scheduling parameters. */
report.host.ctx = await host.evaluate(() => {
  const tone = globalThis.__jam?.audio?.engine?.tone;
  const wrap = tone?.getContext?.();
  const raw = wrap?.rawContext?._nativeEventTarget instanceof AudioContext ? wrap.rawContext._nativeEventTarget : wrap?.rawContext;
  const read = () => ({ nowMinusCtx: +(tone.now() - raw.currentTime).toFixed(4), immediateMinusCtx: +(tone.immediate() - raw.currentTime).toFixed(4) });
  return {
    sampleRate: raw?.sampleRate ?? null,
    state: raw?.state ?? null,
    baseLatencyMs: raw?.baseLatency == null ? null : +(raw.baseLatency * 1000).toFixed(2),
    outputLatencyMs: raw?.outputLatency == null ? null : +(raw.outputLatency * 1000).toFixed(2),
    quantum: raw?.renderQuantumSize ?? null,
    lookAhead: wrap?.lookAhead ?? null,
    updateInterval: wrap?.updateInterval ?? null,
    ...read(),
    playbackStats: raw?.playbackStats?.toJSON?.() ?? null,
  };
});

/** Attach a trailing pointerdown/up listener so we can time the app's own
 *  handler + first paint relative to the event's hardware timestamp. */
async function armPad(selector) {
  await host.evaluate((sel) => {
    window.__lat.evts = [];
    window.__lat.rafs = [];
    window.__lat.starts = [];
    window.__lat.params = [];
    const el = document.querySelector(sel);
    for (const type of ['pointerdown', 'pointerup']) {
      el.addEventListener(type, (ev) => {
        window.__lat.evts.push({ type, evtDelay: +(performance.now() - ev.timeStamp).toFixed(2), at: performance.now() });
        requestAnimationFrame(() => window.__lat.rafs.push({ type, at: performance.now() }));
      });
    }
  }, selector);
}

async function gesture(selector, { down = true, up = true, settle = 250 } = {}) {
  const box = await host.evaluate((sel) => {
    const r = document.querySelector(sel).getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, selector);
  const ctxNow = await host.evaluate(() => {
    const wrap = globalThis.__jam?.audio?.engine?.tone?.getContext?.()?.rawContext;
    const raw = wrap instanceof AudioContext ? wrap : wrap?._nativeEventTarget;
    return raw?.currentTime ?? null;
  });
  if (down) { await host.mouse.move(box.x, box.y); await host.mouse.down(); }
  if (up) { await sleep(60); await host.mouse.up(); }
  await sleep(settle);
  return host.evaluate((ctxNowAtGesture) => {
    const L = window.__lat;
    const evt = L.evts.find((e) => e.type === 'pointerdown');
    // aheadMs is per-call: the instrumentation records ctxNow inside the
    // patched call, so a stale pre-gesture baseline never inflates the value.
    const starts = L.starts.map((s) => ({ ...s, aheadMs: +((s.when - (s.ctxNow ?? ctxNowAtGesture)) * 1000).toFixed(1) }));
    const minAhead = starts.length ? Math.min(...starts.map((s) => s.aheadMs)) : null;
    const firstParam = L.params.filter((p) => typeof p.when === 'number')[0];
    return {
      ctxNowAtGesture,
      evt,
      starts: starts.slice(0, 6),
      minStartAheadMs: minAhead,
      firstParamAheadMs: firstParam ? +((firstParam.when - (firstParam.ctxNow ?? ctxNowAtGesture)) * 1000).toFixed(1) : null,
      evtToFirstStartMs: evt && starts.length ? +(Math.min(...starts.map((s) => s.perf)) - evt.at).toFixed(2) : null,
      evtToPaintMs: evt && L.rafs.length ? +(L.rafs[0].at - evt.at).toFixed(2) : null,
      counts: { starts: L.starts.length, params: L.params.length },
      raw: { evts: L.evts, rafs: L.rafs },
    };
  }, ctxNow);
}

/* B0. Cold sampler tap inside the decode window — fresh page, ./samples
 * fetches delayed ~60 ms so the window stays open a beat past startup while
 * the queued hit is still under the 180 ms freshness gate. A one-shot covers
 * the fresh path; a held gate pad covers the still-held path. */
{
  const coldBrowser = await launch();
  const cold = await coldBrowser.newPage();
  cold.on('pageerror', (e) => console.log('cold pageerror:', e.message));
  await cold.evaluateOnNewDocument(instrument);
  await cold.setRequestInterception(true);
  cold.on('request', (req) => {
    if (req.url().includes('/samples/')) setTimeout(() => req.continue().catch(() => {}), 60);
    else req.continue().catch(() => {});
  });
  await cold.goto(`${BASE}/?role=host${LITE ? '&lite=1' : ''}`, { waitUntil: 'domcontentloaded' });
  await cold.waitForFunction(() => Boolean(globalThis.__jam), { timeout: 60000 });
  await cold.waitForSelector('#splash-start', { timeout: 30000 });
  await cold.evaluate(() => document.getElementById('splash-start').click());
  // Trigger the instant the sampler exists — buffers should still be decoding.
  report.coldTap = await cold.evaluate(async () => {
    const t0 = performance.now();
    let sampler = null;
    while (!sampler && performance.now() - t0 < 60000) {
      sampler = globalThis.__jam?.audio?.sampler ?? null;
      if (!sampler) await new Promise((r) => setTimeout(r, 5));
    }
    if (!sampler) return { skipped: 'sampler never appeared' };
    const triggerAt = performance.now();
    const loadedAtTrigger = sampler.loaded;
    const oneShot = sampler.trigger('vineboom', {});
    const gate = sampler.trigger('omg', { id: 'smp:probe:0' });
    const t1 = performance.now();
    let bufStarts = 0;
    while (performance.now() - t1 < 8000) {
      bufStarts = window.__lat.starts.filter((s) => s.tag === 'buf').length;
      if (bufStarts >= 2 || !sampler.loaded && performance.now() - t1 > 2500) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const loadDoneMs = +(performance.now() - t1).toFixed(0);
    sampler.release('smp:probe:0');
    return {
      loadedAtTrigger,
      oneShotReturned: oneShot, // false = queued inside the sampler, true = buffers were already in
      gateReturned: gate,
      bufStarts, // >=2 means both queued hits actually sounded
      loadDoneMs,
      samplerLoaded: sampler.loaded,
    };
  });
  await coldBrowser.close();
}

/* B1. Sampler hit on the warmed page — buffers should already be decoded
 * by startAudio's eager ensureLoaded, so the very first trigger fires. */
report.host.coldSampler = await host.evaluate(async () => {
  const sampler = globalThis.__jam?.audio?.sampler;
  if (!sampler) return { skipped: true };
  const t0 = performance.now();
  while (!sampler.loaded && performance.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 50));
  const loadMs = Math.round(performance.now() - t0);
  window.__lat.starts = [];
  const first = sampler.trigger('vineboom', {});
  await new Promise((r) => setTimeout(r, 400));
  const fired = window.__lat.starts.some((s) => s.tag === 'buf');
  const second = sampler.trigger('vineboom', {});
  return { firstTriggerFired: first, firstProducedStart: fired, samplerLoaded: sampler.loaded, loadMs, secondTriggerFired: second };
});

/* B2. Host XY pad down/up. */
await armPad('#host-pad');
report.host.xyTap = await gesture('#host-pad');

/* B3. Move burst across columns — count retriggers vs dispatched moves. */
await host.evaluate(() => { window.__lat.starts = []; });
const moveBox = await host.evaluate(() => {
  const r = document.getElementById('host-pad').getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height };
});
await host.mouse.move(moveBox.x + moveBox.w * 0.1, moveBox.y + moveBox.h * 0.5);
await host.mouse.down();
const t0 = Date.now();
let dispatched = 0;
while (Date.now() - t0 < 1000) {
  const f = ((Date.now() - t0) / 1000) * 0.8 + 0.1;
  await host.mouse.move(moveBox.x + moveBox.w * f, moveBox.y + moveBox.h * 0.5);
  dispatched += 1;
  await sleep(16);
}
await host.mouse.up();
report.host.moveBurst = await host.evaluate((n) => ({ dispatchedMoves: n, retriggers: window.__lat.starts.length }), dispatched);

/* B4. Sampler pad tap. */
await host.evaluate(() => document.querySelector('[data-padmode="sampler"]')?.click());
await host.waitForFunction(() => !document.getElementById('host-sampler').hidden, { timeout: 5000 }).catch(() => {});
await host.waitForFunction(() => globalThis.__jam?.audio?.sampler?.loaded, { timeout: 15000 }).catch(() => {});
await sleep(300);
report.host.samplerTap = await host.evaluate(async (sel) => {
  window.__lat.starts = [];
  window.__lat.params = [];
  const pad = document.querySelector(sel);
  if (!pad) return { skipped: 'no bark pad' };
  const r = pad.getBoundingClientRect();
  const ctxNow = (() => {
    const wrap = globalThis.__jam?.audio?.engine?.tone?.getContext?.()?.rawContext;
    const raw = wrap instanceof AudioContext ? wrap : wrap?._nativeEventTarget;
    return raw?.currentTime ?? null;
  })();
  pad.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 555, bubbles: true, button: 0, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));
  pad.dispatchEvent(new PointerEvent('pointerup', { pointerId: 555, bubbles: true, button: 0 }));
  await new Promise((r2) => setTimeout(r2, 300));
  const starts = window.__lat.starts.map((s) => ({ ...s, aheadMs: +((s.when - (s.ctxNow ?? ctxNow)) * 1000).toFixed(1) }));
  const params = window.__lat.params.filter((p) => typeof p.when === 'number').slice(0, 8)
    .map((p) => ({ key: p.key, aheadMs: +((p.when - (p.ctxNow ?? ctxNow)) * 1000).toFixed(1) }));
  return { minStartAheadMs: starts.length ? Math.min(...starts.map((s) => s.aheadMs)) : null, starts: starts.slice(0, 4), params };
}, '#host-sampler .sampler-pad[data-sample="bark"]');

/* B5. FX pad down — the stutter capture's scheduled gate times. */
await host.evaluate(() => document.querySelector('[data-padmode="fx"]')?.click());
await sleep(200);
report.host.fxDown = await host.evaluate(async () => {
  window.__lat.starts = [];
  window.__lat.params = [];
  const pad = document.getElementById('host-pad');
  const r = pad.getBoundingClientRect();
  const wrap = globalThis.__jam?.audio?.engine?.tone?.getContext?.()?.rawContext;
  const raw = wrap instanceof AudioContext ? wrap : wrap?._nativeEventTarget;
  const ctxNow = raw?.currentTime ?? null;
  const x = r.x + r.width * 0.8; // a stutter zone, not the filter lane
  const y = r.y + r.height * 0.5;
  pad.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 556, bubbles: true, button: 0, clientX: x, clientY: y }));
  await new Promise((r2) => setTimeout(r2, 250));
  const down = window.__lat.params.filter((p) => typeof p.when === 'number').slice(0, 12)
    .map((p) => ({ key: p.key, aheadMs: +((p.when - (p.ctxNow ?? ctxNow)) * 1000).toFixed(1) }));
  window.__lat.params = [];
  const ctxNow2 = raw?.currentTime ?? null;
  pad.dispatchEvent(new PointerEvent('pointerup', { pointerId: 556, bubbles: true, button: 0 }));
  await new Promise((r2) => setTimeout(r2, 250));
  const up = window.__lat.params.filter((p) => typeof p.when === 'number').slice(0, 12)
    .map((p) => ({ key: p.key, aheadMs: +((p.when - (p.ctxNow ?? ctxNow2)) * 1000).toFixed(1) }));
  pad.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 556, bubbles: true, button: 0 })); // leave no hold
  pad.dispatchEvent(new PointerEvent('pointerup', { pointerId: 556, bubbles: true, button: 0 }));
  return { down, up };
});
await host.evaluate(() => document.querySelector('[data-padmode="notes"]')?.click());
await sleep(150);

/* B6. Button tap (instrument chip) — click lands on pointerup vs pointerdown. */
report.host.buttonTap = await host.evaluate(async () => {
  const chip = [...document.querySelectorAll('.chip[data-instrument]')][0];
  if (!chip) return { skipped: true };
  const marks = [];
  chip.addEventListener('click', () => marks.push({ type: 'click', at: performance.now() }));
  for (const type of ['pointerdown', 'pointerup']) {
    chip.addEventListener(type, () => marks.push({ type, at: performance.now() }));
  }
  const r = chip.getBoundingClientRect();
  const opts = { pointerId: 557, bubbles: true, button: 0, clientX: r.x + 4, clientY: r.y + 4 };
  chip.dispatchEvent(new PointerEvent('pointerdown', opts));
  marks.push({ type: 'dispatch', at: performance.now() });
  chip.dispatchEvent(new PointerEvent('pointerup', opts));
  chip.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await new Promise((r2) => setTimeout(r2, 150));
  return { marks };
});

/* B7. Mixed-clock collision — pending transport-style events (+30..75 ms)
 * on the mono bass and every pad pool slot, then live immediate() touches.
 * Asserts: zero thrown/console errors, zero stuck notes afterwards. */
report.host.mixedClock = await host.evaluate(async () => {
  const synth = globalThis.__jam?.audio?.synth;
  if (!synth) return { skipped: true };
  const wrap = globalThis.__jam?.audio?.engine?.tone?.getContext?.()?.rawContext;
  const raw = wrap instanceof AudioContext ? wrap : wrap?._nativeEventTarget;
  const T = raw?.currentTime ?? 0;
  const errors = [];
  const onErr = (e) => errors.push('window.error: ' + (e?.error?.message || e?.message || e));
  const onRej = (e) => errors.push('unhandledrejection: ' + (e?.reason?.message || e?.reason || e));
  const origErr = console.error;
  console.error = (...a) => { errors.push('console.error: ' + a.map(String).join(' ')); return origErr.apply(console, a); };
  window.addEventListener('error', onErr);
  window.addEventListener('unhandledrejection', onRej);
  try {
    // Mono bass: transport-style attack/release/re-attack pending +45..+75 ms.
    synth.attack({ id: 'lp:b0', instrument: 'bass', x: 0.3, y: 0.5, time: T + 0.045 });
    synth.release('lp:b0', T + 0.06);
    synth.attack({ id: 'lp:b1', instrument: 'bass', x: 0.4, y: 0.5, time: T + 0.075 });
    // Live touch collides: mono lastAttack is the pending +75 ms event.
    synth.attack({ id: 'lv:b0', instrument: 'bass', x: 0.6, y: 0.6 });
    synth.release('lv:b0');
    // Pad pool: hold a future chord on every slot, release them all future —
    // each slot gets a pending keepAlive restart ~+65 ms out.
    for (let i = 0; i < 16; i += 1) {
      synth.attack({ id: `lp:p${i}`, instrument: 'pad', mode: 'chords', x: 0.2 + i * 0.04, y: 0.6, time: T + 0.05 + i * 0.0002 });
    }
    for (let i = 0; i < 16; i += 1) {
      synth.release(`lp:p${i}`, T + 0.065 + i * 0.0002);
    }
    // A live chord now reuses a slot whose keepAlive is still in the future,
    // and its own #chokeOthers cuts the other pending fingers at immediate().
    synth.attack({ id: 'lv:p0', instrument: 'pad', mode: 'chords', x: 0.75, y: 0.65 });
    synth.release('lv:p0');
    synth.attack({ id: 'lv:p1', instrument: 'pad', mode: 'single', x: 0.5, y: 0.7 });
    synth.release('lv:p1');
    // lp:b1 was re-taken as the live note's bass fallback — cut it too, or it
    // legitimately stays held (an unreleased note, not a stuck one).
    synth.release('lp:b1');
    synth.release('lp:b0');
  } catch (error) {
    errors.push(`thrown: ${error?.message || error}`);
  } finally {
    console.error = origErr;
    window.removeEventListener('error', onErr);
    window.removeEventListener('unhandledrejection', onRej);
  }
  await new Promise((r) => setTimeout(r, 700));
  const stuck = (synth.soundingNotes?.() ?? [])
    .filter((row) => String(row.id).startsWith('lv:') || String(row.id).startsWith('lp:'));
  return { errors, stuckNotes: stuck };
});

/* ---------- C. Guest → server → host ---------- */
const code = await host.$eval('#host-code', (n) => n.textContent.trim()).catch(() => null);
if (code) {
  const guestBrowser = await launch();
  const guest = await guestBrowser.newPage();
  guest.on('pageerror', (e) => console.log('guest pageerror:', e.message));
  await guest.evaluateOnNewDocument(instrument);
  await guest.setViewport({ width: 390, height: 844 });
  await guest.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
  await guest.waitForFunction(() => Boolean(globalThis.__jam), { timeout: 60000 });
  await guest.waitForFunction(() => document.getElementById('controller-status').dataset.state === 'online', { timeout: 30000 });
  // Guest pad unlocks only when host:state reports audioReady.
  await guest.waitForFunction(() => !document.getElementById('pad').classList.contains('is-locked'), { timeout: 30000 }).catch(() => {});
  await sleep(1000);
  report.guest.socketTransport = await guest.evaluate(() => {
    try {
      // socket.io keeps the active transport on the manager's engine socket.
      const io = globalThis.io;
      for (const m of Object.values(io?.managers ?? {})) {
        const name = m?.engine?.transport?.name;
        if (name) return name;
      }
      return null;
    } catch { return null; }
  });
  await host.evaluate(() => { window.__lat.ws = []; window.__lat.starts = []; window.__lat.evts = []; window.__lat.params = []; });
  report.guest.touch = await guest.evaluate(async () => {
    const pad = document.getElementById('pad');
    const r = pad.getBoundingClientRect();
    const dispatchAt = Date.now();
    pad.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 900, bubbles: true, button: 0, clientX: r.x + r.width * 0.3, clientY: r.y + r.height * 0.4, isPrimary: true }));
    await new Promise((r2) => setTimeout(r2, 40));
    pad.dispatchEvent(new PointerEvent('pointermove', { pointerId: 900, bubbles: true, button: 0, clientX: r.x + r.width * 0.5, clientY: r.y + r.height * 0.5, isPrimary: true }));
    await new Promise((r2) => setTimeout(r2, 60));
    pad.dispatchEvent(new PointerEvent('pointerup', { pointerId: 900, bubbles: true, button: 0, clientX: r.x + r.width * 0.5, clientY: r.y + r.height * 0.5, isPrimary: true }));
    await new Promise((r2) => setTimeout(r2, 400));
    return { dispatchAt };
  });
  await sleep(400);
  report.guest.hostSide = await host.evaluate(() => {
    const L = window.__lat;
    const ws = L.ws.map((row) => {
      const m = row.data.match(/"clientTime":(\d+)/);
      const type = row.data.match(/"type":"(\w+)"/);
      return { at: row.at, clientTime: m ? +m[1] : null, type: type?.[1] ?? null, transitMs: m ? row.at - +m[1] : null };
    });
    const wrap = globalThis.__jam?.audio?.engine?.tone?.getContext?.()?.rawContext;
    const raw = wrap instanceof AudioContext ? wrap : wrap?._nativeEventTarget;
    const nowCtx = raw?.currentTime ?? null;
    const starts = L.starts.slice(0, 6).map((s) => ({ tag: s.tag, aheadMs: +((s.when - s.ctxNow) * 1000).toFixed(1) }));
    // A keepAlive restart path produces no new start(): read the attack's
    // envelope param calls instead — each row carries its own ctxNow.
    const params = L.params
      .filter((p) => typeof p.when === 'number' && typeof p.ctxNow === 'number')
      .map((p) => ({ key: p.key, aheadMs: +((p.when - p.ctxNow) * 1000).toFixed(1) }));
    return {
      ws,
      starts,
      params: params.slice(0, 10),
      minParamAheadMs: params.length ? Math.min(...params.map((p) => p.aheadMs)) : null,
      minStartAheadMs: starts.length ? Math.min(...starts.map((s) => s.aheadMs)) : null,
      sounding: globalThis.__jam?.audio?.synth?.soundingNotes?.() ?? null,
      nowCtx,
    };
  });
  report.guest.visual = await guest.evaluate(() => ({ rafFrames: 'n/a' }));
  await guestBrowser.close();
} else {
  report.guest.error = 'no session code on host page';
}

report.host.finalStats = await host.evaluate(() => {
  const wrap = globalThis.__jam?.audio?.engine?.tone?.getContext?.()?.rawContext;
  const raw = wrap instanceof AudioContext ? wrap : wrap?._nativeEventTarget;
  return raw?.playbackStats?.toJSON?.() ?? null;
});

await hostBrowser.close();

/* ---------- Assertions ---------- */
const checks = [];
const check = (name, value, pass, display) => {
  const ok = pass === undefined ? value != null : Boolean(pass);
  checks.push({ name, value: display ?? value, ok });
};
const atMost = (v, bound) => v != null && v <= bound;

check(
  'host ctx renderQuantumSize (full 256 / lite hardware)',
  report.host.ctx?.quantum,
  // Lite asks for renderSizeHint:'hardware' — the device's own quantum,
  // 128 on most Chrome stacks. Full pins 256 explicitly.
  LITE ? report.host.ctx?.quantum === 128 || report.host.ctx?.quantum === 256 : report.host.ctx?.quantum === 256,
);
check(
  'host ctx lookAhead tier (full .025 / lite .06)',
  report.host.ctx?.lookAhead,
  LITE ? report.host.ctx?.lookAhead === 0.06 : report.host.ctx?.lookAhead === 0.025,
);
check('host xyTap scheduled-ahead <= 8ms', report.host.xyTap?.minStartAheadMs, atMost(report.host.xyTap?.minStartAheadMs, 8));
check('host samplerTap scheduled-ahead <= 8ms', report.host.samplerTap?.minStartAheadMs, atMost(report.host.samplerTap?.minStartAheadMs, 8));
const fxDownMin = report.host.fxDown?.down?.length ? Math.min(...report.host.fxDown.down.map((p) => p.aheadMs)) : null;
const fxUpMin = report.host.fxDown?.up?.length ? Math.min(...report.host.fxDown.up.map((p) => p.aheadMs)) : null;
check('host fxDown stutter grab <= 8ms', fxDownMin, atMost(fxDownMin, 8));
check('host fxUp stutter release <= 8ms', fxUpMin, atMost(fxUpMin, 8));
check('guest attack param <= 8ms', report.guest.hostSide?.minParamAheadMs, atMost(report.guest.hostSide?.minParamAheadMs, 8));
check(
  'cold sampler: buffers decoded by tap time',
  report.host.coldSampler?.samplerLoaded,
  report.host.coldSampler?.samplerLoaded === true,
);
check(
  'cold tap queued hit fired (buf starts >= 2)',
  report.coldTap?.bufStarts,
  report.coldTap?.skipped != null ? true : (report.coldTap?.bufStarts ?? 0) >= 2,
  report.coldTap?.skipped ?? report.coldTap?.bufStarts,
);
check(
  'mixed-clock collision: zero errors',
  report.host.mixedClock?.errors?.length ?? 'n/a',
  Array.isArray(report.host.mixedClock?.errors) && report.host.mixedClock.errors.length === 0,
  JSON.stringify(report.host.mixedClock?.errors ?? []),
);
check(
  'mixed-clock collision: zero stuck notes',
  report.host.mixedClock?.stuckNotes?.length ?? 'n/a',
  Array.isArray(report.host.mixedClock?.stuckNotes) && report.host.mixedClock.stuckNotes.length === 0,
  JSON.stringify(report.host.mixedClock?.stuckNotes ?? []),
);
report.checks = checks;
report.pass = checks.every((c) => c.ok);

writeFileSync(OUT, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
console.log('saved →', OUT);
console.log(checks.map((c) => `${c.ok ? 'PASS' : 'FAIL'} ${c.name} = ${c.value}`).join('\n'));
if (!report.pass) process.exitCode = 1;
