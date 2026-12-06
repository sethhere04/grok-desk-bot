// Sender identity for multi-bot use: several of the owner's bots share one connector, so every state
// event and notify card carries who sent it. The desk resolves the style (color + monogram) so
// displays (ESP32 included) need no lookup table of their own.
import { sanitizeText } from './sanitize';

export const DEFAULT_SENDER = 'Grok Bot';
export const FAMILY_SENDER = 'Family';
export const SENDER_MAX = 24;
export const SENDER_RE = /^[A-Za-z0-9 ._-]{1,24}$/;

export interface Sender { name: string; monogram: string; color: string; known: boolean }

// Known senders: fixed colors (readable on the dark face) and 1-2 letter monograms.
export const SENDER_STYLES: Record<string, { color: string; monogram: string }> = {
  'Grok Bot': { color: '#7EF9FF', monogram: 'G' },
  'Shop Ops': { color: '#F5A524', monogram: 'SO' },
  'Customer Care': { color: '#3DD68C', monogram: 'CC' },
  'Growth': { color: '#B48CFF', monogram: 'Gr' },
  'Store Manager': { color: '#FF8A65', monogram: 'SM' },
  'Planner': { color: '#E5E7EB', monogram: 'P' },
  'Chef': { color: '#FDBA74', monogram: 'C' },
  'Family': { color: '#F9A8D4', monogram: 'F' },
};
const BY_KEY = new Map(Object.entries(SENDER_STYLES).map(([k, v]) => [k.toLowerCase(), { name: k, ...v }]));

// Unknown senders: a stable color from the name (FNV-1a hash -> hue), light enough for a dark screen.
function fnv1a(s: string): number { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; }
function hslHex(h: number, s: number, l: number): string {
  s /= 100; l /= 100;
  const f = (n: number) => { const k = (n + h / 30) % 12; const c = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)); return Math.round(c * 255).toString(16).padStart(2, '0'); };
  return `#${f(0)}${f(8)}${f(4)}`.toUpperCase();
}
export function initials(name: string): string {
  const words = name.split(/[ ._-]+/).filter(Boolean);
  const s = words.length >= 2 ? words[0][0] + words[1][0] : (words[0] ?? '?').slice(0, 2);
  return s.length === 2 && words.length < 2 ? s[0].toUpperCase() + s[1].toLowerCase() : s.toUpperCase();
}

/**
 * Bots with a cached 1.0 tool schema (no `sender`) put their name in the text instead:
 * "Growth: Sale setup needs OK". When no sender was given, take a leading "<known sender>:" prefix
 * (case-insensitive, known names only) from the title, else from the body, and strip it.
 * A prefix that would leave the title empty is not taken.
 */
export function senderFromPrefix(title: string, body: string): { sender: string | null; title: string; body: string } {
  const take = (text: string) => {
    const m = /^\s*([A-Za-z0-9 ._-]{1,24}?)\s*:\s*/.exec(text);
    const known = m ? BY_KEY.get(m[1].replace(/\s+/g, ' ').toLowerCase()) : undefined;
    return known && m ? { name: known.name, rest: text.slice(m[0].length) } : null;
  };
  const t = take(title);
  if (t && t.rest) return { sender: t.name, title: t.rest, body };
  const b = take(body);
  if (b) return { sender: b.name, title, body: b.rest };
  return { sender: null, title, body };
}

/** Clean a sender name (already schema-validated): collapse spaces, cap, default "Grok Bot". */
export function cleanSender(input: unknown): string {
  const s = sanitizeText(input, SENDER_MAX);
  return s && SENDER_RE.test(s) ? s : DEFAULT_SENDER;
}

export function resolveSender(input: unknown): Sender {
  const name = cleanSender(input);
  const known = BY_KEY.get(name.toLowerCase());
  if (known) return { name: known.name, monogram: known.monogram, color: known.color, known: true };
  return { name, monogram: initials(name), color: hslHex(fnv1a(name.toLowerCase()) % 360, 70, 68), known: false };
}

/**
 * v1.9.0, the office: like resolveSender, but the name is kept exactly. A bot whose name differs from a known sender
 * only in case ("planner" next to "Planner") is a different bot, so it gets its own color.
 */
export function officeStyle(name: string): Sender {
  const s = resolveSender(name);
  return s.name === name ? s : { name, monogram: initials(name), color: hslHex(fnv1a(name) % 360, 70, 68), known: false };
}
