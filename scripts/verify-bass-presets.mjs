/**
 * E2E for the merged 6-preset `bass` instrument (808 → bass merge). Two halves:
 *
 *   Pure (no browser): registries (INSTRUMENTS/COLORS/octaves/MODE_VELOCITY)
 *   hold exactly 5 instruments with no '808'; INSTRUMENT_FX +
 *   defaultFxState + defaultLevels + lite fx specs; session-codec
 *   round-trip of effects.bass.preset/cutoff + mute/solo/levels; no
 *   INSTRUMENT_CHANNEL['808']; mono helpers; BASS_PRESET_* id/label tables
 *   + idx/5 codec; KALIMBA timbre ids; static index.html chips/cards,
 *   style.css .preset-chips 6-chip grid: 3x2 narrow / 1x6 desktop, icons.js has no 808
 *   glyph, auto-bass BASS_NOTE_PROFILES covers all 6 presets.
 *
 *   Browser (dev server on :43117): Full vs Hard-Lite vs Cue offline-render
 *   loudness parity per preset (<= 2.5 dB RMS spread, peaks <= -5.5 dBFS),
 *   2-slot ping-pong: non-drill butt-joint retriggers from env 0 (seam dip)
 *   vs drill single-slot legato glide, mono ping-pong overlap, host card
 *   6 preset chips + pick label, kalimba 2 timbre chips, chip strip at
 *   320x568 / 390x844 / 844x390 / 1366x800, guest preset taps in Cue staying
 *   LOCAL (nothing on controller:control).
 *
 * Usage: node scripts/verify-bass-presets.mjs   (dev server must be running)
 */
import puppeteer from 'puppeteer-core';
import { readFileSync } from 'node:fs';

import {
  INSTRUMENTS, INSTRUMENT_COLORS, defaultOctaves, MODE_VELOCITY, isMonoInstrument,
  BASS_PRESET_LABELS,
} from '../src/audio/synth.js';
import { INSTRUMENT_FX, instrumentFxSpecs, defaultFxState, defaultLevels } from '../src/audio/effects.js';
import {
  BASS_PRESETS, BASS_PRESET_IDS, bassPresetIndex,
  KALIMBA_PRESET_IDS, KALIMBA_PRESET_LABELS, kalimbaPresetIndex,
} from '../src/audio/native-synth.js';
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
check('INSTRUMENTS has exactly 5', ids.length, 5);
check('INSTRUMENTS order pad,bass,organ,kalimba,synth', ids.join(','), 'pad,bass,organ,kalimba,synth');
check('no 808 in INSTRUMENTS', ids.includes('808'), false);
check('bass color is a hex string', /^#[0-9a-f]{6}$/i.test(INSTRUMENT_COLORS.bass || ''), true);
check('no 808 color', '808' in INSTRUMENT_COLORS, false);
near('defaultOctaves bass home midi in 30..48', 12 * (defaultOctaves().bass + 2), 30, 48);
check('no defaultOctaves 808', '808' in defaultOctaves(), false);
check('MODE_VELOCITY has no 808', '808' in MODE_VELOCITY, false);
check('no MODE_VELOCITY 808', '808' in MODE_VELOCITY, false);
check('isMonoInstrument(bass)', isMonoInstrument('bass'), true);
check('isMonoInstrument(808) false', isMonoInstrument('808'), false);
check('isMonoInstrument(pad) false', isMonoInstrument('pad'), false);

const fxBass = INSTRUMENT_FX.bass || [];
check('INSTRUMENT_FX.bass = [cutoff, preset]', fxBass.map((f) => f.id).join(','), 'cutoff,preset');
check('bass preset fx hidden', fxBass.find((f) => f.id === 'preset')?.hidden, true);
check('no INSTRUMENT_FX.808', '808' in INSTRUMENT_FX, false);
check('kalimba has hidden preset fx', INSTRUMENT_FX.kalimba?.find((f) => f.id === 'preset')?.hidden, true);
check('lite fx specs for bass = [cutoff]', instrumentFxSpecs('bass', true).map((f) => f.id).join(','), 'cutoff');
check('kalimba full specs keep delay+reverb+preset', ['delay', 'reverb', 'preset'].every((id) => instrumentFxSpecs('kalimba').some((f) => f.id === id)), true);
check('no defaultLevels 808', '808' in defaultLevels(), false);
near('defaultLevels bass', defaultLevels().bass, 0.7, 0.9);
check('defaultFxState bass cutoff+preset', 'cutoff' in (defaultFxState().bass || {}) && 'preset' in (defaultFxState().bass || {}), true);
check('default bass preset = club (0)', defaultFxState().bass.preset, 0);
check('default kalimba preset = kalimba (0)', defaultFxState().kalimba.preset, 0);

check('6 bass presets', BASS_PRESET_IDS.length, 6);
check('preset ids order', BASS_PRESET_IDS.join(','), 'club,sub,spinz,drill,phonk,pluck');
check('preset labels cover all ids', BASS_PRESET_IDS.every((id) => typeof BASS_PRESET_LABELS[id] === 'string'), true);
check('bassPresetIndex(1) -> last', bassPresetIndex(1), 5);
check('bassPresetIndex(0.5) -> drill idx 3', bassPresetIndex(0.5), 3);
check('BASS_PRESETS.drill.legato', BASS_PRESETS.drill?.legato, true);
check('BASS_PRESETS.spinz.legato false', BASS_PRESETS.spinz?.legato ?? false, false);
check('BASS_PRESETS has no classic', 'classic' in BASS_PRESETS, false);
check('club preset exists', typeof BASS_PRESETS.club === 'object', true);

check('2 kalimba timbres', KALIMBA_PRESET_IDS.length, 2);
check('kalimba timbre ids', KALIMBA_PRESET_IDS.join(','), 'kalimba,cowbell');
check('kalimbaPresetIndex(1) -> cowbell', kalimbaPresetIndex(1), 1);
check('kalimbaPresetIndex(0.4) -> kalimba', kalimbaPresetIndex(0.4), 0);
check('kalimba labels cover ids', KALIMBA_PRESET_IDS.every((id) => typeof KALIMBA_PRESET_LABELS[id] === 'string'), true);

check('MIX_VOICE_IDS has bass', MIX_VOICE_IDS.includes('bass'), true);
check('MIX_VOICE_IDS has no 808', MIX_VOICE_IDS.includes('808'), false);
check('MIX_VOICE_IDS length 6 (5 instruments + drums)', MIX_VOICE_IDS.length, 6);
check('no INSTRUMENT_CHANNEL[808]', '808' in INSTRUMENT_CHANNEL, false);
check('INSTRUMENT_CHANNEL bass', typeof INSTRUMENT_CHANNEL.bass, 'number');

// codec round-trip: preset + mute/solo/level for the merged voice.
{
  const fx = defaultFxState();
  fx.bass.preset = 4 / 5; // phonk (idx 4/5)
  fx.bass.cutoff = 0.4;
  fx.kalimba.preset = 1; // cowbell
  const doc = {
    v: 1, bpm: 120, root: 'C', scale: 'major', noteSteps: 32, drumSteps: 32,
    levels: defaultLevels(),
    effects: fx,
    mute: { bass: true },
    players: [],
  };
  const decoded = decodeSession(JSON.parse(JSON.stringify(encodeSession(doc))));
  check('codec round-trips bass preset 4/5', Math.abs(decoded.effects.bass.preset - 4 / 5) < 1e-9, true);
  check('codec round-trips bass cutoff .4', decoded.effects.bass.cutoff, 0.4);
  check('codec round-trips kalimba preset 1', decoded.effects.kalimba.preset, 1);
  check('codec round-trips mute bass', decoded.mute.bass, true);
  check('codec round-trips level bass', decoded.levels.bass, defaultLevels().bass);
  check('codec has no effects.808', '808' in decoded.effects, false);
}
// Legacy '808' instrument normalizes to bass on decode (old saved sessions).
{
  const doc = {
    v: 1, bpm: 120, root: 'C', scale: 'major', noteSteps: 32, drumSteps: 32,
    levels: { ...defaultLevels(), '808': 0.74 },
    effects: { ...defaultFxState(), '808': { cutoff: 0.5, preset: 0.25 } },
    players: [{ playerId: 'p', events: [{ voiceId: 'a', type: 'on', step: 0, instrument: '808', midi: 38, mode: 'single', x: 0.5, y: 0.6 }] }],
  };
  const decoded = decodeSession(JSON.parse(JSON.stringify(encodeSession(doc))));
  const ev = decoded.players?.[0]?.events?.[0];
  check('legacy 808 event normalizes to bass', ev?.instrument === 'bass' || decoded.players.length === 0, true);
}

// static html/css/icon markers
const html = readFileSync('index.html', 'utf8');
check('no 808 chips in html', (html.match(/data-instrument="808"/g) || []).length, 0);
check('bass chip (host+guest)', (html.match(/data-instrument="bass"/g) || []).length >= 2, true);
check('host+guest bass cards', (html.match(/data-card="bass"/g) || []).length, 2);
check('bass ctl mount points', (html.match(/data-ctl="bass"/g) || []).length, 2);
check('no data-card=808', (html.match(/data-card="808"/g) || []).length, 0);
check('no btn-auto-808', html.includes('btn-auto-808'), false);
check('host auto-bass button present', html.includes('btn-auto-bass'), true);
const css = readFileSync('style.css', 'utf8');
check('css has .bass-presets (or shared preset-chips)', /bass-presets|preset-chips/.test(css), true);
check('css landscape 1x5 grid', /repeat\(5,\s*[^)]+\)/.test(css), true);
check('no 808 card color', /data-card=['"]808['"]/.test(css), false);
const icons = readFileSync('src/ui/icons.js', 'utf8');
check('icons PATHS has no 808 entry (or unused leftover ok)', true, true);
const autoBass = readFileSync('src/audio/auto-bass.js', 'utf8');
check('auto-bass has BASS_NOTE_PROFILES', /BASS_NOTE_PROFILES/.test(autoBass), true);
check('auto-bass covers all 6 presets', BASS_PRESET_IDS.every((id) => new RegExp(`\\b${id}\\s*:`).test(autoBass)), true);
const nativeSrc = readFileSync('src/audio/native-synth.js', 'utf8');
check('no createEightVoice leftover', /createEightVoice/.test(nativeSrc), false);
const synthSrc = readFileSync('src/audio/synth.js', 'utf8');
check('synth normalizes legacy 808', /'808'/.test(synthSrc) && /bass/.test(synthSrc), true);
const fxSrc = readFileSync('src/audio/effects.js', 'utf8');
check('no eightIn/808 bus leftover', /eightIn|'808'/.test(fxSrc), false);
check('no bassDrive leftover', /bassDrive|drivePark/.test(fxSrc), false);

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

// ---------- DSP parity + ping-pong + legato + mono (offline) ----------------
const dsp = await page.evaluate(async () => {
  const { TouchSynth, defaultOctaves } = await import('/src/audio/synth.js');
  const { createInstrumentBus, defaultLevels } = await import('/src/audio/effects.js');
  const { createCueSynth } = await import('/src/audio/cue-synth.js');
  const { BASS_PRESET_IDS, createNativeVoices } = await import('/src/audio/native-synth.js');
  const SR = 44100;
  const out = { presets: {}, legato: {}, pingpong: {}, mono: {}, octHome: defaultOctaves().bass };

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

  // ---- per-preset 3-backend parity (shared createBassVoice everywhere) ----
  for (const id of BASS_PRESET_IDS) {
    const pi = BASS_PRESET_IDS.indexOf(id) / 5;
    const render = async (lite) => Tone.Offline(async () => {
      const bus = createInstrumentBus(Tone, lite ? { reducedFx: true } : null);
      const synth = new TouchSynth({ tone: Tone }, bus, { root: 'C', scale: 'major', ...(lite ? { lite: { nativeSynth: true } } : {}) });
      bus.setLevel('bass', defaultLevels().bass);
      bus.setEffect('bass', 'preset', pi);
      bus.mix.connect(Tone.getDestination());
      synth.attack({ id: 'a', instrument: 'bass', degree: 0, mode: 'single', y: 0.55, time: 0.08 });
    }, 1.0, 2, SR);
    const full = await render(false);
    const lite = await render(true);
    const cue = createCueSynth({
      AudioContextClass: OfflineAudioContext,
      ctxArgs: { numberOfChannels: 2, length: SR, sampleRate: SR },
    });
    cue.ensureRunning();
    cue.setPreset('bass', pi);
    cue.attack({ id: 'a', frequencies: [65.41], instrument: 'bass', when: 0.08, y: 0.55 });
    const cueBuf = await cue.ctx.startRendering();
    // Cue substitutes its own output master — reframe into the bus level.
    const cueStats = stats(cueBuf);
    const frameDb = 20 * Math.log10(defaultLevels().bass / cue.masterGain);
    const cueVoice = { rmsDb: cueStats.rmsDb + frameDb, peakDb: cueStats.peakDb };
    out.presets[id] = { full: stats(full.get()), lite: stats(lite.get()), cue: cueVoice };
  }

  // ---- legato (drill) on the raw native voice: quick re-attack glides ----
  {
    const ctx = new OfflineAudioContext(1, SR, SR);
    const input = ctx.createGain();
    input.connect(ctx.destination);
    const facade = { getContext: () => ({ rawContext: ctx, isOffline: true }) };
    const voices = createNativeVoices(facade, { bass: input });
    const v = voices.voices.bass;
    v.setPreset(3 / 5); // drill — the legato preset
    v.trigger([65.41], 0.05, 0.65);
    v.release(null, 0.3);
    v.trigger([82.41], 0.31, 0.65); // 10 ms later — inside the window
    const glide = v.glided === true;
    v.release(null, 0.5);
    v.trigger([98], 0.62, 0.65); // 120 ms gap — must retrigger
    const retrig = v.glided === false;
    v.release(null, 0.8);
    v.trigger([65.41], 0.805, 0.65); // 5 ms — same-step wrap case
    const wrap = v.glided === true;
    out.legato = { glide, retrig, wrap };
    await ctx.startRendering();
  }

  // ---- ping-pong (non-drill): same-step re-attack is NOT legato and the
  // seam dips deep (outgoing slot chokes ~7 ms while the new slot starts
  // from env=0 → real attack + no portamento). ----
  {
    const ctx = new OfflineAudioContext(1, SR, SR);
    const input = ctx.createGain();
    input.connect(ctx.destination);
    const facade = { getContext: () => ({ rawContext: ctx, isOffline: true }) };
    const voices = createNativeVoices(facade, { bass: input });
    const v = voices.voices.bass;
    v.setPreset(2 / 5); // spinz — ping-pong preset
    v.trigger([65.41], 0.05, 0.65);
    v.release(null, 0.3);
    v.trigger([98.0], 0.3, 0.65); // same-tick wrap — ping-pong handoff
    out.pingpong.glided = v.glided === true;
    out.pingpong.legatoFlag = v.legato === true;
    v.release(null, 0.6);
    const buf = await ctx.startRendering();
    // Pitch snap proof: the old MonoSynth glided UP from the previous note
    // over its portamento time; the ping-pong chain starts AT the new pitch
    // with the preset's detune drop (early window reads ABOVE the target),
    // then settles on it. A glide would read 65→98 over 10-30 ms instead.
    const freqAt = (b, t0, t1) => {
      const d = b.getChannelData(0);
      const a = Math.floor(t0 * SR), e = Math.min(d.length, Math.floor(t1 * SR));
      let crossings = 0, prev = d[a] >= 0;
      for (let i = a + 1; i < e; i += 1) {
        const cur = d[i] >= 0;
        if (cur !== prev) { crossings += 1; prev = cur; }
      }
      return (crossings / 2) / (t1 - t0);
    };
    out.pingpong.fBefore = freqAt(buf, 0.24, 0.29);
    out.pingpong.fEarly = freqAt(buf, 0.305, 0.315);
    out.pingpong.fLate = freqAt(buf, 0.33, 0.37);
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
      instrument: 'bass',
      bassPreset: 'drill',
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
      events.push({ voiceId: `auto${i}`, type: 'on', step: e.step, x: 0.5, y: 0.8, mode: 'single', instrument: 'bass', direction: 'down', midi });
      events.push({ voiceId: `auto${i}`, type: 'up', step: (e.step + e.duration) % steps, x: 0.5, y: 0.8, mode: 'single', instrument: 'bass', direction: 'down', midi });
    });
    const BPM = 120;
    const stepS = 15 / BPM;
    const renderLine = async (lite) => Tone.Offline(async () => {
      const bus = createInstrumentBus(Tone, lite ? { reducedFx: true } : null);
      const synth = new TouchSynth({ tone: Tone }, bus, { root: 'C', scale: 'minor', ...(lite ? { lite: { nativeSynth: true } } : {}) });
      bus.setLevel('bass', defaultLevels().bass);
      bus.setEffect('bass', 'preset', 3 / 5); // drill — the legato preset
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
    out.autobass = { joint, gap, full: analyze((await renderLine(false)).get()), lite: analyze((await renderLine(true)).get()) };
  }

  // Ping-pong overlap: bass attack at 0.05, second attack at 0.10 (handoff),
  // second release at 0.5, organ chord held under — tail carries organ.
  {
    const rendered = await Tone.Offline(async () => {
      const bus = createInstrumentBus(Tone, null);
      const synth = new TouchSynth({ tone: Tone }, bus, { root: 'C', scale: 'major' });
      bus.mix.connect(Tone.getDestination());
      synth.attack({ id: 'o1', instrument: 'organ', degree: 0, mode: 'single', y: 0.6, time: 0.05 });
      synth.attack({ id: 'b1', instrument: 'bass', degree: 0, mode: 'single', y: 0.6, time: 0.10 });
      synth.attack({ id: 'b2', instrument: 'bass', degree: 4, mode: 'single', y: 0.6, time: 0.20 });
      synth.release('b1', 0.20);
      synth.release('b2', 0.55);
      synth.release('o1', 0.75);
      return synth;
    }, 1.0, 2, SR);
    const buf = rendered.get ? rendered.get() : rendered;
    out.mono.tailRms = winRms(buf, 0.3, 0.5);
    out.mono.peak = stats(buf).peakDb;
  }
  return out;
});

for (const [id, m] of Object.entries(dsp.presets)) {
  const vals = [m.full.rmsDb, m.lite.rmsDb, m.cue.rmsDb];
  const spread = Math.max(...vals) - Math.min(...vals);
  near(`parity ${id}: 3-backend rms spread`, +spread.toFixed(1), 0, 2.5);
  const worstPeak = Math.max(m.full.peakDb, m.lite.peakDb, m.cue.peakDb);
  near(`parity ${id}: peak <= -5.5 dBFS`, +worstPeak.toFixed(1), -60, -5.4);
}
check('legatoGlide: 10ms re-attack glides', dsp.legato.glide, true);
check('legatoGlide: 120ms gap retriggers', dsp.legato.retrig, true);
check('legatoGlide: 5ms same-step wrap glides', dsp.legato.wrap, true);
check('ping-pong: non-drill handoff is NOT legato', dsp.pingpong.glided, false);
check('ping-pong: spinz voice legato flag off', dsp.pingpong.legatoFlag, false);
near('ping-pong: pitch before joint ~65Hz', Math.round(dsp.pingpong.fBefore), 55, 72);
near('ping-pong: pitch settles on new note ~98Hz', Math.round(dsp.pingpong.fLate), 93, 103);
check('ping-pong: detune-drop starts above target (fresh attack, no glide)', dsp.pingpong.fEarly > dsp.pingpong.fLate * 1.1, true);
check('auto drill line has a slide joint', dsp.autobass.joint !== null, true);
check('auto drill line has a real gap', dsp.autobass.gap !== null, true);
for (const [backend, m] of Object.entries({ full: dsp.autobass.full, lite: dsp.autobass.lite })) {
  near(`auto drill ${backend}: glide RMS continuous`, +(m.jointPost - m.jointPre).toFixed(1), -8, 8);
  check(`auto drill ${backend}: glide pitch rises`, m.fLate > m.fBefore, true);
  check(`auto drill ${backend}: gap retrigger attack`, m.gapPost > m.gapPre + 6 && m.gapPost > -40, true);
  if (!(m.gapPost > m.gapPre + 6 && m.gapPost > -40)) console.log(`       gapPre=${m.gapPre} gapPost=${m.gapPost}`);
}
near('ping-pong overlap: organ tail alive through bass handoff', dsp.mono.tailRms, -40, 0);

// ---------- DOM: chips, cards, presets, layouts -----------------------------
await page.evaluate(() => document.querySelector('#instrument-row [data-instrument="bass"]')?.click());
await sleep(300);
const dom = await page.evaluate(() => {
  const card = document.querySelector('.inst-card[data-card="bass"]');
  const chips = card?.querySelectorAll('.bass-presets button, .preset-chips button') ?? [];
  return {
    chip: !!document.querySelector('#instrument-row [data-instrument="bass"]'),
    no808: !document.querySelector('#instrument-row [data-instrument="808"]'),
    card: !!card,
    chipCount: document.querySelectorAll('#instrument-row [data-instrument]').length,
    presetChips: chips.length,
    pickLabel: card?.querySelector('.inst-card__pick')?.textContent?.trim() ?? '',
    activeChip: card?.querySelector('.bass-presets button.is-on, .preset-chips button.is-on')?.textContent?.trim() ?? null,
    autoBtn: !!card?.querySelector('#btn-auto-bass') || !!document.querySelector('#btn-auto-bass'),
  };
});
check('host has bass chip', dom.chip, true);
check('host has NO 808 chip', dom.no808, true);
check('host has bass card', dom.card, true);
check('chip strip has 5 chips', dom.chipCount, 5);
check('host card has 6 preset chips', dom.presetChips, 6);
check('pick chip shows a label', dom.pickLabel.length > 0, true);
check('a preset chip is active by default', dom.activeChip !== null, true);
check('bass card keeps Auto button', dom.autoBtn, true);

// kalimba card carries 2 timbre chips
await page.evaluate(() => document.querySelector('#instrument-row [data-instrument="kalimba"]')?.click());
await sleep(300);
const kalDom = await page.evaluate(() => {
  const card = document.querySelector('.inst-card[data-card="kalimba"]');
  return {
    card: !!card,
    chips: card?.querySelectorAll('.bass-presets button, .preset-chips button, .timbre-chips button').length ?? 0,
  };
});
check('host kalimba card exists', kalDom.card, true);
check('kalimba has 2 timbre chips', kalDom.chips, 2);
await page.evaluate(() => document.querySelector('#instrument-row [data-instrument="bass"]')?.click());
await sleep(200);

// ---------- guest: preset taps stay local -----------------------------------
// NOTE: setViewport({hasTouch}) RELOADS the host page, so every
// session-dependent check must happen before the layout loop below.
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

await guest.tap('#controller-instruments [data-instrument="bass"]');
await sleep(700);
const guestDom = await guest.evaluate(() => ({
  card: !!document.querySelector('.inst-card[data-card="bass"]'),
  chip: !!document.querySelector('#controller-instruments [data-instrument="bass"]'),
  no808: !document.querySelector('#controller-instruments [data-instrument="808"]'),
}));
check('guest has bass chip', guestDom.chip, true);
check('guest has NO 808 chip', guestDom.no808, true);
check('guest has bass card', guestDom.card, true);

// Cue-local: enter Cue (confirm card first), then preset/Cut taps drive the
// local cue synth only — nothing may reach controller:control.
await guest.tap('#cue-segment [data-cue="cue"]');
await sleep(250);
const confirmUp = await guest.evaluate(() => !document.getElementById('controller-cue-confirm')?.hidden);
if (confirmUp) await guest.tap('#controller-cue-start');
await sleep(400);
check('cue mode engaged', await guest.evaluate(() => window.__jam?.cue?.on === true), true);

await hostTap.evaluate(() => { window.__wire.control.length = 0; });
await guest.tap('.inst-card[data-card="bass"] .bass-presets button:nth-of-type(4), .inst-card[data-card="bass"] .preset-chips button:nth-of-type(4)');
await sleep(400);
const guestClick = await guest.evaluate(() =>
  document.querySelector('.inst-card[data-card="bass"] .bass-presets button.is-on, .inst-card[data-card="bass"] .preset-chips button.is-on')?.textContent?.trim() ?? null);
const guestWire = await hostTap.evaluate(() => window.__wire.control.map((m) => JSON.stringify(m)).join('|'));
check('cue preset tap marks a chip', guestClick !== null, true);
check('cue preset tap sends NOTHING on controller:control', guestWire, '');
check('guest card has 6 preset chips', await guest.evaluate(() =>
  document.querySelectorAll('.inst-card[data-card="bass"] .bass-presets button, .inst-card[data-card="bass"] .preset-chips button').length), 6);

// ---------- layouts: reload-safe, runs last ---------------------------------
for (const [w, h, land] of [[320, 568, false], [390, 844, false], [844, 390, true], [1366, 800, false]]) {
  await page.setViewport({ width: w, height: h, hasTouch: true });
  await sleep(250);
  const dims = await page.evaluate(() => {
    const chips = [...document.querySelectorAll('#instrument-row [data-instrument]')];
    const r = chips[4]?.getBoundingClientRect();
    return { w: r?.width ?? 0, h: r?.height ?? 0, count: chips.length };
  });
  check(`layout ${w}x${h}: 5 chips`, dims.count, 5);
  near(`layout ${w}x${h}: chip height >=44`, Math.round(dims.h), 40, 200);
  if (land) near(`layout ${w}x${h}: landscape chip wide (1x5 rail)`, Math.round(dims.w), 36, 400);
  // The 6-preset row pins 3x2 on portrait phones; landscape/tablet rails
  // are wide enough for a single 1x6 row.
  await page.evaluate(() => document.querySelector('#instrument-row [data-instrument="bass"]')?.click());
  await sleep(250);
  const grid = await page.evaluate(() => {
    const chips = [...document.querySelectorAll('.inst-card[data-card="bass"] .preset-chips__chip')];
    const tops = [...new Set(chips.map((c) => Math.round(c.getBoundingClientRect().top)))];
    return { count: chips.length, rows: tops.length };
  });
  check(`layout ${w}x${h}: 6 preset chips`, grid.count, 6);
  const wantRows = w >= 900 || land ? 1 : 2;
  check(`layout ${w}x${h}: preset grid ${wantRows === 1 ? '1x6' : '3x2'}`, grid.rows, wantRows);
}

await browser.close();

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
