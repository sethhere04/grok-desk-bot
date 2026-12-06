import { describe, it, expect, vi, afterEach } from 'vitest';
import { rpc, tool, openDisplay, faceHello, event, workerFetch, ALL_SECRETS, S, uid } from './helpers';

describe('secrets are never echoed or logged', () => {
  const lines: string[] = [];
  const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); }));
  afterEach(() => { /* keep spies for the whole file */ });

  it('full flow + failures: no secret in any log line or response', async () => {
    const bodies: string[] = [];
    bodies.push((await rpc('tools/list', {}, 'wrong-' + S.mcp)).text);
    bodies.push((await rpc('tools/list', {}, S.face)).text);
    bodies.push((await rpc('tools/list', {})).text);
    bodies.push(JSON.stringify(await tool('robot_status', {})));
    bodies.push(JSON.stringify(await event({ state: 'thinking', request_id: 'req-sec00001' })));
    bodies.push(JSON.stringify(await tool('robot_notify', { event_id: uid(), title: 'hi' })));
    for (const hello of [{ type: 'hello', device_id: 'desk-01', role: 'esp32', token: S.desk02 }, faceHello({ token: S.mcp }), faceHello()]) {
      const d = await openDisplay(hello);
      await d.next((m) => m.type === 'snapshot' || m.type === 'error');
      bodies.push(JSON.stringify(d.msgs));
      d.ws.close();
    }
    for (const p of ['/healthz', '/face', '/face/app.js', '/nope']) bodies.push(await (await workerFetch(p)).text());
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.some((l) => l.includes('display.auth_failed'))).toBe(true);
    expect(lines.some((l) => l.includes('mcp.unauthorized'))).toBe(true);
    const all = lines.join('\n') + '\n' + bodies.join('\n');
    for (const s of ALL_SECRETS) {
      expect(all.includes(s), `secret leaked: ${s.slice(0, 12)}…`).toBe(false);
      expect(all.includes(s.slice(0, 20)), 'secret prefix leaked').toBe(false);
    }
    spies.forEach((s) => s.mockRestore());
  });
});
