import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';

const ctx: any = { Math, Float32Array, ArrayBuffer, DataView, Number, Object };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync('family/ipad-call.js', 'utf8'), ctx);
const C = ctx.IpadCall;

const tone = (rate: number, hz: number, secs: number) => Float32Array.from({ length: Math.round(rate * secs) }, (_, i) => 0.5 * Math.sin(2 * Math.PI * hz * i / rate));
const rms = (a: Float32Array) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);

describe('iPad call audio helpers', () => {
  it('resamples 48 kHz and 44.1 kHz to 16 kHz in chunks with the right length and level', () => {
    for (const rate of [48000, 44100]) {
      const r = new C.Resampler(rate);
      const src = tone(rate, 440, 1);
      const out: number[] = [];
      for (let i = 0; i < src.length; i += 2048) out.push(...r.push(src.subarray(i, i + 2048)));
      expect(Math.abs(out.length - 16000)).toBeLessThan(40);
      const mid = Float32Array.from(out.slice(2000, 14000));
      expect(rms(mid)).toBeGreaterThan(0.33);
      expect(rms(mid)).toBeLessThan(0.38);
    }
  });
  it('filters out tones above 8 kHz (no aliasing squeal)', () => {
    const r = new C.Resampler(48000);
    const out = r.push(tone(48000, 12000, 0.5));
    expect(rms(out.subarray(500))).toBeLessThan(0.03);
  });
  it('frames 80 ms packets and round-trips PCM', () => {
    const p = new C.Packer();
    const frames: ArrayBuffer[] = [];
    p.push(new Float32Array(1280 * 2 + 100).fill(0.25), (ab: ArrayBuffer) => frames.push(ab));
    expect(frames).toHaveLength(2);
    expect(frames[0].byteLength).toBe(1 + 2560);
    expect(new DataView(frames[0]).getUint8(0)).toBe(1);
    const back = C.decode(frames[0]);
    expect(back.length).toBe(1280);
    expect(Math.abs(back[10] - 0.25)).toBeLessThan(0.001);
    expect(C.decode(new ArrayBuffer(1))).toBeNull();
    const notAudio = new ArrayBuffer(10); new DataView(notAudio).setUint8(0, 2);
    expect(C.decode(notAudio)).toBeNull();
    expect(C.encode(Float32Array.from([2, -2])).byteLength).toBe(5);
  });
});
