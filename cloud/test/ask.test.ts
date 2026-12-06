import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { workerFetch, S, openDisplay, faceHello, tool, uid, rpc } from './helpers';

const URL_ = 'https://hooks.example/routine/secret-routine-path-QQQQ';
const KEY = 'secret-routine-key-' + 'W'.repeat(30);
const stub = () => { const ns = (env as any).DESK as DurableObjectNamespace; return ns.get(ns.idFromName('desk')) as any; };
const ask = (body: unknown, token: string | null = S.face, headers: Record<string, string> = {}) =>
  workerFetch('/ask', { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

async function configure(respond: (u: string, i: RequestInit) => Promise<Response> = async () => new Response('ok')) {
  const seen: { u: string; i: RequestInit; body: any }[] = [];
  await (runInDurableObject as any)(stub(), async (inst: any) => {
    inst.env.GROKBOT_WEBHOOK_URL = URL_;
    inst.env.GROKBOT_WEBHOOK_KEY = KEY;
    inst.lastAskAt = 0;
    inst.askSleep = async () => {};
    inst.askFetch = async (u: string, i: RequestInit) => { seen.push({ u, i, body: JSON.parse(String(i.body)) }); return respond(u, i); };
  });
  return seen;
}

describe('/ask (face -> Grok Bot)', () => {
  it('requires the face token and a same-host origin; POST only', async () => {
    expect((await ask({ text: 'hi' }, null)).status).toBe(401);
    expect((await ask({ text: 'hi' }, 'wrong-token-' + 'x'.repeat(31))).status).toBe(401);
    expect((await ask({ text: 'hi' }, S.mcp)).status).toBe(401);
    expect((await ask({ text: 'hi' }, S.desk01)).status).toBe(401);
    expect((await ask({ text: 'hi' }, S.face, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await workerFetch('/ask', { headers: { authorization: `Bearer ${S.face}` } })).status).toBe(405);
  });

  it('503 when the routine secrets are not set (nothing sent)', async () => {
    const r = await ask({ text: 'hi' });
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ ok: false, reason: 'not_configured' });
  });

  it('forwards the bridge payload with Authorization: Bearer <key>, shows thinking + a You: chat line', async () => {
    const seen = await configure();
    const d = await openDisplay(faceHello());
    await d.next((m) => m.type === 'snapshot');
    const r = await ask({ text: '  What is on my\u200B calendar?\n', device: 'ipad-face', voice: true }, S.face, { origin: 'https://desk.example' });
    expect(r.status).toBe(202);
    const out = await r.json() as any;
    expect(out.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].u).toBe(URL_);
    const h = new Headers(seen[0].i.headers);
    expect(h.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(h.get('content-type')).toBe('application/json');
    expect(h.get('idempotency-key')).toBe(out.request_id);
    expect(seen[0].body).toMatchObject({ schema: 1, source: 'grok-desk-bot', device_id: 'ipad-face', request_id: out.request_id, transcript: 'What is on my calendar?', stt_confidence: null, input: 'voice' });
    expect(typeof seen[0].body.sent_at).toBe('string');
    expect(Object.keys(seen[0].body).sort()).toEqual(['device_id', 'input', 'request_id', 'schema', 'sent_at', 'source', 'stt_confidence', 'transcript']);
    expect(await d.next((m) => m.type === 'chat')).toMatchObject({ role: 'you', text: 'What is on my calendar?', request_id: out.request_id });
    expect(await d.next((m) => m.type === 'state' && m.state === 'thinking')).toMatchObject({ detail: 'Asking Grok Bot…' });
    // Ambient follow-up events from Grok Bot are not blocked by the thinking state.
    expect((await tool('robot_event', { event_id: uid(), state: 'done', origin: 'phone', request_id: null })).applied ?? true).toBeTruthy();
    expect((await tool('robot_status', {})).state).toBe('done');
    d.ws.close();
  });

  it('rate limits to one message per 3 s and caps text at 500 chars', async () => {
    const seen = await configure();
    expect((await ask({ text: 'x'.repeat(501) })).status).toBe(413);
    expect((await ask({ text: ' \u0000 ' })).status).toBe(400);
    expect((await ask({ nope: 1 })).status).toBe(400);
    expect((await ask('not json')).status).toBe(400);
    expect((await ask({ text: 'z'.repeat(5000) })).status).toBe(413); // body cap before parsing
    expect((await ask({ text: 'x'.repeat(500) })).status).toBe(202);
    const r = await ask({ text: 'again' });
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('3');
    expect(seen).toHaveLength(1);
    expect(seen[0].body.transcript).toHaveLength(500);
  });

  it('a failing routine returns 502 and shows an error state; secrets and text never logged', async () => {
    const logs: string[] = [];
    const orig = { log: console.log, warn: console.warn, error: console.error };
    const cap = (...a: unknown[]) => logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
    console.log = cap; console.warn = cap; console.error = cap;
    try {
      await configure(async () => new Response('nope', { status: 500 }));
      const r = await ask({ text: 'my private question' });
      expect(r.status).toBe(502);
      expect((await tool('robot_status', {})).state).toBe('error');
      await configure(async () => { throw new Error(`boom ${URL_}`); });
      expect((await ask({ text: 'second private question' })).status).toBe(502);
    } finally { Object.assign(console, orig); }
    const all = logs.join('\n');
    expect(all).toContain('ask.forward');
    for (const s of ['secret-routine-path', 'secret-routine-key', 'private question', S.face]) expect(all).not.toContain(s);
  });
});

describe('robot_notify speak', () => {
  it('speak:true allows a 280-char body, is flagged to displays, and lands in the chat transcript', async () => {
    const d = await openDisplay(faceHello());
    await d.next((m) => m.type === 'snapshot');
    const body = 'b'.repeat(280);
    const r = await tool('robot_notify', { event_id: uid(), title: 'Your calendar', body, sender: 'Grok Bot', speak: true });
    expect(r).toMatchObject({ ok: true, body });
    expect(await d.next((m) => m.type === 'notify')).toMatchObject({ speak: true, body, duration_ms: 10_000 });
    const d2 = await openDisplay(faceHello({ device_id: 'ipad-face' }));
    const snap = await d2.next((m) => m.type === 'snapshot');
    expect(snap.chat.at(-1)).toMatchObject({ role: 'bot', text: `Your calendar. ${body}` });
    expect(snap.history[0]).toMatchObject({ speak: true });
    d.ws.close(); d2.ws.close();
  });

  it('without speak the body stays capped at 140; 281 is always rejected; speak defaults off', async () => {
    const no = await rpc('tools/call', { name: 'robot_notify', arguments: { event_id: uid(), title: 't', body: 'y'.repeat(141) } });
    expect(no.body.result.isError).toBe(true);
    const big = await rpc('tools/call', { name: 'robot_notify', arguments: { event_id: uid(), title: 't', body: 'y'.repeat(281), speak: true } });
    expect(big.body.result?.isError ?? !!big.body.error).toBe(true);
    const d = await openDisplay(faceHello());
    await d.next((m) => m.type === 'snapshot');
    await tool('robot_notify', { event_id: uid(), title: 'plain' });
    expect(await d.next((m) => m.type === 'notify')).toMatchObject({ speak: false });
    d.ws.close();
  });

  it('retries a failed forward twice (same idempotency key) before 502', async () => {
    const seen = await configure(async () => new Response('busy', { status: 503 }));
    const r = await ask({ text: 'retry me' });
    expect(r.status).toBe(502);
    expect(seen.length).toBe(3);
    const keys = new Set(seen.map((x) => (x.i.headers as any)['idempotency-key']));
    expect(keys.size).toBe(1);
  });

  it('a retry that succeeds returns 202; 4xx is not retried', async () => {
    let n = 0;
    const seen = await configure(async () => (++n === 1 ? new Response('x', { status: 502 }) : new Response('ok')));
    expect((await ask({ text: 'second time lucky' })).status).toBe(202);
    expect(seen.length).toBe(2);
    const seen2 = await configure(async () => new Response('no', { status: 401 }));
    expect((await ask({ text: 'bad key' })).status).toBe(502);
    expect(seen2.length).toBe(1);
  });

  it('network errors are retried too', async () => {
    let n = 0;
    const seen = await configure(async () => { if (++n < 3) throw new Error('net'); return new Response('ok'); });
    expect((await ask({ text: 'flaky' })).status).toBe(202);
    expect(seen.length).toBe(3);
  });
});
