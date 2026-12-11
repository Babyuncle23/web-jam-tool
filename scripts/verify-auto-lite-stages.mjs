/**
 * Auto-lite stage machine: distressed windows fed through
 * __jam.autoLiteSample walk Full → soft-lite (stage 1) → in-place
 * rebuild onto the pooled hard-lite context (stage 2) → Back-to-full
 * rebuild. Asserts context identity actually changes, the host loop
 * survives both rebuilds, the pill/toast tell the truth, and the
 * escalation fires exactly once.
 *
 * Run: node scripts/verify-auto-lite-stages.mjs [baseUrl]
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const errors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pollExpr(page, expression, { timeout = 40000, interval = 400 } = {}) {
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
  protocolTimeout: 60000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
});

const stateExpr = `({
  stage: globalThis.__jam.autoLiteStage,
  liteMode: globalThis.__jam.liteMode,
  lookAhead: globalThis.__jam.audio?.engine.tone.getContext().lookAhead ?? null,
  pillText: document.getElementById('host-lite-pill')?.textContent?.trim(),
  isLite: document.getElementById('host-screen').classList.contains('is-lite'),
  toastAction: document.querySelector('#host-toast .toast__action')?.textContent?.trim() ?? null,
  loops: globalThis.__jam.loopFor('host')?.notes().length ?? 0,
  transport: globalThis.__jam.audio?.engine.transportRunning ?? null,
  backend: globalThis.__jam.audio?.synth?.backend ?? null,
})`;

try {
  const host = await openHost(browser, `${BASE}/?role=host&lite=0`);

  // Record one note into the host loop so rebuilds can prove replay.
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
  if (!(loopBefore > 0)) errors.push(`setup: expected ≥1 recorded note, got ${loopBefore}`);

  // Stash rig identity — a rebuild must swap BOTH the engine wrapper and
  // the raw AudioContext, and produce a context unlike the original.
  await host.evaluate(() => {
    globalThis.__t0 = {
      audio: globalThis.__jam.audio,
      ctx: globalThis.__jam.audio.engine.tone.getContext().rawContext,
    };
  });

  const feed = async () => host.evaluate((s) => globalThis.__jam.autoLiteSample(s),
    { underrunEvents: 6, underrunDurationMs: 80 });

  // --- Window 1: streak 1, no transition yet --------------------------
  const st1 = await feed();
  if (st1 !== 0) errors.push(`w1: stage ${st1} after one distressed window — want 0`);

  // --- Window 2: stage 1 = soft-lite engaged in place ------------------
  const st2 = await feed();
  const s1 = await host.evaluate(stateExpr);
  console.log('stage1:', JSON.stringify(s1));
  if (st2 !== 1) errors.push(`w2: stage ${st2} — want 1`);
  if (s1.liteMode !== true) errors.push('stage1: liteMode should be true');
  if (!(s1.lookAhead >= 0.045 && s1.lookAhead < 0.055)) errors.push(`stage1: lookAhead ${s1.lookAhead} — want ~0.05`);
  if (!/auto/i.test(s1.pillText || '')) errors.push(`stage1: pill should read "lite · auto", got "${s1.pillText}"`);
  if (!s1.isLite) errors.push('stage1: .is-lite missing');
  if (!s1.toastAction) errors.push('stage1: toast lacks Back-to-full action');
  if (s1.backend !== 'tone') errors.push(`stage1: synth.backend ${s1.backend} — want 'tone' (soft-lite keeps the Tone rig)`);

  // --- Windows 3-4: stage 2 = rebuild onto hard-lite context -----------
  const st3 = await feed();
  const st4 = await feed();
  if (st4 !== 2) errors.push(`w4: stage ${st4} — want 2 (after w3=${st3})`);
  // The rebuild is async: audio goes null, then reappears on the pooled
  // lite context with the hard-tier lookAhead.
  await pollExpr(host, `({
    ok: Boolean(globalThis.__jam.audio)
      && globalThis.__jam.audio !== globalThis.__t0.audio
      && globalThis.__jam.audio.engine.tone.getContext().rawContext !== globalThis.__t0.ctx
      && globalThis.__jam.audio.engine.tone.getContext().lookAhead >= 0.055,
    la: globalThis.__jam.audio?.engine.tone.getContext().lookAhead,
  })`, { timeout: 60000 });
  await sleep(500);
  const s2 = await host.evaluate(stateExpr);
  const rebuilt = await host.evaluate(`({
    sameAudio: globalThis.__jam.audio === globalThis.__t0.audio,
    sameCtx: globalThis.__jam.audio.engine.tone.getContext().rawContext === globalThis.__t0.ctx,
  })`);
  console.log('stage2:', JSON.stringify(s2), JSON.stringify(rebuilt));
  if (rebuilt.sameAudio) errors.push('stage2: engine wrapper not rebuilt');
  if (rebuilt.sameCtx) errors.push('stage2: still on the original AudioContext');
  if (s2.liteMode !== true) errors.push('stage2: liteMode should stay true on hard lite');
  if (!/safe/i.test(s2.pillText || '')) errors.push(`stage2: pill should read "lite · safe", got "${s2.pillText}"`);
  if (s2.loops !== loopBefore) errors.push(`stage2: loop notes ${s2.loops} ≠ ${loopBefore} — replay lost`);
  if (s2.transport !== true) errors.push('stage2: transport did not restart');
  if (!s2.toastAction) errors.push('stage2: toast lacks Back-to-full action');
  if (s2.backend !== 'native') errors.push(`stage2: synth.backend ${s2.backend} — want 'native' (hard-lite rebuild must swap to Web Audio pools)`);

  // --- One-time: more distress must NOT rebuild again -------------------
  await host.evaluate(() => { globalThis.__t1 = globalThis.__jam.audio; });
  const st5 = await feed();
  const st6 = await feed();
  const sameRig = await host.evaluate(() => globalThis.__jam.audio === globalThis.__t1);
  if (st5 !== 2 || st6 !== 2) errors.push(`escalated: stages ${st5}/${st6} — want 2/2`);
  if (!sameRig) errors.push('escalated: a second rebuild fired — stage 2 must be one-time');

  // --- Back to full: rebuild onto the native context --------------------
  await host.evaluate(() => { globalThis.__t2 = globalThis.__jam.audio; });
  await host.evaluate(() => globalThis.__jam.setLiteMode(false));
  await pollExpr(host, `({
    ok: Boolean(globalThis.__jam.audio)
      && globalThis.__jam.audio !== globalThis.__t2
      && !globalThis.__jam.liteMode
      && globalThis.__jam.audio.engine.tone.getContext().lookAhead < 0.03,
    la: globalThis.__jam.audio?.engine.tone.getContext().lookAhead,
  })`, { timeout: 60000 });
  await sleep(500);
  const back = await host.evaluate(stateExpr);
  console.log('back-to-full:', JSON.stringify(back));
  if (back.liteMode !== false) errors.push('back: liteMode should be false');
  if (back.isLite) errors.push('back: .is-lite still set');
  if (!/full/i.test(back.pillText || '')) errors.push(`back: pill should read "full", got "${back.pillText}"`);
  if (back.loops !== loopBefore) errors.push(`back: loop notes ${back.loops} ≠ ${loopBefore}`);
  if (back.transport !== true) errors.push('back: transport did not restart');
  if (back.backend !== 'tone') errors.push(`back: synth.backend ${back.backend} — want 'tone' (full rig restored)`);

} catch (e) {
  errors.push(`fatal: ${e.message}`);
} finally {
  await browser.close();
}

if (errors.length) {
  console.log('FAIL:'); errors.forEach((e) => console.log('  - ' + e));
  process.exit(1);
}
console.log('verify-auto-lite-stages: all checks OK');
