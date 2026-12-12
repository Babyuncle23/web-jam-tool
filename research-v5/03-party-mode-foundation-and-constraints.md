# 03 — Party-mode foundation & constraints

Snapshot of `origin/main` @ `9c6cb17`. The host/guest architecture, the
wire protocol, guest Cue mode, Lite mode, and the persistence codec —
i.e. everything a "party mode" would have to live inside.

## 1. Roles & entry (`index.html`, `src/main.js`)

- **Host** owns the entire audio graph and plays on the same XY pad as
  guests; **guests** are phones running a `locked` TouchPad that sends
  normalized `x,y` coordinates and control messages. No apps — browser +
  shared network.
- Role screen verbatim: Host card = "Join as Host" / "Laptop or tablet
  with speakers: drum machine, synth, effects, and guest touches." /
  `Open host` button + **Lite** checkbox ("auto-checked when the hardware
  looks small"); Controller card = "Join as Controller" / 4-char join
  form. Three hidden dynamic cards (`role-shared`, `role-resume`,
  `role-jams`) + Install/share QR + AI-disclosure sheet.
- Entry URLs: `/?role=host`, `/?role=host&lite=1`,
  `/?role=controller&code=XXXX`, `#jam=v1.<payload>` deep links.
- `main.js` lazy-loads: Tone.js 15.0.4 (~1.5 MB UMD, host only),
  socket.io client (fallback from the hosted backend), then the view
  module. Screens are cloned pristine on every entry (`resetScreen`) so
  listeners can't double-attach; `entryToken` cancels stale async entries.
- Back-out requires a 700 ms hold or double-tap (`data-action="back"`) —
  leaving kills the host's room.

## 2. Transport & session model (`server/server.js`, `src/network/socket.js`)

- Express + Socket.io. Sessions live in an **ephemeral in-memory Map** —
  no DB, no persistence, restart wipes rooms.
- `MAX_CONNECTIONS` env, **default 10** sockets; when full the client
  shows a "Server is full" overlay and retries until a slot frees.
- Room code: 4 chars, `[A-Z2-9]` (ambiguous chars excluded).
- Endpoints: `/api/lan` (LAN IP for the invite QR), `/api/download`
  (stateless `.doggo.json` re-emit through the codec, 512 KB cap), static
  whitelist (`/`, `index.html`, `style.css`, `manifest.json`, `sw.js`,
  `/src/*`, `/icons/*`, `/samples/*`), gzip via `compression`.
- `socketServerUrl()`: local/LAN origins → same origin; the GitHub Pages
  static deployment → `PUBLIC_BACKEND_URL =
  https://web-jam-tool.onrender.com` (Render free tier → cold starts are a
  real UX constraint; the role screen's retry path exists for this).
- `setNoDelay` on sockets; volatile emits for high-frequency traffic
  (touch move, continuous control, pulse) — lost frames are acceptable.
- Budgets: `CONTROL_THROTTLE_MS = 25`, `REQUEST_BUDGET_MS = 75000`.

### State sync

- Host merges every change into `#shared` state; `host:state` emits
  carry **only the patch** (continuous-control mirrors debounced ~90 ms),
  full snapshot via `broadcastSnapshot` for late joiners.
- Guest continuous controls (`masterFx, effect, level, octave, drumPitch,
  sampleTune, bpmPreview` — `CONTINUOUS_CONTROL_KEYS`) are coalesced per
  control target, ≥ ~50 ms apart, volatile emit, last value always wins.
  Discrete controls (`drumSet`, loop ops, history, transport, presets,
  `masterHold`) stay reliable.
- `pulseNow` emits boundary ticks guests use for step highlighting — and
  for the hear-loop clock below.

## 3. Persistence codec (`src/state/session-codec.js`)

- `SESSION_VERSION = 1`; `encodeSession` → JSON doc; `encodeJamUrl` →
  `#jam=v1.<deflate-raw base64url>`. Caps: `PLAYERS_MAX 24`, 20k
  events/player & 80k total, JSON ≤ 512 KB, inflate ≤ 2 MB, b64url ≤
  350k chars.
- `jam-storage.js`: IndexedDB autosave + "My Jams" list; corrupt entries
  degrade to a visible error row with Delete.
- **Measured real sizes** (encodeSession JSON / `#jam=v1.` URL chars):
  - 2-bar loop, 8-note take, break-ish kit: **695 B / 398 chars**
  - 4-bar loop, 16-note take: **1209 B / 558 chars**
  - 2-bar busy, 40-note take: **2633 B / 909 chars**
  — share URLs stay SMS/QR-friendly for anything realistic; the 350k cap
  is effectively unreachable.

## 4. Lite mode (`src/audio/engine.js`, `effects.js`)

- Checkbox on the role card, auto-set by `detectLiteHost()`
  (`hardwareConcurrency ≤ 4 || deviceMemory ≤ 4`), `?lite=` overrides.
- Lite graph: **24 kHz** AudioContext (≈ half per-node cost),
  `renderSizeHint: 256` cascade for older engines, `lookAhead/updateInterval`
  0.06/0.025 vs 0.03/0.012, reduced pools (pad 8, organ 8, kalimba 5,
  synth 6), one osc per note (no fat stacks), instruments **dry** — no
  convolver/delay/chorus at all except the bass lowpass; drum bus baked
  (digest 01 §5); master bus loses 8-bit & Wah; compressor→limiter becomes
  a single DynamicsCompressor. Canvas capped at 1.5× DPR, cheapViz paint,
  pad moves throttled to ~21 Hz.
- **Soft-lite toggle**: on a full session the topbar `full/lite` pill
  mutes instrument FX + 8-bit/Wah in place (nodes stay built), drops
  polyphony, widens lookAheads — instant and reversible. On a native-lite
  session the pill is a static badge.
- **Auto-adaptation**: ~2 s underrun polling (`playbackStats()`); 2 bad
  windows → lookAheads widen (stage 1), 3rd → auto-lite (`lite · auto`
  pill, toast). Manual full-return disables auto for the session;
  `?autolite=0` kills it.
- Audio contexts are **parked** (`suspend()`), never closed — including
  Tone's default-context singletons (`Tone.Draw` bug history).

## 5. Guest Cue mode (`src/audio/cue-synth.js` + `controller.js`)

Private practice: local sound, nothing loud on the wire.

- Entry: `#cue-segment` Live/Cue toggle → first entry shows
  `#controller-cue-confirm` ("🎧 Private practice", "Start practice") →
  `enterCue()`. Chrome: cue-bar = "Private practice — only you hear this"
  + "Hear loop" + "Go Live"; pad gets a cue border; Rec/SMP/FX/masterFX
  become `is-blocked` and answer taps with a toast.
- `enterCue` order: stop recording → pad notes mode → release held
  fingers (over the LIVE channel so the room hears note-offs and the take
  closes) → *then* `cue.on = true` flips the wire off.
- `createCueSynth`: lazy AudioContext (only inside confirmed gestures;
  iOS `audioSession.type='playback'` set first), 12 pooled
  Osc→LP→Gain voices, `MASTER_GAIN 0.38`, `VOICE_GAIN 0.18`, 8 ms steal
  choke. Profiles: pad tri/950 LP, **bass tri/350 LP**, organ
  1+2+3-partial/6k, kalimba sine percussive, synth saw/1.8k.
- **Steal order**: free → oldest loop → oldest live — Hear-loop playback
  never cuts the player's fingers. Live attacks pitch-pin per finger
  (`cueFingers` map, same contract as live).
- **Hear loop**: `createCueClock` anchors (audioTime,step) from the last
  wire pulse's wall-clock arrival; `sync()` re-anchors past 0.12 s error,
  ±3% stepDur slew below; `due()` hands out steps in a 150 ms horizon on a
  50 ms interval. Sampler hits render as 1600/2400 Hz clicks (accent on
  bar lines). Loop gainMul 0.45 sits under fingers.
- Constraints enforced: Sampler & FX pad modes stay in Live (toast);
  recording auto-stops; guests who never enter Cue never build an
  AudioContext.

## 6. Constraint summary for a party-mode redesign

| Axis | Hard limit / behavior |
|---|---|
| Room size | 10 sockets default (`MAX_CONNECTIONS` env); codec supports 24 players |
| Session store | in-memory only — no accounts, no history, host IS the room |
| Wire | patch-only `host:state`; volatile lanes for move/control/pulse; 25–90 ms throttle windows |
| Payload | `#jam=` URLs measured 398–909 chars for realistic loops; caps far above |
| Guest CPU | zero Tone.js, zero AudioContext until Cue; 12-voice ceiling in Cue |
| Host CPU | Lite ladder (checkbox → soft toggle → auto) already grades degradation; drums always sample-driven |
| Clock | guests have no transport clock — only pulse ticks; hear-loop reconstructs phase from pulse arrival times |
| Persistence | IndexedDB autosave + serverless `#jam=` + `.doggo.json` — server never stores anything |
| Offline | synth fallbacks keep drums alive without CDN; Tone/socket.io CDNs are hard requirements for host |
