/* Verify: mobile Load-file picker (label-for path) + first-tap fixes
   (slop 20px, scroll-guard, one-shot suppressClick, inst-card dead zones,
   Rec pre-ready hint). Host + guest, hasTouch. */
import puppeteer from 'puppeteer-core';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const BASE = 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (cond, name) => {
  if (cond) { pass += 1; console.log(`  PASS ${name}`); }
  else { fail += 1; console.log(`  FAIL ${name}`); }
};

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'shell',
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-backgrounding-occluded-windows'],
  protocolTimeout: 90000,
});

const newHost = async () => {
  const p = await browser.newPage();
  await p.setViewport({ width: 390, height: 844, hasTouch: true });
  p.on('pageerror', (e) => console.log('  [page ERR]', e.message));
  await p.goto(`${BASE}/?role=host`, { waitUntil: 'networkidle2' });
  await p.waitForSelector('#splash-start');
  await p.bringToFront();
  return p;
};
const startAudio = async (p) => {
  await p.evaluate(() => document.getElementById('splash-start').click());
  await p.waitForFunction(() => document.getElementById('host-audio-status').dataset.state === 'online', { timeout: 20000 });
  await sleep(250);
};
const newGuest = async (code) => {
  const p = await browser.newPage();
  await p.setViewport({ width: 390, height: 844, hasTouch: true });
  p.on('pageerror', (e) => console.log('  [guest ERR]', e.message));
  await p.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'networkidle2' });
  await p.bringToFront();
  return p;
};

// touchStart → optional touchMove(dx,dy steps) → touchEnd on the element's center.
const touchTap = async (page, sel, { dx = 0, dy = 0, steps = 4, midFn = null, scope = null } = {}) => {
  const b = await page.evaluate((s, sc) => {
    const root = sc ? document.querySelector(sc) : document;
    const el = root?.querySelector?.(s) || document.querySelector(s);
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, sel, scope);
  if (!b) throw new Error(`no element ${sel}`);
  await sleep(120);
  await page.touchscreen.touchStart(b.x, b.y);
  for (let i = 1; i <= steps && (dx || dy); i += 1) {
    await page.touchscreen.touchMove(b.x + (dx * i) / steps, b.y + (dy * i) / steps);
    await sleep(16);
  }
  if (midFn) await midFn(page);
  await page.touchscreen.touchEnd();
  await sleep(160);
};

const clickCount = async (page) => page.evaluate(() => window.__synthClicks || 0);

console.log('== setup ==');
const host = await newHost();
// count quiet-touch's synthesized .click() dispatches
for (const p of [host]) {
  await p.evaluate(() => {
    window.__synthClicks = 0;
    const orig = HTMLElement.prototype.click;
    HTMLElement.prototype.click = function () { window.__synthClicks += 1; return orig.apply(this, arguments); };
  });
}
await startAudio(host);
const code = await host.evaluate(() => window.__jam.code);
console.log('  room', code);

/* ---------- A. Load file ---------- */
console.log('== A. Load file ==');
const markup = await host.evaluate(() => {
  const btn = document.getElementById('jam-load-file');
  const input = document.getElementById('jam-file-input');
  const cs = getComputedStyle(input);
  return {
    tag: btn.tagName, forAttr: btn.getAttribute('for'), role: btn.getAttribute('role'),
    hidden: input.hasAttribute('hidden'), display: cs.display, accept: input.getAttribute('accept'),
  };
});
ok(markup.tag === 'LABEL' && markup.forAttr === 'jam-file-input', 'load button is <label for>');
ok(markup.role === null, 'label has NO role=button');
ok(!markup.hidden && markup.display !== 'none', 'file input not hidden/display:none');
ok(markup.accept === null, 'no accept attr (picker accepts any file, validated on load)');

// real session file via the page's codec
const dir = mkdtempSync(join(tmpdir(), 'jam-'));
const fileText = await host.evaluate(async () => {
  const codec = await import('./src/state/session-codec.js');
  return JSON.stringify(codec.encodeSession(window.__jam.sessionSnapshot()));
});
const filePath = join(dir, 'verify.doggo.json');
writeFileSync(filePath, fileText);

await host.evaluate(() => document.getElementById('btn-export').click());
await sleep(250);

// touch tap on the label → chooser
let chooser;
try {
  const box = await host.evaluate(() => {
    const el = document.getElementById('jam-load-file');
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + 30, y: r.top + 12 };
  });
  await sleep(150);
  [chooser] = await Promise.all([host.waitForFileChooser({ timeout: 4000 }), host.touchscreen.tap(box.x, box.y)]);
  ok(true, 'touch tap on label opens file chooser');
} catch { ok(false, 'touch tap on label opens file chooser'); }
await chooser.accept([filePath]);
await sleep(700);
let t = await host.evaluate(() => ({ text: document.getElementById('host-toast').textContent, hidden: document.getElementById('host-toast').hidden }));
ok(!t.hidden && /loaded/i.test(t.text), `jam loaded → toast "${t.text}"`);

// pick the SAME file again (value reset)
try {
  const box = await host.evaluate(() => {
    const el = document.getElementById('jam-load-file');
    const r = el.getBoundingClientRect();
    return { x: r.left + 30, y: r.top + 12 };
  });
  [chooser] = await Promise.all([host.waitForFileChooser({ timeout: 4000 }), host.touchscreen.tap(box.x, box.y)]);
  ok(true, 'second tap re-opens chooser');
  await chooser.accept([filePath]);
  await sleep(700);
  t = await host.evaluate(() => ({ text: document.getElementById('host-toast').textContent, hidden: document.getElementById('host-toast').hidden }));
  ok(!t.hidden && /loaded/i.test(t.text), 'same file reloads');
} catch { ok(false, 'second tap re-opens chooser'); }

// drag-drop regression
const dropped = await host.evaluate(async (text) => {
  const dt = new DataTransfer();
  dt.items.add(new File([text], 'dropped.doggo.json', { type: 'application/json' }));
  const ev = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true });
  document.getElementById('host-screen').dispatchEvent(ev);
  await new Promise((r) => setTimeout(r, 600));
  return document.getElementById('host-toast').textContent;
}, fileText);
ok(/loaded/i.test(dropped), `drag-drop still loads → "${dropped}"`);
await host.evaluate(() => { document.getElementById('host-export-sheet').hidden = true; });

/* ---------- B. slop matrix + suppressClick ---------- */
console.log('== B. slop matrix on host #btn-loop ==');
const recOn = (p) => p.evaluate(() => document.getElementById('btn-loop').classList.contains('is-on'));
for (const d of [0, 8, 14, 18]) {
  const before = await recOn(host);
  await touchTap(host, '#btn-loop', { dy: d });
  const after = await recOn(host);
  ok(after !== before, `drift ${d}px toggles Rec first time (${before}→${after})`);
}
// fast retap with 15px drift — second tap must not be eaten
{
  const a0 = await recOn(host);
  await touchTap(host, '#btn-loop');           // A: on
  await sleep(300);
  const a1 = await recOn(host);
  await touchTap(host, '#btn-loop', { dy: 15 }); // B: 15px drift, <450ms later
  const a2 = await recOn(host);
  ok(a1 !== a0 && a2 !== a1, `quick retap (300ms, 15px drift) both fire: ${a0}→${a1}→${a2}`);
}
// stale-suppress: a >20px drift tap must not synthesize (browser scroll-claims it);
// stale suppressClick must not survive to eat the next clean tap either.
{
  const c0 = await clickCount(host);
  await touchTap(host, '#btn-loop');
  await sleep(280);
  const b0 = await recOn(host);
  await touchTap(host, '#btn-loop', { dy: 24 });
  const c1 = await clickCount(host);
  ok(c1 === c0 + 1, `over-slop tap skipped synth-click (synth ${c0}→${c1})`);
  await touchTap(host, '#btn-loop');
  const b2 = await recOn(host);
  ok(b2 !== b0, `clean retap after over-slop still toggles (${b0}→${b2})`);
}

// real scroll gesture in the guest's foot — armed touch must NOT synthesize a click
console.log('== B2. scroll-guard on guest ==');
const guest = await newGuest(code);
await guest.waitForFunction(() => !document.getElementById('pad')?.classList.contains('is-locked'), { timeout: 15000 });
await guest.evaluate(() => {
  window.__synthClicks = 0;
  const orig = HTMLElement.prototype.click;
  HTMLElement.prototype.click = function () { window.__synthClicks += 1; return orig.apply(this, arguments); };
  document.getElementById('sec-guest-instruments').classList.add('is-open');
});
await sleep(200);
{
  // long vertical drag on a pick chip — the foot scrolls, the gesture is a scroll
  const before = await guest.evaluate(() => document.querySelector('#controller-instruments [data-instrument="organ"]')?.classList.contains('is-on'));
  const c0 = await clickCount(guest);
  await touchTap(guest, '#controller-instruments [data-instrument="organ"]', { dy: 70, steps: 8 });
  const after = await guest.evaluate(() => document.querySelector('#controller-instruments [data-instrument="organ"]')?.classList.contains('is-on'));
  const c1 = await clickCount(guest);
  const scrolled = await guest.evaluate(() => document.querySelector('.controller-foot').scrollTop + window.scrollY > 4);
  ok(scrolled, 'vertical drag scrolled the foot');
  ok(c1 === c0 && after === before, `no click synthesized on scroll gesture (synth ${c0}→${c1})`);
}

/* ---------- C. chips & active card ---------- */
console.log('== C. chip strip + active card ==');
// guest: a tap on the kalimba chip picks it and swaps the visible card in
await touchTap(guest, '#controller-instruments [data-instrument="kalimba"]');
await sleep(250);
ok(await guest.evaluate(() => document.querySelector('#controller-instruments [data-instrument="kalimba"]')?.classList.contains('is-on')), 'chip tap picks Kalimba (guest)');
ok(await guest.evaluate(() => document.querySelector('#controller-cards .inst-card.is-on')?.dataset.card === 'kalimba'), 'kalimba card is the visible one (guest)');
// a bare point inside the active card is a dead zone — the strip owns picking
const cardPoint = await guest.evaluate(() => {
  const card = document.querySelector('#controller-cards .inst-card[data-card="kalimba"]');
  card.scrollIntoView({ block: 'center' });
  const r = card.getBoundingClientRect();
  for (let y = r.top + 4; y < r.bottom - 4; y += 8) {
    for (let x = r.left + 4; x < r.right - 4; x += 8) {
      if (document.elementFromPoint(x, y) === card) return { x, y };
    }
  }
  return null;
});
ok(!!cardPoint, 'found a bare-card point on kalimba card');
await guest.touchscreen.tap(cardPoint.x, cardPoint.y);
await sleep(250);
ok(await guest.evaluate(() => document.querySelector('#controller-cards .inst-card.is-on')?.dataset.card === 'kalimba'), 'bare card tap changes nothing (guest)');
// guest portrait: the card's inline inst-ctl replaces the More sheet
const gCtl = await guest.evaluate(() => ({
  sliders: document.querySelectorAll('#controller-cards .inst-card.is-on .inst-ctl input[type="range"]').length,
  sheetHidden: document.getElementById('controller-fx-sheet')?.hidden,
  moreHidden: getComputedStyle(document.querySelector('#controller-cards .inst-card.is-on [data-more]')).display === 'none',
}));
ok(gCtl.sliders >= 2 && gCtl.sheetHidden && gCtl.moreHidden, `guest inst-ctl inline (sliders=${gCtl.sliders}, sheet=${gCtl.sheetHidden})`);
// a tap on an inst-ctl slider is NOT a card-pick dead zone — it's a control
const ctlPoint = await guest.evaluate(() => {
  const input = document.querySelector('#controller-cards .inst-card.is-on .inst-ctl input[type="range"]');
  const r = input.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, card: document.querySelector('#controller-cards .inst-card.is-on')?.dataset.card };
});
await guest.touchscreen.tap(ctlPoint.x, ctlPoint.y);
await sleep(250);
ok(await guest.evaluate(() => document.querySelector('#controller-cards .inst-card.is-on')?.dataset.card === 'kalimba'), 'inst-ctl tap keeps the card (guest)');
// host: chip pick + S/M exclusivity on the visible card (host was occluded — refocus)
await host.bringToFront();
await touchTap(host, '#instrument-row [data-instrument="kalimba"]');
await sleep(250);
ok(await host.evaluate(() => document.querySelector('#instrument-cards .inst-card.is-on')?.dataset.card === 'kalimba'), 'kalimba card is the visible one (host)');
await touchTap(host, '#instrument-cards .inst-card[data-card="kalimba"] [data-mix="solo"]');
await sleep(120);
ok(await host.evaluate(() => document.querySelector('#host-screen [data-mix="solo"][data-voice="kalimba"]')?.getAttribute('aria-pressed') === 'true'), 'S flag still toggles solo');
// S and M are strict opposites — M on clears S; solo elsewhere dims the rest.
await touchTap(host, '#instrument-cards .inst-card[data-card="kalimba"] [data-mix="mute"]');
await sleep(120);
ok(await host.evaluate(() => ({
  solo: document.querySelector('#host-screen [data-mix="solo"][data-voice="kalimba"]')?.getAttribute('aria-pressed'),
  mute: document.querySelector('#host-screen [data-mix="mute"][data-voice="kalimba"]')?.getAttribute('aria-pressed'),
})).then((m) => m.solo === 'false' && m.mute === 'true'), 'M clears S (exclusive)');
await touchTap(host, '#instrument-cards .inst-card[data-card="kalimba"] [data-mix="solo"]');
await sleep(120);
ok(await host.evaluate(() => ({
  solo: document.querySelector('#host-screen [data-mix="solo"][data-voice="kalimba"]')?.getAttribute('aria-pressed'),
  mute: document.querySelector('#host-screen [data-mix="mute"][data-voice="kalimba"]')?.getAttribute('aria-pressed'),
  padDim: document.querySelector('#instrument-cards .inst-card[data-card="pad"]')?.classList.contains('is-silenced'),
})).then((m) => m.solo === 'true' && m.mute === 'false' && m.padDim), 'S clears M + unsoloed cards dim');
await touchTap(host, '#instrument-cards .inst-card[data-card="kalimba"] [data-mix="solo"]');
await sleep(120);
const hCtl = await host.evaluate(() => ({
  sliders: document.querySelectorAll('#instrument-cards .inst-card.is-on .inst-ctl input[type="range"]').length,
  sheetHidden: document.getElementById('host-fx-sheet')?.hidden,
  moreHidden: getComputedStyle(document.querySelector('#instrument-cards .inst-card.is-on [data-more]')).display === 'none',
}));
ok(hCtl.sliders >= 2 && hCtl.sheetHidden && hCtl.moreHidden, `host inst-ctl inline (sliders=${hCtl.sliders}, sheet=${hCtl.sheetHidden})`);

/* ---------- D. sheet regression ---------- */
console.log('== D. sheet Done regression ==');
await host.evaluate(() => document.getElementById('btn-master').click());
await sleep(200);
await touchTap(host, '#host-master-close');
await sleep(750); // past the 450ms window — would have re-opened if the trailing click hit #btn-master
ok(await host.evaluate(() => document.getElementById('host-master-sheet').hidden), 'Done closes master sheet, does not reopen');
await host.evaluate(() => document.getElementById('btn-export').click());
await sleep(200);
await touchTap(host, '#export-close');
await sleep(750);
ok(await host.evaluate(() => document.getElementById('host-export-sheet').hidden), 'Done closes export sheet, does not reopen');

/* ---------- E. Rec pre-ready hint ---------- */
console.log('== E. Rec hint before audio ==');
const host2 = await newHost(); // no audio start; newHost brings it to front
await host2.evaluate(() => document.getElementById('audio-splash').remove());
await sleep(150);
await touchTap(host2, '#btn-loop');
await sleep(300);
const hint = await host2.evaluate(() => ({ vis: !document.getElementById('host-toast').hidden, text: document.getElementById('host-toast').textContent }));
ok(hint.vis && hint.text.length > 3, `pre-audio Rec shows hint "${hint.text}"`);
// guest joined to an audio-less room → controller-loop tap → hint.
// NOTE: any pointerdown on hostScreen boots audio (host.js:3530) — host2's own
// tap already triggered its boot, so the guest needs a fresh untouched host.
const host3 = await newHost();
const code2 = await host3.evaluate(() => window.__jam.code);
const guest2 = await newGuest(code2);
await sleep(1200); // let any sync settle; audioReady stays false (host2 has no audio)
// The waiting-splash covers controls pre-unlock — lift it to reach the button.
const diag = await guest2.evaluate(() => {
  document.getElementById('controller-splash')?.remove();
  const el = document.getElementById('controller-loop');
  el.scrollIntoView({ block: 'center' });
  const r = el.getBoundingClientRect();
  const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return { rect: { x: r.left, y: r.top, w: r.width, h: r.height }, hit: at?.id || at?.className, dis: el.getAttribute('aria-disabled') };
});
console.log('  guest2 diag:', JSON.stringify(diag));
await sleep(200);
await touchTap(guest2, '#controller-loop');
await sleep(300);
const gHint = await guest2.evaluate(() => {
  const t = document.getElementById('controller-cue-toast');
  return { vis: t && !t.hidden, text: t?.textContent || '' };
});
ok(gHint.vis && gHint.text.length > 3, `guest pre-ready Rec shows hint "${gHint.text}"`);

console.log(`\n== RESULT: ${pass} pass, ${fail} fail ==`);
rmSync(dir, { recursive: true, force: true });
await browser.close();
process.exit(fail ? 1 : 0);
