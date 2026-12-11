/**
 * Drum-kit regression gate — the two-kit rig (Kit 1 baked Float32 replicas,
 * Kit 2 909-style hybrid + VCSL cymbal WAVs).
 *
 *  1. Product files carry no TR-808 / open-drums / Fischer strings; the
 *     #drum-source pill reads 'drums: Kit 1' / 'drums: Kit 2'.
 *  2. Both kits bake in < 80 ms, every buffer ends silent (endPeak < −90 dB),
 *     kit-2 clap is a 3-way round robin, and all local samples WAVs
 *     (kit-1 ×8 voices, kit-2 ×3 cymbals) start at the onset (no leading
 *     silence). Kit 1 plays the recorded one-shots; Kit 2's hat is clean
 *     16-bit (no quantization) while openhat/ride keep their sampler grit.
 *  3. Mutual hat↔openhat choke: an openhat ringing when a hat lands loses
 *     its tail within ~20 ms.
 *  4. Loop parity Kit1↔Kit2 (|ΔRMS| ≤ 1 dB, |Δt50| ≤ 1 dB) on
 *     four/break/drill/house/techno, every loop peak ≤ −2.0 dBFS, kit-1
 *     kick phone_t50 ≥ +5 dB over the old #voices baseline (−40.7 dB),
 *     and no rimshot/cowbell/openhat outliers (peak ≤ −8 dBFS).
 *  5. Cowbell↔Ride row label, in-flight kit switch, drumKit in the session
 *     codec, the controller's Cue-mode block, and export-loop (GM 51 on kit2
 *     / 56 on kit1 + a real WAV render of each kit).
 *
 * Run: node scripts/verify-drum-kits.mjs [base-url]   (dev server must be up)
 */
import puppeteer from 'puppeteer-core';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const errors = [];
const check = (ok, msg) => {
  if (ok) console.log(`  ok  ${msg}`);
  else { errors.push(msg); console.log(`  FAIL ${msg}`); }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pollExpr(page, expression, { timeout = 20000, interval = 250 } = {}) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    last = await page.evaluate(expression);
    if (last?.ok) return last;
    await sleep(interval);
  }
  throw new Error(`timeout ${timeout}ms: ${JSON.stringify(last)}`);
}

async function clickSelector(page, selector) {
  const point = await page.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    element.scrollIntoView({ block: 'center', inline: 'nearest' });
    const rect = element.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  })()`);
  if (!point) throw new Error(`missing ${selector}`);
  await page.mouse.click(point.x, point.y);
}

/* ================= 1. static: no CDN sample strings in product files ===== */

console.log('\n[1] product files carry no TR-808 / open-drums strings');
const banned = /TR-?808|open-drums|Michael Fischer|TR808WAV/i;
const scanFile = (path) => {
  const text = readFileSync(path, 'utf8');
  const hit = text.match(banned);
  return hit ? `${path}: "${hit[0]}"` : null;
};
const hits = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(js|mjs|css|html|md)$/i.test(name)) {
      const hit = scanFile(p);
      if (hit) hits.push(hit);
    }
  }
};
walk(join(ROOT, 'src'));
for (const file of ['index.html', 'README.md', 'PROMPT_CONTEXT.md']) {
  const hit = scanFile(join(ROOT, file));
  if (hit) hits.push(hit);
}
check(!hits.length, `no TR-808/open-drums strings in product files${hits.length ? ` — ${hits.join(' | ')}` : ''}`);

/* ================= 5a. static: codec + controller cue gate ================ */

console.log('\n[5a] session codec + controller cue gate');
const codec = await import('../src/state/session-codec.js');
const snap = { bpm: 120, drumKit: 'kit2', steps: 32 };
const sanitized = codec.sanitizeSnapshot(snap);
check(sanitized.drumKit === 'kit2', `sanitizeSnapshot keeps drumKit kit2 (got ${sanitized.drumKit})`);
const decoded = codec.decodeSession(codec.encodeSession(snap));
check(decoded.drumKit === 'kit2', `encode->decode round-trips drumKit=kit2 (got ${decoded.drumKit})`);
const defaulted = codec.decodeSession(codec.encodeSession({}));
check(defaulted.drumKit === 'kit1', `codec defaults drumKit to kit1 (got ${defaulted.drumKit})`);

const controller = readFileSync(join(ROOT, 'src/views/controller.js'), 'utf8');
check(/cue\.on\)\s*{\s*cueToast[\s\S]{0,240}?drumKit/.test(controller) || /cue\.on[\s\S]{0,120}cueToast[\s\S]{0,200}drumKit/.test(controller),
  'controller blocks the kit toggle while Cue is armed (cueToast + early return)');

/* ================= 2a. local WAV headers + onset ========================== */

console.log('\n[2a] samples WAVs are mono 16-bit 32k with the onset at t=0');
const WAV_EXPECT = {
  'kit-1/kick.wav': 32044, 'kit-1/snare.wav': 32044, 'kit-1/hat.wav': 16044, 'kit-1/clap.wav': 13400,
  'kit-1/openhat.wav': 25644, 'kit-1/tom.wav': 32044, 'kit-1/cowbell.wav': 32044, 'kit-1/rimshot.wav': 16044,
  'kit-2/hat.wav': 9004, 'kit-2/openhat.wav': 28844, 'kit-2/ride.wav': 41644,
};
for (const [name, expect] of Object.entries(WAV_EXPECT)) {
  const path = join(ROOT, 'samples', name);
  const buf = readFileSync(path);
  const riff = buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE';
  const channels = buf.readUInt16LE(22);
  const rate = buf.readUInt32LE(24);
  const bits = buf.readUInt16LE(34);
  check(riff && channels === 1 && rate === 32000 && bits === 16,
    `${name}: RIFF mono ${rate} Hz ${bits}-bit (${buf.length} B, expected ~${expect})`);
  // onset: first |sample| above −40 dB of the file's peak must sit < 3 ms in.
  let peak = 0;
  for (let i = 44; i + 1 < buf.length; i += 2) peak = Math.max(peak, Math.abs(buf.readInt16LE(i)));
  const thresh = peak * Math.pow(10, -40 / 20);
  let onset = -1;
  for (let i = 44; i + 1 < buf.length; i += 2) {
    if (Math.abs(buf.readInt16LE(i)) > thresh) { onset = (i - 44) / 2 / 32000; break; }
  }
  check(onset >= 0 && onset < 0.003, `${name}: onset ${(onset * 1000).toFixed(1)} ms (< 3 ms, no leading silence)`);
}

/* ================= browser half ========================================== */

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 120000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
});

try {
  const probe = await browser.newPage();
  probe.on('pageerror', (e) => errors.push(`probe pageerror: ${e.message}`));
  await probe.goto(BASE, { waitUntil: 'domcontentloaded' });
  await probe.addScriptTag({ url: 'https://cdn.jsdelivr.net/npm/tone@15.1.22/build/Tone.js' });
  await probe.waitForFunction('globalThis.Tone !== undefined');

  const dsp = await probe.evaluate(async () => {
    const Tone = globalThis.Tone;
    const { createDrumBus } = await import('./src/audio/effects.js');
    const { DrumMachine } = await import('./src/audio/drums.js');
    const kits = await import('./src/audio/drum-kits.js');
    const { buildLoopMidi, renderLoopAudio } = await import('./src/audio/export-loop.js');

    const SR = 48000;
    const db = (v) => (v > 0 ? 20 * Math.log10(v) : -Infinity);
    const windowRms = (d, a, b) => {
      const i0 = Math.round(a * SR);
      const i1 = Math.min(d.length, Math.round(b * SR));
      let s = 0;
      for (let i = i0; i < i1; i += 1) s += d[i] * d[i];
      return db(Math.sqrt(s / Math.max(1, i1 - i0)));
    };
    const phoneRms = async (d) => {
      const n = Math.min(d.length, Math.round(SR * 0.05));
      const hp = new OfflineAudioContext(1, n, SR);
      const src = hp.createBufferSource();
      const b = hp.createBuffer(1, n, SR);
      b.copyToChannel(d.subarray(0, n), 0);
      src.buffer = b;
      const f = hp.createBiquadFilter();
      f.type = 'highpass';
      f.frequency.value = 220;
      src.connect(f).connect(hp.destination);
      src.start(0);
      const pr = await hp.startRendering();
      const p = pr.getChannelData(0);
      let s = 0;
      for (let i = 0; i < p.length; i += 1) s += p[i] * p[i];
      return Math.sqrt(s / p.length);
    };
    const measure = async (raw) => {
      const d = raw.getChannelData(0);
      let peak = 0, sum = 0, sum50 = 0, end = 0;
      const n50 = Math.min(d.length, Math.round(SR * 0.05));
      for (let i = 0; i < d.length; i += 1) {
        peak = Math.max(peak, Math.abs(d[i]));
        sum += d[i] * d[i];
        if (i < n50) sum50 += d[i] * d[i];
      }
      for (let i = Math.max(0, d.length - 64); i < d.length; i += 1) end = Math.max(end, Math.abs(d[i]));
      return {
        peak: +db(peak).toFixed(1),
        rms: +db(Math.sqrt(sum / d.length)).toFixed(1),
        t50: +db(Math.sqrt(sum50 / n50)).toFixed(1),
        endPeak: end === 0 ? -Infinity : +db(end).toFixed(0),
        phone: +db(await phoneRms(d)).toFixed(1),
      };
    };

    const renderVoice = (buffer, gain) =>
      Tone.Offline(async () => {
        const bus = createDrumBus(Tone);
        const ctx = Tone.getContext().rawContext;
        const trackGain = ctx.createGain();
        trackGain.gain.value = gain;
        const head = ctx.createGain();
        head.gain.value = 0.85;
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.connect(trackGain).connect(head);
        head.connect(bus.input.input ?? bus.input);
        bus.output.connect(ctx.destination);
        src.start(0);
      }, buffer.duration + 0.15, 2, SR);

    const renderLoop = (buffers, gains, pattern, steps = 32) => {
      const bpm = 120;
      const slice = 15 / bpm;
      return Tone.Offline(async () => {
        const bus = createDrumBus(Tone);
        const ctx = Tone.getContext().rawContext;
        const head = ctx.createGain();
        head.gain.value = 0.85;
        head.connect(bus.input.input ?? bus.input);
        bus.output.connect(ctx.destination);
        for (const [track, hits] of Object.entries(pattern)) {
          const stored = buffers[track];
          if (!stored) continue;
          for (const h of hits) {
            const s = typeof h === 'object' ? h.s : h;
            const div = typeof h === 'object' && h.d === 3 ? 3 : 1;
            for (let i = 0; i < div; i += 1) {
              const buf = Array.isArray(stored) ? stored[(s + i) % stored.length] : stored;
              const src = ctx.createBufferSource();
              src.buffer = buf;
              const g = ctx.createGain();
              g.gain.value = gains[track] ?? 0.4;
              src.connect(g).connect(head);
              src.start(s * slice + (slice * i) / div);
            }
          }
        }
      }, steps * slice + 0.8, 2, SR);
    };

    // Real DrumMachine render — the choke path lives in #triggerSample.
    const renderMachine = (grid, seconds) =>
      Tone.Offline(async () => {
        const engine = { tone: Tone };
        const drums = new DrumMachine(engine, { pattern: {} });
        await drums.loadKit('kit1');
        const bus = createDrumBus(Tone);
        drums.output.connect(bus.input);
        bus.output.connect(Tone.getContext().rawContext.destination);
        for (const [track, s] of grid) drums.setStep(track, s, true);
        drums.start();
        Tone.getTransport().bpm.value = 120;
        Tone.getTransport().start(0);
      }, seconds, 2, SR);

    // The five gated loops are the real DRUM_PRESETS tiled to 32 steps —
    // no approximations. tileCells emits Map(step→division); renderLoop
    // accepts bare steps and {s,d} objects.
    const { DRUM_PRESETS, tileCells } = await import('./src/audio/drums.js');
    const PATTERNS = {};
    for (const id of ['four', 'break', 'drill', 'house', 'techno']) {
      const preset = DRUM_PRESETS[id];
      PATTERNS[id] = {};
      for (const [track, hits] of Object.entries(preset.pattern)) {
        const cells = tileCells(hits, 32, preset.span);
        PATTERNS[id][track] = [...cells.entries()].map(([s, d]) => (d === 3 ? { s, d } : s));
      }
    }

    const out = { bakeMs: {}, endPeak: {}, clapCount: 0, clapDiffers: false, voices: {}, loops: {}, choke: {}, midi: {}, exportWav: {} };
    const wrapCtx = new OfflineAudioContext(1, 1, SR);
    const wrap = (d) => {
      const b = wrapCtx.createBuffer(1, d.length, SR);
      b.copyToChannel(d, 0);
      return b;
    };

    for (const kit of ['kit1', 'kit2']) {
      // Best of 3 — single runs jitter ±40 ms with scheduler/GC noise.
      let baked;
      let bakeMs = Infinity;
      for (let i = 0; i < 3; i += 1) {
        const t0 = performance.now();
        baked = kits.bakeKit(kit, SR);
        bakeMs = Math.min(bakeMs, performance.now() - t0);
      }
      out.bakeMs[kit] = +bakeMs.toFixed(1);
      const gains = kits.KIT_GAINS[kit];
      const buffers = {};
      for (const [id, v] of Object.entries(baked)) buffers[id] = Array.isArray(v) ? v.map(wrap) : wrap(v);
      if (kit === 'kit2') {
        out.clapCount = Array.isArray(baked.clap) ? baked.clap.length : 0;
        if (out.clapCount >= 2) {
          // round-robin must be 3 DISTINCT bakes, not the same array aliased.
          const a = baked.clap[0], b = baked.clap[1];
          let diff = 0;
          for (let i = 0; i < Math.min(a.length, b.length); i += 97) diff = Math.max(diff, Math.abs(a[i] - b[i]));
          out.clapDiffers = diff > 0.02;
        }
      }
      // Both kits upgrade their slots from local WAVs (kit1: all 8 voices,
      // kit2: the 3 cymbals) — fetch+decode exactly like loadKit does.
      for (const [track, url] of Object.entries(kits.KIT_WAVS[kit] ?? {})) {
        const res = await fetch(url);
        buffers[track] = await wrapCtx.decodeAudioData(await res.arrayBuffer());
      }
      out.endPeak[kit] = {};
      for (const [id, v] of Object.entries(baked)) {
        const arr = Array.isArray(v) ? v[0] : v;
        let end = 0;
        for (let i = Math.max(0, arr.length - 64); i < arr.length; i += 1) end = Math.max(end, Math.abs(arr[i]));
        out.endPeak[kit][id] = end === 0 ? -Infinity : +db(end).toFixed(0);
      }
      out.voices[kit] = {};
      for (const [track, stored] of Object.entries(buffers)) {
        const buf = Array.isArray(stored) ? stored[0] : stored;
        out.voices[kit][track] = await measure(await renderVoice(buf, gains[track]));
      }
      out.loops[kit] = {};
      for (const [name, pat] of Object.entries(PATTERNS)) out.loops[kit][name] = await measure(await renderLoop(buffers, gains, pat));
    }

    // Choke: openhat at step 0, hat at step 1 (125 ms @ 120 BPM). The drum
    // bus is LTI (EQ + makeup gain), so (openhat+hat) − (hat) isolates the
    // openhat contribution — it must go silent ~15 ms after the hat lands.
    const slice = 15 / 120;
    const both = (await renderMachine([['openhat', 0], ['hat', 1]], 0.9)).getChannelData(0);
    const hatOnly = (await renderMachine([['hat', 1]], 0.9)).getChannelData(0);
    const residual = new Float32Array(Math.min(both.length, hatOnly.length));
    for (let i = 0; i < residual.length; i += 1) residual[i] = both[i] - hatOnly[i];
    out.choke = {
      before: +windowRms(residual, 0.02, 0.11).toFixed(1), // openhat sounding
      after: +windowRms(residual, 0.145, 0.3).toFixed(1), // hat at 0.125 chokes it
      sliceMs: +(slice * 1000).toFixed(0),
    };

    // MIDI layout: kit2's 7th track is the ride → GM 51; kit1 → 56.
    const drums = { cowbell: [{ on: true }] };
    for (const kit of ['kit1', 'kit2']) {
      const smf = buildLoopMidi({ bpm: 120, steps: 32, drums, drumKit: kit });
      const bytes = smf instanceof Uint8Array ? smf : new Uint8Array(smf);
      const notes = [];
      for (let i = 0; i + 2 < bytes.length; i += 1) if (bytes[i] === 0x99) notes.push(bytes[i + 1]);
      out.midi[kit] = notes;
    }

    // Real WAV export of each kit (drums only, short loop).
    for (const kit of ['kit1', 'kit2']) {
      const rendered = await renderLoopAudio(Tone, {
        bpm: 120, steps: 16, repeats: 1, drumKit: kit,
        drums: { kick: [{ on: true }, 0, 0, 0, { on: true }, 0, 0, 0, { on: true }, 0, 0, 0, { on: true }], snare: [0, 0, 0, 0, { on: true }, 0, 0, 0, 0, 0, 0, 0, { on: true }], hat: Array.from({ length: 16 }, () => ({ on: true })), cowbell: [{ on: true }] },
        levels: {}, effects: {}, mute: {}, solo: {},
      });
      const d = rendered.getChannelData(0);
      let peak = 0, sum = 0;
      for (let i = 0; i < d.length; i += 1) { peak = Math.max(peak, Math.abs(d[i])); sum += d[i] * d[i]; }
      out.exportWav[kit] = { peak: +db(peak).toFixed(1), rms: +db(Math.sqrt(sum / d.length)).toFixed(1), seconds: +(d.length / rendered.sampleRate).toFixed(2) };
    }

    return out;
  });

  /* ---------- 2b. bake / tails / round robin ---------- */
  console.log('\n[2b] bake time, silent tails, round-robin clap');
  check(dsp.bakeMs.kit1 < 80, `kit1 bake ${dsp.bakeMs.kit1} ms < 80`);
  check(dsp.bakeMs.kit2 < 80, `kit2 bake ${dsp.bakeMs.kit2} ms < 80`);
  for (const kit of ['kit1', 'kit2']) {
    const worst = Math.max(...Object.values(dsp.endPeak[kit]).map((v) => (v === null ? -Infinity : v)));
    check(worst < -90, `${kit} buffer tails silent (worst endPeak ${worst === -Infinity ? '-inf' : worst} dB)`);
  }
  check(dsp.clapCount === 3 && dsp.clapDiffers, `kit2 clap round-robin ×${dsp.clapCount} distinct variations`);

  /* ---------- 3. mutual choke ---------- */
  console.log('\n[3] hat↔openhat mutual choke');
  const chokeAfter = dsp.choke.after ?? -Infinity; // JSON can't carry -Infinity: null = bit-exact silence
  check(dsp.choke.before > -45, `openhat sounding before the choke (residual ${dsp.choke.before} dB)`);
  check(chokeAfter < dsp.choke.before - 18,
    `openhat tail choked within ~20 ms of the hat hit: ${dsp.choke.before} → ${dsp.choke.after ?? '-inf'} dB`);

  /* ---------- 4. levels + parity ---------- */
  console.log('\n[4] voice levels, loop peaks, kit parity, phone readability');
  // Voices sit at/below the spec bands' lower edge: a coincident
  // kick+snare+hat at −6…−7.5 each can sum past the hard −2 dBFS loop gate,
  // and kit-2's acoustic cymbals sit deeper still to keep RMS parity with
  // kit-1's synthetic metal.
  const BANDS = { kick: [-11, -5.5], snare: [-11, -5.5], clap: [-11.5, -6.5], tom: [-11.5, -6.5], rimshot: [-12, -7.5], cowbell: [-12.5, -7.5], hat: [-18, -9], openhat: [-18, -9] };
  for (const kit of ['kit1', 'kit2']) {
    for (const [track, [lo, hi]] of Object.entries(BANDS)) {
      const p = dsp.voices[kit][track]?.peak;
      check(p >= lo && p <= hi, `${kit} ${track} bus peak ${p} dB within [${lo}, ${hi}]`);
    }
  }
  for (const kit of ['kit1', 'kit2']) {
    for (const outlier of ['rimshot', 'cowbell', 'openhat']) {
      check(dsp.voices[kit][outlier].peak <= -8, `${kit} ${outlier} peak ${dsp.voices[kit][outlier].peak} ≤ −8 (no old outlier)`);
    }
  }
  check(dsp.voices.kit1.kick.phone >= -33, `kit1 kick phone_t50 ${dsp.voices.kit1.kick.phone} dB ≥ −33 (+5 over the −40.7 baseline)`);
  for (const kit of ['kit1', 'kit2']) {
    for (const name of ['four', 'break', 'drill', 'house', 'techno']) {
      check(dsp.loops[kit][name].peak <= -2.0, `${kit} loop ${name} peak ${dsp.loops[kit][name].peak} ≤ −2.0 dBFS`);
    }
  }
  for (const name of ['four', 'break', 'drill', 'house', 'techno']) {
    const dRms = +(dsp.loops.kit2[name].rms - dsp.loops.kit1[name].rms).toFixed(2);
    const dT50 = +(dsp.loops.kit2[name].t50 - dsp.loops.kit1[name].t50).toFixed(2);
    check(Math.abs(dRms) <= 1.0, `loop ${name} parity ΔRMS ${dRms} dB`);
    check(Math.abs(dT50) <= 1.0, `loop ${name} parity Δt50 ${dT50} dB`);
  }

  /* ---------- 5b. codec/MIDI/export ---------- */
  console.log('\n[5b] MIDI GM notes + real WAV export per kit');
  check(dsp.midi.kit1.includes(56) && !dsp.midi.kit1.includes(51), `kit1 MIDI cowbell → GM 56 (${dsp.midi.kit1})`);
  check(dsp.midi.kit2.includes(51) && !dsp.midi.kit2.includes(56), `kit2 MIDI ride → GM 51 (${dsp.midi.kit2})`);
  for (const kit of ['kit1', 'kit2']) {
    const w = dsp.exportWav[kit];
    check(w.peak <= -2 && w.rms > -40 && w.seconds >= 2.5, `${kit} WAV export renders (peak ${w.peak}, rms ${w.rms}, ${w.seconds}s incl. ≥0.65s tail)`);
  }

  /* ---------- 1b/5c. host e2e: pill, toggle, Ride label, live switch ------- */
  console.log('\n[1b/5c] host e2e — pill, toggle, Ride label, in-flight switch');
  const host = await browser.newPage();
  host.on('pageerror', (e) => errors.push(`host pageerror: ${e.message}`));
  await host.setViewport({ width: 1360, height: 900 });
  await host.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await pollExpr(host, '({ ok: document.body.dataset.view === "host" && Boolean(globalThis.__jam) })');
  await host.click('#splash-start');
  await pollExpr(host, `(() => {
    const jam = globalThis.__jam;
    return { ok: Boolean(jam && jam.audio && jam.audio.drums?.sampleState?.kit === 'kit1') };
  })()`);
  const pill1 = await host.evaluate(`document.getElementById('drum-source').textContent`);
  check(pill1 === 'drums: Kit 1', `#drum-source reads "${pill1}" after audio start`);
  const kit1Tracks = await host.evaluate(`Object.values(globalThis.__jam.audio.drums.sampleState.tracks).filter((s) => s === 'wav').length`);
  check(kit1Tracks === 8, `kit1 loaded all 8 local WAVs (wav tracks: ${kit1Tracks})`);

  await clickSelector(host, '#btn-drums');
  await pollExpr(host, `({ ok: !document.getElementById('host-drums-sheet').hidden })`);
  await clickSelector(host, '#host-drum-adv-check');
  const cowbellLabel1 = await host.evaluate(`document.querySelector('#sequencer .seq-row[data-track="cowbell"] .seq-row__name')?.textContent`);
  check(cowbellLabel1 === 'Cowbell', `kit1 7th row reads "${cowbellLabel1}"`);

  // In-flight: start transport, then swap kits mid-play.
  await host.evaluate(`globalThis.__jam.audio.engine.tone.getTransport().start()`);
  await sleep(250);
  await clickSelector(host, '#host-drum-kit [data-kit="kit2"]');
  await pollExpr(host, `({ ok: globalThis.__jam?.audio?.drums?.sampleState?.kit === 'kit2' })`);
  const after = await host.evaluate(`({
    pill: document.getElementById('drum-source').textContent,
    label: document.querySelector('#sequencer .seq-row[data-track="cowbell"] .seq-row__name')?.textContent,
    wavTracks: Object.values(globalThis.__jam.audio.drums.sampleState.tracks).filter((s) => s === 'wav').length,
    fallback: globalThis.__jam.audio.drums.sampleState.fallback,
  })`);
  check(after.pill === 'drums: Kit 2', `pill flips to "${after.pill}" mid-transport`);
  check(after.label === 'Ride', `cowbell row relabels to "${after.label}" on kit2`);
  check(after.wavTracks === 3 && !after.fallback, `kit2 loaded 3 cymbal WAVs (wav tracks: ${after.wavTracks}, fallback ${after.fallback})`);
  await clickSelector(host, '#host-drum-kit [data-kit="kit1"]');
  await pollExpr(host, `({ ok: globalThis.__jam?.audio?.drums?.sampleState?.kit === 'kit1' })`);
  const back = await host.evaluate(`({
    pill: document.getElementById('drum-source').textContent,
    label: document.querySelector('#sequencer .seq-row[data-track="cowbell"] .seq-row__name')?.textContent,
  })`);
  check(back.pill === 'drums: Kit 1' && back.label === 'Cowbell', `switch back restores pill + label ("${back.pill}", "${back.label}")`);

  if (errors.length) throw new Error(errors.join('\n'));
  console.log('\nDRUM KITS OK');
} finally {
  await browser.close();
}
