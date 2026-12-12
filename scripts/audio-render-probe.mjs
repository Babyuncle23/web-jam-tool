/**
 * Audio-render-thread probe — phase-1 checks for the chat-2 DSP unload.
 *
 * Check A: where do the ~1000 underruns/phase of a full idle session come
 *   from? Rebuilds the app's graph on fresh AudioContexts in a rate x graph
 *   matrix (bare / lite / full at 24 and 48 kHz) and counts underruns via
 *   AudioContext.playbackStats — same metric perf-probe uses.
 * Check B: keepAlive price — triggers every pooled TouchSynth voice once,
 *   releases them (Chat-1 keepAlive restarts each oscillator under a closed
 *   envelope), then measures the underrun delta the still-running sources
 *   add. A `norestart` variant stubs Source.restart so releases really stop.
 *
 * Usage: node scripts/audio-render-probe.mjs [base-url]
 */
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const OUT = path.join(os.tmpdir(), 'audio-render-probe.json');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'shell',
  protocolTimeout: 300000,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion',
  ],
});

/** Counts source activity: started/stopped oscillators, drum player starts. */
function instrument() {
  window.__counts = { oscStart: 0, oscStop: 0, bufStart: 0, restartCalls: 0 };
  const wrap = (proto, key, tag) => {
    const original = proto[key];
    proto[key] = function patched(...args) {
      window.__counts[tag] += 1;
      return original.apply(this, args);
    };
  };
  wrap(OscillatorNode.prototype, 'start', 'oscStart');
  wrap(OscillatorNode.prototype, 'stop', 'oscStop');
  wrap(AudioBufferSourceNode.prototype, 'start', 'bufStart');
}

try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('pageerror:', e.message));
  await page.evaluateOnNewDocument(instrument);
  await page.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('typeof Tone !== "undefined"', { timeout: 30000 });

  /**
   * One experiment per call: build, settle, measure, tear down.
   * cfg: { name, rate, graph: 'none'|'lite'|'full', keepAlive: 'idle'|'live'|'off',
   *        settleS, measureS, trigger, releaseSettleS }
   */
  async function run(cfg) {
    return page.evaluate(async (c) => {
      const Tone = globalThis.Tone;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const { LITE, createInstrumentBus, createDrumBus, createMasterFx, defaultFxState } = await import('/src/audio/effects.js');
      const { TouchSynth } = await import('/src/audio/synth.js');
      const { DrumMachine } = await import('/src/audio/drums.js');
      const lite = c.graph === 'lite' ? LITE : null;
      const out = { name: c.name, graph: c.graph, requestedRate: c.rate };

      // Patch the nearest restart() once: every keepAlive call is counted,
      // and the 'off' arm flips a flag that nullifies it (sources stop for
      // real). Patching per experiment would chain wrappers and leak stubs.
      if (c.keepAlive !== 'idle') {
        if (!window.__restartPatched) {
          const probe = new Tone.Synth();
          let proto = Object.getPrototypeOf(probe.oscillator);
          while (proto && !Object.getOwnPropertyDescriptor(proto, 'restart')) proto = Object.getPrototypeOf(proto);
          probe.dispose();
          if (proto) {
            const original = proto.restart;
            proto.restart = function patched(...args) {
              window.__counts.restartCalls += 1;
              return window.__stubRestart ? this : original.apply(this, args);
            };
            window.__restartPatched = proto.constructor?.name ?? '?';
          }
        }
        window.__stubRestart = c.keepAlive === 'off';
        out.restartProto = window.__restartPatched ?? null;
        out.restartStubbed = window.__stubRestart;
      }

      // Per-experiment counters: a closed context kills sources without a
      // stop() call, so a reset keeps oscRunning honest for this graph.
      window.__counts = { oscStart: 0, oscStop: 0, bufStart: 0, restartCalls: 0 };

      // Deterministic check-B arm: offline render wall-time is pure DSP cost,
      // no real-time scheduling noise. 'none' never triggers a voice, 'live'
      // triggers and releases the whole pool (keepAlive keeps the sources
      // running), 'off' does the same with restart() nullified.
      if (c.offline) {
        const pool = lite ? { pad: 8, organ: 8, kalimba: 5, synth: 6 } : { pad: 16, organ: 16, kalimba: 8, synth: 12 };
        const pattern = {
          kick: [0, 4, 8, 12],
          snare: [4, 12],
          hat: [0, 2, 4, 6, 8, 10, 12, 14],
          openhat: [6, 14],
          clap: [12],
          tom: [0, 7],
          cowbell: [2, 10],
        };
        out.variants = {};
        for (const mode of ['none', 'live', 'off']) {
          window.__stubRestart = mode === 'off';
          const times = [];
          for (let rep = 0; rep < (c.reps ?? 3); rep += 1) {
            const t0 = performance.now();
            await Tone.Offline(async () => {
              const dest = new Tone.Gain(1).toDestination();
              const bus = createInstrumentBus(Tone, lite);
              const drumsFx = createDrumBus(Tone, lite);
              await Promise.all([bus.ready, drumsFx.ready]);
              bus.mix.connect(dest);
              drumsFx.output.connect(dest);
              const engine = { tone: Tone };
              const drums = new DrumMachine(engine, { pattern: {} });
              drums.output.connect(drumsFx.input);
              drums.setLength(16);
              for (const [track, steps] of Object.entries(pattern)) {
                for (const step of steps) drums.setStep(track, step, true);
              }
              const synth = new TouchSynth(engine, bus, { root: 'C', scale: 'major', lite });
              const fx = defaultFxState();
              for (const instrument of ['pad', 'bass', 'organ', 'kalimba', 'synth', '808']) {
                bus.setLevel(instrument, 0.8);
                for (const [id, amount] of Object.entries(fx[instrument])) bus.setEffect(instrument, id, amount);
              }
              for (const [id, amount] of Object.entries(fx.drums)) drumsFx.setEffect(id, amount);
              const transport = Tone.getTransport();
              if (mode !== 'none') {
                const touches = [];
                for (const [instrument, n] of Object.entries(pool)) {
                  for (let i = 0; i < n; i += 1) touches.push([`v-${instrument}-${i}`, instrument]);
                }
                touches.push(['v-bass', 'bass']);
                transport.schedule((t) => {
                  for (const [id, instrument] of touches) synth.attack({ id, instrument, x: 0.5, y: 0.5, mode: 'single', time: t });
                }, 0.05);
                transport.schedule((t) => {
                  for (const [id] of touches) synth.release(id, t);
                }, 0.6);
              }
              drums.start();
              transport.bpm.value = 96;
              transport.start(0);
            }, c.seconds ?? 4, 2, c.rate ?? 48000);
            times.push(Math.round(performance.now() - t0));
          }
          out.variants[mode] = times;
        }
        window.__stubRestart = false;
        out.restartCalls = window.__counts.restartCalls;
        return out;
      }

      // ctx options cascade (chat-8 variant A): renderSizeHint widens the
      // render quantum; engines that reject unknown options fall back down
      // the list so the experiment still runs.
      const ctxAttempts = c.ctx
        ? [{ ...c.ctx }, { latencyHint: c.ctx.latencyHint }, {}]
        : [{}];
      let raw = null;
      for (const opts of ctxAttempts) {
        try {
          raw = c.rate ? new AudioContext({ sampleRate: c.rate, ...opts }) : new AudioContext(opts);
          break;
        } catch {
          // Older engine rejected a hint — try the narrower set.
        }
      }
      if (!raw) throw new Error(`AudioContext rejected every option set for ${c.name}`);
      Tone.setContext(new Tone.Context(raw));
      const context = Tone.getContext();
      context.lookAhead = lite ? 0.06 : 0.03;
      context.updateInterval = lite ? 0.025 : 0.012;
      const nodes = [];
      let synth = null;
      let drums = null;
      if (c.graph === 'none') {
        nodes.push(new Tone.Gain(1).toDestination());
      } else {
        const limiter = new Tone.Limiter(-2).toDestination();
        const compressor = new Tone.Compressor({ threshold: -16, ratio: 2.2, attack: 0.012, release: 0.22, knee: 8 });
        const masterFx = createMasterFx(Tone, 96, lite);
        compressor.connect(masterFx.input);
        masterFx.output.connect(limiter);
        const master = new Tone.Gain(0.78).connect(compressor);
        const bus = createInstrumentBus(Tone, lite);
        const drumsFx = createDrumBus(Tone, lite);
        await Promise.all([bus.ready, drumsFx.ready]);
        bus.mix.connect(master);
        const engine = { tone: Tone };
        drums = new DrumMachine(engine, { pattern: {} });
        drums.output.connect(drumsFx.input);
        drumsFx.output.connect(master);
        synth = new TouchSynth(engine, bus, { root: 'C', scale: 'major', lite });
        const fx = defaultFxState();
        for (const instrument of ['pad', 'bass', 'organ', 'kalimba', 'synth', '808']) {
          bus.setLevel(instrument, 0.8);
          for (const [id, amount] of Object.entries(fx[instrument])) bus.setEffect(instrument, id, amount);
        }
        for (const [id, amount] of Object.entries(fx.drums)) drumsFx.setEffect(id, amount);
        const pattern = {
          kick: [0, 4, 8, 12],
          snare: [4, 12],
          hat: [0, 2, 4, 6, 8, 10, 12, 14],
          openhat: [6, 14],
          clap: [12],
          tom: [0, 7],
          cowbell: [2, 10],
        };
        for (const [track, steps] of Object.entries(pattern)) {
          for (const step of steps) drums.setStep(track, step, true);
        }
        drums.setLength(16);
        await drums.loadKit('kit1').catch(() => null);
        Tone.getTransport().bpm.value = 96;
        drums.start();
        Tone.getTransport().start(0);
        nodes.push(limiter, compressor, masterFx, master, bus, drumsFx, drums, synth);
      }
      await raw.resume();
      const stats = () => raw.playbackStats?.toJSON?.() ?? null;
      const countSnap = () => ({ ...window.__counts });
      const window_ = async (seconds) => {
        const a = stats();
        const c0 = countSnap();
        await sleep(seconds * 1000);
        const b = stats();
        const c1 = countSnap();
        return {
          seconds,
          underruns: b && a ? b.underrunEvents - a.underrunEvents : null,
          // underrunDuration is SECONDS (AudioPlaybackStats spec unit).
          underrunSec: b && a ? +(b.underrunDuration - a.underrunDuration).toFixed(2) : null,
          bufStarts: c1.bufStart - c0.bufStart,
          oscRunning: c1.oscStart - c1.oscStop,
          restartCalls: c1.restartCalls,
        };
      };

      out.rate = raw.sampleRate;
      out.ctxOpts = c.ctx ?? null;
      out.quantum = raw.renderQuantumSize ?? null;
      out.baseLatencyMs = raw.baseLatency == null ? null : +(raw.baseLatency * 1000).toFixed(1);
      out.state = raw.state;
      await sleep((c.settleS ?? 1.2) * 1000);
      out.windows = [Object.assign({ tag: 'idle' }, await window_(c.measureS ?? 5))];

      if (c.trigger && synth) {
        const pool = lite ? { pad: 8, organ: 8, kalimba: 5, synth: 6 } : { pad: 16, organ: 16, kalimba: 8, synth: 12 };
        const ids = [];
        for (const [instrument, n] of Object.entries(pool)) {
          for (let i = 0; i < n; i += 1) {
            const id = `v-${instrument}-${i}`;
            ids.push(id);
            synth.attack({ id, instrument, x: 0.5, y: 0.5, mode: 'single' });
          }
        }
        synth.attack({ id: 'v-bass', instrument: 'bass', x: 0.5, y: 0.5, mode: 'single' });
        await sleep(400);
        for (const id of ids) synth.release(id);
        synth.release('v-bass');
        out.voicesTriggered = ids.length + 1;
        await sleep((c.releaseSettleS ?? 2.5) * 1000);
        out.windows.push(Object.assign({ tag: 'post-release' }, await window_(c.measureS ?? 5)));
      }

      for (const node of nodes) node.dispose?.();
      await raw.close().catch(() => {});
      out.oscAllocated = window.__counts.oscStart;
      return out;
    }, cfg);
  }

  const ONLY = process.argv[3]?.split(',') ?? null;
  const experiments = [
    { name: 'bare-48k', rate: null, graph: 'none', keepAlive: 'idle' },
    { name: 'bare-24k', rate: 24000, graph: 'none', keepAlive: 'idle' },
    { name: 'lite-24k', rate: 24000, graph: 'lite', keepAlive: 'idle' },
    { name: 'lite-48k', rate: null, graph: 'lite', keepAlive: 'idle' },
    { name: 'full-24k', rate: 24000, graph: 'full', keepAlive: 'idle' },
    { name: 'full-48k', rate: null, graph: 'full', keepAlive: 'idle' },
    // Chat-8 variant A: does a 256-frame quantum (5.33 ms) buy the full rig
    // the headroom lite already gets? balanced is a no-op hint on desktop;
    // interactive is the aggressive counterpart.
    { name: 'full-48k-rs256-bal', rate: null, graph: 'full', keepAlive: 'idle', ctx: { latencyHint: 'balanced', renderSizeHint: 256 } },
    { name: 'full-48k-rs256-int', rate: null, graph: 'full', keepAlive: 'idle', ctx: { latencyHint: 'interactive', renderSizeHint: 256 } },
    { name: 'keepalive-lite-24k', rate: 24000, graph: 'lite', keepAlive: 'live', trigger: true, measureS: 5 },
    { name: 'keepalive-off-lite-24k', rate: 24000, graph: 'lite', keepAlive: 'off', trigger: true, measureS: 5 },
    { name: 'keepalive-full-48k', rate: null, graph: 'full', keepAlive: 'live', trigger: true, measureS: 5 },
    { name: 'keepalive-off-full-48k', rate: null, graph: 'full', keepAlive: 'off', trigger: true, measureS: 5 },
    { name: 'keepalive-offline-24k', rate: 24000, graph: 'lite', keepAlive: 'live', offline: true },
    { name: 'keepalive-offline-48k', rate: 48000, graph: 'full', keepAlive: 'live', offline: true },
  ].filter((e) => !ONLY || ONLY.includes(e.name));

  const results = [];
  for (const cfg of experiments) {
    const r = await run(cfg);
    results.push(r);
    const w = r.windows?.map((x) => `${x.tag}:${x.underruns}/` + x.seconds + 's').join('  ');
    const v = r.variants ? Object.entries(r.variants).map(([k, t]) => `${k}=${t.join('/')}`).join('ms ') + 'ms' : '';
    console.log(`${r.name.padEnd(24)} rate=${r.rate ?? ''} q=${r.quantum ?? ''} lat=${r.baseLatencyMs ?? ''}ms  ${w}${v}  oscRun=${r.windows?.at(-1)?.oscRunning ?? ''} restarts=${r.windows?.at(-1)?.restartCalls ?? r.restartCalls ?? '-'}`);
  }
  writeFileSync(OUT, JSON.stringify(results, null, 2));
  console.log('saved →', OUT);
} finally {
  await browser.close();
}
