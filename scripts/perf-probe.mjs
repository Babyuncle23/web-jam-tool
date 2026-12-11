/**
 * CPU probe for the host and controller pages.
 *
 * Drives a real Chrome renderer through CDP, plays the session for a fixed
 * window and reports the renderer task time each page burns while idle and
 * while a finger is dragging across the pad. Besides task time it now also
 * tracks WS traffic in bytes, layout/style recalcs, JS heap, long animation
 * frames and the host audio context's underrun stats.
 *
 * Flags: --mobile (controller at 390x844@3x), --guests N (extra passive
 * controllers in the same room), --sampler (4th phase: SMP pads).
 *
 * Usage: node scripts/perf-probe.mjs --url http://127.0.0.1:43117 --label after
 */

import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import puppeteer from 'puppeteer-core';

// Flags may be bare (--sampler) or carry a value (--guests 3 / --url=…).
const args = {};
{
  const tokens = process.argv.slice(2);
  for (let i = 0; i < tokens.length; i += 1) {
    const match = /^--([\w-]+)(?:=(.*))?$/.exec(tokens[i]);
    if (!match) continue;
    if (match[2] !== undefined) args[match[1]] = match[2];
    else if (tokens[i + 1] !== undefined && !tokens[i + 1].startsWith('--')) {
      args[match[1]] = tokens[i + 1];
      i += 1;
    } else args[match[1]] = 'true';
  }
}

const flag = (name) => args[name] === 'true' || args[name] === true;

const BASE_URL = args.url ?? 'http://127.0.0.1:43117';
const LABEL = args.label ?? 'run';
/** Host entry URL after the origin — '?role=host&lite=1' probes the lite rig. */
const HOST_QUERY = args.hostquery ?? '?role=host';
const CHROME =
  args.chrome ??
  (process.platform === 'win32'
    ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    : '/opt/google/chrome/chrome');
const PHASE_MS = Number(args.phase ?? 10000);
const DRAG_HZ = Number(args.dragHz ?? 120);
const OUT = args.out ?? path.join(os.tmpdir(), `perf-${LABEL}.json`);
const MOBILE = flag('mobile');
const GUESTS = Math.max(1, Number(args.guests) || 1);
const SAMPLER = flag('sampler');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Counts the work the page itself asks for, independent of CPU noise. */
function instrument() {
  window.__probe = {
    raf: 0,
    wsSend: 0,
    wsRecv: 0,
    wsBytesSend: 0,
    wsBytesRecv: 0,
    audioNodes: 0,
    loaf: { count: 0, maxMs: 0, forcedMs: 0 },
  };
  const bytes = (data) => (typeof data === 'string' ? data.length : data?.byteLength || 0);
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (callback) =>
    raf((time) => {
      window.__probe.raf += 1;
      callback(time);
    });
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function patchedSend(...rest) {
    window.__probe.wsSend += 1;
    window.__probe.wsBytesSend += bytes(rest[0]);
    return send.apply(this, rest);
  };
  const heard = (event) => {
    window.__probe.wsRecv += 1;
    window.__probe.wsBytesRecv += bytes(event.data);
  };
  const addEventListener = WebSocket.prototype.addEventListener;
  WebSocket.prototype.addEventListener = function patchedAdd(type, listener, ...rest) {
    if (type === 'message' && typeof listener === 'function') {
      return addEventListener.call(
        this,
        type,
        (event) => {
          heard(event);
          return listener(event);
        },
        ...rest,
      );
    }
    return addEventListener.call(this, type, listener, ...rest);
  };
  const onmessage = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage');
  Object.defineProperty(WebSocket.prototype, 'onmessage', {
    configurable: true,
    get() {
      return onmessage.get.call(this);
    },
    set(listener) {
      onmessage.set.call(
        this,
        typeof listener === 'function'
          ? (event) => {
              heard(event);
              return listener(event);
            }
          : listener,
      );
    },
  });

  /* Long animation frames expose forced-sync-layout cost per script. */
  try {
    if (PerformanceObserver.supportedEntryTypes?.includes('long-animation-frame')) {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          window.__probe.loaf.count += 1;
          window.__probe.loaf.maxMs = Math.max(window.__probe.loaf.maxMs, entry.duration);
          for (const script of entry.scripts ?? []) {
            window.__probe.loaf.forcedMs += script.forcedStyleAndLayoutDuration || 0;
          }
        }
      }).observe({ entryTypes: ['long-animation-frame'] });
    }
  } catch {
    // Observer support is optional — the counters just stay zero.
  }

  // Anything allocating an audio node mid-performance shows up here.
  for (const name of [
    'GainNode',
    'OscillatorNode',
    'BiquadFilterNode',
    'DelayNode',
    'ConvolverNode',
    'WaveShaperNode',
    'AudioBufferSourceNode',
    'ConstantSourceNode',
    'DynamicsCompressorNode',
  ]) {
    const Ctor = window[name];
    if (!Ctor) continue;
    window[name] = new Proxy(Ctor, {
      construct(target, ctorArgs) {
        window.__probe.audioNodes += 1;
        return Reflect.construct(target, ctorArgs);
      },
    });
  }
  const proto = window.BaseAudioContext?.prototype;
  for (const name of [
    'createGain',
    'createOscillator',
    'createBiquadFilter',
    'createDelay',
    'createConvolver',
    'createWaveShaper',
    'createBufferSource',
    'createConstantSource',
    'createDynamicsCompressor',
  ]) {
    const original = proto?.[name];
    if (!original) continue;
    proto[name] = function counted(...rest) {
      window.__probe.audioNodes += 1;
      return original.apply(this, rest);
    };
  }
}

async function metrics(page) {
  const list = await page.client.send('Performance.getMetrics');
  const byName = Object.fromEntries(list.metrics.map(({ name, value }) => [name, value]));
  const probe = await page.evaluate(() => {
    const src = window.__probe || {};
    const out = { ...src, loaf: { ...(src.loaf || {}) } };
    // maxMs is reported per phase — restart the window each sample.
    if (src.loaf) src.loaf.maxMs = 0;
    return out;
  });
  const audio = await page.evaluate(() => {
    try {
      // Tone 15's Context facade keeps the real AudioContext under
      // _nativeEventTarget; a directly-injected context is already raw.
      const wrap = globalThis.__jam?.audio?.engine?.tone?.getContext?.()?.rawContext;
      const raw =
        wrap instanceof AudioContext ? wrap : wrap?._nativeEventTarget instanceof AudioContext ? wrap._nativeEventTarget : wrap;
      if (!raw) return null;
      return {
        baseLatency: raw.baseLatency ?? null,
        quantum: raw.renderQuantumSize ?? null,
        stats: raw.playbackStats?.toJSON?.() ?? null,
      };
    } catch {
      return null;
    }
  });
  return { ...byName, ...probe, audio, wall: Date.now() };
}

function diff(before, after, name) {
  const seconds = (after.wall - before.wall) / 1000;
  const underrun = (point, key) => (point.audio?.stats ? point.audio.stats[key] || 0 : null);
  return {
    phase: name,
    from: before.wall,
    to: after.wall,
    seconds: Number(seconds.toFixed(2)),
    cpuPercent: Number((((after.TaskDuration - before.TaskDuration) / seconds) * 100).toFixed(1)),
    scriptPercent: Number((((after.ScriptDuration - before.ScriptDuration) / seconds) * 100).toFixed(1)),
    layoutPercent: Number((((after.LayoutDuration - before.LayoutDuration) / seconds) * 100).toFixed(1)),
    stylePercent: Number((((after.RecalcStyleDuration - before.RecalcStyleDuration) / seconds) * 100).toFixed(1)),
    layoutCount: (after.LayoutCount ?? 0) - (before.LayoutCount ?? 0),
    recalcStyleCount: (after.RecalcStyleCount ?? 0) - (before.RecalcStyleCount ?? 0),
    jsHeapMB: Number(((after.JSHeapUsedSize ?? 0) / 1048576).toFixed(1)),
    rafPerSecond: Number(((after.raf - before.raf) / seconds).toFixed(1)),
    wsSendPerSecond: Number(((after.wsSend - before.wsSend) / seconds).toFixed(1)),
    wsRecvPerSecond: Number(((after.wsRecv - before.wsRecv) / seconds).toFixed(1)),
    wsBytesSentPerSecond: Number(((after.wsBytesSend - before.wsBytesSend) / seconds).toFixed(0)),
    wsBytesRecvPerSecond: Number(((after.wsBytesRecv - before.wsBytesRecv) / seconds).toFixed(0)),
    loafCount: (after.loaf?.count ?? 0) - (before.loaf?.count ?? 0),
    maxLoafMs: Number((after.loaf?.maxMs ?? 0).toFixed(1)),
    forcedLayoutMs: Number(((after.loaf?.forcedMs ?? 0) - (before.loaf?.forcedMs ?? 0)).toFixed(1)),
    audioNodesCreated: after.audioNodes - before.audioNodes,
    audioUnderruns: underrun(after, 'underrunEvents') == null ? null : underrun(after, 'underrunEvents') - (underrun(before, 'underrunEvents') ?? 0),
    // AudioPlaybackStats.underrunDuration is SECONDS (spec unit — the legacy
    // ms-unit playoutStats was removed in M147).
    audioUnderrunSec: underrun(after, 'underrunDuration') == null ? null : Number((underrun(after, 'underrunDuration') - (underrun(before, 'underrunDuration') ?? 0)).toFixed(2)),
    baseLatencyMs: after.audio?.baseLatency == null ? null : Number((after.audio.baseLatency * 1000).toFixed(1)),
    quantumSize: after.audio?.quantum ?? null,
    domNodes: after.Nodes,
  };
}

/** One browser per page: a backgrounded tab gets its rAF throttled to zero. */
async function launch() {
  return puppeteer.launch({
    executablePath: CHROME,
    headless: 'shell',
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
    ],
  });
}

async function openPage(browser, url, viewport = { width: 1280, height: 800 }) {
  const page = await browser.newPage();
  await page.setViewport(viewport);
  await page.evaluateOnNewDocument(instrument);
  page.client = await page.createCDPSession();
  await page.client.send('Performance.enable');
  page.on('console', (message) => {
    if (['error', 'warning'].includes(message.type())) console.log(`  [${url} ${message.type()}] ${message.text()}`);
  });
  await page.goto(url, { waitUntil: 'networkidle2' });
  return page;
}

async function drag(page, ms, hz) {
  const box = await page.evaluate(() => {
    const rect = document.getElementById('pad').getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  });
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  const started = Date.now();
  const step = 1000 / hz;
  let i = 0;
  while (Date.now() - started < ms) {
    const t = (Date.now() - started) / 1000;
    const x = cx + Math.sin(t * 2) * (box.width * 0.35);
    const y = cy + Math.cos(t * 1.4) * (box.height * 0.35);
    await page.mouse.move(x, y);
    i += 1;
    const drift = started + i * step - Date.now();
    if (drift > 0) await sleep(drift);
  }
  await page.mouse.up();
  return i;
}

const hostBrowser = await launch();
const host = await openPage(hostBrowser, `${BASE_URL}/${HOST_QUERY}`);
await host.waitForSelector('#splash-start');
await host.evaluate(() => document.getElementById('splash-start').click());
await host.waitForFunction(() => document.getElementById('host-audio-status').dataset.state === 'online');
await host.evaluate(() => document.getElementById('btn-transport').click());
const code = await host.$eval('#host-code', (node) => node.textContent.trim());

/* Controller 0 does the gestures; guests 1..N just hold the room open — the
   host fans host:state/host:pulse out to them, which is what the --guests
   run is measuring. */
const controllerViewport = MOBILE ? { width: 390, height: 844, deviceScaleFactor: 3 } : { width: 1280, height: 800 };
const controllers = [];
for (let i = 0; i < GUESTS; i += 1) {
  const browser = await launch();
  const page = await openPage(browser, `${BASE_URL}/?role=controller&code=${code}`, controllerViewport);
  await page.waitForFunction(() => document.getElementById('controller-status').dataset.state === 'online');
  controllers.push({ browser, page });
}
const controller = controllers[0].page;
await sleep(1500);

const report = {
  label: LABEL,
  url: BASE_URL,
  code,
  guests: GUESTS,
  browserPids: { host: hostBrowser.process().pid, controllers: controllers.map(({ browser }) => browser.process().pid) },
  phases: { host: [], controller: [], guests: [] },
};

async function snapshot() {
  return {
    host: await metrics(host),
    controllers: await Promise.all(controllers.map(({ page }) => metrics(page))),
  };
}

function pushDiffs(before, after, name) {
  report.phases.host.push(diff(before.host, after.host, name));
  report.phases.controller.push(diff(before.controllers[0], after.controllers[0], name));
  for (let i = 1; i < after.controllers.length; i += 1) {
    const list = (report.phases.guests[i - 1] ??= []);
    list.push(diff(before.controllers[i], after.controllers[i], name));
  }
}

let before = await snapshot();
await sleep(PHASE_MS);
let after = await snapshot();
pushDiffs(before, after, 'idle');

// Load scenario mirrors jam-scenario: the host notes sheet stays open while
// the guest arms Rec, slides across the pad, then switches the pad to FX.
await host.waitForFunction(() => !document.getElementById('btn-notes').disabled);
await host.evaluate(() => document.getElementById('btn-notes').click());
await host.waitForFunction(() => !document.getElementById('host-notes-sheet').hidden);
await controller.waitForFunction(() => !document.getElementById('controller-loop').disabled);
await controller.evaluate(() => document.getElementById('controller-loop').click());

before = await snapshot();
const moves = await drag(controller, PHASE_MS, DRAG_HZ);
after = await snapshot();
report.dispatchedMoves = moves;
pushDiffs(before, after, 'rec-drag');

await controller.evaluate(() => document.querySelector('#controller-pad-mode [data-padmode="fx"]').click());
before = await snapshot();
const fxMoves = await drag(controller, PHASE_MS, DRAG_HZ);
after = await snapshot();
report.dispatchedFxMoves = fxMoves;
pushDiffs(before, after, 'fxpad');

if (SAMPLER) {
  // Phase 4: SMP mode — hold the synced BEAT loop and tap one-shot pads.
  await controller.evaluate(() => document.querySelector('#controller-pad-mode [data-padmode="sampler"]').click());
  await controller.waitForFunction(() => !document.getElementById('controller-sampler').hidden);
  const pads = await controller.evaluate(() => {
    const centers = {};
    for (const pad of document.querySelectorAll('#controller-sampler .sampler-pad[data-sample]')) {
      const rect = pad.getBoundingClientRect();
      centers[pad.dataset.sample] = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }
    return centers;
  });
  before = await snapshot();
  // The gate pad is held by a synthetic pointer that stays down all phase —
  // one pointer per pad, so the mouse stays free for the one-shot taps.
  await controller.evaluate(() => {
    document
      .querySelector('#controller-sampler .sampler-pad[data-sample="boombap"]')
      ?.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 902, bubbles: true, button: 0 }));
  });
  const oneshots = ['vineboom', 'bark', 'bonk', 'meow', 'fah', 'brah', 'animewow', 'peanut'].filter((id) => pads[id]);
  const started = Date.now();
  let taps = 0;
  while (Date.now() - started < PHASE_MS - 400) {
    const pad = pads[oneshots[taps % oneshots.length]];
    if (pad) await controller.mouse.click(pad.x, pad.y);
    taps += 1;
    await sleep(280);
  }
  await controller.evaluate(() => {
    document
      .querySelector('#controller-sampler .sampler-pad[data-sample="boombap"]')
      ?.dispatchEvent(new PointerEvent('pointerup', { pointerId: 902, bubbles: true }));
    document.querySelector('#controller-pad-mode [data-padmode="notes"]').click();
  });
  after = await snapshot();
  report.dispatchedSampleTaps = taps;
  pushDiffs(before, after, 'sampler');
}

await controller.evaluate(() => {
  document.querySelector('#controller-pad-mode [data-padmode="notes"]').click();
  document.getElementById('controller-loop').click();
});
await host.evaluate(() => document.getElementById('host-notes-close').click());

report.hostTouchLogEntries = await host.$$eval('#host-log li', (nodes) => nodes.length);

writeFileSync(OUT, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
await hostBrowser.close();
await Promise.all(controllers.map(({ browser }) => browser.close()));
