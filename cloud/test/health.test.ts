import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/index';
import { tool, workerFetch, inDesk, openDisplay, faceHello, S, uid, sleep } from './helpers';
import { SPOKEN_FALLBACK_MS } from '../src/desk';

const health = async (token: string | null = S.ha, method = 'GET') => {
  const res = await workerFetch('/api/health', { method, headers: token === null ? {} : { authorization: `Bearer ${token}` } });
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, text, headers: res.headers };
};
/** Poll until fn(body) holds (socket messages are handled asynchronously). */
async function healthUntil(fn: (b: any) => boolean) {
  let b: any = null;
  for (let i = 0; i < 50; i++) { b = (await health()).body; if (fn(b)) return b; await sleep(20); }
  return b;
}

describe('GET /api/health (v1.6.7)', () => {
  it('requires Bearer HA_READ_TOKEN (other tokens rejected, no echo); auth before method', async () => {
    for (const tok of [null, '', S.mcp, S.face, S.desk01, S.ha.slice(0, -1), S.ha + 'x']) {
      const r = await health(tok);
      expect(r.status, String(tok)).toBe(401);
      expect(r.headers.get('www-authenticate')).toBe('Bearer');
      if (tok) expect(r.text).not.toContain(tok);
    }
    expect((await health(null, 'POST')).status).toBe(401);
    expect((await health(S.ha, 'POST')).status).toBe(405);
    const r = await health();
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
  });

  it('fails closed (503) when HA_READ_TOKEN is unset or reuses another secret', async () => {
    const get = (tok: string, extra: Record<string, unknown>) => worker.fetch(new Request('https://desk.example/api/health', { headers: { authorization: `Bearer ${tok}` } }) as any, { ...(env as any), ...extra });
    expect((await get(S.ha, { HA_READ_TOKEN: undefined })).status).toBe(503);
    for (const reused of [S.mcp, S.face, S.desk01]) expect((await get(reused, { HA_READ_TOKEN: reused })).status).toBe(503);
  });

  it('with nothing connected and no reply yet', async () => {
    expect((await health()).body).toEqual({ ok: true, version: '1.16.1', displays: [], last_reply_s_ago: null, last_spoken_s_ago: null, last_spoken_via: null });
  });

  it('lists connected displays; local voice is unknown until the face reports, then ok/down', async () => {
    const face = await openDisplay(faceHello({ device_id: 'pi-face', fw: 'face-cloud-1.6.7' }));
    await face.next((m) => m.type === 'snapshot');
    let b = await healthUntil((x) => x.displays.length === 1);
    expect(b.displays).toEqual([{ device_id: 'pi-face', role: 'face', fw: 'face-cloud-1.6.7', connected_for_s: expect.any(Number), local_voice: 'unknown', local_voice_ms: null, local_voice_checked_s_ago: null }]);
    face.send({ type: 'health', local_voice: 'ok', ms: 1620 });
    b = await healthUntil((x) => x.displays[0]?.local_voice === 'ok');
    expect(b.displays[0]).toMatchObject({ local_voice: 'ok', local_voice_ms: 1620, local_voice_checked_s_ago: 0 });
    face.send({ type: 'health', local_voice: 'down', ms: 12000 });
    b = await healthUntil((x) => x.displays[0]?.local_voice === 'down');
    expect(b.displays[0]).toMatchObject({ local_voice: 'down', local_voice_ms: 12000 });
    face.ws.close();
    expect((await healthUntil((x) => x.displays.length === 0)).displays).toEqual([]);
  });

  it('drops malformed health reports and refuses them before hello', async () => {
    const face = await openDisplay(faceHello());
    await face.next((m) => m.type === 'snapshot');
    face.send({ type: 'health', local_voice: 'great', ms: 1 });
    face.send({ type: 'health', local_voice: 'ok', ms: -1 });
    face.send({ type: 'health', local_voice: 'ok', ms: 1.5 });
    face.send({ type: 'health', local_voice: 'ok', ms: 1, extra: true });
    await sleep(100);
    expect((await health()).body.displays[0].local_voice).toBe('unknown');
    face.ws.close();
    const d = await openDisplay(null);
    d.send({ type: 'health', local_voice: 'ok', ms: 1 });
    expect((await d.closed).code).toBe(4401);
  });

  it('reports reply and spoken ages and how it was spoken; no message text', async () => {
    const id = uid();
    await tool('robot_notify', { event_id: id, title: 'Secret plans', body: 'Do not leak.', speak: true, sender: 'Grok Bot' });
    let r = await health();
    expect(r.body).toMatchObject({ last_reply_s_ago: 0, last_spoken_s_ago: null, last_spoken_via: 'pending' });
    expect(r.text).not.toContain('Secret');
    const face = await openDisplay(faceHello());
    await face.next((m) => m.type === 'snapshot');
    face.send({ type: 'spoken', event_id: id });
    const b = await healthUntil((x) => x.last_spoken_via === 'face');
    expect(b).toMatchObject({ last_spoken_s_ago: 0, last_spoken_via: 'face' });
    face.ws.close();
    // A reply nobody reported is counted as spoken by the fallback once SPOKEN_FALLBACK_MS has passed.
    await tool('robot_notify', { event_id: uid(), title: 'Unheard', speak: true, sender: 'Grok Bot' });
    await inDesk(async (i) => { i.lastReply.ts -= SPOKEN_FALLBACK_MS + 1000; });
    r = await health();
    expect(r.body).toMatchObject({ last_reply_s_ago: 61, last_spoken_s_ago: null, last_spoken_via: 'fallback' });
  });
});
