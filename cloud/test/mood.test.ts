import { describe, it, expect } from 'vitest';
import { rpc, tool, openDisplay, faceHello, uid, workerFetch } from './helpers';
import { robotNotifySchema, EXPRESSIONS } from '../src/schemas';

describe('robot_notify mood (v1.5)', () => {
  it('schema: mood is optional and limited to the expressions', () => {
    expect(robotNotifySchema.safeParse({ event_id: uid(), title: 't' }).success).toBe(true);
    for (const m of EXPRESSIONS) expect(robotNotifySchema.safeParse({ event_id: uid(), title: 't', mood: m }).success, m).toBe(true);
    for (const m of ['angry', '', 'HAPPY', 3, null]) expect(robotNotifySchema.safeParse({ event_id: uid(), title: 't', mood: m }).success, String(m)).toBe(false);
  });

  it('is advertised in the MCP tool schema', async () => {
    const r = await rpc('tools/list', {});
    const t = r.body.result.tools.find((x: any) => x.name === 'robot_notify');
    expect(t.inputSchema.properties.mood.enum).toEqual([...EXPRESSIONS]);
  });

  it('rejects an invalid mood over MCP', async () => {
    const r = await rpc('tools/call', { name: 'robot_notify', arguments: { event_id: uid(), title: 't', mood: 'furious' } });
    expect(r.body.result?.isError ?? !!r.body.error).toBe(true);
  });

  it('passes mood to displays (live, queued and snapshot history); null when absent', async () => {
    const d = await openDisplay(faceHello());
    await d.next((m) => m.type === 'snapshot');
    await tool('robot_notify', { event_id: uid(), title: 'Ha, nice one', body: 'Done.', sender: 'Grok Bot', speak: true, mood: 'amused' });
    expect(await d.next((m) => m.type === 'notify')).toMatchObject({ speak: true, mood: 'amused' });
    await tool('robot_notify', { event_id: uid(), title: 'Queued', mood: 'curious' });
    await tool('robot_notify', { event_id: uid(), title: 'Plain' });
    const d2 = await openDisplay(faceHello({ device_id: 'ipad-face' }));
    const snap = await d2.next((m) => m.type === 'snapshot');
    expect(snap.history.find((h: any) => h.title === 'Ha, nice one').mood).toBe('amused');
    expect(snap.history.find((h: any) => h.title === 'Plain').mood).toBeUndefined();
    const u = uid();
    await tool('robot_notify', { event_id: u, title: 'Urgent mood', urgent: true, mood: 'concerned' });
    expect(await d.next((m) => m.type === 'notify' && m.event_id === u)).toMatchObject({ urgent: true, mood: 'concerned' });
    d.ws.close(); d2.ws.close();
  });

  it('serves audio.js with no external audio files', async () => {
    const r = await workerFetch('/face/audio.js');
    expect(r.status).toBe(200);
    const js = await r.text();
    expect(js).toContain('GrokFaceAudio');
    expect(js).not.toMatch(/\.(mp3|wav|ogg)\b|https?:\/\//);
  });
});
