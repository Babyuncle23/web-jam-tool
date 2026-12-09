/**
 * Regression probe: wrap-around note painting.
 * Mounts a probe rhythm-strip on the host page and inspects painted
 * segment geometry for wrap-around notes (1-row and 2-row modes).
 *
 * Usage: node scripts/wrap-note-probe.mjs [base-url]
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 60000,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});

try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('pageerror:', e.message));
  await page.setViewport({ width: 1366, height: 800 });
  await page.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('document.body.dataset.view === "host" && Boolean(globalThis.__jam)', { timeout: 20000 });
  await page.click('#splash-start');
  await page.waitForFunction('Boolean(globalThis.__jam && globalThis.__jam.audio)', { timeout: 20000 });

  const report = await page.evaluate(async () => {
    const { createRhythmStrip } = await import('/src/ui/rhythm-strip.js');
    const stage = document.getElementById('host-pad').parentElement;
    const strip = createRhythmStrip(stage, { hardLite: () => false });
    const el = strip.el;
    el.style.display = 'none'; // hidden probe — layout still computes
    el.style.display = '';

    const track = el.querySelector('.rhythm-strip__track');
    const w = track.clientWidth;

    const dump = (label, { notes, steps, expanded }) => {
      strip.setData({ notes, steps, mode: 'notes', instrument: 'pad', canEdit: () => true });
      if (expanded !== undefined) strip.setExpanded(expanded);
      const px = w / (expanded ? 32 : steps);
      const segs = [...el.querySelectorAll('.cluster__seg')].map((s) => ({
        part: s.className.replace('cluster__seg', '').trim(),
        left: +(s.style.left || '0').replace('px', ''),
        width: +(s.style.width || '0').replace('px', ''),
        row: s.closest('.strip-row2') ? 1 : 0,
      }));
      return { label, steps, expanded: Boolean(expanded), stepPx: +px.toFixed(2), segs };
    };

    const note = (step, endStep, dur) => ({ step, endStep, duration: dur, voiceId: `v${step}`, instrument: 'pad' });

    const synthRows = [
      // 1-row mode, 2 bars: head at 30, tail lands 0..2
      dump('1-row step30 dur4 wrap', { notes: [note(30, 2)], steps: 32 }),
      // 1-row: starts last step, wraps 1
      dump('1-row step31 dur2 wrap', { notes: [note(31, 1)], steps: 32 }),
      // expanded 4 bars: note crossing the 31|32 row seam (no loop wrap)
      dump('2-row step30 dur4 seam', { notes: [note(30, 34)], steps: 64, expanded: true }),
      // expanded 4 bars: note crossing the 63|0 LOOP seam
      dump('2-row step62 dur4 loopwrap', { notes: [note(62, 2)], steps: 64, expanded: true }),
      // expanded: wrap that lands back in the SAME row (start r1, wraps past 63 into r0 and beyond)
      dump('2-row step40 dur56 samerow', { notes: [note(40, 32)], steps: 64, expanded: true }),
      // 1-row same: very long note covering > 1 loop fraction
      dump('1-row step30 dur30 almost-full', { notes: [note(30, 28)], steps: 32 }),
      // Bug 1: expanded note whose wrap produces TWO pieces in the same
      // row — coverage 10..63, 0..31, 32..41 → pieces {r0@10,22},
      // {r1@0,32}, {r0@0,10}: the second row-0 piece (loop steps 32..41 =
      // the tail at the loop start) used to be dropped silently.
      dump('2-row step10 dur60 samerowdrop', { notes: [note(10, 70)], steps: 64, expanded: true }),
      // anticipation case: a tap near seam quantizes to step 0 — a HELD
      // gesture across the seam gives step 31 → up at 2 (duration 3 wrap)
      dump('1-row step31 dur3 anticip', { notes: [note(31, 2)], steps: 32 }),
    ];

    /* ---------- live-recorded wrap note through the REAL view strip ----------
       Rec on + transport running: press near the loop's last steps, hold
       across the seam, release. Then read the VIEW strip's painted segs —
       this is the path real users hit. */
    const Tone = globalThis.Tone;
    const jam = globalThis.__jam;
    document.getElementById('btn-loop').click();
    const pad = document.getElementById('host-pad');
    const fire = (type, id, x, y) => {
      const r = pad.getBoundingClientRect();
      pad.dispatchEvent(new PointerEvent(type, {
        pointerId: id, clientX: r.left + r.width * x, clientY: r.top + r.height * (1 - y),
        bubbles: true, pointerType: 'touch', isPrimary: true, pressure: 0.5,
      }));
    };
    const stripEl = document.querySelector('.rhythm-strip');
    const liveDump = () => {
      const px = stripEl.querySelector('.rhythm-strip__track').clientWidth / 32;
      return {
        segs: [...stripEl.querySelectorAll('.cluster__seg')].map((s) => ({
          part: s.className.replace('cluster__seg', '').trim(),
          left: parseFloat(s.style.left) / px,
          w: parseFloat(s.style.width) / px,
        })),
        notes: jam.noteSteps ? [...document.querySelectorAll('.cluster__seg')].map((s) => s.style.cssText) : [],
      };
    };
    // Park transport at ~step 29 of 32 (bpm 120 -> 125ms/step; use transport ticks).
    const tr = Tone.getTransport();
    tr.start(0);
    const tps = (tr.PPQ || 192) / 4;
    // Wait until transport is within the last 3 steps of the loop, then press.
    const waitStep = (target) => new Promise((resolve) => {
      const poll = () => {
        const pos = (tr.ticks / tps) % 32;
        if (pos >= target) return resolve(pos);
        setTimeout(poll, 5);
      };
      poll();
    });
    await waitStep(29.5);
    const downPos = (tr.ticks / tps) % 32;
    fire('pointerdown', 5, 0.4, 0.5);
    const heldFrom = downPos;
    // Wait until pos wraps past 0 and lands in [2, 8) — not just `>=`.
    await new Promise((resolve) => {
      const poll = () => {
        const pos = (tr.ticks / tps) % 32;
        if (pos >= 2 && pos < 8) return resolve(pos);
        setTimeout(poll, 5);
      };
      poll();
    });
    const upPos = (tr.ticks / tps) % 32;
    fire('pointerup', 5, 0.4, 0.5);
    await new Promise((r) => setTimeout(r, 350));
    const live = { heldFrom: +heldFrom.toFixed(2), upAt: +upPos.toFixed(2), ...liveDump() };
    // Second take: a quick tap released just past the seam inside the
    // 0.35 anticipation window (down ~31.8, up ~32.2 -> quantized 0 -> up 0).
    tr.pause();
    return { synthRows, live };
  });

  for (const row of report.synthRows) {
    console.log(`\n${row.label} (steps=${row.steps} expanded=${row.expanded} stepPx=${row.stepPx})`);
    for (const s of row.segs) {
      const start = s.left / row.stepPx;
      const end = start + s.width / row.stepPx;
      console.log(`  ${s.part.padEnd(6)} row${s.row}  left=${s.left}px  w=${s.width}px  =>  steps ${start.toFixed(2)}..${end.toFixed(2)}`);
    }
    if (!row.segs.length) console.log('  (no segs painted)');
  }
  console.log('\nLIVE recorded wrap note:');
  console.log(`  heldFrom=${report.live.heldFrom} upAt=${report.live.upAt}`);
  for (const s of report.live.segs) {
    console.log(`  ${s.part.padEnd(6)} left=${s.left.toFixed(2)}st w=${s.w.toFixed(2)}st`);
  }
  if (!report.live.segs.length) console.log('  (no segs painted)');
} finally {
  await browser.close();
}
