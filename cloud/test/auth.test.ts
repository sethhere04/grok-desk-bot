import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/index';
import { safeEqual, parseDeviceTokens } from '../src/security';
import { rpc, workerFetch, openDisplay, faceHello, sdkClient, S, uid, sleep } from './helpers';

describe('MCP bearer auth (every request)', () => {
  it('rejects missing, malformed, wrong and near-miss tokens with 401 and no echo', async () => {
    const cases: (string | null)[] = [null, '', S.mcp.slice(0, -1), S.mcp + 'x', S.mcp.toUpperCase(), S.face, S.desk01];
    for (const tok of cases) {
      const r = await rpc('tools/list', {}, tok);
      expect(r.status, String(tok)).toBe(401);
      expect(r.headers.get('www-authenticate')).toBe('Bearer');
      if (tok) expect(r.text).not.toContain(tok);
    }
    for (const header of [`Basic ${S.mcp}`, `bearer ${S.mcp}`, `Bearer  ${S.mcp}`, `Bearer ${S.mcp} extra`, S.mcp]) {
      const res = await workerFetch('/mcp', { method: 'POST', headers: { authorization: header, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
      expect(res.status, header).toBe(401);
    }
  });

  it('a valid token works for every call (stateless: no session id is a credential)', async () => {
    expect((await rpc('tools/list', {})).status).toBe(200);
    const r = await rpc('tools/call', { name: 'robot_status', arguments: {} });
    expect(r.status).toBe(200);
    expect(r.headers.get('mcp-session-id')).toBeNull();
    // Same body, no token -> 401 even right after a successful call.
    expect((await rpc('tools/call', { name: 'robot_status', arguments: {} }, null)).status).toBe(401);
  });

  it('auth is checked before method handling: GET/DELETE without token 401, with token 405', async () => {
    for (const method of ['GET', 'DELETE', 'PUT']) {
      expect((await workerFetch('/mcp', { method })).status).toBe(401);
      expect((await workerFetch('/mcp', { method, headers: { authorization: `Bearer ${S.mcp}` } })).status).toBe(405);
    }
  });

  it('oversized bodies are refused; unset MCP_TOKEN fails closed (503)', async () => {
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(70_000) } });
    const r = await workerFetch('/mcp', { method: 'POST', headers: { authorization: `Bearer ${S.mcp}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: big });
    expect(r.status).toBe(413);
    for (const bad of [undefined, '', 'short-token']) {
      const res = await worker.fetch(new Request('https://desk.example/mcp', { method: 'POST', headers: { authorization: `Bearer ${bad}` } }) as any, { ...(env as any), MCP_TOKEN: bad });
      expect(res.status).toBe(503);
    }
  });

  it('the real MCP SDK client connects, lists the tools, and calls them', async () => {
    const c = await sdkClient();
    const tools = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(['office_event', 'robot_board', 'robot_event', 'robot_kitchen_settings', 'robot_notify', 'robot_show', 'robot_status', 'robot_timer']);
    const r = await c.callTool({ name: 'robot_event', arguments: { event_id: uid(), state: 'thinking', origin: 'desktop', request_id: 'sdk-req-0001' } });
    expect((r.structuredContent as any).applied).toBe(true);
    const bad = await c.callTool({ name: 'robot_event', arguments: { event_id: uid(), state: 'speaking', origin: 'desktop', request_id: null } });
    expect(bad.isError).toBe(true);
    await c.close();
    await expect(sdkClient('wrong-token-wrong-token-wrong-token-xx')).rejects.toThrow();
  });
});

describe('display auth (hello in the first message)', () => {
  it('esp32 with its own token gets a snapshot', async () => {
    const d = await openDisplay();
    expect((await d.next((m) => m.type === 'snapshot')).state).toBe('idle');
    d.ws.close();
  });

  const rejects: [string, Record<string, unknown>][] = [
    ['wrong token', { type: 'hello', device_id: 'desk-01', role: 'esp32', token: S.desk02 }],
    ['unknown device', { type: 'hello', device_id: 'desk-99', role: 'esp32', token: S.desk01 }],
    ['device with too-short configured token', { type: 'hello', device_id: 'short', role: 'esp32', token: 'too-short' }],
    ['face token as esp32', { type: 'hello', device_id: 'desk-01', role: 'esp32', token: S.face }],
    ['device token as face', faceHello({ token: S.desk01 })],
    ['face borrowing a device id', faceHello({ device_id: 'desk-01' })],
    ['mcp token as face', faceHello({ token: S.mcp })],
  ];
  for (const [name, hello] of rejects) {
    it(`rejects: ${name}`, async () => {
      const d = await openDisplay(hello);
      const err = await d.next((m) => m.type === 'error');
      expect(err.reason).toBe('unauthorized');
      expect((await d.closed).code).toBe(4401);
      expect(d.msgs.some((m) => m.type === 'snapshot')).toBe(false);
      expect(JSON.stringify(d.msgs)).not.toContain(String(hello.token));
    });
  }

  it('face role with FACE_TOKEN works; any message before hello is refused', async () => {
    const f = await openDisplay(faceHello());
    await f.next((m) => m.type === 'snapshot');
    f.ws.close();
    const early = await openDisplay({ type: 'ack', seq: 1 });
    expect((await early.next((m) => m.type === 'error')).reason).toBe('hello_required');
    expect((await early.closed).code).toBe(4401);
    const missingRole = await openDisplay({ type: 'hello', device_id: 'desk-01', token: S.desk01 });
    expect((await missingRole.closed).code).toBe(4400);
  });

  it('no hello within 5 s closes the socket (4408)', async () => {
    const d = await openDisplay(null);
    const t0 = Date.now();
    expect((await d.closed).code).toBe(4408);
    expect(Date.now() - t0).toBeGreaterThan(4000);
  }, 10_000);

  it('browser Origin must match the host; devices send none', async () => {
    const bad = await workerFetch('/display', { headers: { upgrade: 'websocket', origin: 'https://evil.example' } });
    expect(bad.status).toBe(403);
    const same = await openDisplay(faceHello(), { origin: 'https://desk.example' });
    await same.next((m) => m.type === 'snapshot');
    same.ws.close();
    expect((await workerFetch('/display')).status).toBe(426);
    expect((await workerFetch('/display', { method: 'POST' })).status).toBe(405);
  });

  it('token query strings are not part of the protocol (ignored, still needs hello)', async () => {
    const res = await workerFetch(`/display?token=${S.desk01}`, { headers: { upgrade: 'websocket' } });
    const ws = res.webSocket!; ws.accept();
    const closed = new Promise<number>((r) => ws.addEventListener('close', (e) => r(e.code)));
    // The exact keepalive frame is answered by the runtime itself (pong), even before hello...
    const pong = new Promise<string>((r) => ws.addEventListener('message', (e) => r(e.data as string)));
    ws.send('{"type":"ping"}');
    expect(await pong).toBe('{"type":"pong"}');
    // ...but anything that reaches the desk without a hello is refused.
    ws.send(JSON.stringify({ type: 'ack', seq: 0 }));
    expect(await closed).toBe(4401);
  });
});

describe('constant-time compare + DEVICE_TOKENS parsing', () => {
  it('safeEqual', async () => {
    expect(await safeEqual('a'.repeat(40), 'a'.repeat(40))).toBe(true);
    expect(await safeEqual('a'.repeat(40), 'a'.repeat(39) + 'b')).toBe(false);
    expect(await safeEqual('a'.repeat(40), 'a'.repeat(41))).toBe(false);
    expect(await safeEqual('', '')).toBe(false);
  });
  it('parseDeviceTokens', () => {
    expect(parseDeviceTokens('not json').error).toMatch(/JSON/);
    expect(parseDeviceTokens('[]').error).toMatch(/object/);
    const p = parseDeviceTokens(JSON.stringify({ ok: 'x'.repeat(32), 'bad id!': 'x'.repeat(32), short: 'abc' }));
    expect([...p.tokens.keys()]).toEqual(['ok']);
    expect(p.error).toMatch(/2 DEVICE_TOKENS entries ignored/);
    expect(p.error).not.toContain('x'.repeat(32));
  });
});
