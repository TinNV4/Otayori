/**
 * Deterministic scoring — no model involved, so the ranking is explainable and testable.
 * total = 0.30·weather + 0.20·season + 0.15·travel + 0.15·cost + 0.10·kids + 0.10·crowd + events bonus + preference bonus
 * Every part is 0..1; `reasons`/`warnings` are the Vietnamese lines shown to families.
 */
import { CostEstimate, DayWeather, DEFAULT_HOUSEHOLD, Home, Household, OutingProfile, PREF_TAG_VI, PrefTag, ResearchItem, Research, ScoredDay, ScoreParts, SeasonWindow, Spot } from './types.ts';
import { travelMinutes } from './signals.ts';
import { costScore, estimateCost, yen } from './cost.ts';

export const WEIGHTS: Omit<ScoreParts, 'events' | 'prefs'> = { weather: 0.3, season: 0.2, travel: 0.15, cost: 0.15, kids: 0.1, crowd: 0.1 };

const clamp = (x: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
const round2 = (x: number) => Math.round(x * 100) / 100;

/** WMO code → short Vietnamese label + icon. */
export function weatherLabel(code: number): string {
  if (code <= 1) return '☀️ nắng';
  if (code === 2) return '🌤️ ít mây';
  if (code === 3) return '☁️ nhiều mây';
  if (code === 45 || code === 48) return '🌫️ sương mù';
  if (code >= 51 && code <= 57) return '🌦️ mưa phùn';
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return '🌧️ mưa';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return '❄️ tuyết';
  if (code >= 95) return '⛈️ dông';
  return '🌥️';
}

const isSnow = (code: number) => (code >= 71 && code <= 77) || code === 85 || code === 86;

/** Is MM-DD of `date` inside the window (handles windows across New Year)? */
export function inWindow(date: string, w: SeasonWindow): boolean {
  const md = date.slice(5);
  return w.from <= w.to ? md >= w.from && md <= w.to : md >= w.from || md <= w.to;
}

export function seasonScore(spot: Spot, date: string): { score: number; note?: string } {
  const hit = spot.seasons.find(w => inWindow(date, w));
  return hit ? { score: 1, note: hit.note_vi } : { score: spot.base };
}

/** 1 = perfect outdoor day. Indoor places don't care about rain (and become the better pick when it pours). */
export function weatherScore(spot: Spot, w: DayWeather | undefined): { score: number; reasons: string[]; warnings: string[] } {
  const reasons: string[] = [];
  const warnings: string[] = [];
  if (!w) return { score: 0.6, reasons, warnings: ['Chưa có dự báo cho ngày này'] };
  const rain = w.pop / 100;

  let outdoor = 1 - 0.85 * rain ** 1.2;
  if (w.tmax < 5) outdoor -= 0.25;
  else if (w.tmax < 10) outdoor -= 0.1;
  else if (w.tmax > 33) outdoor -= 0.3;
  else if (w.tmax > 30) outdoor -= 0.15;
  if (spot.mountain && w.wind > 35) { outdoor -= 0.2; warnings.push(`Gió mạnh (${Math.round(w.wind)} km/h) — cáp treo có thể dừng`); }
  if (spot.mountain && isSnow(w.code)) { outdoor -= 0.3; warnings.push('Có thể có tuyết/băng trên núi'); }
  if (spot.fuji_view) {
    // Clear = sunny/partly cloudy codes only (fog can come with a low cloud-cover number).
    if (w.cloud < 35 && rain < 0.3 && w.code <= 2) { outdoor += 0.1; reasons.push('🗻 Trời quang — dễ ngắm Phú Sĩ'); }
    else if (w.cloud > 75) { outdoor -= 0.1; warnings.push('Nhiều mây — khó thấy Phú Sĩ'); }
  }
  outdoor = clamp(outdoor);
  const indoor = clamp(0.75 + 0.25 * rain);

  const score = spot.type === 'outdoor' ? outdoor : spot.type === 'indoor' ? indoor : 0.5 * outdoor + 0.5 * indoor;
  if (rain >= 0.5 && spot.type !== 'outdoor') reasons.push('☔ Trời mưa — chỗ này có khu trong nhà');
  if (rain >= 0.5 && spot.type === 'outdoor') warnings.push(`Khả năng mưa ${w.pop}%`);
  if (w.tmax < 8 && spot.type !== 'indoor') warnings.push(`Lạnh (cao nhất ${Math.round(w.tmax)}°C) — mặc ấm`);
  return { score: clamp(score), reasons, warnings };
}

/** 30 min or less = 1, 3 hours = 0. */
export function travelScore(minutes: number): number {
  return clamp(1 - (minutes - 30) / 150);
}

export function kidsScore(spot: Spot, kids: number[]): { score: number; warnings: string[] } {
  if (!kids.length) return { score: 1, warnings: [] };
  const youngest = Math.min(...kids);
  const warnings: string[] = [];
  let score = 1;
  if (youngest < spot.kid_min_age) { score -= 0.5; warnings.push(`Hợp với bé từ ${spot.kid_min_age} tuổi`); }
  if (youngest < 3 && !spot.stroller) { score -= 0.3; warnings.push('Khó đẩy xe nôi — nên dùng địu'); }
  return { score: clamp(score), warnings };
}

/** Popular place + holiday/peak season → crowded. */
export function crowdScore(spot: Spot, isHoliday: boolean, inPeak: boolean): { score: number; warnings: string[] } {
  let score = 1 - (spot.popularity - 1) * 0.25;
  if (isHoliday) score -= 0.15;
  if (inPeak && spot.popularity >= 2) score -= 0.15;
  const warnings = spot.popularity === 3 && (isHoliday || inPeak) ? ['Rất đông — nên đi sớm (trước 8h)'] : [];
  return { score: clamp(score), warnings };
}

/** Festival/event this weekend → bonus; a closure (運休, 休園) sinks the spot. */
export function eventsBonus(items: { events: ResearchItem[]; closures: ResearchItem[] } | undefined, date: string): { bonus: number; events: ResearchItem[]; warnings: string[] } {
  if (!items) return { bonus: 0, events: [], warnings: [] };
  const onDay = (i: ResearchItem) => !i.date || i.date === date;
  const events = items.events.filter(onDay);
  const closures = items.closures.filter(onDay);
  const bonus = Math.min(0.15, events.length * 0.08) - (closures.length ? 0.5 : 0);
  return { bonus, events, warnings: closures.map(c => `⛔ ${c.title_vi}`) };
}

/** What one family asked for this weekend, resolved to spot ids. */
export interface PrefsMatch {
  tags: PrefTag[];
  wished: Set<string>;
  /** Max for the whole family, yen. */
  budget_yen?: number;
}

/** Wished place +0.3 (lands it near the top); each matching interest +0.06 (max 0.12); "gần nhà" favours ≤ 60 min. */
export function prefsBonus(spot: Spot, prefs: PrefsMatch | undefined, minutes: number, cost?: CostEstimate): { bonus: number; reasons: string[]; warnings: string[] } {
  if (!prefs) return { bonus: 0, reasons: [], warnings: [] };
  const reasons: string[] = [];
  const warnings: string[] = [];
  let bonus = 0;
  if (prefs.wished.has(spot.id)) { bonus += 0.3; reasons.push('🎯 Nơi bạn muốn đi'); }
  // "tiết kiệm": cost counts double. A budget: over it sinks the place (unless they asked for it by name).
  if (cost && prefs.tags.includes('cheap')) bonus += 0.15 * costScore(cost) - 0.05;
  if (cost && prefs.budget_yen) {
    if (cost.total > prefs.budget_yen) { if (!prefs.wished.has(spot.id)) bonus -= 0.3; warnings.push(`Vượt ngân sách: ~${yen(cost.total)} > ${yen(prefs.budget_yen)}`); }
  }
  const interests = prefs.tags.filter(t => t !== 'near' && t !== 'cheap');
  const hits = interests.filter(t => spot.tags.includes(t) || (t === 'indoor' && spot.type !== 'outdoor'));
  if (hits.length) { bonus += Math.min(0.12, hits.length * 0.06); reasons.push(`🎯 Đúng ý: ${hits.map(t => PREF_TAG_VI[t]).join(', ')}`); }
  else if (interests.length && !prefs.wished.has(spot.id)) bonus -= 0.05;
  if (prefs.tags.includes('indoor') && spot.type === 'outdoor') bonus -= 0.1;
  if (prefs.tags.includes('near')) bonus += minutes <= 60 ? 0.06 : -0.05;
  return { bonus, reasons, warnings };
}

export function scoreSpotDay(args: {
  spot: Spot; date: string; home: Home; weather?: DayWeather; profile: OutingProfile;
  holidays: Record<string, string>; research?: Research; prefs?: PrefsMatch; household?: Household;
}): ScoredDay {
  const { spot, date, home, weather, profile, holidays, research, prefs } = args;
  const minutes = travelMinutes(home, spot);
  const cost = estimateCost(spot, home, args.household || DEFAULT_HOUSEHOLD);
  const season = seasonScore(spot, date);
  const w = weatherScore(spot, weather);
  const k = kidsScore(spot, profile.kids);
  const wd = new Date(`${date}T00:00:00Z`).getUTCDay();
  const holiday = !!holidays[date] || ((wd === 0 || wd === 6) && Object.keys(holidays).some(h => Math.abs(Date.parse(h) - Date.parse(date)) <= 86400_000));
  const c = crowdScore(spot, holiday, !!season.note);
  const ev = eventsBonus(research?.spots[spot.id], date);
  const pf = prefsBonus(spot, prefs, minutes, cost);

  const parts: ScoreParts = {
    weather: round2(w.score * WEIGHTS.weather),
    season: round2(season.score * WEIGHTS.season),
    travel: round2(travelScore(minutes) * WEIGHTS.travel),
    // Unknown ticket price (place outside the catalog): neutral, not "free".
    cost: round2((cost.tickets === null ? 0.5 : costScore(cost)) * WEIGHTS.cost),
    kids: round2(k.score * WEIGHTS.kids),
    crowd: round2(c.score * WEIGHTS.crowd),
    events: round2(ev.bonus),
    prefs: round2(pf.bonus),
  };
  const total = round2(Object.values(parts).reduce((a, b) => a + b, 0));

  const reasons: string[] = [...pf.reasons];
  if (season.note) reasons.push(`🍁 Đang mùa: ${season.note}`);
  for (const e of ev.events) reasons.push(`🎉 ${e.title_vi}`);
  if (weather) reasons.push(`${weatherLabel(weather.code)} ${Math.round(weather.tmin)}–${Math.round(weather.tmax)}°C, mưa ${weather.pop}%`);
  reasons.push(...w.reasons);
  const trending = research?.spots[spot.id]?.trending_vi;
  if (trending) reasons.push(`🔥 ${trending}`);

  return {
    spot, date, total, parts, weather, travel_min: minutes, cost, season_note: season.note,
    reasons, warnings: [...ev.warnings, ...pf.warnings, ...w.warnings, ...k.warnings, ...c.warnings], events: ev.events,
  };
}

/** Score every spot on every day; keep each spot's best day; best first. */
export function rankSpots(args: {
  spots: Spot[]; dates: string[]; home: Home; weather: Map<string, DayWeather[]>; profile: OutingProfile;
  holidays: Record<string, string>; research?: Research; prefs?: PrefsMatch; household?: Household;
}): { ranked: ScoredDay[]; all: ScoredDay[] } {
  const all: ScoredDay[] = [];
  for (const spot of args.spots) {
    // A place the family asked for is always shown, even if it is far.
    if (travelMinutes(args.home, spot) > args.profile.maxMinutes && !args.prefs?.wished.has(spot.id)) continue;
    for (const date of args.dates) {
      all.push(scoreSpotDay({ ...args, spot, date, weather: args.weather.get(spot.id)?.find(w => w.date === date) }));
    }
  }
  const best = new Map<string, ScoredDay>();
  for (const s of all) {
    const cur = best.get(s.spot.id);
    if (!cur || s.total > cur.total) best.set(s.spot.id, s);
  }
  return { ranked: [...best.values()].sort((a, b) => b.total - a.total), all };
}
