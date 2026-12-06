// C0/C1 control characters, DEL, and Unicode bidi / zero-width formatting characters.
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

/** Replace control chars with spaces, collapse whitespace, trim, and cap length (by code point). */
export function sanitizeText(input: unknown, maxLen?: number): string {
  if (typeof input !== 'string') return '';
  let s = input.normalize('NFC').replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim();
  if (maxLen !== undefined) { const cps = [...s]; if (cps.length > maxLen) s = cps.slice(0, maxLen).join(''); }
  return s;
}
