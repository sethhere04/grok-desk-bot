import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
// face/audio.js in a bare context: voiceCheckDue is pure and needs no Web Audio.
const ctx: any = { console }; ctx.window = ctx; vm.createContext(ctx);
vm.runInContext(fs.readFileSync('face/audio.js', 'utf8'), ctx);
const A = ctx.GrokFaceAudio;
const due = (o: Record<string, unknown>) => A.voiceCheckDue({ now: 1_000_000, lastAt: null, configured: true, busy: false, ...o }) as boolean;

describe('voiceCheckDue (v1.6.7 local voice health check)', () => {
  it('checks every 3 minutes', () => {
    expect(A.VOICE_CHECK_MS).toBe(180_000);
    expect(due({})).toBe(true); // never checked
    expect(due({ lastAt: 1_000_000 - 179_999 })).toBe(false); // a real clip or check was timed recently
    expect(due({ lastAt: 1_000_000 - 180_000 })).toBe(true);
  });

  it('never without a local voice URL, or while a clip or conversation is in progress', () => {
    expect(due({ configured: false })).toBe(false);
    expect(due({ busy: true })).toBe(false);
    expect(due({ busy: true, lastAt: 0 })).toBe(false);
  });
});
