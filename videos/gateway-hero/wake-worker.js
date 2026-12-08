/* Local inference only. No microphone samples are uploaded or retained (with ?vad=1, the last 0.8 s
   stays in memory so the start of a phrase is not lost; it is dropped as new audio comes in). */
const ASSETS = new URL("./assets/wake/sherpa-onnx-1.13.3/", self.location.href).href;
// ?vad=1 (passed on by voice.js): a Silero voice activity detector decides which audio reaches the
// keyword model, so the model rests while nobody speaks. Without it every block goes to the model.
const VAD = new URLSearchParams(self.location.search).get("vad") === "1";
const VAD_RUNTIME = new URL("./assets/vad/onnxruntime-web-1.31.1/", self.location.href).href;
const VAD_MODEL = new URL("./assets/vad/silero-vad-6.3/silero_vad_16k_op15.onnx", self.location.href).href;
let detector, stream, keywordText, epoch = 0, gate = null, kwsReady = false, vadReady = !VAD;
const fail = error => self.postMessage({ type: "error", message: String(error) });
const announce = () => { if (kwsReady && vadReady) self.postMessage({ type: "ready", vad: VAD }); };
// The exported Emscripten runtime reads this global in this classic worker.
var Module = {
  locateFile: name => ASSETS + name,
  mainScriptUrlOrBlob: ASSETS + "sherpa-onnx-wasm-kws-main.js",
  onAbort: fail,
  onRuntimeInitialized() {
    try {
      detector = createKws(Module, {
        featConfig: { samplingRate: 16000, featureDim: 80 },
        modelConfig: {
          transducer: {
            encoder: "./encoder-epoch-12-avg-2-chunk-16-left-64.onnx",
            decoder: "./decoder-epoch-12-avg-2-chunk-16-left-64.onnx",
            joiner: "./joiner-epoch-12-avg-2-chunk-16-left-64.onnx",
          },
          tokens: "./tokens.txt", numThreads: 1, provider: "cpu", debug: 0,
          modelType: "zipformer2", modelingUnit: "bpe", bpeVocab: "",
        },
        keywords: keywordText, maxActivePaths: 8, numTrailingBlanks: 1,
        // Calibrate against booth recordings: higher threshold reduces false wakes.
        keywordsScore: 1.0, keywordsThreshold: 0.15,
      });
      if (!detector.handle) throw new Error("Keyword model initialization failed");
      stream = detector.createStream();
      kwsReady = true;
      announce();
    } catch (error) { fail(error); }
  },
};

// Decodes what the stream holds; true when it heard the wake phrase (the stream then starts over).
const decodeReady = () => {
  while (detector.isReady(stream)) {
    detector.decode(stream);
    const phrase = { Hei_Nadi: "Hei Nadi" }[detector.getResult(stream).keyword];
    if (phrase) {
      self.postMessage({ type: "wake", phrase, epoch });
      stream.free(); stream = detector.createStream();
      return true;
    }
  }
  return false;
};
// sherpa resamples the native microphone rate, preserving continuity.
const feed = (sampleRate, samples) => { stream.acceptWaveform(sampleRate, samples); return decodeReady(); };
const restart = () => { stream.free(); stream = detector.createStream(); };

// Without the VAD: every block goes to the keyword model, as it always has. kwsMs is what it cost.
const handlePlain = (data) => {
  try {
    if (data.type === "reset") { epoch = data.epoch; restart(); }
    else if (data.type === "audio" && data.epoch === epoch) {
      const seconds = data.samples.length / data.sampleRate;
      const started = performance.now();
      feed(data.sampleRate, data.samples);
      self.postMessage({ type: "processed", epoch, seconds, fed: seconds, kwsMs: performance.now() - started });
    }
  } catch (error) { fail(error); }
};

// With the VAD: the block goes to Silero first, and only speech, with a little audio on either
// side, goes on to the keyword model. Each piece of speech gets a fresh keyword stream.
const handleGated = async (data) => {
  if (data.type === "reset") { epoch = data.epoch; restart(); gate.reset(); return; }
  if (data.type !== "audio" || data.epoch !== epoch) return;
  const seconds = data.samples.length / data.sampleRate;
  const started = performance.now();
  const { send, speech, ended } = await gate.push(data.samples, data.sampleRate);
  const checked = performance.now();
  let fed = 0, woke = false;
  for (const block of send) {
    fed += block.samples.length / block.sampleRate;
    if (feed(block.sampleRate, block.samples)) { woke = true; gate.reset(); break; }
  }
  // When the speech is over, let the model finish what it heard, then start the next piece afresh.
  if (ended && !woke) {
    stream.inputFinished();
    if (!decodeReady()) restart();
  }
  self.postMessage({ type: "processed", epoch, seconds, fed, speech, vadMs: checked - started, kwsMs: performance.now() - checked });
};

let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  if (!detector || !stream || !vadReady) return;
  if (!VAD) { handlePlain(data); return; }
  // Silero answers asynchronously, so blocks and resets are handled strictly one after another.
  queue = queue.then(() => handleGated(data)).catch(fail);
};

// Silero VAD v6 on 16 kHz audio: 512 new samples per call plus the last 64 of the previous call,
// and a recurrent state carried from call to call. Opens at 0.5 and stays open above 0.35, the
// thresholds Silero uses by default.
const VAD_RATE = 16000, FRAME = 512, CONTEXT = 64;
const OPEN = 0.5, STAY = 0.35;
// Audio kept from before speech starts, so the start of "Hei" is not cut off, and audio still sent
// after it stops, so the keyword model sees the phrase end.
const PRE_ROLL = 0.8, HANG_OVER = 0.8;

// Linear-interpolation resampler to 16 kHz that carries its position across blocks.
function createResampler(target) {
  let rate = 0, carry = new Float32Array(0), phase = 0;
  return (input, inRate) => {
    if (inRate === target) return input;
    if (inRate !== rate) { rate = inRate; carry = new Float32Array(0); phase = 0; }
    const data = new Float32Array(carry.length + input.length);
    data.set(carry); data.set(input, carry.length);
    const step = inRate / target;
    const out = new Float32Array(Math.max(0, Math.ceil((data.length - 1 - phase) / step)));
    let t = phase, n = 0;
    while (t + 1 < data.length && n < out.length) {
      const i = Math.floor(t), f = t - i;
      out[n++] = data[i] * (1 - f) + data[i + 1] * f;
      t += step;
    }
    const keep = Math.floor(t);
    carry = data.slice(keep);
    phase = t - keep;
    return out.subarray(0, n);
  };
}

function createGate(session) {
  const sr = new ort.Tensor("int64", BigInt64Array.from([BigInt(VAD_RATE)]), []);
  let state, context, pending, resample, open, quiet, history, historySeconds;
  const reset = () => {
    state = new Float32Array(2 * 128); context = new Float32Array(CONTEXT); pending = new Float32Array(0);
    resample = createResampler(VAD_RATE); open = false; quiet = 0; history = []; historySeconds = 0;
  };
  reset();
  const probability = async (frame) => {
    const input = new Float32Array(CONTEXT + FRAME);
    input.set(context); input.set(frame, CONTEXT);
    const out = await session.run({
      input: new ort.Tensor("float32", input, [1, CONTEXT + FRAME]),
      state: new ort.Tensor("float32", state, [2, 1, 128]),
      sr,
    });
    state = out.stateN.data;
    context = input.slice(-CONTEXT);
    return out.output.data[0];
  };
  return {
    reset,
    async push(samples, sampleRate) {
      const seconds = samples.length / sampleRate;
      const audio = resample(samples, sampleRate);
      const joined = new Float32Array(pending.length + audio.length);
      joined.set(pending); joined.set(audio, pending.length);
      const wasOpen = open;
      let opened = false, ended = false, offset = 0;
      for (; offset + FRAME <= joined.length; offset += FRAME) {
        const p = await probability(joined.subarray(offset, offset + FRAME));
        if (!open && p >= OPEN) { open = true; opened = true; quiet = 0; }
        else if (open) {
          quiet = p >= STAY ? 0 : quiet + FRAME / VAD_RATE;
          if (quiet >= HANG_OVER) { open = false; ended = true; }
        }
      }
      pending = joined.slice(offset);
      const block = { samples, sampleRate };
      // Speech that starts in this block brings the audio from just before it.
      const send = !wasOpen && opened ? [...history, block] : wasOpen || opened ? [block] : [];
      history.push(block); historySeconds += seconds;
      while (history.length > 1 && historySeconds - history[0].samples.length / history[0].sampleRate >= PRE_ROLL) {
        historySeconds -= history[0].samples.length / history[0].sampleRate;
        history.shift();
      }
      return { send, speech: open, ended: ended && !open };
    },
  };
}

if (VAD) {
  // onnxruntime-web runs Silero here, on one thread, from files served by this site.
  (async () => {
    importScripts(VAD_RUNTIME + "ort.wasm.min.js");
    ort.env.logLevel = "error";
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = { mjs: VAD_RUNTIME + "ort-wasm-simd-threaded.js", wasm: VAD_RUNTIME + "ort-wasm-simd-threaded.wasm" };
    const response = await fetch(VAD_MODEL);
    if (!response.ok) throw new Error("Voice activity model failed to load");
    const session = await ort.InferenceSession.create(new Uint8Array(await response.arrayBuffer()), { executionProviders: ["wasm"] });
    gate = createGate(session);
    vadReady = true;
    announce();
  })().catch(fail);
}

fetch(ASSETS + "keywords.txt?v=hei-tolerant-2").then(response => {
  if (!response.ok) throw new Error("Keyword definitions failed to load");
  return response.text();
}).then(text => {
  // The WASM API expects the keyword definitions, not a filesystem path.
  keywordText = text;
  importScripts(ASSETS + "sherpa-onnx-kws.js", ASSETS + "sherpa-onnx-wasm-kws-main.js");
}).catch(fail);
