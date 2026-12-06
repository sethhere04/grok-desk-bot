import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/index';
import { workerFetch } from './helpers';

describe('path isolation', () => {
  it('only /mcp, /display, /healthz, /face* and /family exist', async () => {
    const ok = await workerFetch('/healthz');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, version: '1.16.1' });
    for (const p of ['/face', '/face/app.js', '/face/engine.js', '/face/audio.js', '/face/wake.js', '/face/face.css', '/family', '/family/app.js', '/family/family.css', '/family/convo-state.js']) expect((await workerFetch(p)).status, p).toBe(200);
    for (const p of ['/', '/mcp/', '/MCP', '/mcp/x', '/display/', '/healthz/', '/face/', '/family/', '/office', '/office/app.js', '/office/plan.js', '/api/office-state', '/face/index.html', '/face/../src/index.ts', '/voice', '/debug', '/debug/api/status', '/ws', '/.dev.vars', '/wrangler.jsonc', '/favicon.ico', '/sse', '/robots.txt', '/face.js']) {
      const r = await workerFetch(p);
      expect(r.status, p).toBe(404);
      expect(await r.text()).toBe('{"error":"not_found"}');
    }
    expect((await workerFetch('/healthz', { method: 'POST' })).status).toBe(405);
    expect((await workerFetch('/face', { method: 'POST' })).status).toBe(404);
  });

  it('face assets carry a strict CSP; FACE_ENABLED=false removes them', async () => {
    const r = await workerFetch('/face');
    expect(r.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const html = await r.text();
    expect(html).toContain('/face/app.js');
    expect(html).not.toMatch(/<script>(?!<)/); // no inline scripts
    for (const p of ['/face', '/face/app.js']) {
      const off = await worker.fetch(new Request('https://desk.example' + p) as any, { ...(env as any), FACE_ENABLED: 'false' });
      expect(off.status).toBe(404);
    }
  });

  it('the face has no audio, microphone or push-to-talk code', async () => {
    const app = await (await workerFetch('/face/app.js')).text();
    for (const bad of ['getUserMedia', 'AudioContext', '/voice', 'speak_audio', 'localHold']) expect(app).not.toContain(bad);
    expect(app).toContain('{"type":"ping"}');
  });
});
