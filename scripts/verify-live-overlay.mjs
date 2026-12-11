/**
 * Live-overlay probe: a held finger paints a growing .strip-live bar while
 * the committed cluster DOM stays untouched (the whole point of the
 * overlay — zero rebuilds on down/hold). After pointerup the take commits
 * to a real cluster and the overlay clears.
 *
 * Also: a chord press aggregates to ONE overlay take (not one per voice),
 * and a guest holding its pad sees the same overlay from the wire `open`
 * field — its clusters likewise stay still.
 *
 * Width contract (the press-moment flash regression): painted
 * .strip-live__seg width must track the take's actual age — never jump
 * ahead of (elapsed + slack) — on cycle 1, cycle 2+, inside the
 * anticipation window, in expanded 2-row mode, on a Hard-Lite host, and
 * for the guest's own overlay; then the bar grows with the playhead.
 *
 * Usage: node scripts/verify-live-overlay.mjs  (dev server on :43117)
 */
import puppeteer from 'puppeteer-core';

const BASE = 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function firePointer(type, pointerId, x, y) {
  // Both screens' markup exists on every page — pick THIS view's pad.
  const pad = document.body.dataset.view === 'controller'
    ? document.getElementById('pad')
    : document.getElementById('host-pad');
  const rect = pad.getBoundingClientRect();
  pad.dispatchEvent(
    new PointerEvent(type, {
      pointerId,
      clientX: rect.left + rect.width * x,
      clientY: rect.top + rect.height * (1 - y),
      bubbles: true,
      pointerType: 'touch',
      isPrimary: pointerId === 1,
      pressure: 0.5,
    }),
  );
}

function watchClusters() {
  window.__clusterMut = 0;
  const strip = document.querySelector('.rhythm-strip');
  new MutationObserver((muts) => {
    for (const m of muts) {
      const hit = (node) =>
        node.nodeType === 1 && (node.classList?.contains('rhythm-strip__cluster') || node.querySelector?.('.rhythm-strip__cluster'));
      for (const n of m.addedNodes) if (hit(n)) window.__clusterMut += 1;
      for (const n of m.removedNodes) if (hit(n)) window.__clusterMut += 1;
    }
  }).observe(strip, { childList: true, subtree: true });
}

function liveState() {
  const segs = [...document.querySelectorAll('.rhythm-strip .strip-live__seg')];
  const nubs = [...document.querySelectorAll('.rhythm-strip .strip-live__nub')];
  return {
    segs: segs.length,
    nubs: nubs.length,
    takes: new Set(nubs.map((n) => n.dataset.take)).size,
    scale: segs.length ? getComputedStyle(segs[0]).transform : null,
    anims: segs.flatMap((s) => s.getAnimations()).length,
    clusters: document.querySelectorAll('.rhythm-strip .rhythm-strip__cluster').length,
  };
}

/**
 * Painted geometry + the take's true age. `elapsed` = posNow − attackAbs
 * in steps (max over open takes); null when no clock/take is readable —
 * the caller falls back to a fixed slack bound.
 */
function segWidths() {
  const track = document.querySelector('.rhythm-strip__track');
  const trackW = track?.getBoundingClientRect().width ?? 0;
  const steps = Math.max(1, globalThis.__jam?.noteSteps || 32);
  const widths = [...document.querySelectorAll('.rhythm-strip .strip-live__seg')].map(
    (s) => s.getBoundingClientRect().width,
  );
  let elapsed = null;
  const engine = globalThis.__jam?.audio?.engine;
  const transport = engine?.tone?.getTransport?.();
  if (transport) {
    const pos = transport.getTicksAtTime(engine.audibleTime ? engine.audibleTime() : engine.tone.immediate()) / 48;
    const attacks = (globalThis.__jam?.audio?.loops?.get('host')?.openTakes?.() ?? [])
      .map((t) => Number(t.attackAbs))
      .filter(Number.isFinite);
    if (attacks.length) elapsed = Math.max(...attacks.map((a) => pos - a));
  }
  return {
    stepPx: trackW / steps,
    widths,
    total: widths.reduce((a, b) => a + b, 0),
    elapsed,
  };
}

const scaleX = (matrix) => {
  const m = String(matrix || '').match(/matrix\(([^)]+)\)/);
  return m ? Math.abs(parseFloat(m[1].split(',')[0])) : null;
};

let fails = 0;
const check = (name, ok, detail = '') => {
  if (!ok) fails += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
};

/** Painted width may never outrun the take's own age plus a frame of slack. */
function widthOk(w, slackSteps) {
  const bound = w.elapsed == null ? slackSteps : Math.max(slackSteps, w.elapsed + 0.75);
  return w.total <= bound * w.stepPx;
}
const widthDetail = (w, slackSteps = 1.5) => {
  const bound = w.elapsed == null ? null : (Math.max(slackSteps, w.elapsed + 0.75) * w.stepPx).toFixed(1);
  return `total=${w.total.toFixed(1)}px stepPx=${w.stepPx.toFixed(1)} elapsed=${w.elapsed == null ? '?' : w.elapsed.toFixed(2)} bound=${bound ?? '—'}px [${w.widths.map((x) => x.toFixed(0)).join(',')}]`;
};

/**
 * Press, wait for the first painted frame, assert painted width tracks the
 * take's age (never a full-width flash), hold growMs, assert growth.
 * A forward-quantized press legitimately paints 0 until its attack lands —
 * segs existing is asserted separately from the width bound.
 */
async function pressAndProbe(page, label, x, y, { slackSteps = 1.5, growMs = 300 } = {}) {
  await page.evaluate(firePointer, 'pointerdown', 1, x, y);
  await page
    .waitForFunction('document.querySelectorAll(".rhythm-strip .strip-live__seg").length > 0', { timeout: 4000, polling: 30 })
    .catch(() => null);
  const early = await page.evaluate(segWidths);
  check(`${label}: live bar painted`, early.widths.length > 0, widthDetail(early, slackSteps));
  check(`${label}: painted width tracks take age (no flash)`, widthOk(early, slackSteps), widthDetail(early, slackSteps));
  await sleep(growMs);
  const late = await page.evaluate(segWidths);
  check(`${label}: bar grows with the playhead`, late.total > early.total + 0.2 * early.stepPx, `${early.total.toFixed(1)}→${late.total.toFixed(1)}px`);
  await page.evaluate(firePointer, 'pointerup', 1, x, y);
  await sleep(350);
}

const hostBrowser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'shell',
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});

try {
  const host = await hostBrowser.newPage();
  host.on('pageerror', (e) => console.log(`  [host pageerror] ${e.message}`));
  await host.setViewport({ width: 1280, height: 800 });
  await host.goto(`${BASE}/?role=host`, { waitUntil: 'networkidle2' });
  await host.waitForSelector('#splash-start');
  await host.evaluate(() => document.getElementById('splash-start').click());
  await host.waitForFunction(() => document.getElementById('host-audio-status').dataset.state === 'online', { timeout: 20000 });
  await host.evaluate(() => document.querySelector('#mode-row [data-mode="single"]')?.click());
  await host.evaluate(() => document.getElementById('btn-loop').click());
  await sleep(300);

  /* ---- hold → overlay grows, clusters untouched ---- */
  await host.evaluate(watchClusters);
  await host.evaluate(firePointer, 'pointerdown', 1, 0.4, 0.55);
  await host
    .waitForFunction('document.querySelectorAll(".rhythm-strip .strip-live__seg").length > 0', { timeout: 4000, polling: 30 })
    .catch(() => null);
  const pressEarly = await host.evaluate(segWidths);
  check(
    'cycle 1: painted width tracks take age (no flash)',
    pressEarly.widths.length > 0 && widthOk(pressEarly, 1.5),
    widthDetail(pressEarly, 1.5),
  );
  await sleep(370);
  const early = await host.evaluate(liveState);
  check('live seg painted while held', early.segs >= 1, JSON.stringify(early));
  const s1 = scaleX(early.scale);
  await sleep(650);
  const mid = await host.evaluate(liveState);
  const s2 = scaleX(mid.scale);
  check('live bar grows on the compositor', s1 != null && s2 != null && s2 > s1, `${s1}→${s2}`);
  check('zero cluster DOM churn during hold', (await host.evaluate(() => window.__clusterMut)) === 0);
  check('growth via WAAPI (no rAF)', mid.anims >= 1, `${mid.anims} live anims`);

  /* ---- release → overlay clears, cluster commits ---- */
  await host.evaluate(firePointer, 'pointerup', 1, 0.4, 0.55);
  await sleep(350);
  const after = await host.evaluate(liveState);
  check('overlay clears on release', after.segs === 0 && after.nubs === 0, JSON.stringify(after));
  check('take committed to a cluster', after.clusters >= 1, `${after.clusters}`);

  /* ---- cycle 2+: absolute posNow vs absolute attackAbs must agree ---- */
  await host.waitForFunction(
    () => {
      const e = globalThis.__jam?.audio?.engine;
      const t = e?.tone?.getTransport?.();
      return t && t.getTicksAtTime(e.audibleTime ? e.audibleTime() : e.tone.immediate()) / 48 > 33;
    },
    { timeout: 20000, polling: 100 },
  );
  await pressAndProbe(host, 'cycle 2+', 0.4, 0.55);

  /* ---- anticipation: press inside the last ~0.6 step of the loop ---- */
  await host.waitForFunction(
    () => {
      const e = globalThis.__jam?.audio?.engine;
      const t = e?.tone?.getTransport?.();
      const pos = t.getTicksAtTime(e.audibleTime ? e.audibleTime() : e.tone.immediate()) / 48;
      return pos % 32 > 31.4 && pos % 32 < 31.95;
    },
    { timeout: 20000, polling: 20 },
  );
  await host.evaluate(firePointer, 'pointerdown', 1, 0.4, 0.55);
  await host
    .waitForFunction('document.querySelectorAll(".rhythm-strip .strip-live__seg").length > 0', { timeout: 4000, polling: 30 })
    .catch(() => null);
  const anti = await host.evaluate(segWidths);
  check(
    'anticipation: waiting bar stays ≤ take age',
    anti.total >= 0 && widthOk(anti, 1.5),
    widthDetail(anti),
  );
  const antiNubs = await host.evaluate(liveState);
  check('anticipation: pending nub marks the target step', antiNubs.nubs >= 1, `nubs=${antiNubs.nubs}`);
  await host.evaluate(firePointer, 'pointerup', 1, 0.4, 0.55);
  await sleep(300);

  /* ---- expanded 2-row: grow the loop to 4 bars, open row 2, press ---- */
  await host.evaluate(() => document.getElementById('btn-bars')?.click()); // 32→64
  await sleep(400);
  const canExpand = await host.evaluate(() => {
    const btn = document.querySelector('.rhythm-strip .strip-expand');
    if (!btn || btn.hidden) return false;
    btn.click();
    return true;
  });
  check('expand handle available at 4 bars', canExpand);
  if (canExpand) {
    await sleep(250);
    await pressAndProbe(host, 'expanded 2-row', 0.4, 0.55);
    await host.evaluate(() => document.querySelector('.rhythm-strip .strip-expand')?.click());
    await sleep(250);
  }
  await host.evaluate(() => document.getElementById('btn-bars')?.click()); // 64→16
  await sleep(150);
  await host.evaluate(() => document.getElementById('btn-bars')?.click()); // 16→32
  await sleep(300);

  /* ---- chord press → one aggregated overlay take ---- */
  await host.evaluate(() => document.querySelector('#mode-row [data-mode="chords"]')?.click());
  await host.evaluate(firePointer, 'pointerdown', 2, 0.6, 0.6);
  await sleep(400);
  const chord = await host.evaluate(liveState);
  check('chord take is one overlay row', chord.takes === 1, JSON.stringify(chord));
  await host.evaluate(firePointer, 'pointerup', 2, 0.6, 0.6);
  await sleep(300);
  await host.evaluate(() => document.querySelector('#mode-row [data-mode="single"]')?.click());

  /* ---- Hard-Lite host: same width contract on the coarse tier ---- */
  const litePage = await hostBrowser.newPage();
  litePage.on('pageerror', (e) => console.log(`  [lite pageerror] ${e.message}`));
  try {
    await litePage.setViewport({ width: 1280, height: 800 });
    await litePage.goto(`${BASE}/?role=host&lite=1`, { waitUntil: 'networkidle2' });
    await litePage.waitForSelector('#splash-start');
    await litePage.evaluate(() => document.getElementById('splash-start').click());
    await litePage.waitForFunction(() => document.getElementById('host-audio-status').dataset.state === 'online', { timeout: 20000 });
    await litePage.evaluate(() => document.querySelector('#mode-row [data-mode="single"]')?.click());
    await litePage.evaluate(() => document.getElementById('btn-loop').click());
    await sleep(300);
    await pressAndProbe(litePage, 'hard-lite', 0.4, 0.55);
  } finally {
    await litePage.close();
  }

  /* ---- guest: own overlay from the wire `open` field ---- */
  const joinUrl = await host.evaluate(() => globalThis.__jam.joinUrl);
  const code = new URL(joinUrl).searchParams.get('code');
  const guestBrowser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'shell',
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  });
  try {
    const guest = await guestBrowser.newPage();
    guest.on('pageerror', (e) => console.log(`  [guest pageerror] ${e.message}`));
    await guest.setViewport({ width: 390, height: 844 });
    await guest.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
    await guest.waitForFunction('document.body.dataset.view === "controller" && Boolean(globalThis.__jam)', { timeout: 30000, polling: 500 });
    // The guest unlocks on the host's audioReady payload — its real marker
    // is the splash's phase, not the pad/loop chrome (those waits can pass
    // vacuously on markup defaults).
    await guest.waitForFunction(
      'document.getElementById("controller-splash")?.dataset.phase === "ready" || document.getElementById("controller-splash")?.hidden === true',
      { timeout: 20000, polling: 250 },
    );
    await guest.evaluate(() => document.getElementById('controller-loop').click()); // arm rec
    await sleep(400);
    await guest.evaluate(watchClusters);
    // The take lands via a host round-trip — bound by the guest clock's
    // measured age (attackAbs is stamped at host receipt, i.e. the take is
    // never older than press-age + wire skew). A true flash is ~30+ steps.
    const gClock0 = await guest.evaluate('globalThis.__jam.dbg?.clock');
    await guest.evaluate(firePointer, 'pointerdown', 1, 0.5, 0.5);
    await guest
      .waitForFunction('document.querySelectorAll(".rhythm-strip .strip-live__seg").length > 0', { timeout: 4000, polling: 40 })
      .catch(() => null);
    const gEarly = await guest.evaluate(segWidths);
    const gClock1 = await guest.evaluate('globalThis.__jam.dbg?.clock');
    // Painted width already carries the take's true age at first paint:
    // attackAbs is host-stamped on receipt, while the guest clock runs
    // compensated-ahead — so posNow−attackAbs bakes in ~2× one-way latency
    // on top of the press→paint window the clock delta measures.
    const gBound =
      Number.isFinite(gClock0) && Number.isFinite(gClock1) ? (gClock1 - gClock0 + 3) * gEarly.stepPx : 4 * gEarly.stepPx;
    check(
      'guest: no full-width flash at first paint',
      gEarly.total > 0 && gEarly.total <= gBound,
      `total=${gEarly.total.toFixed(1)}px ≤ ${gBound.toFixed(1)}px (clock ${Number.isFinite(gClock0) && Number.isFinite(gClock1) ? (gClock1 - gClock0).toFixed(2) : '?'} steps)`,
    );
    await sleep(900);
    const g = await guest.evaluate(liveState);
    check('guest sees own live overlay', g.segs >= 1, JSON.stringify(g));
    check('guest clusters untouched while held', (await guest.evaluate(() => window.__clusterMut)) === 0);
    await guest.evaluate(firePointer, 'pointerup', 1, 0.5, 0.5);
    await sleep(500);
    const gAfter = await guest.evaluate(liveState);
    check('guest overlay clears after up', gAfter.segs === 0, JSON.stringify(gAfter));
    check('guest take committed', gAfter.clusters >= 1, `${gAfter.clusters}`);
  } finally {
    await guestBrowser.close();
  }
} finally {
  await hostBrowser.close();
}

console.log(fails ? `\n${fails} FAIL` : '\nLIVE OVERLAY OK');
process.exitCode = fails ? 1 : 0;
