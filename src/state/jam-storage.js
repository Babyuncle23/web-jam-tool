/**
 * Browser persistence for jam snapshots — IndexedDB with a synchronous
 * localStorage emergency lane.
 *
 * Autosave lives in two places at once: the `meta` object store (written
 * by the debounced autosave) and `localStorage['doggojam:autosave']`
 * (written by the debounced save AND by the pagehide/visibilitychange
 * emergency path, which must stay synchronous). readAutosave() returns
 * whichever copy is fresher by savedAt — a tab killed inside the debounce
 * window still leaves its last edit behind.
 *
 * Every call is wrapped: private mode, disabled storage and quota errors
 * degrade to nulls/{ok:false} instead of throwing into the UI.
 */

export const JAM_SLOTS = 20;

const DB_NAME = 'doggojam';
const DB_VERSION = 1;
const LS_AUTOSAVE = 'doggojam:autosave';
const LS_JAMS = 'doggojam:jams';

/* ---------------- localStorage helpers ---------------- */

function lsGet(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function lsSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    // Quota or a blocked store — the IndexedDB copy still stands.
    return false;
  }
}

function lsRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // Storage is best-effort.
  }
}

/* ---------------- IndexedDB plumbing ---------------- */

let dbPromise;

function openDb() {
  if (dbPromise !== undefined) return dbPromise;
  if (typeof indexedDB === 'undefined') return (dbPromise = Promise.resolve(null));
  dbPromise = new Promise((resolve) => {
    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('jams')) db.createObjectStore('jams', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    };
    request.onsuccess = () => {
      const db = request.result;
      const mine = dbPromise;
      // A version change (another tab's deleteDatabase/upgrade) or a
      // browser-evicted connection must release this handle — otherwise the
      // delete hangs blocked and every later op hits a dead db. Resetting
      // dbPromise lets the next call reopen cleanly. Guarded so a stale
      // handle can never clobber a newer connection's promise.
      db.onversionchange = () => {
        db.close();
        if (dbPromise === mine) dbPromise = undefined;
      };
      db.onclose = () => {
        if (dbPromise === mine) dbPromise = undefined;
      };
      resolve(db);
    };
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
  return dbPromise;
}

function reqDone(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * A readwrite request isn't durable until the TRANSACTION commits —
 * request.onsuccess alone can still be rolled back by a later abort.
 */
function txDone(tx, request) {
  return new Promise((resolve, reject) => {
    let result;
    if (request) request.onsuccess = () => { result = request.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || request?.error || new Error('transaction failed'));
    tx.onabort = () => reject(tx.error || request?.error || new Error('transaction aborted'));
  });
}

async function idb(store, mode, run) {
  const db = await openDb();
  if (!db) return undefined;
  try {
    const tx = db.transaction(store, mode);
    const request = run(tx.objectStore(store));
    if (mode === 'readwrite') await txDone(tx, request);
    return request?.result;
  } catch {
    return undefined;
  }
}

/**
 * Write that tells the truth: resolves true only when the transaction
 * commits. An InvalidStateError (dead/evicted connection) triggers one
 * reopen + retry before giving up.
 */
async function idbWrite(store, run) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const db = await openDb();
    if (!db) return false;
    try {
      const tx = db.transaction(store, 'readwrite');
      const request = run(tx.objectStore(store));
      await txDone(tx, request);
      return true;
    } catch (error) {
      if (error?.name === 'InvalidStateError' && attempt === 0) {
        dbPromise = undefined;
        continue;
      }
      return false;
    }
  }
  return false;
}

/* ---------------- autosave (IDB mirror + emergency key) ---------------- */

/** Fire-and-forget write; returns a promise callers may await in tests. */
export async function writeAutosave(json, savedAt = Date.now()) {
  const record = { key: 'autosave', savedAt, json };
  await idbWrite('meta', (store) => store.put(record));
  // The mirror keeps savedAt fresh — a later emergency write only wins
  // when the debounced save never landed.
  lsSet(LS_AUTOSAVE, { savedAt, json });
  return record;
}

/** Synchronous emergency lane — safe to call inside pagehide. */
export function writeEmergency(json, savedAt = Date.now()) {
  return lsSet(LS_AUTOSAVE, { savedAt, json });
}

export async function readAutosave() {
  const fromIdb = await idb('meta', 'readonly', (store) => store.get('autosave'));
  const fromLs = lsGet(LS_AUTOSAVE);
  const pick = [fromIdb, fromLs]
    .filter((item) => item && typeof item.json === 'string' && Number.isFinite(Number(item.savedAt)))
    .sort((a, b) => Number(b.savedAt) - Number(a.savedAt))[0];
  return pick ? { savedAt: Number(pick.savedAt), json: pick.json } : null;
}

export async function clearAutosave() {
  await idbWrite('meta', (store) => store.delete('autosave'));
  lsRemove(LS_AUTOSAVE);
}

/** Ask once per session for durable storage — quiet about denials. */
export function persistStorage() {
  try {
    navigator.storage?.persist?.().catch(() => {});
  } catch {
    // Not critical — autosave still works, just evictable.
  }
}

/* ---------------- My Jams library ---------------- */

function newJamId() {
  return `j${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function lsJams() {
  const map = lsGet(LS_JAMS);
  return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
}

/**
 * Best-effort mirror of one jam into localStorage. On quota, evict the
 * oldest mirrored entries (doggojam:jams only — autosave and IDB are never
 * touched); if it still does not fit, skip mirroring this item.
 */
function lsMirrorJam(jam) {
  const map = lsJams();
  map[jam.id] = jam;
  if (lsSet(LS_JAMS, map)) return true;
  const oldestFirst = Object.values(map)
    .filter((entry) => entry && entry.id !== jam.id)
    .sort((a, b) => Number(a.savedAt) - Number(b.savedAt));
  for (const entry of oldestFirst) {
    delete map[entry.id];
    if (lsSet(LS_JAMS, map)) return true;
  }
  return false;
}

function lsUnmirrorJam(id) {
  const map = lsJams();
  if (!map[id]) return true;
  delete map[id];
  return lsSet(LS_JAMS, map);
}

/** IDB + localStorage merged by id — freshest savedAt wins. */
function mergeJams(idbList, lsMap) {
  const byId = new Map();
  for (const jam of Object.values(lsMap)) {
    if (jam && typeof jam.id === 'string' && typeof jam.json === 'string') byId.set(jam.id, jam);
  }
  for (const jam of idbList ?? []) {
    if (!jam || typeof jam.id !== 'string' || typeof jam.json !== 'string') continue;
    const prev = byId.get(jam.id);
    if (!prev || Number(jam.savedAt) >= Number(prev.savedAt)) byId.set(jam.id, jam);
  }
  return [...byId.values()];
}

export async function listJams() {
  const fromIdb = await idb('jams', 'readonly', (store) => store.getAll());
  return mergeJams(fromIdb, lsJams())
    .sort((a, b) => Number(a.savedAt) - Number(b.savedAt))
    .map(({ id, name, savedAt }) => ({ id, name, savedAt }));
}

export async function readJam(id) {
  const fromIdb = await idb('jams', 'readonly', (store) => store.get(id));
  const fromLs = lsJams()[id];
  const pick = [fromIdb, fromLs]
    .filter((jam) => jam && typeof jam.json === 'string')
    .sort((a, b) => Number(b.savedAt) - Number(a.savedAt))[0];
  return pick ?? null;
}

export async function saveJam(name, json, { savedAt = Date.now() } = {}) {
  const existing = await listJams();
  if (existing.length >= JAM_SLOTS) return { ok: false, reason: 'full' };
  const jam = { id: newJamId(), name: String(name || 'Jam'), savedAt, json };
  const idbOk = await idbWrite('jams', (store) => store.put(jam));
  const lsOk = lsMirrorJam(jam);
  // Honest report: at least one store must have really persisted it.
  if (!idbOk && !lsOk) return { ok: false, reason: 'error' };
  return { ok: true, jam };
}

/** Overwrite the oldest slot in place — keeps the library at 20 entries. */
export async function replaceOldest(name, json, { savedAt = Date.now() } = {}) {
  const existing = await listJams();
  if (!existing.length) return saveJam(name, json, { savedAt });
  const oldest = existing[0];
  const jam = { id: oldest.id, name: String(name || 'Jam'), savedAt, json };
  const idbOk = await idbWrite('jams', (store) => store.put(jam));
  const lsOk = lsMirrorJam(jam);
  if (!idbOk && !lsOk) return { ok: false, reason: 'error' };
  return { ok: true, jam };
}

export async function renameJam(id, name) {
  const jam = await readJam(id);
  if (!jam) return { ok: false, reason: 'missing' };
  const next = { ...jam, name: String(name || jam.name) };
  const idbOk = await idbWrite('jams', (store) => store.put(next));
  const lsOk = lsMirrorJam(next);
  if (!idbOk && !lsOk) return { ok: false, reason: 'error' };
  return { ok: true };
}

export async function deleteJam(id) {
  const idbOk = await idbWrite('jams', (store) => store.delete(id));
  const lsOk = lsUnmirrorJam(id);
  if (!idbOk && !lsOk) return { ok: false, reason: 'error' };
  return { ok: true };
}
