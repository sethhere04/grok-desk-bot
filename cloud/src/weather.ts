// Weather for the family dashboard (location set by WEATHER_LAT / WEATHER_LON / WEATHER_PLACE). Fetched by the Worker (Open-Meteo, no key)
// and cached briefly so the page can stay on a 'self' CSP.
export const WEATHER_TTL_MS = 10 * 60 * 1000;
export const WEATHER_TZ = 'America/New_York';
// Default location is a neutral placeholder. Set WEATHER_LAT, WEATHER_LON and WEATHER_PLACE as Worker vars to change it.
export const DEFAULT_WEATHER_LOCATION = { lat: 40.71, lon: -74.01, place: 'New York, NY' };
let location = DEFAULT_WEATHER_LOCATION;
export function configureWeather(vars?: { WEATHER_LAT?: string; WEATHER_LON?: string; WEATHER_PLACE?: string }) {
  const lat = Number(vars?.WEATHER_LAT), lon = Number(vars?.WEATHER_LON);
  const place = (vars?.WEATHER_PLACE ?? '').trim().slice(0, 60);
  const next = Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && place
    ? { lat, lon, place } : DEFAULT_WEATHER_LOCATION;
  if (next.lat !== location.lat || next.lon !== location.lon || next.place !== location.place) { location = next; cached = null; }
}
const weatherUrl = () => `https://api.open-meteo.com/v1/forecast?latitude=${location.lat}&longitude=${location.lon}&current=temperature_2m,weather_code,is_day&daily=temperature_2m_max,temperature_2m_min,weather_code,precipitation_probability_max&temperature_unit=fahrenheit&timezone=${encodeURIComponent(WEATHER_TZ)}&forecast_days=4`;

export type FamilyWeather = {
  ok: true;
  place: string;
  temp_f: number;
  high_f: number;
  low_f: number;
  code: number;
  summary: string;
  icon: string;
  is_day: boolean;
  as_of: string;
  /** v1.15.0: today + the next 3 days (for the kitchen carousel). May be empty. */
  days: ForecastDay[];
};
export type ForecastDay = { date: string; high_f: number; low_f: number; code: number; summary: string; icon: string; precip_pct: number | null };
export type WeatherResult = FamilyWeather | { ok: false; error: 'weather_unavailable' };

type CacheEntry = { at: number; data: FamilyWeather };
let cached: CacheEntry | null = null;
export let weatherFetch: typeof fetch = fetch;

export function resetWeatherCache(): void { cached = null; }
export function setWeatherFetch(fn: typeof fetch): void { weatherFetch = fn; }
export function setWeatherCacheForTest(data: FamilyWeather, at: number): void { cached = { at, data }; }

// WMO weather interpretation codes used by Open-Meteo.
export function describeWeather(code: number, isDay: boolean): { summary: string; icon: string } {
  if (code === 0) return { summary: 'Clear', icon: isDay ? '☀️' : '🌙' };
  if (code === 1) return { summary: 'Mainly clear', icon: isDay ? '🌤️' : '🌙' };
  if (code === 2) return { summary: 'Partly cloudy', icon: isDay ? '⛅' : '☁️' };
  if (code === 3) return { summary: 'Overcast', icon: '☁️' };
  if (code === 45 || code === 48) return { summary: 'Fog', icon: '🌫️' };
  if (code >= 51 && code <= 57) return { summary: 'Drizzle', icon: '🌦️' };
  if (code >= 61 && code <= 67) return { summary: 'Rain', icon: '🌧️' };
  if (code >= 71 && code <= 77) return { summary: 'Snow', icon: '❄️' };
  if (code >= 80 && code <= 82) return { summary: 'Showers', icon: '🌦️' };
  if (code === 85 || code === 86) return { summary: 'Snow showers', icon: '🌨️' };
  if (code >= 95 && code <= 99) return { summary: 'Thunderstorm', icon: '⛈️' };
  return { summary: 'Weather', icon: isDay ? '🌤️' : '☁️' };
}

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

export function parseWeather(raw: unknown, now = Date.now()): FamilyWeather | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as { current?: Record<string, unknown>; daily?: Record<string, unknown> };
  const current = o.current && typeof o.current === 'object' ? o.current : null;
  const daily = o.daily && typeof o.daily === 'object' ? o.daily : null;
  if (!current || !daily) return null;
  const temp = num(current.temperature_2m);
  const high = num(Array.isArray(daily.temperature_2m_max) ? daily.temperature_2m_max[0] : daily.temperature_2m_max);
  const low = num(Array.isArray(daily.temperature_2m_min) ? daily.temperature_2m_min[0] : daily.temperature_2m_min);
  const code = num(current.weather_code);
  if (temp === null || high === null || low === null || code === null) return null;
  const isDay = current.is_day === 1 || current.is_day === true;
  const { summary, icon } = describeWeather(Math.round(code), isDay);
  const days: ForecastDay[] = [];
  const dates = Array.isArray(daily.time) ? daily.time : [];
  for (let i = 0; i < Math.min(dates.length, 4); i++) {
    const at = (k: string) => { const a = daily[k]; return Array.isArray(a) ? num(a[i]) : null; };
    const hi = at('temperature_2m_max'), lo = at('temperature_2m_min'), dc = at('weather_code');
    if (typeof dates[i] !== 'string' || hi === null || lo === null) continue;
    const d = describeWeather(Math.round(dc ?? code), true);
    days.push({ date: String(dates[i]).slice(0, 10), high_f: Math.round(hi), low_f: Math.round(lo), code: Math.round(dc ?? code), summary: d.summary, icon: d.icon, precip_pct: at('precipitation_probability_max') });
  }
  return {
    ok: true,
    place: location.place,
    temp_f: Math.round(temp),
    high_f: Math.round(high),
    low_f: Math.round(low),
    code: Math.round(code),
    summary,
    icon,
    is_day: isDay,
    as_of: new Date(now).toISOString(),
    days,
  };
}

export async function getFamilyWeather(now = Date.now(), fetchImpl: typeof fetch = weatherFetch): Promise<WeatherResult> {
  if (cached && now - cached.at < WEATHER_TTL_MS) return cached.data;
  const stale = cached && now - cached.at >= WEATHER_TTL_MS ? cached.data : null;
  try {
    const r = await fetchImpl(weatherUrl(), { headers: { accept: 'application/json' } });
    if (!r.ok) return stale ?? { ok: false, error: 'weather_unavailable' };
    const raw: unknown = await r.json();
    const data = parseWeather(raw, now);
    if (!data) return stale ?? { ok: false, error: 'weather_unavailable' };
    cached = { at: now, data };
    return data;
  } catch {
    return stale ?? { ok: false, error: 'weather_unavailable' };
  }
}
