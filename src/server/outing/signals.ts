/**
 * Free, keyless data sources for the outing planner:
 *  - Open-Meteo forecast (per spot, so mountain/lake weather is the spot's, not the home's)
 *  - holidays-jp (national holidays → long weekends, crowds)
 *  - GSI address search (city name → coordinates; only the city name is sent)
 * Plus a rough travel-time estimate (no routing API needed).
 */
import fs from 'fs';
import { DayWeather, Home, Spot } from './types.ts';

export type Fetch = typeof fetch;

export function loadSpots(file = process.env.OUTING_SPOTS_FILE || 'data/outing/spots.json'): Spot[] {
  return (JSON.parse(fs.readFileSync(file, 'utf8')) as { spots: Spot[] }).spots;
}

const UA = { 'User-Agent': 'otayori-outing/1.0' };

/** "35.67,139.48" or a place name ("府中市", "東京都府中市"). */
export async function geocode(q: string, f: Fetch = fetch): Promise<Home> {
  const m = q.trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (m) return { label: q.trim(), lat: Number(m[1]), lon: Number(m[2]) };
  const res = await f(`https://msearch.gsi.go.jp/address-search/AddressSearch?q=${encodeURIComponent(q.trim())}`, { headers: UA, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`GSI geocode ${res.status}`);
  const hits = (await res.json()) as Array<{ geometry: { coordinates: [number, number] }; properties: { title: string } }>;
  // Kanto first: "府中市" also exists in Hiroshima.
  const kanto = /^(東京都|神奈川県|埼玉県|千葉県|茨城県|栃木県|群馬県|山梨県)/;
  const hit = hits.find(h => kanto.test(h.properties.title)) || hits[0];
  if (!hit) throw new Error(`Không tìm thấy địa điểm: ${q}`);
  return { label: hit.properties.title, lat: hit.geometry.coordinates[1], lon: hit.geometry.coordinates[0] };
}

/** Daily forecast for each spot on the given dates (Open-Meteo covers 16 days). */
export async function fetchWeather(spots: Pick<Spot, 'id' | 'lat' | 'lon'>[], dates: string[], f: Fetch = fetch): Promise<Map<string, DayWeather[]>> {
  const out = new Map<string, DayWeather[]>();
  if (!spots.length || !dates.length) return out;
  const sorted = [...dates].sort();
  for (let i = 0; i < spots.length; i += 50) {
    const chunk = spots.slice(i, i + 50);
    const url = 'https://api.open-meteo.com/v1/forecast'
      + `?latitude=${chunk.map(s => s.lat.toFixed(4)).join(',')}`
      + `&longitude=${chunk.map(s => s.lon.toFixed(4)).join(',')}`
      + '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,cloud_cover_mean,wind_speed_10m_max'
      + `&timezone=Asia%2FTokyo&start_date=${sorted[0]}&end_date=${sorted[sorted.length - 1]}`;
    const res = await f(url, { headers: UA, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Open-Meteo ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const body = await res.json();
    const list = (Array.isArray(body) ? body : [body]) as Array<{ daily: Record<string, Array<number | string | null>> }>;
    list.forEach((loc, j) => {
      const d = loc.daily;
      const days: DayWeather[] = (d.time as string[]).map((date, k) => ({
        date,
        code: Number(d.weather_code[k] ?? 0),
        tmax: Number(d.temperature_2m_max[k] ?? 15),
        tmin: Number(d.temperature_2m_min[k] ?? 5),
        pop: Number(d.precipitation_probability_max[k] ?? 0),
        cloud: Number(d.cloud_cover_mean[k] ?? 50),
        wind: Number(d.wind_speed_10m_max[k] ?? 0),
      })).filter(w => dates.includes(w.date));
      out.set(chunk[j].id, days);
    });
  }
  return out;
}

/** Japanese national holidays (date → name). Empty on failure: holidays only tune crowd scores. */
export async function fetchHolidays(f: Fetch = fetch): Promise<Record<string, string>> {
  try {
    const res = await f('https://holidays-jp.github.io/api/v1/date.json', { headers: UA, signal: AbortSignal.timeout(10_000) });
    return res.ok ? ((await res.json()) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const plus = (date: string, n: number) => iso(new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400_000));
const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

/**
 * The coming weekend in JST: Sat + Sun (today counts if it is Sat/Sun), extended by an adjacent
 * Friday/Monday holiday (3-day weekend). `start` forces a given Saturday.
 */
export function weekendDates(todayJst: string, holidays: Record<string, string> = {}, start?: string): string[] {
  let sat = start || todayJst;
  if (!start) {
    const wd = weekday(todayJst);
    if (wd === 0) sat = plus(todayJst, -1);
    else if (wd !== 6) sat = plus(todayJst, 6 - wd);
  }
  const days = [sat, plus(sat, 1)];
  if (holidays[plus(sat, -1)]) days.unshift(plus(sat, -1));
  if (holidays[plus(sat, 2)]) days.push(plus(sat, 2));
  return days.filter(d => d >= todayJst);
}

/** Great-circle distance in km. */
export function haversineKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const r = (x: number) => (x * Math.PI) / 180;
  const dLat = r(b.lat - a.lat);
  const dLon = r(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

/**
 * Door-to-door estimate by train/car around Tokyo: 15 min to get going + road distance (×1.3) at ~40 km/h.
 * Good enough to rank "near vs far"; the message says "khoảng".
 */
export function travelMinutes(home: Home, spot: Pick<Spot, 'lat' | 'lon'>): number {
  const km = haversineKm(home, spot) * 1.3;
  return Math.round((15 + (km / 40) * 60) / 5) * 5;
}
