# Kit 1 voice samples

Eight one-shot WAVs baked from the original open-drums recording set —
the exact sounds Kit 1 streamed from the jsDelivr CDN before the
procedural bake, now stored locally so the room works 100 % offline/LAN
and exports honestly.

| File | Source (`fluid-music/open-drums`, `tr-808/TR808WAV`) | Processing |
|---|---|---|
| `kick.wav` | `BD/BD0025.WAV` | mono → 32 kHz resample → 0.5 s tail cap w/ fade → −1 dBFS |
| `snare.wav` | `SD/SD2575.WAV` | same + playback-rate **0.87** baked in (old `SAMPLE_RATE`) + baked EQ lowshelf −3 dB @550 + highshelf −3 dB @3k (old `#snareShape`/`#snareAir`) |
| `hat.wav` | `CH/CH.WAV` | mono → 32 kHz → 0.25 s cap → −1 dBFS |
| `clap.wav` | `CP/CP.WAV` | `clapTrimStart` (peak −3 ms lead, 2 ms fade-in) → first 0.24 s of source → rate **1.15** baked in → baked EQ highshelf +3.5 dB @2.2k (old `#clapShape`) → −1 dBFS |
| `openhat.wav` | `OH/OH75.WAV` | mono → 32 kHz → 0.75 s cap → −1 dBFS |
| `tom.wav` | `MT/MT25.WAV` | mono → 32 kHz → 0.9 s cap → −1 dBFS |
| `cowbell.wav` | `CB/CB.WAV` | mono → 32 kHz → 0.9 s cap → −1 dBFS |
| `rimshot.wav` | `RS/RS.WAV` | mono → 32 kHz → 0.25 s cap → −1 dBFS |

No quantization/bit-crush and no artificial attack shaping — the authentic
character of the originals is kept. Because the playback rates are baked
into the files, the runtime `playbackRate` stays a pure `2^(pitch/12)`
semitone retune.

## Source & license

Source: https://github.com/fluid-music/open-drums — the 1994 one-shot
recording set by **Michael Fischer / Technopolis**, distributed via
jsDelivr. Fischer released the set as absolutely free; the
`@fluid-music/tr-808` npm package states "no licensing restrictions"
(see `TR808WAV/TR808.TXT` and the package README). Credit is kept here
for provenance — the product UI refers to the kit neutrally as "Kit 1".

## Rebuild

```
node scripts/bake-kit1-samples.mjs
```

Regenerates all eight WAVs deterministically (~267 kB total).
