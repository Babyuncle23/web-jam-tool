import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import compression from 'compression';
import express from 'express';
import { Server } from 'socket.io';

import { CONTINUOUS_CONTROL_KEYS, ROUTING_FIELDS, tailSlot } from '../src/network/control-slot.js';
import { decodeSession, encodeSession } from '../src/state/session-codec.js';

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
/* Stateless .doggo.json download: the client posts {name, payload}; the
   payload is validated through the session codec and re-emitted canonically
   so the body always carries a proper v1 doc. Nothing is written to disk —
   the response is an attachment so mobile browsers download instead of
   previewing. Works on insecure LAN pages where navigator.share/clipboard
   do not exist. */
const JAM_DOWNLOAD_MAX = 512 * 1024;
app.post('/api/download', express.urlencoded({ extended: false, limit: '600kb' }), (req, res) => {
  const payload = typeof req.body?.payload === 'string' ? req.body.payload : '';
  if (!payload || payload.length > JAM_DOWNLOAD_MAX) return res.status(413).send('jam payload too large');
  let canonical;
  try {
    canonical = encodeSession(decodeSession(payload));
  } catch {
    return res.status(400).send('not a DoggoJam session');
  }
  let name =
    String(req.body?.name || 'jam')
      .normalize('NFKD')
      .replace(/[^\w. -]+/g, '')
      .trim()
      .slice(0, 80) || 'jam';
  if (!name.endsWith('.doggo.json')) name += '.doggo.json';
  res
    .set({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${name}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    })
    .send(JSON.stringify(canonical));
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
// Nagle would otherwise hold small ws frames up to ~40 ms waiting for a full
// segment — a filter sweep does not have that budget on WAN/mobile links.
// Loopback is already sub-ms; this only helps real networks. The listener
// covers the ws upgrade too (same TCP socket), so attach before io does.
server.on('connection', (sock) => sock.setNoDelay(true));
// Compression per websocket frame costs more CPU than it saves on these tiny
// real-time payloads — keep it for HTTP (express compression above) only.
const io = new Server(server, {
  cors: { origin: process.env.CLIENT_ORIGIN || true },
  perMessageDeflate: false,
});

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

/** Newest packet per slot that hit a busy transport — on 'drain' the newest
   goes out reliably, so the last frame of a gesture is never left stale. */
const volatileTails = new Map();

/**
 * Volatile relay with a reliable tail. A live packet goes out while the
 * target's transport is writable; while the conn is busy only the newest
 * payload per slot is kept and delivered on 'drain'. Same drop profile as
 * io.volatile under load — but a drag's final frame always lands (engine.io
 * discards volatile packets outright whenever transport.writable is false,
 * which left the host with a stale value after the finger stopped moving).
 */
function emitVolatile(socketId, event, payload, senderId = '') {
  const conn = io.of('/').sockets.get(socketId)?.client?.conn;
  if (!conn || conn.readyState !== 'open') return;
  if (conn.transport?.writable !== false) {
    io.to(socketId).emit(event, payload);
    return;
  }
  const slot = `${socketId}:${event}:${senderId}:${tailSlot(payload)}`;
  let tail = volatileTails.get(slot);
  if (!tail) {
    tail = { armed: false, payload: null, target: socketId, sender: senderId };
    volatileTails.set(slot, tail);
  }
  tail.payload = payload;
  if (tail.armed) return;
  tail.armed = true;
  conn.transport.once('drain', () => {
    tail.armed = false;
    if (volatileTails.delete(slot)) io.to(socketId).emit(event, tail.payload);
  });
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
    const outgoing = {
      ...payload,
      peerId: socket.id,
      name: socket.data.name,
      serverTime: Date.now(),
    };
    // Only 'move' is loss-tolerant — a dropped down/up would desync a take.
    if (payload?.type === 'move') emitVolatile(session.hostId, 'controller:touch', outgoing, socket.id);
    else io.to(session.hostId).emit('controller:touch', outgoing);
  });

  socket.on('controller:control', (payload) => {
    const code = socket.data.code;
    if (!code || socket.data.role !== 'controller') return;
    const session = sessions.get(code);
    if (!session) return;
    // Volatile only when EVERY key is a continuous drag value — discrete
    // controls (notes, undo, syncRequest, ...) must never be dropped.
    // Routing/stamp fields (lagMs, clientStep, clientTime, ...) ride along
    // on every packet without changing the classification.
    const keys = payload && typeof payload === 'object' ? Object.keys(payload) : [];
    const volatile =
      keys.length > 0 && keys.every((key) => CONTINUOUS_CONTROL_KEYS.has(key) || ROUTING_FIELDS.has(key));
    const outgoing = {
      ...payload,
      peerId: socket.id,
      name: socket.data.name,
    };
    if (volatile) emitVolatile(session.hostId, 'controller:control', outgoing, socket.id);
    else {
      // A reliable control supersedes a still-queued volatile tail in the same
      // slot — drop it now or the stale preview could land after its commit.
      volatileTails.delete(`${session.hostId}:controller:control:${socket.id}:${tailSlot(payload)}`);
      io.to(session.hostId).emit('controller:control', outgoing);
    }
  });

  /* The guest's one-way-latency probe: bounced through the host so the
     measured RTT is the true guest→server→host→server→guest path — the
     same hops touches and pulses ride. Volatile both ways. */
  socket.on('controller:ping', (payload) => {
    const code = socket.data.code;
    if (!code || socket.data.role !== 'controller') return;
    const session = sessions.get(code);
    if (!session) return;
    io.to(session.hostId).emit('controller:ping', { t0: Number(payload?.t0) || 0, peerId: socket.id });
  });

  socket.on('host:pong', (payload) => {
    const code = socket.data.code;
    if (!code || socket.data.role !== 'host') return;
    const target = String(payload?.peerId || '');
    const session = sessions.get(code);
    if (!session || !session.controllers.has(target)) return;
    io.to(target).emit('host:pong', { t0: Number(payload?.t0) || 0 });
  });

  socket.on('host:pulse', (payload) => {
    const code = socket.data.code;
    if (!code || socket.data.role !== 'host') return;
    const tick = { step: Number(payload?.step) || 0, running: Boolean(payload?.running) };
    const bpm = Number(payload?.bpm);
    if (Number.isFinite(bpm)) tick.bpm = bpm;
    // The transport's real rate — bpm is the DISPLAY tempo (preview drags),
    // guests must pace their clocks by what the transport actually runs.
    const rate = Number(payload?.rate);
    if (Number.isFinite(rate)) tick.rate = rate;
    // Live ticks may be dropped; boundary ticks (start/stop/bpm change/join)
    // are flagged reliable by the host and must ride the ordered channel.
    // Guests also read the flag: a reliable tick always snaps the playhead,
    // even when it lands one step behind local extrapolation.
    const reliable = payload?.reliable === true;
    if (reliable) {
      tick.reliable = true;
      socket.to(room(code)).emit('host:pulse', tick);
      return;
    }
    const name = room(code);
    for (const member of io.of('/').sockets.values()) {
      if (member.id !== socket.id && member.rooms.has(name)) {
        emitVolatile(member.id, 'host:pulse', tick, socket.id);
      }
    }
  });

  socket.on('host:state', (payload) => {
    const code = socket.data.code;
    if (!code || socket.data.role !== 'host') return;
    socket.to(room(code)).emit('host:state', payload);
  });

  socket.on('disconnect', () => {
    for (const [key, tail] of volatileTails) {
      if (tail.target === socket.id || tail.sender === socket.id) volatileTails.delete(key);
    }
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
