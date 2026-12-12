/**
 * Click regression probe for the Hard-Lite native synth
 * (src/audio/native-synth.js).
 *
 * Arms:
 *   offline   — identical note programs through TouchSynth on the real lite
 *               instrument bus, once on the Tone pools ({...LITE,
 *               nativeSynth:false}) and once on the native pools (LITE),
 *               rendered in Tone.Offline with the raw bus mix as output.
 *
 *               OAC CAVEAT — read before trusting absolute numbers:
 *               Chrome's OfflineAudioContext evaluates AudioParam timelines
 *               at the RENDER POSITION, which lags scheduled callbacks by
 *               the dispatch lead (~50 ms). A cancelAndHoldAtTime(at)
 *               issued inside a callback can therefore anchor a stale
 *               (earlier) envelope value — offline "steps" at release /
 *               choke times are an UPPER BOUND of real click behaviour,
 *               not the live truth. The realtime arm is authoritative.
 *   realtime  — createNativeVoices on a live AudioContext, output captured
 *               through a ScriptProcessor: the actual Chrome-≥133 path
 *               (cancelAndHoldAtTime holds, freq-aware chokeEnv, chord
 *               strum).
 *   fallback  — the same realtime captures with cancelAndHoldAtTime
 *               deleted from AudioParam.prototype, exercising the
 *               analytic envSegs/evalChain hold() fallback that old
 *               Android WebViews (<Chrome 133) depend on.
 *
 * Metrics per event window (±5 ms around each scheduled boundary):
 *   jump — max |s[n]−s[n−1]|, a true per-sample discontinuity
 *   kink — max |s[n+1]−2s[n]+s[n−1]|, slope discontinuity — what a short
 *          mid-cycle choke actually sounds like on a low note
 *   hp   — max |1-pole 3 kHz highpass(s)| in a wider ±15 ms window
 *   slew — the same program's max |Δs| during a steady sustain stretch
 *          (natural reference: a real click reads jump/kink ≫ slew)
 *
 * Usage: node scripts/balance/click-probe.mjs [base-url]
 * Exit 0 iff every realtime window stays under the hard ceilings below.
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
/** Realtime-arm click detection. A true code-click is a corner: the
 * second difference (kink) matches the sample step (jump) — measured
 * real failures ran kink≈jump (0.17/0.18, 0.49/0.49). Smooth slew and
 * 128-sample automation grain read kink≪jump (≤~0.025 observed), so raw
 * jump alone is only flagged when it also bends. */
const KINK_CEIL = 0.03;
const JUMP_CEIL = 0.05; // big steps still need corner evidence

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 180000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox', '--mute-audio'],
});

try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('pageerror:', e.message));
  await page.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('typeof Tone !== "undefined"', { timeout: 20000 });

  const report = await page.evaluate(async () => {
    const Tone = globalThis.Tone;
    const { LITE, createInstrumentBus } = await import('/src/audio/effects.js');
    const { TouchSynth } = await import('/src/audio/synth.js');
    const { createNativeVoices } = await import('/src/audio/native-synth.js');
    const engine = { tone: Tone };
    const TONE_LITE = { ...LITE, nativeSynth: false };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    /** One-pole HP at 3 kHz — the mid-cycle-truncation splat band. */
    const hp3k = (data, sr) => {
      const rc = 1 / (2 * Math.PI * 3000);
      const a = rc / (rc + 1 / sr);
      const out = new Float32Array(data.length);
      let lp = 0;
      for (let i = 0; i < data.length; i += 1) {
        lp += a * (data[i] - lp);
        out[i] = data[i] - lp;
      }
      return out;
    };

    /**
     * Scan event windows of a mono channel: jump/kink inside ±5 ms and hp
     * inside ±15 ms of each boundary, plus a slew reference taken over
     * `sustain` (a window of steady-state audio in the same render).
     */
    const measure = (buffer, events, sustain = [0.5, 0.7]) => {
      const data = buffer.get(0).getChannelData(0);
      const sr = buffer.get(0).sampleRate;
      const hp = hp3k(data, sr);
      const idx = (t) => Math.round(t * sr);
      const scan = (lo, hi, pick) => {
        let m = 0;
        let at = 0;
        for (let i = Math.max(1, idx(lo)); i < Math.min(data.length - 1, idx(hi)); i += 1) {
          const v = pick(i, data, hp);
          if (v > m) {
            m = v;
            at = i / sr;
          }
        }
        return { v: +m.toFixed(4), at: +at.toFixed(3) };
      };
      const rows = events.map((ev) => ({
        label: ev.label,
        jump: scan(ev.t - 0.005, ev.t + 0.005, (i, d) => Math.abs(d[i] - d[i - 1])),
        kink: scan(ev.t - 0.005, ev.t + 0.005, (i, d) => Math.abs(d[i + 1] - 2 * d[i] + d[i - 1])),
        hp: scan(ev.t - 0.015, ev.t + 0.015, (i, _d, h) => Math.abs(h[i])),
      }));
      return {
        rows,
        slew: scan(sustain[0], sustain[1], (i, d) => Math.abs(d[i] - d[i - 1])),
      };
    };

    const rms = (buffer, lo, hi) => {
      const raw = buffer.get(0);
      const data = raw.getChannelData(0);
      const sr = raw.sampleRate;
      let sum = 0;
      const a = Math.round(lo * sr);
      const b = Math.min(data.length, Math.round(hi * sr));
      for (let i = a; i < b; i += 1) sum += data[i] * data[i];
      return +(20 * Math.log10(Math.max(1e-9, Math.sqrt(sum / Math.max(1, b - a))))).toFixed(1);
    };

    /* ---------- offline arm: TouchSynth on the real lite bus ---------- */

    const liteVoices = async (lite, seconds, drive) =>
      Tone.Offline(async () => {
        const dest = new Tone.Gain(1).toDestination();
        const bus = createInstrumentBus(Tone, LITE);
        await bus.ready;
        bus.mix.connect(dest);
        const synth = new TouchSynth(engine, bus, { root: 'C', scale: 'major', lite });
        const transport = Tone.getTransport();
        drive(synth, transport);
        transport.start(0);
      }, seconds);

    const tap = (synth, transport, instrument, at, dur = 0.06, extra = {}) => {
      transport.schedule((time) => synth.attack({ id: 't', instrument, x: 0, y: 0.5, mode: 'single', time, ...extra }), at);
      transport.schedule((time) => synth.release('t', time), at + dur);
    };

    const OFFLINE_SCENARIOS = [
      {
        id: 'organ:tap60',
        seconds: 1.2,
        sustain: [0.3, 0.42],
        events: [{ label: 'release', t: 0.11 }],
        drive: (s, t) => tap(s, t, 'organ', 0.05),
      },
      {
        id: 'organ:hold400',
        seconds: 1.4,
        sustain: [0.2, 0.4],
        events: [{ label: 'release', t: 0.45 }],
        drive: (s, t) => tap(s, t, 'organ', 0.05, 0.4),
      },
      {
        id: 'pad:tapMidAtk',
        seconds: 1.6,
        sustain: [0.6, 0.8],
        events: [{ label: 'release(mid-attack)', t: 0.2 }],
        drive: (s, t) => tap(s, t, 'pad', 0.05, 0.15),
      },
      {
        id: 'synth:retrig',
        seconds: 1.4,
        sustain: [0.5, 0.6],
        events: [{ label: 're-attack', t: 0.3 }],
        drive: (s, t) => {
          t.schedule((time) => s.attack({ id: 'a', instrument: 'synth', x: 0, y: 0.5, mode: 'single', time }), 0.05);
          t.schedule((time) => s.attack({ id: 'a', instrument: 'synth', x: 0, y: 0.5, mode: 'single', time }), 0.3);
        },
      },
      {
        id: 'synth:chord',
        seconds: 1.4,
        sustain: [0.4, 0.6],
        events: [{ label: 'chord-onset', t: 0.05 }],
        drive: (s, t) => {
          t.schedule((time) => s.attack({ id: 'c', instrument: 'synth', x: 0.3, y: 0.1, mode: 'chords', time }), 0.05);
          t.schedule((time) => s.release('c', time), 0.8);
        },
      },
      {
        id: 'organ:chordChoke',
        seconds: 1.4,
        sustain: [0.15, 0.28],
        events: [{ label: 'choke+new chord', t: 0.3 }],
        drive: (s, t) => {
          t.schedule((time) => s.attack({ id: 'c1', instrument: 'organ', x: 0.3, y: 0.1, mode: 'chords', time }), 0.05);
          t.schedule((time) => s.attack({ id: 'c2', instrument: 'organ', x: 0.6, y: 0.1, mode: 'chords', time }), 0.3);
          t.schedule((time) => s.release('c2', time), 0.9);
        },
      },
      {
        id: 'kalimba:tap',
        seconds: 1.6,
        sustain: [0.7, 0.9],
        events: [
          { label: 'attack', t: 0.05 },
          { label: 'release(mid-decay)', t: 0.2 },
        ],
        drive: (s, t) => tap(s, t, 'kalimba', 0.05, 0.15),
      },
      {
        id: 'bass:16ths',
        seconds: 1.6,
        sustain: [1.2, 1.4],
        events: Array.from({ length: 7 }, (_, i) => ({ label: `note${i + 1}`, t: 0.05 + (i + 1) * 0.125 })),
        drive: (s, t) => {
          for (let i = 0; i < 8; i += 1) {
            const at = 0.05 + i * 0.125;
            t.schedule((time) => s.attack({ id: `b${i}`, instrument: 'bass', x: 0, y: 0.5, mode: 'single', time }), at);
            t.schedule((time) => s.release(`b${i}`, time), at + 0.09);
          }
        },
      },
      {
        id: 'pad:steal',
        seconds: 1.6,
        sustain: [0.5, 0.55],
        events: [{ label: 'steal(9th)', t: 0.53 }],
        drive: (s, t) => {
          for (let i = 0; i < 9; i += 1) {
            t.schedule((time) => s.attack({ id: `s${i}`, instrument: 'pad', x: i * 0.08, y: 0.5, mode: 'single', time }), 0.05 + i * 0.06);
          }
        },
      },
      {
        id: 'silence:mid',
        seconds: 1.0,
        sustain: [0.1, 0.25],
        events: [{ label: 'silence@0.3', t: 0.3 }],
        drive: (s, t) => {
          t.schedule((time) => s.attack({ id: 't', instrument: 'organ', x: 0, y: 0.5, mode: 'single', time }), 0.05);
          t.schedule(() => s.silence(), 0.3);
        },
        extra: (buf) => ({ rang: rms(buf, 0.06, 0.28), after: rms(buf, 0.36, 0.9) }),
      },
    ];

    const offline = {};
    for (const scenario of OFFLINE_SCENARIOS) {
      for (const [arm, lite] of [['tone', TONE_LITE], ['native', LITE]]) {
        const buf = await liteVoices(lite, scenario.seconds, scenario.drive);
        const m = measure(buf, scenario.events, scenario.sustain);
        offline[`${scenario.id} ${arm}`] = { ...m, extra: scenario.extra ? scenario.extra(buf) : undefined };
      }
    }

    /* ---------- realtime arm: native voices on a live context ---------- */

    /**
     * Captures `seconds` of the mix bus. `drive` is ASYNC and paced by the
     * RENDER clock (ctx.currentTime — headless audio runs slower than wall
     * time, so setTimeout pacing lands events in the wrong windows): a
     * release must be issued after its attack has actually started, or
     * pendingCancel() kills the note before it sounds. It receives
     * (voices, ctx, start, waitCtx) — waitCtx(relT) resolves once
     * ctx.currentTime-start ≥ relT — and returns the list of measurement
     * events {label, t} with t in seconds relative to `start`.
     */
    const capture = async (ctx, voices, mixBus, seconds, drive) => {
      const sp = ctx.createScriptProcessor(2048, 1, 1);
      const chunks = [];
      sp.onaudioprocess = (e) => chunks.push(e.inputBuffer.getChannelData(0).slice());
      const mute = ctx.createGain();
      mute.gain.value = 0;
      mixBus.connect(sp);
      sp.connect(mute);
      mute.connect(ctx.destination);
      const start = ctx.currentTime;
      const waitCtx = async (relT) => {
        while (ctx.currentTime - start < relT) await sleep(15);
      };
      const events = await drive(voices, ctx, start, waitCtx);
      await waitCtx(seconds);
      sp.disconnect();
      mixBus.disconnect();
      const data = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
      let off = 0;
      for (const c of chunks) {
        data.set(c, off);
        off += c.length;
      }
      return { data, sr: ctx.sampleRate, events };
    };

    const measureLive = ({ data, sr }, events, sustain) => {
      const hp = hp3k(data, sr);
      const idx = (relT) => Math.round(relT * sr);
      const scan = (lo, hi, pick, pad) => {
        let m = 0;
        let at = 0;
        for (let i = Math.max(1, idx(lo) - pad); i < Math.min(data.length - 1, idx(hi) + pad); i += 1) {
          const v = pick(i);
          if (v > m) {
            m = v;
            at = i / sr;
          }
        }
        return { v: +m.toFixed(4), at: +at.toFixed(3) };
      };
      return {
        rows: events.map((ev) => ({
          label: ev.label,
          jump: scan(ev.t - 0.005, ev.t + 0.005, (i) => Math.abs(data[i] - data[i - 1]), Math.round(0.02 * sr)),
          kink: scan(ev.t - 0.005, ev.t + 0.005, (i) => Math.abs(data[i + 1] - 2 * data[i] + data[i - 1]), Math.round(0.02 * sr)),
          hp: scan(ev.t - 0.015, ev.t + 0.015, (i) => Math.abs(hp[i]), Math.round(0.02 * sr)),
        })),
        slew: scan(sustain[0], sustain[1], (i) => Math.abs(data[i] - data[i - 1]), 0),
      };
    };

    const C2 = 65.406;
    const C3 = 130.81;
    const C4 = 261.63;
    const liveDrive = {
      'bass:retrig-tail': {
        seconds: 1.0,
        sustain: [0.55, 0.8],
        drive: async (v, ctx, start, waitCtx) => {
          const ev = [];
          await waitCtx(0.05);
          v.bass.trigger([C2], ctx.currentTime + 0.005, 0.8);
          await waitCtx(0.21);
          const t1 = ctx.currentTime + 0.004;
          v.bass.release([C2], t1);
          ev.push({ label: 'release', t: t1 - start });
          await waitCtx(0.27);
          const t2 = ctx.currentTime + 0.004;
          v.bass.trigger([C2], t2, 0.8);
          ev.push({ label: 're-attack(choke)', t: t2 - start });
          return ev;
        },
      },
      'bass:16ths-live': {
        seconds: 1.7,
        sustain: [1.4, 1.6],
        drive: async (v, ctx, start, waitCtx) => {
          const ev = [];
          for (let i = 0; i < 7; i += 1) {
            const at = 0.05 + i * 0.125;
            await waitCtx(at);
            const t = ctx.currentTime + 0.004;
            v.bass.trigger([C2], t, 0.8);
            ev.push({ label: `note${i + 1}`, t: t - start });
            await waitCtx(at + 0.09);
            v.bass.release([C2], ctx.currentTime + 0.004);
          }
          return ev;
        },
      },
      'pad:release-mid-attack': {
        seconds: 1.4,
        sustain: [0.55, 0.75],
        drive: async (v, ctx, start, waitCtx) => {
          await waitCtx(0.05);
          v.pad.trigger([C4], ctx.currentTime + 0.005, 0.8);
          await waitCtx(0.11);
          const t = ctx.currentTime + 0.004;
          v.pad.release([C4], t);
          return [{ label: 'release@mid-attack', t: t - start }];
        },
      },
      'organ:choke-sustain': {
        seconds: 1.0,
        sustain: [0.45, 0.6],
        drive: async (v, ctx, start, waitCtx) => {
          await waitCtx(0.05);
          v.organ.trigger([C3], ctx.currentTime + 0.005, 0.8);
          await waitCtx(0.3);
          const t = ctx.currentTime + 0.004;
          v.organ.choke([C3], t);
          return [{ label: 'choke', t: t - start }];
        },
      },
      'synth:chord5-strum': {
        seconds: 0.9,
        sustain: [0.45, 0.6],
        drive: async (v, ctx, start, waitCtx) => {
          await waitCtx(0.05);
          const t = ctx.currentTime + 0.005;
          v.synth.trigger([C4, 329.63, 392, 493.88, 587.33], t, 0.8);
          return [{ label: 'chord onset', t: t - start }];
        },
      },
      'kalimba:late-release': {
        seconds: 1.2,
        sustain: [0.5, 0.65],
        drive: async (v, ctx, start, waitCtx) => {
          await waitCtx(0.05);
          v.kalimba.trigger([C4], ctx.currentTime + 0.005, 0.8);
          await waitCtx(0.4);
          const t = ctx.currentTime + 0.004;
          v.kalimba.release([C4], t);
          return [{ label: 'release(posted-stop)', t: t - start }];
        },
      },
    };

    /** Median of three runs per event — code clicks are deterministic and
     * survive; headless audio-thread underrun spikes do not. */
    const medianRows = (runs) => {
      const byLabel = new Map();
      for (const m of runs) {
        for (const r of m.rows) {
          const list = byLabel.get(r.label) ?? [];
          list.push(r);
          byLabel.set(r.label, list);
        }
      }
      const med = (vals) => vals.sort((a, b) => a - b)[Math.floor(vals.length / 2)];
      const rows = [];
      for (const [label, list] of byLabel) {
        rows.push({
          label,
          jump: { v: med(list.map((r) => r.jump.v)), at: list[0].jump.at },
          kink: { v: med(list.map((r) => r.kink.v)), at: list[0].kink.at },
          hp: { v: med(list.map((r) => r.hp.v)), at: list[0].hp.at },
        });
      }
      const slew = { v: med(runs.map((r) => r.slew.v)), at: runs[0]?.slew.at ?? 0 };
      return { rows, slew };
    };

    const REPEATS = 3;
    const runLive = async (stripHold) => {
      const orig = AudioParam.prototype.cancelAndHoldAtTime;
      if (stripHold) delete AudioParam.prototype.cancelAndHoldAtTime;
      try {
        const ctx = new AudioContext({ sampleRate: 48000 });
        const inputs = Object.fromEntries(['pad', 'bass', 'organ', 'kalimba', 'synth', '808'].map((id) => [id, ctx.createGain()]));
        const fakeTone = { getContext: () => ({ rawContext: ctx, isOffline: false }), immediate: () => ctx.currentTime };
        const { voices } = createNativeVoices(fakeTone, inputs, { pad: 8, organ: 8, kalimba: 5, synth: 6 });
        const mixBus = ctx.createGain();
        for (const g of Object.values(inputs)) g.connect(mixBus);
        const out = {};
        const silenceAll = async () => {
          for (const v of Object.values(voices)) v.silence?.();
          // let the choke tails die so a repeat starts on a clean graph
          const until = ctx.currentTime + 0.06;
          while (ctx.currentTime < until) await sleep(15);
        };
        for (const [id, sc] of Object.entries(liveDrive)) {
          const runs = [];
          for (let r = 0; r < REPEATS; r += 1) {
            await silenceAll();
            const got = await capture(ctx, voices, mixBus, sc.seconds, sc.drive);
            runs.push(measureLive(got, got.events ?? [], sc.sustain));
          }
          out[id] = medianRows(runs);
        }
        await ctx.close();
        return out;
      } finally {
        if (stripHold) AudioParam.prototype.cancelAndHoldAtTime = orig;
      }
    };

    const realtime = await runLive(false);
    const fallback = await runLive(true);

    return { sr: 48000, offline, realtime, fallback };
  });

  const out = { pass: true, offline: {}, realtime: {}, fallback: {} };
  const dump = (rows, slew) => rows.map((r) => `${r.label.padEnd(24)} jump=${String(r.jump.v).padEnd(7)}@${r.jump.at}  kink=${String(r.kink.v).padEnd(7)}  hp=${String(r.hp.v).padEnd(7)}`).join('\n') + `\n${'slew(ref)'.padEnd(24)} ${slew.v}@${slew.at}`;

  console.log('=== OFFLINE arm (OAC upper bound — see header) ===');
  for (const [id, m] of Object.entries(report.offline)) {
    console.log(`-- ${id}`);
    console.log(dump(m.rows, m.slew));
    if (m.extra) console.log(`   rms[note]=${m.extra.rang}dB  rms[after silence]=${m.extra.after}dB`);
    out.offline[id] = m;
  }
  for (const [arm, m] of [['realtime', report.realtime], ['fallback(no cancelAndHold)', report.fallback]]) {
    console.log(`\n=== ${arm} arm ===`);
    for (const [id, mm] of Object.entries(m)) {
      console.log(`-- ${id}`);
      console.log(dump(mm.rows, mm.slew));
      const bad = mm.rows.filter((r) => r.kink.v > KINK_CEIL || (r.jump.v > JUMP_CEIL && r.kink.v > 0.4 * r.jump.v));
      if (bad.length) {
        out.pass = false;
        console.log(`   FAIL: ${bad.map((r) => `${r.label} jump=${r.jump.v} kink=${r.kink.v}`).join(', ')}`);
      }
      out[arm === 'realtime' ? 'realtime' : 'fallback'][id] = mm;
    }
  }
  process.exitCode = out.pass ? 0 : 1;
} finally {
  await browser.close();
}
