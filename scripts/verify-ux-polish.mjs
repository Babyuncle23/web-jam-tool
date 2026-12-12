// Verify (Chat 5 / Phase 2): compact ctrl-bar [bars | BPM | key] on host AND
// guest, Key & Scale sheet, 5-chip + 1-active-card instrument picker on both
// roles, opaque full-area SMP grid, floppy Save & Load button + sheet title,
// xmark exit icons, strict .qr-card__tap target, and the ⌄ scroll cue.
// Covers 1366×800, 390×844, 320×568 and 844×390 (host + guest).
import puppeteer from 'puppeteer-core';

const BASE = 'http://127.0.0.1:43117';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';

const failures = [];
let checks = 0;
function check(name, cond, detail = '') {
  checks += 1;
  if (cond) {
    console.log(`  PASS ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  protocolTimeout: 60000,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
});

const pageErrors = [];
async function openPage({ width, height, mobile = true, url, code }) {
  const page = await browser.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  if (mobile) {
    await page.emulate({
      viewport: { width, height, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
      userAgent: MOBILE_UA,
    });
  } else {
    await page.setViewport({ width, height });
  }
  await page.goto(`${BASE}/?role=${url}${code ? `&code=${code}` : ''}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    `document.body.dataset.view === '${url === 'host' ? 'host' : 'controller'}' && Boolean(globalThis.__jam)`,
    { timeout: 15000, polling: 100 },
  );
  // Sound stays off in tests — hide the overlay so taps reach the UI.
  await page.evaluate(() => {
    const splash = document.getElementById('audio-splash') || document.getElementById('controller-splash');
    if (splash) splash.hidden = true;
  });
  return page;
}

async function measure(page, fn) {
  return page.evaluate(fn);
}

/* ---------------------------------------------------------------- ctrl-bar */
async function checkCtrlBarHost(page, label, stacked = false) {
  const m = await measure(page, () => {
    const bar = document.querySelector('#host-screen .ctrl-bar');
    if (!bar) return null;
    const segs = [...bar.querySelectorAll('.ctrl-bar__seg')].map((s) => s.getBoundingClientRect());
    return { h: bar.getBoundingClientRect().height, segs: segs.map((r) => Math.round(r.height)), w: bar.getBoundingClientRect().width, text: bar.textContent.trim() };
  });
  check(`${label}: host ctrl-bar exists`, Boolean(m));
  if (!m) return;
  if (!stacked) check(`${label}: host ctrl-bar ≤44px`, m.h <= 44.5, `h=${m.h}`);
  check(`${label}: host ctrl-bar 3 segments ≥44px tall`, m.segs.length === 3 && m.segs.every((h) => h >= 44), JSON.stringify(m.segs));
  check(`${label}: host ctrl-bar reads bars|BPM|key`, /bars/i.test(m.text) && /BPM/.test(m.text) && /·/.test(m.text), m.text);
}

async function checkCtrlBarGuest(page, label) {
  const m = await measure(page, () => {
    const bar = document.getElementById('controller-ctrl-bar');
    if (!bar) return null;
    const segs = [...bar.querySelectorAll('.ctrl-bar__seg')].map((s) => s.getBoundingClientRect());
    const key = document.getElementById('controller-key');
    const keyVisible = key && key.getBoundingClientRect().height > 0;
    return { segs: segs.map((r) => Math.round(r.height)), keyVisible, inFoot: Boolean(key?.closest('.controller-foot')), text: bar.textContent.trim() };
  });
  check(`${label}: guest ctrl-bar exists`, Boolean(m));
  if (!m) return;
  check(`${label}: guest ctrl-bar 3 segments ≥44px`, m.segs.length === 3 && m.segs.every((h) => h >= 44), JSON.stringify(m.segs));
  check(`${label}: guest bars|BPM|key all readable`, /bars/i.test(m.text) && /BPM/.test(m.text) && m.keyVisible, m.text);
  return m;
}

/* ------------------------------------------------------------- instruments */
async function checkInstruments(page, scope, label, gridRows = 1) {
  const row = scope === 'host' ? '#instrument-row' : '#controller-instruments';
  const cards = scope === 'host' ? '#instrument-cards' : '#controller-cards';
  const m = await measure(page, `(() => {
    const row = document.querySelector('${row}');
    const box = document.querySelector('${cards}');
    if (!row || !box) return null;
    const chips = [...row.querySelectorAll('[data-instrument]')];
    const tops = new Set(chips.map((c) => Math.round(c.getBoundingClientRect().top)));
    const visibleCards = [...box.querySelectorAll('.inst-card')].filter((c) => c.getBoundingClientRect().height > 0);
    return {
      chips: chips.length,
      rowCount: tops.size,
      noOverflow: row.scrollWidth <= row.clientWidth + 1,
      chipH: chips[0]?.getBoundingClientRect().height ?? 0,
      visibleCards: visibleCards.length,
      visibleCardId: visibleCards[0]?.dataset.card ?? null,
    };
  })()`);
  check(`${label}: ${scope} has 6 chips`, m?.chips === 6, JSON.stringify(m));
  if (!m) return;
  // Coarse-landscape rail wraps to a 3×2 grid — 2 rows is the design there.
  check(`${label}: ${scope} chips rows=${gridRows}, no overflow`, m.rowCount === gridRows && m.noOverflow, JSON.stringify(m));
  check(`${label}: ${scope} chips ≥44px`, m.chipH >= 44, `h=${m.chipH}`);
  check(`${label}: ${scope} exactly 1 card visible`, m.visibleCards === 1, `id=${m.visibleCardId}`);
  return m;
}

async function tapInstrument(page, scope, id) {
  const row = scope === 'host' ? '#instrument-row' : '#controller-instruments';
  await page.evaluate(`document.querySelector('${row} [data-instrument="${id}"]').click()`);
  await page.waitForFunction(
    `document.querySelector('${scope === 'host' ? '#instrument-cards' : '#controller-cards'} .inst-card.is-on')?.dataset.card === '${id}'`,
    { timeout: 4000, polling: 60 },
  );
}

/* ------------------------------------------------------------------- suite */
const VIEWPORTS = [
  { label: '390×844', width: 390, height: 844 },
  { label: '320×568', width: 320, height: 568 },
];

// --- Host portrait viewports ------------------------------------------------
for (const v of VIEWPORTS) {
  console.log(`\n== HOST ${v.label} ==`);
  const page = await openPage({ ...v, url: 'host' });
  await checkCtrlBarHost(page, v.label);
  await checkInstruments(page, 'host', v.label);

  // Key sheet opens from [ C Maj ], root + scale mutate the bar readout.
  await page.evaluate(`document.getElementById('btn-key').click()`);
  await page.waitForFunction(`!document.getElementById('host-key-sheet').hidden`, { timeout: 4000 });
  check(`${v.label}: btn-key opens key sheet`, true);
  await page.evaluate(`document.querySelector('#root-chips [data-root="G"]')?.click()`);
  await page.evaluate(`document.querySelector('#harmony-row [data-scale="minor"]')?.click()`);
  const keyText = await measure(page, `document.getElementById('sec-harmony-value').textContent`);
  check(`${v.label}: key sheet mutates readout`, /G · Minor/.test(keyText), keyText);
  await page.evaluate(`document.getElementById('host-key-close').click()`);
  await page.waitForFunction(`document.getElementById('host-key-sheet').hidden`, { timeout: 4000 });
  check(`${v.label}: key sheet Done closes`, true);

  // Tempo sheet keeps ±1 steppers.
  await page.evaluate(`document.querySelector('#host-screen .ctrl-bar [data-tempo-open]').click()`);
  await page.waitForFunction(`!document.getElementById('host-tempo-sheet').hidden`, { timeout: 4000 });
  const bpm0 = await measure(page, `document.getElementById('host-tempo-value').textContent`);
  await page.evaluate(`document.querySelector('#host-tempo-sheet [data-bpm-step="1"]').click()`);
  const bpm1 = await measure(page, `document.getElementById('host-tempo-value').textContent`);
  check(`${v.label}: tempo sheet +1 works`, parseInt(bpm1) === parseInt(bpm0) + 1, `${bpm0}→${bpm1}`);
  await page.evaluate(`document.getElementById('host-tempo-close').click()`);

  // Chip first-tap switch + active card swap.
  await tapInstrument(page, 'host', 'organ');
  check(`${v.label}: host organ tap → organ card`, true);
  await tapInstrument(page, 'host', 'bass');
  const autoBass = await measure(page, `document.querySelector('#instrument-cards .inst-card.is-on #btn-auto-bass') !== null`);
  check(`${v.label}: host bass card shows Auto`, autoBass);
  await tapInstrument(page, 'host', '808');
  const auto808 = await measure(page, `document.querySelector('#instrument-cards .inst-card.is-on #btn-auto-808') !== null`);
  check(`${v.label}: host 808 card shows Auto`, auto808);

  // S/M badge appears on the bass chip after soloing bass.
  await page.evaluate(`document.querySelector('#instrument-cards [data-mix="solo"][data-voice="bass"]').click()`);
  const badge = await measure(page, `document.querySelector('#instrument-row [data-instrument="bass"] .inst-flag--s')?.classList.contains('is-on')`);
  check(`${v.label}: host S badge on soloed chip`, Boolean(badge));
  await page.evaluate(`document.querySelector('#instrument-cards [data-mix="solo"][data-voice="bass"]').click()`);

  // SMP grid: opaque bg, hidden canvas, ≤14px top dead space, no note overlap.
  await page.evaluate(`document.querySelector('#host-screen [data-padmode="sampler"]').click()`);
  await page.waitForFunction(`!document.getElementById('host-sampler').hidden`, { timeout: 4000 });
  const smp = await measure(page, `(() => {
    const pad = document.getElementById('host-pad');
    const wrap = document.getElementById('host-sampler');
    const grid = wrap?.querySelector('.sampler-grid');
    const pads = [...(grid?.querySelectorAll('.sampler-pad') ?? [])];
    const note = wrap?.querySelector('.sampler-note');
    const canvas = pad?.querySelector('.pad__canvas');
    const bg = wrap ? getComputedStyle(wrap).backgroundColor : '';
    const a = bg.match(/rgba?\\(([^)]+)\\)/)?.[1]?.split(',')[3]?.trim();
    const padTop = pads.length ? pads[0].getBoundingClientRect().top - wrap.getBoundingClientRect().top : 99;
    const lastBot = pads.length ? pads.at(-1).getBoundingClientRect().bottom : 0;
    const noteTop = note ? note.getBoundingClientRect().top : 1e9;
    return {
      opaque: a === undefined || Number(a) >= 1,
      canvasHidden: canvas ? getComputedStyle(canvas).visibility === 'hidden' : false,
      padCount: pads.length,
      deadTop: Math.round(padTop),
      noOverlap: lastBot <= noteTop + 1,
      isSampler: pad.classList.contains('is-sampler'),
    };
  })()`);
  check(`${v.label}: host SMP opaque`, smp.opaque, JSON.stringify(smp));
  check(`${v.label}: host SMP canvas hidden`, smp.canvasHidden);
  check(`${v.label}: host SMP 12 pads`, smp.padCount === 12, `n=${smp.padCount}`);
  check(`${v.label}: host SMP dead-top ≤14px`, smp.deadTop <= 14, `top=${smp.deadTop}`);
  check(`${v.label}: host SMP pads clear of note`, smp.noOverlap);
  await page.evaluate(`document.querySelector('#host-screen [data-padmode="notes"]').click()`);

  // Export button: floppy icon only on mobile.
  const exp = await measure(page, `(() => {
    const b = document.getElementById('btn-export');
    const r = b.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), labelHidden: getComputedStyle(b.querySelector('.chip-label')).display === 'none', svg: !!b.querySelector('svg') };
  })()`);
  check(`${v.label}: host export floppy-only ≥44px`, exp.w >= 44 && exp.h >= 44 && exp.labelHidden && exp.svg, JSON.stringify(exp));

  // Back button is the xmark icon.
  const back = await measure(page, `(() => {
    const b = document.querySelector('#host-screen [data-action="back"]');
    return { svg: !!b.querySelector('svg'), text: b.textContent.trim() };
  })()`);
  check(`${v.label}: host back is xmark svg`, back.svg && !back.text.includes('←'), JSON.stringify(back));

  // Export sheet title.
  await page.evaluate(`document.getElementById('btn-export').click()`);
  const h2 = await measure(page, `document.querySelector('#host-export-sheet h2')?.textContent`);
  check(`${v.label}: export sheet reads Save & Load`, /Save & Load/.test(h2), h2);
  await page.evaluate(`document.getElementById('export-close').click()`);

  // Scroll cue: page-edge-bottom while scrollable, clears at bottom, no-eat.
  const cue = await measure(page, `(() => {
    const root = document.scrollingElement;
    const active = document.body.classList.contains('page-edge-bottom');
    const scrollable = root.scrollHeight > innerHeight + 8;
    const pe = getComputedStyle(document.querySelector('.scroll-cue')).pointerEvents;
    return { active, scrollable, pe };
  })()`);
  check(`${v.label}: host scroll cue state`, cue.pe === 'none' && cue.active === cue.scrollable, JSON.stringify(cue));
  await page.evaluate(`window.scrollTo(0, document.scrollingElement.scrollHeight)`);
  await page.waitForFunction(`!document.body.classList.contains('page-edge-bottom')`, { timeout: 4000 });
  check(`${v.label}: host cue clears at bottom`, true);
  await page.evaluate(`window.scrollTo(0, 0)`);

  await page.close();
}

// --- Guest checks need a live room — one host stays open for all of them ---
let pairCode = null;
console.log('\n== pair host (for guest checks) ==');
const pairHost = await openPage({ width: 390, height: 844, url: 'host' });
await pairHost.evaluate(`document.getElementById('splash-start')?.click()`);
try {
  await pairHost.waitForFunction(`document.getElementById('host-code').textContent.replace(/[^A-Z0-9]/gi, '').length === 4`, { timeout: 30000 });
  pairCode = await measure(pairHost, `document.getElementById('host-code').textContent`);
  console.log('  room', pairCode);
} catch {
  console.log('  (socket offline — guest checks will be skipped)');
}

async function checkGuestViewport(v, landscape = false) {
  const page = await browser.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.emulate({
    viewport: { width: v.width, height: v.height, isMobile: true, hasTouch: true, deviceScaleFactor: 2, isLandscape: landscape },
    userAgent: MOBILE_UA,
  });
  await page.goto(`${BASE}/?role=controller&code=${pairCode}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    `document.body.dataset.view === 'controller' && Boolean(globalThis.__jam)`,
    { timeout: 20000, polling: 100 },
  );
  await page.evaluate(`document.getElementById('controller-splash').hidden = true`);
  const m = await checkCtrlBarGuest(page, v.label);
  if (landscape) check(`${v.label}: guest key/bpm live in the rail`, m?.inFoot === true, JSON.stringify(m));
  await checkInstruments(page, 'guest', v.label, landscape ? 2 : 1);
  if (!landscape) {
    await tapInstrument(page, 'guest', 'kalimba');
    const card = await measure(page, `document.querySelector('#controller-cards .inst-card.is-on')?.dataset.card`);
    check(`${v.label}: guest kalimba tap → kalimba card`, card === 'kalimba', card);
    const back = await measure(page, `(() => {
      const b = document.querySelector('#controller-screen [data-action="back"]');
      return { svg: !!b.querySelector('svg'), text: b.textContent.trim() };
    })()`);
    check(`${v.label}: guest back is xmark svg`, back.svg && !back.text.includes('←'), JSON.stringify(back));
  }
  const smp = await measure(page, `(() => {
    document.querySelector('#controller-screen [data-padmode="sampler"]').click();
    const wrap = document.getElementById('controller-sampler');
    const bg = getComputedStyle(wrap).backgroundColor;
    const a = bg.match(/rgba?\\(([^)]+)\\)/)?.[1]?.split(',')[3]?.trim();
    const canvas = document.getElementById('pad')?.querySelector('.pad__canvas');
    const grid = wrap.querySelector('.sampler-grid');
    const pad0 = grid?.querySelector('.sampler-pad');
    return {
      opaque: a === undefined || Number(a) >= 1,
      canvasHidden: canvas ? getComputedStyle(canvas).visibility === 'hidden' : false,
      deadTop: pad0 ? Math.round(pad0.getBoundingClientRect().top - wrap.getBoundingClientRect().top) : 99,
    };
  })()`);
  check(`${v.label}: guest SMP opaque + canvas hidden + ≤14px`, smp.opaque && smp.canvasHidden && smp.deadTop <= 14, JSON.stringify(smp));
  await page.close();
}

if (pairCode) {
  for (const v of VIEWPORTS) {
    console.log(`\n== GUEST ${v.label} ==`);
    await checkGuestViewport(v);
  }
}

// --- Host 844×390 landscape (coarse) ----------------------------------------
console.log('\n== HOST 844×390 landscape ==');
{
  const page = await browser.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.emulate({
    viewport: { width: 844, height: 390, isMobile: true, hasTouch: true, deviceScaleFactor: 2, isLandscape: true },
    userAgent: MOBILE_UA,
  });
  await page.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(`document.body.dataset.view === 'host' && Boolean(globalThis.__jam)`, { timeout: 15000 });
  await page.evaluate(`document.getElementById('audio-splash').hidden = true`);
  await checkCtrlBarHost(page, '844×390', true);
  await checkInstruments(page, 'host', '844×390', 2);
  const save = await measure(page, `(() => {
    const b = document.getElementById('btn-save');
    const r = b.getBoundingClientRect();
    const label = b.querySelector('.chip-label');
    return { visible: r.height > 0, h: Math.round(r.height), labelHidden: label ? getComputedStyle(label).display === 'none' : true, svg: !!b.querySelector('svg'), inRail: b.closest('.host-tools') !== null };
  })()`);
  check('844×390: host save floppy-only ≥44px in rail', save.visible && save.h >= 44 && save.labelHidden && save.svg && save.inRail, JSON.stringify(save));
  const smp = await measure(page, `(() => {
    document.querySelector('#host-screen [data-padmode="sampler"]').click();
    const wrap = document.getElementById('host-sampler');
    const bg = getComputedStyle(wrap).backgroundColor;
    const a = bg.match(/rgba?\\(([^)]+)\\)/)?.[1]?.split(',')[3]?.trim();
    const grid = wrap.querySelector('.sampler-grid');
    const pad0 = grid?.querySelector('.sampler-pad');
    return { opaque: a === undefined || Number(a) >= 1, deadTop: pad0 ? Math.round(pad0.getBoundingClientRect().top - wrap.getBoundingClientRect().top) : 99 };
  })()`);
  check('844×390: host SMP opaque + ≤14px', smp.opaque && smp.deadTop <= 14, JSON.stringify(smp));
  await page.close();
}

// --- Guest 844×390 landscape: ctrl-bar relocated into the rail --------------
if (pairCode) {
  console.log('\n== GUEST 844×390 landscape ==');
  await checkGuestViewport({ label: '844×390', width: 844, height: 390 }, true);
}

// --- Host 1366×800 desktop ---------------------------------------------------
console.log('\n== HOST 1366×800 ==');
{
  const page = await openPage({ width: 1366, height: 800, mobile: false, url: 'host' });
  await checkCtrlBarHost(page, '1366×800');
  await checkInstruments(page, 'host', '1366×800');

  // Desktop: export button shows floppy + text.
  const exp = await measure(page, `(() => {
    const b = document.getElementById('btn-export');
    const label = b.querySelector('.chip-label');
    return { text: label?.textContent ?? '', labelShown: label ? getComputedStyle(label).display !== 'none' : false, svg: !!b.querySelector('svg') };
  })()`);
  check('1366×800: export shows floppy + Save & Load', exp.svg && exp.labelShown && /Save & Load/.test(exp.text), JSON.stringify(exp));

  // Strict QR target: pills never open the share sheet, .qr-card__tap does.
  for (const id of ['host-peers', 'host-socket-status', 'host-audio-status', 'drum-source']) {
    await page.evaluate(`document.getElementById('${id}').click()`);
    const open = await measure(page, `!document.getElementById('host-share-sheet').hidden`);
    check(`1366×800: #${id} does not open share sheet`, !open);
  }
  await page.evaluate(`document.querySelector('.qr-card__tap').click()`);
  const open = await measure(page, `!document.getElementById('host-share-sheet').hidden`);
  check('1366×800: .qr-card__tap opens share sheet', open);
  await page.evaluate(`document.getElementById('host-share-close').click()`);
  await page.close();
}

// --- Host+Guest pair: key/scale syncs to the guest bar -----------------------
console.log('\n== HOST+GUEST pair (key sync) ==');
if (pairCode) {
  const guest = await browser.newPage();
  guest.on('pageerror', (e) => pageErrors.push(e.message));
  await guest.emulate({
    viewport: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
    userAgent: MOBILE_UA,
  });
  await guest.goto(`${BASE}/?role=controller&code=${pairCode}`, { waitUntil: 'domcontentloaded' });
  await guest.waitForFunction(
    `document.body.dataset.view === 'controller' && Boolean(globalThis.__jam)`,
    { timeout: 20000, polling: 100 },
  );
  await guest.evaluate(`document.getElementById('controller-splash').hidden = true`);
  await pairHost.bringToFront();
  try {
    await guest.waitForFunction(`document.getElementById('controller-key')?.textContent.includes('·')`, { timeout: 15000 });
    await pairHost.evaluate(`document.getElementById('btn-key').click()`);
    await pairHost.evaluate(`document.querySelector('#root-chips [data-root="F#"]')?.click()`);
    await pairHost.evaluate(`document.querySelector('#harmony-row [data-scale="pentatonic"]')?.click()`);
    await guest.waitForFunction(
      `document.getElementById('controller-key').textContent.includes('F#')`,
      { timeout: 15000, polling: 200 },
    );
    check('pair: host key edit echoes to guest ctrl-bar', true);
    const bars = await measure(guest, `document.getElementById('controller-bars').textContent`);
    check('pair: guest bars segment reads loop length', /bars?/i.test(bars), bars);
  } catch (e) {
    check('pair: host key edit echoes to guest ctrl-bar', false, e.message);
  }
  await guest.close();
}
await pairHost.close();

await browser.close();
console.log(`\n${checks - failures.length}/${checks} checks passed`);
if (pageErrors.length) console.log('page errors:', pageErrors.join(' | '));
if (failures.length) {
  console.log('FAILURES:', failures.join(' | '));
  process.exit(1);
}
console.log('ALL PASS');
