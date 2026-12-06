import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import { evictDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import { rpc, tool, event, openDisplay, uid, inDesk, faceHello, sdkClient } from './helpers';
import { resolveSender, initials, SENDER_STYLES, DEFAULT_SENDER } from '../src/senders';
import { CARD_QUEUE_MAX } from '../src/desk';

const stub = () => { const ns = (env as any).DESK as DurableObjectNamespace; return ns.get(ns.idFromName('desk')); };
const notify = (o: Record<string, unknown>) => tool('robot_notify', { event_id: uid(), title: 'Card', ...o });
const isErr = async (name: string, args: Record<string, unknown>) => { const r = await rpc('tools/call', { name, arguments: args }); return r.body.result?.isError ?? !!r.body.error; };

describe('sender', () => {
  it('style map: known senders get fixed color + monogram (case-insensitive); unknown get hashed color + initials', () => {
    expect(Object.keys(SENDER_STYLES)).toHaveLength(8);
    expect(SENDER_STYLES['Family']).toEqual({ color: '#F9A8D4', monogram: 'F' });
    for (const [name, st] of Object.entries(SENDER_STYLES)) {
      expect(st.color).toMatch(/^#[0-9A-F]{6}$/);
      expect(st.monogram.length).toBeGreaterThanOrEqual(1);
      expect(st.monogram.length).toBeLessThanOrEqual(2);
      expect(resolveSender(name)).toEqual({ name, ...st, known: true });
    }
    expect(resolveSender('shop ops')).toMatchObject({ name: 'Shop Ops', monogram: 'SO', known: true });
    const u = resolveSender('Inventory Bot');
    expect(u).toMatchObject({ name: 'Inventory Bot', monogram: 'IB', known: false });
    expect(u.color).toMatch(/^#[0-9A-F]{6}$/);
    expect(resolveSender('Inventory Bot').color).toBe(u.color); // stable
    expect(resolveSender('Tax Helper').color).not.toBe(u.color);
    expect(initials('ledger')).toBe('Le');
    expect(initials('a.b_c')).toBe('AB');
    expect(resolveSender(undefined).name).toBe(DEFAULT_SENDER);
    expect(resolveSender('  Shop   Ops ').name).toBe('Shop Ops'); // sanitized whitespace
  });

  it('validation: 1-24 chars of letters, digits, spaces, . - _ on both tools', async () => {
    for (const bad of ['', 'x'.repeat(25), 'Shop<b>', 'Ops\n', 'Émile', 'a/b', 'Bot\u202E']) {
      expect(await isErr('robot_notify', { event_id: uid(), title: 't', sender: bad }), JSON.stringify(bad)).toBe(true);
      expect(await isErr('robot_event', { event_id: uid(), state: 'thinking', origin: 'phone', request_id: null, sender: bad }), JSON.stringify(bad)).toBe(true);
    }
    expect((await notify({ sender: 'v2.bot_x-1 ok' })).sender).toBe('v2.bot_x-1 ok');
    expect((await notify({ sender: 'x'.repeat(24) })).ok).toBe(true);
  });

  it('tool descriptions tell bots to set sender and what notify is for', async () => {
    const c = await sdkClient();
    const { tools } = await c.listTools();
    const ev = tools.find((t) => t.name === 'robot_event')!;
    const nt = tools.find((t) => t.name === 'robot_notify')!;
    for (const t of [ev, nt]) {
      expect(t.description).toMatch(/set `sender` to your own bot name/);
      expect((t.inputSchema as any).properties.sender).toMatchObject({ type: 'string', maxLength: 24 });
    }
    expect(nt.description).toMatch(/approval waiting, a new order, an alert/);
    await c.close();
  });

  it('state events and snapshot carry the sender; robot_status last_event includes it; watchdog resets to Grok Bot', async () => {
    const d = await openDisplay(faceHello());
    const snap0 = await d.next((m) => m.type === 'snapshot');
    expect(snap0.sender).toMatchObject({ name: 'Grok Bot', monogram: 'G' });
    await event({ state: 'thinking', request_id: 'req-snd00001', detail: 'Checking orders', sender: 'Shop Ops' });
    const st = await d.next((m) => m.type === 'state');
    expect(st.sender).toEqual({ name: 'Shop Ops', monogram: 'SO', color: SENDER_STYLES['Shop Ops'].color, known: true });
    const status = await tool('robot_status', {});
    expect(status.last_event).toMatchObject({ sender: 'Shop Ops', state: 'thinking', applied: true });
    expect(status.sender).toBe('Shop Ops');
    // Default sender when omitted.
    await event({ state: 'responding', request_id: 'req-snd00001' });
    expect((await d.next((m) => m.type === 'state' && m.state === 'responding')).sender.name).toBe('Grok Bot');
    expect((await tool('robot_status', {})).last_event.sender).toBe('Grok Bot');
    // Reconnect: snapshot has the current sender.
    await event({ state: 'needs_approval', request_id: 'req-snd00001', sender: 'Customer Care' });
    const d2 = await openDisplay();
    expect((await d2.next((m) => m.type === 'snapshot')).sender.name).toBe('Customer Care');
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    expect((await d.next((m) => m.type === 'state' && m.state === 'idle')).sender.name).toBe('Grok Bot');
    d.ws.close(); d2.ws.close();
  });
});

describe('notify card queue', () => {
  it('shows cards one at a time: second card waits until the first ends (alarm)', async () => {
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    const a = await notify({ title: 'New order #1042', sender: 'Shop Ops', duration_ms: 5000 });
    expect(a).toMatchObject({ ok: true, queued: false, queue_position: 0, sender: 'Shop Ops' });
    const b = await notify({ title: 'Refund request', sender: 'Customer Care' });
    expect(b).toMatchObject({ ok: true, queued: true, queue_position: 1, seq: null });
    const first = await d.next((m) => m.type === 'notify');
    expect(first).toMatchObject({ title: 'New order #1042', sender: { name: 'Shop Ops', monogram: 'SO' }, queued: 0 });
    await new Promise((r) => setTimeout(r, 50));
    expect(d.msgs.filter((m) => m.type === 'notify')).toHaveLength(1); // not overwritten
    const alarmAt = await inDesk((_i: any, s: DurableObjectState) => s.storage.getAlarm());
    expect(alarmAt! - Date.now()).toBeGreaterThan(4000);
    expect(alarmAt! - Date.now()).toBeLessThan(5400);
    expect((await tool('robot_status', {}))).toMatchObject({ notify_on_screen: { title: 'New order #1042', sender: 'Shop Ops' }, notify_queued: 1 });
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    const second = await d.next((m) => m.type === 'notify' && m.title === 'Refund request');
    expect(second.sender.name).toBe('Customer Care');
    expect(second.seq).toBeGreaterThan(first.seq);
    // Queue now empty -> no alarm needed while idle.
    expect(await inDesk((_i: any, s: DurableObjectState) => s.storage.getAlarm())).toBeNull();
    d.ws.close();
  });

  it('real time: a short card is followed automatically by the queued one', async () => {
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    await notify({ title: 'Short', duration_ms: 500 });
    await notify({ title: 'Next', sender: 'Customer Care' });
    const n = await d.next((m) => m.type === 'notify' && m.title === 'Next', 4000);
    expect(n.sender).toMatchObject({ name: 'Customer Care', monogram: 'CC' });
    d.ws.close();
  });

  it(`keeps at most ${CARD_QUEUE_MAX} waiting and drops the oldest beyond that`, async () => {
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    await notify({ title: 'On screen', duration_ms: 10_000 });
    const rs = [];
    for (let i = 1; i <= 7; i++) rs.push(await notify({ title: `Q${i}`, sender: i % 2 ? 'Growth' : 'Store Manager' }));
    expect(rs[4]).toMatchObject({ queued: true, queue_position: 5 });
    expect(rs[5]).toMatchObject({ queued: true, queue_position: 5, dropped_oldest: true });
    expect((await tool('robot_status', {})).notify_queued).toBe(CARD_QUEUE_MAX);
    const shown: string[] = [];
    for (let i = 0; i < 6; i++) {
      expect(await runDurableObjectAlarm(stub())).toBe(true);
      const m = await d.next((x) => x.type === 'notify' && !shown.includes(x.title) && x.title !== 'On screen');
      shown.push(m.title);
      if (shown.length === 5) break;
    }
    expect(shown).toEqual(['Q3', 'Q4', 'Q5', 'Q6', 'Q7']); // Q1 and Q2 were dropped
    // "+N more" count travels with each card.
    expect(d.msgs.find((m) => m.title === 'Q3').queued).toBe(4);
    d.ws.close();
  });

  it('queue survives hibernation/eviction (DO storage) and the snapshot shows the card on screen', async () => {
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    await notify({ title: 'Board deck ready', sender: 'Planner', duration_ms: 10_000 });
    await notify({ title: 'Price drop', sender: 'Chef' });
    await notify({ title: 'Restock', sender: 'Customer Care' });
    const id1 = await inDesk((i: any) => i.instanceId);
    await evictDurableObject(stub());
    expect(await inDesk((i: any) => i.instanceId)).not.toBe(id1);
    expect((await tool('robot_status', {}))).toMatchObject({ notify_queued: 2, notify_on_screen: { sender: 'Planner' } });
    const d2 = await openDisplay(faceHello());
    const snap = await d2.next((m) => m.type === 'snapshot');
    expect(snap.notify).toMatchObject({ title: 'Board deck ready', sender: { name: 'Planner', monogram: 'P' }, queued: 2 });
    expect(snap.notify.remaining_ms).toBeGreaterThan(2000);
    expect(snap.notify_queued).toBe(2);
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    expect((await d2.next((m) => m.type === 'notify')).title).toBe('Price drop');
    d.ws.close(); d2.ws.close();
  });

  it('watchdog and card queue share one alarm without interfering', async () => {
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    await event({ state: 'thinking', request_id: 'req-mix00001', sender: 'Shop Ops' });
    await notify({ title: 'A', duration_ms: 2000 });
    await notify({ title: 'B' });
    const at = await inDesk((_i: any, s: DurableObjectState) => s.storage.getAlarm());
    expect(at! - Date.now()).toBeLessThan(2500); // card end is earlier than the 45 s watchdog
    expect(await runDurableObjectAlarm(stub())).toBe(true); // card turn only
    await d.next((m) => m.type === 'notify' && m.title === 'B');
    expect((await tool('robot_status', {})).state).toBe('thinking');
    const at2 = await inDesk((_i: any, s: DurableObjectState) => s.storage.getAlarm());
    expect(at2! - Date.now()).toBeGreaterThan(40_000); // back to the watchdog
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    await d.next((m) => m.type === 'state' && m.state === 'idle');
    d.ws.close();
  });
});
