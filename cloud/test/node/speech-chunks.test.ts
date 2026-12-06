import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
// face/audio.js in a bare context: speechChunks is pure and needs no Web Audio.
const ctx: any = { console }; ctx.window = ctx; vm.createContext(ctx);
vm.runInContext(fs.readFileSync('face/audio.js', 'utf8'), ctx);
const chunks = (t: string) => ctx.GrokFaceAudio.speechChunks(t) as string[];

describe('speechChunks (v1.6.6 sentence-by-sentence speech)', () => {
  it('keeps short replies whole', () => {
    expect(chunks('Got it.')).toEqual(['Got it.']);
    expect(chunks('Lights are off. Anything else?')).toEqual(['Lights are off. Anything else?']);
    expect(chunks('')).toEqual([]);
  });

  it('splits a longer reply into the first sentence and the rest', () => {
    const t = 'Your shop is called Maple Goods. Sales are up twelve percent this month, mostly from the walnut boards. Want me to pull fresh numbers?';
    expect(chunks(t)).toEqual(['Your shop is called Maple Goods.', 'Sales are up twelve percent this month, mostly from the walnut boards. Want me to pull fresh numbers?']);
  });

  it('joins a very short first sentence with the next one', () => {
    const t = 'Sure. Your shop is called Maple Goods and it has forty two listings right now. Want the top sellers?';
    expect(chunks(t)).toEqual(['Sure. Your shop is called Maple Goods and it has forty two listings right now.', 'Want the top sellers?']);
  });

  it('a single long sentence stays whole; the pieces always rebuild the text', () => {
    const one = 'This is one long sentence without any break that keeps going past eighty characters for sure';
    expect(chunks(one)).toEqual([one]);
    const t = 'First thing here is long enough.   Second   line!\nThird part? Fourth part to finish things off nicely.';
    expect(chunks(t).join(' ')).toBe(t.replace(/\s+/g, ' ').trim());
  });
});
