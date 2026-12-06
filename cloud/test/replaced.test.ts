import { describe, it, expect } from 'vitest';
import { openDisplay, faceHello, workerFetch } from './helpers';

// v1.5.1 regression: two faces with the same device id (two tabs, or Mac + iPad both "browser-face")
// used to kick each other off forever: the desk closes the older socket with 4409 "replaced", and the
// face reconnected immediately, which replaced the other one, and so on.
describe('duplicate device id (4409 replaced)', () => {
  it('the desk closes the older socket with 4409 and keeps the newer one', async () => {
    const a = await openDisplay(faceHello());
    await a.next((m) => m.type === 'snapshot');
    const b = await openDisplay(faceHello());
    await b.next((m) => m.type === 'snapshot');
    expect(await a.closed).toMatchObject({ code: 4409 });
    b.ws.close();
  });

  it('the face does not auto-reconnect after 4409 (waits for a tap)', async () => {
    const js = await (await workerFetch('/face/app.js')).text();
    const onclose = js.slice(js.indexOf('sock.onclose'), js.indexOf('sock.onerror'));
    const i4409 = onclose.indexOf('ev.code === 4409');
    expect(i4409).toBeGreaterThan(0);
    expect(onclose.slice(i4409, onclose.indexOf('\n', i4409))).toMatch(/replaced = true;.*return;/);
    expect(onclose.indexOf('schedule()')).toBeGreaterThan(i4409); // the reconnect comes after the 4409 early return
    expect(js).toMatch(/visibilitychange[^\n]*!replaced/);
    expect(js).toMatch(/if \(replaced\) \{ replaced = false;[^\n]*connect\(\)/);
  });

  it('CSP allows the Cloudflare Web Analytics beacon', async () => {
    const csp = (await workerFetch('/face')).headers.get('content-security-policy')!;
    expect(csp).toContain('script-src \'self\' \'wasm-unsafe-eval\' https://static.cloudflareinsights.com');
    expect(csp).toContain('https://cloudflareinsights.com');
  });
});
