import { describe, it, expect } from 'vitest';
import { S, openDisplay, familyHello, faceHello, tool, uid, sleep } from './helpers';

const bridgeHello = (fw = 'grok-bridge-1.16') => ({ type: 'hello', device_id: 'mac-bridge', role: 'bridge', token: S.state, fw });
const frame = (n = 1280, fill = 1000) => { const b = new ArrayBuffer(1 + n * 2); const dv = new DataView(b); dv.setUint8(0, 1); for (let i = 0; i < n; i++) dv.setInt16(1 + i * 2, fill, true); return b; };
const waitBins = async (d: { bins: ArrayBuffer[] }, n: number, ms = 2000) => { const t = Date.now(); while (d.bins.length < n && Date.now() - t < ms) await sleep(20); return d.bins.length; };

describe('v1.16.0 iPad call audio', () => {
  it('starts an iPad-audio call on the bridge, relays audio both ways, and ends it', async () => {
    const br = await openDisplay(bridgeHello());
    await br.next((m) => m.type === 'snapshot');
    const fam = await openDisplay(familyHello());
    await fam.next((m) => m.type === 'snapshot');
    // Before a call, audio from either side goes nowhere.
    fam.ws.send(frame()); br.ws.send(frame());
    await sleep(150);
    expect(br.bins.length + fam.bins.length).toBe(0);

    fam.send({ type: 'call', action: 'start' });
    const ring = await fam.next((m) => m.type === 'call' && m.status === 'ringing');
    const start = await br.next((m) => m.type === 'talk' && m.action === 'start');
    expect(start).toMatchObject({ audio: 'ipad', call_id: ring.call_id });

    br.send({ type: 'call_status', call_id: ring.call_id, status: 'live' });
    await fam.next((m) => m.type === 'call' && m.status === 'live');

    for (let i = 0; i < 5; i++) fam.ws.send(frame(1280, 1234));
    expect(await waitBins(br, 5)).toBe(5);
    expect(new DataView(br.bins[0]).getInt16(1, true)).toBe(1234);
    for (let i = 0; i < 4; i++) br.ws.send(frame(1280, -77));
    expect(await waitBins(fam, 4)).toBe(4);
    expect(new DataView(fam.bins[0]).getInt16(1, true)).toBe(-77);

    // Another kitchen screen can't take the call; other lanes can't use call messages at all.
    const fam2 = await openDisplay(familyHello({ device_id: 'family-face-2' }));
    await fam2.next((m) => m.type === 'snapshot');
    fam2.send({ type: 'call', action: 'start' });
    expect((await fam2.next((m) => m.type === 'call')).status).toBe('busy');
    fam2.ws.send(frame());
    await sleep(100);
    expect(br.bins.length).toBe(5);
    const face = await openDisplay(faceHello());
    await face.next((m) => m.type === 'snapshot');
    face.send({ type: 'call', action: 'start' });
    await sleep(100);
    expect(br.msgs.filter((m) => m.type === 'talk').length).toBe(1);

    const st = await tool('robot_status', {});
    expect(st.ipad_call_active).toBe(true);
    expect(st.bridge_fw).toBe('grok-bridge-1.16');

    fam.send({ type: 'call', action: 'end' });
    const end = await br.next((m) => m.type === 'talk' && m.action === 'end');
    expect(end).toMatchObject({ call_id: ring.call_id, reason: 'ended_on_ipad' });
    await fam.next((m) => m.type === 'call' && m.status === 'ended');
    br.ws.send(frame());
    await sleep(100);
    expect(fam.bins.length).toBe(4);
    for (const d of [br, fam, fam2, face]) d.ws.close();
  });

  it('bridge-reported end/busy clears the call; old bridges and no bridge are refused', async () => {
    const fam = await openDisplay(familyHello());
    await fam.next((m) => m.type === 'snapshot');
    fam.send({ type: 'call', action: 'start' });
    expect(await fam.next((m) => m.type === 'call')).toMatchObject({ status: 'error', reason: 'bridge_offline' });
    const old = await openDisplay(bridgeHello('grok-bridge-1.15'));
    await old.next((m) => m.type === 'snapshot');
    await sleep(1100);
    fam.msgs.length = 0;
    fam.send({ type: 'call', action: 'start' });
    expect(await fam.next((m) => m.type === 'call')).toMatchObject({ status: 'error', reason: 'bridge_needs_update' });
    old.ws.close();
    const br = await openDisplay(bridgeHello('grok-bridge-1.16'));
    await br.next((m) => m.type === 'snapshot');
    await sleep(1100);
    fam.msgs.length = 0;
    fam.send({ type: 'call', action: 'start' });
    const ring = await fam.next((m) => m.type === 'call' && m.status === 'ringing');
    br.send({ type: 'call_status', call_id: ring.call_id, status: 'busy', reason: 'dot_in_call' });
    expect(await fam.next((m) => m.type === 'call' && m.status === 'busy')).toMatchObject({ reason: 'dot_in_call' });
    fam.ws.send(frame());
    await sleep(100);
    expect(br.bins.length).toBe(0); // call cleared: no relay
    // A family face may not send call_status; a bridge may not send call.
    fam.send({ type: 'call_status', call_id: ring.call_id, status: 'live' });
    br.send({ type: 'call', action: 'start' });
    await sleep(100);
    expect(br.msgs.filter((m) => m.type === 'talk').length).toBe(1);
    fam.ws.close(); br.ws.close();
  });

  it('a page that goes away mid-call hangs up on the Mac; bridge loss ends the iPad call', async () => {
    const br = await openDisplay(bridgeHello());
    await br.next((m) => m.type === 'snapshot');
    const fam = await openDisplay(familyHello());
    await fam.next((m) => m.type === 'snapshot');
    fam.send({ type: 'call', action: 'start' });
    const ring = await fam.next((m) => m.type === 'call' && m.status === 'ringing');
    fam.ws.close();
    const end = await br.next((m) => m.type === 'talk' && m.action === 'end');
    expect(end).toMatchObject({ call_id: ring.call_id, reason: 'ipad_disconnected' });

    // Reloaded page: a fresh socket replaces the old one (same device id) and can call again.
    const fam2 = await openDisplay(familyHello());
    await fam2.next((m) => m.type === 'snapshot');
    await sleep(1100);
    fam2.send({ type: 'call', action: 'start' });
    const ring2 = await fam2.next((m) => m.type === 'call' && m.status === 'ringing');
    expect(ring2.call_id).not.toBe(ring.call_id);
    // A bridge that drops and comes back within the grace period keeps the call, and audio flows to the new socket.
    br.ws.close();
    await sleep(500);
    const br2 = await openDisplay(bridgeHello());
    await br2.next((m) => m.type === 'snapshot');
    fam2.ws.send(frame(1280, 55));
    expect(await waitBins(br2, 1)).toBe(1);
    await sleep(12_500);
    expect(fam2.msgs.some((m) => m.type === 'call' && m.status === 'ended')).toBe(false);
    // Gone for good: the iPad call ends after the grace period.
    br2.ws.close();
    expect(await fam2.next((m) => m.type === 'call' && m.status === 'ended', 15_000)).toMatchObject({ reason: 'bridge_disconnected' });
    fam2.ws.close();
  }, 40_000);

  it('oversized or unauthenticated binary is refused; talk_audio setting + page toggle', async () => {
    const pre = await openDisplay(null);
    pre.ws.send(frame());
    expect((await pre.closed).code).toBe(4401);
    const fam = await openDisplay(familyHello());
    const snap = await fam.next((m) => m.type === 'snapshot');
    expect(snap.kitchen.talk_audio).toBe('ipad');
    fam.ws.send(new ArrayBuffer(9000));
    const set = await tool('robot_kitchen_settings', { talk_audio: 'dot' });
    expect(set.settings.talk_audio).toBe('dot');
    expect((await fam.next((m) => m.type === 'kitchen' && m.kitchen.talk_audio === 'dot'))).toBeTruthy();
    fam.send({ type: 'kitchen_pref', talk_audio: 'ipad' });
    await fam.next((m) => m.type === 'kitchen' && m.kitchen.talk_audio === 'ipad');
    expect((await tool('robot_kitchen_settings', {})).settings.talk_audio).toBe('ipad');
    const bad = await tool('robot_kitchen_settings', { talk_audio: 'phone' });
    expect(bad?.ok ?? false).toBe(false);
    const face = await openDisplay(faceHello());
    await face.next((m) => m.type === 'snapshot');
    face.send({ type: 'kitchen_pref', talk_audio: 'dot' });
    await sleep(100);
    expect((await tool('robot_kitchen_settings', {})).settings.talk_audio).toBe('ipad');
    fam.ws.close(); face.ws.close();
  });
});
