/**
 * Auto-bass smoke probe (puppeteer), the merged bass instrument:
 *  1. Host boots, audio starts, tapping Auto on the bass card starts the
 *     transport and writes real bass notes into the host loop, tracked in
 *     the autoIds.bass deck. There is no 808 deck or button anymore.
 *  2. A same-context re-roll REPLACES the whole bass layer (auto + manual)
 *     under one undo step; a wiped manual note surfaces the
 *     "Bass replaced · Undo" toast, and Undo restores the pre-roll layer.
 *  3. A hand-edited auto note drops out of its deck (adoption) — it counts
 *     as manual, so the next re-roll wipes it too and shows the toast.
 *  4. Preset / drum-kit changes rewind the variant deck (caption says the
 *     timbre + '· root'); same-context taps advance it.
 *  5. Rolling while the bass is muted lifts its own mute.
 *  6. Layout: #btn-auto-bass fits every viewport without overflow.
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const errors = [];
const results = [];
const check = (name, actual, want) => {
  const ok = want === undefined ? Boolean(actual) : actual === want;
  results.push(ok);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${JSON.stringify(actual)}${want === undefined ? '' : ` (want ${JSON.stringify(want)})`}`);
};

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 40000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox', '--mute-audio'],
});

try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${BASE}/?role=host&lite=0`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => globalThis.__jam !== undefined, { timeout: 20000 });

  // Start audio through the real gesture path.
  await page.click('#splash-start');
  await page.waitForFunction(() => globalThis.__jam?.audio?.engine?.started === true, { timeout: 20000 });

  const notesOf = (inst) => `globalThis.__jam.loopFor('host').notes().filter((n) => n.instrument === '${inst}')`;
  const tap = (inst) => page.click(`#instrument-row [data-instrument="${inst}"]`).then(() => sleep(250));
  // DOM clicks bypass the notes-sheet overlay — the buttons keep their
  // listeners but may sit behind the sheet in these scenarios.
  const autoClick = (id) => page.evaluate(`document.getElementById('${id}').click()`).then(() => sleep(400));

  // ---------- bass card: first roll -----------------------------------------
  await tap('bass');
  await autoClick("btn-auto-bass");
  await sleep(400);
  const rolled = await page.evaluate(`({
    running: globalThis.__jam.audio.engine.transportRunning,
    bass: ${notesOf('bass')},
    autoIds: globalThis.__jam.sessionSnapshot().autoIds,
    no808btn: !document.getElementById('btn-auto-808'),
    label: globalThis.__jam.label,
  })`);
  check('first bass roll: transport running', rolled.running, true);
  check('first bass roll: ≥4 bass notes', rolled.bass.length >= 4, true);
  check('first bass roll: placed voiceIds', rolled.bass.every((n) => String(n.voiceId).startsWith('placed:host:')));
  check('bass deck tracked', rolled.autoIds.bass.length, rolled.bass.length);
  check('no btn-auto-808 anywhere', rolled.no808btn, true);
  check('caption names a bass preset', /· (club|sub|spinz|drill|phonk|pluck) ·/.test(rolled.label), true);

  const sounding = await page.evaluate(
    `new Promise((resolve) => setTimeout(() => {
      const rows = globalThis.__jam.audio.synth.soundingNotes();
      resolve(rows.filter((r) => r.instrument === 'bass').length);
    }, 1500))`,
  );
  check('rolled bass notes sound through loop voice', sounding > 0, true);

  // ---------- same-context re-roll: swaps the deck, no toast ----------------
  await autoClick("btn-auto-bass");
  await sleep(400);
  const rerolled = await page.evaluate(`({
    bass: ${notesOf('bass')},
    snap: globalThis.__jam.sessionSnapshot(),
    toast: document.getElementById('host-toast').textContent.trim(),
    toastShown: !document.getElementById('host-toast').hidden,
  })`);
  const firstIds = new Set(rolled.bass.map((n) => n.voiceId));
  check('re-roll swapped the whole line', rerolled.bass.length > 0 && rerolled.bass.every((n) => !firstIds.has(n.voiceId)), true);
  check('re-roll tracked a fresh deck', rerolled.snap.autoIds.bass.length, rerolled.bass.length);
  check('pure-auto re-roll shows no replace toast', /Bass replaced/.test(rerolled.toast) && rerolled.toastShown, false);

  // ---------- adoption: a resized auto note leaves the deck -----------------
  await page.click('#btn-notes');
  await sleep(500);
  // Pick an auto bass strip and drag its resize grip by +2 steps — the
  // gesture is a plain pointer resize like any musician's own note.
  const adopted = await page.evaluate(`(() => {
    const tape = document.getElementById('host-note-tape');
    const snap = globalThis.__jam.sessionSnapshot();
    const ids = new Set(snap.autoIds.bass);
    const strip = [...tape.querySelectorAll('.roll__note')].find((s) => ids.has(s.dataset.voice));
    if (!strip) return { ok: false, why: 'no auto bass strip rendered', strips: tape.querySelectorAll('.roll__note').length };
    const grip = strip.querySelector('.roll__resize');
    if (!grip) return { ok: false, why: 'no resize grip' };
    const r = grip.getBoundingClientRect();
    const dx = tape.__stepPx * 2;
    const opts = (x, y) => ({ bubbles: true, pointerId: 7, pointerType: 'touch', clientX: x, clientY: y });
    grip.dispatchEvent(new PointerEvent('pointerdown', opts(r.x + 2, r.y + r.height / 2)));
    window.dispatchEvent(new PointerEvent('pointermove', opts(r.x + 2 + dx, r.y + r.height / 2)));
    window.dispatchEvent(new PointerEvent('pointerup', opts(r.x + 2 + dx, r.y + r.height / 2)));
    return { ok: true, voice: strip.dataset.voice };
  })()`);
  check('auto bass strip found in the roll', adopted.ok, true);
  await sleep(300);
  const afterResize = await page.evaluate(`({
    snap: globalThis.__jam.sessionSnapshot(),
    dur: globalThis.__jam.loopFor('host').notes().find((n) => n.voiceId === '${adopted.voice}')?.duration,
  })`);
  check('resize removed the note from the deck', afterResize.snap.autoIds.bass.includes(adopted.voice), false);
  await page.evaluate(`document.getElementById('host-notes-close').click()`); // close the sheet
  await page.waitForFunction(`document.getElementById('host-notes-sheet').hidden`, { timeout: 4000 });
  await sleep(250);

  // ---------- wipe-all: the adopted note counts as manual -------------------
  const preWipe = await page.evaluate(`(() => {
    const n = globalThis.__jam.loopFor('host').notes().find((x) => x.voiceId === '${adopted.voice}');
    return {
      bass: ${notesOf('bass')},
      adopted: n ? { step: n.step, endStep: n.endStep } : null,
    };
  })()`);
  await autoClick("btn-auto-bass");
  await sleep(400);
  const wiped = await page.evaluate(`({
    bass: ${notesOf('bass')},
    snap: globalThis.__jam.sessionSnapshot(),
    toast: document.getElementById('host-toast').textContent.trim(),
    toastShown: !document.getElementById('host-toast').hidden,
  })`);
  const preVoices = new Set(preWipe.bass.map((n) => String(n.voiceId).split('@@')[0]));
  const wipedVoices = wiped.bass.map((n) => String(n.voiceId).split('@@')[0]);
  check('wipe re-roll wrote a fresh line', wipedVoices.length > 0 && wipedVoices.every((id) => !preVoices.has(id)), true);
  check('adopted manual note was wiped', wipedVoices.includes(String(adopted.voice).split('@@')[0]), false);
  check('wipe shows "Bass replaced" toast', /Bass replaced/.test(wiped.toast) && wiped.toastShown, true);
  check('toast offers Undo', /Undo/.test(wiped.toast), true);

  // The toast's Undo restores the whole pre-roll layer in one tap.
  await page.evaluate(`document.querySelector('#host-toast .toast__action')?.click()`);
  await sleep(400);
  const undone = await page.evaluate(`({
    bass: ${notesOf('bass')},
  })`);
  check('Undo restores the pre-roll bass layer', undone.bass.length, preWipe.bass.length);
  check('Undo restores the adopted note (resized duration)',
    undone.bass.some((n) => n.step === preWipe.adopted?.step && n.endStep === preWipe.adopted?.endStep), true);

  // ---------- deck rewind: preset / kit change ------------------------------
  const rollLabel = async () => {
    await autoClick("btn-auto-bass");
    await sleep(400);
    return page.evaluate(`globalThis.__jam.label`);
  };
  const sameCtx = await rollLabel();
  check('same-context roll advances the deck', /· (bounce|walk|sync|deep|root)/.test(sameCtx), true);
  // Switch timbre → context key changes → deck restarts at 'root'.
  // (6-preset order: nth-of-type(2) is now `sub`; club sits at index 0.)
  await page.evaluate(`document.querySelector('.inst-card[data-card="bass"] .preset-chips button:nth-of-type(2)').click()`);
  await sleep(300);
  const presetLabel = await rollLabel();
  check('preset change rewinds deck + tags timbre', /· sub · root/.test(presetLabel), true);
  // Switch drum kit → same rewind.
  await page.evaluate(`document.querySelector('#host-screen [data-kit="kit2"]').click()`);
  await sleep(300);
  const kitLabel = await rollLabel();
  check('kit change rewinds the deck', /· sub · root/.test(kitLabel), true);
  await page.evaluate(`document.querySelector('#host-screen [data-kit="kit1"]').click()`);
  await sleep(200);

  // ---------- muted target lifts its own mute -------------------------------
  await page.evaluate(`document.querySelector('#instrument-cards [data-mix="mute"][data-voice="bass"]').click()`);
  await sleep(200);
  await autoClick("btn-auto-bass");
  await sleep(400);
  const liftMute = await page.evaluate(`globalThis.__jam.sessionSnapshot().mute.bass`);
  check('roll on muted bass lifts the mute', liftMute, false);

  // ---------- held chord still drives the detector ---------------------------
  // Live voices get folded into the recorder's take at the loop boundary —
  // attack + roll in one synchronous evaluate so the chord is still live
  // when rollAutoBass reads soundingNotes().
  await page.evaluate(`(() => {
    globalThis.__jam.audio.synth.attack({ id: 'probe:chord', midi: 65, mode: 'chords', instrument: 'pad', x: 0.29, y: 0.5 });
    document.getElementById('btn-auto-bass').click();
  })()`);
  await sleep(500);
  const named = await page.evaluate(`globalThis.__jam.label`);
  check('held chord detected in caption', /F/.test(named), true);
  await page.evaluate(`globalThis.__jam.audio.synth.release('probe:chord')`);

  // ---------- layout: the button fits every viewport -------------------------
  await tap('bass');
  for (const [w, h] of [[320, 568], [390, 844], [844, 390], [1366, 800]]) {
    await page.setViewport({ width: w, height: h });
    await sleep(350);
    const fit = await page.evaluate(`(() => {
      const btn = document.getElementById('btn-auto-bass');
      if (!btn) return { missing: true };
      const r = btn.getBoundingClientRect();
      const card = btn.closest('.inst-card');
      const cr = card?.getBoundingClientRect();
      return {
        w: Math.round(r.width), h: Math.round(r.height), vw: innerWidth, vh: innerHeight,
        cardOn: card?.classList.contains('is-on'),
        bottom: Math.round(r.bottom), right: Math.round(r.right), cardW: Math.round(cr?.width ?? 0),
        // The card column scrolls vertically — only horizontal bleed or a
        // collapsed button is a real overflow.
        overflow: r.right > innerWidth + 1 || r.width < 40 || r.height < 30 || r.width > (cr?.width ?? 0) + 1,
      };
    })()`);
    check(`layout ${w}x${h}: #btn-auto-bass visible, fits card`, fit.missing !== true && !fit.overflow, true);
    if (fit.overflow || fit.missing) console.log(`       ↳ ${JSON.stringify(fit)}`);
  }

  if (errors.length) throw new Error(errors.join(' | '));
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  if (failed) process.exit(1);
  console.log('probe-auto-bass: all good');
} finally {
  await browser.close();
}
