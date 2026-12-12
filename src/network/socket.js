/**
 * Network layer. Guests emit touches, the host receives them and sounds them.
 * Thin wrapper over the Socket.io client so the UI never touches raw events.
 *
 * Local pages talk to this same machine. A public page (GitHub Pages) has no
 * backend, so it talks to the Socket.io server hosted on Render.
 */

import { controlSlotKey } from './control-slot.js';

/**
 * Cloud Socket.io origin (Render). Keep it in sync with the Render service
 * name: https://<service>.onrender.com
 */
export const PUBLIC_BACKEND_URL = 'https://web-jam-tool.onrender.com';

export function isLocalHostname(hostname) {
  const host = String(hostname || '');
  return host === 'localhost' || host === '127.0.0.1' || host.startsWith('192.168.') || host.startsWith('10.');
}

/**
 * Where the browser opens the Socket.io connection. Local dev and LAN jams
 * talk to the server that served the page; the public build on GitHub Pages
 * switches to the Render backend instead.
 */
export function socketServerUrl(page = globalThis.location) {
  if (!page?.origin) return PUBLIC_BACKEND_URL;
  if (isLocalHostname(page.hostname)) return page.origin;
  return PUBLIC_BACKEND_URL || page.origin;
}

const SERVER_FULL_MESSAGE = 'Server is full';
const SERVER_FULL_RETRY_MS = 2500;

/** Continuous controls go out at most this often; the trailing value always lands. */
const CONTROL_THROTTLE_MS = 25;
/** One session request (create/join) may wait this long for a waking backend. */
const REQUEST_BUDGET_MS = 75000;
/** One emit+ack round-trip. Retried until the request budget runs out. */
const ACK_TIMEOUT_MS = 8000;

function isPatchObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Merge a live patch into the accumulated snapshot state. Plain objects merge
 * recursively so a minimal patch ({ masterFx: { cutoff } }) cannot wipe
 * sibling keys; arrays and scalars replace whole.
 */
function mergeSharedPatch(base, patch) {
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'loopNotes' && isPatchObject(value)) {
      out.loopNotes = mergeLoopNotes(base?.loopNotes, value);
    } else {
      out[key] =
        isPatchObject(value) && isPatchObject(base?.[key]) ? mergeSharedPatch(base[key], value) : value;
    }
  }
  return out;
}

/**
 * #shared.loopNotes always keeps the FULL players map — broadcastSnapshot()
 * serves it to late joiners. A partial push only contributes its changed
 * players; the transient routing fields (partial/prevV/addedFor) never enter
 * #shared.
 */
function mergeLoopNotes(base, patch) {
  if (patch.partial) {
    const players = { ...(isPatchObject(base?.players) ? base.players : {}) };
    for (const [peerId, entry] of Object.entries(patch.players ?? {})) {
      if (entry == null) delete players[peerId];
      else players[peerId] = entry;
    }
    return {
      ...(isPatchObject(base) ? base : {}),
      v: patch.v,
      noteSteps: patch.noteSteps,
      canUndoAll: patch.canUndoAll,
      players,
    };
  }
  const { v, noteSteps, canUndoAll, players } = patch;
  return { v, noteSteps, canUndoAll, players };
}

/** True when a connect_error came from the server's capacity gate. */
export function isServerFullError(error) {
  const text = `${error?.message ?? ''} ${error?.data?.message ?? ''}`.toLowerCase();
  return text.includes(SERVER_FULL_MESSAGE.toLowerCase());
}

export const EVENTS = {
  hostCreate: 'host:create',
  controllerJoin: 'controller:join',
  touch: 'controller:touch',
  control: 'controller:control',
  hostState: 'host:state',
  pulse: 'host:pulse',
  ping: 'controller:ping',
  pong: 'host:pong',
  peerJoin: 'peer:join',
  peerLeave: 'peer:leave',
  sessionClosed: 'session:closed',
};

export class JamSocket {
  #io;
  #socket = null;
  #listeners = new Map();
  #role = null;
  #code = null;
  #shared = {};
  #waitingForSlot = false;
  #slotTimer = 0;
  #controlPending = new Map();
  #controlTimer = 0;
  #controlTimerDue = 0;
  /** Per-slot last-send stamps — the FX fast lane runs a tighter window than
   * the global CONTROL_THROTTLE_MS without speeding up every other lane. */
  #controlSlotSentAt = new Map();

  constructor({ io = globalThis.io, url } = {}) {
    if (!io) throw new Error('Socket.io client is not loaded');
    this.#io = io;
    this.url = url === undefined ? socketServerUrl() : url;
    const retry = this.#waitingOverlay()?.querySelector('#server-full-retry');
    retry?.addEventListener('click', () => this.#retryNow());
  }

  get socket() {
    return this.#socket;
  }

  get connected() {
    return Boolean(this.#socket?.connected);
  }

  get role() {
    return this.#role;
  }

  get code() {
    return this.#code;
  }

  connect() {
    if (this.#socket) {
      // A dropped socket that will not auto-reconnect (e.g. the server closed
      // it) must be poked, or the next request just sits in the emit buffer.
      if (!this.#socket.connected && !this.#socket.active) this.#socket.connect();
      return this.#socket;
    }
    this.#socket = this.url ? this.#io(this.url) : this.#io();
    this.#socket.on('connect', () => this.#setWaitingForSlot(false));
    this.#socket.on('connect_error', (error) => {
      if (isServerFullError(error)) this.#setWaitingForSlot(true);
    });
    for (const [event, callbacks] of this.#listeners) {
      for (const callback of callbacks) this.#socket.on(event, callback);
    }
    return this.#socket;
  }

  /** Full-screen "server is full" gate from index.html, if this page has it. */
  #waitingOverlay() {
    return typeof document === 'undefined' ? null : document.getElementById('server-full');
  }

  #setWaitingForSlot(on) {
    this.#waitingForSlot = on;
    const overlay = this.#waitingOverlay();
    if (overlay) overlay.hidden = !on;
    clearTimeout(this.#slotTimer);
    // Every failed attempt reschedules one manual retry — this keeps the
    // queue moving even where the manager would not reconnect on its own.
    if (on) this.#slotTimer = setTimeout(() => this.#retryNow(), SERVER_FULL_RETRY_MS);
  }

  #retryNow() {
    if (!this.#waitingForSlot || !this.#socket || this.#socket.connected) return;
    this.#socket.connect();
  }

  on(event, callback) {
    if (!this.#listeners.has(event)) this.#listeners.set(event, new Set());
    this.#listeners.get(event).add(callback);
    this.#socket?.on(event, callback);
    return () => this.off(event, callback);
  }

  off(event, callback) {
    this.#listeners.get(event)?.delete(callback);
    this.#socket?.off(event, callback);
  }

  /**
   * Resolves once the socket is connected. Waits while the manager is still
   * trying — a "server is full" refusal resets the clock because the gate's
   * own retry is already running. Rejects when the budget is spent or the
   * socket was closed deliberately, so a hung handshake cannot park a host
   * or join request forever.
   */
  #whenConnected(ms) {
    const socket = this.connect();
    if (socket.connected) return Promise.resolve(socket);
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.off('connect', onConnect);
        socket.off('connect_error', onError);
        socket.off('disconnect', onLeave);
        fn(value);
      };
      const fail = () => finish(reject, new Error('connect: timed out'));
      let timer = setTimeout(fail, ms);
      const onConnect = () => finish(resolve, socket);
      const onError = (error) => {
        if (isServerFullError(error)) {
          clearTimeout(timer);
          timer = setTimeout(fail, ms);
        }
      };
      const onLeave = () => {
        if (this.#socket !== socket || !socket.active) finish(reject, new Error('socket closed'));
      };
      socket.on('connect', onConnect);
      socket.on('connect_error', onError);
      socket.on('disconnect', onLeave);
    });
  }

  /**
   * Emit and wait for the ack. If the ack never lands, emit again — the
   * server treats a repeat host:create as idempotent for the socket — and
   * keep at it until the request budget runs out.
   */
  #emitAck(event, payload, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${event}: timed out`)), ms);
      this.#socket.emit(event, payload, (response) => {
        clearTimeout(timer);
        if (response?.ok) resolve(response);
        else reject(new Error(response?.error || `${event}: failed`));
      });
    });
  }

  #request(event, payload) {
    return (async () => {
      const budgetEnd = Date.now() + REQUEST_BUDGET_MS;
      let lastError = new Error(`${event}: failed`);
      while (Date.now() < budgetEnd) {
        try {
          const socket = await this.#whenConnected(Math.max(0, budgetEnd - Date.now()));
          return await this.#emitAck(event, payload, Math.min(ACK_TIMEOUT_MS, Math.max(1000, budgetEnd - Date.now())));
        } catch (error) {
          lastError = error;
          if (!this.#socket) break;
          await new Promise((resolve) => setTimeout(resolve, 600));
        }
      }
      throw lastError;
    })();
  }

  /** Host side: opens a session and returns its join code. */
  async createSession() {
    const response = await this.#request(EVENTS.hostCreate, {});
    this.#role = 'host';
    this.#code = response.code;
    return response;
  }

  /** Guest side: joins an existing session by code. */
  async joinSession(code, name) {
    const response = await this.#request(EVENTS.controllerJoin, { code, name });
    this.#role = 'controller';
    this.#code = response.code;
    return response;
  }

  /** The guest sets this to its RTT/2 estimator — every packet that can
   * stamp a note carries the current one-way wire delay so the host can
   * shift the recorded step back onto the grid the tapper actually saw. */
  lagProvider = null;

  /** The guest sets this to its transport-clock reader — stampable packets
   * then carry the guest's own step estimate (the position their playhead
   * showed at send time). The host accepts it only when it lands inside a
   * narrow corridor around its own lag-compensated stamp. */
  stepProvider = null;

  /** `inputLagMs` is the sender's pointer→handler delay (TouchPad stamps it
   * on the touch/control itself); the provider adds the wire estimate — the
   * host's recorder back-dates by the total. */
  #stampPayload(inputLagMs = 0) {
    const out = {};
    const lag = (this.lagProvider?.() ?? 0) + (Number(inputLagMs) || 0);
    if (Number.isFinite(lag) && lag > 0) out.lagMs = Math.round(lag);
    const step = this.stepProvider?.();
    if (Number.isFinite(step) && step >= 0) out.clientStep = step;
    return out;
  }

  sendTouch(touch) {
    if (!this.#socket) return;
    const payload = { ...touch, clientTime: Date.now(), ...this.#stampPayload(touch?.lagMs) };
    if (touch.type === 'move') this.#socket.volatile.emit(EVENTS.touch, payload);
    else this.#socket.emit(EVENTS.touch, payload);
  }

  sendControl(control) {
    if (!this.#socket || !control) return;
    // A reliable value supersedes whatever is queued for the same slot —
    // otherwise a stale volatile could flush after it and undo a release.
    this.#controlPending.delete(controlSlotKey(control));
    this.#socket.emit(EVENTS.control, { ...control, ...this.#stampPayload(control?.lagMs) });
  }

  /**
   * Continuous controls (sliders, the guest FX pad) coalesce per target and
   * fly volatile — like move touches, a dropped frame only means the next
   * one lands sooner. Discrete edits keep using sendControl: the protocol
   * stays reliable where losing a message would corrupt state. The newest
   * value per slot always goes out when the throttle window opens.
   * `{ ms }` tightens one slot's window — the guest masterFx lane rides at
   * ~12 ms so a filter sweep is not double-throttled behind the pad's own
   * emit rate; every other lane keeps the default budget.
   */
  sendControlThrottled(control, { ms = CONTROL_THROTTLE_MS } = {}) {
    if (!this.#socket || !control) return;
    const slot = controlSlotKey(control);
    this.#controlPending.set(slot, control);
    const wait = Math.max(1, Number(ms) || CONTROL_THROTTLE_MS) - (Date.now() - (this.#controlSlotSentAt.get(slot) ?? 0));
    if (wait <= 0) {
      this.#flushControls();
      return;
    }
    // A faster lane preempts a pending slower timer — the flush batch still
    // carries every slot that is due by then (early sends are harmless).
    if (!this.#controlTimer || this.#controlTimerDue - Date.now() > wait) {
      clearTimeout(this.#controlTimer);
      this.#controlTimerDue = Date.now() + wait;
      this.#controlTimer = setTimeout(() => this.#flushControls(), wait);
    }
  }

  #flushControls() {
    clearTimeout(this.#controlTimer);
    this.#controlTimer = 0;
    this.#controlTimerDue = 0;
    const sentAt = Date.now();
    const batch = [...this.#controlPending.entries()];
    this.#controlPending.clear();
    for (const [slot, control] of batch) {
      this.#controlSlotSentAt.set(slot, sentAt);
      this.#socket?.volatile.emit(EVENTS.control, { ...control, ...this.#stampPayload(control?.lagMs) });
    }
  }

  /**
   * One transport step for the guest playhead. Live ticks fly volatile and may
   * be dropped under load; a boundary tick (start/stop/bpm change/join) is
   * flagged `reliable` so the server relays it on the ordered channel too —
   * the volatile flag alone only covers the client→server leg.
   */
  pulse(step, { reliable = false, running = true, bpm, rate } = {}) {
    if (!this.#socket) return;
    const payload = { step, running: Boolean(running) };
    if (Number.isFinite(bpm)) payload.bpm = bpm;
    // The transport's own bpm — `bpm` is the DISPLAY tempo (it can carry a
    // tap-preview the transport isn't running); guests pace clocks by rate.
    if (Number.isFinite(rate)) payload.rate = rate;
    if (reliable) {
      payload.reliable = true;
      this.#socket.emit(EVENTS.pulse, payload);
    } else {
      this.#socket.volatile.emit(EVENTS.pulse, payload);
    }
  }

  /** Guest → host: the clock probe. Reliable — a volatile ping fired during
   * the join window is dropped silently and the guest stamps uncompensated
   * notes until the next interval (~3.4s of bad takes). A queued ping keeps
   * its original t0, so its RTT reads honestly and the median absorbs it. */
  ping(t0) {
    this.#socket?.emit(EVENTS.ping, { t0 });
  }

  /** Host → one guest: the probe's return leg, addressed by peerId. */
  pong(peerId, t0) {
    if (!peerId) return;
    this.#socket?.volatile.emit(EVENTS.pong, { peerId, t0 });
  }

  get sharedState() {
    return { ...this.#shared };
  }

  /**
   * Host → room. Emits just the patch; guests merge fields, so a guest always
   * sees the latest key and readiness. Nested objects merge into #shared so
   * live patches may stay minimal ({ masterFx: { cutoff } }) while
   * broadcastSnapshot() still serves the full accumulated state.
   */
  broadcastState(state) {
    this.#shared = mergeSharedPatch(this.#shared, state);
    this.#socket?.emit(EVENTS.hostState, state);
  }

  /** Full accumulated state — a guest that just joined catches up without waiting for the next patch. */
  broadcastSnapshot() {
    this.#socket?.emit(EVENTS.hostState, { ...this.#shared });
  }

  disconnect() {
    this.#setWaitingForSlot(false);
    clearTimeout(this.#controlTimer);
    this.#controlTimer = 0;
    this.#controlPending.clear();
    this.#socket?.disconnect();
    this.#socket = null;
    this.#role = null;
    this.#code = null;
  }
}
