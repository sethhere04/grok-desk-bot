import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import { evictDurableObject } from 'cloudflare:test';
import { event, tool, openDisplay, faceHello, sleep, S, inDesk } from './helpers';
import { MAX_DROPPED, SOCKET_RATE } from '../src/desk';

const stub = (): any => { const ns: any = (env as any).DESK; return ns.get(ns.idFromName('desk')); };
const instanceId = () => inDesk((i: any) => i.instanceId as string);

describe('display protocol', () => {
  it('snapshot on connect and on reconnect jumps to the present (no replay)', async () => {
    const a = await openDisplay();
    const s0 = await a.next((m) => m.type === 'snapshot');
    await event({ state: 'thinking', request_id: 'req-snap0001', expression: 'skeptical', detail: 'Checking' });
    await event({ state: 'responding', request_id: 'req-snap0001' });
    const last = await a.next((m) => m.type === 'state' && m.state === 'responding');
    a.ws.close();
    await event({ state: 'needs_approval', request_id: 'req-snap0001', expression: 'concerned' });
    const b = await openDisplay({ type: 'hello', device_id: 'desk-01', role: 'esp32', token: S.desk01, last_seq: last.seq });
    const snap = await b.next((m) => m.type === 'snapshot');
    expect(snap).toMatchObject({ state: 'needs_approval', expression: 'concerned', request_id: 'req-snap0001', active_request_id: 'req-snap0001', seq: s0.seq + 3 });
    expect(snap.heartbeat).toEqual({ ping: '{"type":"ping"}', interval_s: 30 });
    await sleep(100);
    expect(b.msgs.filter((m) => m.type === 'state')).toHaveLength(0);
    b.ws.close();
  });

  it('every authenticated display gets state + notify; acks are tracked in robot_status', async () => {
    const esp = await openDisplay();
    const face = await openDisplay(faceHello());
    await esp.next((m) => m.type === 'snapshot'); await face.next((m) => m.type === 'snapshot');
    const r = await event({ state: 'thinking', request_id: 'req-both0001' });
    for (const d of [esp, face]) expect((await d.next((m) => m.type === 'state')).seq).toBe(r.seq);
    esp.send({ type: 'ack', seq: r.seq });
    face.send({ type: 'ack', seq: 999_999 }); // clamped to the real seq
    await sleep(50);
    const st = await tool('robot_status', {});
    const byId = Object.fromEntries(st.displays.map((x: any) => [x.device_id, x]));
    expect(byId['desk-01']).toMatchObject({ role: 'esp32', last_ack: r.seq });
    expect(byId['browser-face']).toMatchObject({ role: 'face', last_ack: r.seq });
    esp.ws.close(); face.ws.close();
  });

  it('display-only: state/notify/speak/binary/oversize/second hello are dropped; 20 drops close it', async () => {
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    const before = (await tool('robot_status', {})).state;
    d.send({ type: 'state', state: 'error' });
    d.send({ type: 'notify', title: 'x' });
    d.send({ type: 'robot_speak', text: 'hi' });
    d.send({ type: 'hello', device_id: 'desk-02', role: 'esp32', token: S.desk02 });
    d.ws.send(new Uint8Array([1, 2, 3]));
    d.send('x'.repeat(5000));
    d.send({ type: 'ack', seq: 1, extra: true });
    await sleep(100);
    expect((await tool('robot_status', {})).state).toBe(before);
    expect((await tool('robot_status', {})).displays.map((x: any) => x.device_id)).toEqual(['desk-01']);
    for (let i = 0; i < MAX_DROPPED; i++) d.send({ type: 'state', state: 'error' });
    expect((await d.closed).code).toBe(4429);
  });

  it('per-connection rate limit: a flood is dropped, and another connection is unaffected', async () => {
    const flood = await openDisplay();
    const calm = await openDisplay(faceHello());
    await flood.next((m) => m.type === 'snapshot'); await calm.next((m) => m.type === 'snapshot');
    for (let i = 0; i < SOCKET_RATE.burst + MAX_DROPPED + 5; i++) flood.send({ type: 'ping', ts: i });
    expect((await flood.closed).code).toBe(4429);
    const pongs = flood.msgs.filter((m) => m.type === 'pong').length;
    expect(pongs).toBeGreaterThanOrEqual(SOCKET_RATE.burst - 2);
    expect(pongs).toBeLessThanOrEqual(SOCKET_RATE.burst + 2);
    calm.send({ type: 'ping', ts: 1 });
    expect((await calm.next((m) => m.type === 'pong')).seq).toBeTypeOf('number');
    calm.ws.close();
  });

  it('one socket per device_id: a new connection replaces the old one (4409)', async () => {
    const a = await openDisplay();
    await a.next((m) => m.type === 'snapshot');
    const b = await openDisplay();
    await b.next((m) => m.type === 'snapshot');
    expect((await a.closed).code).toBe(4409);
    expect((await tool('robot_status', {})).displays).toHaveLength(1);
    b.ws.close();
  });

  it('hibernation: after eviction the sockets survive, state reloads from SQLite storage, seq continues', async () => {
    const d = await openDisplay();
    await d.next((m) => m.type === 'snapshot');
    const r1 = await event({ state: 'thinking', request_id: 'req-hib00001', expression: 'curious' });
    const id1 = await instanceId();
    await evictDurableObject(stub()); // hibernate websockets, drop the in-memory instance
    // Keepalive while hibernated: answered by the runtime auto-response.
    d.ws.send('{"type":"ping"}');
    expect(await d.next((m) => m.type === 'pong' && m.seq === undefined)).toEqual({ type: 'pong' });
    const r2 = await event({ state: 'responding', request_id: 'req-hib00001' });
    expect(r2.applied).toBe(true);
    expect(r2.seq).toBe(r1.seq + 1);
    const st = await d.next((m) => m.type === 'state' && m.state === 'responding');
    expect(st).toMatchObject({ seq: r1.seq + 1, request_id: 'req-hib00001' });
    expect(await instanceId()).not.toBe(id1); // a fresh instance served it
    // Attachment state survived too: still authenticated, older request still stale.
    expect((await tool('robot_status', {})).displays.map((x: any) => x.device_id)).toEqual(['desk-01']);
    d.ws.close();
  });

  it('capacity: pending (pre-hello) sockets are capped', async () => {
    const opened: any[] = [];
    let refused = 0;
    for (let i = 0; i < 12; i++) {
      try { opened.push(await openDisplay(null)); } catch { refused++; }
    }
    expect(refused).toBeGreaterThan(0);
    for (const o of opened) o.ws.close();
  });
});
