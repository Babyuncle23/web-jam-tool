/**
 * Stuck-note probe: held Pad/Organ chords + mono bass + a recorded loop take
 * under bpmPreview ramps, commits and a rapid tempo series. After every
 * release and one full loop, no voice may still sound — a skipped 'up' tick
 * leaves a loop: voice ringing past its end step.
 *
 * Usage: node scripts/bpm-stuck-check.mjs  (dev server on :43117)
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const QUERY = process.argv[3] ?? '?role=host';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 30000,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});

let fails = 0;
const check = (name, actual, want) => {
  const ok = want === undefined ? Boolean(actual) : actual === want;
  if (!ok) fails += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${JSON.stringify(actual)}${want === undefined ? '' : ` (want ${JSON.stringify(want)})`}`);
};

try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log(`  [pageerror] ${e.message}`));
  await page.setViewport({ width: 390, height: 844 });
  await page.goto(`${BASE}/${QUERY}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('document.body.dataset.view === "host" && Boolean(globalThis.__jam)', { timeout: 20000 });
  await page.click('#splash-start');
  await page.waitForFunction('Boolean(globalThis.__jam && globalThis.__jam.audio)', { timeout: 20000 });
  await sleep(400);

  // Rec on then off — creates the host recorder so loopFor works.
  await page.click('#btn-loop');
  await sleep(300);
  await page.click('#btn-loop');
  await sleep(300);

  const setup = await page.evaluate(async () => {
    const Tone = globalThis.Tone;
    const jam = globalThis.__jam;
    const synth = jam.audio.synth;
    const rec = jam.loopFor('host');
    const transport = Tone.getTransport();
    transport.bpm.value = 120;
    transport.start(0);
    return { rec: Boolean(rec), sounding: synth.soundingNotes().length };
  });
  console.log('setup:', JSON.stringify(setup));

  /* ---- Scenario A: live held voices through a tempo series -------------
     Pad chord + organ chord + mono bass attack, tempo hammers, release. */
  const scenarioA = await page.evaluate(async () => {
    const jam = globalThis.__jam;
    const synth = jam.audio.synth;
    const engine = jam.audio.engine;
    const log = [];
    synth.attack({ id: 't:pad', instrument: 'pad', mode: 'chords', x: 0.3, y: 0.5 });
    synth.attack({ id: 't:organ', instrument: 'organ', mode: 'chords', x: 0.6, y: 0.5 });
    synth.attack({ id: 't:bass', instrument: 'bass', mode: 'single', x: 0.4, y: 0.5 });
    const sounding0 = synth.soundingNotes().map((n) => n.id);

    // Rapid preview ramps (the ≤14Hz slider path) then a commit.
    for (const b of [90, 140, 70, 160, 60, 110]) {
      engine.previewBpm(b);
      await new Promise((r) => setTimeout(r, 45));
      log.push(synth.soundingNotes().length);
    }
    engine.setBpm(140);
    await new Promise((r) => setTimeout(r, 80));
    engine.setBpm(80);
    await new Promise((r) => setTimeout(r, 80));
    // Release everything at the new tempo.
    synth.release('t:pad');
    synth.release('t:organ');
    synth.release('t:bass');
    await new Promise((r) => setTimeout(r, 500));
    return { sounding0, log, left: synth.soundingNotes().map((n) => ({ id: n.id, i: n.instrument })) };
  });
  console.log('scenarioA:', JSON.stringify(scenarioA));
  check('A: live voices attacked', scenarioA.sounding0.length, 3);
  check('A: all live voices released after tempo series', scenarioA.left.length, 0);

  /* ---- Scenario B: recorded loop notes under a tempo series ------------
     Record via capture() equivalent — direct recorder events are closest to
     what pad pointer writes produce. */
  const scenarioB = await page.evaluate(async () => {
    const jam = globalThis.__jam;
    const rec = jam.loopFor('host');
    const engine = jam.audio.engine;
    // Write a take through the same moveNote/restoreEvents path the UI uses:
    // simpler — use the recorder's public API via __jam if exposed, else direct
    // pad events. We emulate a take by pushing events via export/restore.
    const before = rec.exportEvents();
    const mk = (type, step, extra = {}) => ({ voiceId: `v${step}`, type, step, x: 0.4, y: 0.5, mode: 'chords', instrument: 'pad', direction: 'down', midi: 60, ...extra });
    rec.restoreEvents([...before,
      mk('on', 4), mk('up', 12, { voiceId: 'v4' }),
      mk('on', 20, { voiceId: 'v20b', instrument: 'bass', mode: 'single', midi: 40 }), mk('up', 24, { voiceId: 'v20b', instrument: 'bass', mode: 'single', midi: 40 }),
    ]);
    return { notes: rec.notes().map((n) => ({ id: n.voiceId, s: n.step, e: n.endStep })) };
  });
  console.log('scenarioB notes:', JSON.stringify(scenarioB));
  check('B: loop take restored', scenarioB.notes.length, 2);

  // Wait a full loop for the notes to sound, then hammer tempo while they ring.
  const soundingLoop = await page.evaluate(async () => {
    const synth = globalThis.__jam.audio.synth;
    const engine = globalThis.__jam.audio.engine;
    const seen = new Set();
    // Poll through a whole steady loop first — both notes' attack windows
    // definitely pass — then keep polling through the tempo churn.
    for (let i = 0; i < 30; i += 1) {
      for (const n of synth.soundingNotes()) seen.add(n.id);
      await new Promise((r) => setTimeout(r, 120));
    }
    for (const b of [180, 50, 160, 90, 200, 120]) {
      engine.previewBpm(b);
      await new Promise((r) => setTimeout(r, 160));
      for (const n of synth.soundingNotes()) seen.add(n.id);
    }
    engine.setBpm(120);
    return { seen: [...seen], now: synth.soundingNotes().map((n) => n.id) };
  });
  console.log('scenarioB sounding during tempo series:', JSON.stringify(soundingLoop));
  check('B: loop voices actually sounded', soundingLoop.seen.some((id) => id.startsWith('loop:')), true);

  /* The killer check: after the tempo settles, play through >1 full loop and
     confirm no loop voice rings past its recorded span. A skipped 'up' tick
     would leave the voice sounding at a step outside [step,endStep). */
  const orphans = await page.evaluate(async () => {
    const jam = globalThis.__jam;
    const synth = jam.audio.synth;
    const rec = jam.loopFor('host');
    const transport = globalThis.Tone.getTransport();
    const tps = (transport.PPQ || 192) / 4;
    const notes = rec.notes();
    const out = [];
    // Sample sounding voices at many transport positions across 2 loops.
    // transport.ticks is the exact clock position — getTicksAtTime(seconds)
    // stays drifted by steps after a mid-ramp churn, which would flag
    // correctly-released voices as orphans (the same projection that used
    // to drive #tick and skip 'up' events).
    for (let i = 0; i < 80; i += 1) {
      const step = (transport.ticks / tps) % 32;
      const covers = (n) => {
        const s = n.step;
        const e = (n.endStep ?? s + 1) % 32;
        /* ±0.6-step grace: a repeat callback can deliver a sliver after its
           transport.ticks moment, so an observation just past a boundary is
           delivery lag, not a skipped 'up'. The real bug rings ≥1 step to
           forever outside the span. */
        const G = 0.6;
        return s <= e ? step >= s - G && step < e + G : step >= s - G || step < e + G;
      };
      const frame = [];
      for (const v of synth.soundingNotes()) {
        if (!v.id.startsWith('loop:')) continue;
        const base = v.id.split(':').pop();
        const n = notes.find((m) => base.startsWith(m.voiceId));
        frame.push(`${v.id}@${step.toFixed(2)}`);
        if (n && !covers(n)) out.push({ id: v.id, atStep: +step.toFixed(2), span: [n.step, n.endStep] });
        else if (!n) out.push({ id: v.id, atStep: +step.toFixed(2), span: 'NO-MATCH' });
      }
      window.__frames = (window.__frames || []).concat(frame);
      await new Promise((r) => setTimeout(r, 90));
    }
    return out.slice(0, 12);
  });
  console.log('orphans:', JSON.stringify(orphans));
  check('B: no loop voice ringing outside its span', orphans.length, 0);
  if (orphans.length) {
    console.log('frames:', JSON.stringify(await page.evaluate(() => (window.__frames || []).slice(0, 60))));
  }

  /* ---- Scenario C: REC on, held live take across the seam during tempo
     change — the take's live preview voice must die on release. */
  const scenarioC = await page.evaluate(async () => {
    const jam = globalThis.__jam;
    const synth = jam.audio.synth;
    const engine = jam.audio.engine;
    synth.attack({ id: 't:hold', instrument: 'pad', mode: 'chords', x: 0.5, y: 0.5 });
    for (const b of [60, 190, 80]) {
      engine.previewBpm(b);
      await new Promise((r) => setTimeout(r, 60));
    }
    engine.setBpm(95);
    synth.release('t:hold');
    await new Promise((r) => setTimeout(r, 400));
    return { left: synth.soundingNotes().filter((n) => !n.id.startsWith('loop:')).map((n) => n.id) };
  });
  check('C: held live take released through tempo drag', scenarioC.left.length, 0);
} finally {
  await browser.close();
}
console.log(fails ? `\n${fails} FAIL` : '\nBPM STUCK-NOTE OK');
process.exitCode = fails ? 1 : 0;
