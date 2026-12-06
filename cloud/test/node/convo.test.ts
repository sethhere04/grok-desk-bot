import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
const ctx: any = { console }; ctx.window = ctx; vm.createContext(ctx);
vm.runInContext(fs.readFileSync('face/wake.js', 'utf8'), ctx);
const W = ctx.GrokWake;
const run = (events: any[], enabled = true) => { let s = 'off'; const acts: string[] = []; for (const e of events) { const r = W.convoStep(s, e, enabled); s = r.state; acts.push(r.action); } return { s, acts }; };

describe('stop phrases (handled locally)', () => {
  it.each(["that's all", 'Thanks, that\u2019s it.', 'stop', 'Never mind', 'nevermind', 'okay thanks', "no that's it", 'thank you', "I'm done", 'cancel', 'nope', 'that will be all', "ok that's all for now"])('%s ends', (t) => expect(W.isStopPhrase(t)).toBe(true));
  it.each(['stop the timer in five minutes', "what's the weather", "that's all the screws I need?", 'never mind the drill, how about the saw', 'thanks for the tip, now what time is it', '', 'all'])('%s does not', (t) => expect(W.isStopPhrase(t)).toBe(false));
});

describe('conversation state machine', () => {
  it('voice turn -> reply speaks -> gap -> reopens listening -> follow-up asks -> loops', () => {
    const r = run([{ type: 'sent', voice: true }, { type: 'reply_start' }, { type: 'reply_end' }, { type: 'gap_done' }, { type: 'heard', text: 'and tomorrow?' }, { type: 'sent', voice: true }, { type: 'reply_start' }, { type: 'reply_end' }, { type: 'gap_done' }]);
    expect(r.acts).toEqual(['none', 'none', 'none', 'listen', 'ask', 'none', 'none', 'none', 'listen']);
    expect(r.s).toBe('listening');
  });
  it('silence ends; stop phrase ends with okay and never asks', () => {
    const base = [{ type: 'sent', voice: true }, { type: 'reply_start' }, { type: 'reply_end' }, { type: 'gap_done' }];
    expect(run([...base, { type: 'heard', text: '' }]).acts.at(-1)).toBe('end');
    const r = run([...base, { type: 'heard', text: "thanks, that's it" }]);
    expect(r.acts.at(-1)).toBe('end_ok'); expect(r.s).toBe('off');
  });
  it('disabled, text turns, timeouts and errors fall back to wake-word waiting', () => {
    expect(run([{ type: 'sent', voice: true }], false).s).toBe('off');
    expect(run([{ type: 'sent', voice: false }]).s).toBe('off');
    expect(run([{ type: 'sent', voice: true }, { type: 'timeout' }]).acts.at(-1)).toBe('end');
    expect(run([{ type: 'sent', voice: true }, { type: 'cancel' }]).s).toBe('off');
    expect(run([{ type: 'reply_start' }, { type: 'reply_end' }, { type: 'gap_done' }]).acts).toEqual(['none', 'none', 'none']); // replies to other devices / text never open the mic
    expect(run([{ type: 'sent', voice: true }, { type: 'reply_start' }, { type: 'reply_end' }, { type: 'gap_done' }], true).s).toBe('listening');
    // toggled off while speaking: gap ends instead of listening
    let s = 'gap'; const r = W.convoStep(s, { type: 'gap_done' }, false); expect(r).toEqual({ state: 'off', action: 'end' });
  });
  it('heard outside a follow-up window is ignored', () => expect(run([{ type: 'heard', text: 'hi' }]).acts).toEqual(['none']));
  it('timings: 8 s silence window, short pause end-of-speech, small gap after audio', () => {
    expect(W.FOLLOWUP.silenceMs).toBe(8000); expect(W.FOLLOWUP.endPauseMs).toBeLessThanOrEqual(1500); expect(W.FOLLOWUP.gapMs).toBeGreaterThanOrEqual(300);
  });
});

describe('barge-in voice activity with echo guard', () => {
  const feed = (b: any, levels: number[], speaking = true) => levels.map((l) => b.feed(l, 50, speaking));
  it('own speaker bleed does not trigger; the user talking louder does', () => {
    const b = W.makeBargeIn();
    expect(feed(b, Array(12).fill(0.05)).some(Boolean)).toBe(false);   // warmup learns echo 0.05
    expect(feed(b, Array(40).fill(0.08)).some(Boolean)).toBe(false);   // still echo-ish (< 3x)
    const hit = feed(b, Array(10).fill(0.3));
    expect(hit.filter(Boolean)).toHaveLength(1);                        // fires once after ~300 ms
    expect(hit.indexOf(true)).toBe(5);
  });
  it('short clicks do not trigger, and nothing happens while not speaking', () => {
    const b = W.makeBargeIn();
    feed(b, Array(12).fill(0.01));
    expect(feed(b, [0.5, 0.5, 0.01, 0.5, 0.01]).some(Boolean)).toBe(false);
    expect(feed(W.makeBargeIn(), Array(40).fill(0.9), false).some(Boolean)).toBe(false);
  });
  it('voice ask fields', () => {
    expect(W.voiceAskFields(true)).toMatchObject({ mode: 'conversation_followup', style: 'spoken' });
    expect(W.voiceAskFields(false).mode).toBe('conversation');
  });
});
