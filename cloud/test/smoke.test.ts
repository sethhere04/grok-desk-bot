import { describe, it, expect } from 'vitest';
import { rpc, openDisplay, event, S } from './helpers';
describe('smoke', () => {
  it('lists tools and moves the face', async () => {
    const l = await rpc('tools/list', {});
    expect(l.status).toBe(200);
    expect(l.body.result.tools.map((t: any) => t.name).sort()).toEqual(['office_event', 'robot_board', 'robot_event', 'robot_kitchen_settings', 'robot_notify', 'robot_show', 'robot_status', 'robot_timer']);
    const d = await openDisplay();
    const snap = await d.next((m) => m.type === 'snapshot');
    const r = await event({ state: 'thinking', request_id: 'req-00000001', expression: 'curious' });
    expect(r.applied).toBe(true);
    const st = await d.next((m) => m.type === 'state');
    expect(st).toMatchObject({ state: 'thinking', expression: 'curious', origin: 'phone', seq: snap.seq + 1 });
    d.ws.close();
  });
});
