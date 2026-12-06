// Constant-time secret comparison and a redacting logger.

const enc = new TextEncoder();

/**
 * Constant-time string comparison. Both sides are hashed first so the comparison never depends on
 * where the strings differ or on their lengths; crypto.subtle.timingSafeEqual compares the digests.
 */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const [ha, hb] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  return (crypto.subtle as unknown as { timingSafeEqual(x: ArrayBuffer, y: ArrayBuffer): boolean }).timingSafeEqual(ha, hb);
}

export const MIN_SECRET_LEN = 32;

/** DEVICE_TOKENS secret: JSON object {"device_id": "token >= 32 chars"}. Invalid entries are ignored. */
export function parseDeviceTokens(raw: string | undefined): { tokens: Map<string, string>; error: string | null } {
  const tokens = new Map<string, string>();
  if (!raw) return { tokens, error: null };
  let obj: unknown;
  try { obj = JSON.parse(raw); } catch { return { tokens, error: 'DEVICE_TOKENS is not valid JSON' }; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { tokens, error: 'DEVICE_TOKENS must be a JSON object' };
  let bad = 0;
  for (const [id, tok] of Object.entries(obj as Record<string, unknown>)) {
    if (/^[A-Za-z0-9_-]{1,32}$/.test(id) && typeof tok === 'string' && tok.length >= MIN_SECRET_LEN && tok.length <= 256) tokens.set(id, tok);
    else bad++;
  }
  return { tokens, error: bad ? `${bad} DEVICE_TOKENS entr${bad === 1 ? 'y' : 'ies'} ignored (device_id [A-Za-z0-9_-]{1,32}, token >= 32 chars)` : null };
}

export function configuredSecret(s: string | undefined): string | null {
  return typeof s === 'string' && s.length >= MIN_SECRET_LEN ? s : null;
}

export type FaceLane = 'main' | 'family';

/**
 * Which face lane a presented token belongs to. Compares both secrets when they are set.
 * If FACE_TOKEN and FAMILY_FACE_TOKEN were set to the same value, returns null (fail closed).
 */
export async function matchDisplayToken(env: { FACE_TOKEN?: string; FAMILY_FACE_TOKEN?: string }, presented: string): Promise<FaceLane | null> {
  const face = configuredSecret(env.FACE_TOKEN);
  const family = configuredSecret(env.FAMILY_FACE_TOKEN);
  const faceOk = !!face && (await safeEqual(presented, face));
  const familyOk = !!family && (await safeEqual(presented, family));
  if (faceOk && familyOk) return null;
  if (familyOk) return 'family';
  if (faceOk) return 'main';
  return null;
}

/**
 * HA_STATE_TOKEN is only for POST /api/face-state. Every other route calls this and refuses the
 * presented token if it matches, even if another secret was (mis)set to the same value (fail closed).
 */
export async function isStateToken(env: { HA_STATE_TOKEN?: string }, presented: string): Promise<boolean> {
  const s = configuredSecret(env.HA_STATE_TOKEN);
  return !!s && (await safeEqual(presented, s));
}

type Fields = Record<string, unknown>;
const SECRET_KEYS = /token|secret|authorization|password|key/i;

/** JSON console logger. Field names that look secret are dropped; values are never secrets by construction. */
export function log(level: 'info' | 'warn' | 'error', msg: string, fields: Fields = {}, secrets: (string | null | undefined)[] = []): void {
  const clean: Fields = {};
  for (const [k, v] of Object.entries(fields)) if (!SECRET_KEYS.test(k)) clean[k] = v;
  let line = JSON.stringify({ level, msg, ...clean });
  for (const s of secrets) if (s && s.length >= 8) line = line.split(s).join('[redacted]');
  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(line);
}
