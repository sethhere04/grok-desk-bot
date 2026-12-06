import { describe, it, expect } from 'vitest';
import { tool, event, openDisplay, uid, faceHello } from './helpers';
import { senderFromPrefix } from '../src/senders';

const notify = (o: Record<string, unknown>) => tool('robot_notify', { event_id: uid(), ...o });

describe('v1.1.1 sender fallback (bots on the cached 1.0 schema)', () => {
  it('senderFromPrefix: known names only, case-insensitive, title before body, stripped', () => {
    expect(senderFromPrefix('Growth: Sale setup needs OK', '')).toEqual({ sender: 'Growth', title: 'Sale setup needs OK', body: '' });
    expect(senderFromPrefix('shop ops:New order', 'x')).toEqual({ sender: 'Shop Ops', title: 'New order', body: 'x' });
    expect(senderFromPrefix('Restock needed', 'Store Manager: 3 SKUs below par')).toEqual({ sender: 'Store Manager', title: 'Restock needed', body: '3 SKUs below par' });
    expect(senderFromPrefix('Customer Care: A', 'Chef: B')).toEqual({ sender: 'Customer Care', title: 'A', body: 'Chef: B' }); // title wins
    expect(senderFromPrefix('PLANNER : Board deck', '')).toMatchObject({ sender: 'Planner', title: 'Board deck' });
    for (const t of ['Note: buy milk', 'Re: Growth: x', 'Growth update', 'Growthy: x', 'Inventory Bot: x']) expect(senderFromPrefix(t, '').sender, t).toBeNull();
    expect(senderFromPrefix('Growth:', 'body')).toEqual({ sender: null, title: 'Growth:', body: 'body' }); // would empty the title
  });

  it('notify without sender: title prefix becomes the chip and is stripped', async () => {
    const d = await openDisplay(faceHello());
    await d.next((m) => m.type === 'snapshot');
    const r = await notify({ title: 'Growth: Sale setup needs OK', body: 'Spring sale, 15% off.' });
    expect(r).toMatchObject({ ok: true, sender: 'Growth', title: 'Sale setup needs OK', body: 'Spring sale, 15% off.' });
    const n = await d.next((m) => m.type === 'notify');
    expect(n).toMatchObject({ title: 'Sale setup needs OK', sender: { name: 'Growth', monogram: 'Gr', known: true } });
    d.ws.close();
  });

  it('notify without sender: body prefix used when the title has none', async () => {
    const r = await notify({ title: 'Approval waiting', body: 'store manager: Markdown on 12 items' });
    expect(r).toMatchObject({ sender: 'Store Manager', title: 'Approval waiting', body: 'Markdown on 12 items' });
  });

  it('notify without sender and no known prefix: no chip (sender null), text untouched', async () => {
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    const r = await notify({ title: 'Note: kiln is hot', body: 'Unknown Bot: hello' });
    expect(r).toMatchObject({ sender: null, title: 'Note: kiln is hot', body: 'Unknown Bot: hello' });
    expect((await d.next((m) => m.type === 'notify')).sender).toBeNull();
    d.ws.close();
  });

  it('explicit sender wins: prefixes are left alone', async () => {
    const r = await notify({ title: 'Growth: weekly report', sender: 'Store Manager' });
    expect(r).toMatchObject({ sender: 'Store Manager', title: 'Growth: weekly report' });
  });

  it('queued card without sender stays chipless after hibernation-safe storage', async () => {
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    await notify({ title: 'First', duration_ms: 10_000, sender: 'Shop Ops' });
    await notify({ title: 'plain card' });
    const st = await tool('robot_status', {});
    expect(st.notify_on_screen).toMatchObject({ sender: 'Shop Ops' });
    d.ws.close();
  });

  it('robot_event keeps the "Grok Bot" default', async () => {
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    await event({ state: 'thinking', request_id: 'req-fb000001', detail: 'Growth: checking' });
    expect((await d.next((m) => m.type === 'state')).sender.name).toBe('Grok Bot');
    expect((await tool('robot_status', {})).last_event.sender).toBe('Grok Bot');
    d.ws.close();
  });
});
