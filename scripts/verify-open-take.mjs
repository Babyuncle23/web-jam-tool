/**
 * Open-take probe: while a finger is held during recording, the recorder's
 * armed 'on' must NOT start a loop voice — there is no note-off yet, so it
 * would drone until the 'up' step arrives. Expected: exactly one held organ
 * voice (the live finger) while held across a loop boundary; after the finger
 * lifts, the recorded strip plays on→up and ends.
 *
 * Usage: node scripts/verify-open-take.mjs
 */
import puppeteer from 'puppeteer-core';

const BASE_URL = process.argv[2] ?? 'http://127.0.0.1:43117';
const QUERY = process.argv[3] ?? '?role=host';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function instrumentVoices() {
  const Tone = globalThis.Tone;
  window.__voices = new Set();
  window.__attacks = 0;
  window.__releases = 0;
  for (const Ctor of [Tone.Synth, Tone.FMSynth]) {
    const proto = Ctor.prototype;
    const origAttack = proto.triggerAttack;
    const origRelease = proto.triggerRelease;
    proto.triggerAttack = function (...args) {
      window.__voices.add(this);
      window.__attacks += 1;
      this.__held = true;
      return origAttack.apply(this, args);
    };
    proto.triggerRelease = function (...args) {
      window.__releases += 1;
      this.__held = false;
      return origRelease.apply(this, args);
    };
  }
}

/** Backend-aware held count: Tone counts __held voices; native counts
 * non-stale leases (single mode = 1 note per lease row). */
function heldCount() {
  const synth = globalThis.__jam?.audio?.synth;
  if (synth?.backend === 'native') {
    return synth.leases().filter((row) => !row.stale).length;
  }
  let n = 0;
  for (const voice of window.__voices) if (voice.__held) n += 1;
  return n;
}

/** Backend-aware attack/release counters — nativeStats on the native rig. */
function counters() {
  const synth = globalThis.__jam?.audio?.synth;
  if (synth?.backend === 'native' && synth.nativeStats) {
    return { attacks: synth.nativeStats.started, releases: synth.nativeStats.released };
  }
  return { attacks: window.__attacks, releases: window.__releases };
}

function firePointer(type, pointerId, x, y) {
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
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800 });
page.on('pageerror', (error) => console.log(`  [pageerror] ${error.message}`));
await page.goto(`${BASE_URL}/${QUERY}`, { waitUntil: 'networkidle2' });
await page.evaluate(instrumentVoices);
await page.waitForSelector('#splash-start');
await page.evaluate(() => document.getElementById('splash-start').click());
await page.waitForFunction(() => document.getElementById('host-audio-status').dataset.state === 'online', {
  timeout: 20000,
});

// Picking an instrument no longer resets Notes/Chords — ask for single notes
// explicitly so one finger holds exactly one voice.
await page.evaluate(() => document.querySelector('#mode-row [data-mode="single"]')?.click());
await page.evaluate(() => document.querySelector('#instrument-row [data-instrument="organ"]')?.click());
await page.evaluate(() => document.getElementById('btn-loop').click()); // rec on
await sleep(200);
await page.evaluate(firePointer, 'pointerdown', 1, 0.5, 0.5);
await sleep(4600); // past the 2-bar boundary — the armed 'on' has fired at least once
const whileHeld = await page.evaluate(heldCount);
console.log(`held voices while finger down across boundary: ${whileHeld} (want 1 — only the live finger)`);
await page.evaluate(firePointer, 'pointerup', 1, 0.5, 0.5);
await sleep(300);
const justUp = await page.evaluate(heldCount);
console.log(`held voices right after finger up: ${justUp} (want 0 — nothing may keep ringing)`);
// The recorded strip must still play: count attacks across ~2.1 loops. The
// probe's ~4.6s hold exceeds the 4s loop (32 steps @120bpm), so the recorded
// 'up' saturates at attack+loopSteps-1 — a 31-step span whose release sits
// one step before its attack. "It ends at its own 'up'" therefore means a
// real on→up pair fires in steady state, not "nothing is held at this
// instant" — a one-loop window can sample mid-sustain or catch the first
// 'up' ticking before its 'on'.
const before = await page.evaluate(counters);
await sleep(8600);
const after = await page.evaluate(counters);
const attacksBefore = before.attacks;
const releasesBefore = before.releases;
const attacksAfter = after.attacks;
const releasesAfter = after.releases;
const attacksDuring = attacksAfter - attacksBefore;
const releasesDuring = releasesAfter - releasesBefore;
const loopPlayed = attacksDuring > 0;
// The saturated 'up' lags its 'on' by ~31 steps, so the last attack of the
// window hasn't released yet — ≥1 observed on→up pair proves no drone.
const loopEnded = releasesDuring >= 1 && releasesDuring >= attacksDuring - 1;
console.log(`loop voices attacked during the pass: ${attacksDuring} (want > 0 — the recording plays back)`);
console.log(`loop voices released during the pass: ${releasesDuring} (want ≥1 — the note ends at its own 'up' each cycle)`);

await page.evaluate(() => document.getElementById('btn-loop').click());
await page.evaluate(() => document.getElementById('btn-loop-clear').click());
await browser.close();
const pass = whileHeld === 1 && justUp === 0 && loopPlayed && loopEnded;
console.log(pass ? 'PASS' : 'FAIL');
process.exit(pass ? 0 : 1);
