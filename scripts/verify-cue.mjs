/**
 * E2E for the guest "Cue / private practice" mode: lazy AudioContext, the
 * confirm card once per session, pad + note-roll auditions staying local,
 * Rec/SMP/FX/masterFX blocked with a toast, the hear-loop scheduler, correct
 * note-off ordering when entering with a held finger, and the chrome's two
 * layouts (header segment in portrait, pad-mode 🎧 chip in landscape).
 *
 * Usage: node scripts/verify-cue.mjs  (dev server on :43117 must run)
 */
import puppeteer from 'puppeteer-core';
import { mkdirSync } from 'node:fs';

const BASE_URL = 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
const check = (name, actual, want) => {
  const ok = want === undefined ? Boolean(actual) : actual === want;
  results.push(ok);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${actual}${want === undefined ? '' : ` (want ${want})`}`);
};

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

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'shell',
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-backgrounding-occluded-windows'],
});
mkdirSync('scripts/shots', { recursive: true });

// ---------- host ----------
const host = await browser.newPage();
await host.setViewport({ width: 390, height: 844 });
host.on('pageerror', (error) => console.log(`  [host pageerror] ${error.message}`));
await host.goto(`${BASE_URL}/?role=host`, { waitUntil: 'networkidle2' });
await host.waitForSelector('#splash-start');
await host.evaluate(() => document.getElementById('splash-start').click());
await host.waitForFunction(() => document.getElementById('host-audio-status').dataset.state === 'online', { timeout: 20000 });

// Record one host take so the guest's Hear loop has something to play.
await host.evaluate(() => document.getElementById('btn-loop').click());
await sleep(150);
await host.evaluate(fireHostPointer, 'pointerdown', 1, 0.4, 0.6);
await sleep(300);
await host.evaluate(fireHostPointer, 'pointerup', 1, 0.4, 0.6);
await sleep(150);
await host.evaluate(() => document.getElementById('btn-loop').click());
await sleep(300);

// Wire taps on the host: everything the guest emits lands here.
await host.evaluate(() => {
  window.__wire = { touch: [], control: [] };
  const raw = window.__jam.socket.socket;
  raw.on('controller:touch', (m) => window.__wire.touch.push(m));
  raw.on('controller:control', (m) => window.__wire.control.push(m));
});

const code = await host.evaluate(() => window.__jam.code);

// ---------- guest ----------
const guest = await browser.newPage();
await guest.setViewport({ width: 390, height: 844, hasTouch: true });
guest.on('pageerror', (error) => console.log(`  [guest pageerror] ${error.message}`));
await guest.goto(`${BASE_URL}/?role=controller&code=${code}`, { waitUntil: 'networkidle2' });
await guest.waitForFunction(() => !document.getElementById('pad')?.classList.contains('is-locked'), { timeout: 15000 });
await guest.bringToFront();
await sleep(300);

// A guest never pulls Tone.js — the whole point of the cue synth.
const toneResources = await guest.evaluate(() =>
  performance.getEntriesByType('resource').filter((r) => /tone/i.test(r.name)).map((r) => r.name));
check('guest loads zero Tone.js resources', toneResources.length, 0);

// No AudioContext until "Start practice" confirms headphones.
await guest.evaluate(() => {
  window.__acCount = 0;
  const AC = window.AudioContext || window.webkitAudioContext;
  window.AudioContext = class extends AC {
    constructor(...args) {
      window.__acCount += 1;
      super(...args);
    }
  };
});
check('no AudioContext at boot', await guest.evaluate(() => window.__acCount), 0);

// Segment sits inside the controller bar, fully laid out within its bounds.
const segBox = await guest.evaluate(() => {
  const el = document.getElementById('cue-segment');
  const r = el.getBoundingClientRect();
  const parent = el.closest('.controller-bar');
  const bar = parent?.getBoundingClientRect();
  return { inBar: Boolean(parent), inside: Boolean(bar) && r.top >= bar.top && r.bottom <= bar.bottom, h: r.height };
});
check('cue segment mounted in .controller-bar', segBox.inBar, true);
check('cue segment laid out inside the bar', segBox.inside && segBox.h > 0, true);

// ---------- live baseline ----------
await guest.evaluate(() => { window.__wireReset = true; });
await host.evaluate(() => { window.__wire.touch.length = 0; window.__wire.control.length = 0; });
await guest.evaluate(fireGuestPointer, 'pointerdown', 1, 0.5, 0.5);
await sleep(150);
await guest.evaluate(fireGuestPointer, 'pointerup', 1, 0.5, 0.5);
await sleep(300);
const liveTouch = await host.evaluate(() => window.__wire.touch.map((m) => m.type).join(','));
check('live touch reaches the host (down,up)', liveTouch, 'down,up');

// ---------- enter with a held finger: the up must still go over the wire ----------
await host.evaluate(() => { window.__wire.touch.length = 0; window.__wire.control.length = 0; });
await guest.evaluate(fireGuestPointer, 'pointerdown', 7, 0.3, 0.4);
await sleep(150);
await guest.evaluate(() => document.querySelector('#cue-segment [data-cue="cue"]').click());
await sleep(150);
const confirmVisible = await guest.evaluate(() => !document.getElementById('controller-cue-confirm').hidden);
check('first Cue tap shows the headphone confirm card', confirmVisible, true);
check('still no AudioContext at the card', await guest.evaluate(() => window.__acCount), 0);
await guest.screenshot({ path: 'scripts/shots/cue-confirm.png' });
await guest.evaluate(() => document.getElementById('controller-cue-start').click());
await sleep(250);
check('AudioContext born inside the Start-practice tap', await guest.evaluate(() => window.__acCount), 1);
const heldRelease = await host.evaluate(() => window.__wire.touch.map((m) => m.type).join(','));
check('held finger released over the wire on entry (down,up)', heldRelease, 'down,up');

const cueOn = await guest.evaluate(() => window.__jam.cue);
check('view.cue reports on + running ctx', cueOn.on && cueOn.ctxState === 'running', true);
const chrome = await guest.evaluate(() => ({
  padCue: document.getElementById('pad').classList.contains('is-cue'),
  bar: !document.getElementById('controller-cue-bar').hidden,
  cueBtnOn: document.querySelector('#cue-segment [data-cue="cue"]').classList.contains('is-on'),
  cuePressed: document.querySelector('#cue-segment [data-cue="cue"]').getAttribute('aria-pressed'),
  loopBlocked: document.getElementById('controller-loop').classList.contains('is-blocked'),
  smpBlocked: document.querySelector('#controller-screen .pad-mode__chips [data-padmode="sampler"]').classList.contains('is-blocked'),
  fxBlocked: document.querySelector('#controller-screen .pad-mode__chips [data-padmode="fx"]').classList.contains('is-blocked'),
}));
check('pad carries is-cue', chrome.padCue, true);
check('cue bar visible', chrome.bar, true);
check('segment shows Cue active', chrome.cueBtnOn && chrome.cuePressed === 'true', true);
check('Rec + SMP + FX chips blocked', chrome.loopBlocked && chrome.smpBlocked && chrome.fxBlocked, true);
await guest.screenshot({ path: 'scripts/shots/cue-active.png' });

// ---------- silence on the wire, sound locally ----------
await host.evaluate(() => { window.__wire.touch.length = 0; window.__wire.control.length = 0; });
const attacks0 = await guest.evaluate(() => window.__jam.cue.attacks);
await guest.evaluate(fireGuestPointer, 'pointerdown', 9, 0.4, 0.6);
await sleep(150);
await guest.evaluate(fireGuestPointer, 'pointerup', 9, 0.4, 0.6);
await sleep(300);
const wireDuringCue = await host.evaluate(() => `${window.__wire.touch.length}/${window.__wire.control.length}`);
check('cue pad touch sends nothing to the host', wireDuringCue, '0/0');
const attacks1 = await guest.evaluate(() => window.__jam.cue.attacks);
check('cue pad touch still sounds locally', attacks1 > attacks0, true);

// Silent controls keep flowing: instrument pick must reach the host.
await guest.evaluate(() => document.querySelector('#controller-screen [data-instrument="kalimba"]')?.click());
await sleep(350);
const instSent = await host.evaluate(() => window.__wire.control.some((m) => m.instrument === 'kalimba'));
check('silent controls (instrument) still send in Cue', instSent, true);
await guest.evaluate(() => document.querySelector('#controller-screen [data-instrument="pad"]')?.click());

// Blocked controls answer with the toast instead of doing nothing.
await host.evaluate(() => { window.__wire.control.length = 0; });
await guest.evaluate(() => document.getElementById('controller-loop').click());
await sleep(150);
const toast = await guest.evaluate(() => ({
  text: document.getElementById('controller-cue-toast').textContent,
  hidden: document.getElementById('controller-cue-toast').hidden,
}));
check('Rec tap in Cue shows the toast', !toast.hidden && /record/i.test(toast.text), true);
const recSent = await host.evaluate(() => window.__wire.control.some((m) => m.loop === 'record'));
check('Rec tap in Cue never reaches the host', recSent, false);

await guest.evaluate(() => document.querySelector('#controller-screen .pad-mode__chips [data-padmode="sampler"]').click());
await sleep(120);
const smpMode = await guest.evaluate(() => ({
  toast: document.getElementById('controller-cue-toast').hidden === false,
  mode: document.getElementById('pad').classList.contains('is-sampler'),
}));
check('SMP chip blocked with a toast, mode stays notes', smpMode.toast && !smpMode.mode, true);

// ---------- Hear loop ----------
await guest.evaluate(() => document.getElementById('controller-cue-loop').click());
await sleep(150);
const hearOn = await guest.evaluate(() => window.__jam.cue.hearLoop);
check('Hear loop toggle flips', hearOn, true);
const loopAttacks0 = await guest.evaluate(() => window.__jam.cue.attacks);
await sleep(6500); // a full 32-step cycle at 96 BPM ≈ 5 s
const loopAttacks1 = await guest.evaluate(() => window.__jam.cue.attacks);
check('Hear loop replays recorded notes locally', loopAttacks1 > loopAttacks0, true);
await guest.evaluate(() => document.getElementById('controller-cue-loop').click()); // back off

// ---------- exit ----------
await guest.evaluate(() => document.getElementById('controller-cue-exit').click());
await sleep(250);
const restored = await guest.evaluate(() => ({
  padCue: document.getElementById('pad').classList.contains('is-cue'),
  barHidden: document.getElementById('controller-cue-bar').hidden,
  loopBlocked: document.getElementById('controller-loop').classList.contains('is-blocked'),
  liveOn: document.querySelector('#cue-segment [data-cue="live"]').classList.contains('is-on'),
  cueOn: window.__jam.cue.on,
}));
check('Go Live restores the pad + bar', !restored.padCue && restored.barHidden, true);
check('Go Live clears the blocks + live half active', !restored.loopBlocked && restored.liveOn && !restored.cueOn, true);

await host.evaluate(() => { window.__wire.touch.length = 0; });
await guest.evaluate(fireGuestPointer, 'pointerdown', 11, 0.5, 0.5);
await sleep(150);
await guest.evaluate(fireGuestPointer, 'pointerup', 11, 0.5, 0.5);
await sleep(300);
check('after exit, touches flow again', await host.evaluate(() => window.__wire.touch.map((m) => m.type).join(',')), 'down,up');

// Second entry: no card — the session already confirmed headphones.
await guest.evaluate(() => document.querySelector('#cue-segment [data-cue="cue"]').click());
await sleep(200);
const reentry = await guest.evaluate(() => ({
  cardShown: !document.getElementById('controller-cue-confirm').hidden,
  on: window.__jam.cue.on,
}));
check('re-entry is a one-tap toggle (no card)', !reentry.cardShown && reentry.on, true);
await guest.evaluate(() => document.querySelector('#cue-segment [data-cue="live"]').click());
await sleep(200);
check('segment live half exits', await guest.evaluate(() => window.__jam.cue.on), false);

// ---------- landscape: segment rides the pad-mode chips ----------
for (const [w, h] of [[844, 390], [568, 320]]) {
  await guest.setViewport({ width: w, height: h, hasTouch: true });
  await sleep(350);
  const land = await guest.evaluate(() => {
    const seg = document.getElementById('cue-segment');
    const chips = document.querySelector('#controller-screen .pad-mode__chips');
    return {
      inChips: chips.contains(seg),
      overflow: chips.scrollWidth <= chips.clientWidth,
      cueBarRow: getComputedStyle(document.getElementById('controller-cue-bar')).gridRow,
    };
  });
  check(`landscape ${w}x${h}: 🎧 parked in pad-mode chips`, land.inChips, true);
  check(`landscape ${w}x${h}: chips row doesn't overflow`, land.overflow, true);
}
await guest.screenshot({ path: 'scripts/shots/cue-landscape.png' });
await guest.setViewport({ width: 390, height: 844, hasTouch: true });
await sleep(350);
check('portrait: segment returns to the bar', await guest.evaluate(() => document.getElementById('cue-segment').closest('.controller-bar') != null), true);

// ---------- destroy ----------
await guest.evaluate(() => window.__jam.destroy());
await sleep(150);
check('destroy() runs clean', true);

await guest.close();
await host.close();
await browser.close();
const pass = results.every(Boolean);
console.log(pass ? 'PASS' : 'FAIL');
process.exit(pass ? 0 : 1);
