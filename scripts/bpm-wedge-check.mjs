/**
 * Regression check: previewBpm/setBpm must not wedge the host main thread.
 *
 * Covers the pre-existing Tone.js 15.0.4 TickParam bug: a setTarget ramp on
 * transport.bpm emits ~51 linearRamp events; when the running transport's
 * forEachTickBetween reaches the ramp region (~0.9 s after the call) the
 * tick-duration inverse can return 0 — the while loop stops advancing and
 * the main thread wedges permanently. previewBpm now step-writes instead.
 *
 * Runs the killer combination on a RUNNING transport: a 20-call drag
 * (96 → 135), a single settled preview, then 5 s idle — and asserts:
 *   - the tick-callback loop never stalls (stall-guard trips at 60 spins);
 *   - no longtask >= 50 ms is observed;
 *   - transport ticks keep advancing through idle;
 *   - bpm._events stays bounded (no linear timeline growth).
 *
 * Usage: node scripts/bpm-wedge-check.mjs [base-url]
 * Exit code 0 = pass, 1 = failures.
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const check = (cond, msg) => {
  if (cond) console.log(`  ok: ${msg}`);
  else {
    failures += 1;
    console.log(`  FAIL: ${msg}`);
  }
};

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 20000,
  args: [
    '--no-sandbox',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
  ],
});

try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => {
    const msg = e.message || String(e);
    if (!msg.includes('stall-guard')) console.log('  pageerror:', msg.split('\n')[0]);
  });
  await page.setViewport({ width: 390, height: 844 });
  await page.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('Boolean(globalThis.__jam)', { timeout: 20000 });
  await page.click('#splash-start');
  await page.waitForFunction('Boolean(globalThis.__jam && globalThis.__jam.audio)', { timeout: 20000 });
  await sleep(400);

  // Stall guard on the tick dispatch loop + longtask observer.
  await page.evaluate(() => {
    const Tone = globalThis.Tone;
    const transport = Tone.getTransport();
    const M = (window.__wedge = { stalls: [], longtasks: [], spinsMax: 0 });
    const ts = transport._clock._tickSource;
    const orig = ts.forEachTickBetween.bind(ts);
    let spins = 0;
    ts.forEachTickBetween = (s, e, cb) => {
      spins = 0;
      return orig(s, e, (t, tk) => {
        spins += 1;
        if (spins > M.spinsMax) M.spinsMax = spins;
        if (spins > 60) {
          M.stalls.push({ s, e, t });
          throw new Error('stall-guard'); // unwind instead of hanging
        }
        cb(t, tk);
      });
    };
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) M.longtasks.push(+entry.duration.toFixed(1));
    }).observe({ entryTypes: ['longtask'] });
    transport.start(0);
  });
  await sleep(300);

  console.log('drag 96→135 (20 step previews @70ms):');
  const drag = await page.evaluate(async () => {
    const engine = globalThis.__jam.audio.engine;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const times = [];
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now();
      engine.previewBpm(96 + ((135 - 96) * i) / 19);
      times.push(+(performance.now() - t0).toFixed(2));
      await sleep(70);
    }
    return { max: Math.max(...times), tlLen: globalThis.Tone.getTransport().bpm._param._events.length };
  });
  check(drag.max < 50, `previewBpm call max ${drag.max} ms < 50 ms`);
  console.log('single settled preview + setBpm(135):');
  const commit = await page.evaluate(() => {
    const engine = globalThis.__jam.audio.engine;
    const t0 = performance.now();
    engine.previewBpm(135);
    const t1 = performance.now();
    engine.setBpm(135);
    const t2 = performance.now();
    return { preview: +(t1 - t0).toFixed(2), commit: +(t2 - t1).toFixed(2) };
  });
  check(commit.preview < 50 && commit.commit < 50, `preview ${commit.preview} ms / commit ${commit.commit} ms < 50 ms`);

  console.log('idle 5 s (the wedge window was ~0.9 s after the call)…');
  const t0 = await page.evaluate(() => globalThis.Tone.getTransport().getTicksAtTime(globalThis.Tone.immediate()));
  await sleep(5000);
  const out = await Promise.race([
    page.evaluate(() => ({
      stalls: window.__wedge.stalls.length,
      spinsMax: window.__wedge.spinsMax,
      longtasks: window.__wedge.longtasks,
      maxLt: window.__wedge.longtasks.length ? Math.max(...window.__wedge.longtasks) : 0,
      ticks: globalThis.Tone.getTransport().getTicksAtTime(globalThis.Tone.immediate()),
      tlLen: globalThis.Tone.getTransport().bpm._param._events.length,
      bpm: +globalThis.Tone.getTransport().bpm.value.toFixed(1),
    })),
    sleep(8000).then(() => null),
  ]);
  check(out != null, 'page.evaluate responsive after idle (eval-dead = wedged)');
  if (out) {
    check(out.stalls === 0, `stall-guard trips: ${out.stalls} (max spins ${out.spinsMax})`);
    check(out.longtasks.every((d) => d < 50) && out.maxLt < 50, `longtasks [${out.longtasks}] — max ${out.maxLt} ms < 50 ms`);
    check(out.ticks - t0 > 500, `ticks advanced ${Math.round(out.ticks - t0)} over 5 s idle`);
    // Step writes leave ~1 setValueAtTime per call in past history — the
    // wedge mechanism was ~51 FUTURE ramp events per call; bound the rate.
    check(out.tlLen <= 2 * 22 + 4, `bpm._events growth bounded at ${out.tlLen} for 22 calls (was 51+/call under setTarget)`);
    check(Math.abs(out.bpm - 135) < 0.5, `transport.bpm settled at ${out.bpm}`);
  }
} finally {
  await browser.close();
}

console.log(failures ? `\n${failures} FAIL` : '\nall checks passed');
process.exit(failures ? 1 : 0);
