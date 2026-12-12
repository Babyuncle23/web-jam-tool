# 10 — Chat 3 Phase 1 report: 1D rhythm strip replacing `‹ Last ▾ ›` + `.bar-readout`

Audit of `main @ 31a3559` (verified live — a few line numbers shifted vs `03-*.md`,
which remains broadly accurate). No code changed; `git status` clean.

## 1. Codebase audit findings

### A. `.pad-nudge`, `.bar-readout`, Edit-notes sheet

**Markup.** `.bar-readout` lives *inside* `.pad`: `index.html:157-165` (host,
`#bar-label`/`#beat-dots`) and `index.html:558-566` (guest, `controller-*` ids).
`.pad-stage` = `.pad` + `.pad-mode` (host, `index.html:153-183`); `.pad-wrap` =
`.pad` + `.pad-mode` (guest, `index.html:554-584`, element is `<main>`).
`.pad-nudge` is **not** markup — JS-built `div` inserted via
`pad.insertAdjacentElement('afterend', …)` — a *sibling* of `.pad`:
`host.js:2479-2500`, `controller.js:2283-2304`.

**Capsule actions to preserve (Decision 6A).** Scope model = `nudgeScopeState()`
(host.js:2508-2517, controller.js:2312-2323): scopes are exactly **`'last'`**
(live last take, armed by `hasLastTake`; re-armed on each committed take —
host.js:2336 `onTake`, controller.js:1660-1663 `takeSeq`) and **`'layer'`**
(whole active-instrument layer; `state.nudgeScope` persists the pick).
Menu rows (`openClearPopover`, host.js:2580-2611 / controller.js:2347-2378):
`Last take` / `Whole {inst} layer` (scope picks, disabled when empty) +
`Snap to 1/8`. `‹`/`›` apply ±1/16 — host `applyNudge` (2541-2563, merge window
`NUDGE_MERGE_MS = 1500`, mergeKey `nudge|peer|scope|inst`), guest `sendNudge`
→ `{ nudge:{scope,instrument,delta} }` (2341-2345); snap → `applySnapEighths`
(2566-2578) / `{ snapEighths:{scope,instrument} }` (2374). Visible only when
`audioReady && padMode==='notes'` (host.js:2520, controller.js:2326).

**Edit-notes sheets.** `index.html:364-396` (host) / `645-677` (controller):
`.notes-top` (inst-carousel + X/Y roll-zooms), `.roll`, `.stage-bar`
(`select-move` full-width, `duplicate`, `Undo`, `Undo all`, `Redo`,
`clear inst`, `Done`). `.stage-bar` CSS `style.css:3765-3831`: flex-wrap,
`.btn` `flex:1 1 0` 44px; landscape sheets (`4564-4635`) become a ~196px right
rail, buttons 2-up (`flex:1 1 40%`), `select-move` stays full-row. A bulk-edit
row (`‹` scope `›` + `Snap 1/8`) fits as a `flex:1 1 100%` group at 320px and
inside the rail without crowding zoom/undo controls.

**JS/CSS touch-points for removal.** el refs `host.js:160-161`,
`controller.js:31-32`; `paintBar`/`paintBeatDots`/`formatBar`/`loopBarCount`
(host.js:989-1013), `paintNotePlayhead` (1037-1047 — also emits `socket.pulse`
every 4th absolute step — **keep that part**, rename e.g. `emitPulseTick`),
`paintGuestBeats`/`paintGuestBar`/`syncGuestPulse` (controller.js:1111-1152),
call-sites `highlightStep` (952-961), 2962, 3021, 3538, 3840;
`syncNudgeCapsule` (host 2519-2533 / controller 2325-2339) called from
`refreshLoops` (3178), `syncModeChrome` (552), unlock (controller 328), loopNotes
echo (1699). CSS: `.bar-readout`/`.bar-label`/`.beat-dot(s)` 2762-2799,
`.pad.is-sampler .bar-readout` 3348-3352, `.pad-nudge` block 2841-2936 incl.
`.pad.has-nudge .y-zones{top:56px}` (2934 — delete → zones regain `top:12px`,
~full quarter height). `.pad.is-fx` has **no** zone overlay — `.fx-zones` does
not exist; FX zones are drawn on the pad canvas by `TouchPadRenderer`.

**Tests affected.** `verify-nudge.mjs` — entire file (selectors + overlap
asserts) → retire into the new strip verify. `verify-bars.mjs` — all
`#bar-label`/`#beat-dots` assertions → replace. `verify-lite.mjs:164-193` —
lite transport-UI check reads `#bar-label`, `#beat-dots`, `.roll__playhead`,
`is-pulsing` → retarget to strip carrier. `recorder-quantize-check.mjs` —
`recorder.snapEighths` API stays → unaffected. `probe-scale-labels.mjs`
`checkPadLayout` — asserts triad/hint bottom ≤ pad.bottom−24 → still valid (pad
top shrinks, bottom unchanged). `jam-scenario.mjs` (`controller-y-zones`,
`harmony-label`) unaffected. `src/ui/help.js:17` documents the capsule → update
copy. No `.pad-nudge`/bar refs in README/PROMPT_CONTEXT/OPTIMIZATION_PLAN.

### B. `PerformanceRecorder` (src/audio/synth.js)

`notes()` 2249-2289 → `{voiceId, x, y, instrument, mode, degree, midi, sample,
group, step, endStep}`; multi-pitch (slide) voices split into `base@@step`
segment ids (`segmentVoice` 542-549, `storedPitchKey` 534-540); `endStep` folds
`up.step + frac` (fractional for gate hits). `exportEvents` 2296 /
`restoreEvents` 2300-2356: events immutable, sounding voices preserved,
steps ≥ loopSteps park in `#dropped` stash (restored verbatim on regrow —
`removeNote` 2520-2575 purges stash per voice so deletes don't resurrect).

**Cluster ops map onto existing machinery:**
- *Move cluster (time-shift preserving shape)* → new `shiftVoices(ids, delta)`
  wrapping `#applyStepShifts` (2667-2694): shifts **all** events of each voice
  mod loopSteps — preserves duration, `frac`, wrap shape, slide structure;
  rebuilds `#byKey`/`#byVoice`/`#byStep`, rebases take stashes, releases moved
  voices. Guard open voices via `#openVoiceIds` (2613-2634).
- *Resize cluster* → `moveNote(id,{step,duration})` per voice (2408-2460;
  clamps `1..loopSteps-1`); skip one-shot sampler hits — `sampleMode` already
  imported (synth.js:7).
- *Delete cluster* → `removeNote` per voice (segment-aware, kills orphan `up`).
- *Undo* → host `rememberEdit(editorId,[ownerIds])` (611) → `pushEdit`
  snapshotOf→exportEvents **before** mutation = one atomic entry; live-drag
  per-step shifts fold via `entry.mergeKey/mergeUntil` (2549-2558 pattern).
  `moveSharedGroup` 2717 / `resizeShared` 2757 / `duplicateShared` 2791 already
  prove multi-voice atomic ops; `ownerOfVoice` (640) routes ids across players.

### C. Guest sync & Cue

Guest→host controls (all reliable-ordered through `controller:control`,
server.js:207-228 — volatile only for `CONTINUOUS_CONTROL_KEYS`, so new
discrete keys pass through untouched): `eraseNote`, `moveNote`, `moveGroup`
(→`moveSharedGroup`), `resizeGroup` (→`resizeShared`), `duplicateNotes`,
`nudge`, `snapEighths`, `history` (`undo`/`undo-all`/`redo` →
`undoOwn`/`undoAll`/`redoOwn` under editorId=peerId — undo parity exists).
Host→guest: `shareLoop` (host.js:3072-3108) `loopNotes` pack `{v, noteSteps,
players{id:{notes,noteSteps,canUndo,canRedo,recording,hasLastTake,takeSeq}},
canUndoAll, addedFor, partial, prevV}`; 80 ms debounce `queueLoopPush` 3114 /
`flushLoopPush` 3124; guest merges + rebuilds `state.marks` (notes + `owner`)
at controller.js:1630-1700.

**Cue mode** (controller.js:150, 1761-1865, 1867-2000): private practice —
`cueStart/cueMove/cueEnd` play `cueSynth` locally, **nothing is recorded**
(`enterCue` even calls `setRecording(false)` first); `Hear loop` replays the
shared `state.marks` through `hearClock` (1909-1977). ⇒ Strip in Cue = same
shared marks + playhead (read-only visuals; wire edits still possible like the
sheet, but no recording — Rec already toasts `Switch to Live`).

`pulseVisualsNeeded()` (1175-1177) gates only the local 16th extrapolation
(`scheduleGuestTick` 1208-1219); wire `pulse` → `applyPulseStep` runs
unconditionally (1221-1236), so a **pure-CSS strip playhead needs zero changes
there** — retunes hook inside the existing pulse path.

### D. Compositor playhead plumbing

Host: drum `tone.Sequence('16n')` (drums.js:415-419; `start()` 546-554,
`context.draw.schedule` per step 594-597) → `highlightStep` (host.js:952) →
`paintBar`/`paintNotePlayhead`/`syncPadPulse`/`renderer.setLitStep`.
`engine.transportRunning` (engine.js:374), `startTransport`/`stopTransport`
(stop resets `position=0` → `parkedLoopStep()` = 0, host.js:1023-1027),
`previewBpm` ramp (engine.js:302), `displayBpm() = previewBpmValue ?? state.bpm`
(host.js:2134), `beatSeconds()` 963. Retune points: `ensureTransport` 2317 /
`toggleTransport` 4396-4411 (+`pulseNow(true)`), `previewSharedBpm` 2185 /
`commitSharedBpm` 2211 (`retune`), `setSharedLength` 2981-3021 (noteSteps),
parked refresh 3538/3840/4404/5179. CSS precedent: `.pad__pulse` runs
`pad-beat` `calc(var(--beat-seconds)*4)` + `--pulse-delay` (2692-2719) — the
strip carrier clones this pattern. Guest mirror: `syncGuestPulse` +
`guestDisplayBpm()` (737) inside `applyPulseStep`; reliable pulses re-anchor
(stale −1 rule 1232-1234).

### E. Layout, overflow, quiet-touch

`.pad` = `position:relative; height:100%; overflow:hidden; touch-action:none;
contain:layout style paint` (2644-2660) — hence strip as **sibling above**
`.pad` inside `.pad-stage`/`pad-wrap` (both `position:relative`, no overflow —
overlay capsule can't be clipped). `.pad-stage` flex-column (1412-1419);
`.pad-stage .host-pad` `height:56vh; min-height:300px` (1423-1427) — inserting
a 48px strip **grows** the stage +48 in portrait ⇒ `.host-pad` must become
`height: calc(56vh - var(--strip-h))` and `min-height: calc(300px - var(--strip-h))`
(56vh=318 at 320×568 → pad 274 < 300 → else stage +26px shift). Desktop
(1841-1875) and coarse-landscape (4339-4351) grid `minmax(0,1fr)` + `host-pad
flex:1 1 auto` → auto-shrink, no calc needed. `.pad-wrap` `height:56vh` fixed,
`padding:0 12px`, `gap:8px`, `.pad` `flex:1 1 auto` (2626-2642) → pad
auto-shrinks by strip+gap (56px total on guest portrait); `min-height:280px`
can squeeze pad to ~150px at 320×568 — flag. Landscape `.pad-wrap` `padding:
0 8px 8px` (4487-4494). `.pad-mode` `touch-action:pan-y` (1437).

`quiet-touch.js`: `quietTarget` 148-155 — add `.rhythm-strip` so `blockMenu`
(406-411) guards `contextmenu`/`selectstart` (iOS loupe) — `wantsClick` 167-177
then still rejects it (add `el.closest('.rhythm-strip') → false`; clusters get
no `role=button`), and `keepsVeto` 186-188 — add `.rhythm-strip__track` so
touchstart `preventDefault` kills scroll/callout on the gesture surface.
Capsule buttons via `pressable()` (role=button) placed **outside**
`.rhythm-strip`/`(never inside .pad)` keep instant synthesized first-tap
clicks; trailing native click eaten by `suppressClick` (389-404). `TouchPad`
`#rect` lazy cache + `ResizeObserver` invalidation (touch-pad.js:33-69,
119,152) → 48px pad shrink auto-handled, zero drift.

## 2. File-by-file implementation plan

**`src/ui/rhythm-strip.js` (new)** — `createRhythmStrip(stageEl, opts)`:
```
.rhythm-strip            (flex:0 0 var(--strip-h,48px); 44px ≤380px & land+coarse)
  .rhythm-strip__track   (position:relative; overflow:hidden; touch-action:none;
                          user-select:none; -webkit-touch-callout:none)
    .rhythm-strip__ruler (CSS gradients — bar/beat ticks, zero DOM)
    .rhythm-strip__carrier (absolute inset:0; will-change:transform;
                          animation: strip-loop var(--loop-seconds) linear infinite;
                          animation-delay: var(--loop-delay); ::after 2px playhead @right:0)
    .rhythm-strip__cluster (absolute; 2 sublanes; --strip-z shorter-on-top)
    .rhythm-strip__hint  (empty state: 'Tap Rec and play to see rhythm')
.strip-overlay           (absolute overlay in .pad-stage/.pad-wrap below the strip;
                          pointer-events:none — hosts capsule/badge/trash cue)
    .strip-capsule       (◀ ▶ − Len + 🗑 — pressable() 44×44, pointer-events:auto,
                          horizontally clamped to container)
    .strip-badge         ('2.3.2 (+1)' drag tooltip)
```
API: `setNotes(notes)`, `setMode('notes'|'sampler'|'fx')`, `setInstrument`,
`setOwner`, `setLocked(bool)` (pad-state mirror — **never hidden**: docked
flow content, hiding would reflow the pad), `setPlaying(running, step,
{retune})`, `setLoop(steps, seconds)`, `selectCluster`, `destroy()`.
Cluster render: group `notes()`/`state.marks` by `note.step` (active
instrument or `sampler` in SMP; ruler-only in FX), `noteDuration` math copied
from note-roll.js:479-483, `wrapSegments` for seam splits, `sampleMode` for
one-shot spikes vs gate bars. Hit test: nearest cluster center within ±22px;
drag damping `stepDragPx = Math.max(stepPx,14)`; badge `bar.beat.16th (+Δ)`.

**`src/audio/synth.js`** — add `shiftVoices(voiceIds, delta)` (explicit-id
`#applyStepShifts`), `resizeVoices(voiceIds, duration)` (per-voice `moveNote`
duration; skip `instrument==='sampler' && sampleMode(sample)!=='gate'`),
`removeVoices(voiceIds)` (batched `removeNote`). No changes to undo contract.

**`src/ui/note-roll.js`** — `export function wrapSegments` (or extract to a
tiny shared helper). No behavior change.

**`src/views/host.js`** — delete capsule block (2475-2624) + `barLabel`/
`beatDots` refs + `paintBar`/`paintBeatDots`/`formatBar`/`loopBarCount`; split
`paintNotePlayhead` into roll-playhead + `emitPulseTick`; strip wired at
`refreshLoops` (3178→`syncStrip`), `syncModeChrome` (552), `highlightStep`
(drift check vs carrier, not per-step writes), `syncPadPulse` retune sites,
`ensureTransport`/`toggleTransport`/parked sites, `previewSharedBpm`/
`commitSharedBpm`, `setSharedLength`. Keep `applyNudge`/`applySnapEighths`/
`nudgeScopeState`/`state.nudgeScope` for the sheet + socket (4673-4678). New
`shiftCluster(editorId, voiceIds, delta)` (owner-routed `shiftVoices` +
`rememberEdit` + mergeKey `cluster|peer|dragId`) and `removeCluster`.

**`src/views/controller.js`** — mirror: strip on `.pad-wrap` fed by
`state.marks` + `loopPlayers`; gestures send `{clusterShift:{voices,delta}}`
(per 16th crossing — live audio update, host merges undo), `{resizeGroup}` for
hold-resize, `{removeCluster:[ids]}` for delete; strip retune inside
`applyPulseStep`/`syncGuestPulse` (bpm via `guestDisplayBpm()`), rebuild on
loopNotes `v` change only; Cue: strip shows shared marks read-only-ish
(same as the sheet's behavior). Keep `nudgeScopeState` for the sheet row.

**`index.html`** — remove `.bar-readout` ×2; add `.nudge-row` (or
`.stage-row`) into both `.stage-bar`s: `‹` `scope chip` `›` `Snap 1/8`
(scope = `Last take`/`Whole layer` toggle or `openClearPopover` reuse).

**`style.css`** — delete 2762-2799, 2841-2936, 3348-3352; `--strip-h` +
`calc` fix on `.pad-stage .host-pad` (see E); `.rhythm-strip` family;
`@media (max-width:380px)` and the landscape-coarse block → `--strip-h:44px`.

**`src/ui/quiet-touch.js`** — the three selector edits above.

**`server/server.js`** — none (discrete control keys pass through reliably).

**`src/ui/help.js:17`** — new copy for the strip gestures.

## 3. Edge cases & risks

1. **Slide segments (`base@@step`)**: cluster keyed by start step; `shiftVoices`
   moves the *whole* voice — a `base@@4` cluster drags its `base@@0` sibling
   along (visually consistent, never corrupts; document it). Cluster **resize**
   on a split voice must apply duration only at the final `@@` segment —
   `moveNote` on a middle segment retargets `next`/`up` and squashes neighbors.
   `removeCluster` uses base ids → full voice + `up`, no orphans.
2. **Chord voices at one step** can have different durations/`frac` — move
   preserves each; resize sets a unified duration on resizable voices only.
3. **4 bars @ 320px** (`stepPx ≈ 4.6`): ±22px ≈ ±5 steps → strict nearest-
   center pick + `stepDragPx = max(stepPx,14)` damping.
4. **Wrap seam**: shift mod `loopSteps` is already correct via
   `#applyStepShifts`; resize clamps `1..loopSteps-1` (recorder-enforced;
   matches `addNote`/`moveNote` — *not* `loopSteps`).
5. **844×390 swipe-up delete**: strip top ≈ y=52; Δy<−36 lands ~y=40 — still
   viewport content, `touch-action:none` + veto prevent pull-to-refresh;
   render the danger cue **on the cluster** (`--danger` + trash glyph), not
   above the strip.
6. **Cue**: shared marks + playhead; no recording; edits still wire-legal.
7. **Locked pad**: strip stays rendered (0-shift) but inert — mirror
   `is-locked`/`is-active` via JS at the same sites that toggle them on `.pad`
   (`:has()` exists once at style.css:798 but JS mirroring matches convention).
8. **Guest optimistic drag vs `shareLoop` echo**: move cluster elements
   locally during drag; merge echo via keyed diff (`patchRollNotes`-style);
   guard the dragged cluster (`__dragging`) so another player's edit doesn't
   yank it; single `{clusterShift}` per step crossing, final delta commits.
9. **Hard-Lite**: zero per-step DOM writes — bar highlight + cluster
   `is-playing` via per-element `animation-delay` offsets set on retune only;
   the carrier animation is the only moving part.
10. **`pulseVisualsNeeded`**: unchanged — wire pulses always run
    `applyPulseStep`; CSS carrier needs no 16th timers.
11. **`hasLastTake` re-arm** (`takeSeq`) — preserved for the sheet scope.

## 4. Verification & automated test plan (Phase 2)

New `scripts/verify-rhythm-strip.mjs` covering:
- **Layout rects on all 6 viewports** (1366×800, 390×844, 320×568, 844×390 —
  host + guest where applicable): `pad.top − padStage.top === stripH`,
  `padMode.top === pad.bottom`, `scrollH` equals the measured constants
  (host 1334/1237, guest 1181, 844×390 no-scroll) — 0px shift proof.
- **Zone 9 regain**: `.y-zones.top === pad.top + 12` (was 56).
- **Render**: recorded take → clusters at right steps, owner colors via
  `INSTRUMENT_COLORS`; wrap note → head+tail; SMP one-shot spike vs gate bar;
  FX mode → ruler only.
- **Gestures** (synthetic PointerEvents): tap <300ms opens capsule **outside**
  track bounds (rect inside `.pad-stage`, unclipped); drag >6px shifts on the
  grid with damping + badge text; hold ≥320ms resizes live incl. tail
  spawn/shed across seam; swipe-up −36px `--danger` + delete on release,
  drag-back-down cancels; tap empty clears selection, never creates notes.
- **Atomic undo**: 5-step drag → exactly one entry (one Undo restores).
- **Guest sync**: guest drag → host recorder shifted + echo repaints;
  undo parity via `canUndo`; capsule/nudge still work from the sheet both ends.
- **Edit notes sheet**: `Snap 1/8` + scope + `‹ ›` present and functional at
  320px and 844×390 landscape rail.
- **Hard-Lite**: `?lite=1`, transport running, MutationObserver on the strip
  for 4 steps → 0 writes; carrier animation advances (computed transform).
- **quiet-touch**: `touch-action:none` + `user-select:none` computed on track;
  capsule buttons fire on first tap, no double-fire.
Update: `verify-lite.mjs:164-193` (strip assertions), `help.js:17`. Retire:
`verify-nudge.mjs`, `verify-bars.mjs` (folded into the new script). Keep:
`recorder-quantize-check.mjs`, `probe-scale-labels.mjs`, `verify-cue.mjs`,
`verify-editor-gestures.mjs`, `jam-scenario.mjs`.

## 5. Clean-state confirmation

Read-only audit: no file edits, no dev server started, no temp files.
`git status` = `?? research/` `?? research-v2/` `?? research-v3/`
`?? research-v4/` — identical to session start (this file lands inside the
already-untracked `research-v4/`).
