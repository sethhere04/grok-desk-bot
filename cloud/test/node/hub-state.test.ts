import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
import { parseAlarmTime, etWallToUtc, etParts } from '../../src/timeparse';

const ctx: any = { Intl, Date, Math, Number, String, Object, JSON, Array };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync('family/hub-state.js', 'utf8'), ctx);
const H = ctx.FamilyHub;

describe('kitchen hub helpers', () => {
  it('night window wraps midnight and honours on/off', () => {
    const at = (iso: string) => new Date(iso);
    expect(H.isNight({}, at('2026-11-16T03:00:00Z'))).toBe(true); // 22:00 ET
    expect(H.isNight({}, at('2026-11-16T11:00:00Z'))).toBe(true); // 06:00 ET
    expect(H.isNight({}, at('2026-11-16T11:31:00Z'))).toBe(false); // 06:31 ET
    expect(H.isNight({}, at('2026-11-16T17:00:00Z'))).toBe(false); // noon
    expect(H.isNight({ night_mode: 'on' }, at('2026-11-16T17:00:00Z'))).toBe(true);
    expect(H.isNight({ night_mode: 'off' }, at('2026-11-16T03:00:00Z'))).toBe(false);
    expect(H.isNight({ night_start: '13:00', night_end: '14:00' }, at('2026-11-16T18:30:00Z'))).toBe(true);
  });
  it('ambient only when idle and nothing else is up', () => {
    const base = { now: 200_000, lastActivity: 0, idleMs: 180_000 };
    expect(H.shouldAmbient(base)).toBe(true);
    expect(H.shouldAmbient({ ...base, callVisible: true })).toBe(false);
    expect(H.shouldAmbient({ ...base, ringing: true })).toBe(false);
    expect(H.shouldAmbient({ ...base, overlayOpen: true })).toBe(false);
    expect(H.shouldAmbient({ ...base, lastActivity: 100_000 })).toBe(false);
    expect(H.idleMs({ idle_minutes: 3 }, false)).toBe(180_000);
    expect(H.idleMs({ idle_minutes: 3 }, true)).toBe(45_000);
  });
  it('formats countdowns and detects ringing', () => {
    expect(H.formatRemaining(599_001)).toBe('10:00');
    expect(H.formatRemaining(59_000)).toBe('0:59');
    expect(H.formatRemaining(3_723_000)).toBe('1:02:03');
    const t = [{ id: 'a', ends_at: 1000 }, { id: 'b', ends_at: 5000 }, { id: 'c', ends_at: 9000, ringing: true }];
    expect(H.ringingTimers(t, 2000, 0, new Set()).map((x: any) => x.id)).toEqual(['a', 'c']);
    expect(H.ringingTimers(t, 2000, 0, new Set(['a'])).map((x: any) => x.id)).toEqual(['c']);
  });
  it('builds carousel slides: calendar first, weather, timers, fresh tiles', () => {
    const now = Date.parse('2026-11-15T20:00:00Z');
    const tile = (name: string, ago: number, extra = {}) => ({ event_id: name + '-id-0001', title: name + ' title', sender: { name }, updated_at: new Date(now - ago).toISOString(), ...extra });
    const s = H.buildSlides({ now, weather: { ok: true }, timers: [{ id: 'x' }], tiles: [tile('Chef', 1000), tile('Family Calendar', 2000), tile('Old', 13 * 3600_000)] });
    expect(s.map((x: any) => x.kind)).toEqual(['upnext', 'weather', 'timers', 'tile']);
    expect(s[3].tile.sender.name).toBe('Chef');
    expect(H.buildSlides({ now }).map((x: any) => x.kind)).toEqual(['empty']);
    const s2 = H.buildSlides({ now, weather: { ok: true }, tiles: [tile('Chef', 1000)] });
    expect(H.nextIndex(s, 3, s2)).toBe(1);
  });
});

describe('alarm time parsing (America/New_York)', () => {
  const now = Date.parse('2026-11-15T21:00:00Z'); // 4:00 PM EST
  it('clock times today or tomorrow', () => {
    expect(new Date(parseAlarmTime('7:30 PM', now)!).toISOString()).toBe('2026-11-16T00:30:00.000Z');
    expect(new Date(parseAlarmTime('19:30', now)!).toISOString()).toBe('2026-11-16T00:30:00.000Z');
    expect(new Date(parseAlarmTime('6 am', now)!).toISOString()).toBe('2026-11-16T11:00:00.000Z');
    expect(new Date(parseAlarmTime('3:59pm', now)!).toISOString()).toBe('2026-11-16T20:59:00.000Z');
    expect(new Date(parseAlarmTime('12:15 a.m.', now)!).toISOString()).toBe('2026-11-16T05:15:00.000Z');
  });
  it('ISO with and without offsets; rejects junk', () => {
    expect(parseAlarmTime('2026-11-15T17:00:00-05:00', now)).toBe(Date.parse('2026-11-15T22:00:00Z'));
    expect(parseAlarmTime('2026-11-15T17:00', now)).toBe(Date.parse('2026-11-15T22:00:00Z'));
    expect(parseAlarmTime('7', now)).toBeNull();
    expect(parseAlarmTime('13 pm', now)).toBeNull();
    expect(parseAlarmTime('2026-12-30T10:00:00Z', now)).toBeNull();
    expect(parseAlarmTime('2026-11-15T10:00:00Z', now)).toBeNull();
  });
  it('handles DST', () => {
    expect(new Date(etWallToUtc(2026, 7, 1, 8, 0)).toISOString()).toBe('2026-07-01T12:00:00.000Z');
    expect(etParts(Date.parse('2026-07-01T12:00:00Z')).h).toBe(8);
  });
});
