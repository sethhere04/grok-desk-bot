import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import { handleTts, TTS_VOICE, TTS_MAX_CHARS } from '../src/tts';
import { workerFetch, S } from './helpers';

const HA = 'https://abc123secretremote.example.com';
const TOK = 'ha-tts-token-SECRET-' + 'E'.repeat(32);
const MP3 = new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3, 4, 5]);
const URL0 = new URL('https://desk.example/tts');
const req = (body: unknown, token: string | null = S.face, headers: Record<string, string> = {}) =>
  new Request(URL0, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const E = (extra: Record<string, unknown> = {}) => ({ ...(env as any), HA_EXTERNAL_URL: HA, HA_TTS_TOKEN: TOK, ...extra });

function memCache() {
  const m = new Map<string, ArrayBuffer>();
  return { m, cache: { match: async (r: Request) => (m.has(r.url) ? new Response(m.get(r.url)!.slice(0)) : undefined), put: async (r: Request, res: Response) => { m.set(r.url, await res.arrayBuffer()); } } as unknown as Cache };
}
function haMock(opts: { status1?: number; status2?: number; hang?: boolean; path?: string } = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (u: string, init: RequestInit) => {
    calls.push({ url: String(u), init });
    if (opts.hang) return new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(new Error('aborted'))));
    if (String(u).endsWith('/api/tts_get_url')) return new Response(JSON.stringify({ url: 'x', path: opts.path ?? '/api/tts_proxy/abc.mp3' }), { status: opts.status1 ?? 200 });
    return new Response(MP3, { status: opts.status2 ?? 200, headers: { 'content-type': 'audio/mpeg' } });
  }) as any;
  return { f, calls };
}

describe('/tts', () => {
  it('requires the face token and same-host origin; POST only', async () => {
    const { f, calls } = haMock();
    expect((await handleTts(req({ text: 'hi' }, null), E(), URL0, { fetch: f, cache: null })).status).toBe(401);
    expect((await handleTts(req({ text: 'hi' }, S.mcp), E(), URL0, { fetch: f, cache: null })).status).toBe(401);
    expect((await handleTts(req({ text: 'hi' }, S.face, { origin: 'https://evil.example' }), E(), URL0, { fetch: f, cache: null })).status).toBe(403);
    expect((await handleTts(new Request(URL0), E(), URL0, { fetch: f, cache: null })).status).toBe(405);
    expect(calls).toHaveLength(0);
    // Real route, no HA secrets configured in the test env: 503 (the face then falls back).
    const r = await workerFetch('/tts', { method: 'POST', headers: { authorization: `Bearer ${S.face}`, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hi' }) });
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: 'tts_not_configured' });
  });

  it('caps length at 400 chars and rejects empty/invalid input', async () => {
    const { f, calls } = haMock();
    const run = (b: unknown) => handleTts(req(b), E(), URL0, { fetch: f, cache: null });
    expect((await run({ text: 'x'.repeat(TTS_MAX_CHARS + 1) })).status).toBe(413);
    expect((await run({ text: ' \u0000 ' })).status).toBe(400);
    expect((await run({ nope: 1 })).status).toBe(400);
    expect((await run('nope')).status).toBe(400);
    expect((await run({ text: 'x'.repeat(TTS_MAX_CHARS) })).status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it('calls HA with voice A and returns audio/mpeg; caches by (voice, text)', async () => {
    const { f, calls } = haMock();
    const { m, cache } = memCache();
    const r = await handleTts(req({ text: 'Hey there.' }), E(), URL0, { fetch: f, cache });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('audio/mpeg');
    expect(r.headers.get('x-tts-cache')).toBe('miss');
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(MP3);
    expect(calls.map((c) => c.url)).toEqual([`${HA}/api/tts_get_url`, `${HA}/api/tts_proxy/abc.mp3`]);
    expect(new Headers(calls[0].init.headers).get('authorization')).toBe(`Bearer ${TOK}`);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ engine_id: 'tts.home_assistant_cloud', message: 'Hey there.', language: 'en-US', options: { voice: TTS_VOICE } });
    expect(TTS_VOICE).toBe('JennyNeural||assistant');
    expect(m.size).toBe(1);
    const r2 = await handleTts(req({ text: '  Hey   there. ' }), E(), URL0, { fetch: f, cache });
    expect(r2.headers.get('x-tts-cache')).toBe('hit');
    expect(new Uint8Array(await r2.arrayBuffer())).toEqual(MP3);
    expect(calls).toHaveLength(2); // served from cache
    await handleTts(req({ text: 'Something else.' }), E(), URL0, { fetch: f, cache });
    expect(m.size).toBe(2);
  });

  it('works with the real Cache API too', async () => {
    const { f, calls } = haMock();
    const t = `cache-api-${crypto.randomUUID()}`;
    expect((await handleTts(req({ text: t }), E(), URL0, { fetch: f })).headers.get('x-tts-cache')).toBe('miss');
    expect((await handleTts(req({ text: t }), E(), URL0, { fetch: f })).headers.get('x-tts-cache')).toBe('hit');
    expect(calls).toHaveLength(2);
  });

  it('503 when HA secrets are missing or the URL is not https; 502/504 on upstream failure; nothing secret logged', async () => {
    const logs: string[] = [];
    const orig = { log: console.log, warn: console.warn, error: console.error };
    const cap = (...a: unknown[]) => logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
    Object.assign(console, { log: cap, warn: cap, error: cap });
    try {
      const ok = haMock();
      expect((await handleTts(req({ text: 'private words' }), E({ HA_TTS_TOKEN: undefined }), URL0, { fetch: ok.f, cache: null })).status).toBe(503);
      expect((await handleTts(req({ text: 'private words' }), E({ HA_EXTERNAL_URL: 'http://ha.local:8123' }), URL0, { fetch: ok.f, cache: null })).status).toBe(503);
      expect(ok.calls).toHaveLength(0);
      expect((await handleTts(req({ text: 'private words' }), E(), URL0, { fetch: haMock({ status1: 401 }).f, cache: null })).status).toBe(502);
      expect((await handleTts(req({ text: 'private words' }), E(), URL0, { fetch: haMock({ status2: 500 }).f, cache: null })).status).toBe(502);
      expect((await handleTts(req({ text: 'private words' }), E(), URL0, { fetch: haMock({ path: 'https://evil.example/x' }).f, cache: null })).status).toBe(502);
      const thrower = (async () => { throw new Error(`boom ${HA} ${TOK}`); }) as any;
      expect((await handleTts(req({ text: 'private words' }), E(), URL0, { fetch: thrower, cache: null })).status).toBe(502);
    } finally { Object.assign(console, orig); }
    const all = logs.join('\n');
    expect(all).toContain('tts.upstream_error');
    for (const s of ['abc123secretremote', 'ha-tts-token-SECRET', 'private words', S.face]) expect(all).not.toContain(s);
  });

  it('times out after 6 s (504)', async () => {
    const t0 = Date.now();
    const r = await handleTts(req({ text: 'slow' }), E(), URL0, { fetch: haMock({ hang: true }).f, cache: null });
    expect(r.status).toBe(504);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(5900);
  }, 15_000);

  it('face: AI is the default voice, the robot voice is gone, and AI falls back to the browser voice', async () => {
    const audio = await (await workerFetch('/face/audio.js')).text();
    const app = await (await workerFetch('/face/app.js')).text();
    expect(audio).toContain("voice: 'ai'");
    expect(audio).not.toMatch(/pitch = 0\.55|Zarvox/);
    expect(audio).toMatch(/if \(!ok && my === token\) \{ lastFallback = true; ok = await sayBrowser/);
    expect(audio).toContain('playbackRate.value = 1.035');
    expect(app).toContain("const order = ['ai', 'retro', 'off']");
    expect(app).toContain("'/tts'");
  });
});
