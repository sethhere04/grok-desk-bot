import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
// Live face states (POST /api/face-state) in the browser face engine (face/engine.js) and client (face/app.js).
const ctx: any = {}; vm.createContext(ctx);
vm.runInContext(fs.readFileSync('face/engine.js', 'utf8'), ctx);
const E = ctx.GrokFaceEngine;
const LIVE = ['listening', 'processing', 'thinking', 'speaking', 'your_turn', 'confused', 'idle'];

/** Run an animator in `state` for `ms` (16 ms frames, seeded) and return every frame's pose. */
function run(state: string, ms: number, from = 'idle') {
  const a = new E.Animator({ rng: E.mulberry32(7) });
  a.setTarget(from, 'neutral');
  for (let i = 0; i < 60; i++) a.update(16);
  a.setTarget(state, 'neutral');
  const frames: any[] = [];
  for (let t = 0; t < ms; t += 16) frames.push(a.update(16));
  return frames;
}
const max = (fs: any[], k: string) => Math.max(...fs.map((f) => f[k]));
const min = (fs: any[], k: string) => Math.min(...fs.map((f) => f[k]));
const settled = (state: string) => run(state, 2000).at(-1);

describe('face engine: live states', () => {
  it('knows every live state, with a color and a pose', () => {
    expect([...E.LIVE_STATES]).toEqual(LIVE);
    for (const s of LIVE) {
      expect(E.STATES, s).toContain(s);
      expect(E.COLORS[s], s).toMatch(/^#[0-9a-f]{6}$/i);
      expect(E.composePose(s, 'neutral').color).toBe(E.COLORS[s]);
    }
  });

  it('listening: eyes pop open past their resting size, look up, and pulse in brightness', () => {
    const f = run('listening', 2500);
    const rest = E.composePose('listening', 'neutral');
    expect(max(f.slice(0, 15), 'scaleL')).toBeGreaterThan(rest.scaleL + 0.03); // the pop overshoots
    expect(f.at(-1).scaleL).toBeCloseTo(rest.scaleL, 1);                       // then settles
    expect(rest.scaleL).toBeGreaterThan(1.1);
    expect(f.at(-1).gy).toBeLessThan(-0.15);                                   // looking up
    expect(max(f, 'glow') - min(f, 'glow')).toBeGreaterThan(0.5);              // brightness pulse
    expect(new Set(f.map((x) => x.color)).size).toBeGreaterThan(5);
  });

  it('processing: a focused squint (lids in from top and bottom, smaller, steady gaze)', () => {
    const p = settled('processing'), idle = settled('idle');
    expect(p.lidTopL).toBeGreaterThan(0.25);
    expect(p.lidBotL).toBeGreaterThan(0.1);
    expect(p.scaleL).toBeLessThan(1);
    expect(idle.lidTopL).toBeLessThan(0.05);
    const f = run('processing', 8000).slice(200);
    expect(max(f, 'gx') - min(f, 'gx')).toBeLessThan(0.15);
  });

  it('thinking: eyes drift up and to the side (slowly, still moving)', () => {
    const f = run('thinking', 9000);
    expect(f[3].gx).toBeLessThan(0.25); // slow ease, not a snap
    const late = f.slice(150);
    expect(Math.min(...late.map((x) => x.gy))).toBeLessThan(-0.4);
    expect(late.every((x) => x.gy < -0.3 && x.gx > 0.15)).toBe(true);
    expect(max(late, 'gx') - min(late, 'gx')).toBeGreaterThan(0.15); // drifting
  });

  it('speaking: the existing talk animation (mouth moves, follows talk())', () => {
    const f = run('speaking', 2000);
    expect(max(f, 'mouthOpen') - min(f, 'mouthOpen')).toBeGreaterThan(0.3);
  });

  it('your_turn: eyebrows raised, eyes open and expectant', () => {
    const p = settled('your_turn');
    expect(p.browL).toBeGreaterThan(0.9);
    expect(p.browLiftL).toBeGreaterThan(0.9);
    expect(p.scaleL).toBeGreaterThan(1.05);
    expect(settled('idle').browL).toBeLessThan(0.02);
  });

  it('confused: a small tilt and shrug that returns to level within the one-shot', () => {
    const f = run('confused', E.CONFUSED_MS + 600);
    const peak = max(f, 'tilt');
    expect(peak).toBeGreaterThan(5);
    expect(peak).toBeLessThan(15); // small
    expect(min(f.slice(0, 40), 'bob')).toBeLessThan(-5); // shrug up
    expect(Math.abs(f.at(-1).tilt)).toBeLessThan(0.01);
    expect(Math.abs(f.at(-1).bob)).toBeLessThan(0.01);
    expect(E.liveHoldMs('confused')).toBeGreaterThanOrEqual(E.CONFUSED_MS);
    expect(E.liveHoldMs('confused')).toBeLessThan(3000);
  });

  it('idle keeps its resting behaviour (breathing, no tilt, no brows, no pulse)', () => {
    const f = run('idle', 3000, 'thinking');
    expect(max(f, 'bob') - min(f, 'bob')).toBeGreaterThan(4); // breathing
    expect(f.every((x) => x.tilt === 0 && x.glow === 1)).toBe(true);
    for (const s of LIVE.filter((x) => x !== 'confused')) expect(E.liveHoldMs(s), s).toBe(60_000);
  });

  it('renders every state without throwing (canvas stub)', () => {
    const calls: string[] = [];
    const c2d: any = new Proxy({}, { get: (_t, k) => (k in _t ? (_t as any)[k] : (...a: unknown[]) => { calls.push(String(k)); return a; }), set: (t, k, v) => { (t as any)[k] = v; return true; } });
    for (const s of LIVE) for (const f of run(s, 400)) E.render(c2d, f);
    expect(calls).toContain('rotate');   // confused tilt
    expect(calls).toContain('fillText'); // your_turn "?"
  });
});

describe('face client wiring (static)', () => {
  const app = fs.readFileSync('face/app.js', 'utf8');
  it('handles face_state frames without seq/ack and lets speech override', () => {
    expect(app).toMatch(/m\.type === 'face_state'/);
    expect(app).toMatch(/E\.LIVE_STATES\.includes\(m\.state\)/);
    expect(app).toMatch(/start: \(\) => \{ speakingNow = true; clearLive\(\);/);
    expect(app).toMatch(/E\.liveHoldMs\(state\)/);
    expect(app).toMatch(/m\.face_state/); // snapshot
  });
});
