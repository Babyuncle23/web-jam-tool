/**
 * Who allocates audio nodes mid-performance? Patches the native node
 * factories before page load, drags a finger on the host pad for N ms and
 * buckets creations by the first app-frame of each stack.
 *
 *   node scripts/node-leak-probe.mjs [url] [dragMs]
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const DRAG_MS = Number(process.argv[3] ?? 6000);
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'shell',
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800 });
await page.evaluateOnNewDocument(() => {
  window.__stacks = new Map();
  window.__raw = {};
  const note = (kind) => {
    const stack = new Error('x').stack || '';
    if (window.__capture && !window.__raw[kind]) window.__raw[kind] = stack;
    const lines = stack.split('\n');
    const srcFrame = lines.find((l) => l.includes('/src/audio/'));
    // First 3 real frames after the wrapper + the app frame if present.
    const frames = lines.filter((l) => / at /.test(l)).slice(2, 6).map((l) => l.trim().replace(/\s*\(.*\)\s*$/, ''));
    const key = `${kind} @ ${frames.join(' <- ')}${srcFrame ? `  [${srcFrame.trim().replace(/^at /, '').replace(/:\d+:\d+\)?$/, '')}]` : ''}`;
    window.__stacks.set(key, (window.__stacks.get(key) || 0) + 1);
  };
  const wrap = (proto, name, kind) => {
    const orig = proto?.[name];
    if (!orig) return;
    proto[name] = function counted(...rest) {
      note(kind);
      return orig.apply(this, rest);
    };
  };
  for (const P of [window.AudioContext, window.OfflineAudioContext].filter(Boolean)) {
    wrap(P.prototype, 'createOscillator', 'osc');
    wrap(P.prototype, 'createBufferSource', 'bufsrc');
    wrap(P.prototype, 'createGain', 'gain');
    wrap(P.prototype, 'createConstantSource', 'constsrc');
    wrap(P.prototype, 'createBiquadFilter', 'biquad');
    wrap(P.prototype, 'createDynamicsCompressor', 'comp');
    wrap(P.prototype, 'createDelay', 'delay');
    wrap(P.prototype, 'createConvolver', 'conv');
    wrap(P.prototype, 'createWaveShaper', 'shaper');
  }
});
await page.goto(`${BASE}?role=host`, { waitUntil: 'networkidle2' });
await page.waitForFunction(() => /^[A-Z2-9]{4}$/.test(document.getElementById('host-code')?.textContent || ''), { timeout: 10000 });
await page.click('#splash-start');
await page.waitForFunction(() => document.getElementById('audio-splash')?.hidden === true, { timeout: 30000 });
await sleep(400);

// Count Tone-level call volume alongside node creation.
await page.evaluate(() => {
  const t = window.Tone;
  window.__counts = { synthAttack: 0, synthRelease: 0, oscStart: 0, oscStartInner: 0, oscStop: 0, oscRestart: 0, omniStart: 0 };
  window.__states = [];
  const wrap = (obj, name, key) => {
    if (!obj || !(name in obj)) return console.log('missing', key);
    const o = obj[name];
    obj[name] = function (...a) { window.__counts[key] += 1; return o.apply(this, a); };
  };
  wrap(t.Synth.prototype, 'triggerAttack', 'synthAttack');
  wrap(t.Synth.prototype, 'triggerRelease', 'synthRelease');
  wrap(t.Oscillator.prototype, 'stop', 'oscStop');
  wrap(t.Oscillator.prototype, 'restart', 'oscRestart');
  wrap(t.Oscillator.prototype, '_start', 'oscStartInner');
  wrap(t.OmniOscillator.prototype, 'start', 'omniStart');
  const oStart = t.Oscillator.prototype.start;
  t.Oscillator.prototype.start = function (time, ...rest) {
    const n = Math.max(this.toSeconds(time), this.context.currentTime);
    const tl = this._state?._timeline ?? this._state?._events ?? [];
    const events = tl.slice(-6).map((e) => `${e.state}@${(e.time - n).toFixed(3)}`);
    if (window.__capture) window.__states.push({ op: 'start', arg: +this.toSeconds(time).toFixed(3), n: +n.toFixed(3), state: this._state?.getValueAtTime?.(n), events });
    window.__counts.oscStart += 1;
    return oStart.call(this, time, ...rest);
  };
  const oStop = t.Oscillator.prototype.stop;
  t.Oscillator.prototype.stop = function (time, ...rest) {
    const n = Math.max(this.toSeconds(time), this.context.currentTime);
    const tl = this._state?._timeline ?? this._state?._events ?? [];
    const events = tl.slice(-6).map((e) => `${e.state}@${(e.time - n).toFixed(3)}`);
    if (window.__capture) window.__states.push({ op: 'stop', arg: +this.toSeconds(time).toFixed(3), n: +n.toFixed(3), state: this._state?.getValueAtTime?.(n), events });
    return oStop.call(this, time, ...rest);
  };
});

// Drag on the pad like the rec-drag phase: no recording, just touch moves.
const box = await page.evaluate(() => {
  const r = document.getElementById('host-pad').getBoundingClientRect();
  return { x: r.x, y: r.y, width: r.width, height: r.height };
});
const cx = box.x + box.width / 2;
const cy = box.y + box.height / 2;
await page.mouse.move(cx, cy);
await page.mouse.down();
await page.evaluate(() => { window.__capture = 1; });
const t0 = Date.now();
let i = 0;
while (Date.now() - t0 < DRAG_MS) {
  const t = (Date.now() - t0) / 1000;
  await page.mouse.move(cx + Math.sin(t * 2) * box.width * 0.35, cy + Math.cos(t * 1.4) * box.height * 0.35);
  i += 1;
  await sleep(8);
}
await page.mouse.up();
await sleep(500);

const stacks = await page.evaluate(() => [...window.__stacks.entries()].sort((a, b) => b[1] - a[1]));
const raw = await page.evaluate(() => window.__raw.gain || '');
const counts = await page.evaluate(() => window.__counts);
let total = 0;
for (const [k, n] of stacks) total += n;
console.log(`drag ${DRAG_MS}ms, moves ${i}, nodes ${total}`);
console.log('tone calls:', JSON.stringify(counts));
const states = await page.evaluate(() => {
  const a = window.__states;
  return { len: a.length, mid: a.slice(Math.floor(a.length / 2), Math.floor(a.length / 2) + 24) };
});
console.log('state samples:', states.len);
for (const s of states.mid) console.log(JSON.stringify(s));
for (const [k, n] of stacks.slice(0, 15)) console.log(String(n).padStart(6), k);
console.log('--- raw gain stack ---');
console.log(raw);
await browser.close();
