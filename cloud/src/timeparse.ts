// v1.15.0: kitchen alarm times. Clock times are in the owner's zone (America/New_York), DST-aware via Intl.
export const KITCHEN_TZ = 'America/New_York';
const fmt = new Intl.DateTimeFormat('en-US', { timeZone: KITCHEN_TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function etParts(ms: number): { y: number; m: number; d: number; h: number; mi: number; s: number } {
  const parts = fmt.formatToParts(new Date(ms));
  const g = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? NaN);
  return { y: g('year'), m: g('month'), d: g('day'), h: g('hour') % 24, mi: g('minute'), s: g('second') };
}

/** Local (ET) minus UTC, in ms, at the instant `utcMs`. */
function tzOffsetMs(utcMs: number): number {
  const p = etParts(utcMs);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(utcMs / 1000) * 1000;
}

/** An ET wall-clock time to a UTC instant (ms). */
export function etWallToUtc(y: number, mo: number, d: number, h: number, mi: number): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const off = tzOffsetMs(guess);
  let t = guess - off;
  const off2 = tzOffsetMs(t);
  if (off2 !== off) t = guess - off2;
  return t;
}

export const ALARM_MAX_AHEAD_MS = 7 * 24 * 60 * 60_000;

/**
 * "7:30 PM", "7:30pm", "7 pm", "19:30", or ISO 8601 (with offset/Z = that instant; without = ET wall time).
 * A clock time at or before now rings the next day. Returns null if unparseable or more than 7 days ahead.
 */
export function parseAlarmTime(raw: string, now: number): number | null {
  const s = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  let t: number | null = null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})[t ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (iso) {
    if (iso[7]) { const v = Date.parse(raw.trim()); t = Number.isFinite(v) ? v : null; }
    else t = etWallToUtc(+iso[1], +iso[2], +iso[3], +iso[4], +iso[5]);
  } else {
    const m = /^(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?$/.exec(s);
    if (!m) return null;
    let h = Number(m[1]);
    const mi = m[2] ? Number(m[2]) : 0;
    const ap = m[3] ? m[3][0] : null;
    if (mi > 59) return null;
    if (ap) {
      if (h < 1 || h > 12) return null;
      if (ap === 'p' && h !== 12) h += 12;
      if (ap === 'a' && h === 12) h = 0;
    } else if (h > 23 || !m[2]) return null; // a bare "7" is ambiguous
    const p = etParts(now);
    t = etWallToUtc(p.y, p.m, p.d, h, mi);
    if (t <= now + 1000) { const n = etParts(now + 24 * 60 * 60_000); t = etWallToUtc(n.y, n.m, n.d, h, mi); }
  }
  if (t === null || !Number.isFinite(t) || t <= now || t - now > ALARM_MAX_AHEAD_MS) return null;
  return t;
}
