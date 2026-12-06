import { describe, it, expect, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/index';
import { FACE_STATES } from '../src/schemas';
import { FACE_STATE_HOLD_MS } from '../src/desk';
import { tool, workerFetch, inDesk, openDisplay, faceHello, sleep, S, ALL_SECRETS } from './helpers';

const post = async (body: unknown, token: string | null = S.state, method = 'POST') => {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const res = await workerFetch('/api/face-state', { method, headers, ...(method === 'GET' || method === 'HEAD' ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, text, headers: res.headers };
};
/** Call the Worker directly with env overrides (secret misconfiguration cases). */
const direct = (path: string, token: string, extra: Record<string, unknown>, init: RequestInit = { method: 'POST', body: '{"state":"listening"}' }) =>
  worker.fetch(new Request('https://desk.example' + path, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' } }) as any, { ...(env as any), ...extra });

describe('POST /api/face-state: auth', () => {
  it('requires Bearer HA_STATE_TOKEN; every other token gets 401 with no echo; auth before method', async () => {
    for (const tok of [null, '', S.mcp, S.face, S.ha, S.desk01, S.desk02, S.state.slice(0, -1), S.state + 'x', S.state.toUpperCase()]) {
      const r = await post({ state: 'listening' }, tok);
      expect(r.status, String(tok)).toBe(401);
      expect(r.headers.get('www-authenticate')).toBe('Bearer');
      if (tok) expect(r.text).not.toContain(tok);
    }
    for (const header of [`Basic ${S.state}`, `bearer ${S.state}`, `Bearer  ${S.state}`, `Bearer ${S.state} x`, S.state]) {
      const res = await workerFetch('/api/face-state', { method: 'POST', headers: { authorization: header }, body: '{"state":"idle"}' });
      expect(res.status, header).toBe(401);
    }
    expect((await post({ state: 'listening' })).status).toBe(200);
    for (const method of ['GET', 'PUT', 'DELETE']) {
      expect((await post(null, null, method)).status).toBe(401);
      expect((await post(null, S.mcp, method)).status).toBe(401);
      const r = await post(null, S.state, method);
      expect(r.status).toBe(405);
      expect(r.headers.get('allow')).toBe('POST');
    }
  });

  it('fails closed (503) when HA_STATE_TOKEN is unset, too short, or equal to any other secret', async () => {
    expect((await direct('/api/face-state', S.state, { HA_STATE_TOKEN: undefined })).status).toBe(503);
    expect((await direct('/api/face-state', S.state, { HA_STATE_TOKEN: '' })).status).toBe(503);
    expect((await direct('/api/face-state', 'x'.repeat(31), { HA_STATE_TOKEN: 'x'.repeat(31) })).status).toBe(503);
    expect((await direct('/api/face-state', 'y'.repeat(32), { HA_STATE_TOKEN: 'y'.repeat(32) })).status).toBe(200); // exactly 32 is enough
    for (const reused of [S.mcp, S.face, S.ha, S.desk01, S.desk02]) {
      const r = await direct('/api/face-state', reused, { HA_STATE_TOKEN: reused });
      expect(r.status, reused.slice(0, 12)).toBe(503);
      expect(await r.json()).toEqual({ error: 'not_configured' });
    }
    const other = 'z'.repeat(40);
    expect((await direct('/api/face-state', other, { HA_STATE_TOKEN: other, HA_TTS_TOKEN: other })).status).toBe(503);
    expect((await direct('/api/face-state', other, { HA_STATE_TOKEN: other, GROKBOT_WEBHOOK_KEY: other })).status).toBe(503);
    // The reverse: HA_READ_TOKEN reusing the state token disables /api/last-reply too.
    expect((await direct('/api/last-reply?since=0', S.state, { HA_READ_TOKEN: S.state }, { method: 'GET' })).status).toBe(503);
  });

  it('HA_STATE_TOKEN is rejected on every other authenticated route', async () => {
    const auth = { authorization: `Bearer ${S.state}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    expect((await workerFetch('/mcp', { method: 'POST', headers: auth, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) })).status).toBe(401);
    expect((await workerFetch('/ask', { method: 'POST', headers: auth, body: JSON.stringify({ text: 'hi' }) })).status).toBe(401);
    expect((await workerFetch('/tts', { method: 'POST', headers: auth, body: JSON.stringify({ text: 'hi' }) })).status).toBe(401);
    expect((await workerFetch('/api/last-reply?since=0', { headers: auth })).status).toBe(401);
    for (const hello of [{ type: 'hello', device_id: 'desk-01', role: 'esp32', token: S.state }, faceHello({ token: S.state })]) {
      const d = await openDisplay(hello);
      const m = await d.next((x) => x.type === 'snapshot' || x.type === 'error');
      expect(m, JSON.stringify(m)).toMatchObject({ type: 'error', reason: 'unauthorized' });
      expect((await d.closed).code).toBe(4401);
    }
  });

  it('stays rejected elsewhere even if another secret was set to the same value (fail closed)', async () => {
    const ask = await direct('/ask', S.state, { FACE_TOKEN: S.state }, { method: 'POST', body: '{"text":"hi"}' });
    expect(ask.status).toBe(401);
    const tts = await direct('/tts', S.state, { FACE_TOKEN: S.state }, { method: 'POST', body: '{"text":"hi"}' });
    expect(tts.status).toBe(401);
    const mcp = await direct('/mcp', S.state, { MCP_TOKEN: S.state }, { method: 'POST', body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
    expect(mcp.status).toBe(401);
  });
});

describe('POST /api/face-state: validation', () => {
  it('accepts exactly the seven states', async () => {
    expect([...FACE_STATES]).toEqual(['listening', 'processing', 'thinking', 'speaking', 'your_turn', 'confused', 'idle']);
    for (const state of FACE_STATES) {
      const r = await post({ state });
      expect(r.status, state).toBe(200);
      expect(r.body).toMatchObject({ ok: true, state, displays: 0 });
      expect(r.headers.get('cache-control')).toBe('no-store');
    }
    expect((await post({ state: 'wake' })).status).toBe(400);
    const k = await post({ state: 'wake', target: 'kitchen', bot: 'Grok Bot' });
    expect(k.status).toBe(200);
    expect(k.body).toMatchObject({ ok: true, state: 'wake', target: 'kitchen' });
  });

  it('rejects bad JSON, unknown/missing states, wrong types and extra keys (400); big bodies (413)', async () => {
    expect((await post('not json')).body).toEqual({ error: 'bad_json' });
    for (const bad of [{}, { state: 'sleeping' }, { state: 'LISTENING' }, { state: ' idle' }, { state: '' }, { state: 3 }, { state: null }, { state: ['idle'] }, { state: 'idle', extra: 1 }, ['idle'], '"idle"', null, 42]) {
      const r = await post(bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(r.body.error).toBe('invalid_input');
    }
    expect((await post({ state: 'idle', pad: 'x'.repeat(5000) })).status).toBe(413);
    // The desk re-checks too (defence in depth for RPC callers).
    expect(await inDesk((d) => d.faceState('nope'))).toMatchObject({ ok: false, status: 400 });
  });

  it('is rate limited (429 + retry-after) without blocking other routes', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 30; i++) codes.push((await post({ state: i % 2 ? 'listening' : 'processing' })).status);
    expect(codes.filter((c) => c === 200).length).toBeGreaterThanOrEqual(20);
    expect(codes).toContain(429);
    const r = await post({ state: 'idle' });
    if (r.status === 429) expect(r.headers.get('retry-after')).toBe('1');
    expect((await tool('robot_status', {})).ok).toBe(true);
  });

  it('a Durable Object error becomes 503 JSON (retried once if retryable)', async () => {
    let calls = 0;
    const DESK = (retryable: boolean) => ({ idFromName: () => ({}), get: () => ({ faceState: async () => { calls++; throw Object.assign(new Error('reset'), { retryable }); } }) });
    let res = await direct('/api/face-state', S.state, { DESK: DESK(false) });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'unavailable' });
    expect(calls).toBe(1);
    calls = 0;
    res = await direct('/api/face-state', S.state, { DESK: DESK(true) });
    expect(res.status).toBe(503);
    expect(calls).toBe(2);
  });
});

describe('POST /api/face-state: push to faces', () => {
  it('pushes face_state immediately to every authed display, unsequenced, without touching seq', async () => {
    const face = await openDisplay(faceHello());
    const esp = await openDisplay();
    const pending = await openDisplay(null); // no hello yet: must not receive it
    const snap = await face.next((m) => m.type === 'snapshot');
    await esp.next((m) => m.type === 'snapshot');
    const seqBefore = (await tool('robot_status', {})).seq;
    const t0 = Date.now();
    const r = await post({ state: 'your_turn' });
    expect(r.body).toEqual({ ok: true, state: 'your_turn', displays: 2 });
    const [a, b] = await Promise.all([face.next((m) => m.type === 'face_state'), esp.next((m) => m.type === 'face_state')]);
    expect(Date.now() - t0).toBeLessThan(1000);
    for (const m of [a, b]) {
      expect(Object.keys(m).sort()).toEqual(['state', 'ts', 'type']);
      expect(m.state).toBe('your_turn');
      expect(m.ts).toBeGreaterThanOrEqual(t0);
    }
    expect((await tool('robot_status', {})).seq).toBe(seqBefore);
    expect(snap.seq).toBe(seqBefore);
    expect(pending.msgs).toEqual([]);
    // Order is preserved for back-to-back states.
    for (const state of ['listening', 'processing', 'thinking', 'speaking']) await post({ state });
    await face.next((m) => m.type === 'face_state' && m.state === 'speaking');
    expect(face.msgs.filter((m) => m.type === 'face_state').map((m) => m.state)).toEqual(['your_turn', 'listening', 'processing', 'thinking', 'speaking']);
    face.ws.close(); esp.ws.close(); pending.ws.close();
  });

  it('a Grok Bot card still arrives normally while a live state is showing', async () => {
    const face = await openDisplay(faceHello());
    await face.next((m) => m.type === 'snapshot');
    await post({ state: 'thinking' });
    await face.next((m) => m.type === 'face_state');
    await tool('robot_notify', { event_id: crypto.randomUUID(), title: 'Lights off', speak: true, sender: 'Grok Bot' });
    expect(await face.next((m) => m.type === 'notify')).toMatchObject({ title: 'Lights off', speak: true });
    face.ws.close();
  });

  it('the snapshot carries a live state within its 60 s hold (not idle, not the confused one-shot)', async () => {
    const snapOf = async () => {
      const d = await openDisplay(faceHello({ device_id: 'snap-face' }));
      const s = await d.next((m) => m.type === 'snapshot');
      d.ws.close();
      return s.face_state;
    };
    expect(await snapOf()).toBeNull();
    await post({ state: 'processing' });
    const fs = await snapOf();
    expect(fs.state).toBe('processing');
    expect(fs.remaining_ms).toBeGreaterThan(FACE_STATE_HOLD_MS - 5000);
    expect(fs.remaining_ms).toBeLessThanOrEqual(FACE_STATE_HOLD_MS);
    expect((await tool('robot_status', {})).face_state.state).toBe('processing');
    await post({ state: 'confused' });
    expect(await snapOf()).toBeNull();
    await post({ state: 'listening' });
    await inDesk((d) => { d.liveFace.at = Date.now() - FACE_STATE_HOLD_MS - 1; });
    expect(await snapOf()).toBeNull();
    expect((await tool('robot_status', {})).face_state).toBeNull();
    await post({ state: 'speaking' });
    await post({ state: 'idle' });
    expect(await snapOf()).toBeNull();
  });

  it('never logs or echoes a secret', async () => {
    const lines: string[] = [];
    const spies = (['log', 'warn', 'error', 'info'] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); }));
    const bodies: string[] = [];
    try {
      bodies.push((await post({ state: 'listening' })).text, (await post({ state: 'nope' })).text, (await post({ state: 'idle' }, S.mcp)).text, (await post({ state: 'idle' }, 'wrong-' + S.state)).text);
      bodies.push(await (await direct('/api/face-state', S.face, { HA_STATE_TOKEN: S.face })).text());
      bodies.push(await (await direct('/api/face-state', S.state, { DESK: { idFromName: () => ({}), get: () => ({ faceState: async () => { throw new Error(`boom ${S.state}`); } }) } })).text());
      await sleep(10);
    } finally { spies.forEach((s) => s.mockRestore()); }
    expect(lines.some((l) => l.includes('face_state.unauthorized'))).toBe(true);
    expect(lines.some((l) => l.includes('config.ha_state_token_reused'))).toBe(true);
    const all = lines.join('\n') + '\n' + bodies.join('\n');
    for (const s of ALL_SECRETS) expect(all.includes(s), `secret leaked: ${s.slice(0, 12)}…`).toBe(false);
  });
});
