/**
 * Entry tiers: ?lite=1|hard boots the lean rig on its own context,
 * ?lite=soft boots the FULL rig with soft-lite already engaged (FX parked,
 * stage 1 — auto-adaptation may escalate it to the hard rebuild),
 * ?lite=0 boots full. The checkbox is a hard-tier toggle and ?lite=soft
 * leaves it unchecked.
 * Run: node scripts/verify-lite-entry.mjs [baseUrl]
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

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 30000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
});

async function bootTier(query, expect) {
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(`${query} pageerror: ${e.message}`));
  await page.setViewport({ width: 1360, height: 900 });
  await page.goto(`${BASE}/?role=host${query}`, { waitUntil: 'domcontentloaded' });
  await pollExpr(page, '({ ok: document.body.dataset.view === "host" && Boolean(globalThis.__jam) })');
  await page.click('#splash-start');
  await pollExpr(page, '({ ok: Boolean(globalThis.__jam && globalThis.__jam.audio) })');
  const info = await page.evaluate(`({
    liteMode: globalThis.__jam.liteMode,
    stage: globalThis.__jam.autoLiteStage,
    lookAhead: globalThis.__jam.audio.engine.tone.getContext().lookAhead,
    pillText: document.getElementById('host-lite-pill')?.textContent?.trim(),
    pillDisabled: document.getElementById('host-lite-pill')?.getAttribute('aria-disabled') === 'true',
    isLite: document.getElementById('host-screen').classList.contains('is-lite'),
    checkbox: document.getElementById('role-lite')?.checked ?? null,
  })`);
  console.log(`${query || ' (default)'}:`, JSON.stringify(info));
  for (const [key, want] of Object.entries(expect)) {
    if (key === 'lookAheadNear') {
      if (!(Math.abs(info.lookAhead - want) < 0.005)) errors.push(`${query}: lookAhead ${info.lookAhead} — want ~${want}`);
    } else if (info[key] !== want) {
      errors.push(`${query}: ${key} = ${JSON.stringify(info[key])} — want ${JSON.stringify(want)}`);
    }
  }
  await page.close();
}

try {
  await bootTier('&lite=0', { liteMode: false, stage: 0, lookAheadNear: 0.025, isLite: false });
  await bootTier('&lite=soft', { liteMode: true, stage: 1, lookAheadNear: 0.05, isLite: true, pillDisabled: false });
  await bootTier('&lite=1', { liteMode: true, lookAheadNear: 0.06, isLite: true, pillDisabled: true });
} catch (e) {
  errors.push(`fatal: ${e.message}`);
} finally {
  await browser.close();
}

if (errors.length) {
  console.log('FAIL:'); errors.forEach((e) => console.log('  - ' + e));
  process.exit(1);
}
console.log('verify-lite-entry: all checks OK');
