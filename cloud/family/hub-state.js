// Kitchen hub helpers (v1.15.0): night window, idle/ambient decision, timer formatting, carousel slides.
// Pure logic, no DOM: the family page and Node tests share this file.
(function (root) {
  'use strict';
  const TZ = 'America/New_York';
  const DEFAULTS = { night_start: '21:00', night_end: '06:30', night_mode: 'auto', idle_minutes: 3, talk_audio: 'ipad' };
  const NIGHT_IDLE_MS = 45_000; // at night the dim clock comes back quickly after a touch
  const SLIDE_MS = 10_000;
  const MAX_TILE_SLIDES = 6;
  const CAL_RE = /calendar/i;

  function parseHHMM(s) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ''));
    if (!m) return null;
    const h = Number(m[1]), mi = Number(m[2]);
    return h < 24 && mi < 60 ? h * 60 + mi : null;
  }

  function etMinutes(date) {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(date);
    const h = Number((parts.find((p) => p.type === 'hour') || {}).value) % 24;
    const mi = Number((parts.find((p) => p.type === 'minute') || {}).value);
    return h * 60 + mi;
  }

  function settingsOf(s) { return Object.assign({}, DEFAULTS, s && typeof s === 'object' ? s : {}); }

  /** Is it night-mode time? Handles windows that wrap midnight (21:00-06:30). */
  function isNight(settings, date) {
    const s = settingsOf(settings);
    if (s.night_mode === 'on') return true;
    if (s.night_mode === 'off') return false;
    const a = parseHHMM(s.night_start), b = parseHHMM(s.night_end);
    if (a === null || b === null || a === b) return false;
    const t = etMinutes(date);
    return a < b ? t >= a && t < b : t >= a || t < b;
  }

  function idleMs(settings, night) {
    const s = settingsOf(settings);
    const ms = Math.max(1, Math.min(60, Number(s.idle_minutes) || 3)) * 60_000;
    return night ? Math.min(ms, NIGHT_IDLE_MS) : ms;
  }

  /** Should the dashboard give way to the ambient clock now? Never during a call, an overlay, or a ringing timer. */
  function shouldAmbient(o) {
    if (!o || o.ambient || o.callVisible || o.overlayOpen || o.ringing || o.calling) return false;
    return o.now - o.lastActivity >= o.idleMs;
  }

  /** 9:59, 1:02:03, 0:00. */
  function formatRemaining(ms) {
    const t = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    const ss = String(s).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }

  /** Remaining ms on a timer, using the server clock offset (server_now - Date.now()). */
  function remaining(timer, now, offset) {
    return Math.max(0, Number(timer.ends_at) - (now + (offset || 0)));
  }

  /** A timer is ringing if the server says so or its time is up locally (before the server alarm frame lands). */
  function ringingTimers(timers, now, offset, dismissed) {
    return (timers || []).filter((t) => t && !(dismissed && dismissed.has(t.id)) && (t.ringing || remaining(t, now, offset) <= 0));
  }

  /**
   * Carousel slides, in order: "Up next" (a board tile from a calendar sender), weather, running timers,
   * then up to 6 fresh bot-board tiles (newest first). Each slide has a stable key so the carousel keeps its place.
   */
  function buildSlides(o) {
    const slides = [];
    const now = o.now || Date.now();
    const staleMs = o.staleMs || 12 * 60 * 60_000;
    const tiles = (o.tiles || []).filter((t) => t && t.title && !(t.stale === true || now - Date.parse(t.updated_at) >= staleMs));
    const cal = tiles.find((t) => t.sender && CAL_RE.test(t.sender.name || ''));
    if (cal) slides.push({ kind: 'upnext', key: 'upnext:' + cal.event_id, tile: cal });
    if (o.weather && o.weather.ok) slides.push({ kind: 'weather', key: 'weather', weather: o.weather });
    if (o.timers && o.timers.length) slides.push({ kind: 'timers', key: 'timers', timers: o.timers });
    for (const t of tiles.filter((x) => x !== cal).slice(0, MAX_TILE_SLIDES)) slides.push({ kind: 'tile', key: 'tile:' + t.event_id, tile: t });
    if (!slides.length) slides.push({ kind: 'empty', key: 'empty' });
    return slides;
  }

  /** Keep showing the same slide after a rebuild if it still exists. */
  function nextIndex(oldSlides, oldIndex, newSlides) {
    const key = oldSlides && oldSlides[oldIndex] && oldSlides[oldIndex].key;
    const i = key ? newSlides.findIndex((s) => s.key === key) : -1;
    return i >= 0 ? i : Math.min(Math.max(0, oldIndex), newSlides.length - 1);
  }

  /** Ambient background palette by ET hour. */
  function palette(date) {
    const h = Math.floor(etMinutes(date) / 60);
    if (h >= 5 && h < 9) return 'dawn';
    if (h >= 9 && h < 16) return 'day';
    if (h >= 16 && h < 20) return 'dusk';
    return 'night';
  }

  root.FamilyHub = { TZ, DEFAULTS, NIGHT_IDLE_MS, SLIDE_MS, parseHHMM, etMinutes, settingsOf, isNight, idleMs, shouldAmbient, formatRemaining, remaining, ringingTimers, buildSlides, nextIndex, palette };
})(typeof self !== 'undefined' ? self : globalThis);
