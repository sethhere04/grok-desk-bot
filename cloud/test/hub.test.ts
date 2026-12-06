import { describe, it, expect } from 'vitest';
import { rpc, workerFetch, S, openDisplay, familyHello, faceHello, tool, uid, inDesk, sleep } from './helpers';

const talk = (body: unknown, token: string | null = S.family, headers: Record<string, string> = {}) =>
  workerFetch('/family/talk', { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: JSON.stringify(body) });
const bridgeHello = (extra: Record<string, unknown> = {}) => ({ type: 'hello', device_id: 'mac-bridge', role: 'bridge', token: S.state, fw: 'grok-bridge-1.15', ...extra });

describe('v1.15.0 kitchen timers', () => {
  it('sets, lists, broadcasts, fires and dismisses a timer; snapshot keeps it', async () => {
    const fam = await openDisplay(familyHello());
    await fam.next((m) => m.type === 'snapshot');
    const id = uid();
    const r = await tool('robot_timer', { event_id: id, action: 'set', seconds: 600, label: 'Pasta', sender: 'Chef' });
    expect(r).toMatchObject({ ok: true, action: 'set', timer_id: id, timers: 1 });
    expect(r.timer).toMatchObject({ id, label: 'Pasta', kind: 'timer', ringing: false });
    const tm = await fam.next((m) => m.type === 'timers' && m.timers.length === 1);
    expect(tm.timers[0].sender.name).toBe('Chef');
    expect(typeof tm.server_now).toBe('number');
    const dup = await tool('robot_timer', { event_id: id, action: 'set', seconds: 600, label: 'Pasta' });
    expect(dup.duplicate).toBe(true);
    const list = await tool('robot_timer', { event_id: uid(), action: 'list' });
    expect(list.timers).toHaveLength(1);
    expect(list.timers[0].remaining_ms).toBeGreaterThan(590_000);
    // Reload keeps it.
    const fam2 = await openDisplay(familyHello({ device_id: 'kitchen-2' }));
    const snap = await fam2.next((m) => m.type === 'snapshot');
    expect(snap.timers.map((t: any) => t.label)).toEqual(['Pasta']);
    expect(snap.kitchen).toMatchObject({ night_start: '21:00', night_end: '06:30', night_mode: 'auto', idle_minutes: 3 });
    // Fire it.
    await inDesk(async (inst: any) => { inst.timers[0].ends_at = Date.now() - 10; await inst.alarm(); });
    const fired = await fam.next((m) => m.type === 'timer_fired');
    expect(fired.timer).toMatchObject({ id, ringing: true });
    // Tap to dismiss on the iPad.
    fam.send({ type: 'dismiss', event_id: id });
    const gone = await fam2.next((m) => m.type === 'timers' && m.reason === 'dismissed');
    expect(gone.timers).toEqual([]);
    expect(gone.removed).toEqual([id]);
    fam.ws.close(); fam2.ws.close();
  });

  it('sets an alarm by clock time, cancels by label / all, validates input, and caps at 10', async () => {
    const a = await tool('robot_timer', { event_id: uid(), action: 'set', at: '7:30 PM', label: 'Pickup' });
    expect(a.ok).toBe(true);
    expect(a.timer.kind).toBe('alarm');
    expect(a.timer.remaining_ms).toBeGreaterThan(0);
    expect(a.timer.remaining_ms).toBeLessThanOrEqual(24 * 3600_000);
    expect((await tool('robot_timer', { event_id: uid(), action: 'set', at: 'whenever' })).reason).toBe('invalid_input');
    expect((await tool('robot_timer', { event_id: uid(), action: 'set' })).reason).toBe('invalid_input');
    expect((await tool('robot_timer', { event_id: uid(), action: 'set', seconds: 5, at: '7:30 PM' })).reason).toBe('invalid_input');
    await tool('robot_timer', { event_id: uid(), action: 'set', seconds: 60, label: 'Eggs' });
    expect((await tool('robot_timer', { event_id: uid(), action: 'cancel' })).reason).toBe('invalid_input');
    const c = await tool('robot_timer', { event_id: uid(), action: 'cancel', label: 'eggs' });
    expect(c).toMatchObject({ ok: true, cancelled: 1, timers: 1 });
    await inDesk(async (inst: any) => { inst.timerBucket = { tokens: 15, at: Date.now() }; });
    for (let i = 0; i < 9; i++) await tool('robot_timer', { event_id: uid(), action: 'set', seconds: 100 + i });
    const over = await tool('robot_timer', { event_id: uid(), action: 'set', seconds: 30 });
    expect(over.reason).toBe('too_many_timers');
    const all = await tool('robot_timer', { event_id: uid(), action: 'cancel', all: true });
    expect(all.cancelled).toBe(10);
  });

  it('kitchen settings: read, change, broadcast, validate', async () => {
    const fam = await openDisplay(familyHello());
    await fam.next((m) => m.type === 'snapshot');
    const read = await tool('robot_kitchen_settings', {});
    expect(read).toMatchObject({ ok: true, changed: false, settings: { night_start: '21:00', idle_minutes: 3 } });
    const w = await tool('robot_kitchen_settings', { night_start: '9:45', idle_minutes: 5 });
    expect(w.settings).toMatchObject({ night_start: '09:45', idle_minutes: 5, night_end: '06:30' });
    const k = await fam.next((m) => m.type === 'kitchen');
    expect(k.kitchen.idle_minutes).toBe(5);
    const bad = await rpc('tools/call', { name: 'robot_kitchen_settings', arguments: { night_start: '25:00' } });
    expect(bad.body.result?.isError ?? !!bad.body.error).toBe(true);
    const st = await tool('robot_status', {});
    expect(st.kitchen.idle_minutes).toBe(5);
    fam.ws.close();
  });
});

describe('v1.15.0 talk button + Mac bridge socket', () => {
  it('503 bridge_offline with no bridge; relays start/end to the bridge; bridge gets no display traffic', async () => {
    const off = await talk({ action: 'start' });
    expect(off.status).toBe(503);
    expect(((await off.json()) as any).reason).toBe('bridge_offline');
    const fam = await openDisplay(familyHello());
    const snap0 = await fam.next((m) => m.type === 'snapshot');
    expect(snap0.bridge_connected).toBe(false);
    const br = await openDisplay(bridgeHello());
    const bs = await br.next((m) => m.type === 'snapshot');
    expect(bs.role).toBe('bridge');
    expect((await fam.next((m) => m.type === 'bridge')).connected).toBe(true);
    const r = await talk({ action: 'start' });
    expect(r.status).toBe(202);
    expect((await r.json()) as any).toMatchObject({ ok: true, action: 'start', bridges: 1 });
    expect((await br.next((m) => m.type === 'talk')).action).toBe('start');
    await sleep(1100);
    const e = await talk({ action: 'end' });
    expect(e.status).toBe(202);
    await br.next((m) => m.type === 'talk' && m.action === 'end');
    // Display traffic never reaches the bridge.
    await tool('robot_notify', { event_id: uid(), title: 'Hello kitchen', target: 'all' });
    await tool('robot_board', { event_id: uid(), sender: 'Chef', title: 'Tacos' });
    await workerFetch('/api/face-state', { method: 'POST', headers: { authorization: `Bearer ${S.state}`, 'content-type': 'application/json' }, body: JSON.stringify({ state: 'wake', target: 'kitchen' }) });
    await fam.next((m) => m.type === 'convo');
    await sleep(100);
    expect(br.msgs.map((m) => m.type).filter((t) => t !== 'talk' && t !== 'snapshot')).toEqual([]);
    const st = await tool('robot_status', {});
    expect(st.bridge_connected).toBe(true);
    expect(st.displays.some((d: any) => d.role === 'bridge')).toBe(false);
    // Bridge may not dismiss anything.
    br.send({ type: 'dismiss', event_id: uid() });
    br.ws.close();
    expect((await fam.next((m) => m.type === 'bridge' && m.connected === false))).toBeTruthy();
    fam.ws.close();
  });

  it('refuses wrong tokens on both ends', async () => {
    const asBridge = await openDisplay(bridgeHello({ token: S.family }));
    expect((await asBridge.closed).code).toBe(4401);
    const stateAsFace = await openDisplay(faceHello({ token: S.state }));
    expect((await stateAsFace.closed).code).toBe(4401);
    expect((await talk({ action: 'start' }, S.face)).status).toBe(401);
    expect((await talk({ action: 'start' }, S.state)).status).toBe(401);
    expect((await talk({ action: 'start' }, null)).status).toBe(401);
    expect((await talk({ action: 'start' }, S.family, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await talk({ action: 'jump' })).status).toBe(400);
    expect((await workerFetch('/family/talk')).status).toBe(405);
  });
});

describe('v1.15.0 family page assets', () => {
  it('serves the hub UI pieces', async () => {
    const html = await (await workerFetch('/family')).text();
    for (const id of ['carousel', 'ambient', 'timer-alert', 'hey-btn', 'convo-card', 'timer-strip', 'toast']) expect(html).toContain(`id="${id}"`);
    expect(html).toContain('/family/hub-state.js');
    const hub = await workerFetch('/family/hub-state.js');
    expect(hub.status).toBe(200);
    expect(await hub.text()).toContain('FamilyHub');
    const app = await (await workerFetch('/family/app.js')).text();
    expect(app).toContain("m.type === 'timers'");
    expect(app).toContain('/family/talk');
    expect(app).not.toContain('photo');
  });

  it('weather includes a short forecast', async () => {
    const { parseWeather } = await import('../src/weather');
    const d = parseWeather({ current: { temperature_2m: 50, weather_code: 0, is_day: 1 }, daily: { time: ['2026-11-15', '2026-11-16'], temperature_2m_max: [55, 60], temperature_2m_min: [40, 42], weather_code: [0, 61], precipitation_probability_max: [5, 80] } });
    expect(d!.days).toHaveLength(2);
    expect(d!.days[1]).toMatchObject({ date: '2026-11-16', high_f: 60, summary: 'Rain', precip_pct: 80 });
  });
});
