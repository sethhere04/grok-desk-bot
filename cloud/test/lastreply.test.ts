import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/index';
import { tool, event, workerFetch, inDesk, openDisplay, faceHello, S, uid, sleep, withTimeout } from './helpers';
import { SPOKEN_FALLBACK_MS } from '../src/desk';

const notify = (o: Record<string, unknown>) => tool('robot_notify', { event_id: uid(), ...o });
const lastReply = async (since: string | number, token: string | null = S.ha, method = 'GET') => {
  const res = await workerFetch(`/api/last-reply?since=${since}`, { method, headers: token === null ? {} : { authorization: `Bearer ${token}` } });
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, text, headers: res.headers };
};
const NOT_DONE = { done: false, reply: '', ts: 0, ends_with_question: false, spoken: false };

describe('GET /api/last-reply', () => {
  it('requires Bearer HA_READ_TOKEN (MCP, face and device tokens rejected, no echo); auth before method', async () => {
    for (const tok of [null, '', S.mcp, S.face, S.desk01, S.desk02, S.ha.slice(0, -1), S.ha + 'x']) {
      const r = await lastReply(0, tok);
      expect(r.status, String(tok)).toBe(401);
      expect(r.headers.get('www-authenticate')).toBe('Bearer');
      if (tok) expect(r.text).not.toContain(tok);
    }
    expect((await lastReply(0, S.ha)).status).toBe(200);
    expect((await lastReply(0, null, 'POST')).status).toBe(401);
    expect((await lastReply(0, S.mcp, 'POST')).status).toBe(401);
    expect((await lastReply(0, S.ha, 'POST')).status).toBe(405);
  });

  it('fails closed (503) when HA_READ_TOKEN is unset, too short, or reuses another secret', async () => {
    const get = (tok: string, extra: Record<string, unknown>) => worker.fetch(new Request('https://desk.example/api/last-reply?since=0', { headers: { authorization: `Bearer ${tok}` } }) as any, { ...(env as any), ...extra });
    expect((await get(S.ha, { HA_READ_TOKEN: undefined })).status).toBe(503);
    expect((await get(S.ha, { HA_READ_TOKEN: '' })).status).toBe(503);
    expect((await get('short', { HA_READ_TOKEN: 'short' })).status).toBe(503);
    expect((await get(S.mcp, { MCP_TOKEN: '', HA_READ_TOKEN: S.mcp })).status).toBe(200); // MCP_TOKEN not needed here
    for (const reused of [S.mcp, S.face, S.desk01]) expect((await get(reused, { HA_READ_TOKEN: reused })).status).toBe(503);
  });

  it('HA_READ_TOKEN is rejected on every other authenticated endpoint', async () => {
    const auth = { authorization: `Bearer ${S.ha}` };
    const json = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const mcp = await workerFetch('/mcp', { method: 'POST', headers: { ...auth, ...json }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
    expect(mcp.status).toBe(401);
    expect((await workerFetch('/ask', { method: 'POST', headers: { ...auth, ...json }, body: JSON.stringify({ text: 'hi' }) })).status).toBe(401);
    expect((await workerFetch('/tts', { method: 'POST', headers: { ...auth, ...json }, body: JSON.stringify({ text: 'hi' }) })).status).toBe(401);
    for (const hello of [{ type: 'hello', device_id: 'desk-01', role: 'esp32', token: S.ha }, faceHello({ token: S.ha })]) {
      const d = await openDisplay(hello);
      const m = await d.next((x) => x.type === 'snapshot' || x.type === 'error');
      expect(m.type, JSON.stringify(m)).toBe('error');
      d.ws.close();
    }
  });

  it('validates since (unix ms, non-negative integer)', async () => {
    for (const bad of ['', 'abc', '-1', '1.5', '1e12', '99999999999999999']) expect((await lastReply(bad)).status, bad).toBe(400);
    expect((await lastReply('0')).status).toBe(200);
  });

  it('is not done before any reply', async () => {
    const r = await lastReply(0);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.body).toEqual(NOT_DONE);
  });

  it('reports a Grok Bot speak:true card as title + body, only after since', async () => {
    const before = Date.now() - 1;
    await notify({ title: 'Sure thing', body: 'The lights are off now.', speak: true, sender: 'Grok Bot' });
    const r = (await lastReply(before)).body;
    expect(r).toMatchObject({ done: true, reply: 'Sure thing. The lights are off now.', ends_with_question: false });
    expect(r.ts).toBeGreaterThan(before);
    expect(r.ts).toBeLessThanOrEqual(Date.now());
    expect((await lastReply(r.ts)).body).toEqual(NOT_DONE); // strictly after since
    expect((await lastReply(r.ts - 1)).body.done).toBe(true);
  });

  it('flags a reply that ends with a question; title-only replies work too', async () => {
    await notify({ title: 'Want me to dim them?', speak: true, sender: 'grok bot' }); // sender matched case-insensitively
    expect((await lastReply(0)).body).toMatchObject({ done: true, reply: 'Want me to dim them?', ends_with_question: true });
    await notify({ title: 'Done', body: 'Anything else?" ', speak: true, sender: 'Grok Bot' });
    expect((await lastReply(0)).body).toMatchObject({ reply: 'Done. Anything else?"', ends_with_question: true });
  });

  it('ignores non-speak cards, other bots and unsigned cards; keeps only the latest', async () => {
    await notify({ title: 'First', body: 'one', speak: true, sender: 'Grok Bot' });
    const first = (await lastReply(0)).body;
    await notify({ title: 'Not spoken', sender: 'Grok Bot' });
    await notify({ title: 'Other bot?', speak: true, sender: 'Shop Ops' });
    await notify({ title: 'No sender?', speak: true });
    expect((await lastReply(0)).body).toEqual(first);
    expect((await lastReply(first.ts)).body).toEqual(NOT_DONE);
    await new Promise((r) => setTimeout(r, 5));
    await notify({ title: 'Second', speak: true, sender: 'Grok Bot', urgent: true }); // urgent speak cards count too
    const second = (await lastReply(0)).body;
    expect(second).toMatchObject({ done: true, reply: 'Second' });
    expect(second.ts).toBeGreaterThan(first.ts);
    const stored = await inDesk(async (_i, state) => (await state.storage.get<any>('desk')).lastReply);
    expect(stored).toEqual({ reply: 'Second', ts: second.ts, event_id: expect.any(String), spoken_at: null }); // one entry, no history
  });

  it('a duplicate event_id does not move ts; the reply survives an object restart', async () => {
    const id = uid();
    await tool('robot_notify', { event_id: id, title: 'Once', speak: true, sender: 'Grok Bot' });
    const a = (await lastReply(0)).body;
    await new Promise((r) => setTimeout(r, 5));
    await tool('robot_notify', { event_id: id, title: 'Once', speak: true, sender: 'Grok Bot' });
    expect((await lastReply(0)).body).toEqual(a);
    const { abortAllDurableObjects } = await import('cloudflare:test');
    await abortAllDurableObjects();
    expect((await lastReply(0)).body).toEqual(a);
  });

  it('an existing desk stored before lastReply existed (or with a malformed one) answers 200, not 1101', async () => {
    const { abortAllDurableObjects } = await import('cloudflare:test');
    // Build realistic pre-v1.6.4 state (history, pinned, chat, a busy face), then strip lastReply as an old save would.
    await event({ state: 'thinking', request_id: 'r1' });
    await notify({ title: 'Old card', body: 'from before last-reply' });
    await notify({ title: '!Needs approval', sender: 'Shop Ops' });
    await notify({ title: 'Earlier answer', speak: true, sender: 'Shop Ops' });
    const seed = async (lr: unknown) => {
      await inDesk(async (_i, state) => {
        const d = await state.storage.get<any>('desk');
        if (lr === undefined) delete d.lastReply; else d.lastReply = lr;
        await state.storage.put('desk', d);
      });
      await abortAllDurableObjects(); // the next request loads the stored state into a fresh object
    };
    await seed(undefined);
    expect(await inDesk(async (_i, state) => 'lastReply' in (await state.storage.get<any>('desk')))).toBe(false);
    let r = await lastReply(0);
    expect(r.status, r.text).toBe(200);
    expect(r.body).toEqual(NOT_DONE);
    for (const bad of [{ text: 'old shape', at: 1 }, { reply: 42, ts: 1 }, { reply: 'no ts' }, 'just a string', 7]) {
      await seed(bad);
      r = await lastReply(0);
      expect(r.status, JSON.stringify(bad)).toBe(200);
      expect(r.body).toEqual(NOT_DONE);
    }
    // The upgraded object keeps working: a new Grok Bot reply is reported and persisted.
    await notify({ title: 'Fresh reply?', speak: true, sender: 'Grok Bot' });
    expect((await lastReply(0)).body).toMatchObject({ done: true, reply: 'Fresh reply?', ends_with_question: true });
    await abortAllDurableObjects();
    expect((await lastReply(0)).body).toMatchObject({ done: true, reply: 'Fresh reply?' });
  });

  it('spoken is false until a face reports it finished saying the reply, then true (and persisted)', async () => {
    const id = uid();
    await tool('robot_notify', { event_id: id, title: 'Want the numbers?', speak: true, sender: 'Grok Bot' });
    expect((await lastReply(0)).body).toMatchObject({ done: true, ends_with_question: true, spoken: false });
    const face = await openDisplay(faceHello());
    await face.next((m) => m.type === 'snapshot');
    face.send({ type: 'spoken', event_id: id });
    let r: any = null;
    for (let i = 0; i < 50 && !(r && r.spoken); i++) { r = (await lastReply(0)).body; if (!r.spoken) await sleep(20); }
    expect(r).toMatchObject({ done: true, reply: 'Want the numbers?', spoken: true });
    const stored = await inDesk(async (_i, state) => (await state.storage.get<any>('desk')).lastReply);
    expect(stored.event_id).toBe(id);
    expect(stored.spoken_at).toBeGreaterThanOrEqual(r.ts);
    // A second face finishing later does not move spoken_at.
    face.send({ type: 'spoken', event_id: id });
    await sleep(50);
    expect((await inDesk(async (_i, state) => (await state.storage.get<any>('desk')).lastReply)).spoken_at).toBe(stored.spoken_at);
    const { abortAllDurableObjects } = await import('cloudflare:test');
    await abortAllDurableObjects();
    expect((await lastReply(0)).body.spoken).toBe(true);
    face.ws.close();
  });

  it('ignores spoken reports for another or an older reply, and malformed ones', async () => {
    const old = uid();
    await tool('robot_notify', { event_id: old, title: 'Older?', speak: true, sender: 'Grok Bot' });
    await sleep(5);
    await notify({ title: 'Newer?', speak: true, sender: 'Grok Bot' });
    const face = await openDisplay(faceHello());
    await face.next((m) => m.type === 'snapshot');
    face.send({ type: 'spoken', event_id: old });
    face.send({ type: 'spoken', event_id: uid() });
    face.send({ type: 'spoken' });
    face.send({ type: 'spoken', event_id: uid(), extra: true });
    await sleep(100);
    expect((await lastReply(0)).body).toMatchObject({ reply: 'Newer?', spoken: false });
    face.ws.close();
  });

  it('a spoken report on a socket that has not said hello is refused', async () => {
    const id = uid();
    await tool('robot_notify', { event_id: id, title: 'Hi?', speak: true, sender: 'Grok Bot' });
    const d = await openDisplay(null);
    d.send({ type: 'spoken', event_id: id });
    expect((await withTimeout(d.closed)).code).toBe(4401);
    expect((await lastReply(0)).body.spoken).toBe(false);
  });

  it('reports spoken anyway 60 s after the reply (muted or offline faces never report)', async () => {
    await notify({ title: 'Anyone there?', speak: true, sender: 'Grok Bot' });
    expect((await lastReply(0)).body.spoken).toBe(false);
    await inDesk(async (instance) => { instance.lastReply.ts = Date.now() - SPOKEN_FALLBACK_MS - 1; });
    expect((await lastReply(0)).body).toMatchObject({ done: true, reply: 'Anyone there?', spoken: true });
  });

  it('a stored reply from before v1.6.5 (no event_id) still answers, spoken only via the fallback', async () => {
    await notify({ title: 'Seed', body: 'so the desk has saved state' });
    await inDesk(async (_instance, state) => {
      const d = await state.storage.get<any>('desk');
      d.lastReply = { reply: 'Old style?', ts: Date.now() };
      await state.storage.put('desk', d);
    });
    const { abortAllDurableObjects } = await import('cloudflare:test');
    await abortAllDurableObjects();
    expect((await lastReply(0)).body).toMatchObject({ done: true, reply: 'Old style?', spoken: false });
    await inDesk(async (instance) => { instance.lastReply.ts = Date.now() - SPOKEN_FALLBACK_MS - 1; });
    expect((await lastReply(0)).body.spoken).toBe(true);
  });

  describe('Prefer: wait (v1.6.6 long-poll)', () => {
    const waitFor = (since: number, prefer: string) => workerFetch(`/api/last-reply?since=${since}`, { headers: { authorization: `Bearer ${S.ha}`, prefer } }).then(async (r) => ({ status: r.status, body: await r.json() as any }));

    it('answers at once when the reply is already done and spoken', async () => {
      const id = uid();
      await tool('robot_notify', { event_id: id, title: 'Ready?', speak: true, sender: 'Grok Bot' });
      const face = await openDisplay(faceHello());
      await face.next((m) => m.type === 'snapshot');
      face.send({ type: 'spoken', event_id: id });
      for (let i = 0; i < 50 && !(await lastReply(0)).body.spoken; i++) await sleep(20);
      const t0 = Date.now();
      const r = await waitFor(0, 'wait=20');
      expect(r.body).toMatchObject({ done: true, spoken: true });
      expect(Date.now() - t0).toBeLessThan(1500);
      face.ws.close();
    });

    it('holds the request until a face reports spoken, then answers right away', async () => {
      const id = uid();
      await tool('robot_notify', { event_id: id, title: 'Want more?', speak: true, sender: 'Grok Bot' });
      const face = await openDisplay(faceHello());
      await face.next((m) => m.type === 'snapshot');
      const t0 = Date.now();
      const pending = waitFor(0, 'wait=20');
      await sleep(300);
      face.send({ type: 'spoken', event_id: id });
      const r = await pending;
      const took = Date.now() - t0;
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ done: true, reply: 'Want more?', spoken: true, ends_with_question: true });
      expect(took).toBeGreaterThanOrEqual(250);
      expect(took).toBeLessThan(3000);
      face.ws.close();
    });

    it('waits for a reply that has not arrived yet, then for it to be spoken', async () => {
      const before = Date.now() - 1;
      const face = await openDisplay(faceHello());
      await face.next((m) => m.type === 'snapshot');
      const pending = waitFor(before, 'respond-async, wait=20');
      await sleep(200);
      const id = uid();
      await tool('robot_notify', { event_id: id, title: 'Late one?', speak: true, sender: 'Grok Bot' });
      await sleep(200);
      face.send({ type: 'spoken', event_id: id });
      const r = await pending;
      expect(r.body).toMatchObject({ done: true, reply: 'Late one?', spoken: true });
      face.ws.close();
    });

    it('gives up after the wait with the current answer; no or malformed Prefer answers at once', async () => {
      let t0 = Date.now();
      expect((await waitFor(0, 'wait=1')).body).toEqual(NOT_DONE);
      const waited = Date.now() - t0;
      expect(waited).toBeGreaterThanOrEqual(900);
      expect(waited).toBeLessThan(4000);
      for (const bad of ['', 'wait', 'wait=', 'wait=abc', 'waits=5', 'wait=-3', 'wait=0']) {
        t0 = Date.now();
        expect((await waitFor(0, bad)).body, bad).toEqual(NOT_DONE);
        expect(Date.now() - t0, bad).toBeLessThan(800);
      }
    });
  });

  it('a Durable Object error becomes 503 JSON (retried once if retryable), never an uncaught exception', async () => {
    let calls = 0;
    const failing = (retryable: boolean) => {
      const stub = { lastReplySince: async () => { calls++; throw Object.assign(new Error('Durable Object reset because its code was updated.'), { retryable }); } };
      return { idFromName: () => ({}), get: () => stub };
    };
    const get = (DESK: unknown) => worker.fetch(new Request('https://desk.example/api/last-reply?since=0', { headers: { authorization: `Bearer ${S.ha}` } }) as any, { ...(env as any), DESK });
    let res = await get(failing(false));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'unavailable' });
    expect(calls).toBe(1);
    calls = 0;
    res = await get(failing(true));
    expect(res.status).toBe(503);
    expect(calls).toBe(2);
    // Retryable once, then success.
    calls = 0;
    const flaky = { lastReplySince: async () => { if (calls++ === 0) throw Object.assign(new Error('reset'), { retryable: true }); return NOT_DONE; } };
    res = await get({ idFromName: () => ({}), get: () => flaky });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(NOT_DONE);
  });
});
