import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import { rpc, tool, openDisplay, uid } from './helpers';
import { sanitizeText } from '../src/sanitize';

const notify = (o: Record<string, unknown>) => tool('robot_notify', { event_id: uid(), ...o });

describe('robot_notify', () => {
  it('sanitizes control, bidi and zero-width characters and shows on every display', async () => {
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    const r = await notify({ title: 'Pack\u0000age\u202E de\u200Blivered\n', body: 'Left at\tthe\r\nfront door \u2066x\u2069', duration_ms: 3000 });
    expect(r).toMatchObject({ ok: true, shown: true, displays: 1, title: 'Pack age de livered', body: 'Left at the front door x' });
    const n = await d.next((m) => m.type === 'notify');
    expect(n).toMatchObject({ title: 'Pack age de livered', body: 'Left at the front door x', duration_ms: 3000, seq: r.seq });
    // Does not change the face state.
    expect((await tool('robot_status', {})).state).toBe('idle');
    d.ws.close();
  });

  it('enforces limits: title 1-40, body <= 140, duration 500-10000, strict keys', async () => {
    const bad = [{ title: '' }, { title: 'x'.repeat(41) }, { title: 'ok', body: 'y'.repeat(141) }, { title: 'ok', duration_ms: 499 }, { title: 'ok', duration_ms: 10_001 }, { title: 'ok', html: '<b>' }, { title: 'ok', duration_ms: 1.5 }];
    for (const b of bad) {
      const r = await rpc('tools/call', { name: 'robot_notify', arguments: { event_id: uid(), ...b } });
      expect(r.body.result?.isError ?? !!r.body.error, JSON.stringify(b)).toBe(true);
    }
    expect((await notify({ title: '\u0001\u0002 ' })).reason).toBe('invalid_input'); // empty after sanitizing
    const max = await notify({ title: 'x'.repeat(40), body: 'y'.repeat(140), duration_ms: 10_000 });
    expect(max.ok).toBe(true);
    expect((await notify({ title: 'default' }))).toMatchObject({ ok: true, shown: false, displays: 0 });
  });

  it('is idempotent per event_id and rate limited', async () => {
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    const id = uid();
    const a = await tool('robot_notify', { event_id: id, title: 'Once' });
    const b = await tool('robot_notify', { event_id: id, title: 'Once' });
    expect(b).toEqual({ ...a, duplicate: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(d.msgs.filter((m) => m.type === 'notify')).toHaveLength(1);
    const ns = (env as any).DESK as DurableObjectNamespace;
    const s = ns.get(ns.idFromName('desk')) as any;
    const res = await Promise.all(Array.from({ length: 20 }, () => s.robotNotify({ event_id: uid(), title: 'spam' })));
    expect(res.filter((r: any) => r.reason === 'rate_limited').length).toBeGreaterThanOrEqual(10);
    d.ws.close();
  });

  it('sanitizeText caps by code point (no split surrogate pairs)', () => {
    expect(sanitizeText('😀'.repeat(50), 40)).toBe('😀'.repeat(40));
    expect(sanitizeText(42 as any)).toBe('');
  });
});
