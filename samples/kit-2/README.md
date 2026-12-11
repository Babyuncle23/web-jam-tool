# Kit 2 cymbal samples

Three micro-samples baked from CC0 recordings. Played on the `hat`, `openhat`
and `cowbell` (Ride) tracks when the room is on Kit 2.

| File | Source (sgossner/VCSL, `master`) | Processing |
|---|---|---|
| `hat.wav` | `Idiophones/Struck Idiophones/Hi-Hat Cymbal/HiHat_Close_rr1_Mid.wav` | onset trim (−26 dB), mono, 300 Hz HPF, envelope leveling (floor −24 dB → peak 0.92), 32 kHz resample, **no quantization (clean 16-bit)** — the 6-bit step was measured as the "8-bit crunch" (tail SNR 4.5 dB) — 11.5 kHz 4-pole LPF, original-envelope VCA restore + tail fade, −1 dBFS norm, 0.14 s |
| `openhat.wav` | `Idiophones/Struck Idiophones/Hi-Hat Cymbal/HiHat_HitLoose_rr1_Mid.wav` | same pipeline, 0.45 s |
| `ride.wav` | `Idiophones/Struck Idiophones/Suspended Cymbal 1/susCymb1_hit_bell_fff1.wav` | same pipeline but 450 Hz HPF and 8-bit + TPDF (cleaner for the tonal tail), 0.65 s — bell strike, reads as a 909-style ride ping |

## License

Source: https://github.com/sgossner/VCSL — released under **CC0 1.0 Universal**
(public domain dedication; see the repo's `LICENSE`). No attribution required;
credit is kept here for provenance.

## Rebuild

```
node scripts/bake-kit2-cymbals.mjs
```

Regenerates all three WAVs (fixed pipeline; the TPDF dither is the only
nondeterministic step — output bytes vary, metrics do not).
