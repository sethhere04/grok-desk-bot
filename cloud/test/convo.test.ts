import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { workerFetch, S } from './helpers';
import { FACE_FILES } from '../src/face-assets';

const stub = () => { const ns = (env as any).DESK as DurableObjectNamespace; return ns.get(ns.idFromName('desk')) as any; };
async function configure() {
  const seen: any[] = [];
  await (runInDurableObject as any)(stub(), async (inst: any) => {
    inst.env.GROKBOT_WEBHOOK_URL = 'https://hooks.example/r'; inst.env.GROKBOT_WEBHOOK_KEY = 'k'.repeat(40);
    inst.lastAskAt = 0; inst.askSleep = async () => {};
    inst.askFetch = async (_u: string, i: RequestInit) => { seen.push(JSON.parse(String(i.body))); return new Response('ok'); };
  });
  return seen;
}
const ask = (body: unknown) => workerFetch('/ask', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${S.face}` }, body: JSON.stringify(body) });

describe('conversation mode (v1.6.4)', () => {
  it('voice conversation turns carry mode + spoken reply hint to the routine', async () => {
    const seen = await configure();
    expect((await ask({ text: 'uh whats the weather like', device: 'ipad-face', voice: true, mode: 'conversation_followup', style: 'spoken' })).status).toBe(202);
    expect(seen[0]).toMatchObject({ input: 'voice', mode: 'conversation_followup', reply_style: 'spoken' });
    expect(seen[0].hint).toMatch(/interpret intent loosely/);
    expect(seen[0].hint).toMatch(/short/);
  });
  it('unknown modes and text turns add nothing', async () => {
    let seen = await configure();
    await ask({ text: 'hi', voice: true, mode: 'evil<script>' });
    expect(seen[0].mode).toBeUndefined(); expect(seen[0].hint).toBeUndefined();
    seen = await configure();
    await ask({ text: 'hi', voice: false, mode: 'conversation' });
    expect(seen[0].mode).toBeUndefined();
  });
  it('face: settings, defaults and no dictation bubble in voice mode', () => {
    const html = FACE_FILES['/face'].body, app = FACE_FILES['/face/app.js'].body;
    for (const id of ['setup-followup', 'setup-barge', 'setup-transcript']) expect(html).toContain(`id="${id}"`);
    expect(app).toMatch(/v === null \? localStorage\.getItem\('gdb\.face\.wake'\) === '1'/); // follow-up default = wake word on
    expect(app).toContain("function bargeOn() { return localStorage.getItem(BARGE_KEY) === '1'; }");
    expect(app).toContain("function transcriptOn() { return localStorage.getItem(TRANSCRIPT_KEY) === '1'; }");
    expect(app).toMatch(/if \(!voice \|\| transcriptOn\(\)\) showYou\(text, false\)/);
    expect(app).toContain("W.voiceAskFields(convo === 'followup')");
    // never reopens over its own voice
    expect(app).toMatch(/A\.isSpeaking && A\.isSpeaking\(\)\) \|\| \(window\.speechSynthesis && speechSynthesis\.speaking\)/);
    expect(FACE_FILES['/face/audio.js'].body).toContain('followUp:');
  });
});
