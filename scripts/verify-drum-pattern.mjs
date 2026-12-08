/**
 * Drum pattern integrity check — the Breakbeat regression guard.
 *
 * Asserts that what the drum machine SCHEDULES matches the state grid:
 *   1. Fresh boot: every AudioBufferSourceNode.start() lands on a step the
 *      grid marks on (per-track, triplet-aware), all 32 steps tick.
 *   2. Pre-audio hydrate (deep link / continue card): the loaded grid,
 *      repeat and DRUM PITCH reach the machine when audio starts.
 *   3. Post-audio hydrate: machine grid mirrors the snapshot.
 *   4. Preset switching (drill → trap → break) writes both grids.
 *   5. Codec hardening: a raw compact doc hydrated without decodeSession
 *      expands sparse ±int rows instead of mangling them; object rows and
 *      char cells also read correctly.
 *
 *   node scripts/verify-drum-pattern.mjs [base-url]
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];
const ok = (name, cond, got = '') => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : ` — got ${JSON.stringify(got)}`}`);
  if (!cond) errors.push(name);
};

const ARGS = ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'];

function instrument() {
  window.__hits = { starts: [] };
  window.__bufIds = new WeakMap();
  window.__bufSeq = 0;
  const orig = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function (when = 0, ...rest) {
    let id = window.__bufIds.get(this.buffer);
    if (id === undefined) { id = ++window.__bufSeq; window.__bufIds.set(this.buffer, id); }
    window.__hits.starts.push({ buf: id, when, ctxNow: this.context.currentTime });
    return orig.call(this, when, ...rest);
  };
}

const gridStr = (row) => (row || []).map((c) => (c?.on ? (c.division === 3 ? '3' : '1') : '0')).join('');

/** Collect ~1.2 loops of scheduled hits, keyed to transport ticks → grid steps. */
async function captureHits(page, ms = 4800) {
  return page.evaluate(async (dur) => {
    const jam = globalThis.__jam;
    const transport = jam.audio.engine.tone.getTransport();
    const ppq = transport.PPQ || 192;
    const drumSteps = jam.sessionSnapshot().drumSteps;
    const before = window.__hits.starts.length;
    await new Promise((r) => setTimeout(r, dur));
    const perBuffer = {};
    for (const s of window.__hits.starts.slice(before)) {
      // floor, not round: a triplet's +1/3,+2/3 hits belong to their own step.
      const idx = ((Math.floor(transport.getTicksAtTime(s.when) / (ppq / 4) + 0.02) % drumSteps) + drumSteps) % drumSteps;
      (perBuffer[s.buf] = perBuffer[s.buf] || []).push(idx);
    }
    const stepSets = Object.values(perBuffer).map((v) => [...new Set(v)].sort((a, b) => a - b));
    return { stepSets, hits: window.__hits.starts.length - before };
  }, ms);
}

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'shell', protocolTimeout: 120000, args: ARGS });
try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('pageerror:', e.message));
  await page.evaluateOnNewDocument(instrument);
  await page.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(globalThis.__jam), { timeout: 60000 });

  /* ---------- 2. Pre-audio hydrate (the Chat-1 reorder path) ---------- */
  await page.evaluate(() => {
    globalThis.__jam.hydrateSession({
      v: 1, bpm: 130, root: 'E', scale: 'minor', noteSteps: 32, drumSteps: 32,
      drumPreset: '', drumRepeat: 1, drumPitch: -4,
      drums: {
        kick: [1, 7, 9, 17, 23, 25],
        snare: [5, 13, 21, 29],
        hat: [1, 5, 9, 13, 17, 21, 25, 29],
        clap: [13],
        openhat: [], tom: [], cowbell: [],
        rimshot: [3, -19],
      },
    });
  });
  await page.evaluate(() => document.getElementById('splash-start').click());
  await page.waitForFunction(() => document.getElementById('host-audio-status').dataset.state === 'online', { timeout: 60000 });
  await sleep(400);

  const pre = await page.evaluate(() => ({
    machinePitch: globalThis.__jam.audio.drums.pitch,
    statePitch: globalThis.__jam.sessionSnapshot().drumPitch,
    machine: Object.fromEntries(Object.entries(globalThis.__jam.audio.drums.grid).map(([t, r]) => [t, r.map((c) => (c.on ? (c.division === 3 ? '3' : '1') : '0')).join('')])),
    state: Object.fromEntries(Object.entries(globalThis.__jam.sessionSnapshot().drums).map(([t, row]) => [t, row.map((c) => (c.on ? (c.division === 3 ? '3' : '1') : '0')).join('')])),
  }));
  ok('pre-audio hydrate: machine grid mirrors state grid', JSON.stringify(pre.machine) === JSON.stringify(pre.state), { machine: pre.machine, state: pre.state });
  ok('pre-audio hydrate: drum pitch reaches the machine', pre.machinePitch === pre.statePitch, { machinePitch: pre.machinePitch, statePitch: pre.statePitch });
  ok('hydrated pattern: kick hits land on steps 0,6,8,16,22,24', pre.state.kick === '10000010100000001000001010000000', pre.state.kick);
  ok('hydrated pattern: rimshot step 2 + triplet at step 18', pre.state.rimshot === '00100000000000000030000000000000', pre.state.rimshot);

  /* ---------- 1. Fresh-pattern playback capture ---------- */
  // The splash tap auto-starts the transport — only click if it isn't running.
  await page.evaluate(() => {
    if (!globalThis.__jam?.audio?.engine?.transportRunning) document.getElementById('btn-transport').click();
  });
  await page.waitForFunction(() => globalThis.__jam?.audio?.engine?.transportRunning, { timeout: 10000 });
  const cap = await captureHits(page, 4800);
  // Expected on-steps per track (triplet cells count once here — timing is what matters).
  const expectedTracks = {};
  for (const [t, row] of Object.entries(pre.state)) {
    const steps = [];
    for (let i = 0; i < row.length; i += 1) if (row[i] !== '0') steps.push(i);
    if (steps.length) expectedTracks[t] = steps;
  }
  const seenAll = new Set(cap.stepSets.flat());
  const expectedAll = new Set(Object.values(expectedTracks).flat());
  const missing = [...expectedAll].filter((s) => !seenAll.has(s));
  ok(`scheduled hits cover every grid step (${cap.hits} hits)`, missing.length === 0, { missing });
  const spurious = [...seenAll].filter((s) => !expectedAll.has(s));
  ok('no scheduled hits on grid-off steps', spurious.length === 0, { spurious });
  const perBufferCounts = cap.stepSets.map((s) => s.length).sort((a, b) => a - b);
  const expectedCounts = Object.values(expectedTracks).map((s) => s.length).sort((a, b) => a - b);
  ok('per-voice hit counts match the grid', JSON.stringify(perBufferCounts) === JSON.stringify(expectedCounts), { perBufferCounts, expectedCounts });

  /* ---------- 3. Post-audio hydrate ---------- */
  const post = await page.evaluate(() => {
    globalThis.__jam.hydrateSession({
      v: 1, bpm: 100, root: 'C', scale: 'major', noteSteps: 32, drumSteps: 16,
      drumPreset: '', drumRepeat: 'off', drumPitch: 6,
      drums: { kick: [1, 9], snare: [5, 13], hat: [1, 3, 5, 7, 9, 11, 13, 15], clap: [], openhat: [], tom: [], cowbell: [], rimshot: [] },
    });
    return {
      machine: Object.fromEntries(Object.entries(globalThis.__jam.audio.drums.grid).map(([t, r]) => [t, r.slice(0, 16).map((c) => (c.on ? '1' : '0')).join('')])),
      machinePitch: globalThis.__jam.audio.drums.pitch,
      drumSteps: globalThis.__jam.drumSteps,
    };
  });
  ok('post-audio hydrate: 16-step kick lands 0,8', post.machine.kick === '1000000010000000', post.machine.kick);
  ok('post-audio hydrate: drumSteps = 16', post.drumSteps === 16, post.drumSteps);
  ok('post-audio hydrate: pitch synced', post.machinePitch === 6, post.machinePitch);

  /* ---------- 4. Preset switching post-load ---------- */
  const presets = await page.evaluate(async () => {
    const out = {};
    for (const id of ['drill', 'trap', 'break']) {
      const chip = [...document.querySelectorAll('[data-preset]')].find((c) => c.dataset.preset === id);
      chip?.click();
      await new Promise((r) => setTimeout(r, 150));
      const snap = globalThis.__jam.sessionSnapshot();
      const state = {};
      for (const [t, row] of Object.entries(snap.drums)) state[t] = row.map((c) => (c.on ? (c.division === 3 ? '3' : '1') : '0')).join('');
      const machine = {};
      for (const [t, r] of Object.entries(globalThis.__jam.audio.drums.grid)) machine[t] = r.map((c) => (c.on ? (c.division === 3 ? '3' : '1') : '0')).join('');
      out[id] = { state, machine, steps: snap.drumSteps, repeat: snap.drumRepeat, preset: snap.drumPreset };
    }
    return out;
  });
  ok('drill: machine mirrors state', JSON.stringify(presets.drill.machine) === JSON.stringify(presets.drill.state));
  ok('drill: triplets + rimshot landed', presets.drill.state.hat.includes('3') && presets.drill.state.rimshot.includes('1'), presets.drill.state);
  ok('drill: repeat defaults to 2 bars', presets.drill.repeat === 2, presets.drill.repeat);
  ok('trap: machine mirrors state', JSON.stringify(presets.trap.machine) === JSON.stringify(presets.trap.state));
  ok('break: machine mirrors state', JSON.stringify(presets.break.machine) === JSON.stringify(presets.break.state));
  ok('break: kick pattern is the break (0,3,10 …)', presets.break.state.kick === '1001000000100000', presets.break.state.kick);

  /* ---------- 5. Codec hardening: raw docs must not mangle ---------- */
  const codec = await page.evaluate(async () => {
    const { sanitizeSnapshot } = await import('/src/state/session-codec.js');
    const sparse = sanitizeSnapshot({
      v: 1, bpm: 120, root: 'C', scale: 'major', noteSteps: 32, drumSteps: 32,
      drums: { kick: [1, 4, 11], snare: [5, 13], hat: [-20], clap: [], openhat: [], tom: [], cowbell: [], rimshot: [] },
    });
    const dense = sanitizeSnapshot({
      bpm: 120, drumSteps: 32,
      drums: {
        kick: Array.from({ length: 32 }, (_, i) => ({ on: i === 2, division: 1 })),
        snare: '0000100000000000'.split(''),
      },
    });
    const k = sparse.drums.kick.map((c) => (c.on ? (c.division === 3 ? '3' : '1') : '0')).join('');
    const h = sparse.drums.hat.map((c) => (c.on ? (c.division === 3 ? '3' : '1') : '0')).join('');
    return {
      sparseKick: k,
      sparseHatTriplet: h[19] === '3',
      denseKickStep2: dense.drums.kick[2]?.on === true,
      strSnareStep4: dense.drums.snare[4]?.on === true,
    };
  });
  ok('raw sparse doc: kick expands to steps 0,3,10', codec.sparseKick === '10010000001000000000000000000000', codec.sparseKick);
  ok('raw sparse doc: negative index = triplet at step 19', codec.sparseHatTriplet === true, codec);
  ok('object rows still read (dense)', codec.denseKickStep2 === true, codec);
  ok('char cells still read', codec.strSnareStep4 === true, codec);

  if (errors.length) throw new Error(`${errors.length} check(s) failed`);
  console.log('DRUM PATTERN OK');
} finally {
  await browser.close();
}
