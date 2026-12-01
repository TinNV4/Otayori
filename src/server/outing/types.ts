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
  duration_h: number;
  seasons: SeasonWindow[];
  url: string;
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
}

export interface ScoredDay {
  spot: Spot;
  date: string;
  total: number;
  parts: ScoreParts;
  weather?: DayWeather;
  travel_min: number;
  season_note?: string;
  reasons: string[];
  warnings: string[];
  events: ResearchItem[];
}

export interface OutingProfile {
  /** Kids' ages; empty = no kid filter. */
  kids: number[];
  /** Skip spots further than this (door-to-door minutes, one way). */
  maxMinutes: number;
}

export interface OutingPlan {
  home: Home;
  dates: string[];
  holidays: Record<string, string>;
  /** Best day per spot, best first. */
  ranked: ScoredDay[];
  /** Every spot × day (for charts). */
  all: ScoredDay[];
  extras: ExtraIdea[];
  research?: Pick<Research, 'model' | 'cost_usd' | 'searched_at' | 'web_searches'>;
  generated_at: string;
}
