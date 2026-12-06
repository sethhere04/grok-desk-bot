// /tts: Home Assistant Cloud TTS (voice "A": JennyNeural, assistant style) for the face, cached.
// HA_EXTERNAL_URL + HA_TTS_TOKEN are secrets: never logged. The text is never logged either.
import { configuredSecret, isStateToken, log, matchDisplayToken, safeEqual } from './security';

export const TTS_MAX_CHARS = 400;
export const TTS_TIMEOUT_MS = 6000;
export const TTS_VOICE = 'JennyNeural||assistant'; // exactly what sample A used
export const TTS_ENGINE = 'tts.home_assistant_cloud';
const MAX_AUDIO = 2 * 1024 * 1024;
const HDR = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
const json = (status: number, obj: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...HDR, ...extra } });

export function haBase(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  try { const u = new URL(v.trim()); return u.protocol === 'https:' && !u.username && !u.password ? u.origin : null; } catch { return null; }
}

async function sha256Hex(s: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface TtsDeps { fetch: typeof fetch; cache: Cache | null; secrets: (string | undefined)[] }

export async function handleTts(request: Request, env: Env, url: URL, deps: Partial<TtsDeps> = {}): Promise<Response> {
  const f = deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const cache = deps.cache !== undefined ? deps.cache : ((globalThis as any).caches?.default ?? null);
  const secrets = [env.FACE_TOKEN, env.FAMILY_FACE_TOKEN, env.HA_TTS_TOKEN, env.HA_EXTERNAL_URL];
  const L = (level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown> = {}) => log(level, msg, fields, secrets);
  if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' }, { allow: 'POST' });
  const origin = request.headers.get('origin');
  if (origin) { let ok = false; try { ok = new URL(origin).host === url.host; } catch { ok = false; } if (!ok) return json(403, { error: 'forbidden_origin' }); }
  const face = configuredSecret(env.FACE_TOKEN);
  const family = configuredSecret(env.FAMILY_FACE_TOKEN);
  if (!face && !family) return json(503, { error: 'not_configured' });
  const m = /^Bearer ([^\s]+)$/.exec(request.headers.get('authorization') ?? '');
  const lane = m && !(await isStateToken(env, m[1])) ? await matchDisplayToken(env, m[1]) : null;
  if (!m || !lane) { L('warn', 'tts.unauthorized'); return json(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' }); }
  const raw = await request.text();
  if (raw.length > 4096) return json(413, { error: 'too_large' });
  let body: any;
  try { body = JSON.parse(raw); } catch { return json(400, { error: 'bad_json' }); }
  if (!body || typeof body.text !== 'string') return json(400, { error: 'invalid_input' });
  const text = body.text.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return json(400, { error: 'empty' });
  if ([...text].length > TTS_MAX_CHARS) return json(413, { error: 'too_long', max: TTS_MAX_CHARS });
  const base = haBase(env.HA_EXTERNAL_URL), token = env.HA_TTS_TOKEN;
  if (!base || !token) return json(503, { error: 'tts_not_configured' });

  const key = new Request(`https://tts-cache.invalid/v1/${await sha256Hex(TTS_VOICE + '\n' + text)}.mp3`);
  if (cache) {
    const hit = await cache.match(key).catch(() => undefined);
    if (hit) { L('info', 'tts.cache_hit', { chars: text.length }); return audio(hit.body, 'hit'); }
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TTS_TIMEOUT_MS);
  try {
    const auth = { authorization: `Bearer ${token}` };
    const r1 = await f(`${base}/api/tts_get_url`, { method: 'POST', signal: ac.signal, redirect: 'manual', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ engine_id: TTS_ENGINE, message: text, language: 'en-US', options: { voice: TTS_VOICE } }) });
    if (!r1.ok) { L('warn', 'tts.upstream_error', { step: 'get_url', http: r1.status }); return json(502, { error: 'upstream' }); }
    const j = (await r1.json().catch(() => null)) as { path?: unknown } | null;
    const path = typeof j?.path === 'string' && j.path.startsWith('/api/tts_proxy/') ? j.path : null;
    if (!path) { L('warn', 'tts.upstream_error', { step: 'bad_path' }); return json(502, { error: 'upstream' }); }
    const r2 = await f(`${base}${path}`, { signal: ac.signal, redirect: 'manual', headers: auth });
    if (!r2.ok) { L('warn', 'tts.upstream_error', { step: 'audio', http: r2.status }); return json(502, { error: 'upstream' }); }
    const buf = await r2.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > MAX_AUDIO) { L('warn', 'tts.upstream_error', { step: 'size', bytes: buf.byteLength }); return json(502, { error: 'upstream' }); }
    if (cache) await cache.put(key, new Response(buf, { headers: { 'content-type': 'audio/mpeg', 'cache-control': 'public, max-age=2592000' } })).catch(() => {});
    L('info', 'tts.generated', { chars: text.length, bytes: buf.byteLength });
    return audio(buf, 'miss');
  } catch {
    const timeout = ac.signal.aborted;
    L('warn', 'tts.upstream_error', { step: timeout ? 'timeout' : 'network' });
    return json(timeout ? 504 : 502, { error: timeout ? 'timeout' : 'upstream' });
  } finally { clearTimeout(timer); }
}

function audio(body: BodyInit | null, cache: 'hit' | 'miss') {
  return new Response(body, { status: 200, headers: { 'content-type': 'audio/mpeg', 'cache-control': 'private, no-store', 'x-tts-cache': cache, ...HDR } });
}
