// Procedural sounds + voices (AI clip treatment, retro beep-speak) for the face. No audio files: everything is synthesized with
// Web Audio (oscillators, envelopes, a bitcrusher and a ring modulator), written for this project.
// Voices: "ai" (default) = HA Cloud TTS clip from /tts (JennyNeural, assistant style) played through
// Web Audio with the "sample A" treatment (+3.5% rate, chorus + slow flanger shimmer, high shelf,
// two-tone chirp intro, mouth driven by an AnalyserNode). If /tts fails it falls back to the plain
// browser voice at normal pitch (or silent text). "retro" = our own beep-speak babble
// (one bitcrushed, ring-modulated blip per syllable, no words), "off" = text only.
(function (root) {
  'use strict';
  const MASTER = 0.18; // overall loudness; individual sounds stay well below clipping
  let ctx = null, out = null, crush = null;
  const prefs = { voice: 'ai', sounds: true, muted: false };

  function ac() {
    if (ctx) return ctx;
    const AC = root.AudioContext || root.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    out = ctx.createGain(); out.gain.value = MASTER;
    const comp = ctx.createDynamicsCompressor(); comp.threshold.value = -12; comp.ratio.value = 6;
    out.connect(comp).connect(ctx.destination);
    // 4-bit-ish bitcrusher curve shared by the retro voice.
    crush = new Float32Array(1024);
    for (let i = 0; i < 1024; i++) { const x = i / 511.5 - 1; crush[i] = Math.round(x * 7) / 7; }
    return ctx;
  }
  /** Call from a user gesture (tap, key): browsers keep audio locked until then. */
  function unlock() { const c = ac(); if (c && c.state === 'suspended') c.resume().catch(() => {}); }
  const can = () => !prefs.muted && ctx && ctx.state === 'running';

  /** One enveloped tone. f0 -> f1 glide, type sine|square|triangle|sawtooth. */
  function tone({ f0, f1 = f0, dur = 0.08, type = 'sine', vol = 0.6, at = 0, attack = 0.005, vibrato = 0 }) {
    const t = ctx.currentTime + at;
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    if (vibrato) { const l = ctx.createOscillator(), lg = ctx.createGain(); l.frequency.value = vibrato; lg.gain.value = f0 * 0.06; l.connect(lg).connect(o.frequency); l.start(t); l.stop(t + dur + 0.05); }
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(out);
    o.start(t); o.stop(t + dur + 0.02);
  }
  const seq = (notes, step = 0.07, base = {}) => notes.forEach((f, i) => tone({ ...base, f0: f, f1: f * (base.glide || 1), at: i * step }));

  const SOUNDS = {
    listenStart: () => seq([660, 990], 0.07, { type: 'triangle', dur: 0.07, vol: 0.5 }),
    followUp: () => seq([784, 1047], 0.09, { type: 'sine', dur: 0.12, vol: 0.28 }), // soft "go ahead" cue
    listenStop: () => seq([990, 620], 0.07, { type: 'triangle', dur: 0.07, vol: 0.5 }),
    sent: () => tone({ f0: 700, f1: 1400, dur: 0.12, type: 'sine', vol: 0.45 }),
    thinkTick: () => tone({ f0: 520, f1: 560, dur: 0.05, type: 'sine', vol: 0.12 }),
    reply: () => seq([880, 1320, 1760], 0.055, { type: 'square', dur: 0.05, vol: 0.18 }),
    urgent: () => { seq([1046, 784, 1046, 784], 0.16, { type: 'square', dur: 0.12, vol: 0.22 }); },
    error: () => { tone({ f0: 150, f1: 110, dur: 0.28, type: 'square', vol: 0.25, vibrato: 30 }); },
    happy: () => seq([784, 988, 1175, 1568], 0.06, { type: 'triangle', dur: 0.08, vol: 0.4 }),
    amused: () => seq([1200, 1500, 1200, 1500, 1800], 0.045, { type: 'square', dur: 0.04, vol: 0.16 }),
    curious: () => tone({ f0: 500, f1: 1300, dur: 0.32, type: 'triangle', vol: 0.4, vibrato: 7 }),
    skeptical: () => { tone({ f0: 700, f1: 520, dur: 0.18, type: 'triangle', vol: 0.35 }); tone({ f0: 520, f1: 600, dur: 0.16, type: 'triangle', vol: 0.3, at: 0.2 }); },
    concerned: () => tone({ f0: 620, f1: 330, dur: 0.4, type: 'sine', vol: 0.35, vibrato: 5 }),
    sleepy: () => { tone({ f0: 440, f1: 220, dur: 0.6, type: 'sine', vol: 0.3 }); },
    neutral: () => tone({ f0: 880, dur: 0.06, type: 'sine', vol: 0.3 }),
    chirp: () => { tone({ f0: 1400, f1: 2600, dur: 0.06, type: 'sine', vol: 0.3 }); tone({ f0: 2000, f1: 1200, dur: 0.06, type: 'sine', vol: 0.25, at: 0.07 }); },
    blip: () => tone({ f0: 1700, dur: 0.03, type: 'square', vol: 0.08 }),
  };
  function play(name) {
    if (!prefs.sounds || !can() || !SOUNDS[name]) return false;
    try { SOUNDS[name](); return true; } catch { return false; }
  }

  // Subtle "thinking" tick loop; stops on its own after 25 s.
  let thinkTimer = null, thinkUntil = 0;
  function thinking(on) {
    clearInterval(thinkTimer); thinkTimer = null;
    if (!on) return;
    thinkUntil = Date.now() + 25_000;
    thinkTimer = setInterval(() => { if (Date.now() > thinkUntil) return thinking(false); play('thinkTick'); }, 1100);
  }

  // ---- voices ----
  // Plain browser voice (fallback only): normal pitch and rate, a natural-sounding English voice if any.
  let fallbackVoice = null;
  const PREFERRED = [/Jenny/i, /Aria/i, /Samantha/i, /Ava/i, /Google US English/i, /Microsoft (Jenny|Aria)/i];
  function pickVoice() {
    const ss = root.speechSynthesis;
    if (!ss) return null;
    const vs = ss.getVoices().filter((v) => /^en/i.test(v.lang));
    for (const re of PREFERRED) { const v = vs.find((x) => re.test(x.name)); if (v) return (fallbackVoice = v); }
    return (fallbackVoice = vs[0] || null);
  }
  if (root.speechSynthesis) { pickVoice(); try { root.speechSynthesis.addEventListener('voiceschanged', pickVoice); } catch {} }
  const phrases = (text) => String(text).replace(/\s+/g, ' ').trim().split(/(?<=[.!?;:])\s+/).filter(Boolean).slice(0, 8);
  /**
   * v1.6.6: split a reply so the first audio starts sooner: [first sentence, the rest], or one piece when the
   * reply is short or a single sentence. A very short first sentence ("Sure.") is joined with the next one.
   */
  function speechChunks(text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t) return [];
    if (t.length < 80) return [t];
    const parts = t.split(/(?<=[.!?])\s+/).filter(Boolean);
    if (parts.length < 2) return [t];
    let first = parts[0], i = 1;
    while (first.length < 25 && i < parts.length - 1) first += ' ' + parts[i++];
    const rest = parts.slice(i).join(' ');
    return rest ? [first, rest] : [first];
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let token = 0, current = null;

  function sayBrowser(text, hooks, my) {
    const ss = root.speechSynthesis;
    if (!ss) return Promise.resolve(false);
    ss.cancel();
    return new Promise((resolve) => {
      const u = new SpeechSynthesisUtterance(String(text));
      if (fallbackVoice) u.voice = fallbackVoice;
      u.pitch = 1; u.rate = 1; u.volume = 1;
      u.onboundary = () => hooks.word && hooks.word();
      u.onend = () => resolve(my === token);
      u.onerror = () => resolve(false);
      try { ss.speak(u); } catch { resolve(false); }
    });
  }

  /** Build the live "sample A" chain: src -> (dry + 2 chorus voices + flanger) -> high shelf -> analyser -> out. */
  function chainA(buffer, fx = true) {
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    if (!fx) { // clean: natural voice, no pitch/chorus/flanger/shelf
      const an = ctx.createAnalyser(); an.fftSize = 512;
      src.connect(an).connect(voiceOut);
      return { src, an, lfos: [] };
    }
    src.playbackRate.value = 1.035; // ~+3.5% pitch (also ~3% quicker; no pitch-shifter worklet needed)
    const sum = ctx.createGain();
    const dry = ctx.createGain(); dry.gain.value = 0.78; src.connect(dry).connect(sum);
    const lfos = [];
    const modDelay = (base, depth, rate, mix, fb = 0) => {
      const d = ctx.createDelay(0.1); d.delayTime.value = base;
      const l = ctx.createOscillator(); l.frequency.value = rate;
      const lg = ctx.createGain(); lg.gain.value = depth; l.connect(lg).connect(d.delayTime);
      const g = ctx.createGain(); g.gain.value = mix;
      src.connect(d).connect(g).connect(sum);
      if (fb) { const f = ctx.createGain(); f.gain.value = fb; d.connect(f).connect(d); }
      lfos.push(l);
    };
    modDelay(0.022, 0.0020, 0.25, 0.22); // chorus voice 1
    modDelay(0.031, 0.0024, 0.35, 0.16); // chorus voice 2
    modDelay(0.0025, 0.0015, 0.25, 0.18, -0.10); // slow flanger shimmer
    const shelf = ctx.createBiquadFilter(); shelf.type = 'highshelf'; shelf.frequency.value = 6000; shelf.gain.value = 2;
    const an = ctx.createAnalyser(); an.fftSize = 512;
    sum.connect(shelf).connect(an).connect(voiceOut);
    return { src, an, lfos };
  }
  let voiceOut = null;
  function ensureVoiceOut() {
    if (voiceOut) return voiceOut;
    voiceOut = ctx.createGain(); voiceOut.gain.value = 0.9;
    const comp = ctx.createDynamicsCompressor(); comp.threshold.value = -10; comp.ratio.value = 4;
    voiceOut.connect(comp).connect(ctx.destination);
    return voiceOut;
  }

  /** Fetch a clip for `text` (POST /tts) and play it with treatment A. Returns false on any failure. */
  async function sayAI(text, hooks, my, fetchClip, chirp = true) {
    if (!ctx || ctx.state !== 'running' || !fetchClip) return false;
    let buf, fx = true;
    try {
      const got = await fetchClip(text);
      if (!got || my !== token) return false;
      const bytes = got instanceof ArrayBuffer ? got : got.bytes;
      if (!(got instanceof ArrayBuffer)) fx = got.fx !== false;
      if (!bytes) return false;
      buf = await ctx.decodeAudioData(bytes);
    } catch { return false; }
    if (my !== token) return false;
    ensureVoiceOut();
    if (chirp && play('chirp')) await sleep(190);
    if (my !== token) return false;
    const { src, an, lfos } = chainA(buf, fx);
    const data = new Uint8Array(an.fftSize);
    let raf = 0;
    const meter = () => {
      an.getByteTimeDomainData(data);
      let peak = 0; for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i] - 128));
      const lvl = Math.min(1, peak / 70);
      if (lvl > 0.12 && hooks.level) hooks.level(lvl);
      raf = requestAnimationFrame(meter);
    };
    return new Promise((resolve) => {
      current = src;
      src.onended = () => { cancelAnimationFrame(raf); lfos.forEach((l) => { try { l.stop(); } catch {} }); if (current === src) current = null; resolve(my === token); };
      lfos.forEach((l) => l.start());
      src.start();
      meter();
    });
  }

  // Retro: beep-speak. Each syllable is a short square blip through a bitcrusher and a ring modulator;
  // pitch follows a hash of the word with a falling contour per sentence and a rise on questions.
  function syllables(w) { const m = w.toLowerCase().match(/[aeiouy]+/g); return Math.max(1, Math.min(4, m ? m.length : 1)); }
  function hash(s) { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return (h >>> 0) / 4294967296; }
  async function sayRetro(text, hooks, my) {
    if (!can()) return false;
    for (const p of phrases(text)) {
      const words = p.split(' ').slice(0, 40), q = /\?$/.test(p);
      for (let wi = 0; wi < words.length; wi++) {
        const n = syllables(words[wi]);
        for (let s = 0; s < n; s++) {
          if (my !== token) return false;
          const contour = q ? 0.85 + 0.4 * (wi / words.length) : 1.15 - 0.3 * (wi / words.length);
          const f = (180 + 220 * hash(words[wi] + s)) * contour;
          const t = ctx.currentTime, dur = 0.075 + 0.03 * hash(words[wi]);
          const o = ctx.createOscillator(), sh = ctx.createWaveShaper(), ring = ctx.createGain(), mod = ctx.createOscillator(), g = ctx.createGain();
          o.type = 'square'; o.frequency.setValueAtTime(f, t); o.frequency.linearRampToValueAtTime(f * (q && wi === words.length - 1 ? 1.4 : 0.92), t + dur);
          sh.curve = crush;
          ring.gain.value = 0; mod.frequency.value = 55 + 40 * hash(p); mod.connect(ring.gain);
          g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.32, t + 0.008); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
          o.connect(sh).connect(ring).connect(g).connect(out);
          o.start(t); mod.start(t); o.stop(t + dur + 0.02); mod.stop(t + dur + 0.02);
          hooks.word && hooks.word();
          await sleep(dur * 1000 + 25);
        }
        await sleep(45);
      }
      await sleep(180);
    }
    return true;
  }

  /** Speak a reply with the chosen voice. hooks: {start, word, level, end}; opts.fetchClip(text) -> ArrayBuffer; opts.chirp=false skips the lead-in chirp. */
  async function say(text, hooks = {}, opts = {}) {
    const my = ++token;
    if (prefs.muted || prefs.voice === 'off' || !text) return false;
    hooks.start && hooks.start();
    let ok = false; speaking = true;
    try {
      if (prefs.voice === 'retro') ok = await sayRetro(text, hooks, my);
      else {
        ok = await sayAI(text, hooks, my, opts.fetchClip, opts.chirp !== false);
        if (!ok && my === token) { lastFallback = true; ok = await sayBrowser(text, hooks, my); } else lastFallback = false;
      }
    } finally { if (my === token) { speaking = false; hooks.end && hooks.end(); } }
    return ok;
  }
  let lastFallback = false, speaking = false;
  function stop() { token++; speaking = false; thinking(false); try { current && current.stop(); } catch {} current = null; try { root.speechSynthesis && root.speechSynthesis.cancel(); } catch {} }

  // v1.6.7: is a light local-voice check due? Only with a local voice URL, never while a clip or a conversation
  // is in progress (the local server handles one request at a time), and not if a real clip was timed recently.
  const VOICE_CHECK_MS = 180_000;
  function voiceCheckDue({ now, lastAt, configured, busy }) {
    return !!configured && !busy && (!lastAt || now - lastAt >= VOICE_CHECK_MS);
  }

  root.GrokFaceAudio = { prefs, unlock, play, thinking, say, stop, pickVoice, speechChunks, voiceCheckDue, VOICE_CHECK_MS, voiceName: () => (fallbackVoice ? fallbackVoice.name : null), usedFallback: () => lastFallback, isSpeaking: () => speaking, SOUNDS: Object.keys(SOUNDS) };
})(typeof globalThis !== 'undefined' ? globalThis : this);
