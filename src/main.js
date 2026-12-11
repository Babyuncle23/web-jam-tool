/**
 * Entry point: role picker → HOST view or CONTROLLER view.
 * The heavy modules are imported lazily so a guest phone never downloads the
 * host-only audio code.
 */

import { markPageEdges } from './ui/scroll-edges.js';
import { installQuietTouch } from './ui/quiet-touch.js';
import { initRoleExtras } from './ui/install-share.js';
import { renderHelp } from './ui/help.js';
import { loadScript } from './network/load-script.js';
import { socketServerUrl } from './network/socket.js';
import { LITE } from './audio/effects.js';
import { decodeJamUrl, decodeSession, jamTitle } from './state/session-codec.js';
import { readAutosave, listJams, readJam, deleteJam, persistStorage } from './state/jam-storage.js';

/** Tone.js is ~1.5 MB of UMD and only the host evaluates it — fetch on demand, not for guest phones. */
const TONE_SRC = 'https://cdn.jsdelivr.net/npm/tone@15.0.4/build/Tone.js';

/**
 * index.html loads the Socket.io client in <head>, but on the public page
 * that tag can 404 before the view code ever runs — the hosted backend
 * serves the same bundle, so fetch it from there as a fallback.
 */
function ensureSocketIo() {
  if (globalThis.io) return Promise.resolve();
  return loadScript(new URL('/socket.io/socket.io.js', socketServerUrl()).href, 30000);
}

installQuietTouch(document.getElementById('host-screen'), document.getElementById('controller-screen'));
initRoleExtras();

const aiSheet = document.getElementById('ai-disclosure');
document.getElementById('btn-ai-disclosure')?.addEventListener('click', () => {
  aiSheet.hidden = false;
});
document.getElementById('ai-disclosure-close')?.addEventListener('click', () => {
  aiSheet.hidden = true;
});

/* The '?' buttons live inside the cloned screens, so the open is delegated
   like the back button; the sheet itself sits outside them and stays put. */
const helpSheet = document.getElementById('help-sheet');
document.addEventListener('click', (event) => {
  if (event.target.closest('[data-action="help"]')) {
    // First open builds the DOM — the sheet's content never changes after.
    renderHelp(document.getElementById('help-body'));
    helpSheet.hidden = false;
  }
});
document.getElementById('help-close')?.addEventListener('click', () => {
  helpSheet.hidden = true;
});
helpSheet?.addEventListener('click', (event) => {
  if (event.target === helpSheet) helpSheet.hidden = true;
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !helpSheet?.hidden) helpSheet.hidden = true;
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

const screens = {
  role: document.getElementById('role-screen'),
  host: document.getElementById('host-screen'),
  controller: document.getElementById('controller-screen'),
};

/**
 * Pristine copies of the two app screens, taken before any view attaches
 * listeners or fills them in. Re-entering a role starts from this DOM — the
 * same state a fresh page load would have — so leftover listeners from a
 * destroyed view cannot fire twice (or fight the new view's state).
 */
const pristineScreens = {
  host: screens.host.cloneNode(true),
  controller: screens.controller.cloneNode(true),
};

function resetScreen(name) {
  const fresh = pristineScreens[name].cloneNode(true);
  screens[name].replaceWith(fresh);
  screens[name] = fresh;
}

let activeView = null;
/** Bumped by every entry attempt — a stale async result may not touch the screen. */
let entryToken = 0;

function showScreen(name) {
  for (const [key, element] of Object.entries(screens)) element.hidden = key !== name;
  document.body.dataset.view = name;
  markPageEdges();
}

const hostButton = document.getElementById('btn-role-host');
const liteCheck = document.getElementById('role-lite');

function hostButtonLabel() {
  return liteCheck?.checked ? 'Open host — Lite' : 'Open host';
}

function setHostLoading(loading) {
  hostButton.disabled = loading;
  hostButton.classList.toggle('is-loading', loading);
  hostButton.textContent = loading ? 'Loading sound…' : hostButtonLabel();
}

async function enterHost(lite = false, { hydrate = null, autoStart = false, soft = false } = {}) {
  // Tone installs itself as a global, so it must finish before host.js runs.
  // Warming it at role entry hides the CDN delay behind the "Start sound" tap.
  const token = ++entryToken;
  setHostLoading(true);
  try {
    await Promise.all([loadScript(TONE_SRC, 30000), ensureSocketIo()]);
    const { createHostView } = await import('./views/host.js');
    activeView?.destroy?.();
    resetScreen('host');
    showScreen('host');
    const view = await createHostView({ lite: lite ? LITE : null, hydrate, autoStart, soft: soft && !lite });
    // While the session was opening the user may have backed out or a newer
    // attempt may have started — a late result must not adopt a screen it no
    // longer owns, or it would leave a live room behind a hidden screen.
    if (token !== entryToken || document.body.dataset.view !== 'host') {
      view.destroy?.();
      return false;
    }
    activeView = view;
    return true;
  } catch (error) {
    // A stale failure must not reset a screen owned by a newer attempt —
    // otherwise one slow host open can kick the user back after a retry won.
    if (token !== entryToken) return false;
    hostOpenFailed(error);
    return false;
  } finally {
    if (token === entryToken) setHostLoading(false);
  }
}

async function enterController(code) {
  const token = ++entryToken;
  try {
    await ensureSocketIo();
    const { createControllerView } = await import('./views/controller.js');
    activeView?.destroy?.();
    resetScreen('controller');
    showScreen('controller');
    const view = await createControllerView({ code });
    if (token !== entryToken || document.body.dataset.view !== 'controller') {
      view.destroy?.();
      return;
    }
    activeView = view;
  } catch (error) {
    if (token === entryToken) throw error;
  }
}

function backToRolePicker() {
  activeView?.destroy?.();
  activeView = null;
  showScreen('role');
  // Keep ?lite=/?role=/?code= — a bare pathname reset silently drops them.
  history.replaceState(null, '', location.pathname + location.search);
  renderRoleCards();
}

/* ---------- Role-screen persistence cards ----------
   #role-screen is never cloned by resetScreen, so these nodes persist —
   renderRoleCards() just repaints them whenever the picker shows. */

const roleShared = document.getElementById('role-shared');
const roleResume = document.getElementById('role-resume');
const roleJams = document.getElementById('role-jams');

/** Snapshot decoded from a `#jam=v1.` hash, waiting for the user to accept. */
let sharedSnapshot = null;

function shortDate(ts) {
  return new Date(Number(ts)).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function openHydrated(snapshot, { shared = false } = {}) {
  persistStorage();
  const ok = await enterHostTiered({ hydrate: snapshot, autoStart: true });
  // A failed entry must not strand a shared jam — put the card back so the
  // user can retry when the server is awake.
  if (!ok && shared) {
    sharedSnapshot = snapshot;
    paintSharedCard();
  }
}

function clearJamHash() {
  if (/^#?jam=/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search);
}

/** Broken/truncated #jam= link on the picker — visible, never silent. */
function showBrokenLink() {
  joinError.textContent = 'That jam link is broken or truncated.';
  joinError.hidden = false;
}

function roleCardButton(className, label, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = label;
  button.addEventListener('click', onClick);
  return button;
}

function paintSharedCard() {
  if (!roleShared) return;
  roleShared.replaceChildren();
  if (!sharedSnapshot) {
    roleShared.hidden = true;
    return;
  }
  const title = document.createElement('h2');
  title.textContent = 'Open shared jam?';
  const name = document.createElement('p');
  name.className = 'role-jam__title';
  name.textContent = jamTitle(sharedSnapshot);
  const row = document.createElement('div');
  row.className = 'role-jam__row';
  row.append(
    roleCardButton('btn btn--primary', 'Open', () => {
      const snapshot = sharedSnapshot;
      clearJamHash();
      sharedSnapshot = null;
      paintSharedCard();
      openHydrated(snapshot, { shared: true });
    }),
    roleCardButton('btn btn--ghost', 'Dismiss', () => {
      clearJamHash();
      sharedSnapshot = null;
      paintSharedCard();
    }),
  );
  roleShared.append(title, name, row);
  roleShared.hidden = false;
}

async function paintResumeCard() {
  if (!roleResume) return;
  roleResume.replaceChildren();
  roleResume.hidden = true;
  const saved = await readAutosave().catch(() => null);
  if (!saved) return;
  let snapshot;
  try {
    snapshot = decodeSession(saved.json);
  } catch {
    return;
  }
  const title = document.createElement('h2');
  title.textContent = 'Continue last jam';
  const name = document.createElement('p');
  name.className = 'role-jam__title';
  name.textContent = jamTitle(snapshot);
  const note = document.createElement('p');
  note.className = 'role-jam__note';
  note.textContent = `Autosaved ${shortDate(saved.savedAt)} — stored in this browser.`;
  const row = document.createElement('div');
  row.className = 'role-jam__row';
  row.append(
    roleCardButton('btn btn--primary', 'Continue', () => openHydrated(snapshot)),
  );
  roleResume.append(title, name, note, row);
  roleResume.hidden = false;
}

async function paintJamsCard() {
  if (!roleJams) return;
  roleJams.replaceChildren();
  roleJams.hidden = true;
  const jams = await listJams().catch(() => []);
  if (!jams.length) return;
  const title = document.createElement('h2');
  title.textContent = 'My Jams';
  const list = document.createElement('div');
  list.className = 'role-jam__list';
  for (const jam of [...jams].reverse()) {
    // A holder wraps each entry so a corrupt slot can swap itself for an
    // error row with a working Delete — a silent dead end is a jam the
    // user can never remove.
    const holder = document.createElement('div');
    holder.className = 'role-jam__item';
    holder.append(
      roleCardButton('btn btn--ghost', `${jam.name} — ${shortDate(jam.savedAt)}`, async () => {
        const record = await readJam(jam.id).catch(() => null);
        try {
          if (!record) throw new Error('jam missing');
          openHydrated(decodeSession(record.json));
        } catch {
          const note = document.createElement('p');
          note.className = 'role-jam__note';
          note.textContent = `“${jam.name}” is corrupt — it cannot be loaded.`;
          holder.classList.add('is-corrupt');
          holder.replaceChildren(
            note,
            roleCardButton('btn btn--ghost', 'Delete', async () => {
              await deleteJam(jam.id).catch(() => {});
              paintJamsCard();
            }),
          );
        }
      }),
    );
    list.append(holder);
  }
  roleJams.append(title, list);
  roleJams.hidden = false;
}

function renderRoleCards() {
  paintSharedCard();
  paintResumeCard();
  paintJamsCard();
}

const joinForm = document.getElementById('join-form');
const joinError = document.getElementById('join-error');

function hostOpenFailed(error) {
  console.error('[host]', error);
  activeView?.destroy?.();
  activeView = null;
  showScreen('role');
  joinError.textContent = `Could not open the host: ${error.message}`;
  joinError.hidden = false;
}

document.getElementById('btn-role-host').addEventListener('click', () => {
  enterHostTiered();
});

joinForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const code = String(new FormData(joinForm).get('code') || '').trim().toUpperCase();
  joinError.hidden = true;
  if (code.length !== 4) {
    joinError.textContent = 'The session code is 4 characters. Read it on the host screen.';
    joinError.hidden = false;
    return;
  }
  try {
    await enterController(code);
  } catch (error) {
    showScreen('role');
    joinError.textContent =
      error?.message === 'SESSION_NOT_FOUND'
        ? 'No session with that code. Check the host screen.'
        : `Could not connect: ${error.message}`;
    joinError.hidden = false;
  }
});

// Delegated: the back buttons live inside screens that resetScreen replaces.
// Leaving kills the host's room (or drops the guest), so a bare tap can't do
// it — hold the button (same 'is-arming' fill as clear-all) or tap it twice.
let backHold = null;
let backTarget = null;
let backArmTimer = 0;
let backArmedButton = null;

function disarmBackHold() {
  if (backHold) {
    clearTimeout(backHold);
    backHold = null;
  }
  // The click-armed highlight is a separate state — only the hold's own
  // target gets cleared here.
  if (backTarget && backTarget !== backArmedButton) backTarget.classList.remove('is-arming');
  backTarget = null;
}

document.addEventListener('pointerdown', (event) => {
  const button = event.target.closest('[data-action="back"]');
  if (!button || backHold) return;
  backTarget = button;
  button.classList.add('is-arming');
  backHold = setTimeout(() => {
    backHold = null;
    disarmBackHold();
    backToRolePicker();
  }, 700);
});
for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, disarmBackHold);
// Sliding the finger off the button aborts the hold, like the clear button.
document.addEventListener('pointerout', (event) => {
  if (backTarget && event.target === backTarget) disarmBackHold();
});
document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-action="back"]');
  if (!button) return;
  // A tap while the button is still lit confirms the leave — covers taps,
  // quiet-touch synthesized clicks and keyboard presses alike.
  if (backArmedButton === button) {
    clearTimeout(backArmTimer);
    backArmedButton = null;
    button.classList.remove('is-arming');
    backToRolePicker();
    return;
  }
  backArmedButton?.classList.remove('is-arming');
  backArmedButton = button;
  button.classList.add('is-arming');
  clearTimeout(backArmTimer);
  backArmTimer = setTimeout(() => {
    if (backArmedButton === button) backArmedButton = null;
    button.classList.remove('is-arming');
  }, 1800);
});

document.addEventListener('gesturestart', (event) => event.preventDefault());
document.addEventListener(
  'touchmove',
  (event) => {
    if (document.body.dataset.view === 'role') return;
    if (event.touches.length > 1) event.preventDefault();
  },
  { passive: false },
);

const params = new URLSearchParams(location.search);

/** Weak-device heuristic for the lite tier; ?lite=0|soft|1|hard overrides it.
 *  'hard' = lean rig on its own context (weak hardware). 'soft' = full rig
 *  with FX parked + trimmed voices (mid-range Android — deviceMemory exists
 *  only on Chrome/Android, so iOS and desktops never false-positive).
 *  'full' = everything else. */
function detectLiteTier() {
  const cores = Number(navigator.hardwareConcurrency) || 8;
  const memory = Number(navigator.deviceMemory) || 8;
  if (cores <= 4 || memory <= 4) return 'hard';
  const coarse = globalThis.matchMedia?.('(pointer: coarse)')?.matches;
  const android = /Android/i.test(navigator.userAgent || '');
  const hasMemory = 'deviceMemory' in navigator;
  if (coarse && android && hasMemory && (memory <= 6 || cores <= 8)) return 'soft';
  return 'full';
}

const liteParam = params.get('lite');
/** A manual checkbox flip wins over everything else — an unchecked box
 *  after a touch means Full, not "re-detect". */
let liteTouched = false;
let liteEntryUsed = false;

/** Resolve the host tier for this entry. ?lite= seeds the checkbox once at
 *  load — inside the SPA the URL never changes, so re-reading it on every
 *  entry would override the user's box flips; only the FIRST entry (which
 *  may be a direct ?role=host boot before any interaction) consults it.
 *  Returns 'hard' | 'soft' | 'full'. */
function liteEntryTier() {
  if (liteCheck?.checked) return 'hard';
  if (liteParam != null && !liteTouched && !liteEntryUsed) {
    liteEntryUsed = true;
    return liteParam === 'soft' ? 'soft' : 'full'; // '0'/'false' pin full; '1'/'hard' covered by checked
  }
  liteEntryUsed = true;
  // Unchecked box: touched (or a param that pinned it) → full; untouched →
  // the device heuristic still gets its say on first entry.
  if (liteTouched || liteParam != null) return 'full';
  return detectLiteTier();
}

function enterHostTiered(options = {}) {
  const tier = liteEntryTier();
  return enterHost(tier === 'hard', { ...options, soft: tier === 'soft' });
}

if (liteCheck) {
  liteCheck.checked = liteParam == null ? detectLiteTier() === 'hard' : ['1', 'true', 'hard'].includes(liteParam);
  liteCheck.addEventListener('change', () => {
    liteTouched = true;
    hostButton.textContent = hostButtonLabel();
  });
  hostButton.textContent = hostButtonLabel();
}

/* A `#jam=v1.` hash decodes asynchronously: on the picker it becomes the
   "Open shared jam?" card; under ?role=host it hydrates the entry.
   Page-load entries NEVER auto-start audio — tone.start() hangs without
   a user gesture, so the splash offers a tappable "Start sound" with the
   loaded jam's title on it. Card taps keep autoStart (real activation). */
const jamHash = /[#&?]?jam=v1\./.test(location.hash) ? location.hash : null;
const joining = ['controller', 'join'].includes(params.get('role'));

if (jamHash && !joining) {
  /* Direct entry: a shared link opens straight into host view — no role
     screen, no shared card. autoStart stays false (tone.start() needs a real
     gesture); the splash reads "<jam>" — Tap to play and its Start tap
     runs the transport. A malformed link lands on the picker with a visible
     error instead of a silent hang. */
  decodeJamUrl(jamHash)
    .then((snapshot) => {
      if (!snapshot) throw new Error('broken jam link');
      return enterHostTiered({ hydrate: snapshot, autoStart: false });
    })
    .catch(() => {
      clearJamHash();
      showBrokenLink();
      joinError.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      renderRoleCards();
    });
} else if (params.get('role') === 'host') {
  enterHostTiered();
} else {
  if (jamHash) {
    decodeJamUrl(jamHash)
      .then((snapshot) => {
        if (!snapshot) throw new Error('broken jam link');
        sharedSnapshot = snapshot;
        paintSharedCard();
      })
      .catch(() => {
        clearJamHash();
        showBrokenLink();
        joinError.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      });
  }
  renderRoleCards();
}

/* A #jam= link pasted into an already-open tab must do something: on the
   picker it paints the shared card; on a running host it hydrates in place.
   Malformed links announce themselves — never a silent no-op. */
window.addEventListener('hashchange', () => {
  if (!/^#?jam=v1\./.test(location.hash)) return;
  const onHost = document.body.dataset.view === 'host';
  decodeJamUrl(location.hash)
    .then((snapshot) => {
      if (!snapshot) throw new Error('broken jam link');
      if (onHost) {
        activeView?.hydrateSession(snapshot);
        clearJamHash();
      } else {
        sharedSnapshot = snapshot;
        paintSharedCard();
      }
    })
    .catch(() => {
      if (onHost) {
        activeView?.notify('That jam link is broken or truncated.');
        clearJamHash();
      } else {
        showBrokenLink();
      }
    });
});

if (params.get('role') === 'controller' && params.get('code')) {
  document.getElementById('join-code').value = params.get('code').toUpperCase();
  enterController(params.get('code').toUpperCase()).catch((error) => {
    showScreen('role');
    joinError.textContent = `Could not connect: ${error.message}`;
    joinError.hidden = false;
  });
}

markPageEdges();
