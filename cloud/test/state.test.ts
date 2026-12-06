import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import { runDurableObjectAlarm } from 'cloudflare:test';
import { StateMachine, DEDUPE_MAX } from '../src/state';
import { event, tool, openDisplay, uid, inDesk } from './helpers';

const ev = (o: Record<string, unknown>) => ({ event_id: uid(), origin: 'phone', request_id: null, ...o }) as any;
const stub = (): any => { const ns: any = (env as any).DESK; return ns.get(ns.idFromName('desk')); };

describe('state machine (pure)', () => {
  it('newer requests win, older ones are stale, ambient events never interrupt', () => {
    const sm = new StateMachine();
    expect(sm.apply(ev({ state: 'thinking', request_id: 'req-aaaaaaa1' })).res.applied).toBe(true);
    expect(sm.apply(ev({ state: 'thinking', request_id: 'req-bbbbbbb2' })).res.applied).toBe(true);
    expect(sm.apply(ev({ state: 'responding', request_id: 'req-aaaaaaa1' })).res.reason).toBe('stale_request');
    expect(sm.apply(ev({ state: 'error', request_id: null })).res.reason).toBe('active_request_busy');
    expect(sm.apply(ev({ state: 'done', request_id: 'req-bbbbbbb2' })).res.applied).toBe(true);
    expect(sm.apply(ev({ state: 'thinking', request_id: 'req-bbbbbbb2' })).res.reason).toBe('request_closed');
    expect(sm.apply(ev({ state: 'idle', request_id: null })).res.applied).toBe(true); // nothing active now
  });

  it('generations: explicit stale generation ignored, omitted ones count up', () => {
    const sm = new StateMachine();
    expect(sm.apply(ev({ state: 'thinking', request_id: 'req-ggggggg1', generation: 5 })).res.applied).toBe(true);
    expect(sm.apply(ev({ state: 'listening', request_id: 'req-ggggggg1', generation: 4 })).res.reason).toBe('stale_generation');
    expect(sm.apply(ev({ state: 'responding', request_id: 'req-ggggggg1' })).res.applied).toBe(true);
    expect(sm.current.generation).toBe(6);
  });

  it('dedupe returns the original result, bounded', () => {
    const sm = new StateMachine();
    const e = ev({ state: 'thinking', request_id: 'req-ddddddd1' });
    const first = sm.apply(e).res;
    const again = sm.apply({ ...e, state: 'error' });
    expect(again.changed).toBe(false);
    expect(again.res).toEqual({ ...first, duplicate: true });
    for (let i = 0; i < DEDUPE_MAX + 50; i++) sm.apply(ev({ state: 'thinking', request_id: 'req-ddddddd1' }));
    expect(sm.dedupe.size).toBe(DEDUPE_MAX);
    // Expired after 10 minutes.
    const sm2 = new StateMachine();
    const e2 = ev({ state: 'thinking', request_id: null });
    sm2.apply(e2, 1_000);
    expect(sm2.apply(e2, 1_000 + 11 * 60_000).res.duplicate).toBe(false);
  });

  it('origin robot is shown as unknown; expression travels with the state', () => {
    const sm = new StateMachine();
    const r = sm.apply(ev({ state: 'thinking', origin: 'robot', request_id: 'req-rrrrrrr1', expression: 'happy' })).res;
    expect(r.reason).toBe('origin_downgraded');
    expect(sm.current).toMatchObject({ origin: 'unknown', expression: 'happy' });
  });

  it('watchdog closes the request and makes everything older stale; survives JSON round-trip', () => {
    const sm = new StateMachine();
    sm.apply(ev({ state: 'thinking', request_id: 'req-old00001' }));
    sm.apply(ev({ state: 'thinking', request_id: 'req-cur00002' }));
    expect(sm.watchdog()).toBe(true);
    expect(sm.current.state).toBe('idle');
    const sm2 = new StateMachine(JSON.parse(JSON.stringify(sm.toJSON())));
    expect(sm2.apply(ev({ state: 'responding', request_id: 'req-cur00002' })).res.reason).toBe('stale_after_timeout');
    expect(sm2.apply(ev({ state: 'responding', request_id: 'req-old00001' })).res.reason).toBe('stale_after_timeout');
    expect(sm2.apply(ev({ state: 'thinking', request_id: 'req-new00003' })).res.applied).toBe(true);
    expect(sm2.watchdog()).toBe(true);
    expect(sm2.watchdog()).toBe(false); // already idle
  });
});

describe('Desk Durable Object', () => {
  it('serializes concurrent events: displays see strictly increasing seq, final state = last applied', async () => {
    const d = await openDisplay();
    const snap = await d.next((m) => m.type === 'snapshot');
    const results = await Promise.all(Array.from({ length: 15 }, (_, i) => event({ state: i % 2 ? 'thinking' : 'responding', request_id: 'req-par00001', generation: i + 1 })));
    const applied = results.filter((r) => r.applied);
    await d.next((m) => m.type === 'state' && m.seq === snap.seq + applied.length);
    const seqs = d.msgs.filter((m) => m.type === 'state').map((m) => m.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    const st = await tool('robot_status', {});
    expect(st.seq).toBe(snap.seq + applied.length);
    expect(applied.length).toBeGreaterThan(0);
    for (const r of results.filter((x) => !x.applied)) expect(r.reason).toBe('stale_generation'); // arrived after a higher generation
    d.ws.close();
  });

  it('watchdog via alarm: 45 s alarm armed on non-idle, fires to idle, timed-out request stays stale', async () => {
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    await event({ state: 'thinking', request_id: 'req-wd000001', expression: 'curious' });
    const alarmAt = await inDesk((_i: any, s: DurableObjectState) => s.storage.getAlarm());
    expect(alarmAt! - Date.now()).toBeGreaterThan(44_000);
    expect((await tool('robot_status', {})).watchdog_ms_remaining).toBeGreaterThan(44_000);
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    const idle = await d.next((m) => m.type === 'state' && m.state === 'idle');
    expect(idle).toMatchObject({ expression: 'neutral', origin: 'unknown', request_id: null });
    expect((await event({ state: 'responding', request_id: 'req-wd000001' })).reason).toBe('stale_after_timeout');
    // Idle -> no alarm pending.
    expect(await inDesk((_i: any, s: DurableObjectState) => s.storage.getAlarm())).toBeNull();
    expect(await runDurableObjectAlarm(stub())).toBe(false);
    d.ws.close();
  });

  it('each applied event re-arms the watchdog; done/idle clears it', async () => {
    await event({ state: 'thinking', request_id: 'req-wd000002' });
    const a1 = await inDesk((_i: any, s: DurableObjectState) => s.storage.getAlarm());
    await new Promise((r) => setTimeout(r, 30));
    await event({ state: 'responding', request_id: 'req-wd000002' });
    const a2 = await inDesk((_i: any, s: DurableObjectState) => s.storage.getAlarm());
    expect(a2!).toBeGreaterThan(a1!);
    await event({ state: 'idle', request_id: 'req-wd000002' });
    expect(await inDesk((_i: any, s: DurableObjectState) => s.storage.getAlarm())).toBeNull();
  });

  it('robot_event input is strict (speaking/unknown keys/bad ids refused) and rate limited', async () => {
    for (const bad of [{ state: 'speaking' }, { state: 'idle', extra: 1 }, { state: 'idle', request_id: 'x' }, { state: 'idle', detail: 'x'.repeat(81) }]) {
      const r = await (await import('./helpers')).rpc('tools/call', { name: 'robot_event', arguments: { event_id: uid(), origin: 'phone', request_id: null, ...bad } });
      expect(r.body.result?.isError ?? !!r.body.error, JSON.stringify(bad)).toBe(true);
    }
    const s = stub() as any;
    const results = await Promise.all(Array.from({ length: 60 }, () => s.robotEvent(ev({ state: 'thinking', request_id: null }))));
    const limited = results.filter((r: any) => r.reason === 'rate_limited').length;
    expect(limited).toBeGreaterThanOrEqual(20);
    expect(limited).toBeLessThan(40);
  });
});

describe('object start accounting (v1.6.1)', () => {
  it('robot_status exposes object_starts with a cold start counted', async () => {
    const { runInDurableObject } = await import('cloudflare:test');
    const { env } = await import('cloudflare:workers');
    const ns = (env as any).DESK as DurableObjectNamespace;
    const st = await (runInDurableObject as any)(ns.get(ns.idFromName('desk')), async (inst: any) => inst.status());
    expect(st.object_starts.count).toBeGreaterThanOrEqual(1);
    expect(st.object_starts.cold).toBeGreaterThanOrEqual(1);
    expect(['cold', 'wake']).toContain(st.object_starts.last_kind);
    expect(typeof st.object_starts.instance_id).toBe('string');
  });
});
