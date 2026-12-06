// Grok Desk Bot face engine: expression composition, local animation, and canvas rendering.
// No DOM or network code lives here, so the same logic can be unit-tested in Node and ported to
// the ESP32-S3 (480x320 landscape). The bridge only chooses state + expression; everything that
// moves (blinks, glances, squints, transitions, idle behaviour) is decided locally by the Animator.
(function (root) {
  'use strict';
  const W = 480, H = 320;
  // processing, your_turn and confused are live voice-pipeline states (Home Assistant -> POST /api/face-state).
  const STATES = ['idle', 'listening', 'processing', 'thinking', 'responding', 'speaking', 'your_turn', 'confused', 'done', 'needs_approval', 'error'];
  const EXPRESSIONS = ['neutral', 'happy', 'amused', 'curious', 'skeptical', 'concerned', 'sleepy'];

  const COLORS = {
    idle: '#7ef9ff', listening: '#3dd68c', processing: '#5ab0ff', thinking: '#b48cff', responding: '#5ab0ff',
    speaking: '#7ef9ff', your_turn: '#ffd36b', confused: '#c9a0ff', done: '#3dd68c', needs_approval: '#f5a524', error: '#e5484d',
  };

  // Pose parameters (all numeric so they can be interpolated).
  // gx/gy: gaze -1..1. scale*: eye size (widen > 1). lidTop*: 0..1 eye covered from the top (squint/sleepy).
  // lidAng*: degrees, + = inner corner down (cross), - = inner corner up (worried).
  // lidBot*: 0..1 cheek pushing up from below (happy "^" eyes). xEyes: 0..1 error X eyes.
  // brow*: 0..1 eyebrow visibility; browLift*: 0..1 how far it is raised above the eye.
  const DEFAULT_POSE = {
    gx: 0, gy: 0, scaleL: 1, scaleR: 1, lidTopL: 0, lidTopR: 0, lidAngL: 0, lidAngR: 0, lidBotL: 0, lidBotR: 0,
    xEyes: 0, mouthCurve: 0.15, mouthOpen: 0, mouthW: 56, mouthSkew: 0, browL: 0, browR: 0, browLiftL: 0, browLiftR: 0,
  };

  const STATE_POSE = {
    idle: {},
    listening: { scaleL: 1.14, scaleR: 1.14, gy: -0.35, mouthCurve: 0.1, mouthW: 40 },
    processing: { scaleL: 0.96, scaleR: 0.96, lidTopL: 0.3, lidTopR: 0.3, lidBotL: 0.14, lidBotR: 0.14, lidAngL: 4, lidAngR: 4, mouthCurve: 0, mouthW: 30 },
    thinking: { gx: 0.45, gy: -0.55, lidTopL: 0.12, lidTopR: 0.12, mouthCurve: -0.05, mouthW: 34 },
    responding: { mouthCurve: 0.2, mouthOpen: 0.12, mouthW: 48 },
    speaking: { mouthCurve: 0.2, mouthW: 50 },
    your_turn: { scaleL: 1.1, scaleR: 1.1, gy: -0.12, browL: 1, browR: 1, browLiftL: 1, browLiftR: 1, mouthCurve: 0.3, mouthW: 34, mouthOpen: 0.1 },
    confused: { scaleL: 0.98, scaleR: 1.1, lidTopL: 0.22, browL: 1, browR: 1, browLiftL: 0.15, browLiftR: 0.9, mouthCurve: -0.12, mouthSkew: 0.4, mouthW: 36 },
    done: { lidBotL: 0.42, lidBotR: 0.42, mouthCurve: 0.85, mouthW: 66 },
    needs_approval: { scaleL: 1.1, scaleR: 1.1, lidAngL: -10, lidAngR: -10, mouthCurve: -0.15, mouthW: 38 },
    error: { xEyes: 1, mouthCurve: -0.65, mouthW: 60 },
  };
  // confused is a one-shot: tilt + shrug over this long (the client then returns the face to idle).
  const CONFUSED_MS = 1600;
  // Live states pushed by the desk (face_state frames). Any of them returns to idle after LIVE_HOLD_MS
  // with no newer state; confused returns as soon as its one-shot is over.
  const LIVE_STATES = ['listening', 'processing', 'thinking', 'speaking', 'your_turn', 'confused', 'idle'];
  const LIVE_HOLD_MS = 60_000;
  const liveHoldMs = (state) => (state === 'confused' ? CONFUSED_MS + 200 : LIVE_HOLD_MS);

  // Expressions override state values; keys in ADDITIVE are added instead (gaze offsets).
  const EXPRESSION_POSE = {
    neutral: {},
    happy: { lidBotL: 0.38, lidBotR: 0.38, mouthCurve: 0.75, mouthW: 62 },
    amused: { lidBotL: 0.3, lidBotR: 0.3, lidTopR: 0.18, mouthCurve: 0.55, mouthSkew: 0.35, gx: 0.15 },
    curious: { scaleL: 1.0, scaleR: 1.16, lidTopL: 0.15, lidAngL: -6, gy: -0.1, mouthCurve: 0.05, mouthW: 26, mouthOpen: 0.25 },
    skeptical: { lidTopL: 0.48, lidAngL: 7, lidTopR: 0.04, mouthCurve: -0.1, mouthSkew: -0.45, gx: -0.2 },
    concerned: { lidTopL: 0.2, lidTopR: 0.2, lidAngL: -14, lidAngR: -14, mouthCurve: -0.45, mouthW: 44 },
    sleepy: { lidTopL: 0.55, lidTopR: 0.55, gy: 0.2, mouthCurve: 0, mouthW: 30 },
  };
  const ADDITIVE = new Set(['gx', 'gy']);

  // Suggested expressions per state (documentation + debug UI hints; never enforced).
  const SUGGESTED = {
    idle: ['neutral', 'sleepy', 'happy'], listening: ['neutral', 'curious'], thinking: ['neutral', 'curious', 'skeptical'],
    processing: ['neutral'], your_turn: ['neutral', 'curious'], confused: ['neutral'],
    responding: ['neutral', 'happy', 'amused', 'concerned'], speaking: ['neutral', 'happy', 'amused'],
    done: ['happy', 'neutral', 'amused'], needs_approval: ['concerned', 'curious'], error: ['concerned', 'neutral'],
  };

  function composePose(state, expression) {
    const s = STATES.includes(state) ? state : 'error';
    const e = EXPRESSIONS.includes(expression) ? expression : 'neutral';
    const pose = Object.assign({}, DEFAULT_POSE, STATE_POSE[s]);
    for (const [k, v] of Object.entries(EXPRESSION_POSE[e])) pose[k] = ADDITIVE.has(k) ? pose[k] + v : v;
    pose.color = COLORS[s];
    return pose;
  }

  // --- small helpers ---
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const hexToRgb = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }

  /**
   * Animator: owns all motion. Call setTarget(state, expression) whenever the bridge says so, and
   * update(dtMs) every frame (it also runs with no events at all: idle breathing, glances, blinks,
   * look-around, and drowsiness after a long quiet period).
   */
  class Animator {
    constructor({ rng = Math.random, sleepAfterMs = 90_000 } = {}) {
      this.rng = rng;
      this.sleepAfterMs = sleepAfterMs;
      this.t = 0;
      this.state = 'idle';
      this.expression = 'neutral';
      this.target = composePose('idle', 'neutral');
      this.pose = Object.assign({}, this.target);
      this.rgb = hexToRgb(this.target.color);
      this.blink = { phase: -1, next: 1500 + this.rng() * 2500, double: false };
      this.glance = { x: 0, y: 0, tx: 0, ty: 0, next: 1200, hold: 0 };
      this.lookAround = { next: 9000 + this.rng() * 6000, step: -1, stepAt: 0 };
      this.lastEventAt = 0;
      this.drowsy = 0;
      this.mouthPhase = 0;
      this.enteredAt = 0; // when the current state began (drives pop, drift and the confused one-shot)
      this.stats = { blinks: 0, glances: 0, lookArounds: 0 };
    }

    setTarget(state, expression) {
      const changed = state !== this.state || expression !== this.expression;
      if (state !== this.state) this.enteredAt = this.t;
      this.state = STATES.includes(state) ? state : 'error';
      this.expression = EXPRESSIONS.includes(expression) ? expression : 'neutral';
      this.target = composePose(this.state, this.expression);
      this.lastEventAt = this.t;
      if (changed) this.triggerBlink(); // a quick blink masks the transition, like a real face
    }

    /** Word/syllable-synced mouth pulse while speaking (0..1). */
    talk(amount = 0.8) { this.kick = Math.max(this.kick || 0, Math.min(1, amount)); this.talkAt = this.t; this.lastEventAt = this.t; }

    /** Any bridge message counts as activity (wakes a drowsy idle face). */
    poke() { this.lastEventAt = this.t; }

    triggerBlink() {
      if (this.blink.phase < 0) { this.blink.phase = 0; this.blink.double = this.rng() < 0.15; this.stats.blinks++; }
    }

    _blinkInterval() {
      let base = 2200 + this.rng() * 3800;
      if (this.expression === 'sleepy' || this.drowsy > 0.5) base *= 1.8;
      if (this.state === 'listening') base *= 1.3;
      return base;
    }

    update(dt) {
      dt = clamp(dt, 0, 100);
      this.t += dt;
      const t = this.t;

      // Blink scheduler: 70 ms close, 110 ms open, optional double blink.
      if (this.blink.phase < 0) {
        this.blink.next -= dt;
        if (this.blink.next <= 0) { this.triggerBlink(); }
      } else {
        this.blink.phase += dt;
        if (this.blink.phase > 180) {
          if (this.blink.double) { this.blink.double = false; this.blink.phase = 0; this.stats.blinks++; }
          else { this.blink.phase = -1; this.blink.next = this._blinkInterval(); }
        }
      }
      const bp = this.blink.phase;
      const blinkAmt = bp < 0 ? 0 : bp < 70 ? bp / 70 : clamp(1 - (bp - 70) / 110, 0, 1);

      // Glances / saccades: small in most states, bigger left/right glances while idle.
      this.glance.next -= dt;
      if (this.glance.next <= 0) {
        const idle = this.state === 'idle';
        const big = idle && this.rng() < 0.35;
        const focused = this.state === 'processing' || this.state === 'thinking'; // steady gaze while concentrating
        const amp = big ? 0.75 : focused ? 0.04 : this.state === 'speaking' || this.state === 'needs_approval' ? 0.08 : 0.15;
        this.glance.tx = (this.rng() * 2 - 1) * amp;
        this.glance.ty = (this.rng() * 2 - 1) * amp * 0.4;
        if (big) this.glance.tx = Math.sign(this.glance.tx || 1) * amp;
        this.glance.next = big ? 900 + this.rng() * 900 : 1200 + this.rng() * 2800;
        this.stats.glances++;
        if (big) { this.glance.hold = this.glance.next; }
      }
      if (this.glance.hold > 0) { this.glance.hold -= dt; if (this.glance.hold <= 0) { this.glance.tx = 0; this.glance.ty = 0; } }

      // Idle look-around: left, right, back to centre, every ~10-15 s while idle.
      if (this.state === 'idle') {
        const la = this.lookAround;
        if (la.step < 0) {
          la.next -= dt;
          if (la.next <= 0) { la.step = 0; la.stepAt = t; this.stats.lookArounds++; }
        } else if (t - la.stepAt > 700) {
          la.step++; la.stepAt = t;
          if (la.step > 2) { la.step = -1; la.next = 10000 + this.rng() * 5000; }
        }
        if (la.step === 0) { this.glance.tx = -0.85; this.glance.ty = 0; }
        if (la.step === 1) { this.glance.tx = 0.85; this.glance.ty = -0.1; }
        if (la.step === 2) { this.glance.tx = 0; this.glance.ty = 0; }
      } else {
        this.lookAround.step = -1;
      }
      const sk = 1 - Math.exp(-dt / 45); // saccades are fast
      this.glance.x += (this.glance.tx - this.glance.x) * sk;
      this.glance.y += (this.glance.ty - this.glance.y) * sk;

      // Drowsiness after a long quiet idle period (local only; any event wakes the face).
      const quiet = t - this.lastEventAt;
      const wantDrowsy = this.state === 'idle' && quiet > this.sleepAfterMs ? 1 : 0;
      this.drowsy += (wantDrowsy - this.drowsy) * (1 - Math.exp(-dt / 1500));

      // Ease the pose toward the composed target (transitions). Thinking drifts its gaze slowly.
      const k = 1 - Math.exp(-dt / 110);
      const kGaze = this.state === 'thinking' ? 1 - Math.exp(-dt / 650) : k;
      for (const key of Object.keys(DEFAULT_POSE)) this.pose[key] += (this.target[key] - this.pose[key]) * (ADDITIVE.has(key) ? kGaze : k);
      const trgb = hexToRgb(this.target.color);
      for (let i = 0; i < 3; i++) this.rgb[i] += (trgb[i] - this.rgb[i]) * k;

      // Mouth motion for speaking/responding.
      this.mouthPhase += dt;
      let mouthOpen = this.pose.mouthOpen;
      this.kick = (this.kick || 0) * Math.exp(-dt / 120);
      if (this.state === 'speaking' && this.talkAt !== undefined && t - this.talkAt < 1500) mouthOpen = 0.1 + 0.8 * this.kick; // synced to words
      else if (this.state === 'speaking') mouthOpen = 0.25 + 0.6 * Math.abs(Math.sin(this.mouthPhase / 90) * Math.sin(this.mouthPhase / 210 + 1));
      else if (this.state === 'responding') mouthOpen = 0.08 + 0.12 * Math.abs(Math.sin(this.mouthPhase / 260));

      // Per-state motion layered on the eased pose. st = time in the current state.
      const st = t - this.enteredAt;
      let pop = 0, pulse = 0, driftX = 0, driftY = 0, squint = 0, tilt = 0, shrug = 0;
      if (this.state === 'listening') {
        pop = 0.2 * Math.exp(-st / 180);                    // eyes pop open on entry, then settle
        pulse = 0.5 + 0.5 * Math.sin(st / 280);             // brightness pulse
      } else if (this.state === 'thinking') {
        driftX = 0.16 * Math.sin(st / 1700);                // eyes drift up and to the side
        driftY = 0.08 * Math.sin(st / 2300 + 1);
      } else if (this.state === 'processing') {
        squint = 0.06 * (0.5 + 0.5 * Math.sin(st / 420));   // focus: the squint tightens and relaxes
      } else if (this.state === 'confused') {
        const u = clamp(st / CONFUSED_MS, 0, 1);
        tilt = 9 * Math.sin(Math.PI * u);                   // small head tilt and back
        shrug = -9 * Math.sin(Math.PI * clamp(st / 520, 0, 1)); // quick shrug up at the start
      }

      const breathe = this.state === 'idle' ? Math.sin(t / 650) * 3 : 0;
      const out = Object.assign({}, this.pose);
      out.gx = clamp(this.pose.gx + this.glance.x + driftX, -1, 1);
      out.gy = clamp(this.pose.gy + this.glance.y + driftY, -1, 1);
      out.scaleL = this.pose.scaleL + pop;
      out.scaleR = this.pose.scaleR + pop;
      out.lidTopL = clamp(Math.max(this.pose.lidTopL + squint, this.drowsy * 0.5), 0, 1);
      out.lidTopR = clamp(Math.max(this.pose.lidTopR + squint, this.drowsy * 0.5), 0, 1);
      out.mouthOpen = mouthOpen;
      out.blink = blinkAmt;
      out.bob = breathe + shrug;
      out.tilt = tilt;
      out.glow = 1 + 0.7 * pulse;
      const lit = this.rgb.map((v) => Math.round(v + (255 - v) * 0.3 * pulse));
      out.color = `rgb(${lit.join(',')})`;
      out.state = this.state;
      out.stateT = st;
      out.t = t;
      return out;
    }
  }

  // ---------------- Renderer (Canvas 2D, 480x320 logical) ----------------
  const BG = '#05080c';
  function roundRect(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function drawEye(ctx, p, side) {
    const L = side === 'L';
    const scale = L ? p.scaleL : p.scaleR;
    const lidTop = L ? p.lidTopL : p.lidTopR;
    const lidAng = L ? p.lidAngL : p.lidAngR;
    const lidBot = L ? p.lidBotL : p.lidBotR;
    const cx = W / 2 + (L ? -82 : 82) + p.gx * 34;
    const cy = 138 + p.gy * 24 + p.bob;
    const w = 78 * scale;
    const fullH = 104 * scale;
    const h = Math.max(6, fullH * (1 - p.blink * 0.94));
    const x = cx - w / 2, y = cy - h / 2;

    ctx.save();
    ctx.globalAlpha = 1 - p.xEyes;
    ctx.shadowColor = p.color; ctx.shadowBlur = 22 * (p.glow || 1);
    ctx.fillStyle = p.color;
    roundRect(ctx, x, y, w, h, 30 * scale); ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = BG;
    // Top lid: covers lidTop of the eye, tilted by lidAng (inner corner = towards the centre line).
    if (lidTop > 0.06 || Math.abs(lidAng) > 2) {
      const lineY = y + Math.max(0, lidTop - 0.04) * h;
      const tilt = Math.tan((lidAng * Math.PI) / 180) * (w / 2);
      const innerX = L ? x + w : x, outerX = L ? x : x + w;
      ctx.beginPath();
      ctx.moveTo(outerX - (L ? 10 : -10), y - 40);
      ctx.lineTo(innerX + (L ? 10 : -10), y - 40);
      ctx.lineTo(innerX + (L ? 10 : -10), lineY + tilt);
      ctx.lineTo(outerX - (L ? 10 : -10), lineY - tilt);
      ctx.closePath(); ctx.fill();
    }
    // Bottom "cheek": a curved cut from below gives happy ^ eyes.
    if (lidBot > 0.005) {
      const ry = h * 0.62;
      ctx.beginPath();
      ctx.ellipse(cx, y + h + ry - lidBot * h, w * 0.85, ry, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // Eyebrow: a short glowing arch above the eye, raised by browLift (your_turn, confused).
    const brow = L ? p.browL : p.browR;
    if (brow > 0.01) {
      const lift = L ? p.browLiftL : p.browLiftR;
      const by = cy - fullH / 2 - 12 - lift * 16;
      const bw = 64 * scale;
      ctx.save();
      ctx.globalAlpha = clamp(brow, 0, 1) * (1 - p.xEyes);
      ctx.strokeStyle = p.color; ctx.lineWidth = 7; ctx.lineCap = 'round';
      ctx.shadowColor = p.color; ctx.shadowBlur = 12;
      ctx.beginPath();
      ctx.moveTo(cx - bw / 2, by + 6);
      ctx.quadraticCurveTo(cx, by - 8 - lift * 4, cx + bw / 2, by + 6);
      ctx.stroke();
      ctx.restore();
    }

    if (p.xEyes > 0.01) {
      ctx.save();
      ctx.globalAlpha = p.xEyes;
      ctx.strokeStyle = p.color; ctx.lineWidth = 11; ctx.lineCap = 'round';
      ctx.shadowColor = p.color; ctx.shadowBlur = 16;
      const r = 26;
      ctx.beginPath();
      ctx.moveTo(cx - r, cy - r); ctx.lineTo(cx + r, cy + r);
      ctx.moveTo(cx + r, cy - r); ctx.lineTo(cx - r, cy + r);
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawMouth(ctx, p) {
    const cx = W / 2 + p.gx * 10 + p.mouthSkew * 10;
    const cy = 252 + p.gy * 6 + p.bob * 0.5;
    const w = p.mouthW;
    const skew = p.mouthSkew * 8;
    const curve = p.mouthCurve * 26;
    const open = clamp(p.mouthOpen, 0, 1) * 24;
    ctx.save();
    ctx.strokeStyle = p.color; ctx.fillStyle = p.color;
    ctx.lineWidth = 7; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.shadowColor = p.color; ctx.shadowBlur = 12;
    ctx.beginPath();
    ctx.moveTo(cx - w / 2, cy + skew);
    ctx.quadraticCurveTo(cx, cy + curve, cx + w / 2, cy - skew);
    if (open > 1.5) {
      ctx.quadraticCurveTo(cx, cy + curve + open * 2, cx - w / 2, cy + skew);
      ctx.closePath(); ctx.fill();
    }
    ctx.stroke();
    ctx.restore();
  }

  function drawOverlays(ctx, p) {
    const t = p.t;
    ctx.save();
    ctx.fillStyle = p.color; ctx.strokeStyle = p.color;
    if (p.state === 'thinking') {
      for (let i = 0; i < 3; i++) {
        ctx.globalAlpha = 0.25 + 0.75 * Math.max(0, Math.sin(t / 260 - i * 0.8));
        ctx.beginPath(); ctx.arc(372 + i * 24, 58 - i * 14, 6 + i * 2, 0, Math.PI * 2); ctx.fill();
      }
    } else if (p.state === 'listening') {
      ctx.lineWidth = 6; ctx.lineCap = 'round';
      for (let i = 0; i < 2; i++) {
        ctx.globalAlpha = 0.3 + 0.7 * Math.abs(Math.sin(t / 300 + i));
        const r = 22 + i * 16;
        ctx.beginPath(); ctx.arc(52, 140, r, Math.PI * 0.7, Math.PI * 1.3); ctx.stroke();
        ctx.beginPath(); ctx.arc(W - 52, 140, r, -Math.PI * 0.3, Math.PI * 0.3); ctx.stroke();
      }
    } else if (p.state === 'needs_approval') {
      ctx.globalAlpha = 0.55 + 0.45 * Math.abs(Math.sin(t / 420));
      ctx.font = 'bold 64px -apple-system, Helvetica, Arial, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('?', 414, 92);
    } else if (p.state === 'your_turn') {
      // Small, expectant "?" that bobs gently (smaller and calmer than needs_approval).
      ctx.globalAlpha = 0.6 + 0.4 * Math.abs(Math.sin(t / 520));
      ctx.font = 'bold 34px -apple-system, Helvetica, Arial, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('?', 404, 66 + Math.sin(t / 380) * 3);
    }
    ctx.restore();
  }

  function render(ctx, p) {
    ctx.save();
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, W, H);
    if (p.tilt) { // confused: rotate the whole face a little around its centre
      ctx.translate(W / 2, H / 2 + 20);
      ctx.rotate((p.tilt * Math.PI) / 180);
      ctx.translate(-W / 2, -(H / 2 + 20));
    }
    drawEye(ctx, p, 'L');
    drawEye(ctx, p, 'R');
    drawMouth(ctx, p);
    drawOverlays(ctx, p);
    ctx.restore();
  }

  const api = { W, H, STATES, EXPRESSIONS, COLORS, DEFAULT_POSE, STATE_POSE, EXPRESSION_POSE, SUGGESTED, CONFUSED_MS, LIVE_STATES, LIVE_HOLD_MS, liveHoldMs, composePose, Animator, render, mulberry32 };
  root.GrokFaceEngine = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
