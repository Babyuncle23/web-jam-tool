/**
 * The help sheet's content, kept as data so new topics slot in without
 * touching markup: each section is a titled list of { icon, keys, text }
 * rows — an existing chip icon, a short gesture tag, one line of what it
 * does. main.js renders this into #help-body once; the sheet itself lives
 * outside the cloned screens so it survives view resets.
 */
import { chipIcon } from './icons.js';

export const HELP_SECTIONS = [
  {
    title: 'Touch pad',
    items: [
      { icon: 'tap', keys: 'hold · slide', text: 'X is the note — each column is one step of the session key. Press and slide to move it.' },
      { icon: 'chords', keys: 'chords', text: 'In Chords, X picks the chord root and Y picks triad, sus, 7th or 9th. Bass always plays single roots.' },
      { icon: 'detail', keys: 'labels', text: 'The bottom row names every scale note: gold columns with an octave number are the key note, brighter ones are its fifth.' },
      { icon: 'next', keys: 'strip', text: 'The rhythm strip above the pad shows your loop on the 1/16 grid: drag a cluster to shift it, hold to sculpt its length, swipe up to delete, tap for fine ‹ ▶ − + controls. Bulk ‹ › and Snap 1/8 live in Edit notes.' },
    ],
  },
  {
    title: 'Tap or hold',
    items: [
      { icon: 'erase', keys: 'tap · hold', text: 'Tap clears your loop — a held press clears every loop.' },
      { icon: 'bars', keys: 'tap · hold', text: 'Tap resizes the loop. Holding while it grows copies the bars in play into the new ones — notes and drums alike.' },
      { icon: 'prev', keys: 'hold', text: 'The back arrow leaves the session on a hold — or on two quick taps.' },
      { icon: 'undo', keys: 'hold', text: 'Undo and redo light up the notes they would touch while held.' },
      { icon: 'undo', keys: '⌃Z ⇧⌃Y', text: 'Ctrl+Z / Cmd+Z undoes the last change — Ctrl+Shift+Z or Ctrl+Y redoes. With the drum sheet open they work on drums alone.' },
      { icon: 'tap', keys: 'tap · hold', text: 'The tempo pill steps ±1 BPM; holding − or + scrolls faster. Its middle opens the Tempo Sheet — slider, ÷2/×2, TAP TEMPO and presets, any tempo from 40 to 200.' },
      { icon: 'sampler', keys: 'tap', text: 'In SMP, tap pads to play the loaded samples — several fingers can hold different pads at once.' },
      { icon: 'sampler', keys: 'hold', text: 'A pad’s SOLO mutes everything else while held; gate pads play for as long as you press.' },
      { icon: 'edit', keys: 'edit', text: 'SMP’s ✎ opens tuning: tap a pad to pick it, then the panel sliders set pitch, stretch and volume. A pad’s ✕ wipes its recorded hits; Rec is off while editing.' },
      { icon: 'bass', keys: 'auto', text: 'The Bass card’s AUTO writes a bass line into your loop from the chords everyone plays — tap again to re-roll. Its notes show and delete like your own.' },
      { icon: 'detail', keys: 'hold', text: 'On the FX pad, the leftmost ‘—’ lane only filters; holding right of it catches stutter — ¼ to 1/32 picks the rate.' },
      { icon: 'cutoff', keys: 'drag', text: 'On that pad, height rides the filter: up cuts lows, down cuts highs, the middle bypasses.' },
    ],
  },
  {
    title: 'Note roll',
    items: [
      { icon: 'tap', keys: 'tap', text: 'An empty cell writes a note. Tapping a note deletes it.' },
      { icon: 'drag', keys: 'drag', text: 'A strip moves it; its right edge resizes it.' },
      { icon: 'edit', keys: 'select', text: '“select and move”: drag a box over notes to pick them, then drag any one to move them all — ±8va jumps the selection an octave.' },
      { icon: 'pinch', keys: 'pinch', text: 'Two fingers zoom, or scroll the tape together. One finger on empty space scrolls.' },
      { icon: 'edit', keys: 'keys', text: 'With a selection: Delete erases (toast Undo brings it back), arrows nudge by scale row or snap step, Shift+arrows jump an octave, Esc clears then closes.' },
      { icon: 'zoom', keys: 'wheel', text: 'Ctrl+scroll zooms at the cursor; Shift+scroll slides sideways.' },
    ],
  },
  {
    title: 'Drum grid',
    items: [
      { icon: 'tap', keys: 'tap', text: 'A cell toggles a hit.' },
      { icon: 'pinch', keys: 'pinch', text: 'Pinch or Ctrl+scroll zooms; a drag scrolls the grid.' },
      { icon: 'bars', keys: 'hold', text: 'Advanced → Loop: holding a longer size stamps the pattern across the added bars.' },
    ],
  },
  {
    title: 'Cue — private practice',
    items: [
      { icon: 'tap', keys: '🎧 cue', text: 'Cue rehearses silently: the pad plays a small synth into your headphones and the room hears nothing. Rec, the sampler and FX stay in Live.' },
      { icon: 'next', keys: 'go live', text: 'Go Live puts you back in the room — nothing you played in Cue was recorded or heard by anyone.' },
    ],
  },
  {
    title: 'Saving jams',
    items: [
      { icon: 'done', keys: 'auto', text: 'The jam autosaves on this device a moment after every edit — the start screen’s “Continue last jam” picks up where you left off.' },
      { icon: 'done', keys: 'export', text: 'Export (top bar) now leads with Save & Share: “Save to My Jams” keeps up to 20 named jams in this browser.' },
      { icon: 'loop', keys: 'link', text: '“Share link” packs the whole session into a #jam= URL — send it and the jam opens on another device.' },
      { icon: 'drag', keys: '.doggo.json', text: '“Save .doggo.json” writes the session to a file; “Load file” (or a desktop drag onto the screen) loads one back, players and all.' },
    ],
  },
];

/** Fill #help-body once — the markup never changes between opens. */
export function renderHelp(body) {
  if (!body || body.children.length) return;
  for (const section of HELP_SECTIONS) {
    const block = document.createElement('section');
    block.className = 'help-sec';
    const title = document.createElement('h3');
    title.className = 'help-sec__title';
    title.textContent = section.title;
    const list = document.createElement('ul');
    list.className = 'help-list';
    for (const item of section.items) {
      const row = document.createElement('li');
      row.className = 'help-item';
      row.append(chipIcon(item.icon));
      const keys = document.createElement('span');
      keys.className = 'help-item__keys';
      keys.textContent = item.keys;
      const text = document.createElement('span');
      text.className = 'help-item__text';
      text.textContent = item.text;
      row.append(keys, text);
      list.append(row);
    }
    block.append(title, list);
    body.append(block);
  }
}
