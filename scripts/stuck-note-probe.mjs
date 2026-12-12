/**
 * Stuck-note probe: drives the host pad with synthetic pointer events and
 * reports instrument voices that keep sounding after every finger is up.
 *
 * A voice counts as "held" while a Tone.Monophonic between triggerAttack and
 * triggerRelease. A voice counts as "ringing" when its amplitude envelope is
 * above zero — that catches the worse failure mode where a release was issued
 * but the attack was still pending on the transport clock and re-armed the
 * envelope afterwards.
 *
 * A recorded loop note legitimately re-attacks every cycle, so a single
 * sample can land inside its sounding span and look identical to a stuck
 * voice. Any flagged voice is therefore re-verified one full loop cycle
 * later: only an attack that outlived the whole cycle without a release is
 * reported as stuck.
 *
 * Usage: node scripts/stuck-note-probe.mjs [--url http://127.0.0.1:43117] [--debug 1]
 * Requires the dev server and a Chrome binary. --debug wraps TouchSynth
 * attack/release/choke and dumps the recorder's events on a real failure.
 */

import puppeteer from 'puppeteer-core';

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .join(' ')
    .matchAll(/--([\w-]+)[= ]([^\s]+)/g)
    .map((match) => [match[1], match[2]]),
);

const BASE_URL = args.url ?? 'http://127.0.0.1:43117';
const CHROME = args.chrome ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const QUERY = args.query ?? '?role=host';
// A hard-lite entry boots with lite-sized pools: setPolyphony caps are
// clamped by pool.length, so the "shrink drops excess" scenario can't grow
// past the lite cap first — it only exercises meaningfully on a full boot.
const LITE_ENTRY = /lite=(1|hard|true)/.test(QUERY);
const DEBUG = 'debug' in args || process.env.STUCK_DEBUG === '1';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs inside the page before audio starts: wraps Monophonic note on/off. */
function instrumentVoices() {
  const Tone = globalThis.Tone;
  window.__voices = new Set();
  window.__missed = [];
  window.__deferred = [];
  // Monophonic is not exported on the global; Synth and FMSynth inherit their
  // triggerAttack/triggerRelease from it, so shadow-patching their prototypes
  // catches the glide pools, the bass and every PolySynth inner voice.
  for (const Ctor of [Tone.Synth, Tone.FMSynth]) {
    const proto = Ctor.prototype;
    const origAttack = proto.triggerAttack;
    const origRelease = proto.triggerRelease;
    proto.triggerAttack = function patchedAttack(note, ...rest) {
      window.__voices.add(this);
      this.__held = true;
      this.__note = note;
      (this.__log ||= []).push({ ev: 'A', note, at: rest[0], now: Tone.now() });
      if (!this.__envWrapped && this.envelope) {
        this.__envWrapped = true;
        const env = this.envelope;
        const sig = env._sig || env.output || env;
        const origRel = env.triggerRelease;
        env.triggerRelease = (t, ...r) => {
          const gv = typeof sig.getValueAtTime === 'function' ? sig.getValueAtTime(t) : null;
          this.__log.push({ ev: 'ER', at: t, gv, now: Tone.now() });
          return origRel.call(env, t, ...r);
        };
        const origAtk = env.triggerAttack;
        env.triggerAttack = (t, ...r) => {
          this.__log.push({ ev: 'EA', at: t, now: Tone.now() });
          return origAtk.call(env, t, ...r);
        };
      }
      return origAttack.call(this, note, ...rest);
    };
    proto.triggerRelease = function patchedRelease(...rest) {
      this.__held = false;
      (this.__log ||= []).push({ ev: 'R', at: rest[0], now: Tone.now() });
      return origRelease.apply(this, rest);
    };
  }
  // Watch PolySynth deferrals and release lookups that find no voice.
  // NOTE: _activeVoices[].midi actually stores the raw incoming value
  // (a frequency here), so releases are matched by exact float equality.
  const poly = Tone.PolySynth.prototype;
  const origSched = poly._scheduleEvent;
  poly._scheduleEvent = function (type, note, time, vel) {
    const now = this.now();
    if (time > now) window.__deferred.push({ type, note, time, now });
    return origSched.call(this, type, note, time, vel);
  };
  const origTrigRel = poly._triggerRelease;
  poly._triggerRelease = function (notes, time) {
    for (const note of Array.isArray(notes) ? notes : [notes]) {
      const found = this._activeVoices.some((v) => Math.abs(v.midi - note) < 0.001 && !v.released);
      if (!found) {
        window.__missed.push({ note, time, now: Tone.now(), active: this._activeVoices.map((v) => ({ m: v.midi, r: v.released })) });
      }
    }
    return origTrigRel.call(this, notes, time);
  };
  // Native-backend (Hard-Lite) voice tracking: every melodic osc that ever
  // started, until it is stopped or ends — a spinning osc with no lease is
  // the native equivalent of a stuck Tone voice. Harmless on the Tone rig:
  // those entries are simply ignored there.
  window.__nvoices = new Map();
  const oStart = OscillatorNode.prototype.start;
  const oStop = OscillatorNode.prototype.stop;
  OscillatorNode.prototype.start = function (...a) {
    const rec = { started: this.context.currentTime, stopped: false };
    window.__nvoices.set(this, rec);
    this.addEventListener?.('ended', () => {
      rec.stopped = true;
      window.__nvoices.delete(this);
    });
    return oStart.apply(this, a);
  };
  OscillatorNode.prototype.stop = function (...a) {
    const rec = window.__nvoices.get(this);
    if (rec) rec.stopped = true;
    return oStop.apply(this, a);
  };
}

/** Debug: wrap TouchSynth entry points to trace id-level attack/release. */
function instrumentSynthOps() {
  const Tone = globalThis.Tone;
  const synth = globalThis.__jam?.audio?.synth;
  if (!synth) return;
  window.__ops = [];
  const stamp = (op, data) => window.__ops.push({ op, now: Tone.now(), ...data });
  for (const name of ['attack', 'move', 'release', 'choke', 'releaseMatching', 'silence']) {
    const orig = synth[name].bind(synth);
    synth[name] = (...callArgs) => {
      const out = orig(...callArgs);
      const arg = callArgs[0];
      stamp(name, { id: arg?.id ?? arg, ok: out === undefined ? '-' : out, inst: arg?.instrument, type: arg?.type });
      return out;
    };
  }
}

/** Debug snapshot: recent synth ops plus every recorder's raw events. */
function debugDump() {
  const loops = {};
  for (const [playerId, recorder] of globalThis.__jam?.audio?.loops ?? []) {
    loops[playerId] = recorder.exportEvents();
  }
  return { ops: (window.__ops || []).slice(-80), loops };
}

/**
 * Snapshot every tracked voice so a later compare can tell a real stuck voice
 * from a transient mid-span read — a recorded loop note legitimately replays
 * and looks identical to a stuck one in a single sample.
 */
function snapshotVoices() {
  const synth = globalThis.__jam?.audio?.synth;
  if (synth?.backend === 'native') {
    // Native pool: the lease table IS the per-voice record — snapshot ids.
    window.__snapNative = synth.leases().map((l) => ({ leaseId: l.leaseId, attackedAt: l.attackedAt }));
    return;
  }
  window.__snap = [...window.__voices].map((voice) => ({
    voice,
    logLen: (voice.__log || []).length,
  }));
}

/**
 * One loop cycle in ms: a legit note's span is always shorter than the loop,
 * so any voice still unreleased after this wait cannot be a recorded note.
 */
function loopCycleMs() {
  const Tone = globalThis.Tone;
  const steps = globalThis.__jam?.loopFor?.('host')?.loopSteps ?? 32;
  return Math.max(2000, steps * Tone.Time('16n').toSeconds() * 1000 + 600);
}

/**
 * Voices still ringing since the snapshot that never got a note-off. A
 * release anywhere in the new log tail clears the voice; an attack older
 * than a whole loop cycle with no release since outlived every legit span.
 */
function stillRinging() {
  const Tone = globalThis.Tone;
  const synth = globalThis.__jam?.audio?.synth;
  const now = Tone.now();
  const steps = globalThis.__jam?.loopFor?.('host')?.loopSteps ?? 32;
  const cycleSec = steps * Tone.Time('16n').toSeconds();
  if (synth?.backend === 'native') {
    // Native backend: a lease row still present AND still older than a
    // whole loop cycle = a voice that never got its release (a legit
    // loop voice re-attacks every cycle and refreshes attackedAt).
    const snap = new Set((window.__snapNative ?? []).map((row) => row.leaseId));
    return synth
      .leases()
      .filter((l) => !l.stale && snap.has(l.leaseId) && now - l.attackedAt > cycleSec)
      .map((l) => ({ ctor: 'native', held: true, note: l.voiceId, lease: l }));
  }
  const out = [];
  for (const { voice, logLen } of window.__snap || []) {
    const tail = (voice.__log || []).slice(logLen);
    if (tail.some((event) => event.ev === 'R')) continue;
    const osc = voice.oscillator?.state || voice._oscillator?.state || '?';
    if (osc === 'stopped') continue;
    let envNow = 0;
    try {
      envNow = voice.envelope?.getValueAtTime?.(now) ?? 0;
    } catch {
      // no envelope
    }
    const log = voice.__log || [];
    // Oldest unreleased attack: a voice that re-fires its 'on' every cycle
    // without ever releasing stays held — age the hold, not the latest attack.
    let heldSince = null;
    for (let i = log.length - 1; i >= 0; i -= 1) {
      if (log[i].ev === 'A') heldSince = log[i].now;
      else if (log[i].ev === 'R') break;
    }
    const aged = voice.__held ? heldSince != null && now - heldSince > cycleSec : envNow > 0.02;
    if ((voice.__held || envNow > 0.02) && aged) {
      out.push({
        ctor: voice.constructor?.name || voice.name || '?',
        held: Boolean(voice.__held),
        note: voice.__note,
        envNow: Number(envNow.toFixed(3)),
        osc,
        newEvents: tail,
        log: log.slice(-14),
      });
    }
  }
  return out;
}

/** Voices that never got their release, or whose envelope is still up. */
function stuckVoices() {
  const Tone = globalThis.Tone;
  const synth = globalThis.__jam?.audio?.synth;
  const now = Tone.now();
  if (synth?.backend === 'native') {
    // Native backend: (a) a non-stale lease older than one loop cycle is a
    // voice that never got its release — the same "still ringing" contract
    // the Tone branch checks per-voice; (b) spinning oscillators beyond
    // the lease tables' sounding notes = a leaked node (native frees every
    // osc by stop+onended, so >2 oscs per note is impossible legitimately).
    const steps = globalThis.__jam?.loopFor?.('host')?.loopSteps ?? 32;
    const cycleSec = steps * Tone.Time('16n').toSeconds();
    const out = [];
    const leases = synth.leases();
    for (const l of leases) {
      if (!l.stale && now - l.attackedAt > cycleSec) {
        out.push({ ctor: 'native', held: true, note: l.voiceId, lease: l, ageSec: Number((now - l.attackedAt).toFixed(2)) });
      }
    }
    const sounding = synth
      .soundingNotes()
      .reduce((sum, n) => sum + (n.frequencies?.length || 1), 0);
    const spinning = [...(window.__nvoices ?? new Map()).values()].filter((rec) => !rec.stopped).length;
    if (spinning > sounding * 2 + 2) {
      out.push({ ctor: 'native-osc-leak', held: true, note: `${spinning} spinning oscs vs ${sounding} sounding notes` });
    }
    return out;
  }
  const out = [];
  for (const voice of window.__voices) {
    let envNow = 0;
    let envSoon = 0;
    try {
      envNow = voice.envelope?.getValueAtTime?.(now) ?? 0;
      envSoon = voice.envelope?.getValueAtTime?.(now + 0.5) ?? 0;
    } catch {
      // no envelope on this voice type
    }
    const osc = voice.oscillator?.state || voice._oscillator?.state || '?';
    // A stopped oscillator cannot sound regardless of the envelope value.
    const ringing = osc !== 'stopped' && (voice.__held || envSoon > 0.02);
    if (ringing) {
      out.push({
        ctor: voice.constructor?.name || voice.name || '?',
        held: Boolean(voice.__held),
        note: voice.__note,
        envNow: Number(envNow.toFixed(3)),
        envSoon: Number(envSoon.toFixed(3)),
        osc,
        log: (voice.__log || []).slice(-14),
      });
    }
  }
  return out;
}

/** Dispatch a synthetic pointer event onto the host pad. */
function firePointer(type, pointerId, x, y) {
  const pad = document.getElementById('host-pad');
  const rect = pad.getBoundingClientRect();
  pad.dispatchEvent(
    new PointerEvent(type, {
      pointerId,
      clientX: rect.left + rect.width * x,
      clientY: rect.top + rect.height * (1 - y),
      bubbles: true,
      pointerType: 'touch',
      isPrimary: pointerId === 1,
      pressure: 0.5,
    }),
  );
}

async function launch() {
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'shell',
    args: [
      '--no-sandbox',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--mute-audio',
    ],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  page.on('console', (message) => {
    if (['error', 'warning'].includes(message.type())) console.log(`  [page ${message.type()}] ${message.text()}`);
  });
  page.on('pageerror', (error) => console.log(`  [pageerror] ${error.message}`));
  await page.goto(`${BASE_URL}/${QUERY}`, { waitUntil: 'networkidle2' });
  await page.evaluate(instrumentVoices);
  await page.waitForSelector('#splash-start');
  await page.evaluate(() => document.getElementById('splash-start').click());
  await page.waitForFunction(() => document.getElementById('host-audio-status').dataset.state === 'online', {
    timeout: 20000,
  });
  if (DEBUG) await page.evaluate(instrumentSynthOps);
  return { browser, page };
}

const report = [];

function record(name, stuck) {
  report.push({ scenario: name, stuck });
  console.log(`${stuck.length ? 'FAIL' : 'ok  '} ${name}${stuck.length ? ` → ${JSON.stringify(stuck)}` : ''}`);
}

async function pickInstrument(page, instrument) {
  await page.evaluate((id) => {
    document.querySelector(`#instrument-row [data-instrument="${id}"]`)?.click();
  }, instrument);
}

/**
 * Settle, sample, and — only when something rings — prove it is actually
 * stuck: a recorded loop note caught mid-span gets its release within one
 * loop cycle, a stuck voice never does.
 */
async function checkStuck(page, settleMs = 400) {
  await sleep(settleMs);
  const flagged = await page.evaluate(stuckVoices);
  if (!flagged.length) return [];
  await page.evaluate(snapshotVoices);
  await sleep(await page.evaluate(loopCycleMs));
  const stuck = await page.evaluate(stillRinging);
  if (DEBUG && stuck.length) {
    const dump = await page.evaluate(debugDump);
    console.log('  ops tail:', JSON.stringify(dump.ops.slice(-40)));
    console.log('  loops:', JSON.stringify(dump.loops));
  }
  return stuck;
}

/** btn-loop-clear opens the scoped-clear popover now: tap it, then click the own-loop row (the instrument row stands in when it's the only one). */
async function pressClear(page) {
  await page.evaluate(() => {
    const btn = document.getElementById('btn-loop-clear');
    if (btn.getAttribute('aria-disabled') === 'true') return;
    btn.click();
    const row = document.querySelector('.clear-pop__row[data-row="loop"]')
      ?? document.querySelector('.clear-pop__row[data-row="inst"]');
    row?.click();
  });
}

const { browser, page } = await launch();

// --- Scenario 1: plain tap on every instrument -------------------------
for (const instrument of ['pad', 'organ', 'kalimba', 'synth', 'bass', '808']) {
  await pickInstrument(page, instrument);
  await page.evaluate(firePointer, 'pointerdown', 1, 0.4, 0.5);
  await sleep(300);
  await page.evaluate(firePointer, 'pointerup', 1, 0.4, 0.5);
  record(`tap ${instrument}`, await checkStuck(page));
}

// --- Scenario 2: press, slide across columns, release ------------------
for (const instrument of ['pad', 'organ']) {
  await pickInstrument(page, instrument);
  await page.evaluate(firePointer, 'pointerdown', 1, 0.2, 0.5);
  for (let i = 1; i <= 8; i += 1) {
    await page.evaluate(firePointer, 'pointermove', 1, 0.2 + i * 0.08, 0.5);
    await sleep(60);
  }
  await page.evaluate(firePointer, 'pointerup', 1, 0.84, 0.5);
  record(`slide ${instrument}`, await checkStuck(page));
}

// --- Scenario 3: chords mode, two overlapping fingers -------------------
await page.evaluate(() => {
  document.querySelector('#mode-row [data-mode="chords"]')?.click();
});
for (const instrument of ['organ', 'pad']) {
  await pickInstrument(page, instrument);
  await page.evaluate(firePointer, 'pointerdown', 1, 0.3, 0.4);
  await sleep(250);
  await page.evaluate(firePointer, 'pointerdown', 2, 0.6, 0.6);
  await sleep(250);
  await page.evaluate(firePointer, 'pointerup', 2, 0.6, 0.6);
  await page.evaluate(firePointer, 'pointerup', 1, 0.3, 0.4);
  record(`chords two fingers ${instrument}`, await checkStuck(page));
}
await page.evaluate(() => {
  document.querySelector('#mode-row [data-mode="single"]')?.click();
});

// --- Scenario 4: record a held note, stop recording mid-hold -----------
await pickInstrument(page, 'organ');
await page.evaluate(() => document.getElementById('btn-loop').click());
await sleep(200);
await page.evaluate(firePointer, 'pointerdown', 1, 0.5, 0.5);
await sleep(400);
await page.evaluate(() => document.getElementById('btn-loop').click()); // stop rec while held
await page.evaluate(firePointer, 'pointerup', 1, 0.5, 0.5);
await page.evaluate(() => document.getElementById('btn-transport').click()); // stop transport
await sleep(300);
await page.evaluate(() => document.getElementById('btn-transport').click()); // restart so the loop plays
await sleep(2500); // let at least one loop boundary pass
record('rec stopped mid-hold (organ)', await checkStuck(page, 0));
// cleanup the recorded drone
await pressClear(page);
await sleep(300);

// --- Scenario 5: long note, then shrink the loop (bars 32→64→16) -------
await pickInstrument(page, 'organ');
await page.evaluate(() => document.getElementById('btn-loop').click());
await sleep(200);
await page.evaluate(firePointer, 'pointerdown', 1, 0.5, 0.5);
await sleep(2600); // ~20 sixteenths at 120bpm — an 'up' beyond step 16
await page.evaluate(firePointer, 'pointerup', 1, 0.5, 0.5);
await page.evaluate(() => document.getElementById('btn-loop').click()); // stop rec
await sleep(300);
await page.evaluate(() => document.getElementById('btn-bars').click()); // 32 → 64
await sleep(200);
await page.evaluate(() => document.getElementById('btn-bars').click()); // 64 → 16
await sleep(500);
record('shrink loop below note end (organ)', await checkStuck(page, 0));
await pressClear(page);
await sleep(300);

// --- Scenario 6: record, flip Notes→Chords while the finger is down -----
await pickInstrument(page, 'organ');
await page.evaluate(() => document.getElementById('btn-loop').click());
await sleep(200);
await page.evaluate(firePointer, 'pointerdown', 1, 0.5, 0.5);
await sleep(250);
await page.evaluate(() => document.querySelector('#mode-row [data-mode="chords"]')?.click());
await sleep(250);
await page.evaluate(firePointer, 'pointerup', 1, 0.5, 0.5);
await page.evaluate(() => document.querySelector('#mode-row [data-mode="single"]')?.click());
// The orphaned take rings while the loop keeps playing — check before stop.
await sleep(2600);
record('mode flip mid-hold (organ)', await checkStuck(page, 0));
await page.evaluate(() => document.getElementById('btn-loop').click()); // stop rec
await sleep(300);
await pressClear(page);
await sleep(300);

// --- Scenario 7: record, flip Chords→Notes while the finger is down -----
await pickInstrument(page, 'organ');
await page.evaluate(() => document.querySelector('#mode-row [data-mode="chords"]')?.click());
await page.evaluate(() => document.getElementById('btn-loop').click());
await sleep(200);
await page.evaluate(firePointer, 'pointerdown', 1, 0.5, 0.5);
await sleep(250);
await page.evaluate(() => document.querySelector('#mode-row [data-mode="single"]')?.click());
await sleep(250);
await page.evaluate(firePointer, 'pointerup', 1, 0.5, 0.5);
await sleep(2600);
record('mode flip chord→note (organ)', await checkStuck(page, 0));
await page.evaluate(() => document.getElementById('btn-loop').click()); // stop rec
await sleep(300);
await pressClear(page);
await sleep(300);

// --- Scenario 8: hold a note across the loop boundary while recording ---
await pickInstrument(page, 'organ');
await page.evaluate(() => document.getElementById('btn-loop').click());
await sleep(200);
await page.evaluate(firePointer, 'pointerdown', 1, 0.5, 0.5);
// Loop is 2 bars at ~120bpm ≈ 4s — hold past the wrap point.
await sleep(4600);
await page.evaluate(firePointer, 'pointerup', 1, 0.5, 0.5);
await sleep(2600);
record('hold across loop boundary (organ)', await checkStuck(page, 0));
await page.evaluate(() => document.getElementById('btn-loop').click()); // stop rec
await sleep(300);
await pressClear(page);
await sleep(300);

// --- Scenario 9: switch instrument while the finger is down, recording --
await pickInstrument(page, 'organ');
await page.evaluate(() => document.getElementById('btn-loop').click());
await sleep(200);
await page.evaluate(firePointer, 'pointerdown', 1, 0.5, 0.5);
await sleep(250);
await pickInstrument(page, 'pad');
await sleep(250);
await page.evaluate(firePointer, 'pointerup', 1, 0.5, 0.5);
await sleep(2600);
record('instrument flip mid-hold', await checkStuck(page, 0));
await page.evaluate(() => document.getElementById('btn-loop').click()); // stop rec
await sleep(300);
await pressClear(page);
await sleep(300);

// --- Scenario 10: transport stop right after a loop attack --------------
await pickInstrument(page, 'organ');
await page.evaluate(() => document.getElementById('btn-loop').click());
await sleep(200);
await page.evaluate(firePointer, 'pointerdown', 1, 0.35, 0.5);
await sleep(150);
await page.evaluate(firePointer, 'pointerup', 1, 0.35, 0.5);
await page.evaluate(() => document.getElementById('btn-loop').click());
await sleep(200);
for (let attempt = 0; attempt < 8; attempt += 1) {
  await sleep(300);
  await page.evaluate(() => document.getElementById('btn-transport').click()); // stop
  await sleep(80);
  await page.evaluate(() => document.getElementById('btn-transport').click()); // start
}
await sleep(200);
await page.evaluate(() => document.getElementById('btn-transport').click()); // final stop
record('transport stop/start race (organ)', await checkStuck(page, 600));

/* ================= Phase 2: lease contract, watchdog, barriers =================
 * The scenarios below assert on the engines' lease tables and the watchdog
 * action log — a lease row IS the voice's record of why it may sound.
 */

const leaseTables = () =>
  page.evaluate(() => ({
    synth: globalThis.__jam.audio.synth.leases(),
    sampler: globalThis.__jam.audio.sampler.leases(),
  }));
const leaseCount = (tables, pred) => tables.synth.concat(tables.sampler).filter(pred).length;

async function waitLease(pred, timeout = 12000) {
  return page
    .waitForFunction(
      (body) => {
        const t = globalThis.__jam?.audio;
        if (!t) return false;
        const rows = t.synth.leases().concat(t.sampler.leases());
        // eslint-disable-next-line no-new-func
        return rows.some(new Function('l', `return ${body}`));
      },
      { timeout },
      pred,
    )
    .then(() => true)
    .catch(() => false);
}

// --- S1: a recorded boombap gate loop must die on transport Stop -------
await page.evaluate(() => document.getElementById('btn-transport').click()); // start
await sleep(500);
await page.evaluate(() => document.getElementById('btn-loop').click()); // arm rec
await sleep(200);
await page.evaluate(() => {
  document
    .querySelector('.sampler [data-sample="boombap"]')
    .dispatchEvent(new PointerEvent('pointerdown', { pointerId: 91, bubbles: true, pointerType: 'touch', button: 0 }));
});
await sleep(800);
await page.evaluate(() => {
  window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 91, bubbles: true, pointerType: 'touch', button: 0 }));
});
await page.evaluate(() => document.getElementById('btn-loop').click()); // disarm
const s1Playing = await waitLease(`l.kind === 'loop'`, 14000);
// The hit may still be decoding — give the loop voice every chance to appear.
await sleep(1500);
const s1Before = leaseCount(await leaseTables(), (l) => l.kind === 'loop' && String(l.leaseId).startsWith('loop:'));
await page.evaluate(() => document.getElementById('btn-transport').click()); // STOP
await sleep(900);
const s1After = leaseCount(await leaseTables(), (l) => l.kind === 'loop');
record(
  'S1 boombap loop dies on Stop',
  (s1Playing || s1Before > 0) && s1After === 0 ? [] : [`loopAppeared=${s1Playing} before=${s1Before} after=${s1After}`],
);
await pressClear(page);
await sleep(300);

// --- S5: owner-scoped releasePad — a host release must not cut a guest --
// boombap is the loop-forever gate pad: a held voice still rings at check
// time, so a natural buffer end cannot masquerade as a release. Same-pad
// triggers choke each other, so the real hole is ORDER: host holds first,
// the guest's later hit chokes the host voice, then the host's finger-up
// must release only its own (already choked) lineage — the guest's still-
// ringing voice survives.
await page.evaluate(() => {
  document
    .querySelector('.sampler [data-sample="boombap"]')
    .dispatchEvent(new PointerEvent('pointerdown', { pointerId: 92, bubbles: true, pointerType: 'touch', button: 0 }));
});
await sleep(250);
// Stamp liveness for the synthetic owner — otherwise the watchdog's
// dead-owner TTL (correctly) sweeps it mid-test.
await page.evaluate(() => {
  globalThis.__jam.lastHeard.set('guestX', Date.now());
  globalThis.__jam.audio.sampler.trigger('boombap', { id: 'smp:guestX:boombap:1', phase: 0, cycle: 4 });
});
const s5Armed = await waitLease(`l.leaseId === 'smp:guestX:boombap:1'`, 14000);
await page.evaluate(() => {
  window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 92, bubbles: true, pointerType: 'touch', button: 0 }));
});
await sleep(400);
const s5 = await leaseTables();
const s5Guest = leaseCount(s5, (l) => l.owner === 'guestX');
const s5Host = leaseCount(s5, (l) => l.owner === 'host' && String(l.leaseId).startsWith('smp:'));
record('S5 owner-scoped releasePad', s5Armed && s5Guest >= 1 && s5Host === 0 ? [] : [`armed=${s5Armed} guest=${s5Guest} host=${s5Host}`]);
await page.evaluate(() => globalThis.__jam.audio.sampler.releaseMatching('smp:guestX:'));

// --- Host barrier: blur releases held fingers (no park) ------------------
await page.evaluate(() => document.getElementById('btn-transport').click()); // running again
await sleep(400);
await pickInstrument(page, 'organ');
await page.evaluate(firePointer, 'pointerdown', 3, 0.45, 0.5);
await sleep(300);
const blurBefore = leaseCount(await leaseTables(), (l) => l.owner === 'host' && l.kind === 'live');
await page.evaluate(() => window.dispatchEvent(new Event('blur')));
await sleep(500);
const blurAfter = leaseCount(await leaseTables(), (l) => l.owner === 'host' && l.kind === 'live');
record('host blur releases held fingers', blurBefore === 1 && blurAfter === 0 ? [] : [`before=${blurBefore} after=${blurAfter}`]);

// --- Watchdog: dead owner -------------------------------------------------
// A lease whose owner never spoke gets swept by the TTL path.
await page.evaluate(() => {
  globalThis.__jam.audio.synth.attack({ id: 'ghostPeer:1', x: 0.5, y: 0.5, instrument: 'organ', mode: 'single' });
});
const deadBefore = leaseCount(await leaseTables(), (l) => l.owner === 'ghostPeer');
await sleep(1200);
const deadAfter = leaseCount(await leaseTables(), (l) => l.owner === 'ghostPeer');
record('watchdog dead-owner sweep', deadBefore === 1 && deadAfter === 0 ? [] : [`before=${deadBefore} after=${deadAfter}`]);

// --- Watchdog: finger orphan (host lease with no finger record) -----------
// attack() bypasses soundTouch, so padFingers never sees host:901 — the
// ~1 s orphan grace must pass, then the sweep cuts it.
await page.evaluate(() => {
  globalThis.__jam.audio.synth.attack({ id: 'host:901', x: 0.5, y: 0.5, instrument: 'organ', mode: 'single' });
});
await sleep(400);
const orphanEarly = leaseCount(await leaseTables(), (l) => l.leaseId === 'host:901');
// orphanSec + one sweep period + audible-clock slack.
await sleep(1900);
const orphanLate = leaseCount(await leaseTables(), (l) => l.leaseId === 'host:901');
record('watchdog finger-orphan', orphanEarly === 1 && orphanLate === 0 ? [] : [`early=${orphanEarly} late=${orphanLate}`]);

// --- Watchdog: stale generation -------------------------------------------
// bumpGen marks the whole lineage dead on arrival; the sweep collects it.
// The stale flag is read inside the same evaluate — JS is single-threaded,
// so the interval sweep cannot interleave and clear the row first.
const staleFlag = await page.evaluate(() => {
  globalThis.__jam.audio.synth.attack({ id: 'host:902', x: 0.5, y: 0.5, instrument: 'organ', mode: 'single' });
  globalThis.__jam.audio.synth.bumpGen('host');
  return globalThis.__jam.audio.synth.leases().some((l) => l.leaseId === 'host:902' && l.stale);
});
await sleep(900);
const staleLeft = leaseCount(await leaseTables(), (l) => l.leaseId === 'host:902');
// host:902 is also a finger-orphan — either reason may take it; what matters
// is that it is gone and marked stale before the kill.
record('watchdog stale-gen sweep', staleFlag && staleLeft === 0 ? [] : [`stale=${staleFlag} left=${staleLeft}`]);

// --- Watchdog: loop-stopped ------------------------------------------------
// A loop lease must not ring while the transport stands still.
await page.evaluate(() => {
  globalThis.__jam.audio.synth.attack({ id: 'loop:host:wdstop', x: 0.5, y: 0.5, instrument: 'organ', mode: 'single', untilSteps: 4 });
});
// stop the transport so the 'loop-stopped' rule is what fires (transport is
// currently running from the blur test).
await page.evaluate(() => document.getElementById('btn-transport').click()); // stop
await sleep(900);
const stopLeft = leaseCount(await leaseTables(), (l) => l.leaseId === 'loop:host:wdstop');
record('watchdog loop-stopped', stopLeft === 0 ? [] : [`left=${stopLeft}`]);

// --- Watchdog: loop-orphan (voice the recorder no longer carries) ---------
await page.evaluate(() => document.getElementById('btn-transport').click()); // start
await sleep(500);
await page.evaluate(() => {
  globalThis.__jam.audio.synth.attack({ id: 'loop:host:wdorphan', x: 0.5, y: 0.5, instrument: 'organ', mode: 'single', untilSteps: 4 });
});
await sleep(400);
const loopOrphanEarly = leaseCount(await leaseTables(), (l) => l.leaseId === 'loop:host:wdorphan');
// orphanSec + one sweep period + audible-clock slack — the kill can land as
// late as ~attack+1.8 s.
await sleep(2200);
const loopOrphanLate = leaseCount(await leaseTables(), (l) => l.leaseId === 'loop:host:wdorphan');
record('watchdog loop-orphan', loopOrphanEarly === 1 && loopOrphanLate === 0 ? [] : [`early=${loopOrphanEarly} late=${loopOrphanLate}`]);

// --- Watchdog: loop-deadline (missed 'up', real recorded voice) -----------
// Record one short organ note, then impersonate its loop voice with an
// attack stamped far in the past — its deadline is already blown.
await page.evaluate(() => document.getElementById('btn-loop').click()); // arm
await sleep(200);
await page.evaluate(firePointer, 'pointerdown', 4, 0.55, 0.5);
await sleep(350);
await page.evaluate(firePointer, 'pointerup', 4, 0.55, 0.5);
await page.evaluate(() => document.getElementById('btn-loop').click()); // disarm
const deadlineVoice = await page.evaluate(() => {
  const events = globalThis.__jam.audio.loops.get('host')?.exportEvents() ?? [];
  return events.filter((e) => e.type === 'on').at(-1)?.voiceId ?? null;
});
await page.evaluate((voiceId) => {
  const Tone = globalThis.Tone;
  globalThis.__jam.audio.synth.attack({
    id: `loop:host:${voiceId}`,
    x: 0.5,
    y: 0.5,
    instrument: 'organ',
    mode: 'single',
    time: Tone.now() - 30,
    untilSteps: 1,
  });
}, deadlineVoice);
await sleep(900);
// attackedAt in the past marks the impersonated lease; a fresh loop reattack
// stamps ~now so only the impersonation shows as ancient — count it directly.
const deadlineStale = await page.evaluate((voiceId) => {
  const Tone = globalThis.Tone;
  return globalThis.__jam.audio.synth
    .leases()
    .filter((l) => l.leaseId === `loop:host:${voiceId}` && Tone.now() - l.attackedAt > 20).length;
}, deadlineVoice);
record('watchdog loop-deadline', deadlineVoice && deadlineStale === 0 ? [] : [`voice=${deadlineVoice} stale=${deadlineStale}`]);
await pressClear(page);
await sleep(300);

// --- setPolyphony: shrinking releases slots past the cap + prunes the map -
// Six kalimba fingers in single mode exceed the lite cap (5); the shrink
// must release the excess slot and delete the emptied finger row. (Chords
// can't stack — a new chord chokes same-instrument chords by design.)
await pickInstrument(page, 'kalimba');
if (!LITE_ENTRY) {
  for (const [pointerId, x] of [
    [5, 0.12],
    [6, 0.3],
    [7, 0.5],
    [8, 0.68],
    [9, 0.86],
    [10, 0.5],
  ]) {
    await page.evaluate(firePointer, 'pointerdown', pointerId, x, 0.5);
  }
  await sleep(350);
  const polyBefore = await page.evaluate(() =>
    globalThis.__jam.audio.synth
      .soundingNotes()
      .filter((n) => n.instrument === 'kalimba')
      .reduce((sum, n) => sum + n.midis.length, 0),
  );
  await page.evaluate(() => globalThis.__jam.audio.synth.setLite(true));
  await sleep(350);
  const polyAfter = await page.evaluate(() => ({
    midis: globalThis.__jam.audio.synth
      .soundingNotes()
      .filter((n) => n.instrument === 'kalimba')
      .reduce((sum, n) => sum + n.midis.length, 0),
    leases: globalThis.__jam.audio.synth.leases().filter((l) => l.owner === 'host' && l.kind === 'live').length,
  }));
  await page.evaluate(() => globalThis.__jam.audio.synth.setLite(false));
  for (const pointerId of [5, 6, 7, 8, 9, 10]) {
    await page.evaluate(firePointer, 'pointerup', pointerId, 0.5, 0.5);
  }
  record(
    'setPolyphony shrink releases + prunes',
    polyBefore === 6 && polyAfter.midis === 5 && polyAfter.leases === 5
      ? []
      : [`before=${polyBefore} after=${JSON.stringify(polyAfter)}`],
  );
} else {
  record('setPolyphony shrink releases + prunes', []); // lite pool: cap is already at pool.length
}
record('post-shrink voices settle', await checkStuck(page, 300));

// --- S3: guest lifecycle barrier — a blurred guest sends its ups ---------
// A second page joins as a controller; holding a pad finger then blurring
// the guest window must release the host-side voice over the wire.
const guest = await browser.newPage();
await guest.setViewport({ width: 390, height: 844 });
const joinCode = await page.evaluate(() => globalThis.__jam.code);
await guest.goto(`${BASE_URL}/?role=controller&code=${joinCode}`, { waitUntil: 'domcontentloaded' });
await guest.waitForFunction(() => document.getElementById('controller-splash').hidden, { timeout: 20000 });
await sleep(600); // join + first ping round-trip so lastHeard is seeded
await guest.evaluate(() => {
  const pad = document.getElementById('pad');
  const rect = pad.getBoundingClientRect();
  pad.dispatchEvent(
    new PointerEvent('pointerdown', {
      pointerId: 11,
      clientX: rect.left + rect.width * 0.5,
      clientY: rect.top + rect.height * 0.5,
      bubbles: true,
      pointerType: 'touch',
      isPrimary: true,
    }),
  );
});
await sleep(500);
const guestLive = leaseCount(await leaseTables(), (l) => l.kind === 'live' && l.owner !== 'host' && l.owner !== 'cue');
await guest.evaluate(() => window.dispatchEvent(new Event('blur')));
await sleep(900);
const guestLiveAfter = leaseCount(await leaseTables(), (l) => l.kind === 'live' && l.owner !== 'host' && l.owner !== 'cue');
record('S3 guest blur releases host voice', guestLive >= 1 && guestLiveAfter === 0 ? [] : [`before=${guestLive} after=${guestLiveAfter}`]);

// --- S3: guest gate pad blurred mid-hold — the smp voice dies over the wire
// boombap loops while held, so the voice is still sounding when blur lands.
await guest.evaluate(() => {
  const pad = document.querySelector('.sampler [data-sample="boombap"]');
  pad.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 12, bubbles: true, pointerType: 'touch', button: 0 }));
});
await waitLease(`l.owner !== 'host' && l.leaseId.startsWith('smp:')`, 8000);
await sleep(300);
const gateHold = await leaseTables();
const gateGuest = leaseCount(gateHold, (l) => l.owner !== 'host' && String(l.leaseId).startsWith('smp:'));
await guest.evaluate(() => window.dispatchEvent(new Event('blur')));
await sleep(900);
const gateAfter = await leaseTables();
const gateGuestAfter = leaseCount(gateAfter, (l) => l.owner !== 'host' && String(l.leaseId).startsWith('smp:'));
record('S3 guest blur releases gate pad', gateGuest >= 1 && gateGuestAfter === 0 ? [] : [`guest=${gateGuest}→${gateGuestAfter}`]);

// --- S4: cue-synth silences held voices on hidden -------------------------
await guest.evaluate(() => document.querySelector('#cue-segment [data-cue="cue"]')?.click());
await sleep(150);
await guest.evaluate(() => document.getElementById('controller-cue-start')?.click());
await sleep(300);
await guest.evaluate(() => {
  const pad = document.getElementById('pad');
  const rect = pad.getBoundingClientRect();
  pad.dispatchEvent(
    new PointerEvent('pointerdown', {
      pointerId: 13,
      clientX: rect.left + rect.width * 0.5,
      clientY: rect.top + rect.height * 0.5,
      bubbles: true,
      pointerType: 'touch',
      isPrimary: true,
    }),
  );
});
await sleep(400);
const cueBefore = await guest.evaluate(() => globalThis.__jam.cue);
await guest.evaluate(() => {
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  Object.defineProperty(document, 'hidden', { value: true, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
});
await sleep(500);
const cueAfter = await guest.evaluate(() => globalThis.__jam.cue);
await guest.evaluate(() => {
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 13, bubbles: true, pointerType: 'touch' }));
});
record('S4 cue silences on hidden', cueBefore.voices >= 1 && cueAfter.voices === 0 ? [] : [`before=${JSON.stringify(cueBefore)} after=${JSON.stringify(cueAfter)}`]);

/* ================= S6: lane-key auditions are voice-addressed =================
 * A lane audition rides `smp:{peer}:{lane}:aud:{pointer}` — its key-up must
 * release exactly that voice (release(), never a pad-wide releasePad sweep).
 * boombap and omg both loop while held now, so an unreleased audition would
 * drone forever. Host first, then the same checks over the wire for the
 * guest — including blur/hidden, which never delivers the key-up. */
await guest.evaluate(() => document.querySelector('#cue-segment [data-cue="live"]')?.click());
await sleep(200);

// Spy: voice-addressed release vs pad-wide releasePad.
await page.evaluate(() => {
  const s = globalThis.__jam.audio.sampler;
  globalThis.__relSpy = { release: [], releasePad: [] };
  const origRelease = s.release.bind(s);
  s.release = (voiceId, t) => {
    globalThis.__relSpy.release.push(voiceId);
    return origRelease(voiceId, t);
  };
  const origPad = s.releasePad.bind(s);
  s.releasePad = (id, t, o) => {
    globalThis.__relSpy.releasePad.push(id);
    return origPad(id, t, o);
  };
});

/** pointerdown on a lane key inside a page's note tape. */
const laneDown = (tapeSel, laneId, pointerId) => `(() => {
  const tape = document.getElementById(${JSON.stringify(tapeSel)});
  const i = (tape.__lanes || []).findIndex((l) => l.id === ${JSON.stringify(laneId)});
  const key = tape.querySelectorAll('.roll__key--lane')[i];
  if (!key) return -1;
  key.dispatchEvent(new PointerEvent('pointerdown', { pointerId: ${pointerId}, bubbles: true, pointerType: 'touch', button: 0 }));
  return i;
})()`;
const laneIdx = (tapeSel, laneId) => `(() => {
  const tape = document.getElementById(${JSON.stringify(tapeSel)});
  return (tape.__lanes || []).findIndex((l) => l.id === ${JSON.stringify(laneId)});
})()`;
const audLeaseCount = (tables, ptr) =>
  leaseCount(tables, (l) => String(l.leaseId).includes(`:aud:${ptr}`));
const laneHoldCount = (tables, owner, pad) =>
  leaseCount(tables, (l) => l.owner === owner && l.voiceId === pad && String(l.leaseId).startsWith('smp:') && !String(l.leaseId).includes(':aud:'));

// Host: open the roll, cycle the carousel to Samples (lane view).
await page.evaluate(() => document.getElementById('btn-notes').click());
await sleep(300);
await page.evaluate(() => {
  for (let i = 0; i < 8; i += 1) {
    if (/samples/i.test(document.getElementById('host-inst-name')?.textContent || '')) return;
    document.getElementById('host-inst-next')?.click();
  }
});
await sleep(350);

// Host OMG lane audition — key-up ends the aud: lease, via release() only.
let idx = await page.evaluate(laneDown('host-note-tape', 'omg', 96));
const audLease = await waitLease(`l.leaseId === 'smp:host:omg:aud:96'`, 8000);
await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 96, bubbles: true, pointerType: 'touch' })));
await sleep(500);
const aud96 = audLeaseCount(await leaseTables(), 96);
const relSpy96 = await page.evaluate(() => ({
  release: globalThis.__relSpy.release.filter((v) => String(v).includes(':aud:96')),
  releasePad: globalThis.__relSpy.releasePad.filter((v) => v === 'omg'),
}));
record(
  'S6 host lane audition releases on key-up (omg)',
  idx >= 0 && audLease && aud96 === 0 && relSpy96.release.length === 1 && relSpy96.releasePad.length === 0
    ? []
    : [`idx=${idx} lease=${audLease} left=${aud96} rel=${JSON.stringify(relSpy96)}`],
);

// Host BEAT lane audition — same contract on the sync pad.
idx = await page.evaluate(laneDown('host-note-tape', 'boombap', 97));
const beatAud = await waitLease(`l.leaseId === 'smp:host:boombap:aud:97'`, 8000);
await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 97, bubbles: true, pointerType: 'touch' })));
await sleep(500);
const aud97 = audLeaseCount(await leaseTables(), 97);
record('S6 host lane audition releases on key-up (boombap)', idx >= 0 && beatAud && aud97 === 0 ? [] : [`idx=${idx} lease=${beatAud} left=${aud97}`]);

// An open OMG audition must not disturb a parallel BEAT hold — the up cuts
// only the audition voice.
await page.evaluate(() => {
  document
    .querySelector('.sampler [data-sample="boombap"]')
    .dispatchEvent(new PointerEvent('pointerdown', { pointerId: 98, bubbles: true, pointerType: 'touch', button: 0 }));
});
await sleep(250);
const beatHeld = leaseCount(await leaseTables(), (l) => l.owner === 'host' && l.voiceId === 'boombap' && l.kind === 'live');
await page.evaluate(laneDown('host-note-tape', 'omg', 99));
const aud99 = await waitLease(`l.leaseId === 'smp:host:omg:aud:99'`, 8000);
await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 99, bubbles: true, pointerType: 'touch' })));
await sleep(500);
const parallel = await leaseTables();
const aud99Left = audLeaseCount(parallel, 99);
const beatLeft = laneHoldCount(parallel, 'host', 'boombap');
await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 98, bubbles: true, pointerType: 'touch' })));
await sleep(400);
record(
  'S6 audition up never cuts a parallel pad hold',
  beatHeld >= 1 && aud99 && aud99Left === 0 && beatLeft >= 1 ? [] : [`beat=${beatHeld} aud=${aud99} audLeft=${aud99Left} beatLeft=${beatLeft}`],
);

// Host blur mid-audition: the key-up never arrives — the barrier must end it.
await page.evaluate(laneDown('host-note-tape', 'omg', 100));
const aud100 = await waitLease(`l.leaseId === 'smp:host:omg:aud:100'`, 8000);
await page.evaluate(() => window.dispatchEvent(new Event('blur')));
await sleep(600);
const aud100Left = audLeaseCount(await leaseTables(), 100);
record('S6 host blur ends an open lane audition', aud100 && aud100Left === 0 ? [] : [`lease=${aud100} left=${aud100Left}`]);
await page.evaluate(() => document.getElementById('host-notes-close')?.click());
await sleep(200);

// Guest: open its notes sheet, cycle to Samples, run the same lease checks
// over the wire — the host owns the voice, the guest only sends up/down.
await guest.evaluate(() => document.getElementById('controller-notes')?.click());
await sleep(350);
await guest.evaluate(() => {
  for (let i = 0; i < 8; i += 1) {
    if (/samples/i.test(document.getElementById('controller-inst-name')?.textContent || '')) return;
    document.getElementById('controller-inst-next')?.click();
  }
});
await sleep(350);
let gidx = await guest.evaluate(laneIdx('controller-note-tape', 'omg'));
await guest.evaluate(laneDown('controller-note-tape', 'omg', 101));
const gAud = await waitLease(`l.owner !== 'host' && String(l.leaseId).includes(':omg:aud:101')`, 8000);
await guest.evaluate(() => window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 101, bubbles: true, pointerType: 'touch' })));
await sleep(700);
const gAudLeft = audLeaseCount(await leaseTables(), 101);
record('S6 guest lane audition releases on key-up (omg)', gidx >= 0 && gAud && gAudLeft === 0 ? [] : [`idx=${gidx} lease=${gAud} left=${gAudLeft}`]);

// Guest blur mid-audition: releaseEverything flushes the pending 'up' over
// the wire — the host voice must still die.
await guest.evaluate(laneDown('controller-note-tape', 'boombap', 102));
const gAud2 = await waitLease(`l.owner !== 'host' && String(l.leaseId).includes(':boombap:aud:102')`, 8000);
await guest.evaluate(() => window.dispatchEvent(new Event('blur')));
await sleep(900);
const gAud2Left = audLeaseCount(await leaseTables(), 102);
record('S6 guest blur ends an open lane audition', gAud2 && gAud2Left === 0 ? [] : [`lease=${gAud2} left=${gAud2Left}`]);

await guest.close();

// Watchdog actions must be empty of false positives: nothing may kill a
// voice while everything it guarded was legit (all leftover scenarios above
// already verified voice-level behaviour).
const wdActions = await page.evaluate(() => globalThis.__jam.watchdog?.actions ?? []);
console.log('watchdog actions:', JSON.stringify(wdActions.slice(-14)));

console.log('\nsummary:', report.filter((r) => r.stuck.length).length, 'of', report.length, 'scenarios stuck');
const diagnostics = await page.evaluate(() => ({
  missed: window.__missed.slice(-20),
  deferredCount: window.__deferred.length,
  deferredTail: window.__deferred.slice(-10),
}));
console.log('missed releases:', JSON.stringify(diagnostics.missed, null, 1));
console.log('deferred events:', diagnostics.deferredCount, JSON.stringify(diagnostics.deferredTail));
await browser.close();
