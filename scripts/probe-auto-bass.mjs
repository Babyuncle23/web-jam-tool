/**
 * Auto-bass smoke probe (puppeteer):
 *  1. Host boots, audio starts, tapping Auto starts the transport and writes
 *     real bass notes into the host loop (visible via notes() like any strip).
 *  2. Holding an F chord and tapping again re-rolls: the caption names the
 *     detected chord and the whole old line is swapped out.
 *  3. Auto notes delete like a musician's own — removeNote drops the count.
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const errors = [];

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 40000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
});

try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${BASE}/?role=host&lite=0`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => globalThis.__jam !== undefined, { timeout: 20000 });

  // Start audio through the real gesture path.
  await page.click('#splash-start');
  await page.waitForFunction(() => globalThis.__jam?.audio?.engine?.started === true, { timeout: 20000 });

  // Auto lives on the bass card — pick the bass chip to bring it up.
  await page.click('#instrument-row [data-instrument="bass"]');
  await sleep(200);

  // First roll: notes land in the host loop and the transport runs.
  await page.click('#btn-auto-bass');
  await sleep(300);
  const rolled = await page.evaluate(`({
    running: globalThis.__jam.audio.engine.transportRunning,
    bass: globalThis.__jam.loopFor('host').notes().filter((n) => n.instrument === 'bass'),
  })`);
  const placed = rolled.bass.every((n) => String(n.voiceId).startsWith('placed:host:'));
  if (!rolled.running || rolled.bass.length < 4 || !placed) {
    throw new Error(`auto bass did not write a line: ${JSON.stringify(rolled)}`);
  }
  console.log(`first roll wrote ${rolled.bass.length} bass notes`);

  // Wait a moment and confirm loop playback actually sounds them.
  const sounding = await page.evaluate(
    `new Promise((resolve) => setTimeout(() => {
      const rows = globalThis.__jam.audio.synth.soundingNotes();
      resolve(rows.filter((r) => r.instrument === 'bass' && String(r.id).startsWith('loop:')).length);
    }, 1500))`,
  );
  if (sounding < 1) throw new Error('rolled notes never sounded through the loop voice');

  // Second tap = re-roll: the old take leaves, a fresh one lands.
  await page.click('#btn-auto-bass');
  await sleep(300);
  const rerolled = await page.evaluate(`({
    bass: globalThis.__jam.loopFor('host').notes().filter((n) => n.instrument === 'bass'),
  })`);
  const oldIds = new Set(rolled.bass.map((n) => n.voiceId));
  if (!rerolled.bass.length || rerolled.bass.some((n) => oldIds.has(n.voiceId))) {
    throw new Error(`re-roll kept stale notes: ${JSON.stringify(rerolled)}`);
  }
  console.log('re-roll swapped the whole line');

  // Hold an F chord — the next roll must name it in the caption.
  await page.evaluate(`globalThis.__jam.audio.synth.attack({ id: 'probe:chord', midi: 65, mode: 'chords', instrument: 'pad', x: 0.29, y: 0.5 })`);
  await sleep(200);
  await page.click('#btn-auto-bass');
  await sleep(300);
  const named = await page.evaluate(`globalThis.__jam.label`);
  if (!/F/.test(named)) throw new Error(`held chord not detected, label: ${named}`);
  console.log(`held chord detected: ${named}`);
  await page.evaluate(`globalThis.__jam.audio.synth.release('probe:chord')`);

  // The written notes delete exactly like a musician's own strips.
  const deleted = await page.evaluate(`(() => {
    const rec = globalThis.__jam.loopFor('host');
    const before = rec.notes().filter((n) => n.instrument === 'bass');
    rec.removeNote(before[0].voiceId);
    const after = rec.notes().filter((n) => n.instrument === 'bass');
    return { before: before.length, after: after.length };
  })()`);
  if (deleted.after !== deleted.before - 1) throw new Error(`note did not delete: ${JSON.stringify(deleted)}`);
  console.log('auto notes delete like normal notes');

  // The roll shows the written strips on native scrollbars only — the
  // custom overlay is gone, and the fit zoom leaves no horizontal scroll.
  await page.click('#btn-notes');
  await sleep(400);
  const roll = await page.evaluate(`(() => {
    const tape = document.getElementById('host-note-tape');
    const before = tape.__rowPx;
    const applied = tape.__onZoomY?.(16);
    return {
      strips: tape.querySelectorAll('.roll__note').length,
      rail: Boolean(tape.querySelector('.roll__vscroll')),
      hScroll: tape.scrollWidth - tape.clientWidth,
      before,
      applied,
      after: tape.__rowPx,
      thinRows: tape.querySelector('.roll__row')?.style.height,
    };
  })()`);
  if (roll.rail) throw new Error('custom vscroll overlay is still in the roll');
  if (roll.hScroll > 1) throw new Error(`unexpected horizontal scroll at fit zoom: ${JSON.stringify(roll)}`);
  if (roll.applied !== 16 || roll.after !== 16 || roll.thinRows !== '16px') {
    throw new Error(`row zoom did not apply: ${JSON.stringify(roll)}`);
  }
  if (roll.strips < 1) throw new Error('rolled strips never rendered');
  console.log(`roll renders ${roll.strips} strips; row zoom 28→16 works`);

  // The sheet's top-row zoom buttons drive the same state as the wheel paths.
  const zoomBtns = await page.evaluate(`(() => {
    const tape = document.getElementById('host-note-tape');
    const row0 = tape.__rowPx;
    const step0 = tape.__stepPx;
    document.getElementById('host-roll-zoom-in')?.click();
    const row1 = tape.__rowPx;
    document.getElementById('host-roll-zoom-x-in')?.click();
    const step1 = tape.__stepPx;
    document.getElementById('host-roll-zoom-out')?.click();
    document.getElementById('host-roll-zoom-x-out')?.click();
    return { row0, row1, step0, step1, row2: tape.__rowPx, step2: tape.__stepPx };
  })()`);
  if (!(zoomBtns.row1 > zoomBtns.row0 && zoomBtns.step1 > zoomBtns.step0)) {
    throw new Error(`zoom-in buttons did not apply: ${JSON.stringify(zoomBtns)}`);
  }
  if (!(zoomBtns.row2 < zoomBtns.row1 && zoomBtns.step2 < zoomBtns.step1)) {
    throw new Error(`zoom-out buttons did not apply: ${JSON.stringify(zoomBtns)}`);
  }
  console.log(`zoom buttons work: rows ${zoomBtns.row0}→${zoomBtns.row1}→${zoomBtns.row2}, steps ${zoomBtns.step0.toFixed(1)}→${zoomBtns.step1.toFixed(1)}→${zoomBtns.step2.toFixed(1)}`);

  if (errors.length) throw new Error(errors.join(' | '));
  console.log('probe-auto-bass: all good');
} finally {
  await browser.close();
}
