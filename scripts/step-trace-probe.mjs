/**
 * Step-alignment probe: measures every clock that can stamp, show, or play a
 * note — in ONE timeline, per tap.
 *
 *   transportStep   transport.ticks            (Tone now() = currentTime+lookAhead)
 *   audibleStep     getTicksAtTime(currentTime) (the clock ears & the playhead use)
 *   playheadVisual  implied position from the strip's --loop-delay anchor
 *   stampedNote     rec.notes() last row's step after the finger lifts
 *   renderedNote    .cluster__seg left ÷ stepPx in the DOM
 *   recorderStep    inferred: pos at each synth.attack('loop:*') call
 *
 * Usage: node scripts/step-trace-probe.mjs  (dev server on :43117)
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const launch = () =>
  puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    protocolTimeout: 90000,
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  });

/* Wire every clock into window.__m on one page. Returns nothing — the page
   gains __m (logs) and __vis(t) (implied visual loop-step at time t). */
async function instrument(page, recKey) {
  await page.evaluate(async (key) => {
    const jam = globalThis.__jam;
    const engine = jam.audio?.engine ?? null;
    const tone = engine?.tone ?? null;
    const transport = tone?.getTransport?.() ?? null;
    const TPS = (transport?.PPQ || 192) / 4;
    const ctx = tone?.getContext?.() ?? null;
    const raw = ctx?.rawContext ?? null;
    const M = (window.__m = { caps: [], plays: [], anchors: [], draws: 0, pulses: [] });
    const pos = transport ? () => transport.ticks / TPS : () => null;
    // The probe's "audible" is the same clock posNow() uses — render time
    // minus the device's output latency, not raw.currentTime.
    const audibleAt = () => (jam.audio?.engine?.audibleTime ? jam.audio.engine.audibleTime() : raw?.currentTime ?? 0);
    const aud = transport ? () => transport.getTicksAtTime(audibleAt()) / TPS : () => null;
    M.posFn = pos;
    const log = (type, lagMs) => M.caps.push({ t: performance.now(), type, pos: pos(), aud: aud(), lag: lagMs ?? null });
    const wrapRec = (rec) => {
      if (!rec || rec.__wrapped) return;
      rec.__wrapped = true;
      for (const m of ['capture', 'captureHit', 'captureRelease']) {
        if (typeof rec[m] !== 'function') continue;
        const orig = rec[m].bind(rec);
        rec[m] = (...a) => {
          // capture(event): event.lagMs; captureHit(sample, lagMs): a[1].
          const lag = m === 'capture' ? a[0]?.lagMs : a[1];
          log(`${m}:${a[0]?.type ?? a[0]}`, lag);
          return orig(...a);
        };
      }
    };
    // The host recorder may not exist until Rec toggles — poll for it and
    // for any guest recorders that appear later.
    const poll = setInterval(() => {
      for (const r of jam.audio?.loops?.values?.() ?? []) wrapRec(r);
    }, 300);
    window.__uninstall = () => clearInterval(poll);
    if (jam.audio?.synth) {
      const sa = jam.audio.synth.attack.bind(jam.audio.synth);
      jam.audio.synth.attack = (...a) => {
        const id = String(a[0]?.id ?? a[0] ?? '');
        if (id.startsWith('loop:')) M.plays.push({ t: performance.now(), id, pos: pos(), aud: aud() });
        return sa(...a);
      };
    }
    if (ctx?.draw?.schedule) {
      const ds = ctx.draw.schedule.bind(ctx.draw);
      ctx.draw.schedule = (cb, time) => { M.draws += 1; return ds(cb, time); };
    }
    if (jam.socket?.pulse) {
      const op = jam.socket.pulse.bind(jam.socket);
      jam.socket.pulse = (step, opts) => { M.pulses.push({ t: performance.now(), step, pos: pos() }); return op(step, opts); };
    }
    const strip = document.querySelector('.rhythm-strip');
    const osp = strip.style.setProperty.bind(strip.style);
    strip.style.setProperty = (k, v, p) => {
      if (k === '--loop-delay' || k === '--loop-seconds') {
        const nSteps = parseFloat(strip.style.getPropertyValue('--steps')) || 32;
        let loopS = null;
        for (let i = M.anchors.length - 1; i >= 0; i -= 1) {
          if (M.anchors[i].k === '--loop-seconds') { loopS = M.anchors[i].v; break; }
        }
        const entry = { t: performance.now(), k, v: parseFloat(v) };
        if (k === '--loop-delay' && loopS != null && transport) {
          entry.offset = ((-parseFloat(v) * nSteps) / loopS) - aud(); // anchor implied pos − audible pos, in steps
        }
        M.anchors.push(entry);
        if (M.anchors.length > 600) M.anchors.splice(0, 300);
      }
      return osp(k, v, p);
    };
    const n = () => parseFloat(strip.style.getPropertyValue('--steps')) || 32;
    /** Implied visual loop position (steps) at performance.now()-domain t.
        Pairs the NEWEST --loop-delay with the --loop-seconds written just
        BEFORE it (tick() writes seconds then delay in the same batch). */
    window.__vis = (t = performance.now()) => {
      let delayIdx = -1;
      for (let i = M.anchors.length - 1; i >= 0; i -= 1) {
        if (M.anchors[i].k === '--loop-delay') { delayIdx = i; break; }
      }
      if (delayIdx < 0) return null;
      let loopS = null;
      for (let i = delayIdx - 1; i >= 0; i -= 1) {
        if (M.anchors[i].k === '--loop-seconds') { loopS = M.anchors[i].v; break; }
      }
      if (loopS == null) return null;
      const a = M.anchors[delayIdx];
      const stepMs = (loopS * 1000) / n();
      const anchorStep = (-a.v * n()) / loopS;
      return (anchorStep + (t - a.t) / stepMs) % n();
    };
    /** RENDERED truth: the carrier element's live translateX → loop step. */
    window.__css = () => {
      const carrier = document.querySelector('.rhythm-strip__track .rhythm-strip__carrier');
      if (!carrier) return null;
      const w = carrier.parentElement.clientWidth || 1;
      const tx = new DOMMatrixReadOnly(getComputedStyle(carrier).transform).m41;
      if (!Number.isFinite(tx)) return null;
      const frac = 1 + tx / w; // translateX(-100%) → 0 sweeps frac 0 → 1
      return frac * n();
    };
    window.__meta = { key, tps: TPS, lookAhead: ctx?.lookAhead ?? null, sr: raw?.sampleRate ?? null };
  }, recKey);
}

/** Tap the pad once when the RENDERED playhead crosses `target` (loop
   * steps). __css is the live transform — the line the player taps against.
   * __vis (anchor model) is the fallback for a parked/unticked carrier. */
async function tapAtVisual(page, padSel, target, holdMs = 220, pid = 91) {
  await page.waitForFunction(
    (want) => {
      const v2 = window.__css?.() ?? window.__vis?.();
      return v2 != null && v2 >= want - 0.04 && v2 <= want + 0.12;
    },
    { timeout: 15000, polling: 12 },
    target,
  );
  return page.evaluate(
    async ({ sel, holdMs, pid }) => {
      const pad = document.querySelector(sel);
      const r = pad.getBoundingClientRect();
      const x = r.left + r.width * 0.42;
      const y = r.top + r.height * 0.55;
      const visAtDown = window.__vis();
      const cssAtDown = window.__css?.();
      const posAtDown = window.__m.posFn();
      let audAtDown = null;
      try {
        const engine = globalThis.__jam?.audio?.engine;
        const tr = engine?.tone?.getTransport?.();
        const raw = engine?.tone?.getContext?.()?.rawContext;
        const at = engine?.audibleTime ? engine.audibleTime() : raw?.currentTime;
        if (tr && at != null) audAtDown = tr.getTicksAtTime(at) / 48;
      } catch { /* guest pages have no audio engine — aud pairs host-side */ }
      const cap0 = window.__m.caps.length;
      pad.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: pid, clientX: x, clientY: y, isPrimary: true, pointerType: 'touch' }));
      await new Promise((r2) => setTimeout(r2, holdMs));
      const visAtUp = window.__vis();
      pad.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: pid, clientX: x, clientY: y, isPrimary: true, pointerType: 'touch' }));
      await new Promise((r2) => setTimeout(r2, 60));
      return { visAtDown, cssAtDown, posAtDown, audAtDown, visAtUp, caps: window.__m.caps.slice(cap0) };
    },
    { sel: padSel, holdMs, pid },
  );
}

/** The step a fresh take landed on — voiceId embeds the pointer id (`…:<pid>#N`),
    latest take wins when the same pointer tapped repeatedly. Returns all owners. */
async function stampedFor(page, pid) {
  return page.evaluate((p) => {
    const out = [];
    for (const [key, rec] of globalThis.__jam?.audio?.loops?.entries?.() ?? []) {
      if (key.startsWith('saved:')) continue;
      const mine = rec.notes().filter((m) => String(m.voiceId).includes(`:${p}#`));
      if (!mine.length) continue;
      mine.sort((a, b) => parseInt(String(a.voiceId).split('#')[1]) - parseInt(String(b.voiceId).split('#')[1]));
      const n = mine.at(-1);
      out.push({ owner: key, step: n.step, endStep: n.endStep, voiceId: n.voiceId });
    }
    return out;
  }, pid);
}

/** DOM truth: the painted seg start for the cluster at `step` (row-aware). */
async function renderedAt(page, step) {
  return page.evaluate((s) => {
    const strip = document.querySelector('.rhythm-strip');
    const cluster = [...strip.querySelectorAll('.rhythm-strip__cluster')].find((c) => Number(c.dataset.step) === s);
    if (!cluster) return null;
    const track = cluster.parentElement;
    const px = (track.clientWidth || 1) / (parseFloat(strip.style.getPropertyValue('--steps')) || 32);
    const seg = cluster.querySelector('.cluster__seg');
    const row = cluster._row ?? 0;
    return seg ? +(seg.offsetLeft / px + row * 32).toFixed(2) : null;
  }, step);
}

const fmt = (v) => (v == null ? '—' : (+v).toFixed(2));
function report(tag, rows) {
  console.log(`\n== ${tag} ==`);
  console.log('   tap |  visAtTap  cssPos  stamped  rendered |  pos(ticks)  audible  ΔlookAhead');
  for (const r of rows) {
    console.log(
      `   ${r.label} |     ${fmt(r.visAtDown)}    ${fmt(r.cssAtDown)}    ${fmt(r.stamped)}    ${fmt(r.rendered)}   |     ${fmt(r.pos)}     ${fmt(r.aud)}    ${fmt(r.pos - r.aud)}`,
    );
  }
}

try {
  /* ================= A: host full ================= */
  const hostBrowser = await launch();
  const host = await hostBrowser.newPage();
  host.on('pageerror', (e) => console.log(`  [host pageerror] ${e.message}`));
  await host.setViewport({ width: 390, height: 844 });
  await host.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await host.waitForFunction('document.body.dataset.view === "host" && Boolean(globalThis.__jam)', { timeout: 20000, polling: 500 });
  await host.click('#splash-start');
  await host.waitForFunction('Boolean(globalThis.__jam && globalThis.__jam.audio)', { timeout: 20000, polling: 500 });
  await host.evaluate(() => {
    if (!globalThis.__jam?.audio?.engine?.transportRunning) document.getElementById('btn-transport')?.click();
  });
  await host.waitForFunction('Boolean(globalThis.__jam?.audio?.engine?.transportRunning)', { timeout: 10000, polling: 250 });
  // Rec on → host recorder exists
  await host.evaluate(() => document.getElementById('btn-loop')?.click());
  await host.waitForFunction('Boolean(globalThis.__jam?.loopFor?.("host"))', { timeout: 8000, polling: 250 });
  await instrument(host, 'host');
  const meta = await host.evaluate(() => window.__meta);
  console.log('meta:', JSON.stringify(meta));
  await sleep(500);

  const readTap = async (pid, owner = 'host') => {
    await sleep(200);
    const s = await stampedFor(host, pid);
    const stamp = s.find((m) => m.owner === owner)?.step ?? null;
    const rendered = stamp != null ? await renderedAt(host, stamp) : null;
    return { stamp, rendered };
  };
  const rowsA = [];
  for (const target of [4, 8]) {
    const t = await tapAtVisual(host, '#host-pad', target, 220, 91);
    const { stamp, rendered } = await readTap(91);
    const cap = t.caps?.[0];
    rowsA.push({ label: `→${target}`, ...t, stamped: stamp, rendered, pos: cap?.pos, aud: cap?.aud });
    await sleep(200);
  }
  report('A — Host FULL (lookAhead ' + meta.lookAhead + 's)', rowsA);

  /* ================= B: lite + freeze ================= */
  await host.evaluate(() => globalThis.__jam.setLiteMode?.(true));
  await sleep(400);
  const metaB = await host.evaluate(() => ({ la: globalThis.__jam.audio.engine.tone.getContext().lookAhead }));
  const rowsB = [];
  for (const target of [4, 8]) {
    const t = await tapAtVisual(host, '#host-pad', target, 220, 91);
    const { stamp, rendered } = await readTap(91);
    const cap = t.caps?.[0];
    rowsB.push({ label: `→${target}`, ...t, stamped: stamp, rendered, pos: cap?.pos, aud: cap?.aud });
    await sleep(200);
  }
  report(`B — Host LITE (lookAhead ${metaB.la}s)`, rowsB);

  // 300ms main-thread freeze, then tap instantly at thaw — the playhead the
  // user trusted was frozen mid-sweep (driven mode shows the honest frozen
  // frame; the stamp must still land on the true clock).
  const frozen = await host.evaluate(async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < 300) { /* freeze */ }
    const cssFrozen = window.__css?.();
    const pos = window.__m.posFn();
    const pad = document.querySelector('#host-pad');
    const r = pad.getBoundingClientRect();
    const x = r.left + r.width * 0.42, y = r.top + r.height * 0.55;
    pad.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 92, clientX: x, clientY: y, isPrimary: true, pointerType: 'touch' }));
    await new Promise((r2) => setTimeout(r2, 220));
    pad.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 92, clientX: x, clientY: y, isPrimary: true, pointerType: 'touch' }));
    await new Promise((r2) => setTimeout(r2, 60));
    const cap = window.__m.caps.at(-2);
    return { cssFrozen, pos, capPos: cap?.pos, capAud: cap?.aud };
  });
  const stampedF = await stampedFor(host, 92).then((s) => s.find((m) => m.owner === 'host')?.step ?? null);
  // ~two frames after thaw the driven playhead must be back on the clock.
  await sleep(250);
  const afterThaw = await host.evaluate(() => ({
    css: window.__css?.(),
    aud: (() => { const e = globalThis.__jam.audio.engine; const t = e.tone.getTransport(); return t.getTicksAtTime(e.audibleTime ? e.audibleTime() : e.tone.getContext().rawContext.currentTime) / 48; })(),
  }));
  console.log(`\n== B2 — 300ms freeze then instant tap ==`);
  console.log(`   css@tap ${fmt(frozen.cssFrozen)} | stamped ${fmt(stampedF)} | cap.pos ${fmt(frozen.capPos)} cap.aud ${fmt(frozen.capAud)} | post-thaw css ${fmt(afterThaw.css)} aud%32 ${fmt(afterThaw.aud % 32)}`);

  /* ================= B3: fake outputLatency + pos<0 =================
     Stub getOutputTimestamp to report a 120ms pipeline: the audible clock
     must trail the render clock by ~120ms and stamps must keep landing on
     the audible grid. Then restart the transport while stubbed so the
     audible clock sits BEFORE transport start → posNow clamps to 0 and a
     tap must stamp step 0 (pre-clamp bug: −1 % 32 → step 31). */
  const latInfo = await host.evaluate(() => {
    const engine = globalThis.__jam.audio.engine;
    const raw = engine.tone.getContext().rawContext;
    if (!raw.getOutputTimestamp.__probeStub) {
      const orig = raw.getOutputTimestamp?.bind(raw);
      const stub = () => ({ contextTime: raw.currentTime - 0.12, performanceTime: performance.now() });
      stub.__probeStub = true;
      stub.__orig = orig;
      raw.getOutputTimestamp = stub;
    }
    return engine.latencyInfo();
  });
  console.log('\n== B3 — fake 120ms output pipeline ==');
  console.log(`   latencyInfo: ${JSON.stringify(latInfo)}`);
  const tB3 = await tapAtVisual(host, '#host-pad', 4, 220, 93);
  const b3 = await readTap(93);
  console.log(`   →4 css ${fmt(tB3.cssAtDown)} aud@down ${fmt(tB3.audAtDown)} stamped ${fmt(b3.stamp)}`);

  // pos<0 clamp: restart transport while the stubbed audible clock still
  // sits ~120ms behind → posNow < 0 right after start → clamp → step 0.
  const neg = await host.evaluate(async () => {
    const engine = globalThis.__jam.audio.engine;
    document.getElementById('btn-transport')?.click(); // stop
    await new Promise((r) => setTimeout(r, 120));
    document.getElementById('btn-transport')?.click(); // start (pos ≈ 0, aud ≈ −1 step)
    await new Promise((r) => setTimeout(r, 60));
    const pad = document.querySelector('#host-pad');
    const r = pad.getBoundingClientRect();
    const x = r.left + r.width * 0.42, y = r.top + r.height * 0.55;
    pad.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 94, clientX: x, clientY: y, isPrimary: true, pointerType: 'touch' }));
    await new Promise((r2) => setTimeout(r2, 200));
    pad.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 94, clientX: x, clientY: y, isPrimary: true, pointerType: 'touch' }));
    await new Promise((r2) => setTimeout(r2, 60));
    return window.__m.caps.at(-2) ?? null;
  });
  await sleep(200);
  const stampedNeg = await stampedFor(host, 94).then((s) => s.find((m) => m.owner === 'host')?.step ?? null);
  console.log(`   pos<0 tap → stamped ${fmt(stampedNeg)} (cap.pos ${fmt(neg?.pos)} cap.aud ${fmt(neg?.aud)})`);
  // Restore the real timestamp for the rest of the suite.
  await host.evaluate(() => {
    const raw = globalThis.__jam.audio.engine.tone.getContext().rawContext;
    if (raw.getOutputTimestamp.__probeStub) raw.getOutputTimestamp = raw.getOutputTimestamp.__orig;
  });

  /* ================= C: BPM churn ================= */
  await host.evaluate(async () => {
    const engine = globalThis.__jam.audio.engine;
    for (const b of [80, 150, 96, 180, 120]) {
      engine.previewBpm(b);
      await new Promise((r) => setTimeout(r, 260));
    }
    engine.setBpm(120);
    await new Promise((r) => setTimeout(r, 500));
  });
  const rowsC = [];
  for (const target of [4, 8]) {
    const t = await tapAtVisual(host, '#host-pad', target, 220, 91);
    const { stamp, rendered } = await readTap(91);
    const cap = t.caps?.[0];
    rowsC.push({ label: `→${target}`, ...t, stamped: stamp, rendered, pos: cap?.pos, aud: cap?.aud });
    await sleep(200);
  }
  report('C — Host after BPM churn', rowsC);

  // Recorder↔transport alignment: where did loop events actually attack?
  const plays = await host.evaluate(() => window.__m.plays.slice(-12));
  console.log('   loop attacks (pos should ≡ event.step mod 32):', JSON.stringify(plays));
  const offs = await host.evaluate(() =>
    window.__m.anchors.filter((a) => a.k === '--loop-delay' && a.offset != null).slice(-16).map((a) => +a.offset.toFixed(2)));
  console.log('   anchor offsets (anchor-implied − audible, steps):', JSON.stringify(offs));

  /* ================= D: guest under latency ================= */
  const guestBrowser = await launch();
  const guest = await guestBrowser.newPage();
  guest.on('pageerror', (e) => console.log(`  [guest pageerror] ${e.message}`));
  const joinUrl = await host.evaluate(() => globalThis.__jam.joinUrl);
  const code = new URL(joinUrl).searchParams.get('code');
  await guest.setViewport({ width: 390, height: 844 });
  await guest.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
  await guest.waitForFunction('document.body.dataset.view === "controller" && Boolean(globalThis.__jam)', { timeout: 30000, polling: 500 });

  // Inject 120±50ms on guest INBOUND (host:pulse, host:pong) AND host
  // INBOUND (controller:touch, controller:ping) — the symmetric one-way
  // delay the RTT probe and the stamp compensation both have to beat.
  await guest.evaluate(() => {
    const sock = globalThis.__jam?.socket?.socket;
    const orig = sock.onevent.bind(sock);
    window.__lag = [];
    sock.onevent = (packet) => {
      const name = packet?.data?.[0];
      if (name === 'host:pulse' || name === 'host:pong') {
        if (name === 'host:pulse') window.__lag.push({ step: packet.data[1]?.step, vis: window.__css?.() ?? window.__vis?.() ?? null });
        return setTimeout(() => orig(packet), 120 + Math.random() * 100 - 50);
      }
      return orig(packet);
    };
  });
  await host.evaluate(() => {
    const sock = globalThis.__jam?.socket?.socket;
    const orig = sock.onevent.bind(sock);
    sock.onevent = (packet) => {
      const name = packet?.data?.[0];
      if (name === 'controller:touch' || name === 'controller:ping') return setTimeout(() => orig(packet), 120 + Math.random() * 100 - 50);
      return orig(packet);
    };
  });
  await instrument(guest, 'guest-visual');
  // Host already instrumented — its wrap-poll catches the guest recorder.

  // The guest's rAF playhead drive only spins when something visible needs
  // it — a guest staring at the strip is exactly the user this metric
  // guards. Open the notes sheet (otherwise the carrier updates once per
  // pulse — a 4-step staircase — and |css−aud| reads a constant ~1).
  await guest.evaluate(() => document.getElementById('controller-notes')?.click());
  await guest.waitForFunction('!document.getElementById("controller-notes-sheet")?.hidden', { timeout: 10000, polling: 500 }).catch(() => {});

  // Guest Rec ON (its own Rec toggle arms its peer recorder on the host).
  await guest.evaluate(() => document.getElementById('controller-loop')?.click());
  await sleep(400);
  // Warm-up touch so the guest's recorder exists, then it gets wrapped.
  await guest.evaluate(() => {
    const pad = document.querySelector('#pad');
    const r = pad.getBoundingClientRect();
    const x = r.left + r.width * 0.5, y = r.top + r.height * 0.5;
    pad.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 93, clientX: x, clientY: y, isPrimary: true, pointerType: 'touch' }));
    setTimeout(() => pad.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 93, clientX: x, clientY: y, isPrimary: true, pointerType: 'touch' })), 120);
  });
  await sleep(800);

  const rowsD = [];
  for (const target of [4, 8]) {
    const t = await tapAtVisual(guest, '#pad', target, 220, 94);
    await sleep(900); // let the delayed touch land + commit on the host
    const s = await stampedFor(host, 94);
    const g = s.find((m) => m.owner !== 'host');
    const gRendered = g ? await renderedAt(guest, g.step) : null;
    const cap = await host.evaluate(() => window.__m.caps.slice(-3).at(0));
    rowsD.push({ label: `→${target}`, ...t, stamped: g?.step, rendered: gRendered, pos: cap?.pos, aud: cap?.aud });
    await sleep(300);
  }
  report('D — GUEST under 120±50ms both ways', rowsD);
  const hostCaps = await host.evaluate(() => window.__m.caps.slice(-8));
  console.log('   host caps tail:', JSON.stringify(hostCaps));
  const gNotes = await host.evaluate(() => {
    const out = {};
    for (const [key, rec] of globalThis.__jam?.audio?.loops?.entries?.() ?? []) {
      out[key] = rec.notes().map((n) => `${n.voiceId}@s${n.step}→${n.endStep}`);
    }
    return out;
  });
  console.log('   recorder notes:', JSON.stringify(gNotes));

  // Guest drift stability: rendered position vs host audible, sampled over
  // a few seconds — must stay ≤ ~0.6 steps and never grow.
  const driftTrail = [];
  const hostAudNow = () => {
    const engine = globalThis.__jam.audio.engine;
    const t = engine.tone.getTransport();
    return { aud: t.getTicksAtTime(engine.audibleTime()) / 48, wt: Date.now() };
  };
  for (let i = 0; i < 8; i += 1) {
    // Bracket the guest sample with two host reads and interpolate the host's
    // audible position AT the guest's instant — Promise.all'd evaluates land
    // 10-40ms apart, which alone fakes ±0.3 steps of drift.
    const h1 = await host.evaluate(hostAudNow);
    const g = await guest.evaluate(() => ({ css: window.__css?.() ?? window.__vis?.(), dbg: globalThis.__jam?.dbg ?? null, wt: Date.now() }));
    const h2 = await host.evaluate(hostAudNow);
    if (g.css != null && h2.wt > h1.wt) {
      const rate = (h2.aud - h1.aud) / (h2.wt - h1.wt);
      const audAtG = (h1.aud + rate * (g.wt - h1.wt)) % 32;
      let d = Math.abs(g.css - audAtG) % 32;
      driftTrail.push(+Math.min(d, 32 - d).toFixed(2));
    }
    await sleep(350);
  }
  console.log('   guest|css − hostAud| trail:', JSON.stringify(driftTrail));
  console.log('   guest dbg:', JSON.stringify(await guest.evaluate(() => globalThis.__jam?.dbg ?? null)));

  /* ================= VERDICTS ================= */
  const fails = [];
  const ok = (cond, label) => { if (!cond) fails.push(label); };
  const dist = (a, b, n = 32) => { let d = Math.abs(a - b) % n; return Math.min(d, n - d); };

  // (a/b/c) host: rendered playhead within ~0.2 of audible; stamp === intent.
  for (const [tag, rows] of [['A', rowsA], ['B', rowsB], ['C', rowsC]]) {
    for (const r of rows) {
      const target = Number(r.label.slice(1));
      const vis = r.cssAtDown ?? r.visAtDown;
      // audAtDown is read in the SAME evaluate as cssAtDown — comparing a
      // visual sample to a capture-time audible sample would bake the
      // evaluate round-trip (~10-30ms ≈ 0.15-0.3 steps) into the verdict.
      const audNow = r.audAtDown ?? r.aud;
      ok(vis != null && dist(vis, audNow % 32) <= 0.2, `${tag}${r.label}: |visual−aud| ${fmt(vis == null || audNow == null ? null : dist(vis, audNow % 32))} > 0.2`);
      ok(r.stamped === target, `${tag}${r.label}: stamped ${fmt(r.stamped)} !== intent ${target}`);
      ok(r.rendered == null || dist(r.rendered, r.stamped) <= 0.5, `${tag}${r.label}: rendered ${fmt(r.rendered)} vs stamped ${fmt(r.stamped)}`);
    }
  }
  // (b2) freeze: the stamp still lands on the true clock; the playhead
  // re-locks within ~2 frames of the thaw.
  if (frozen.capPos != null && stampedF != null) {
    // The stamp basis is posNow (aud-domain) — capAud, not the lookAhead-led
    // capPos the ticks domain reports.
    const expectedF = Math.floor((frozen.capAud ?? frozen.capPos) + 0.35 + 1e-6) % 32;
    ok(stampedF === expectedF, `B2: stamped ${fmt(stampedF)} !== pos-at-tap ${fmt(expectedF)}`);
  } else fails.push('B2: no capture/ stamp data');
  ok(afterThaw.css != null && dist(afterThaw.css, afterThaw.aud % 32) <= 0.2, `B2: post-thaw |css−aud| ${fmt(afterThaw.css == null ? null : dist(afterThaw.css, afterThaw.aud % 32))} > 0.2`);
  // (d) guest: each stamp within 1 of intent (jitter bound), mean < 0.6,
  // and the rendered playhead never drifts > 0.6 from the host's audible.
  const gErrs = [];
  for (const r of rowsD) {
    const target = Number(r.label.slice(1));
    if (r.stamped != null) gErrs.push(dist(r.stamped, target));
    ok(r.stamped != null && dist(r.stamped, target) <= 1, `D${r.label}: stamped ${fmt(r.stamped)} vs intent ${target}`);
  }
  if (gErrs.length) {
    const mean = gErrs.reduce((a, b) => a + b, 0) / gErrs.length;
    ok(mean < 0.6, `D: mean stamp error ${mean.toFixed(2)} ≥ 0.6`);
  }
  if (driftTrail.length) {
    const worst = Math.max(...driftTrail);
    ok(worst <= 0.6, `D: guest drift worst ${worst} > 0.6`);
    // Growth = a trend, not an endpoint diff: one jittered sample at the
    // edge of the window must not read as "drifting away".
    const mean = (a) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
    const head = mean(driftTrail.slice(0, 3));
    const tail = mean(driftTrail.slice(-3));
    ok(tail - head <= 0.3, `D: guest drift grows ${head.toFixed(2)}→${tail.toFixed(2)} (means)`);
  }

  // (b3) audible-clock stub: ~120ms trail applied; a stubbed tap still
  // stamps its intent; the pos<0 restart clamps to step 0, never 31.
  ok(Math.abs((latInfo?.audibleDelayMs ?? 0) - 120) < 40, `B3: audibleDelayMs ${fmt(latInfo?.audibleDelayMs)} ≉ 120`);
  ok(b3.stamp === 4, `B3: stubbed tap stamped ${fmt(b3.stamp)} !== intent 4`);
  ok(stampedNeg === 0, `B3: pos<0 tap stamped ${fmt(stampedNeg)} !== 0`);

  if (fails.length) {
    console.log(`\nSTEP-TRACE FAIL (${fails.length}):`);
    for (const f of fails) console.log(`   ✗ ${f}`);
    process.exitCode = 1;
  } else {
    console.log('\nSTEP-TRACE OK');
  }

  await hostBrowser.close();
  await guestBrowser.close();
} catch (e) {
  console.log('PROBE ERROR:', e.message);
  process.exitCode = 1;
}
