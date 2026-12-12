/**
 * Auto-bass smoke probe (puppeteer), both bass sources:
 *  1. Host boots, audio starts, tapping Auto on the bass card starts the
 *     transport and writes real bass notes into the host loop.
 *  2. The 808 card's Auto writes instrument:'808' notes into a SEPARATE
 *     autoIds deck — the bass line is untouched, and the other layer is
 *     auto-muted (reversible via the toast's Unmute).
 *  3. A hand-edited auto note drops out of its deck (adoption): re-roll
 *     keeps it while swapping the rest.
 *  4. Preset / drum-kit changes rewind the variant deck (caption says
 *     '· root'); same-context taps advance it.
 *  5. Solo transfer: soloing 808 then rolling bass moves solo to bass and
 *     mutes 808; Unmute restores both flags.
 *  6. Layout: #btn-auto-808 fits every viewport without overflow.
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
  })`);
  check('first bass roll: transport running', rolled.running, true);
  check('first bass roll: ≥4 bass notes', rolled.bass.length >= 4, true);
  check('first bass roll: placed voiceIds', rolled.bass.every((n) => String(n.voiceId).startsWith('placed:host:')));
  check('bass deck tracked', rolled.autoIds.bass.length, rolled.bass.length);
  check('808 deck empty', rolled.autoIds['808'].length, 0);

  const sounding = await page.evaluate(
    `new Promise((resolve) => setTimeout(() => {
      const rows = globalThis.__jam.audio.synth.soundingNotes();
      resolve(rows.filter((r) => r.instrument === 'bass').length);
    }, 1500))`,
  );
  check('rolled bass notes sound through loop voice', sounding > 0, true);

  // ---------- 808 card: separate deck + auto-mute of the other layer --------
  await tap('808');
  await autoClick("btn-auto-808");
  await sleep(400);
  const eight = await page.evaluate(`({
    eights: ${notesOf('808')},
    bass: ${notesOf('bass')},
    snap: globalThis.__jam.sessionSnapshot(),
    toast: document.getElementById('host-toast').textContent.trim(),
    toastShown: !document.getElementById('host-toast').hidden,
    label: globalThis.__jam.label,
  })`);
  check('808 roll wrote 808 notes', eight.eights.length >= 4, true);
  check('808 roll kept the bass line', eight.bass.length, rolled.bass.length);
  check('808 deck tracked separately', eight.snap.autoIds['808'].length, eight.eights.length);
  check('bass deck still tracked', eight.snap.autoIds.bass.length, rolled.bass.length);
  check('auto-mute: bass muted', eight.snap.mute.bass, true);
  check('auto-mute: toast shown', eight.toastShown, true);
  check('auto-mute: toast says Bass muted', /Bass muted/.test(eight.toast), true);
  check('caption names the 808 timbre', /· (sub|spinz|drill|phonk|pluck) ·/.test(eight.label), true);

  // The toast's Unmute restores the saved mix flags in one tap.
  await page.evaluate(`document.querySelector('#host-toast .toast__action')?.click()`);
  await sleep(200);
  const unmuted = await page.evaluate(`globalThis.__jam.sessionSnapshot().mute.bass`);
  check('Unmute restores the bass layer', unmuted, false);

  // Bass re-roll must not touch the 808 deck.
  await tap('bass');
  await autoClick("btn-auto-bass");
  await sleep(400);
  const rerolled = await page.evaluate(`({
    bass: ${notesOf('bass')},
    eights: ${notesOf('808')},
    snap: globalThis.__jam.sessionSnapshot(),
    toast: document.getElementById('host-toast').textContent.trim(),
  })`);
  const oldIds = new Set(rolled.bass.map((n) => n.voiceId));
  check('bass re-roll swapped the line', rerolled.bass.length > 0 && rerolled.bass.every((n) => !oldIds.has(n.voiceId)), true);
  check('bass re-roll kept the 808 line', rerolled.eights.length, eight.eights.length);
  check('auto-mute: 808 muted', rerolled.snap.mute['808'], true);
  check('auto-mute toast: 808 muted', /808 muted/.test(rerolled.toast), true);
  await page.evaluate(`document.querySelector('#host-toast .toast__action')?.click()`);
  await sleep(150);
  check('Unmute restores 808', await page.evaluate(`globalThis.__jam.sessionSnapshot().mute['808']`), false);

  // ---------- adoption: a resized auto note leaves the deck -----------------
  await tap('808');
  await page.click('#btn-notes');
  await sleep(500);
  // Pick an auto 808 strip and drag its resize grip by +2 steps — the
  // gesture is a plain pointer resize like any musician's own note.
  const adopted = await page.evaluate(`(() => {
    const tape = document.getElementById('host-note-tape');
    const snap = globalThis.__jam.sessionSnapshot();
    const ids = new Set(snap.autoIds['808']);
    const strip = [...tape.querySelectorAll('.roll__note')].find((s) => ids.has(s.dataset.voice));
    if (!strip) return { ok: false, why: 'no auto 808 strip rendered', strips: tape.querySelectorAll('.roll__note').length };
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
  check('auto 808 strip found in the roll', adopted.ok, true);
  await sleep(300);
  const afterResize = await page.evaluate(`({
    snap: globalThis.__jam.sessionSnapshot(),
    dur: globalThis.__jam.loopFor('host').notes().find((n) => n.voiceId === '${adopted.voice}')?.duration,
  })`);
  check('resize removed the note from the deck', afterResize.snap.autoIds['808'].includes(adopted.voice), false);
  // Re-roll: the adopted note must survive while the rest swap out.
  const preIds = new Set(await page.evaluate(`${notesOf('808')}.map((n) => n.voiceId)`));
  await page.evaluate(`document.getElementById('host-notes-close').click()`); // close the sheet
  await page.waitForFunction(`document.getElementById('host-notes-sheet').hidden`, { timeout: 4000 });
  await sleep(250);
  await autoClick("btn-auto-808");
  await sleep(400);
  const kept = await page.evaluate(`({
    eights: ${notesOf('808')},
    snap: globalThis.__jam.sessionSnapshot(),
  })`);
  check('adopted note survives re-roll', kept.eights.some((n) => n.voiceId === adopted.voice), true);
  check('other auto notes swapped', kept.eights.filter((n) => preIds.has(n.voiceId)).length, 1);
  check('adopted id not re-tracked', kept.snap.autoIds['808'].includes(adopted.voice), false);

  // ---------- deck rewind: preset / kit change ------------------------------
  const rollLabel = async () => {
    await autoClick("btn-auto-808");
    await sleep(400);
    return page.evaluate(`globalThis.__jam.label`);
  };
  const sameCtx = await rollLabel();
  check('same-context roll advances the deck', /· (bounce|walk|sync|deep|root)/.test(sameCtx), true);
  // Switch timbre → context key changes → deck restarts at 'root'.
  await page.evaluate(`document.querySelector('.inst-card[data-card="808"] .eight-presets button:nth-of-type(1)').click()`);
  await sleep(300);
  const presetLabel = await rollLabel();
  check('preset change rewinds deck + tags timbre', /· sub · root/.test(presetLabel), true);
  // Switch drum kit → same rewind.
  await page.evaluate(`document.querySelector('#host-screen [data-kit="kit2"]').click()`);
  await sleep(300);
  const kitLabel = await rollLabel();
  check('kit change rewinds the deck', /· sub · root/.test(kitLabel), true);
  await page.evaluate(`document.querySelector('#host-screen [data-kit="kit1"]').click()`);

  // ---------- muted target lifts its own mute -------------------------------
  await page.evaluate(`document.querySelector('#instrument-cards [data-mix="mute"][data-voice="808"]').click()`);
  await sleep(200);
  await autoClick("btn-auto-808");
  await sleep(400);
  const liftMute = await page.evaluate(`globalThis.__jam.sessionSnapshot().mute['808']`);
  check('roll on muted 808 lifts the mute', liftMute, false);

  // ---------- solo transfer --------------------------------------------------
  await page.evaluate(`document.querySelector('#instrument-cards [data-mix="solo"][data-voice="808"]').click()`);
  await sleep(200);
  await tap('bass');
  await autoClick("btn-auto-bass");
  await sleep(400);
  const soloXfer = await page.evaluate(`({
    snap: globalThis.__jam.sessionSnapshot(),
    toast: document.getElementById('host-toast').textContent.trim(),
  })`);
  check('solo moves to the rolled target', soloXfer.snap.solo.bass, true);
  check('soloed other layer muted', soloXfer.snap.mute['808'], true);
  check('solo flag cleared on muted layer', soloXfer.snap.solo['808'], false);
  await page.evaluate(`document.querySelector('#host-toast .toast__action')?.click()`);
  await sleep(200);
  const restored = await page.evaluate(`globalThis.__jam.sessionSnapshot()`);
  check('Unmute restores the 808 solo', restored.solo['808'], true);
  check('Unmute clears the transferred solo', restored.solo.bass, false);
  check('Unmute unmutes 808', restored.mute['808'], false);
  await page.evaluate(`document.querySelector('#instrument-cards [data-mix="solo"][data-voice="808"]').click()`);
  await sleep(150);

  // ---------- held chord still drives the detector ---------------------------
  await page.evaluate(`globalThis.__jam.audio.synth.attack({ id: 'probe:chord', midi: 65, mode: 'chords', instrument: 'pad', x: 0.29, y: 0.5 })`);
  await sleep(200);
  await autoClick("btn-auto-bass");
  await sleep(400);
  const named = await page.evaluate(`globalThis.__jam.label`);
  check('held chord detected in caption', /F/.test(named), true);
  await page.evaluate(`globalThis.__jam.audio.synth.release('probe:chord')`);

  // ---------- layout: the button fits every viewport -------------------------
  await tap('808');
  for (const [w, h] of [[320, 568], [390, 844], [844, 390], [1366, 800]]) {
    await page.setViewport({ width: w, height: h });
    await sleep(350);
    const fit = await page.evaluate(`(() => {
      const btn = document.getElementById('btn-auto-808');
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
    check(`layout ${w}x${h}: #btn-auto-808 visible, fits card`, fit.missing !== true && !fit.overflow, true);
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
