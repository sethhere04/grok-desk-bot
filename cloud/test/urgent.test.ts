import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import { evictDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import { tool, openDisplay, uid, inDesk, faceHello, rpc, sdkClient } from './helpers';
import { urgencyFromTitle } from '../src/urgent';
import { HISTORY_MAX, PINNED_MAX, PIN_TTL_MS, MAX_DROPPED } from '../src/desk';

const stub = () => { const ns = (env as any).DESK as DurableObjectNamespace; return ns.get(ns.idFromName('desk')); };
const notify = (o: Record<string, unknown>) => tool('robot_notify', { event_id: uid(), title: 'Card', ...o });
const unlimit = () => inDesk((i: any) => { i.notifyBucket = { tokens: 10, at: Date.now() }; }); // refill the burst
const faces = async () => {
  const mac = await openDisplay(faceHello({ device_id: 'browser-face' }));
  const ipad = await openDisplay(faceHello({ device_id: 'ipad-face' }));
  await mac.next((m) => m.type === 'snapshot'); await ipad.next((m) => m.type === 'snapshot');
  return { mac, ipad };
};

describe('urgencyFromTitle (one small heuristic)', () => {
  it('"!" prefix is stripped; approval wording matches case-insensitively; everything else is normal', () => {
    expect(urgencyFromTitle('!Server down')).toEqual({ urgent: true, title: 'Server down' });
    expect(urgencyFromTitle('  !! Refund now')).toEqual({ urgent: true, title: 'Refund now' });
    expect(urgencyFromTitle('!')).toEqual({ urgent: false, title: '!' });
    for (const t of ['Please APPROVE the PO', 'Approval waiting', 'Sale setup needs OK', 'Listing needs review', 'Price change needs your ok', 'Decision needed: supplier']) expect(urgencyFromTitle(t), t).toEqual({ urgent: true, title: t });
    for (const t of ['Order approved', 'New order #1042', 'Shipped!', 'OK to ship', 'Review posted', 'Needs okra']) expect(urgencyFromTitle(t).urgent, t).toBe(false);
  });
});

describe('urgent cards', () => {
  it('explicit urgent pins (no queue, no timeout); heuristics apply after sender-prefix stripping; urgent:false wins', async () => {
    const { mac } = await faces();
    await notify({ title: 'Normal first', duration_ms: 10_000 });
    const u = await notify({ title: 'Refund #1038', body: '$42', urgent: true, sender: 'Customer Care' });
    expect(u).toMatchObject({ ok: true, urgent: true, pinned: 1, queued: false });
    const m = await mac.next((x) => x.type === 'notify' && x.urgent);
    expect(m).toMatchObject({ event_id: expect.any(String), title: 'Refund #1038', duration_ms: null, pinned: 1, sender: { name: 'Customer Care' } });
    expect(m.received_at).toMatch(/^\d{4}-\d\d-\d\dT/);
    const b = await notify({ title: 'Growth: !Sale goes live at noon' });
    expect(b).toMatchObject({ urgent: true, sender: 'Growth', title: 'Sale goes live at noon' });
    expect(await notify({ title: 'Store Manager: Markdown needs your OK' })).toMatchObject({ urgent: true, sender: 'Store Manager' });
    expect(await notify({ title: '!Reorder approved', urgent: false })).toMatchObject({ urgent: false, title: 'Reorder approved' });
    const st = await tool('robot_status', {});
    expect(st.pinned.map((p: any) => p.title)).toEqual(['Refund #1038', 'Sale goes live at noon', 'Markdown needs your OK']);
    expect(st.notify_queued).toBe(1); // only the normal card queued
    mac.ws.close();
  });

  it('dismiss from one face clears it on every display (Mac + iPad), persists, and is idempotent', async () => {
    const { mac, ipad } = await faces();
    const r = await notify({ title: 'Approval waiting', sender: 'Planner' });
    const card = await ipad.next((x) => x.type === 'notify' && x.urgent);
    ipad.send({ type: 'dismiss', event_id: card.event_id });
    const d1 = await mac.next((x) => x.type === 'dismissed');
    const d2 = await ipad.next((x) => x.type === 'dismissed');
    expect(d1).toMatchObject({ event_id: card.event_id, reason: 'dismissed', by: 'ipad-face', pinned: 0 });
    expect(d2.seq).toBe(d1.seq);
    expect(r.urgent).toBe(true);
    const st = await tool('robot_status', {});
    expect(st.pinned).toEqual([]);
    expect(st.history[0]).toMatchObject({ event_id: card.event_id, urgent: true, dismissed: true, dismissed_reason: 'dismissed' });
    mac.send({ type: 'dismiss', event_id: card.event_id }); // race loser: ignored, no second broadcast
    await new Promise((x) => setTimeout(x, 100));
    expect(mac.msgs.filter((x) => x.type === 'dismissed')).toHaveLength(1);
    // Persisted: a fresh instance still knows it was dismissed.
    await evictDurableObject(stub());
    expect((await tool('robot_status', {})).history[0].dismissed).toBe(true);
    mac.ws.close(); ipad.ws.close();
  });

  it('dismiss is display-only and validated: needs hello, strict shape, rate limited per connection', async () => {
    const r = await notify({ title: '!Pinned', urgent: true });
    const id = (await tool('robot_status', {})).pinned[0].event_id;
    expect(r.urgent).toBe(true);
    const pre = await openDisplay(null);
    pre.send({ type: 'dismiss', event_id: id });
    expect((await pre.closed).code).toBe(4401);
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    for (const bad of [{ type: 'dismiss' }, { type: 'dismiss', event_id: 'x' }, { type: 'dismiss', event_id: id, all: true }]) d.send(bad);
    await new Promise((x) => setTimeout(x, 100));
    expect((await tool('robot_status', {})).pinned).toHaveLength(1); // nothing dismissed
    // Flood: burst then drops, then closed for too many drops.
    for (let i = 0; i < 20 + MAX_DROPPED + 5; i++) d.send({ type: 'dismiss', event_id: uid() });
    expect((await d.closed).code).toBe(4429);
  });

  it(`caps pinned at ${PINNED_MAX} (oldest dropped and broadcast) and history at ${HISTORY_MAX}; status trims history to 10, newest first`, async () => {
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    const ids: string[] = [];
    for (let i = 1; i <= 12; i++) { const id = uid(); ids.push(id); await unlimit(); await tool('robot_notify', { event_id: id, title: `U${i}`, urgent: true }); }
    await d.next((m) => m.type === 'dismissed' && m.event_id === ids[1]);
    const drops = d.msgs.filter((m) => m.type === 'dismissed');
    expect(drops.map((m) => [m.event_id, m.reason])).toEqual([[ids[0], 'overflow'], [ids[1], 'overflow']]);
    for (let i = 1; i <= 12; i++) { await unlimit(); await notify({ title: `N${i}`, duration_ms: 500 }); }
    const st = await tool('robot_status', {});
    expect(st.pinned.map((p: any) => p.title)).toEqual(Array.from({ length: 10 }, (_, i) => `U${i + 3}`));
    expect(st.history).toHaveLength(10);
    expect(st.history[0].title).toBe('N12');
    const snap = await (await openDisplay(faceHello())).next((m) => m.type === 'snapshot');
    expect(snap.history).toHaveLength(HISTORY_MAX);
    expect(snap.history[0].title).toBe('N12');
    expect(snap.history.at(-1).title).toBe('U5');
    expect(snap.history[0]).toEqual({ event_id: expect.any(String), sender: null, title: 'N12', body: '', urgent: false, received_at: expect.any(String), dismissed: false });
    d.ws.close();
  });

  it('auto-expires after 12 h via the shared alarm (watchdog still works)', async () => {
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    await notify({ title: 'Old', urgent: true });
    const at = await inDesk((_i: any, s: DurableObjectState) => s.storage.getAlarm());
    expect(at! - Date.now()).toBeGreaterThan(PIN_TTL_MS - 5000);
    await tool('robot_event', { event_id: uid(), state: 'thinking', origin: 'phone', request_id: 'req-urg00001' });
    const at2 = await inDesk((_i: any, s: DurableObjectState) => s.storage.getAlarm());
    expect(at2! - Date.now()).toBeLessThan(46_000); // watchdog is earlier
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    await d.next((m) => m.type === 'state' && m.state === 'idle');
    expect((await tool('robot_status', {})).pinned).toHaveLength(1); // not yet 12 h
    // Age the pin past 12 h, then the alarm expires it.
    await inDesk((i: any) => { i.pinned[0].received_at = new Date(Date.now() - PIN_TTL_MS - 1000).toISOString(); }); // alarm stays at the original 12 h mark; forcing it = time has passed
    expect(await runDurableObjectAlarm(stub())).toBe(true);
    expect(await d.next((m) => m.type === 'dismissed')).toMatchObject({ reason: 'expired', pinned: 0 });
    expect((await tool('robot_status', {})).history[0]).toMatchObject({ dismissed: true, dismissed_reason: 'expired' });
    expect(await inDesk((_i: any, s: DurableObjectState) => s.storage.getAlarm())).toBeNull();
    d.ws.close();
  });

  it('pinned + history survive hibernation; the snapshot carries both', async () => {
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    await notify({ title: 'Decision needed: supplier', sender: 'Store Manager' });
    await notify({ title: 'New order #2001', sender: 'Shop Ops', duration_ms: 10_000 });
    const id1 = await inDesk((i: any) => i.instanceId);
    await evictDurableObject(stub());
    const f = await openDisplay(faceHello({ device_id: 'ipad-face' }));
    const snap = await f.next((m) => m.type === 'snapshot');
    expect(await inDesk((i: any) => i.instanceId)).not.toBe(id1);
    expect(snap.pinned).toHaveLength(1);
    expect(snap.pinned[0]).toMatchObject({ title: 'Decision needed: supplier', urgent: true, sender: { name: 'Store Manager', monogram: 'SM' } });
    expect(snap.history.map((h: any) => h.title)).toEqual(['New order #2001', 'Decision needed: supplier']);
    expect(snap.notify).toMatchObject({ title: 'New order #2001', urgent: false }); // normal card still on screen
    d.ws.close(); f.ws.close();
  });

  it('tool description and schema tell bots about urgent and the "!" prefix', async () => {
    const c = await sdkClient();
    const nt = (await c.listTools()).tools.find((t) => t.name === 'robot_notify')!;
    expect(nt.description).toMatch(/urgent: true/);
    expect(nt.description).toMatch(/start the title with "!"/);
    expect((nt.inputSchema as any).properties.urgent).toMatchObject({ type: 'boolean' });
    const r = await rpc('tools/call', { name: 'robot_notify', arguments: { event_id: uid(), title: 't', urgent: 'yes' } });
    expect(r.body.result?.isError ?? !!r.body.error).toBe(true);
    await c.close();
  });
});
