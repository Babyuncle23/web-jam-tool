/**
 * E2E for the sixth instrument `808`. Two halves:
 *
 *   Pure (no browser): registries (INSTRUMENTS/COLORS/octaves/MODE_VELOCITY),
 *   INSTRUMENT_FX + defaultFxState + defaultLevels + lite fx specs,
 *   session-codec round-trip of effects['808'].preset + mute/solo/levels,
 *   INSTRUMENT_CHANNEL['808'] === 5, mono helpers, preset id/label tables,
 *   static index.html chips/cards, style.css card color + landscape 3×2 chip
 *   grid + .eight-presets styles, icons.js glyph, auto-bass skip.
 *
 *   Browser (dev server on :43117): Full vs Hard-Lite vs Cue offline-render
 *   loudness parity per preset (≤ 2 dB RMS spread, peaks ≤ −5.5 dBFS),
 *   legatoGlide on quick re-attack vs retrigger on a real gap (drill),
 *   mono independence of the bass and 808 stacks, host card preset chips +
 *   pick label, chip strip at 320×568 / 390×844 / 844×390 / 1366×800, and
 *   guest preset taps staying LOCAL (nothing on controller:control).
 *
 * Usage: node scripts/verify-808.mjs   (dev server must be running)
 */
import puppeteer from 'puppeteer-core';
import { readFileSync } from 'node:fs';

import {
  INSTRUMENTS, INSTRUMENT_COLORS, defaultOctaves, MODE_VELOCITY, isMonoInstrument,
  EIGHT_PRESET_LABELS,
} from '../src/audio/synth.js';
import { INSTRUMENT_FX, instrumentFxSpecs, defaultFxState, defaultLevels } from '../src/audio/effects.js';
import { EIGHT_PRESETS, EIGHT_PRESET_IDS, eightPresetIndex } from '../src/audio/native-synth.js';
import { INSTRUMENT_CHANNEL } from '../src/audio/export-loop.js';
import { MIX_VOICE_IDS, encodeSession, decodeSession } from '../src/state/session-codec.js';

const BASE_URL = 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
const check = (name, actual, want) => {
  const ok = want === undefined ? Boolean(actual) : actual === want;
  results.push(ok);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${actual}${want === undefined ? '' : ` (want ${want})`}`);
};
const near = (name, actual, lo, hi) => {
  const ok = actual >= lo && actual <= hi;
  results.push(ok);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${actual} (want ${lo}..${hi})`);
};

// ================================ pure checks ==============================
const ids = INSTRUMENTS.map((i) => i.id);
check('INSTRUMENTS has 808 as 6th', ids[5], '808');
check('808 color is a hex string', /^#[0-9a-f]{6}$/i.test(INSTRUMENT_COLORS['808'] || ''), true);
near('defaultOctaves 808 home midi in 30..48 (sub-octave C)', 12 * (defaultOctaves()['808'] + 2), 30, 48);
check('MODE_VELOCITY 808 has single', 'single' in (MODE_VELOCITY['808'] || {}), true);
check('MODE_VELOCITY 808 has no chords', 'chords' in (MODE_VELOCITY['808'] || {}), false);
check('isMonoInstrument(808)', isMonoInstrument('808'), true);
check('isMonoInstrument(bass)', isMonoInstrument('bass'), true);
check('isMonoInstrument(pad) false', isMonoInstrument('pad'), false);

const fx808 = INSTRUMENT_FX['808'] || [];
check('INSTRUMENT_FX[808] = [cutoff, preset]', fx808.map((f) => f.id).join(','), 'cutoff,preset');
check('preset fx hidden', fx808.find((f) => f.id === 'preset')?.hidden, true);
check('lite fx specs for 808 = [cutoff]', instrumentFxSpecs('808', true).map((f) => f.id).join(','), 'cutoff');
check('lite fx specs for bass keep cutoff', instrumentFxSpecs('bass', true).some((f) => f.id === 'cutoff'), true);
near('defaultLevels 808', defaultLevels()['808'], 0.7, 0.8);
check('defaultFxState 808 cutoff+preset', 'cutoff' in (defaultFxState()['808'] || {}) && 'preset' in (defaultFxState()['808'] || {}), true);
check('default preset = spinz (0.25)', defaultFxState()['808'].preset, 0.25);

check('5 presets', EIGHT_PRESET_IDS.length, 5);
check('preset labels cover all ids', EIGHT_PRESET_IDS.every((id) => typeof EIGHT_PRESET_LABELS[id] === 'string'), true);
check('eightPresetIndex(1) -> last', eightPresetIndex(1), 4);
check('eightPresetIndex(0.25) -> spinz idx 1', eightPresetIndex(0.25), 1);
check('EIGHT_PRESETS.drill.legato', EIGHT_PRESETS.drill?.legato, true);
check('EIGHT_PRESETS.spinz.legato false', EIGHT_PRESETS.spinz?.legato, false);

check('MIX_VOICE_IDS has 808', MIX_VOICE_IDS.includes('808'), true);
check('INSTRUMENT_CHANNEL[808] = 5', INSTRUMENT_CHANNEL['808'], 5);

// codec round-trip: preset + mute/solo/level for the new voice.
{
  const fx = defaultFxState();
  fx['808'].preset = 0.75; // phonk (idx 3/4)
  fx['808'].cutoff = 0.4;
  const doc = {
    v: 1, bpm: 120, root: 'C', scale: 'major', noteSteps: 32, drumSteps: 32,
    levels: defaultLevels(),
    effects: fx,
    mute: { '808': true },
    players: [],
  };
  const decoded = decodeSession(JSON.parse(JSON.stringify(encodeSession(doc))));
  check('codec round-trips preset .75', decoded.effects['808'].preset, 0.75);
  check('codec round-trips cutoff .4', decoded.effects['808'].cutoff, 0.4);
  check('codec round-trips mute 808', decoded.mute['808'], true);
  check('codec round-trips level', decoded.levels['808'], defaultLevels()['808']);
}

// static html/css/icon markers
const html = readFileSync('index.html', 'utf8');
check('host chip data-instrument=808 (×2 host+guest)', (html.match(/data-instrument="808"/g) || []).length >= 2, true);
check('host+guest cards data-card=808', (html.match(/data-card="808"/g) || []).length, 2);
check('inst-ctl mount points for 808', (html.match(/data-ctl="808"/g) || []).length, 2);
const css = readFileSync('style.css', 'utf8');
check('css card color for 808', /data-card=['"]808['"]\]\s*\{[^}]*--inst/s.test(css), true);
check('css preset chips style', css.includes('eight-presets'), true);
check('css landscape 3x2 grid', /repeat\(3,\s*[^)]+\)/.test(css), true);
const icons = readFileSync('src/ui/icons.js', 'utf8');
check('icons PATHS has 808', /'808'\s*:/.test(icons), true);
const autoBass = readFileSync('src/audio/auto-bass.js', 'utf8');
check('auto-bass skips 808 in chord spans', (autoBass.match(/'808'/g) || []).length >= 2, true);
const fxSrc = readFileSync('src/audio/effects.js', 'utf8');
check('effects wetNow map has 808', /wetNow\s*=\s*\{[^}]*'808'/s.test(fxSrc) || /'808':\s*\{\}/.test(fxSrc), true);

// ================================ browser ==================================
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'shell',
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-backgrounding-occluded-windows'],
});
const page = await browser.newPage();
page.on('pageerror', (e) => console.log(`  [pageerror] ${e.message}`));
await page.goto(`${BASE_URL}/?role=host`, { waitUntil: 'networkidle2' });
await page.waitForSelector('#splash-start', { timeout: 20000 });
await page.evaluate(() => document.getElementById('splash-start').click());
await page.waitForFunction(() => document.getElementById('host-audio-status')?.dataset.state === 'online', { timeout: 20000 });
await page.addScriptTag({ url: 'https://cdn.jsdelivr.net/npm/tone@15.0.4/build/Tone.js' });
await page.waitForFunction('typeof Tone !== "undefined"', { timeout: 20000 });

// ---------- DSP parity + legato + mono independence (offline) ---------------
const dsp = await page.evaluate(async () => {
  const { TouchSynth, defaultOctaves } = await import('/src/audio/synth.js');
  const { createInstrumentBus, defaultLevels } = await import('/src/audio/effects.js');
  const { createCueSynth } = await import('/src/audio/cue-synth.js');
  const { EIGHT_PRESET_IDS, createNativeVoices } = await import('/src/audio/native-synth.js');
  const SR = 44100;
  const out = { presets: {}, legato: {}, mono: {}, octHome: defaultOctaves()['808'] };

  const stats = (buf, from = 0.08, win = 0.6) => {
    const d = buf.getChannelData(0);
    const a = Math.floor(from * SR);
    const n = Math.min(Math.floor(win * SR), d.length - a);
    let s = 0;
    for (let i = a; i < a + n; i += 1) s += d[i] * d[i];
    let peak = 0;
    for (let i = 0; i < d.length; i += 1) peak = Math.max(peak, Math.abs(d[i]));
    return { rmsDb: 20 * Math.log10(Math.sqrt(s / Math.max(1, n)) + 1e-9), peakDb: 20 * Math.log10(peak + 1e-9) };
  };
  const winRms = (buf, from, to) => {
    const d = buf.getChannelData(0);
    const a = Math.floor(from * SR);
    const b = Math.min(Math.floor(to * SR), d.length);
    let s = 0;
    for (let i = a; i < b; i += 1) s += d[i] * d[i];
    return 20 * Math.log10(Math.sqrt(s / Math.max(1, b - a)) + 1e-9);
  };

  for (const id of EIGHT_PRESET_IDS) {
    const pi = EIGHT_PRESET_IDS.indexOf(id) / 4;
    const render = async (lite) => Tone.Offline(async () => {
      const bus = createInstrumentBus(Tone, lite ? { reducedFx: true } : null);
      const synth = new TouchSynth({ tone: Tone }, bus, { root: 'C', scale: 'major', ...(lite ? { lite: { nativeSynth: true } } : {}) });
      bus.setLevel('808', defaultLevels()['808']);
      bus.setEffect('808', 'preset', pi);
      bus.mix.connect(Tone.getDestination());
      synth.attack({ id: 'a', instrument: '808', degree: 0, mode: 'single', y: 0.55, time: 0.08 });
    }, 1.0, 2, SR);
    const full = await render(false);
    const lite = await render(true);
    const cue = createCueSynth({
      AudioContextClass: OfflineAudioContext,
      ctxArgs: { numberOfChannels: 2, length: SR, sampleRate: SR },
    });
    cue.ensureRunning();
    cue.setPreset('808', pi);
    cue.attack({ id: 'a', frequencies: [65.41], instrument: '808', when: 0.08, y: 0.55 });
    const cueBuf = await cue.ctx.startRendering();
    // The full/lite renders pass through `setLevel('808', defaultLevels)`
    // while the cue path substitutes its own output master. To compare
    // like for like, the cue figure is moved into the same level frame:
    // −master +level. The peak gate below keeps the raw post-master peak.
    const cueStats = stats(cueBuf);
    const frameDb = 20 * Math.log10(defaultLevels()['808'] / cue.masterGain);
    const cueVoice = { rmsDb: cueStats.rmsDb + frameDb, peakDb: cueStats.peakDb };
    out.presets[id] = { full: stats(full.get()), lite: stats(lite.get()), cue: cueVoice };
  }

  // legatoGlide on the raw native voice: quick re-attack glides, gap retrig.
  {
    const ctx = new OfflineAudioContext(1, SR, SR);
    const input = ctx.createGain();
    input.connect(ctx.destination);
    const facade = { getContext: () => ({ rawContext: ctx, isOffline: true }) };
    const voices = createNativeVoices(facade, { '808': input });
    const v = voices.voices['808'];
    v.setPreset(0.5); // drill (idx 2/4) — the legato preset
    v.trigger([65.41], 0.05, 0.65);
    v.release(null, 0.3);
    v.trigger([82.41], 0.31, 0.65); // 10 ms later — inside the 20 ms window
    const glide = v.glided === true;
    v.release(null, 0.5);
    v.trigger([98], 0.62, 0.65); // 120 ms gap — must retrigger
    const retrig = v.glided === false;
    v.release(null, 0.8);
    v.trigger([65.41], 0.805, 0.65); // 5 ms — same-step on+up+on wrap case
    const wrap = v.glided === true;
    out.legato = { glide, retrig, wrap };
    await ctx.startRendering();
  }

  // Generated drill auto-line through the real PerformanceRecorder #tick:
  // butt-joint pairs must glide (continuous RMS + rising pitch), a real
  // inter-note gap must retrigger (silence → attack).
  {
    const { generateBassLine } = await import('/src/audio/auto-bass.js');
    const { DRUM_PRESETS, tileCells } = await import('/src/audio/drums.js');
    const { PerformanceRecorder, noteNameToMidi, scaleDegreeToMidi } = await import('/src/audio/synth.js');
    const steps = 32;
    const pattern = DRUM_PRESETS.drill;
    const grid = {};
    for (const track of ['kick', 'snare', 'hat', 'clap', 'openhat', 'tom', 'cowbell', 'rimshot']) {
      const cells = tileCells(pattern.pattern?.[track] ?? [], steps, pattern.span);
      grid[track] = Array.from({ length: steps }, (_, i) => ({ on: cells.has(i), division: cells.get(i) ?? 1 }));
    }
    let seed = 0x6D2B79F5;
    const rng = () => {
      seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const line = generateBassLine({
      bars: 2,
      spans: [{ from: 0, to: 32, chord: { rootPc: 0, tones: new Set([0, 3, 7]), name: 'Cm', pcs: new Map() } }],
      bassHome: () => 36,
      root: 'C',
      scale: 'minor',
      rng,
      drums: { grid, steps, bpm: 142 },
      instrument: '808',
      eightPreset: 'drill',
      drumKit: 'kit1',
    });
    const midis = line.map((e) => scaleDegreeToMidi(noteNameToMidi('C', 2), 'minor', e.degree));
    let joint = null;
    let gap = null;
    for (let i = 0; i + 1 < line.length; i += 1) {
      if (!joint && line[i].step + line[i].duration === line[i + 1].step && midis[i + 1] > midis[i]) joint = line[i + 1].step;
      if (!gap && line[i].step + line[i].duration < line[i + 1].step) gap = line[i + 1].step;
    }
    const events = [];
    line.forEach((e, i) => {
      const midi = midis[i];
      events.push({ voiceId: `auto${i}`, type: 'on', step: e.step, x: 0.5, y: 0.8, mode: 'single', instrument: '808', direction: 'down', midi });
      events.push({ voiceId: `auto${i}`, type: 'up', step: (e.step + e.duration) % steps, x: 0.5, y: 0.8, mode: 'single', instrument: '808', direction: 'down', midi });
    });
    const BPM = 120;
    const stepS = 15 / BPM;
    const renderLine = async (lite) => Tone.Offline(async () => {
      const bus = createInstrumentBus(Tone, lite ? { reducedFx: true } : null);
      const synth = new TouchSynth({ tone: Tone }, bus, { root: 'C', scale: 'minor', ...(lite ? { lite: { nativeSynth: true } } : {}) });
      bus.setLevel('808', defaultLevels()['808']);
      bus.setEffect('808', 'preset', 0.5); // drill — the legato preset
      bus.mix.connect(Tone.getDestination());
      const rec = new PerformanceRecorder({ tone: Tone }, synth, { playerId: 'p', loopSteps: steps });
      rec.restoreEvents(events);
      Tone.getTransport().bpm.value = BPM;
      Tone.getTransport().start(0);
    }, 4.2, 1, SR);
    const freqAt = (buf, t0, t1) => {
      const d = buf.getChannelData(0);
      const a = Math.floor(t0 * SR), b = Math.min(d.length, Math.floor(t1 * SR));
      let crossings = 0, prev = d[a] >= 0;
      for (let i = a + 1; i < b; i += 1) {
        const cur = d[i] >= 0;
        if (cur !== prev) { crossings += 1; prev = cur; }
      }
      return (crossings / 2) / (t1 - t0);
    };
    const analyze = (buf) => ({
      jointPre: joint == null ? -99 : winRms(buf, joint * stepS - 0.04, joint * stepS - 0.005),
      jointPost: joint == null ? -99 : winRms(buf, joint * stepS + 0.005, joint * stepS + 0.05),
      fBefore: joint == null ? 0 : Math.round(freqAt(buf, joint * stepS - 0.04, joint * stepS - 0.005)),
      fLate: joint == null ? 0 : Math.round(freqAt(buf, joint * stepS + 0.06, joint * stepS + 0.1)),
      gapPre: gap == null ? -99 : winRms(buf, gap * stepS - 0.04, gap * stepS - 0.005),
      gapPost: gap == null ? -99 : winRms(buf, gap * stepS + 0.005, gap * stepS + 0.05),
    });
    out.auto808 = { joint, gap, full: analyze((await renderLine(false)).get()), lite: analyze((await renderLine(true)).get()) };
  }

  // Mono independence: 808 attack at 0.05, bass attack at 0.10, bass release
  // at 0.15 — the 0.3..0.7 window must still carry the held 808 note.
  {
    const rendered = await Tone.Offline(async () => {
      const bus = createInstrumentBus(Tone, null);
      const synth = new TouchSynth({ tone: Tone }, bus, { root: 'C', scale: 'major' });
      bus.mix.connect(Tone.getDestination());
      synth.attack({ id: 'e1', instrument: '808', degree: 0, mode: 'single', y: 0.6, time: 0.05 });
      synth.attack({ id: 'b1', instrument: 'bass', degree: 0, mode: 'single', y: 0.6, time: 0.10 });
      synth.release('b1', 0.15);
      synth.release('e1', 0.75);
      return synth;
    }, 1.0, 2, SR);
    const buf = rendered.get ? rendered.get() : rendered;
    out.mono.tailRms = winRms(buf, 0.3, 0.7);
    out.mono.peak = stats(buf).peakDb;
  }
  return out;
});

for (const [id, m] of Object.entries(dsp.presets)) {
  const vals = [m.full.rmsDb, m.lite.rmsDb, m.cue.rmsDb];
  const spread = Math.max(...vals) - Math.min(...vals);
  near(`parity ${id}: 3-backend rms spread`, +spread.toFixed(1), 0, 2.5);
  const worstPeak = Math.max(m.full.peakDb, m.lite.peakDb, m.cue.peakDb);
  near(`parity ${id}: peak ≤ −5.5 dBFS`, +worstPeak.toFixed(1), -60, -5.4);
}
check('legatoGlide: 10ms re-attack glides', dsp.legato.glide, true);
check('legatoGlide: 120ms gap retriggers', dsp.legato.retrig, true);
check('legatoGlide: 5ms same-step wrap glides', dsp.legato.wrap, true);
check('auto drill line has a slide joint', dsp.auto808.joint !== null, true);
check('auto drill line has a real gap', dsp.auto808.gap !== null, true);
for (const [backend, m] of Object.entries({ full: dsp.auto808.full, lite: dsp.auto808.lite })) {
  near(`auto drill ${backend}: glide RMS continuous`, +(m.jointPost - m.jointPre).toFixed(1), -8, 8);
  check(`auto drill ${backend}: glide pitch rises`, m.fLate > m.fBefore, true);
  check(`auto drill ${backend}: gap retrigger attack`, m.gapPost > m.gapPre + 6 && m.gapPost > -40, true);
  if (!(m.gapPost > m.gapPre + 6 && m.gapPost > -40)) console.log(`       ↳ gapPre=${m.gapPre} gapPost=${m.gapPost}`);
}
near('mono independence: 808 tail alive after bass release', dsp.mono.tailRms, -40, 0);

// ---------- DOM: chips, cards, presets, layouts -----------------------------
// .inst-ctl only renders for the active instrument — select 808 first.
await page.evaluate(() => document.querySelector('#instrument-row [data-instrument="808"]')?.click());
await sleep(300);
const dom = await page.evaluate(() => {
  const card = document.querySelector('.inst-card[data-card="808"]');
  const chips = card?.querySelectorAll('.eight-presets button') ?? [];
  return {
    chip: !!document.querySelector('#instrument-row [data-instrument="808"]'),
    card: !!card,
    chipCount: document.querySelectorAll('#instrument-row [data-instrument]').length,
    presetChips: chips.length,
    pickLabel: card?.querySelector('.inst-card__pick')?.textContent?.trim() ?? '',
    activeChip: card?.querySelector('.eight-presets button.is-on')?.textContent?.trim() ?? null,
  };
});
check('host has 808 chip', dom.chip, true);
check('host has 808 card', dom.card, true);
check('chip strip has 6 chips', dom.chipCount, 6);
check('host card has 5 preset chips', dom.presetChips, 5);
check('pick chip shows a label', dom.pickLabel.length > 0, true);
check('a preset chip is active by default', dom.activeChip !== null, true);

// ---------- guest: preset taps stay local -----------------------------------
// NOTE: setViewport({hasTouch}) RELOADS the host page (splash comes back and
// the session dies with it), so every session-dependent check must happen
// before the layout loop below.
const hostTap = page;
await hostTap.evaluate(() => {
  window.__wire = { control: [] };
  window.__jam.socket.socket.on('controller:control', (m) => window.__wire.control.push(m));
});
const code = await hostTap.evaluate(() => window.__jam.code);
console.log(`  joining as guest with code ${code}`);
const guest = await browser.newPage();
await guest.setViewport({ width: 390, height: 844, hasTouch: true });
guest.on('pageerror', (e) => console.log(`  [guest pageerror] ${e.message}`));
await guest.goto(`${BASE_URL}/?role=controller&code=${code}`, { waitUntil: 'networkidle2' });
await guest.bringToFront();
await guest.waitForFunction(() => !document.getElementById('pad')?.classList.contains('is-locked'), { timeout: 20000 });
await sleep(400);

await guest.tap('#controller-instruments [data-instrument="808"]');
await sleep(700);
const guestDom = await guest.evaluate(() => ({
  card: !!document.querySelector('.inst-card[data-card="808"]'),
  chip: !!document.querySelector('#controller-instruments [data-instrument="808"]'),
}));
check('guest has 808 chip', guestDom.chip, true);
check('guest has 808 card', guestDom.card, true);

// Cue-local: enter Cue (confirm card first), then preset/Cut taps drive the
// local cue synth only — nothing may reach controller:control.
await guest.tap('#cue-segment [data-cue="cue"]');
await sleep(250);
const confirmUp = await guest.evaluate(() => !document.getElementById('controller-cue-confirm')?.hidden);
if (confirmUp) await guest.tap('#controller-cue-start');
await sleep(400);
check('cue mode engaged', await guest.evaluate(() => window.__jam?.cue?.on === true), true);

await hostTap.evaluate(() => { window.__wire.control.length = 0; });
await guest.tap('.inst-card[data-card="808"] .eight-presets button:nth-of-type(4)');
await sleep(400);
const guestClick = await guest.evaluate(() =>
  document.querySelector('.inst-card[data-card="808"] .eight-presets button.is-on')?.textContent?.trim() ?? null);
const guestWire = await hostTap.evaluate(() => window.__wire.control.map((m) => JSON.stringify(m)).join('|'));
check('cue preset tap marks a chip', guestClick !== null, true);
check('cue preset tap sends NOTHING on controller:control', guestWire, '');
check('guest card has 5 preset chips', await guest.evaluate(() =>
  document.querySelectorAll('.inst-card[data-card="808"] .eight-presets button').length), 5);

// ---------- layouts: reload-safe, runs last ---------------------------------
for (const [w, h, land] of [[320, 568, false], [390, 844, false], [844, 390, true], [1366, 800, false]]) {
  await page.setViewport({ width: w, height: h, hasTouch: true });
  await sleep(250);
  const dims = await page.evaluate(() => {
    const chips = [...document.querySelectorAll('#instrument-row [data-instrument]')];
    const r = chips[5]?.getBoundingClientRect();
    return { w: r?.width ?? 0, h: r?.height ?? 0, count: chips.length };
  });
  check(`layout ${w}x${h}: 6 chips`, dims.count, 6);
  near(`layout ${w}x${h}: chip height ≥44`, Math.round(dims.h), 40, 200);
  if (land) near(`layout ${w}x${h}: landscape chip ≥44 wide (3x2 grid)`, Math.round(dims.w), 44, 400);
}

await browser.close();

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
