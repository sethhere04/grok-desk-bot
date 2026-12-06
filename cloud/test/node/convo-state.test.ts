import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';

const ctx: any = {};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync('family/convo-state.js', 'utf8'), ctx);
const C = ctx.FamilyConvo;

describe('kitchen conversation state machine', () => {
  it('starts on the dashboard with the face hidden', () => {
    const s = C.createState();
    expect(s.mode).toBe('dashboard');
    expect(s.visible).toBe(false);
    expect(s.face).toBe('idle');
    expect(s.you).toBe('');
    expect(s.reply).toBe('');
  });

  it('maps pipeline states onto the face engine', () => {
    expect(C.faceStateFor('wake')).toBe('listening');
    expect(C.faceStateFor('listening')).toBe('listening');
    expect(C.faceStateFor('your_turn')).toBe('your_turn');
    expect(C.faceStateFor('thinking')).toBe('thinking');
    expect(C.faceStateFor('processing')).toBe('processing');
    expect(C.faceStateFor('responding')).toBe('speaking');
    expect(C.faceStateFor('speaking')).toBe('speaking');
    expect(C.faceStateFor('done')).toBe('idle');
    expect(C.faceStateFor('idle')).toBe('idle');
    expect(C.faceStateFor('error')).toBe('error');
  });

  it('shows the face on wake and follows listening → thinking → speaking with captions, in order', () => {
    let s = C.createState();
    const t0 = 1_000_000;
    s = C.apply(s, { type: 'convo', state: 'wake', bot: 'Grok Bot' }, t0);
    expect(s).toMatchObject({ mode: 'call', visible: true, state: 'wake', face: 'listening', bot: 'Grok Bot', label: 'Hey Grok', you: '', reply: '' });
    expect(s.safetyAt).toBe(t0 + C.SAFETY_MS);
    expect(s.hideAt).toBeNull();

    s = C.apply(s, { type: 'convo', state: 'listening', you: 'what is the weather' }, t0 + 200);
    expect(s).toMatchObject({ mode: 'call', visible: true, face: 'listening', you: 'what is the weather', reply: '', label: 'Listening' });

    s = C.apply(s, { type: 'convo', state: 'thinking' }, t0 + 400);
    expect(s).toMatchObject({ mode: 'call', visible: true, face: 'thinking', you: 'what is the weather', label: 'Thinking' });

    s = C.apply(s, { type: 'convo', state: 'speaking', reply: 'It is sunny and 68 degrees.' }, t0 + 600);
    expect(s).toMatchObject({
      mode: 'call', visible: true, face: 'speaking',
      you: 'what is the weather', reply: 'It is sunny and 68 degrees.', label: 'Speaking',
    });
    expect(s.safetyAt).toBe(t0 + 600 + C.SAFETY_MS);
  });

  it('returns to the dashboard a few seconds after the call ends', () => {
    let s = C.createState();
    const t0 = 5_000;
    s = C.apply(s, { type: 'convo', state: 'listening' }, t0);
    s = C.apply(s, { type: 'convo', state: 'idle' }, t0 + 1_000);
    expect(s.mode).toBe('call');
    expect(s.visible).toBe(true);
    expect(s.face).toBe('idle');
    expect(s.hideAt).toBe(t0 + 1_000 + C.END_GRACE_MS);

    s = C.apply(s, { type: 'tick' }, t0 + 1_000 + C.END_GRACE_MS - 1);
    expect(s.visible).toBe(true);

    s = C.apply(s, { type: 'tick' }, t0 + 1_000 + C.END_GRACE_MS);
    expect(s.mode).toBe('dashboard');
    expect(s.visible).toBe(false);
    expect(s.you).toBe('');
    expect(s.reply).toBe('');
  });

  it('a new wake during the end grace keeps the face up and starts a fresh turn', () => {
    let s = C.createState();
    s = C.apply(s, { type: 'convo', state: 'speaking', you: 'old', reply: 'old reply' }, 0);
    s = C.apply(s, { type: 'convo', state: 'idle' }, 100);
    s = C.apply(s, { type: 'convo', state: 'wake', bot: 'Chef' }, 200);
    expect(s).toMatchObject({ mode: 'call', visible: true, state: 'wake', bot: 'Chef', you: '', reply: '', hideAt: null });
  });

  it('times out to the dashboard after 2 minutes of silence, with the same end grace', () => {
    let s = C.createState();
    const t0 = 10_000;
    s = C.apply(s, { type: 'convo', state: 'listening', you: 'hello' }, t0);
    s = C.apply(s, { type: 'tick' }, t0 + C.SAFETY_MS - 1);
    expect(s.mode).toBe('call');
    expect(s.visible).toBe(true);
    expect(s.you).toBe('hello');

    s = C.apply(s, { type: 'tick' }, t0 + C.SAFETY_MS);
    expect(s.mode).toBe('call');
    expect(s.visible).toBe(true);
    expect(s.state).toBe('idle');
    expect(s.hideAt).toBe(t0 + C.SAFETY_MS + C.END_GRACE_MS);

    s = C.apply(s, { type: 'tick' }, t0 + C.SAFETY_MS + C.END_GRACE_MS);
    expect(s.mode).toBe('dashboard');
    expect(s.visible).toBe(false);
  });

  it('a snapshot with an active convo restores the face; a snapshot without one hides it', () => {
    let s = C.createState();
    s = C.apply(s, { type: 'snapshot', convo: { state: 'thinking', bot: 'Chef', you: 'set a timer', reply: '' } }, 50);
    expect(s).toMatchObject({ mode: 'call', visible: true, face: 'thinking', bot: 'Chef', you: 'set a timer' });

    s = C.apply(s, { type: 'snapshot', convo: null }, 80);
    expect(s.mode).toBe('dashboard');
    expect(s.visible).toBe(false);
  });

  it('ignores idle events while already on the dashboard', () => {
    const s = C.apply(C.createState(), { type: 'convo', state: 'idle' }, 0);
    expect(s).toEqual(C.createState());
  });
});
