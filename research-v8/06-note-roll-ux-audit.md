# 06 — `note-roll.js` UX audit (the notes editor)

Research target: gesture model, rendering/patching strategy, touch-target sizes, edge cases, and verification status of the shared note roll (`src/ui/note-roll.js`, 1186 lines; host `#host-note-tape`, controller mirror; screenshots 07/08 in this dossier).

## 1. Rendering model (verified)

- `renderNoteRoll(scrollEl, opts)` (line 43) — one scroll container owns `__stepPx`/`__rowPx`/`__midis`/`__selected`/`__selectMode`/`__inScale`/`__instrument` state on the DOM node.
- **Frame diffing**: a `frame` key = `rows.join(',')|steps|stepPx|rowPx|instrument|owner|scale-mask` (92-100). Same frame → `patchRollNotes` diffs strips keyed `voiceId@midi@part` against `__sig` signatures — a recording burst patches strips in place without rebuilding keys/ruler/playhead (lines 372-417). This is the important perf property: **live-recorded notes never rebuild the sheet**.
- `buildRows` (490-527): union of placed pitches ±1 octave margins, clamped 0-127 — rows can reach 128; sheet height = `RULER_PX(26) + rows × rowPx`; `rowPx` ∈ [10, 64], `stepPx` ≥ 6 (36 default).
- Strips: `pressable('roll__note')` divs (quiet-touch `pressable` = div+role=button+tabIndex — no <button> so iOS doesn't vibrate/select); `is-foreign` (other instrument) gets `pointer-events:none` in CSS — inert context; `is-remote` (other player) is editable like own notes.
- Wrap seam: `wrapSegments` (234-241) splits a note crossing the loop end into `head`+`tail` strips sharing one voiceId; `__spawnTail` grows tails live mid-resize (342-362); `findTailStrip`/`segLen` keep pair math consistent.
- Z-order: `--strip-z` custom property (own = 10 + (64−duration), foreign = 2) — replaced a per-patch DOM re-append sort (297-302).
- Playhead: `translateX` transform only, no frame loop (473-482).
- Scroll restore across rebuild: anchor = nearest row under old scrollTop + fractional delta (52-59, 218-223) — rebuilds don't jump.

## 2. Gesture contract (verified)

| Gesture | Handler | Behavior |
|---|---|---|
| tap empty cell | `bindPan` `end` (705-743) | place note (moved ≤10px, not panned, >350 ms after pinch) |
| tap own note | `bindStrip` `up` (1071-1091) | **delete** in normal mode; toggle-select in select mode |
| 1-finger drag empty space | `bindPan` pointermove (632-678) | pan both axes (8 px slop); overshoot falls through to parent card scroll (`rest` hand-off 668-673) |
| 2-finger anywhere | capture-phase tracker (545-581) | **pinch**: independent X/Y zoom (spread>16 px and Δ>12 px dead-zones per axis, clamp ratio 0.2-6×), anchor preserved under midpoint; releases strip pointer-captures so a mid-drag finger can't starve the tracker (570-578); rAF-coalesced `applyPinch` (583-609) |
| drag own strip | `bindStrip` (1004-1138) | translate-following; commit = `__onMoveGroup(changes)` with bounds + in-scale + row-validity checks per member (1105-1133); wrap halves move as one |
| drag resize grip | `bindResize` (793-908) | 6 px slop; live tail spawn across seam; group-aware when the strip is selected (members() 816-822); commit one `__onResizeGroup` batch or single `onResize` |
| marquee (select mode) | drag>6 px on empty space (650-663, 714-723) | `boxBetween` vs `noteBox` intersect; touch+mouse; clears on tap |
| edge auto-scroll | `edgeScroller` (915-955) | 28 px band, max 14 px/frame, both drag types + marquee; velocity ∝ depth |
| key audition | `bindAudition` (969-1002) | pointerdown→`onAudition(down:true)`; release on pointerup/cancel/**window blur** (prevents stuck preview voices) |
| wheel | (764-790) | Ctrl/Cmd = step zoom at cursor; Alt or Ctrl+Shift = row zoom; Shift = horizontal pan; all preventDefault, rAF-coalesced |
| audition keys | `bindAudition` per row | left column previews pitch, writes nothing |

Post-pinch: 350 ms tap suppression (`pinchEndedAt` 726), leftover finger becomes a pan (689-702), `__pinchStamp` swallows in-flight strip drags (`swallowed()` checks 803/859/1024/1059/1079).

## 3. Touch-target audit

- `--tap` global = 52 px; chips are 44-69 px (file 03 budget table).
- **Row height floor `ROW_MIN = 10 px`** — at min vertical zoom a row is 10 px tall and the strip inside ~4-6 px (`rowPx−6`): dragging/resizing individual notes at max zoom-out is a precision task. Mitigation exists (pinch to zoom) but there's no "fat-finger" fallback — a long-press magnifier or snap-to-row would help.
- **Resize grip** width = `min(22, max(8, 30% of strip))` — a 1-step note at `stepPx=36` gives ~10.8 px; below the 24-44 px comfort zone. It's the smallest interactive element in the app.
- **Keys column 42 px** (`ROLL_KEY_PX`) — under `--tap` but it's read-only-ish (audition), acceptable.
- Steps at `stepPx≥6`: at max zoom-out, 32 steps fit ~200 px — placement becomes ~6 px-grained; the 10 px moved-threshold means sloppy pans near-empty areas place notes (see risks).

## 4. Verified-good edge handling

- `pointercancel`/`pointerup` heard on `window` — releases outside the element still close gestures (748-749, 995-997).
- Pinch mid-strip-drag: capture release + `__pinchStamp` swallow — no zombie drags.
- Window blur ends auditions (991 `gone`) — preview voices can't pin open.
- `setPointerCapture` everywhere is `try{}catch{}` — optional, drag still listens on window.
- Marquee/drag bounds: `local` start + live `gridPoint` — scroll-stable under auto-scroll (`scrollLeft/Top − start` folded into deltas 836/1036).
- Rejected drag restores widths/seam classes explicitly (894-901) — no dead-ended visuals.
- Deleted-empty hint reappears (`roll__empty`), foreign strips `pointer-events:none` verified by test (tap-through places own note).

## 5. Friction / risk list (ranked)

1. **No undo affordance in-sheet for a tap-delete.** A tap on an own strip deletes it — one accidental tap during a pan attempt (≤8 px slop) loses a note; undo exists in the toolbar below (one entry per take/edit) but new users won't connect "my finger slipped" → "press Undo". Consider: delete-only-in-select-mode, or a brief toast "note deleted — undo?".
2. **Empty-space pan requirement** — on a dense sheet there's little empty space to grab; two-finger pan exists but is undiscoverable. A dedicated "pan mode" toggle or pan-on-scrollbar-drag are options.
3. **Tap-to-place sensitivity**: `moved > 10` cancels — a jittery 8-9 px touch scroll can place a note. Counter-pressure: `point.y < 0 || > grid.clientHeight` guards only out-of-grid, not slop. A time-based component (<250 ms) would sharpen intent.
4. **ROW_MIN 10 px strips ≈ 4-6 px tall** — note bodies unusable at min zoom; consider raising ROW_MIN to ~14-16 px or disabling strip hit-test under a size threshold.
5. **`is-foreign` tap-through places notes** under other instruments' strips — correct by design (verified in tests) but invisible: user can't tell why a tap landed "under" a visible strip. A one-time hint or faint hover-ring on foreign strips could help.
6. **Pinch rebuilds the sheet mid-gesture** (onZoom → renderNoteRoll) — heavy but throttled by rAF; on huge rolls (100+ rows × 500 strips) could jank on low-end phones. Measured: full builds iterate rows + steps/4 + strips; patch path unaffected. Low priority.
7. **`gridPoint`/`noteBox` use `getBoundingClientRect`/`parseFloat(style)`** per move event in marquee — bounded but run per pointermove; fine.
8. **No keyboard editing** in the roll (Delete/Move) — `pressable` divs are focusable but only audition keys handle keys? Worth checking a11y completeness.
9. **Sticky-grip on wrap heads**: resizing a wrapped head grows the tail live — good; but a drag that *rejects* leaves `roll__note--head` class restored — covered (899).
10. **Select-mode toggle semantics**: tap on strip toggles selection (1084-1088); marquee drag>6 px selects; tap clears all (727-729) — a tap meant to *add* a note while select mode is on silently clears selection instead — documented in-sheet? (the mode's label is "select and move" — probably fine).

## 6. Verification status (this repo, run 2026-xx)

| Script | Result |
|---|---|
| `verify-editor-gestures.mjs` | **PASS** — pan/pinch both axes, ctrl+wheel zoom, foreign-strip inertness + tap-through placement, landscape play-bar fit, chevron/chips visibility |
| `verify-shared-notes.mjs` | **PASS** — foreign→own strip editable after instrument switch; host+guest see shared note |
| `verify-octave-edit.mjs` | **PASS** — moved note stays degree-relative (transposes with octave slider), drops exact midi |
| `verify-edge-scroll.mjs` | **FAIL** — "found an in-scale row to tap" then crashed (`spot` null at touchStart). **Root cause found (see §8.1): harness race — untrusted splash click never boots audio → sheet never opens.** The edge-scroll feature still has no passing automated check — fix the probe's boot sequence |
| `locked-roll-probe.mjs` | **PASS 27/27** — transport period drift, seam/engage ratios, dynamics group delay 6 ms ≤7, hard cap <1.0 |
| `viz-recon-check.mjs` | **PASS 52/52** — host landscape strip anim + guest pad/cue zone sync |
| `session-codec-check.mjs` | **PASS** |

## 7. What a 6th instrument changes in the roll (file 03 link)

- `__instrument`/`ROLL_VIEWS`/`colorFor` all flow from `INSTRUMENT_IDS` + `INSTRUMENT_COLORS` — adding '808' auto-extends: a chip-color entry is the only roll-side addition needed.
- 808 notes (sub range ~midi 24-48) → `buildRows` auto-extends rows downward; `focusMidi` scrolls there on open ✓.
- Lane mode (sampler hits) is untouched — `__lanes` path unaffected.
- Selection/marquee/undo-preview all keyed on `dataset.instrument === __instrument` — new instrument id just works.

Also worth noting: `ROLL_RPAD_PX = 10` dead margin keeps step 31's edge clear of the native scrollbar — a small detail that prevents phantom placements at the right edge (lines 25-28, 736-737), and `markScrollEdges` maintains the fade hints that tell users the sheet continues off-screen (224).

## 8. Suggested Gemini prompts

1. Diagnose `verify-edge-scroll.mjs` — reproduce the missing in-scale row (is it a harness assumption about scale layout, or a real regression in `inScale` row availability?). **ANSWERED — harness race, not a product regression.** The script clicks `#splash-start` via `page.evaluate(() => el.click())` (untrusted) and clicks `#btn-notes` after a fixed 1 s; under the current new-headless Chrome the synthetic splash click never brings audio online (`host-audio-status` stays `offline`, `__jam.audio` false at t+4.1 s), so `btn-notes`'s handler early-returns at `host.js:3840` (`if (!audio) return`) — the sheet stays `hidden`, `#host-note-tape` rect is 0×0, `.roll__key` list is empty → `spot === null` → FAIL at line 67. Verified: `page.click('#splash-start')` (trusted) reaches `status=online` in ~2-5 s under identical headless mode. Fix: trusted click + `waitForFunction(host-audio-status.dataset.state==='online')` + assert `!host-notes-sheet.hidden` before the pinch. The in-scale-row computation is healthy — `verify-editor-gestures` passes the equivalent finder 13/13.

## 9. Screenshot defects — concrete CSS causes (measured)

- **Shot 07 (390 px) — `duplicate` label clipped.** `.stage-bar` is one flex-wrap row; `#host-note-duplicate` sits in the second line with snap-row + 5 buttons sharing width. `.stage-bar .btn { flex:1 1 0; min-width:0; padding:0 6px; font-size:14px; overflow:hidden }` (style.css:4575-4588) lets flex shrink each button below content width, and the label is `white-space:nowrap` via `.stage-bar .btn .chip-label { font-size:11px; white-space:nowrap }` (4602-4606) — `overflow:hidden` + nowrap = hard clip, no ellipsis (`text-overflow` unset). At 390 px the row is ~357 px inside the card; 6 buttons + snap group ⇒ "duplicate" (~64 px content at 14 px font) clips to ~52 px. Fix candidates: `text-overflow:ellipsis`, or give `.stage-bar` a second row breakpoint (`flex:1 1 30%`), or iconify (`btn--ghost has-icon` + `.ico`/`chip-label` pattern already supported: 4591-4606).
- **Shot 08 (desktop) — top note slides under the ruler.** `.roll__ruler { position:sticky; top:0; z-index:100; height:26px }` (2282-2292) vs strips `--strip-z ≤ 73 / selected 80 / marquee 95` (2369-2373, 2335-2339, 2361-2367) — ruler always wins, and `.roll__grid { overflow:hidden }` (2318-2327) clips strips to the grid box. `.roll { scroll-padding-top:26px }` (2207) exists but only affects scrollIntoView/snap — `scrollRollToMidi` sets `scrollTop` directly (note-roll.js) so a focused row can rest flush under the ruler with its strip's top ~10 px hidden. Behavior is intentional for drags (comment at 2287) but the *resting* crop is cosmetic: cheapest fix is subtracting RULER_PX in the focus-scroll math or painting strips `top:26px`-aware… actually simplest: `scroll-padding-top` + `scrollIntoView({block:'nearest'})` for focus jumps.
2. Design a delete-undo affordance (toast vs select-mode-gated delete) consistent with the app's one-undo-per-edit model.
3. Evaluate `ROW_MIN`/`stepPx` floors vs the 44 px `--tap` contract and propose minimum-hit-target enforcement.
