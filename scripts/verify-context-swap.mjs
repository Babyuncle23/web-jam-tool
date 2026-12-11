/**
 * Lite↔full context swap on a single tab: entering lite installs the pooled
 * lean context (device rate, ~14 ms hint, hardware quanta), entering full
 * afterwards must land on a DIFFERENT managed context while the lite one
 * parks (suspend), and re-entering lite must reuse the pooled context —
 * contexts must not multiply and the left context must not keep rendering
 * (a zombie graph would bill the render thread while reporting healthy).
 * Run: node scripts/verify-context-swap.mjs [baseUrl]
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

async function waitForAudio(page) {
  await page.click('#splash-start');
  await pollExpr(page, '({ ok: Boolean(globalThis.__jam && globalThis.__jam.audio) })');
}

async function audioInfo(page) {
  return page.evaluate(`({
    rate: globalThis.__jam.audio?.engine?.sampleRate ?? 0,
    ctxIdx: (globalThis.__ctxs ?? []).indexOf(globalThis.__jam.audio?.engine?.tone?.getContext?.().rawContext),
    latency: globalThis.__jam.audio?.engine?.latencyInfo?.() ?? null,
    contexts: (globalThis.__ctxs ?? []).map((c) => c.state),
    lookAhead: globalThis.__jam.audio?.engine?.tone?.getContext?.().lookAhead ?? null,
  })`);
}

/** The back button only fires on a ~700 ms hold or a second tap — a bare
 * .click() never navigates. */
async function holdBack(page) {
  const el = await page.$('[data-action="back"]');
  const box = await el.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await sleep(800);
  await page.mouse.up();
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});

try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.evaluateOnNewDocument(`(() => {
    const Ctor = globalThis.AudioContext;
    globalThis.__ctxs = [];
    globalThis.AudioContext = class extends Ctor {
      constructor(...args) { super(...args); globalThis.__ctxs.push(this); }
    };
  })()`);
  await page.setViewport({ width: 1360, height: 900 });

  // 1) lite first — engine swaps Tone onto the pooled lean context.
  await page.goto(`${BASE}?role=host&lite=1`, { waitUntil: 'domcontentloaded' });
  await pollExpr(page, '({ ok: document.body.dataset.view === "host" })');
  await waitForAudio(page);
  const lite1 = await audioInfo(page);
  if (!(lite1.rate > 0)) throw new Error(`lite rate ${lite1.rate}, expected a live device rate`);
  if (!(lite1.ctxIdx >= 0)) throw new Error('lite session is not on a tracked context');
  if (!(lite1.lookAhead >= 0.055)) throw new Error(`lite lookAhead ${lite1.lookAhead}, expected ~0.06`);
  console.log('lite #1:', JSON.stringify(lite1));

  // 2) back → full: a different managed context; the lite one must park.
  await holdBack(page);
  await pollExpr(page, '({ ok: document.body.dataset.view === "role" })');
  await page.evaluate(`(document.getElementById('role-lite').checked = false)`);
  await page.click('#btn-role-host');
  await pollExpr(page, '({ ok: document.body.dataset.view === "host" })');
  await waitForAudio(page);
  const full = await audioInfo(page);
  if (full.ctxIdx === lite1.ctxIdx) throw new Error('full session still on the lite pooled context');
  if (full.contexts[lite1.ctxIdx] === 'running') {
    throw new Error(`left lite context is ${full.contexts[lite1.ctxIdx]} — expected suspended/closed (zombie render)`);
  }
  if (!(Math.abs((full.lookAhead ?? 0) - 0.025) < 0.001)) throw new Error(`full lookAhead ${full.lookAhead}, expected 0.025`);
  console.log('full after lite:', JSON.stringify(full));

  // 3) back → lite again: reuse the SAME pooled lite context — no growth.
  await holdBack(page);
  await pollExpr(page, '({ ok: document.body.dataset.view === "role" })');
  await page.evaluate(`(document.getElementById('role-lite').checked = true)`);
  await page.click('#btn-role-host');
  await pollExpr(page, '({ ok: document.body.dataset.view === "host" })');
  await waitForAudio(page);
  const lite2 = await audioInfo(page);
  if (lite2.ctxIdx !== lite1.ctxIdx) {
    throw new Error(`lite re-entry landed on ctx ${lite2.ctxIdx}, expected pooled ${lite1.ctxIdx}`);
  }
  if (lite2.contexts.length !== full.contexts.length) {
    throw new Error(`contexts grew: ${full.contexts.length} → ${lite2.contexts.length}`);
  }
  console.log('lite #2:', JSON.stringify(lite2));

  const running = lite2.contexts.filter((s) => s === 'running').length;
  console.log(`contexts total: ${lite2.contexts.length}, running: ${running}`);
  if (running > 2) throw new Error(`${running} contexts still running`);

  if (errors.length) throw new Error(errors.join(' | '));
  console.log('verify-context-swap: OK');
} finally {
  await browser.close();
}
