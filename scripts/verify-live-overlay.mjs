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

const scaleX = (matrix) => {
  const m = String(matrix || '').match(/matrix\(([^)]+)\)/);
  return m ? Math.abs(parseFloat(m[1].split(',')[0])) : null;
};

let fails = 0;
const check = (name, ok, detail = '') => {
  if (!ok) fails += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
};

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
  await sleep(450);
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

  /* ---- chord press → one aggregated overlay take ---- */
  await host.evaluate(() => document.querySelector('#mode-row [data-mode="chords"]')?.click());
  await host.evaluate(firePointer, 'pointerdown', 2, 0.6, 0.6);
  await sleep(400);
  const chord = await host.evaluate(liveState);
  check('chord take is one overlay row', chord.takes === 1, JSON.stringify(chord));
  await host.evaluate(firePointer, 'pointerup', 2, 0.6, 0.6);
  await sleep(300);
  await host.evaluate(() => document.querySelector('#mode-row [data-mode="single"]')?.click());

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
    await guest.evaluate(firePointer, 'pointerdown', 1, 0.5, 0.5);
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
