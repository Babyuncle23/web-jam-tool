# Kit 2 cymbal samples

Three micro-samples baked from CC0 recordings. Played on the `hat`, `openhat`
and `cowbell` (Ride) tracks when the room is on Kit 2.

| File | Source (sgossner/VCSL, `master`) | Processing |
|---|---|---|
| `hat.wav` | `Idiophones/Struck Idiophones/Hi-Hat Cymbal/HiHat_Close_rr1_Mid.wav` | onset trim (−40 dB, ≤60 ms), stereo→mono, 32 kHz resample, 6-bit quantize, 10.5 kHz 4-pole LPF, VCA tail fade, −1 dBFS norm, 0.14 s |
| `openhat.wav` | `Idiophones/Struck Idiophones/Hi-Hat Cymbal/HiHat_HitLoose_rr1_Mid.wav` | same pipeline, 0.45 s |
| `ride.wav` | `Idiophones/Struck Idiophones/Suspended Cymbal 1/susCymb1_hit_stick_f1.wav` | same pipeline, 0.65 s — stick hit, reads as a ride ping |

## License

Source: https://github.com/sgossner/VCSL — released under **CC0 1.0 Universal**
(public domain dedication; see the repo's `LICENSE`). No attribution required;
credit is kept here for provenance.

## Rebuild

```
node scripts/bake-kit2-cymbals.mjs
```

Regenerates all three WAVs deterministically (fixed pipeline, no randomness).
