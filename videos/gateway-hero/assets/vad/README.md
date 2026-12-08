# Voice activity detector in front of the wake word (experimental, opt-in)

With `?voice=1&vad=1`, `wake-worker.js` runs Silero VAD on each 32 ms of armed audio and passes
only speech, with 0.8 s of audio before it and 0.8 s after it, to the "Hei Nadi" keyword model.
Each piece of speech gets a fresh keyword stream, which is flushed when the speech ends. Without
`vad=1` nothing here is loaded and every block goes to the keyword model as before.

Everything runs in the wake worker from files on this site. No audio leaves the device, and no
runtime or model is fetched from a CDN.

## Files

| File | Source | Size | License |
| --- | --- | --- | --- |
| `onnxruntime-web-1.31.1/ort.wasm.min.js` | npm `onnxruntime-web@1.31.1`, `dist/` | 54 KB | MIT (`LICENSE.txt`, `ThirdPartyNotices.txt`) |
| `onnxruntime-web-1.31.1/ort-wasm-simd-threaded.js` | same package, `dist/ort-wasm-simd-threaded.mjs`, renamed | 25 KB | MIT |
| `onnxruntime-web-1.31.1/ort-wasm-simd-threaded.wasm` | same package, `dist/` | 14.8 MB | MIT |
| `silero-vad-6.3/silero_vad_16k_op15.onnx` | [snakers4/silero-vad v6.3](https://github.com/snakers4/silero-vad/tree/v6.3), `src/silero_vad/data/` | 1.25 MB | MIT (`LICENSE.txt`) |

The npm tarball's SHA-256 was `bdccdb9fbb9ab537247c0c734e9b1d2b1b338b4f2a09faa58f0dc1cfa27c312c`.
`SHA256SUMS` records the shipped files; the renamed `.js` file is byte for byte the package's
`.mjs`. It is renamed because the production Nginx `mime.types` may not map `.mjs` to JavaScript,
and the worker points onnxruntime-web at it with `env.wasm.wasmPaths`.

`silero_vad_16k_op15.onnx` is the 16 kHz-only export (input `[1, 576]`: 64 samples of context
plus 512 new samples, state `[2, 1, 128]`). The worker resamples the microphone rate to 16 kHz
for it with linear interpolation; the keyword model still gets the original blocks.

With `vad=1` the page downloads about 16 MB more, once, mostly the ONNX Runtime wasm.

## Settings

Opens at a speech probability of 0.5 and stays open above 0.35 (Silero's defaults). 0.8 s of
pre-roll so the start of "Hei" is not cut off, 0.8 s of hang-over so the keyword model sees the
phrase end. One thread (`ort.env.wasm.numThreads = 1`).

## Measurements (2026-12-08, Apple Silicon Mac, headless Chromium)

Synthetic macOS voices only (Damayanti for Indonesian, Samantha for English), with -60 dBFS
noise added. These are smoke tests, not the booth acceptance test in the wake assets README.

Wake hits, fed at full speed in 4096-sample blocks at 48 kHz: 15 of 15 clips both without and
with the VAD (Damayanti "Hei Nadi" and "Hei Nadi, tampilkan CoDev" at five speaking rates, four
English voices saying "Hey Nadi", and "Hei Nadi" 0.3 s after six seconds of other talk). No wake
in one minute each of silence, talk and half-and-half, in either mode.

Worker time per second of audio at full speed (median of three runs):

| Audio (60 s) | Without VAD | With VAD | Share reaching the keyword model |
| --- | --- | --- | --- |
| Quiet room | 21.1 ms | 5.1 ms | 0% |
| Continuous talk | 20.8 ms | 26.5 ms | 100% |
| Half quiet, half talk | 20.9 ms | 16.5 ms | 51% |

In real time, with the audio arriving at a microphone's pace on an otherwise empty page, the
whole browser's CPU time (all its processes, `ps`), as a share of one core, median of three
30-second windows after 5 seconds of warm-up:

| Audio | Without VAD | With VAD |
| --- | --- | --- |
| Quiet room | 4.1% | 2.1% |
| Continuous talk | 4.1% | 5.5% |
| Nothing fed (empty page) | 0.0% | 0.0% |

At this pace Silero takes about 10 ms per second of audio. So the VAD halves the cost in a quiet
room and adds about a third during continuous talk; it breaks even when someone is speaking about
60% of the time. The first speech after loading costs a few seconds of extra CPU (about 8% for
10 s) while the browser compiles the keyword model's code, which without the VAD happens right
after loading instead. Later speech does not repeat it.

On the full page the site's own animations take most of a core in headless Chromium, so these
differences cannot be seen there; the numbers above are for the listener alone.

`&wakeLog=1` shows the same numbers live: the share of the audio the keyword model got and the
milliseconds of work per second of audio, for the model and for the VAD.
