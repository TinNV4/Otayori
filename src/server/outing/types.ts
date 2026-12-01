/** Weekend outing suggestions ("đi chơi cuối tuần"): shared types. */

export interface SeasonWindow {
  /** MM-DD, inclusive. A window may wrap the year end (from 11-20 to 02-28). */
  from: string;
  to: string;
  note_vi: string;
}

export interface Spot {
  id: string;
  name_vi: string;
  name_jp: string;
  lat: number;
  lon: number;
  type: 'outdoor' | 'mixed' | 'indoor';
  /** What families can ask for (see PREF_TAGS). */
  tags: PrefTag[];
  /** Folded names people type ("takao", "sanrio"…). */
  aliases?: string[];
  /** Not in the catalog: a place a family asked for (coordinates from the preference parser). */
  adhoc?: boolean;
  /** Ropeways / ridges: wind and snow matter more. */
  mountain: boolean;
  /** Mt Fuji view is part of the point → clear sky is a bonus. */
  fuji_view: boolean;
  /** 1 quiet … 3 very crowded on weekends. */
  popularity: 1 | 2 | 3;
  kid_min_age: number;
  stroller: boolean;
  /** Season score outside any window (indoor/all-year places sit higher). */
  base: number;
  cost_vi: string;
  /** What a family pays there (yen; entry + the main ride). Missing for places outside the catalog. */
  fees?: { adult: number; child: number; free_under: number; child_max: number; note_vi?: string };
  /** Per person, one way, on top of the distance-based fare (private lines, in-area loops). */
  transit_extra?: { adult: number; child: number };
  /** Per car per day. */
  parking?: number;
  duration_h: number;
  seasons: SeasonWindow[];
  url: string;
}

export const PREF_TAGS = ['park', 'indoor', 'scenery', 'mountain', 'water', 'animals', 'rides', 'onsen', 'lights', 'flowers', 'culture', 'learning', 'near', 'cheap'] as const;
export type PrefTag = (typeof PREF_TAGS)[number];

export const PREF_TAG_VI: Record<PrefTag, string> = {
  park: 'công viên', indoor: 'trong nhà', scenery: 'ngắm cảnh', mountain: 'leo núi', water: 'biển/hồ/suối', animals: 'động vật',
  rides: 'khu vui chơi', onsen: 'onsen', lights: 'ngắm đèn', flowers: 'hoa/lá', culture: 'phố cổ/ăn uống', learning: 'bảo tàng', near: 'gần nhà', cheap: 'tiết kiệm',
};

/** Who goes and how (kept on the family; used for the cost estimate). */
export interface Household {
  adults: number;
  /** Kids' ages. */
  kids: number[];
  /** Goes by car (fuel + tolls + parking) instead of train. */
  car: boolean;
}

export const DEFAULT_HOUSEHOLD: Household = { adults: 2, kids: [5], car: false };

export interface CostEstimate {
  /** Round trip for everyone (train fares, or fuel + tolls + parking). */
  transport: number;
  /** Entry / rides; null when unknown (place outside the catalog). */
  tickets: number | null;
  /** Lunch for everyone (rough, same everywhere). */
  food: number;
  total: number;
  mode: 'train' | 'car';
  tickets_note?: string;
}

/** A place a family wants to go this weekend. */
export interface WishPlace {
  /** Shown back to the family. */
  name: string;
  /** Catalog spot it matched. */
  spot_id?: string;
  /** Place outside the catalog: Japanese name + approximate location (for weather/distance). */
  name_jp?: string;
  lat?: number;
  lon?: number;
  type?: Spot['type'];
  tags?: PrefTag[];
}

/** "Tuần này muốn…": what one family asked for, valid until the end of that weekend. */
export interface OutingPrefs {
  tags: PrefTag[];
  places: WishPlace[];
  /** Only these days (subset of the weekend), e.g. Sunday only. */
  days?: Array<'sat' | 'sun'>;
  /** Original message (≤ 120 chars), echoed back. */
  text: string;
  /** Last day (YYYY-MM-DD) it applies to. */
  until: string;
  set_at: string;
  /** Web research runs started for these prefs (capped per weekend). */
  research_runs?: number;
  /** "dưới 10.000 yên": max for the whole family, yen. */
  budget_yen?: number;
}

export interface Home {
  label: string;
  lat: number;
  lon: number;
}

export interface DayWeather {
  date: string;
  /** WMO weather code. */
  code: number;
  tmax: number;
  tmin: number;
  /** Max precipitation probability, %. */
  pop: number;
  /** Mean cloud cover, %. */
  cloud: number;
  /** Max wind, km/h. */
  wind: number;
}

export interface ResearchItem {
  title_vi: string;
  date?: string;
  url?: string;
  kind?: 'festival' | 'illumination' | 'seasonal' | 'event' | 'closure' | 'trending';
}

export interface ExtraIdea {
  name_vi: string;
  name_jp?: string;
  area?: string;
  date?: string;
  why_vi: string;
  url?: string;
}

/** What the research step found on the web for this weekend. */
export interface Research {
  spots: Record<string, { events: ResearchItem[]; closures: ResearchItem[]; trending_vi?: string }>;
  extras: ExtraIdea[];
  model: string;
  cost_usd: number;
  searched_at: string;
  web_searches: number;
}

export interface ScoreParts {
  weather: number;
  season: number;
  travel: number;
  kids: number;
  crowd: number;
  events: number;
  /** Cheaper day out = higher (whole family, estimated). */
  cost: number;
  /** Matches what the family asked for this week. */
  prefs: number;
}

export interface ScoredDay {
  spot: Spot;
  date: string;
  total: number;
  parts: ScoreParts;
  weather?: DayWeather;
  travel_min: number;
  cost: CostEstimate;
  season_note?: string;
  reasons: string[];
  warnings: string[];
  events: ResearchItem[];
}

export interface OutingProfile {
  /** Kids' ages; empty = no kid filter. */
  kids: number[];
  /** Adults + car, for the cost estimate (kids above are used too). */
  adults?: number;
  car?: boolean;
  /** Skip spots further than this (door-to-door minutes, one way). */
  maxMinutes: number;
}

export interface OutingPlan {
  home: Home;
  /** Days this plan covers (the weekend, or the day the family picked). */
  dates: string[];
  /** The whole weekend (shared city research is keyed on it). */
  weekend: string[];
  holidays: Record<string, string>;
  /** Best day per spot, best first. */
  ranked: ScoredDay[];
  /** Every spot × day (for charts). */
  all: ScoredDay[];
  extras: ExtraIdea[];
  research?: Pick<Research, 'model' | 'cost_usd' | 'searched_at' | 'web_searches'>;
  /** Research was wanted but failed (plan still made from weather/season/distance). */
  research_error?: string;
  prefs?: OutingPrefs;
  /** Wished places we could not locate (shown as a note). */
  unplaced?: string[];
  /** Who the cost estimate is for. */
  household: Household;
  generated_at: string;
}
