/**
 * E2E for the ‹ Last ▾ › nudge capsule and the 0.35 capture window:
 * geometry at 320/390/landscape, scope menu + Snap to 1/8, undo
 * coalescing, is-active dimming, SMP/FX hiding, and a guest's nudge
 * round-tripping onto the host's recorder.
 *
 * Usage: node scripts/verify-nudge.mjs  (dev server on :43117 must run)
 */
import puppeteer from 'puppeteer-core';

const BASE_URL = 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
const check = (name, actual, want) => {
  const ok = want === undefined ? Boolean(actual) : actual === want;
  results.push(ok);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${actual}${want === undefined ? '' : ` (want ${want})`}`);
};

function fireHostPointer(type, pointerId, x, y) {
  const pad = document.getElementById('host-pad');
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

function fireGuestPointer(type, pointerId, x, y) {
  const pad = document.getElementById('pad');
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

async function recordHostTap(page) {
  await page.evaluate(() => document.getElementById('btn-loop').click());
  await sleep(150);
  await page.evaluate(fireHostPointer, 'pointerdown', 1, 0.4, 0.6);
  await sleep(300);
  await page.evaluate(fireHostPointer, 'pointerup', 1, 0.4, 0.6);
  await sleep(150);
  await page.evaluate(() => document.getElementById('btn-loop').click());
  await sleep(150);
}

const hostNotes = `(() => {
  const rec = window.__jam?.loopFor?.('host');
  return rec ? rec.notes().map((n) => ({ voiceId: n.voiceId, step: n.step, endStep: n.endStep })) : [];
})()`;

const capsuleState = `(() => {
  const cap = document.querySelector('.pad-nudge');
  if (!cap) return { exists: false };
  const style = getComputedStyle(cap);
  return {
    exists: true,
    hidden: cap.hidden,
    display: style.display,
    opacity: style.opacity,
    pointerEvents: style.pointerEvents,
    text: cap.querySelector('.pad-nudge__text')?.textContent ?? '',
    textDisplay: getComputedStyle(cap.querySelector('.pad-nudge__text') ?? cap).display,
    rect: cap.getBoundingClientRect().toJSON(),
    barRect: document.querySelector('.bar-readout')?.getBoundingClientRect().toJSON(),
    zonesRect: document.querySelector('.y-zones')?.getBoundingClientRect().toJSON(),
  };
})()`;

const overlap = (a, b) => {
  if (!a || !b || !a.width || !b.width) return false;
  return a.left < b.left + b.width && a.right > b.left && a.top < b.top + b.height && a.bottom > b.top;
};

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'shell',
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});

// ---------- host ----------
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844 });
page.on('pageerror', (error) => console.log(`  [host pageerror] ${error.message}`));
await page.goto(`${BASE_URL}/?role=host`, { waitUntil: 'networkidle2' });
await page.waitForSelector('#splash-start');
await page.evaluate(() => document.getElementById('splash-start').click());
await page.waitForFunction(() => document.getElementById('host-audio-status').dataset.state === 'online', { timeout: 20000 });
await page.evaluate(() => document.querySelector('#mode-row [data-mode="single"]')?.click());

check('capsule mounted but hidden before notes', (await page.evaluate(capsuleState)).hidden === true, true);

await recordHostTap(page);
let cap = await page.evaluate(capsuleState);
check('capsule visible after a take', cap.hidden === false && cap.display !== 'none', true);
check('capsule label is Last', cap.text, 'Last');
check('capsule vs bar-readout: no overlap', !overlap(cap.rect, cap.barRect), true);

const step0 = (await page.evaluate(hostNotes))[0]?.step;
check('take recorded', step0 != null, true);

// ---------- is-active dimming ----------
await page.evaluate(fireHostPointer, 'pointerdown', 2, 0.8, 0.5);
await sleep(300);
cap = await page.evaluate(capsuleState);
check('finger down → capsule pointer-events none', cap.pointerEvents, 'none');
check('finger down → capsule dimmed', cap.opacity, '0.25');
await page.evaluate(fireHostPointer, 'pointerup', 2, 0.8, 0.5);
await sleep(300);
cap = await page.evaluate(capsuleState);
check('finger up → capsule back', cap.pointerEvents !== 'none' && cap.opacity === '1', true);

// ---------- nudge ±1 ----------
await page.evaluate(() => document.querySelector('.pad-nudge__next').click());
await sleep(150);
let step1 = (await page.evaluate(hostNotes))[0]?.step;
check('› nudges +1', step1, (step0 + 1) % 32);
await page.evaluate(() => document.querySelector('.pad-nudge__prev').click());
await sleep(150);
check('‹ nudges back', (await page.evaluate(hostNotes))[0]?.step, step0);

// ---------- undo coalescing: 5 taps = 1 entry ----------
// Wait out the merge window so the series starts its own undo step.
await sleep(1700);
const hist0 = await page.evaluate(() => window.__jam.history.own.host ?? 0);
for (let i = 0; i < 5; i += 1) {
  await page.evaluate(() => document.querySelector('.pad-nudge__next').click());
  await sleep(90);
}
await sleep(200);
const hist1 = await page.evaluate(() => window.__jam.history.own.host ?? 0);
check('5 fast › taps merge into one undo step', hist1 - hist0, 1);
const stepAfter5 = (await page.evaluate(hostNotes))[0]?.step;
check('5 taps moved 5 steps', stepAfter5, (step0 + 5) % 32);
await page.evaluate(() => document.getElementById('btn-loop-undo').click());
await sleep(250);
check('one undo reverts the whole series', (await page.evaluate(hostNotes))[0]?.step, step0);

// A pause past the merge window starts a fresh entry.
const histA = await page.evaluate(() => window.__jam.history.own.host ?? 0);
await page.evaluate(() => document.querySelector('.pad-nudge__next').click());
await sleep(250);
check('fresh entry after undo', await page.evaluate(() => window.__jam.history.own.host ?? 0), histA + 1);
await sleep(1700);
await page.evaluate(() => document.querySelector('.pad-nudge__next').click());
await sleep(250);
check('>1.5s gap → new undo step', await page.evaluate(() => window.__jam.history.own.host ?? 0), histA + 2);

// ---------- scope menu ----------
await page.evaluate(() => document.querySelector('.pad-nudge__menu').click());
await sleep(150);
const rows = await page.evaluate(() =>
  [...document.querySelectorAll('.clear-pop__row')].map((row) => row.dataset.row),
);
check('menu rows: last/layer/snap', rows.join(','), 'last,layer,snap');
check('menu aria-expanded', await page.evaluate(() =>
  document.querySelector('.pad-nudge__menu').getAttribute('aria-expanded'),
), 'true');
await page.evaluate(() => document.querySelector('.clear-pop__row[data-row="layer"]').click());
await sleep(150);
cap = await page.evaluate(capsuleState);
check('layer scope picked → label Pad', cap.text, 'Pad');
check('menu closed after pick', await page.evaluate(() => !document.querySelector('.clear-pop')), true);
check('menu aria-expanded reset', await page.evaluate(() =>
  document.querySelector('.pad-nudge__menu').getAttribute('aria-expanded'),
), 'false');

// ---------- snap: odd steps forward, own undo step, idempotent ----------
// Seed an odd-step note via addNote so the snap target is deterministic.
const histBeforeSnap = await page.evaluate(() => window.__jam.history.own.host ?? 0);
await page.evaluate(() => window.__jam.loopFor('host').addNote({ step: 3, x: 0.5, y: 0.5, instrument: 'pad', degree: 0 }));
await page.evaluate(() => document.querySelector('.pad-nudge__menu').click());
await sleep(120);
await page.evaluate(() => document.querySelector('.clear-pop__row[data-row="snap"]').click());
await sleep(250);
const snapped = await page.evaluate(hostNotes);
check('snap pulled odd attack to the next eighth', snapped.some((n) => n.step === 4), true);
check('snap added one undo step', await page.evaluate(() => window.__jam.history.own.host ?? 0), histBeforeSnap + 1);
await page.evaluate(() => document.querySelector('.pad-nudge__menu').click());
await sleep(120);
await page.evaluate(() => document.querySelector('.clear-pop__row[data-row="snap"]').click());
await sleep(250);
check('second snap adds no undo step', await page.evaluate(() => window.__jam.history.own.host ?? 0), histBeforeSnap + 1);

// ---------- auto-reset to 'last' after a new take ----------
await page.evaluate(() => document.querySelector('.pad-nudge__menu').click());
await sleep(120);
await page.evaluate(() => document.querySelector('.clear-pop__row[data-row="layer"]').click());
await sleep(120);
await recordHostTap(page);
cap = await page.evaluate(capsuleState);
check('new take re-arms the capsule to Last', cap.text, 'Last');

// ---------- smart fallback: undo the last take → 'Pad' ----------
await page.evaluate(() => document.getElementById('btn-loop-undo').click());
await sleep(300);
cap = await page.evaluate(capsuleState);
check('undo last take → fallback layer label', cap.text, 'Pad');
await page.evaluate(() => document.getElementById('btn-loop-redo').click());
await sleep(300);
cap = await page.evaluate(capsuleState);
check('redo → back to Last', cap.text, 'Last');

// ---------- SMP/FX hide the capsule ----------
await page.evaluate(() => document.querySelector('#host-pad-mode [data-padmode="sampler"]').click());
await sleep(150);
check('SMP hides capsule', (await page.evaluate(capsuleState)).hidden, true);
await page.evaluate(() => document.querySelector('#host-pad-mode [data-padmode="fx"]').click());
await sleep(150);
check('FX hides capsule', (await page.evaluate(capsuleState)).hidden, true);
await page.evaluate(() => document.querySelector('#host-pad-mode [data-padmode="notes"]').click());
await sleep(150);
check('notes brings the capsule back', (await page.evaluate(capsuleState)).hidden, false);

// ---------- chords geometry: y-zones slides under the capsule ----------
await page.evaluate(() => document.querySelector('#mode-row [data-mode="chords"]')?.click());
await sleep(200);
cap = await page.evaluate(capsuleState);
check('chords: capsule vs y-zones no overlap', !overlap(cap.rect, cap.zonesRect), true);
await page.evaluate(() => document.querySelector('#mode-row [data-mode="single"]')?.click());

// ---------- 320px: text collapses to ▾, still no overlap ----------
await page.setViewport({ width: 320, height: 568 });
await sleep(300);
cap = await page.evaluate(capsuleState);
check('320px: text hidden', cap.textDisplay, 'none');
check('320px: capsule visible', cap.hidden === false && cap.display !== 'none', true);
check('320px: no bar-readout overlap', !overlap(cap.rect, cap.barRect), true);

// ---------- landscape ----------
await page.setViewport({ width: 844, height: 390 });
await sleep(300);
cap = await page.evaluate(capsuleState);
check('landscape: capsule visible with text', cap.hidden === false && cap.textDisplay !== 'none', true);
check('landscape: no bar-readout overlap', !overlap(cap.rect, cap.barRect), true);

// ---------- guest ----------
const code = await page.evaluate(() => window.__jam.code);
const guest = await browser.newPage();
await guest.setViewport({ width: 390, height: 844 });
guest.on('pageerror', (error) => console.log(`  [guest pageerror] ${error.message}`));
await guest.goto(`${BASE_URL}/?role=controller&code=${code}`, { waitUntil: 'networkidle2' });
await guest.waitForFunction(() => !document.getElementById('pad')?.classList.contains('is-locked'), { timeout: 15000 });

check('guest capsule hidden before notes', (await guest.evaluate(capsuleState)).hidden, true);

await guest.evaluate(() => document.getElementById('controller-loop').click()); // rec on
await sleep(200);
await guest.evaluate(fireGuestPointer, 'pointerdown', 1, 0.5, 0.5);
await sleep(300);
await guest.evaluate(fireGuestPointer, 'pointerup', 1, 0.5, 0.5);
await sleep(200);
await guest.evaluate(() => document.getElementById('controller-loop').click()); // rec off
await sleep(500);

const guestPeer = await page.evaluate(`(() => {
  for (const id of window.__jam.audio.loops.keys()) if (id !== 'host') return id;
  return null;
})()`);
check('guest take landed on the host', Boolean(guestPeer), true);

const gcap = await guest.evaluate(capsuleState);
check('guest capsule armed (hasLastTake/takeSeq arrived)', gcap.hidden === false && gcap.text === 'Last', true);

const gStep0 = await page.evaluate(`(() => window.__jam.loopFor('${guestPeer}')?.notes()[0]?.step ?? null)()`);
await guest.evaluate(() => document.querySelector('.pad-nudge__next').click());
await sleep(450);
const gStep1 = await page.evaluate(`(() => window.__jam.loopFor('${guestPeer}')?.notes()[0]?.step ?? null)()`);
check('guest › nudges its take on the host', gStep1, (gStep0 + 1) % 32);

await guest.close();
await browser.close();
const pass = results.every(Boolean);
console.log(pass ? 'PASS' : 'FAIL');
process.exit(pass ? 0 : 1);
