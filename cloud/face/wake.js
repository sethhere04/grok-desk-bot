// Optional in-browser wake word (v1.6.3): openWakeWord ONNX models on onnxruntime-web (WASM, 1 thread).
// Off by default. Everything (runtime, wasm, models) is loaded from this origin under /face/wake/ only
// when the toggle is on. Audio never leaves the page: on a detection it calls onWake(), and app.js starts
// the same speech recognition the push-to-talk button uses.
(function (root) {
  'use strict';
  const SR16 = 16000, CHUNK = 1280, MEL_CTX = 160 * 3, MEL_WIN = 76, MEL_STEP = 8, EMB_WIN = 16;
  const BASE = '/face/wake/';
  const MODELS = { mel: BASE + 'melspectrogram.onnx', emb: BASE + 'embedding_model.onnx', word: BASE + 'hey_jarvis_v0.1.onnx' };
  const WAKE_LABEL = 'hey jarvis';
  // Smallest wasm module using a SIMD op (v128): onnxruntime-web >= 1.19 needs SIMD.
  const SIMD_PROBE = [0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11];

  /** Why the wake word cannot run here, or null when it can. */
  function unsupportedReason(w) {
    w = w || root;
    try {
      if (!w.WebAssembly || typeof w.WebAssembly.validate !== 'function') return 'no WebAssembly';
      if (!w.WebAssembly.validate(new Uint8Array(SIMD_PROBE))) return 'browser too old (no WebAssembly SIMD)';
      if (!w.navigator || !w.navigator.mediaDevices || typeof w.navigator.mediaDevices.getUserMedia !== 'function') return 'no microphone API (needs https)';
      if (!(w.AudioContext || w.webkitAudioContext)) return 'no Web Audio';
      if (!(w.SpeechRecognition || w.webkitSpeechRecognition)) return 'no speech recognition for the question';
      if (typeof w.BigInt64Array !== 'function') return 'browser too old';
    } catch { return 'browser check failed'; }
    return null;
  }

  /** Linear-interpolating resampler to 16 kHz with carry-over between blocks. */
  function makeResampler(fromRate) {
    const ratio = fromRate / SR16;
    let pos = 1, last = 0; // pos indexes [last, ...block]
    return function (input) {
      const n = input.length + 1, out = [];
      const at = (i) => (i === 0 ? last : input[i - 1]);
      while (pos + 1 < n || (pos + 1 === n && pos === Math.floor(pos))) {
        const i = Math.floor(pos), f = pos - i;
        out.push(f === 0 ? at(i) : at(i) + (at(i + 1) - at(i)) * f);
        pos += ratio;
      }
      pos -= n - 1;
      if (input.length) last = input[input.length - 1];
      return Float32Array.from(out);
    };
  }

  /** Streaming openWakeWord feature pipeline. sessions: {mel, emb, word} with run(feeds) like ort.InferenceSession;
   *  makeTensor(type, data, dims). Feed 16 kHz float samples in [-1, 1]; returns scores for each completed 80 ms chunk. */
  class Pipeline {
    constructor(sessions, makeTensor) {
      this.s = sessions; this.T = makeTensor;
      this.raw = new Float32Array(0);           // int16-scale samples, kept for mel context
      this.pending = 0;                         // samples not yet turned into a chunk
      this.mel = []; for (let i = 0; i < MEL_WIN; i++) this.mel.push(new Float32Array(32).fill(1));
      this.emb = []; for (let i = 0; i < EMB_WIN; i++) this.emb.push(new Float32Array(96));
      this.chunks = 0;
    }
    async push(samples16k) {
      const add = new Float32Array(samples16k.length);
      for (let i = 0; i < samples16k.length; i++) add[i] = Math.max(-1, Math.min(1, samples16k[i])) * 32767;
      const merged = new Float32Array(this.raw.length + add.length); merged.set(this.raw); merged.set(add, this.raw.length);
      this.raw = merged; this.pending += add.length;
      const scores = [];
      while (this.pending >= CHUNK) {
        const end = this.raw.length - (this.pending - CHUNK);
        const start = Math.max(0, end - CHUNK - MEL_CTX);
        this.pending -= CHUNK;
        scores.push(await this._chunk(this.raw.subarray(start, end)));
      }
      const keep = CHUNK + MEL_CTX + this.pending;
      if (this.raw.length > keep) this.raw = this.raw.slice(this.raw.length - keep);
      return scores;
    }
    async _chunk(audio) {
      const s = this.s, T = this.T;
      const melOut = await s.mel.run({ [s.mel.inputNames[0]]: T('float32', Float32Array.from(audio), [1, audio.length]) });
      const m = melOut[s.mel.outputNames[0]].data; const frames = m.length / 32;
      for (let f = 0; f < frames; f++) { const row = new Float32Array(32); for (let k = 0; k < 32; k++) row[k] = m[f * 32 + k] / 10 + 2; this.mel.push(row); }
      if (this.mel.length > 970) this.mel.splice(0, this.mel.length - 970);
      const win = new Float32Array(MEL_WIN * 32); const from = this.mel.length - MEL_WIN;
      for (let f = 0; f < MEL_WIN; f++) win.set(this.mel[from + f], f * 32);
      const embOut = await s.emb.run({ [s.emb.inputNames[0]]: T('float32', win, [1, MEL_WIN, 32, 1]) });
      this.emb.push(Float32Array.from(embOut[s.emb.outputNames[0]].data)); if (this.emb.length > EMB_WIN) this.emb.shift();
      const feat = new Float32Array(EMB_WIN * 96); this.emb.forEach((e, i) => feat.set(e, i * 96));
      const wOut = await s.word.run({ [s.word.inputNames[0]]: T('float32', feat, [1, EMB_WIN, 96]) });
      this.chunks++;
      return this.chunks <= 5 ? 0 : wOut[s.word.outputNames[0]].data[0]; // like openWakeWord: ignore the first 5 chunks
    }
  }

  /** Threshold + cooldown + suppression gate. Returns true when this score should fire. */
  function makeGate(opts) {
    const threshold = opts.threshold ?? 0.5, cooldownMs = opts.cooldownMs ?? 2500, now = opts.now || (() => Date.now());
    let until = 0;
    return {
      check(score, suppressed) {
        const t = now();
        if (suppressed || t < until) return false;
        if (score >= threshold) { until = t + cooldownMs; return true; }
        return false;
      },
      hold(ms) { until = Math.max(until, now() + ms); },
    };
  }

  // ---- v1.6.4 conversation follow-up mode ----
  const STOP_RE = /^(?:(?:ok(?:ay)?|alright|all right|no|nope|thanks|thank you|cool|great|got it)\s+)*(?:that'?s (?:all|it|everything|enough)(?: for now)?|that will be all|that'?ll be all|stop(?: listening)?|never ?mind|cancel|quit|exit|goodbye|good bye|bye|i'?m (?:done|good|all set)|we'?re done|nothing(?: else)?|no thanks?|no thank you|thanks|thank you|nope|no)(?:\s+(?:thanks|thank you|grok|jarvis|bye))*$/;
  /** True for "that's all", "thanks, that's it", "stop", "never mind"... (handled locally, never sent to /ask). */
  function isStopPhrase(text) {
    const t = String(text || '').toLowerCase().replace(/[’‘]/g, "'").replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim();
    return !!t && t.length <= 40 && STOP_RE.test(t);
  }
  /** Pure state machine. States: off (wake-word waiting) | awaiting (voice turn sent, reply pending) |
   *  speaking | gap (reply audio ended, short delay before reopening) | listening (follow-up open).
   *  step(state, event, enabled) -> { state, action } ; action: none | listen | ask | end | end_ok */
  function convoStep(state, ev, enabled) {
    const out = (s, a) => ({ state: s, action: a || 'none' });
    switch (ev.type) {
      case 'sent': return ev.voice && enabled ? out('awaiting') : out('off');
      case 'reply_start': return state === 'awaiting' || state === 'gap' ? out('speaking') : out(state);
      case 'reply_end': return state === 'speaking' || state === 'awaiting' ? out('gap') : out(state);
      case 'gap_done': return state === 'gap' && enabled ? out('listening', 'listen') : state === 'gap' ? out('off', 'end') : out(state);
      case 'heard': {
        if (state !== 'listening') return out(state);
        const t = String(ev.text || '').trim();
        if (!t) return out('off', 'end');                  // ~8 s of silence
        if (isStopPhrase(t)) return out('off', 'end_ok');  // "that's all"
        return out('listening', 'ask');                   // app sends it; 'sent' then moves to awaiting
      }
      case 'timeout': case 'error': case 'cancel': return out('off', state === 'off' ? 'none' : 'end');
      default: return out(state);
    }
  }
  const FOLLOWUP = { gapMs: 700, silenceMs: 8000, endPauseMs: 1200, maxMs: 30000, replyTimeoutMs: 60000 };

  /** Barge-in: voice energy over the face's own (echo-cancelled) playback level. feed(rms, dtMs, speaking) -> true = interrupt.
   *  Echo guard: learns the speaker bleed during the first warmupMs of each reply, then needs ratio x that level
   *  (and at least minLevel) sustained for holdMs. */
  function makeBargeIn(o) {
    o = Object.assign({ minLevel: 0.04, ratio: 3, holdMs: 300, warmupMs: 600 }, o || {});
    let t = 0, base = 0, above = 0, fired = false;
    return {
      feed(rms, dt, speaking) {
        if (!speaking) { t = 0; base = 0; above = 0; fired = false; return false; }
        t += dt;
        if (t <= o.warmupMs) { base = Math.max(base * 0.9, rms); return false; }
        const need = Math.max(o.minLevel, base * o.ratio);
        if (rms > need) above += dt; else { above = 0; base = base * 0.98 + rms * 0.02; }
        if (!fired && above >= o.holdMs) { fired = true; return true; }
        return false;
      },
    };
  }
  /** Fields added to /ask for conversation-mode voice turns so the responder replies like a voice assistant. */
  function voiceAskFields(followUp) {
    return { mode: followUp ? 'conversation_followup' : 'conversation', style: 'spoken' };
  }

  let ortPromise = null;
  function loadOrt() {
    if (root.ort) return Promise.resolve(root.ort);
    if (ortPromise) return ortPromise;
    ortPromise = new Promise((res, rej) => {
      const s = document.createElement('script'); s.src = BASE + 'ort.wasm.min.js';
      s.onload = () => (root.ort ? res(root.ort) : rej(new Error('ort missing')));
      s.onerror = () => { ortPromise = null; rej(new Error('could not load runtime')); };
      document.head.appendChild(s);
    });
    return ortPromise;
  }

  /** Browser listener. opts: {onWake(score), onState(state, detail), suppressed(): bool, threshold, cooldownMs} */
  function createListener(opts) {
    let ctx = null, stream = null, node = null, src = null, sink = null, pipe = null, sessions = null;
    let running = false, busy = false, queue = [], paused = false;
    const gate = makeGate(opts);
    const state = (s, d) => { try { opts.onState && opts.onState(s, d); } catch {} };
    async function ensureModels() {
      if (sessions) return sessions;
      state('loading', 'Loading wake word…');
      const ort = await loadOrt();
      ort.env.wasm.wasmPaths = BASE; ort.env.wasm.numThreads = 1; ort.env.wasm.proxy = false;
      const o = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
      const [mel, emb, word] = await Promise.all([MODELS.mel, MODELS.emb, MODELS.word].map((u) => ort.InferenceSession.create(u, o)));
      sessions = { mel, emb, word, ort };
      return sessions;
    }
    async function pump() {
      if (busy) return; busy = true;
      try {
        while (queue.length && running) {
          const block = queue.shift();
          if (paused) continue;
          const scores = await pipe.push(block);
          if (opts.onScore) for (const sc of scores) opts.onScore(sc); // tuning hook (unused by the face)
          for (const sc of scores) if (gate.check(sc, paused || (opts.suppressed && opts.suppressed()))) { state('triggered', sc); opts.onWake && opts.onWake(sc); }
        }
      } catch (e) { state('error', 'Wake word stopped: ' + (e && e.message || 'error')); stop(); }
      finally { busy = false; }
    }
    async function start() {
      if (running) return true;
      const why = unsupportedReason(); if (why) { state('unsupported', why); return false; }
      try {
        const S = await ensureModels();
        const AC = root.AudioContext || root.webkitAudioContext;
        ctx = ctx || new AC();
        if (ctx.state === 'suspended') await ctx.resume();
        stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
        src = ctx.createMediaStreamSource(stream);
        node = ctx.createScriptProcessor(4096, 1, 1);
        sink = ctx.createGain(); sink.gain.value = 0;
        const rs = makeResampler(ctx.sampleRate);
        pipe = new Pipeline(S, (t, d, dims) => new S.ort.Tensor(t, d, dims));
        node.onaudioprocess = (ev) => {
          if (!running) return;
          const d = ev.inputBuffer.getChannelData(0);
          if (opts.onLevel) { let a = 0; for (let i = 0; i < d.length; i++) a += d[i] * d[i]; try { opts.onLevel(Math.sqrt(a / d.length), (d.length / ctx.sampleRate) * 1000); } catch {} }
          queue.push(rs(d));
          if (queue.length > 8) queue.splice(0, queue.length - 8); // slow device: drop old audio, never pile up
          pump();
        };
        src.connect(node); node.connect(sink); sink.connect(ctx.destination);
        running = true; paused = false; gate.hold(1500);
        state('listening', `Say "${WAKE_LABEL}"`);
        return true;
      } catch (e) {
        const n = e && e.name;
        stop();
        state('error', n === 'NotAllowedError' || n === 'SecurityError' ? 'Microphone blocked for the wake word.' : 'Wake word could not start: ' + (e && e.message || n || 'error'));
        return false;
      }
    }
    function release() {
      try { src && src.disconnect(); node && node.disconnect(); sink && sink.disconnect(); } catch {}
      if (node) node.onaudioprocess = null;
      if (stream) for (const t of stream.getTracks()) try { t.stop(); } catch {}
      stream = src = node = sink = null; queue = [];
    }
    function stop() { running = false; release(); state('off'); }
    return {
      start, stop,
      pause() { paused = true; queue = []; },
      resume(holdMs) { paused = false; gate.hold(holdMs ?? 1200); },
      releaseMic() { running = false; release(); },  // free the mic for speech recognition (iOS), start() re-opens it
      get running() { return running; }, get paused() { return paused; },
    };
  }

  const api = { isStopPhrase, convoStep, FOLLOWUP, makeBargeIn, voiceAskFields, unsupportedReason, makeResampler, Pipeline, makeGate, createListener, WAKE_LABEL, MODELS, BASE, CHUNK };
  root.GrokWake = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
