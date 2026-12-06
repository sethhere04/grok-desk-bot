import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import * as ort from 'onnxruntime-web';

function loadWake(win: Record<string, unknown> = {}) {
  const ctx: any = { console, ...win }; ctx.window = ctx; vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('face/wake.js', 'utf8'), ctx);
  return ctx.GrokWake;
}
const W = loadWake({ WebAssembly });
const T = (t: any, a: ArrayLike<number>, d: number[]) => new ort.Tensor(t, Float32Array.from(a), d);
function wav(f: string) {
  const b = fs.readFileSync(f); const d = b.indexOf('data') + 8; const n = (b.length - d) >> 1;
  const x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = b.readInt16LE(d + 2 * i) / 32768; return x;
}

describe('wake word: feature detection (graceful degrade)', () => {
  const okNav = { mediaDevices: { getUserMedia() {} } };
  it('modern browser is supported', () => {
    expect(W.unsupportedReason({ WebAssembly, navigator: okNav, AudioContext: function () {}, webkitSpeechRecognition: function () {}, BigInt64Array })).toBeNull();
  });
  it('old Android 5.1 Chrome style browsers get a reason, not a crash', () => {
    expect(W.unsupportedReason({ navigator: okNav })).toMatch(/WebAssembly/);
    expect(W.unsupportedReason({ WebAssembly: { validate: () => false }, navigator: okNav })).toMatch(/SIMD/);
    expect(W.unsupportedReason({ WebAssembly, navigator: {}, AudioContext: function () {} })).toMatch(/microphone/);
    expect(W.unsupportedReason({ WebAssembly, navigator: okNav, AudioContext: function () {} })).toMatch(/speech recognition/);
    expect(W.unsupportedReason({ get WebAssembly() { throw new Error('x'); } })).toMatch(/failed/);
  });
});

describe('wake word: resampler and gate', () => {
  it('resamples 48 kHz to 16 kHz across block boundaries without drift', () => {
    const rs = W.makeResampler(48000); let n = 0;
    for (let b = 0; b < 50; b++) n += rs(new Float32Array(4096).fill(0.25)).length;
    expect(Math.abs(n - (50 * 4096) / 3)).toBeLessThanOrEqual(2);
    const ramp = W.makeResampler(32000)(Float32Array.from({ length: 8 }, (_, i) => i));
    expect(Array.from(ramp).slice(0, 3)).toEqual([0, 2, 4]);
  });
  it('16 kHz passes through unchanged', () => {
    const rs = W.makeResampler(16000); const a = rs(Float32Array.from([1, 2, 3])); const b = rs(Float32Array.from([4, 5]));
    expect([...a, ...b]).toEqual([1, 2, 3, 4, 5]); // continuous across blocks
  });
  it('fires once over threshold, then holds for the cooldown, and never while suppressed', () => {
    let t = 0; const g = W.makeGate({ threshold: 0.5, cooldownMs: 2500, now: () => t });
    expect(g.check(0.4, false)).toBe(false);
    expect(g.check(0.9, true)).toBe(false);
    expect(g.check(0.9, false)).toBe(true);
    t = 1000; expect(g.check(0.99, false)).toBe(false);
    t = 2600; expect(g.check(0.99, false)).toBe(true);
    g.hold(5000); t = 6000; expect(g.check(0.99, false)).toBe(false);
  });
});

// Needs the models: run `npm run fetch:wake-models` first. Skipped when they are absent.
const HAVE_MODELS = ['melspectrogram', 'embedding_model', 'hey_jarvis_v0.1'].every((m) => fs.existsSync(`wake-assets/face/wake/${m}.onnx`));
describe.skipIf(!HAVE_MODELS)('wake word: pipeline with the real openWakeWord models', () => {
  let S: any;
  beforeAll(async () => {
    ort.env.wasm.numThreads = 1;
    const s = (u: string) => ort.InferenceSession.create(fs.readFileSync('wake-assets' + u));
    S = { mel: await s(W.MODELS.mel), emb: await s(W.MODELS.emb), word: await s(W.MODELS.word) };
  });
  async function maxScore(x: Float32Array) {
    const p = new W.Pipeline(S, T); let m = 0;
    for (let i = 0; i < x.length; i += 4096) for (const sc of await p.push(x.subarray(i, i + 4096))) m = Math.max(m, sc);
    return { m, chunks: p.chunks };
  }
  it('one score per 80 ms chunk; silence stays near zero', async () => {
    const r = await maxScore(new Float32Array(16000 * 2));
    expect(r.chunks).toBe(25);
    expect(r.m).toBeLessThan(0.1);
  });
  const fx = 'test/node/fixtures';
  it.skipIf(!fs.existsSync(`${fx}/hey_jarvis.wav`))('"hey jarvis" fires, ordinary speech does not', async () => {
    expect((await maxScore(wav(`${fx}/hey_jarvis.wav`))).m).toBeGreaterThan(0.5);
    expect((await maxScore(wav(`${fx}/not_wake.wav`))).m).toBeLessThan(0.5);
  });
  it.skipIf(!fs.existsSync(`${fx}/hey_jarvis_48k.wav`))('48 kHz mic audio through the resampler still fires', async () => {
    const rs = W.makeResampler(48000); const x = wav(`${fx}/hey_jarvis_48k.wav`);
    const p = new W.Pipeline(S, T); let m = 0;
    for (let i = 0; i < x.length; i += 4096) for (const sc of await p.push(rs(x.subarray(i, i + 4096)))) m = Math.max(m, sc);
    expect(m).toBeGreaterThan(0.5);
  });
});
