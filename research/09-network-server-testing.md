# Part 9: Server, protocol, and the test/probe harness


**Server** (`server/server.js`, ~170 lines): Express static whitelist +
Socket.io. Pure relay — it validates roles, stamps `peerId/name/serverTime`,
fans events to the room/host, and hard-gates capacity (`MAX_CONNECTIONS`)
at the handshake. Sessions = `Map<code, {hostId, controllers}>`; no audio
state lives here.

**Client protocol** (`src/network/socket.js`): `JamSocket` wraps io —
createSession/joinSession with 75 s request budget (Render cold starts),
throttled+coalesced continuous controls keyed by target, volatile moves and
transport pulses, accumulated shared-state patches + full snapshot for
joiners, "server full" overlay with self-retry.

**Testing** — no unit-test framework; two harness styles:

- `scripts/*-check.mjs` — pure Node assertions over the audio-free logic
  (harmony, auto-bass, undo, recorder invariants).
- `scripts/verify-*.mjs` / `*-probe.mjs` — puppeteer-core end-to-end runs
  against `node server/server.js`: real host page + synthetic guests,
  assert `__jam`-exposed view state (audio, label, loopFor(id).notes()).
- `scripts/perf-probe.mjs` — the measurement harness: boots a host, jams
  scripted touches + guests, samples CPU/long-task/render timings, writes
  `perf-*.json` (several artifacts live at repo root — before/after pairs
  from past optimizations, e.g. `perf-jam-before.json` vs
  `perf-jam-after.json`).
- `scripts/balance/` — level-calibration probes (e.g. drum-lite-check).
- `scripts/jam-scenario.mjs` — a reusable scripted multi-player session.

Script inventory:

| script |
|---|
| `scripts/auto-bass-check.mjs` |
| `scripts/cpu-sampler.mjs` |
| `scripts/debug-pause-audio.mjs` |
| `scripts/drop-note-probe.mjs` |
| `scripts/env-check.mjs` |
| `scripts/harmony-check.mjs` |
| `scripts/jam-scenario.mjs` |
| `scripts/make-icons.mjs` |
| `scripts/make-research-docs.mjs` |
| `scripts/perf-probe.mjs` |
| `scripts/probe-auto-bass.mjs` |
| `scripts/probe-dup-hold.mjs` |
| `scripts/probe-help.mjs` |
| `scripts/probe-rimshot-edit.mjs` |
| `scripts/screenshot-ui.mjs` |
| `scripts/stuck-note-probe.mjs` |
| `scripts/transport-sync-probe.mjs` |
| `scripts/verify-back-glow.mjs` |
| `scripts/verify-bars.mjs` |
| `scripts/verify-beginner-ui.mjs` |
| `scripts/verify-context-swap.mjs` |
| `scripts/verify-drums.mjs` |
| `scripts/verify-dup-grow.mjs` |
| `scripts/verify-edge-scroll.mjs` |
| `scripts/verify-editor-gestures.mjs` |
| `scripts/verify-export.mjs` |
| `scripts/verify-fxpad-guest.mjs` |
| `scripts/verify-fxpad.mjs` |
| `scripts/verify-hold-pill.mjs` |
| `scripts/verify-host-entry.mjs` |
| `scripts/verify-landscape-sheets.mjs` |
| `scripts/verify-lite.mjs` |
| `scripts/verify-loop-grow.mjs` |
| `scripts/verify-mobile.mjs` |
| `scripts/verify-new-presets.mjs` |
| `scripts/verify-octave-edit.mjs` |
| `scripts/verify-open-take.mjs` |
| `scripts/verify-qr-header.mjs` |
| `scripts/verify-rec-smoke.mjs` |
| `scripts/verify-sample-fx.mjs` |
| `scripts/verify-sampler.mjs` |
| `scripts/verify-shared-notes.mjs` |
| `scripts/verify-undo.mjs` |

Repo-root perf artifacts: `perf-full-step9.json`, `perf-jam-after.json`, `perf-jam-before.json`, `perf-jam-lite.json`, `perf-jam-lite2.json`, `perf-lite-step9.json`, `perf-roll-patch.json`, `perf-stuck-probe-fix.json`




## `server/server.js` — 169 lines

```js
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import compression from 'compression';
import express from 'express';
import { Server } from 'socket.io';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 43117);
const HOST = '0.0.0.0';
const MAX_CONNECTIONS = Math.max(1, Number(process.env.MAX_CONNECTIONS) || 10);

function lanIPv4() {
  const found = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list || []) {
      const v4 = net.family === 'IPv4' || net.family === 4;
      if (!v4 || net.internal) continue;
      if (net.address.startsWith('192.168.') || net.address.startsWith('10.')) found.push(net.address);
    }
  }
  return found.find((ip) => ip.startsWith('192.168.')) || found[0] || null;
}

const app = express();
app.use(compression());
app.get('/api/lan', (_req, res) => {
  res.json({ host: lanIPv4(), port: PORT });
});
// Static whitelist: only what the page needs — node_modules, scripts and the
// markdown docs stay off the wire.
app.use('/src', express.static(path.join(ROOT, 'src')));
app.use('/icons', express.static(path.join(ROOT, 'icons')));
app.use('/samples', express.static(path.join(ROOT, 'samples')));
for (const file of ['index.html', 'style.css', 'manifest.json', 'sw.js']) {
  app.get(`/${file}`, (_req, res) => res.sendFile(path.join(ROOT, file)));
}
app.get('/', (_req, res) => res.sendFile(path.join(ROOT, 'index.html')));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: process.env.CLIENT_ORIGIN || true } });

// Hard capacity gate: refuse the handshake before the socket joins the
// namespace map, so io.of('/').sockets.size is the true number of players.
io.use((socket, next) => {
  if (io.of('/').sockets.size >= MAX_CONNECTIONS) {
    next(new Error('Server is full'));
    return;
  }
  next();
});

/** @type {Map<string, { hostId: string, controllers: Set<string>, createdAt: number }>} */
const sessions = new Map();

const CODE_ALPHABET = 'ACDEFGHJKLMNPQRTUVWXY2346789';

function createCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () => CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]).join('');
  } while (sessions.has(code));
  return code;
}

function room(code) {
  return `jam:${code}`;
}

io.on('connection', (socket) => {
  socket.data.role = null;
  socket.data.code = null;

  socket.on('host:create', (_payload, ack) => {
    // A retried or late-landing create must not orphan this socket's earlier
    // room — close it first so guests there are told the session ended.
    const previous = socket.data.code;
    const stale = previous && sessions.get(previous);
    if (stale?.hostId === socket.id) {
      socket.to(room(previous)).emit('session:closed', { code: previous });
      socket.leave(room(previous));
      sessions.delete(previous);
    }
    const code = createCode();
    sessions.set(code, { hostId: socket.id, controllers: new Set(), createdAt: Date.now() });
    socket.data.role = 'host';
    socket.data.code = code;
    socket.join(room(code));
    ack?.({ ok: true, code });
  });

  socket.on('controller:join', (payload, ack) => {
    const code = String(payload?.code || '').trim().toUpperCase();
    const session = sessions.get(code);
    if (!session) {
      ack?.({ ok: false, error: 'SESSION_NOT_FOUND' });
      return;
    }
    const name = String(payload?.name || '').slice(0, 24) || `Player ${session.controllers.size + 1}`;
    session.controllers.add(socket.id);
    socket.data.role = 'controller';
    socket.data.code = code;
    socket.data.name = name;
    socket.join(room(code));
    ack?.({ ok: true, code, name, peerId: socket.id });
    io.to(session.hostId).emit('peer:join', { peerId: socket.id, name });
  });

  socket.on('controller:touch', (payload) => {
    const code = socket.data.code;
    if (!code || socket.data.role !== 'controller') return;
    const session = sessions.get(code);
    if (!session) return;
    io.to(session.hostId).emit('controller:touch', {
      ...payload,
      peerId: socket.id,
      name: socket.data.name,
      serverTime: Date.now(),
    });
  });

  socket.on('controller:control', (payload) => {
    const code = socket.data.code;
    if (!code || socket.data.role !== 'controller') return;
    const session = sessions.get(code);
    if (!session) return;
    io.to(session.hostId).emit('controller:control', {
      ...payload,
      peerId: socket.id,
      name: socket.data.name,
    });
  });

  socket.on('host:pulse', (payload) => {
    const code = socket.data.code;
    if (!code || socket.data.role !== 'host') return;
    socket.volatile.to(room(code)).emit('host:pulse', {
      step: Number(payload?.step) || 0,
      running: Boolean(payload?.running),
    });
  });

  socket.on('host:state', (payload) => {
    const code = socket.data.code;
    if (!code || socket.data.role !== 'host') return;
    socket.to(room(code)).emit('host:state', payload);
  });

  socket.on('disconnect', () => {
    const { code, role } = socket.data;
    if (!code) return;
    const session = sessions.get(code);
    if (!session) return;
    if (role === 'host') {
      socket.to(room(code)).emit('session:closed', { code });
      sessions.delete(code);
    } else {
      session.controllers.delete(socket.id);
      io.to(session.hostId).emit('peer:leave', { peerId: socket.id, name: socket.data.name });
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[doggojam] listening on http://127.0.0.1:${PORT}`);
});
```


## `src/network/socket.js` — 326 lines

```js
/**
 * Network layer. Guests emit touches, the host receives them and sounds them.
 * Thin wrapper over the Socket.io client so the UI never touches raw events.
 *
 * Local pages talk to this same machine. A public page (GitHub Pages) has no
 * backend, so it talks to the Socket.io server hosted on Render.
 */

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
const CONTROL_THROTTLE_MS = 50;
/** One session request (create/join) may wait this long for a waking backend. */
const REQUEST_BUDGET_MS = 75000;
/** One emit+ack round-trip. Retried until the request budget runs out. */
const ACK_TIMEOUT_MS = 8000;

/**
 * Coalesce key for a control patch: the field names plus the nested target
 * (instrument / effect id / the masterFx field set), so two different
 * sliders never overwrite each other's pending value.
 */
function controlSlotKey(control) {
  const keys = [];
  for (const [field, value] of Object.entries(control)) {
    if (!value || typeof value !== 'object') {
      keys.push(field);
      continue;
    }
    const target = value.instrument
      ? `${value.instrument}/${value.id ?? ''}`
      : Object.keys(value).sort().join(',');
    keys.push(`${field}:${target}`);
  }
  return keys.join('|');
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
  #controlSentAt = 0;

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

  sendTouch(touch) {
    if (!this.#socket) return;
    const payload = { ...touch, clientTime: Date.now() };
    if (touch.type === 'move') this.#socket.volatile.emit(EVENTS.touch, payload);
    else this.#socket.emit(EVENTS.touch, payload);
  }

  sendControl(control) {
    if (!this.#socket || !control) return;
    // A reliable value supersedes whatever is queued for the same slot —
    // otherwise a stale volatile could flush after it and undo a release.
    this.#controlPending.delete(controlSlotKey(control));
    this.#socket.emit(EVENTS.control, control);
  }

  /**
   * Continuous controls (sliders, the guest FX pad) coalesce per target and
   * fly volatile — like move touches, a dropped frame only means the next
   * one lands sooner. Discrete edits keep using sendControl: the protocol
   * stays reliable where losing a message would corrupt state. The newest
   * value per slot always goes out when the throttle window opens.
   */
  sendControlThrottled(control) {
    if (!this.#socket || !control) return;
    this.#controlPending.set(controlSlotKey(control), control);
    const wait = CONTROL_THROTTLE_MS - (Date.now() - this.#controlSentAt);
    if (wait <= 0) this.#flushControls();
    else if (!this.#controlTimer) this.#controlTimer = setTimeout(() => this.#flushControls(), wait);
  }

  #flushControls() {
    clearTimeout(this.#controlTimer);
    this.#controlTimer = 0;
    this.#controlSentAt = Date.now();
    const batch = [...this.#controlPending.values()];
    this.#controlPending.clear();
    for (const control of batch) this.#socket?.volatile.emit(EVENTS.control, control);
  }

  /** One transport step for the guest playhead. Live steps are volatile; a stop is reliable. */
  pulse(step, { reliable = false, running = true } = {}) {
    const payload = { step, running: Boolean(running) };
    if (reliable) this.#socket?.emit(EVENTS.pulse, payload);
    else this.#socket?.volatile.emit(EVENTS.pulse, payload);
  }

  get sharedState() {
    return { ...this.#shared };
  }

  /** Host → room. Emits just the patch; guests merge fields, so a guest always sees the latest key and readiness. */
  broadcastState(state) {
    this.#shared = { ...this.#shared, ...state };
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
```


## `scripts/perf-probe.mjs` — 271 lines

```js
/**
 * CPU probe for the host and controller pages.
 *
 * Drives a real Chrome renderer through CDP, plays the session for a fixed
 * window and reports the renderer task time each page burns while idle and
 * while a finger is dragging across the pad.
 *
 * Usage: node scripts/perf-probe.mjs --url http://127.0.0.1:43117 --label after
 */

import { writeFileSync } from 'node:fs';

import puppeteer from 'puppeteer-core';

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .join(' ')
    .matchAll(/--([\w-]+)[= ]([^\s]+)/g)
    .map((match) => [match[1], match[2]]),
);

const BASE_URL = args.url ?? 'http://127.0.0.1:43117';
const LABEL = args.label ?? 'run';
/** Host entry URL after the origin — '?role=host&lite=1' probes the lite rig. */
const HOST_QUERY = args.hostquery ?? '?role=host';
const CHROME =
  args.chrome ??
  (process.platform === 'win32'
    ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    : '/opt/google/chrome/chrome');
const PHASE_MS = Number(args.phase ?? 10000);
const DRAG_HZ = Number(args.dragHz ?? 120);
const OUT = args.out ?? `/tmp/perf-${LABEL}.json`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Counts the work the page itself asks for, independent of CPU noise. */
function instrument() {
  window.__probe = { raf: 0, wsSend: 0, wsRecv: 0, audioNodes: 0 };
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (callback) =>
    raf((time) => {
      window.__probe.raf += 1;
      callback(time);
    });
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function patchedSend(...rest) {
    window.__probe.wsSend += 1;
    return send.apply(this, rest);
  };
  const addEventListener = WebSocket.prototype.addEventListener;
  WebSocket.prototype.addEventListener = function patchedAdd(type, listener, ...rest) {
    if (type === 'message' && typeof listener === 'function') {
      return addEventListener.call(
        this,
        type,
        (event) => {
          window.__probe.wsRecv += 1;
          return listener(event);
        },
        ...rest,
      );
    }
    return addEventListener.call(this, type, listener, ...rest);
  };
  const onmessage = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage');
  Object.defineProperty(WebSocket.prototype, 'onmessage', {
    configurable: true,
    get() {
      return onmessage.get.call(this);
    },
    set(listener) {
      onmessage.set.call(
        this,
        typeof listener === 'function'
          ? (event) => {
              window.__probe.wsRecv += 1;
              return listener(event);
            }
          : listener,
      );
    },
  });

  // Anything allocating an audio node mid-performance shows up here.
  for (const name of [
    'GainNode',
    'OscillatorNode',
    'BiquadFilterNode',
    'DelayNode',
    'ConvolverNode',
    'WaveShaperNode',
    'AudioBufferSourceNode',
    'ConstantSourceNode',
    'DynamicsCompressorNode',
  ]) {
    const Ctor = window[name];
    if (!Ctor) continue;
    window[name] = new Proxy(Ctor, {
      construct(target, ctorArgs) {
        window.__probe.audioNodes += 1;
        return Reflect.construct(target, ctorArgs);
      },
    });
  }
  const proto = window.BaseAudioContext?.prototype;
  for (const name of [
    'createGain',
    'createOscillator',
    'createBiquadFilter',
    'createDelay',
    'createConvolver',
    'createWaveShaper',
    'createBufferSource',
    'createConstantSource',
    'createDynamicsCompressor',
  ]) {
    const original = proto?.[name];
    if (!original) continue;
    proto[name] = function counted(...rest) {
      window.__probe.audioNodes += 1;
      return original.apply(this, rest);
    };
  }
}

async function metrics(page) {
  const list = await page.client.send('Performance.getMetrics');
  const byName = Object.fromEntries(list.metrics.map(({ name, value }) => [name, value]));
  const probe = await page.evaluate(() => ({ ...window.__probe }));
  return { ...byName, ...probe, wall: Date.now() };
}

function diff(before, after, name) {
  const seconds = (after.wall - before.wall) / 1000;
  return {
    phase: name,
    from: before.wall,
    to: after.wall,
    seconds: Number(seconds.toFixed(2)),
    cpuPercent: Number((((after.TaskDuration - before.TaskDuration) / seconds) * 100).toFixed(1)),
    scriptPercent: Number((((after.ScriptDuration - before.ScriptDuration) / seconds) * 100).toFixed(1)),
    layoutPercent: Number((((after.LayoutDuration - before.LayoutDuration) / seconds) * 100).toFixed(1)),
    stylePercent: Number((((after.RecalcStyleDuration - before.RecalcStyleDuration) / seconds) * 100).toFixed(1)),
    rafPerSecond: Number(((after.raf - before.raf) / seconds).toFixed(1)),
    wsSendPerSecond: Number(((after.wsSend - before.wsSend) / seconds).toFixed(1)),
    wsRecvPerSecond: Number(((after.wsRecv - before.wsRecv) / seconds).toFixed(1)),
    audioNodesCreated: after.audioNodes - before.audioNodes,
    domNodes: after.Nodes,
  };
}

/** One browser per page: a backgrounded tab gets its rAF throttled to zero. */
async function launch() {
  return puppeteer.launch({
    executablePath: CHROME,
    headless: 'shell',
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
}

async function openPage(browser, url) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  await page.evaluateOnNewDocument(instrument);
  page.client = await page.createCDPSession();
  await page.client.send('Performance.enable');
  page.on('console', (message) => {
    if (['error', 'warning'].includes(message.type())) console.log(`  [${url} ${message.type()}] ${message.text()}`);
  });
  await page.goto(url, { waitUntil: 'networkidle2' });
  return page;
}

async function drag(page, ms, hz) {
  const box = await page.evaluate(() => {
    const rect = document.getElementById('pad').getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  });
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  const started = Date.now();
  const step = 1000 / hz;
  let i = 0;
  while (Date.now() - started < ms) {
    const t = (Date.now() - started) / 1000;
    const x = cx + Math.sin(t * 2) * (box.width * 0.35);
    const y = cy + Math.cos(t * 1.4) * (box.height * 0.35);
    await page.mouse.move(x, y);
    i += 1;
    const drift = started + i * step - Date.now();
    if (drift > 0) await sleep(drift);
  }
  await page.mouse.up();
  return i;
}

const hostBrowser = await launch();
const controllerBrowser = await launch();

const host = await openPage(hostBrowser, `${BASE_URL}/${HOST_QUERY}`);
await host.waitForSelector('#splash-start');
await host.evaluate(() => document.getElementById('splash-start').click());
await host.waitForFunction(() => document.getElementById('host-audio-status').dataset.state === 'online');
await host.evaluate(() => document.getElementById('btn-transport').click());
const code = await host.$eval('#host-code', (node) => node.textContent.trim());

const controller = await openPage(controllerBrowser, `${BASE_URL}/?role=controller&code=${code}`);
await controller.waitForFunction(() => document.getElementById('controller-status').dataset.state === 'online');
await sleep(1500);

const report = {
  label: LABEL,
  url: BASE_URL,
  code,
  browserPids: { host: hostBrowser.process().pid, controller: controllerBrowser.process().pid },
  phases: { host: [], controller: [] },
};

const idleBefore = { host: await metrics(host), controller: await metrics(controller) };
await sleep(PHASE_MS);
const idleAfter = { host: await metrics(host), controller: await metrics(controller) };
report.phases.host.push(diff(idleBefore.host, idleAfter.host, 'idle'));
report.phases.controller.push(diff(idleBefore.controller, idleAfter.controller, 'idle'));

// Load scenario mirrors jam-scenario: the host notes sheet stays open while
// the guest arms Rec, slides across the pad, then switches the pad to FX.
await host.waitForFunction(() => !document.getElementById('btn-notes').disabled);
await host.evaluate(() => document.getElementById('btn-notes').click());
await host.waitForFunction(() => !document.getElementById('host-notes-sheet').hidden);
await controller.waitForFunction(() => !document.getElementById('controller-loop').disabled);
await controller.evaluate(() => document.getElementById('controller-loop').click());

const recBefore = { host: await metrics(host), controller: await metrics(controller) };
const moves = await drag(controller, PHASE_MS, DRAG_HZ);
const recAfter = { host: await metrics(host), controller: await metrics(controller) };
report.dispatchedMoves = moves;
report.phases.host.push(diff(recBefore.host, recAfter.host, 'rec-drag'));
report.phases.controller.push(diff(recBefore.controller, recAfter.controller, 'rec-drag'));

await controller.evaluate(() => document.querySelector('#controller-pad-mode [data-padmode="fx"]').click());
const fxBefore = { host: await metrics(host), controller: await metrics(controller) };
const fxMoves = await drag(controller, PHASE_MS, DRAG_HZ);
const fxAfter = { host: await metrics(host), controller: await metrics(controller) };
report.dispatchedFxMoves = fxMoves;
report.phases.host.push(diff(fxBefore.host, fxAfter.host, 'fxpad'));
report.phases.controller.push(diff(fxBefore.controller, fxAfter.controller, 'fxpad'));

await controller.evaluate(() => {
  document.querySelector('#controller-pad-mode [data-padmode="notes"]').click();
  document.getElementById('controller-loop').click();
});
await host.evaluate(() => document.getElementById('host-notes-close').click());

report.hostTouchLogEntries = await host.$$eval('#host-log li', (nodes) => nodes.length);

writeFileSync(OUT, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
await hostBrowser.close();
await controllerBrowser.close();
```


## `scripts/jam-scenario.mjs` — 193 lines

```js
/**
 * Host + guest pass: splash closes, the guest follows the host key, chord
 * captions change with Y, an instrument reaches the host, and that guest's
 * loop records and clears.
 *
 * Reads the page with Runtime.evaluate strings. Passing a function
 * (callFunctionOn) stalls the host tab once Tone is running.
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const errors = [];

function watch(page, name) {
  page.on('pageerror', (error) => {
    errors.push(`${name} pageerror: ${error.message}`);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pollExpr(page, expression, { timeout = 20000, interval = 250 } = {}) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    last = await page.evaluate(expression);
    if (last?.ok) return last;
    await sleep(interval);
  }
  throw new Error(`timeout ${timeout}ms: ${JSON.stringify(last)}`);
}

async function clickSelector(page, selector) {
  const point = await page.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    element.scrollIntoView({ block: 'center', inline: 'nearest' });
    const rect = element.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  })()`);
  if (!point) throw new Error(`missing ${selector}`);
  await page.mouse.click(point.x, point.y);
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 20000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
});

try {
  const host = await browser.newPage();
  watch(host, 'host');
  await host.setViewport({ width: 1360, height: 860 });
  await host.goto(`${BASE}/?role=host`, { waitUntil: 'domcontentloaded' });
  // Wait for the host view to finish entering — resetScreen swaps the splash node during entry.
  await pollExpr(host, '({ ok: document.body.dataset.view === "host" && Boolean(globalThis.__jam) })');
  await host.click('#splash-start');
  const boot = await pollExpr(host, `(() => {
    const splash = document.getElementById('audio-splash');
    const phase = splash ? splash.dataset.phase : '';
    const hidden = Boolean(splash && splash.hidden);
    const error = document.getElementById('splash-error')?.textContent || '';
    return { ok: hidden || phase === 'error' || phase === 'warn', phase, hidden, error };
  })()`, { timeout: 25000 });
  if (boot.phase === 'error') throw new Error(`splash error: ${boot.error}`);
  if (!boot.hidden) {
    await clickSelector(host, '#splash-continue');
    await pollExpr(host, '({ ok: document.getElementById("audio-splash").hidden })');
  }

  const hostReady = await host.evaluate(`(() => {
    const loop = document.getElementById('btn-loop').getBoundingClientRect();
    return {
      harmony: window.__jam.harmony,
      locked: document.getElementById('host-pad').classList.contains('is-locked'),
      loopHeight: loop.height,
      scrollX: document.documentElement.scrollWidth - window.innerWidth,
    };
  })()`);
  if (!hostReady.harmony.audioReady || hostReady.locked) throw new Error(`host not ready ${JSON.stringify(hostReady)}`);
  if (hostReady.loopHeight < 44) throw new Error(`loop button clipped ${JSON.stringify(hostReady)}`);
  if (hostReady.scrollX > 1) throw new Error(`horizontal scroll ${JSON.stringify(hostReady)}`);

  const code = await host.evaluate('window.__jam.code');
  const guest = await browser.newPage();
  watch(guest, 'guest');
  await guest.setViewport({ width: 390, height: 844 });
  await guest.goto(`${BASE}/?role=controller&code=${code}`, { waitUntil: 'domcontentloaded' });
  await pollExpr(guest, '({ ok: document.getElementById("controller-splash").hidden })');

  const controls = await guest.evaluate(`(() => ({
    key: document.getElementById('controller-key').textContent,
    roots: document.querySelectorAll('#controller-screen [data-root]').length,
    scales: document.querySelectorAll('#controller-screen [data-scale]').length,
    padHeight: document.getElementById('pad').getBoundingClientRect().height,
  }))()`);
  if (controls.key !== 'C · Major') throw new Error(`guest key ${controls.key}`);
  if (controls.roots || controls.scales) throw new Error(`guest still has harmony controls ${JSON.stringify(controls)}`);
  if (controls.padHeight < 140) throw new Error(`guest pad too short ${controls.padHeight}`);

  await clickSelector(host, '#harmony-row [data-scale="minor"]');
  await pollExpr(guest, '({ ok: document.getElementById("controller-key").textContent.includes("Minor") })');
  await clickSelector(host, '#harmony-row [data-scale="major"]');
  await pollExpr(guest, '({ ok: document.getElementById("controller-key").textContent === "C · Major" })');

  await clickSelector(guest, '#controller-screen [data-mode="chords"]');
  await pollExpr(guest, '({ ok: !document.getElementById("controller-y-zones").hidden })');

  const box = await guest.evaluate(`(() => {
    const rect = document.getElementById('pad').getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  })()`);

  async function hold(musicalX, musicalY) {
    const x = box.x + box.width * musicalX;
    const y = box.y + box.height * (1 - musicalY);
    await guest.mouse.move(x, y);
    await guest.mouse.down();
    const seen = await pollExpr(
      guest,
      '(() => { const label = document.getElementById("controller-harmony-label").textContent; return { ok: label !== "\\u2014" && label !== "—", label }; })()',
      { timeout: 4000 },
    );
    const expected = JSON.stringify(seen.label);
    await pollExpr(
      host,
      `(() => { const label = window.__jam.label; return { ok: label === ${expected}, label }; })()`,
      { timeout: 4000 },
    );
    await guest.mouse.up();
    return seen.label;
  }

  const low = await hold(0.03, 0.06);
  const high = await hold(0.03, 0.94);
  if (low !== 'C Maj') throw new Error(`low Y label ${low}`);
  if (high !== 'Cmaj9') throw new Error(`high Y label ${high}`);

  await clickSelector(guest, '#controller-instruments [data-instrument="bass"]');
  await pollExpr(
    host,
    '(() => ({ ok: window.__jam.lastRemote?.instrument === "bass", remote: window.__jam.lastRemote }))()',
    { timeout: 5000 },
  );

  // The host mirrors a caption only while its selected instrument matches the
  // guest's (sameInstrument gate in soundTouch), so follow the guest to bass
  // and the label check below stays end-to-end.
  await clickSelector(host, '#instrument-row [data-instrument="bass"]');
  await pollExpr(
    host,
    '({ ok: document.querySelector(\'#instrument-row [data-instrument="bass"]\').classList.contains("is-on") })',
    { timeout: 5000 },
  );

  await clickSelector(guest, '#controller-loop');
  await pollExpr(
    host,
    '(() => ({ ok: window.__jam.lastRemote?.recording === true, remote: window.__jam.lastRemote }))()',
    { timeout: 5000 },
  );
  const peerId = JSON.stringify(await host.evaluate('window.__jam.lastRemote.peerId'));
  await hold(0.2, 0.4);
  const recordedState = await pollExpr(
    host,
    `(() => { const length = window.__jam.loopFor(${peerId})?.length ?? 0; return { ok: length > 0, length }; })()`,
    { timeout: 4000 },
  );
  await clickSelector(guest, '#controller-loop-clear');
  await pollExpr(
    host,
    `(() => { const length = window.__jam.loopFor(${peerId})?.length ?? 0; return { ok: length === 0, length }; })()`,
    { timeout: 4000 },
  );

  const serious = errors.filter((line) => /pageerror|TypeError|ReferenceError|is not a function|NotSupported|InvalidState/i.test(line));
  if (serious.length) throw new Error(serious.join('\n'));

  console.log(JSON.stringify({
    ok: true,
    base: BASE,
    code,
    low,
    high,
    recorded: recordedState.length,
    notes: errors,
  }, null, 2));
} finally {
  await browser.close();
}
```


## `scripts/auto-bass-check.mjs` — 266 lines

```js
/**
 * Pure checks for the algorithmic bass composer: chord detection from the
 * mixed pitch classes of every instrument, chord SPANS across folded
 * recorder loops (a chord change mid-bar is heard, not just per bar), and
 * the generated line — one deterministic roll of real loop notes,
 * diatonic, in register, voiced per span's chord with a root hit planted
 * exactly on every chord boundary.
 */
import assert from 'node:assert/strict';

import { chordAtStep, degreeForMidi, detectChord, generateBassLine, loopChordSpans } from '../src/audio/auto-bass.js';
import { midiInScale, noteNameToMidi, scaleDegreeToMidi } from '../src/audio/synth.js';

const pc = (midi) => ((midi % 12) + 12) % 12;

/* ---------- detectChord ---------- */

const pcs = (...midis) => new Map(midis.map((m) => [pc(m), 1]));

assert.equal(detectChord(new Map()), null, 'silence detects no chord');

// A lone C major triad reads as C.
assert.equal(detectChord(pcs(60, 64, 67))?.rootPc, 0);
assert.equal(detectChord(pcs(60, 64, 67))?.name, 'C Maj');

// A minor triad under the same key reads as Am.
assert.equal(detectChord(pcs(57, 60, 64))?.rootPc, 9);

// Dm7 — four tones, minor seventh.
const dm7 = detectChord(pcs(50, 53, 57, 60));
assert.equal(dm7?.rootPc, 2);
assert.equal(dm7?.name, 'Dm7');

// {C E G A} is honestly ambiguous: C6 vs Am7. A chord-gesture hint decides.
const ambiguous = pcs(60, 64, 67, 69);
assert.equal(detectChord(ambiguous, new Map([[9, 2]]))?.rootPc, 9);
assert.equal(detectChord(ambiguous, new Map([[0, 2]]))?.rootPc, 0);

// Melody over a chord: C triad + a held D — detection still finds C, D is outside weight.
assert.equal(detectChord(pcs(60, 64, 67, 62))?.rootPc, 0);

/* ---------- loopChordSpans ---------- */

const note = (over) => ({ voiceId: 'v', instrument: 'pad', mode: 'single', step: 0, endStep: 8, ...over });
const chordMidis = (rootMidi) => [rootMidi, rootMidi + 4, rootMidi + 7];
const at = (spans, step) => chordAtStep(spans, step);

// Silence in, tonic out — one span covers the whole loop.
{
  const spans = loopChordSpans([], { steps: 32, root: 'C', scale: 'major' });
  assert.equal(spans.length, 1);
  assert.equal(spans[0].chord.rootPc, 0, 'empty loop falls back to the session tonic');
  assert.equal(spans[0].to, 32, 'the tonic span must cover the whole loop');
}

// A C triad held through bar 0; the rest of the loop is empty and inherits it.
{
  const notes = chordMidis(60).map((midi, i) => note({ voiceId: `n${i}`, midi, step: 0, endStep: 16 }));
  const spans = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major' });
  assert.equal(at(spans, 0).rootPc, 0);
  assert.equal(at(spans, 24).rootPc, 0, 'silence inherits the previous chord');
}

// Different chord per bar: C in bar 0, F in bar 1.
{
  const notes = [
    ...chordMidis(60).map((midi, i) => note({ voiceId: `a${i}`, midi, step: 0, endStep: 15 })),
    ...chordMidis(65).map((midi, i) => note({ voiceId: `b${i}`, midi, step: 16, endStep: 31 })),
  ];
  const spans = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major' });
  assert.equal(at(spans, 4).rootPc, 0);
  assert.equal(at(spans, 20).rootPc, 5, 'bar 2 must hear the F triad');
}

// A chord change INSIDE a bar: C for 8 steps, then F for 8 — the boundary
// lands at step 8, not a bar line.
{
  const notes = [
    ...chordMidis(60).map((midi, i) => note({ voiceId: `a${i}`, midi, step: 0, endStep: 7 })),
    ...chordMidis(65).map((midi, i) => note({ voiceId: `b${i}`, midi, step: 8, endStep: 31 })),
  ];
  const spans = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major' });
  const boundary = spans.find((s) => s.from === 8);
  assert.ok(boundary, 'a mid-bar change must open its own span');
  assert.equal(boundary.chord.rootPc, 5, 'the second half-bar is F');
  assert.equal(at(spans, 4).rootPc, 0, 'the first half-bar stays C');
  assert.equal(spans[0].from, 0);
  assert.equal(spans.at(-1).to, 32, 'spans tile the whole loop');
}

// An off-grid change: chord held steps 6..13 between long Cs — the span
// boundary still lands where the harmony actually moves.
{
  const notes = [
    ...chordMidis(60).map((midi, i) => note({ voiceId: `a${i}`, midi, step: 0, endStep: 5 })),
    ...chordMidis(65).map((midi, i) => note({ voiceId: `b${i}`, midi, step: 6, endStep: 13 })),
    ...chordMidis(60).map((midi, i) => note({ voiceId: `c${i}`, midi, step: 14, endStep: 31 })),
  ];
  const spans = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major' });
  const names = [];
  for (const s of spans) if (names.at(-1) !== s.chord.name) names.push(s.chord.name);
  assert.deepEqual(names.slice(0, 3), ['C Maj', 'F Maj', 'C Maj'], `expected C→F→C, got ${names}`);
  assert.ok(spans[1].from >= 3 && spans[1].from <= 8, `the F span opens near its real start, got ${spans[1].from}`);
}

// Bass never feeds the detector — it is the answer, not the question.
{
  const notes = [note({ instrument: 'bass', midi: 41, step: 0, endStep: 16 })];
  const spans = loopChordSpans([{ notes, steps: 16 }], { steps: 16, root: 'C', scale: 'major' });
  assert.equal(at(spans, 8).rootPc, 0, 'a lone bass note must not drag the harmony to F');
}

// A guest's 1-bar loop folds onto both bars of the host's 2-bar grid.
{
  const notes = chordMidis(65).map((midi, i) => note({ voiceId: `g${i}`, midi, step: 0, endStep: 16 }));
  const spans = loopChordSpans([{ notes, steps: 16 }], { steps: 32, root: 'C', scale: 'major' });
  assert.equal(at(spans, 4).rootPc, 5);
  assert.equal(at(spans, 24).rootPc, 5, 'the guest bar must fold onto host bar 2');
}

// A held chord right now claims the transport's bar even with an empty loop.
{
  const live = [{ id: 'host:1', instrument: 'pad', midis: chordMidis(60), rootMidi: 60, degree: 0, group: null }];
  const spans = loopChordSpans([], { steps: 32, root: 'C', scale: 'major', live, atStep: 20 });
  assert.equal(at(spans, 24).rootPc, 0, 'the held chord owns the current bar');
  assert.equal(at(spans, 4).rootPc, 0, 'earlier silence inherits backwards');
}

// A recorded chord group names its root through the lowest degree member.
{
  const notes = [0, 2, 4].map((degree, i) => note({ voiceId: `c${i}`, degree, group: 'ch:1', step: 0, endStep: 16 }));
  const spans = loopChordSpans([{ notes, steps: 16 }], { steps: 16, root: 'C', scale: 'major' });
  assert.equal(at(spans, 8).rootPc, 0);
}

/* ---------- degreeForMidi ---------- */

assert.equal(degreeForMidi(24, 'C', 1, 'major'), 0);
assert.equal(degreeForMidi(36, 'C', 1, 'major'), 7);
assert.equal(degreeForMidi(26, 'C', 1, 'major'), 1);
assert.equal(degreeForMidi(31, 'C', 1, 'minor'), 4);

/* ---------- generateBassLine ---------- */

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const midiOf = (event, root = 'C', octave = 1, scale = 'major') =>
  scaleDegreeToMidi(noteNameToMidi(root, octave), scale, event.degree);

// One roll over a C-major loop: real grid notes, diatonic, in bass register.
{
  const spans = loopChordSpans(
    [{ notes: chordMidis(60).map((midi, i) => note({ voiceId: `n${i}`, midi, step: 0, endStep: 32 })), steps: 32 }],
    { steps: 32, root: 'C', scale: 'major' },
  );
  const line = generateBassLine({ bars: 2, spans, bassHome: () => 24, root: 'C', scale: 'major', rng: mulberry32(7) });
  assert.ok(line.length >= 8, `expected a moving line, got ${line.length} notes`);
  assert.ok(line.every((e) => Number.isInteger(e.step) && e.step >= 0 && e.step < 32));
  assert.ok(line.every((e) => e.duration >= 1), 'zero-length note written');
  assert.ok(line.every((e) => e.x >= 0.04 && e.x <= 0.96), 'x out of pad range');
  const midis = line.map((e) => midiOf(e));
  assert.ok(midis.every((m) => midiInScale(m, 'C', 'major')), `out-of-scale midi in ${midis}`);
  assert.ok(midis.every((m) => m >= 19 && m <= 60), `register breached: ${midis}`);
  assert.equal(pc(midis[0]), 0, 'the line must anchor the chord root on beat 1');
  // One groove repeated: both bars share the same rhythm mask.
  const bar0 = new Set(line.filter((e) => e.step < 16).map((e) => e.step));
  const bar1 = new Set(line.filter((e) => e.step >= 16).map((e) => e.step - 16));
  assert.deepEqual([...bar1].sort(), [...bar0].sort(), 'the groove must repeat, not wander');
}

// The same roll twice is identical — the random is thrown once, then fixed.
{
  const a = generateBassLine({ bars: 2, spans: [], root: 'C', scale: 'major', rng: mulberry32(11) });
  const b = generateBassLine({ bars: 2, spans: [], root: 'C', scale: 'major', rng: mulberry32(11) });
  assert.deepEqual(a, b, 'same seed must give the same line');
}

// Re-voicing: bar 2's F chord gets an F where bar 1 had a C.
{
  const notes = [
    ...chordMidis(60).map((midi, i) => note({ voiceId: `a${i}`, midi, step: 0, endStep: 15 })),
    ...chordMidis(65).map((midi, i) => note({ voiceId: `b${i}`, midi, step: 16, endStep: 31 })),
  ];
  const spans = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major' });
  const line = generateBassLine({ bars: 2, spans, bassHome: () => 24, root: 'C', scale: 'major', rng: mulberry32(3) });
  const at16 = line.find((e) => e.step === 16);
  assert.ok(at16, 'bar 2 needs its beat-1 note');
  assert.equal(pc(midiOf(at16)), 5, `bar 2 should voice F, got pc ${pc(midiOf(at16))}`);
}

// Chord changes drive the rhythm: a mid-bar turn to F at step 8 plants a
// root hit exactly there — the bass marks the change, the groove rides on.
{
  const notes = [
    ...chordMidis(60).map((midi, i) => note({ voiceId: `a${i}`, midi, step: 0, endStep: 7 })),
    ...chordMidis(65).map((midi, i) => note({ voiceId: `b${i}`, midi, step: 8, endStep: 31 })),
  ];
  const spans = loopChordSpans([{ notes, steps: 32 }], { steps: 32, root: 'C', scale: 'major' });
  for (const seed of [1, 3, 7, 21, 55]) {
    const line = generateBassLine({ bars: 2, spans, bassHome: () => 24, root: 'C', scale: 'major', rng: mulberry32(seed) });
    const hit = line.find((e) => e.step === 8);
    assert.ok(hit, `seed ${seed}: no hit on the step-8 chord change`);
    assert.equal(pc(midiOf(hit)), 5, `seed ${seed}: the boundary hit must be the new root F`);
  }
}

// Deep pass — approach notes must land a scale-step beside the NEXT hit,
// no strip may ring past the following attack, and the floor is C1.
{
  const midisInScale = (m) => midiInScale(m, 'C', 'major');
  for (const seed of [1, 2, 3, 4, 5, 9, 17, 42, 77, 123]) {
    const spans = loopChordSpans(
      [
        {
          notes: [
            ...chordMidis(60).map((midi, i) => note({ voiceId: `a${i}`, midi, step: 0, endStep: 15 })),
            ...[62, 65, 69].map((midi, i) => note({ voiceId: `b${i}`, midi, step: 16, endStep: 31 })),
          ],
          steps: 32,
        },
      ],
      { steps: 32, root: 'C', scale: 'major' },
    );
    const line = generateBassLine({ bars: 2, spans, bassHome: () => 24, root: 'C', scale: 'major', rng: mulberry32(seed) });
    const midis = line.map((e) => midiOf(e));
    assert.ok(midis.every((m) => m >= 24), `seed ${seed}: note below C1 in ${midis}`);
    assert.ok(midis.every(midisInScale), `seed ${seed}: chromatic note in ${midis}`);
    for (let i = 0; i < line.length; i += 1) {
      const next = line[i + 1];
      if (next) assert.ok(line[i].step + line[i].duration <= next.step, `seed ${seed}: note ${i} overlaps the next hit`);
    }
    // Beat 1 of each bar voices that bar's chord root.
    assert.equal(pc(midis[line.findIndex((e) => e.step === 0)]), at(spans, 0).rootPc, `seed ${seed}: bar 1 root`);
    assert.equal(pc(midis[line.findIndex((e) => e.step === 16)]), at(spans, 16).rootPc, `seed ${seed}: bar 2 root`);
    // An odd-16th note is only ever an approach: it must sit a scale step
    // beside the hit it leads into.
    for (let i = 0; i < line.length - 1; i += 1) {
      if (line[i].step % 2 === 0) continue;
      const gap = Math.abs(midis[i + 1] - midis[i]);
      assert.ok(gap >= 1 && gap <= 2, `seed ${seed}: approach at step ${line[i].step} jumps ${gap} semitones`);
    }
  }
}

// Minor key: generated notes stay inside C minor.
{
  const spans = loopChordSpans(
    [{ notes: [60, 63, 67].map((midi, i) => note({ voiceId: `m${i}`, midi, step: 0, endStep: 32 })), steps: 32 }],
    { steps: 32, root: 'C', scale: 'minor' },
  );
  const line = generateBassLine({ bars: 2, spans, bassHome: () => 24, root: 'C', scale: 'minor', rng: mulberry32(5) });
  const midis = line.map((e) => scaleDegreeToMidi(noteNameToMidi('C', 1), 'minor', e.degree));
  assert.ok(midis.length > 0);
  assert.ok(midis.every((m) => midiInScale(m, 'C', 'minor')), `out-of-scale midi in ${midis}`);
}

console.log('auto-bass-check: all good');
```


## `scripts/probe-auto-bass.mjs` — 116 lines

```js
/**
 * Auto-bass smoke probe (puppeteer):
 *  1. Host boots, audio starts, tapping Auto starts the transport and writes
 *     real bass notes into the host loop (visible via notes() like any strip).
 *  2. Holding an F chord and tapping again re-rolls: the caption names the
 *     detected chord and the whole old line is swapped out.
 *  3. Auto notes delete like a musician's own — removeNote drops the count.
 */
import puppeteer from 'puppeteer-core';

const BASE = process.argv[2] ?? 'http://127.0.0.1:43117';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const errors = [];

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 40000,
  args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
});

try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${BASE}/?role=host&lite=0`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => globalThis.__jam !== undefined, { timeout: 20000 });

  // Start audio through the real gesture path.
  await page.click('#splash-start');
  await page.waitForFunction(() => globalThis.__jam?.audio?.engine?.started === true, { timeout: 20000 });

  // First roll: notes land in the host loop and the transport runs.
  await page.click('#btn-auto-bass');
  await sleep(300);
  const rolled = await page.evaluate(`({
    running: globalThis.__jam.audio.engine.transportRunning,
    bass: globalThis.__jam.loopFor('host').notes().filter((n) => n.instrument === 'bass'),
  })`);
  const placed = rolled.bass.every((n) => String(n.voiceId).startsWith('placed:host:'));
  if (!rolled.running || rolled.bass.length < 4 || !placed) {
    throw new Error(`auto bass did not write a line: ${JSON.stringify(rolled)}`);
  }
  console.log(`first roll wrote ${rolled.bass.length} bass notes`);

  // Wait a moment and confirm loop playback actually sounds them.
  const sounding = await page.evaluate(
    `new Promise((resolve) => setTimeout(() => {
      const rows = globalThis.__jam.audio.synth.soundingNotes();
      resolve(rows.filter((r) => r.instrument === 'bass' && String(r.id).startsWith('loop:')).length);
    }, 1500))`,
  );
  if (sounding < 1) throw new Error('rolled notes never sounded through the loop voice');

  // Second tap = re-roll: the old take leaves, a fresh one lands.
  await page.click('#btn-auto-bass');
  await sleep(300);
  const rerolled = await page.evaluate(`({
    bass: globalThis.__jam.loopFor('host').notes().filter((n) => n.instrument === 'bass'),
  })`);
  const oldIds = new Set(rolled.bass.map((n) => n.voiceId));
  if (!rerolled.bass.length || rerolled.bass.some((n) => oldIds.has(n.voiceId))) {
    throw new Error(`re-roll kept stale notes: ${JSON.stringify(rerolled)}`);
  }
  console.log('re-roll swapped the whole line');

  // Hold an F chord — the next roll must name it in the caption.
  await page.evaluate(`globalThis.__jam.audio.synth.attack({ id: 'probe:chord', midi: 65, mode: 'chords', instrument: 'pad', x: 0.29, y: 0.5 })`);
  await sleep(200);
  await page.click('#btn-auto-bass');
  await sleep(300);
  const named = await page.evaluate(`globalThis.__jam.label`);
  if (!/F/.test(named)) throw new Error(`held chord not detected, label: ${named}`);
  console.log(`held chord detected: ${named}`);
  await page.evaluate(`globalThis.__jam.audio.synth.release('probe:chord')`);

  // The written notes delete exactly like a musician's own strips.
  const deleted = await page.evaluate(`(() => {
    const rec = globalThis.__jam.loopFor('host');
    const before = rec.notes().filter((n) => n.instrument === 'bass');
    rec.removeNote(before[0].voiceId);
    const after = rec.notes().filter((n) => n.instrument === 'bass');
    return { before: before.length, after: after.length };
  })()`);
  if (deleted.after !== deleted.before - 1) throw new Error(`note did not delete: ${JSON.stringify(deleted)}`);
  console.log('auto notes delete like normal notes');

  // The roll shows the written strips, and the scrollbar overlay's zoom
  // hook actually squeezes the rows.
  await page.click('#btn-notes');
  await sleep(400);
  const roll = await page.evaluate(`(() => {
    const tape = document.getElementById('host-note-tape');
    const before = tape.__rowPx;
    const applied = tape.__onZoomY?.(16);
    return {
      strips: tape.querySelectorAll('.roll__note').length,
      rail: Boolean(tape.querySelector('.roll__vscroll')),
      before,
      applied,
      after: tape.__rowPx,
      thinRows: tape.querySelector('.roll__row')?.style.height,
    };
  })()`);
  if (!roll.rail) throw new Error('no vscroll overlay in the roll');
  if (roll.applied !== 16 || roll.after !== 16 || roll.thinRows !== '16px') {
    throw new Error(`row zoom did not apply: ${JSON.stringify(roll)}`);
  }
  if (roll.strips < 1) throw new Error('rolled strips never rendered');
  console.log(`roll renders ${roll.strips} strips; row zoom 28→16 works`);

  if (errors.length) throw new Error(errors.join(' | '));
  console.log('probe-auto-bass: all good');
} finally {
  await browser.close();
}
```
