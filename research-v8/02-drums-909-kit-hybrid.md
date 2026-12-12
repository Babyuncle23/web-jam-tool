# 02 — Hybrid 909-kit drums + drum fixes

Research target: add a second drum kit (a "909-flavored" set) alongside the existing sample/synth pair, plus five discrete fixes: buffer cache, hat↔openhat mutual choke, TR-808 trademark cleanup, export plumbing (WAV/MP3/MIDI), session codec, and LAN `/samples/*` hosting.

## 1. Current drum architecture (verified)

`src/audio/drums.js` (~783 lines):

- **8 tracks**, split main/extra: `kick, snare, hat, clap` (main row) + `openhat, tom, cowbell, rimshot` (extra row). `TRACKS` is the canonical list; every consumer maps it.
- **Sample set**: `SAMPLE_URLS` (drums.js:~30-57) pulls jsDelivr `open-drums/tr-808/TR808WAV` — the Michael Fischer recording. `SAMPLE_LIBRARY.name` carries the attribution/trademark string.
- **Playback**: `#buffers[track]` (one decoded AudioBuffer per track), `#slots[track]` (a few `{gain, source}` slots for overlap/choke), `#sampleGains[track]` (per-track level). `#triggerSample(track, time)` (drums.js:696-722):
  - chokes **only same-track slots** (`for (const slot of slots) this.#chokeSlot(slot, when)`) then round-robins `this.#cursors[track]`;
  - `playbackRate = SAMPLE_RATE[track] * 2^(pitch/12)` — one global kit pitch knob shifts everything;
  - `source.start(when, 0, SAMPLE_DURATION[track])` — truncated per-track tails.
- **Synth fallback**: `#voices[track]` synthesized voices, `#hit` (736-747) falls back per-track when no buffer. `sampleState` reports `{mode: 'samples'|'mixed'|'synth', tracks:{id:'sample'|'synth'}}` → `describeSamples` paints `#drum-source`.
- **Grid cells**: `{on, division}` where division 3 = triplet (3 hits inside the 16th — `#tick` 749-759 slices `15/bpm` per step).
- **Presets**: `DRUM_PRESETS` = `four, break, offbeat, drill, dnb, jersey, trap, clear` (8 chips in `#host-drum-presets`); `tileCells` tiles a pattern across steps; `span` per preset.

`src/views/host.js`: `drumsPayload()` (774-792) serializes the grid as `'0'/'1'/'3'` char strings per track (`gridFmt:'str'`), pushed to guests via `socket.broadcastState({drums})`; `drumPushTimer` coalesces. `describeSamples` (3884-3894) → `#drum-source` pill shows `"drums: TR-808 samples"` — **the trademark string lives here, not just in SAMPLE_LIBRARY**.

`src/state/session-codec.js`: drums persist as sparse `[i+1]` lists — positive = on, negative = triplet; decodes '1'/'3' chars, bare numbers, and `{on,division}` objects (lines ~148-182, 320). `MIX_VOICE_IDS`/`TUPLE_INSTRUMENTS` define persistence domains (see 03 file for the full registry).

`src/audio/export-loop.js`: `DRUM_NOTES` GM map `{kick:36, snare:38, hat:42, clap:39, openhat:46, tom:45, cowbell:56, rimshot:37}`; `INSTRUMENT_CHANNEL` pad..synth → 0-4; PPQ 480; `buildLoopMidi` writes ch-10 drum hits; offline render reuses the real `TouchSynth`/`DrumMachine`/buses (`renderLoopAudio`, ~234: sampler via `includeSamples` flag only).

`server/server.js`: static whitelist `/src`, `/icons`, `/samples` via `express.static` — **nested paths already work**: `samples/909/kick.wav` is served at `/samples/909/kick.wav` on the LAN with zero server changes.

## 2. The five fixes — precise insertion points

### 2a. Buffer cache for multiple kits

Today `#buffers`/`#slots` are per-track single-buffer maps — a second kit means either swapping buffers on `#buffers[track]` (refetch + redecode on every toggle — bad) or a real cache.

Recommended shape:
- `KIT_DEFS = { 'tr808': { label:'808', urls: SAMPLE_URLS, rates: SAMPLE_RATE, durations: SAMPLE_DURATION, gains: SAMPLE_GAIN }, 'k909': {...} }`
- `#kitBuffers: Map<kitId, Map<trackId, AudioBuffer|null>>` — decode once per kit per track, keep resident (8 tracks × ~1 s × 2 kits ≈ 0.7 MB float — trivial).
- `#activeKit` field; `#triggerSample` reads `#kitBuffers.get(activeKit)`; synth fallback unchanged per track.
- Loading remains lazy + per-track `Promise` memoization (current code already fetches lazily — extend the memo key to `${kit}:${track}`).
- `sampleState` needs `{kit}` added so `describeSamples` can say which kit is live and guests see the choice (drums state already broadcasts — add `kit` to `drumsPayload`; session codec needs `drumKit` persisted, default 'tr808').

### 2b. hat ↔ openhat mutual choke

**Bug today:** closed `hat` does NOT choke a sounding `openhat` (and vice-versa) — `#triggerSample` only iterates `this.#slots[track]`. On a real kit they're one physical instrument (same cymbal); overlapping open+closed hats ring unnaturally.

Fix: a choke-group table `CHOKE_GROUPS = { hat:['openhat'], openhat:['hat'] }` — in `#triggerSample`, choke slots of the track AND its group partners (and symmetrically in `#hit`'s synth fallback: `openhat` voice must `triggerRelease` when `hat` fires — `#voices[other]` release on group hit). Mind the timing: choke at the same `when`, short fade (~5-15 ms) to avoid clicks — `#chokeSlot` already exists for the fade primitive.

### 2c. TR-808 trademark cleanup

Occurrences to scrub/rename:
- `drums.js` `SAMPLE_LIBRARY.name` (drums.js:~50-57) — attribution string; keep *credit* (license requires it) but the UI-facing label should read neutrally ("analog kit samples — © Michael Fischer, open-drums").
- `host.js:3885` `describeSamples` → `"drums: TR-808 samples"` — shown in `#drum-source` pill (index.html:130) and splash warn (4151).
- New kit naming: call kits `analog`/`digital`/`909`-style internal ids but display generic names; "TR-808"/"909" are Roland trademarks — keep them out of product strings (fine in code comments/credit lines).

### 2d. Export plumbing (WAV/MP3/MIDI + kit awareness)

- `renderLoopAudio` (export-loop.js:~234) constructs `new DrumMachine(engine)` — for kit parity it must accept `spec.drumKit` and call a `setKit`/`loadSamples(kit)` before render; `loadSamples` currently fetches the 808 URLs.
- `DRUM_NOTES` map covers all 8 tracks — a 909 kit maps 1:1 to the same GM notes, no MIDI change needed.
- `includeSamples` only gates the PadSampler (melodic samples) — drum samples always render; keep it that way but note the WAV render duration must cover the longest kit tail (`SAMPLE_DURATION` per kit).
- Session-codec: drum grid persists track-agnostic — only the *kit choice* needs a new optional field (`drumKit`, default old behavior) — old docs decode unchanged.

### 2e. LAN `/samples/*`

`express.static` mount already serves nested dirs — verified pattern: `/src`, `/icons`, `/samples` whitelisted. **Local 909 WAVs can ship in `samples/909/`** and play offline — no CDN dependency, works on the LAN party use-case, and dodges jsDelivr outages (today a CDN failure silently falls back to synth — `describeSamples` shows "synthesis — CDN unavailable"). Recommended: kit definition accepts *either* a URL list or a local `/samples/909/` path list; prefer local-first for reliability.

## 3. Multi-kit UX surface

- `#drum-source` pill already exists (index.html:130) — a kit picker can live beside it or as a toggle inside `#sec-drums` / the drums sheet (`#host-drums-sheet` has the 8-track grid; `#controller-drums-sheet` mirrors on guests).
- `DRUM_PRESETS` are kit-agnostic patterns — they describe *steps*, not timbres; presets stay shared across kits.
- `drumsPayload` must broadcast `kit` so guests render the same kit (they run their own DrumMachine with the same samples).
- Drum grid labels: `index.html` + `drum-grid.js` track labels — 909 mapping is same-track-name (kick stays kick), no relabel needed unless 909 adds tracks.

## 4. Sample-swap edge cases

- **In-flight sources** keep playing the old buffer (safe — buffers are immutable); kit switch only affects future hits.
- **`#slots`/`#sampleGains` are per-track, not per-kit** — after a kit swap the *gains* per track may need kit-specific values (909 kick is hotter); put gains in KIT_DEFS and re-apply on swap.
- **Pitch knob** (`SAMPLE_RATE × 2^(pitch/12)`) applies post-decode — kit-agnostic, keep.
- **Triplet division** unaffected.
- **Session hydrate** with a kit the client lacks (guest without samples) → falls back to synth per track via existing `sampleState.tracks` machinery — already graceful.
- **`dispose()`** must walk `#kitBuffers`' slots (slots are per-track, shared across kits — fine) and dispose every decoded buffer reference (buffers are GC'd; just drop map entries).
- **Export determinism**: bake `drumKit` into the rendered filename? optional.

## 5. Test coverage to reuse/extend

- `scripts/verify-drums.mjs`, `verify-drum-pattern.mjs`, `verify-new-presets.mjs`, `probe-rimshot-edit.mjs` — pattern/grid truth.
- `scripts/session-codec-check.mjs` — extend to assert `drumKit` round-trip + old-doc default.
- `scripts/verify-export.mjs`, `verify-export-worker.mjs` — assert kit argument reaches render.
- `scripts/balance/sample-stats.mjs`, `lite-mix-peak-check.mjs`, `drum-lite-check.mjs` — re-run per kit (909 peak/RMS will differ; see 04 file for current 808-level table).
- New: choke-group probe — schedule openhat then hat 1/16 later, render offline, assert openhat tail cut inside ~20 ms.

## 6. Suggested design (compact)

```js
// drums.js
const KITS = {
  analog: { label: 'Analog kit', credit: 'open-drums TR808WAV © Michael Fischer',
            urls: { kick: '.../kick.wav', ... }, rates: SAMPLE_RATE, durations: SAMPLE_DURATION },
  digital909: { label: '909 kit', credit: 'local set',
                urls: { kick: '/samples/909/kick.wav', ... }, rates: {...}, durations: {...} },
};
const CHOKE = { hat: ['openhat'], openhat: ['hat'] };
```

`setKit(id)` → ensure decode (lazy memo `kit:track`), swap `#buffers` view + `#sampleGains` values, emit `sampleState.kit`. `drumsPayload` adds `kit`; codec adds `doc.drumKit`; export adds `spec.drumKit`. Choke group applied inside `#triggerSample`/`#hit`. `describeSamples` → `drums: {kitLabel} samples` / `synthesis` fallback, credit lives in `SAMPLE_LIBRARY`/about sheet — not the pill.

Extra note — warm the cache off the critical path: prefetch the *inactive* kit's buffers during idle (`requestIdleCallback` or after `loadSamples` resolves) so a mid-session kit swap never stalls on network; the splash already amortizes decode cost for kit 0.
