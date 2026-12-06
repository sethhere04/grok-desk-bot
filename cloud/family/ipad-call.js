// v1.16.0 kitchen iPad call audio: the iPad's own mic + speaker for the SAME Grok Bot call on the Mac that the
// Echo Dot's "hey grok" opens. Audio goes over the page's existing WebSocket to the desk worker, which relays it
// to the Mac bridge. Wire format both ways: 1 byte 0x01 + 16 kHz mono signed 16-bit little-endian PCM.
// The pure parts (Resampler, Packer, decode) have no DOM and are shared with the Node tests.
(function (root) {
  'use strict';
  const RATE = 16000;
  const FRAME = 1280;          // 80 ms at 16 kHz per frame sent to the bridge
  const KIND = 0x01;
  const JITTER_S = 0.12;       // playback cushion against network jitter
  const MAX_AHEAD_S = 1.0;     // drop Grok audio that would play more than 1 s late

  /** Streaming windowed-sinc resampler (any rate -> 16 kHz) with an anti-alias low-pass. */
  class Resampler {
    constructor(inRate, outRate = RATE, taps = 32) {
      this.inRate = inRate; this.outRate = outRate;
      this.step = inRate / outRate;
      this.half = taps / 2;
      this.fc = Math.min(0.5, (outRate / inRate) * 0.5) * 0.92; // cycles per input sample
      this.hist = new Float32Array(0);
      this.pos = this.half;
    }
    kernel(d) {
      const w = 0.5 + 0.5 * Math.cos(Math.PI * d / this.half); // Hann window
      const x = 2 * this.fc * d;
      return (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)) * w;
    }
    push(input) {
      if (this.inRate === this.outRate) return Float32Array.from(input);
      const h = new Float32Array(this.hist.length + input.length);
      h.set(this.hist); h.set(input, this.hist.length);
      const out = [];
      while (this.pos + this.half < h.length) {
        const c = this.pos, base = Math.floor(c);
        let acc = 0, norm = 0;
        for (let i = base - this.half + 1; i <= base + this.half; i++) {
          if (i < 0) continue;
          const k = this.kernel(c - i);
          acc += h[i] * k; norm += k;
        }
        out.push(norm ? acc / norm : 0);
        this.pos += this.step;
      }
      const drop = Math.max(0, Math.floor(this.pos) - this.half);
      this.hist = h.slice(drop);
      this.pos -= drop;
      return Float32Array.from(out);
    }
  }

  /** Collects 16 kHz float samples and emits 80 ms binary frames. */
  class Packer {
    constructor(frame = FRAME) { this.frame = frame; this.buf = new Float32Array(frame); this.n = 0; }
    push(samples, emit) {
      for (let i = 0; i < samples.length; i++) {
        this.buf[this.n++] = samples[i];
        if (this.n === this.frame) { emit(encode(this.buf)); this.n = 0; }
      }
    }
  }
  function encode(f32) {
    const ab = new ArrayBuffer(1 + f32.length * 2);
    const dv = new DataView(ab);
    dv.setUint8(0, KIND);
    for (let i = 0; i < f32.length; i++) {
      const v = Math.max(-1, Math.min(1, f32[i]));
      dv.setInt16(1 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
    }
    return ab;
  }
  /** Binary frame -> Float32 samples (null if it isn't an audio frame). */
  function decode(ab) {
    if (!ab || ab.byteLength < 3) return null;
    const dv = new DataView(ab);
    if (dv.getUint8(0) !== KIND) return null;
    const n = (ab.byteLength - 1) >> 1;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = dv.getInt16(1 + i * 2, true) / 0x8000;
    return out;
  }

  function supported() {
    const g = typeof window !== 'undefined' ? window : {};
    return !!(g.isSecureContext && g.navigator && g.navigator.mediaDevices && g.navigator.mediaDevices.getUserMedia && (g.AudioContext || g.webkitAudioContext));
  }

  /**
   * One iPad call. prepare() must run inside the tap (iOS only starts audio from a gesture); then await start(),
   * which asks for the mic. Frames go to onFrame only while .sending is true (set when the bridge says "live").
   */
  function create(opts) {
    const s = {
      sending: false, active: false, ctx: null, stream: null, nodes: [], wakeLock: null,
      resampler: null, packer: new Packer(), nextTime: 0, stopped: false,
      onFrame: opts.onFrame, onEnded: opts.onEnded || (() => {}),
      prepare() {
        const AC = window.AudioContext || window.webkitAudioContext;
        try { this.ctx = new AC({ latencyHint: 'interactive' }); } catch { this.ctx = new AC(); }
        try { this.ctx.resume(); } catch { /* resumes after start */ }
        this.ctx.onstatechange = () => { if (this.ctx && !this.stopped && this.ctx.state !== 'running' && this.ctx.state !== 'closed') { try { this.ctx.resume(); } catch {} } };
      },
      async start() {
        if (!this.ctx) this.prepare();
        this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }, video: false });
        if (this.stopped) { this.releaseMic(); return; }
        const ctx = this.ctx;
        if (ctx.state !== 'running') { try { await ctx.resume(); } catch {} }
        this.resampler = new Resampler(ctx.sampleRate);
        const src = ctx.createMediaStreamSource(this.stream);
        const sink = ctx.createGain(); sink.gain.value = 0; sink.connect(ctx.destination);
        const take = (f32) => {
          if (!this.sending || this.stopped) return;
          this.packer.push(this.resampler.push(f32), (ab) => { try { this.onFrame(ab); } catch {} });
        };
        let node;
        if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
          await ctx.audioWorklet.addModule('/family/mic-worklet.js');
          node = new AudioWorkletNode(ctx, 'grok-mic', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
          node.port.onmessage = (e) => take(e.data);
        } else {
          node = ctx.createScriptProcessor(2048, 1, 1);
          node.onaudioprocess = (e) => take(e.inputBuffer.getChannelData(0).slice(0));
        }
        src.connect(node); node.connect(sink);
        this.nodes = [src, node, sink];
        for (const t of this.stream.getAudioTracks()) t.addEventListener('ended', () => { if (!this.stopped) this.onEnded('mic_stopped'); });
        this.active = true;
        this.keepAwake();
        if (this.stopped) this.stop();
      },
      /** Grok's voice from the bridge. */
      play(ab) {
        const ctx = this.ctx;
        if (!ctx || this.stopped || ctx.state === 'closed') return;
        const f = decode(ab);
        if (!f || !f.length) return;
        const now = ctx.currentTime;
        if (this.nextTime < now + 0.02) this.nextTime = now + JITTER_S;
        if (this.nextTime > now + MAX_AHEAD_S) return; // too far behind: skip to catch up
        const buf = ctx.createBuffer(1, f.length, RATE);
        if (buf.copyToChannel) buf.copyToChannel(f, 0); else buf.getChannelData(0).set(f);
        const node = ctx.createBufferSource();
        node.buffer = buf; node.connect(ctx.destination); node.start(this.nextTime);
        this.nextTime += f.length / RATE;
      },
      async keepAwake() {
        try { if (navigator.wakeLock && !this.wakeLock && !this.stopped) { this.wakeLock = await navigator.wakeLock.request('screen'); this.wakeLock.addEventListener('release', () => { this.wakeLock = null; }); } } catch { /* not allowed or unsupported */ }
      },
      releaseMic() { if (this.stream) { for (const t of this.stream.getTracks()) { try { t.stop(); } catch {} } this.stream = null; } },
      stop() {
        this.stopped = true; this.sending = false; this.active = false;
        for (const n of this.nodes) { try { n.disconnect(); } catch {} if (n.port) n.port.onmessage = null; }
        this.nodes = [];
        this.releaseMic();
        if (this.wakeLock) { try { this.wakeLock.release(); } catch {} this.wakeLock = null; }
        if (this.ctx) { const c = this.ctx; this.ctx = null; try { c.close(); } catch {} }
      },
    };
    return s;
  }

  const api = { RATE, FRAME, KIND, Resampler, Packer, encode, decode, supported, create };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.IpadCall = api;
})(typeof window !== 'undefined' ? window : globalThis);
