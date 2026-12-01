/** Puts the signals, the scoring and the (optional) web research together into one weekend plan. */
import { jstDate } from '../time.ts';
import { rankSpots } from './score.ts';
import { Fetch, fetchHolidays, fetchWeather, geocode, loadSpots, travelMinutes, weekendDates } from './signals.ts';
import { NoResearcher, OutingResearcher } from './research.ts';
import { Home, OutingPlan, Research, Spot } from './types.ts';

export interface PlanOptions {
  /** Place name ("東京都府中市") or "lat,lon". */
  home: string | Home;
  kids?: number[];
  maxMinutes?: number;
  /** Force a Saturday (YYYY-MM-DD); default = the coming weekend. */
  start?: string;
  /** Ask the researcher (costs money when it is Claude). 'cached' = only reuse a result already paid for. Default true. */
  research?: boolean | 'cached';
  /** How many top spots the researcher checks. */
  candidates?: number;
}

export interface PlannerDeps {
  spots?: Spot[];
  researcher?: OutingResearcher;
  fetchFn?: Fetch;
  now?: () => Date;
}

export class OutingPlanner {
  readonly spots: Spot[];
  readonly researcher: OutingResearcher;
  private fetchFn: Fetch;
  private now: () => Date;
  private homes = new Map<string, Home>();

  constructor(deps: PlannerDeps = {}) {
    this.spots = deps.spots || loadSpots();
    this.researcher = deps.researcher || new NoResearcher();
    this.fetchFn = deps.fetchFn || fetch;
    this.now = deps.now || (() => new Date());
  }

  async resolveHome(home: string | Home): Promise<Home> {
    if (typeof home !== 'string') return home;
    const hit = this.homes.get(home);
    if (hit) return hit;
    const h = await geocode(home, this.fetchFn);
    this.homes.set(home, h);
    return h;
  }

  async plan(opts: PlanOptions): Promise<OutingPlan & { researchFull?: Research }> {
    const profile = { kids: opts.kids || [], maxMinutes: opts.maxMinutes ?? 150 };
    const home = await this.resolveHome(opts.home);
    const today = jstDate(this.now());
    const holidays = await fetchHolidays(this.fetchFn);
    const dates = weekendDates(today, holidays, opts.start);
    const spots = this.spots.filter(s => travelMinutes(home, s) <= profile.maxMinutes);
    const weather = await fetchWeather(spots, dates, this.fetchFn);

    let { ranked, all } = rankSpots({ spots, dates, home, weather, profile, holidays });
    let research: Research | undefined;
    if (opts.research !== false && this.researcher.enabled && ranked.length) {
      const input = {
        areaLabel: home.label, dates, kids: profile.kids, today,
        candidates: ranked.slice(0, opts.candidates ?? 8).map(r => r.spot),
      };
      research = opts.research === 'cached'
        ? (await this.researcher.cached?.(input)) ?? undefined
        : await this.researcher.research(input);
      if (research) ({ ranked, all } = rankSpots({ spots, dates, home, weather, profile, holidays, research }));
    }
    const dayHolidays = Object.fromEntries(dates.filter(d => holidays[d]).map(d => [d, holidays[d]]));
    return {
      home, dates, holidays: dayHolidays, ranked, all,
      extras: research?.extras || [],
      research: research && { model: research.model, cost_usd: research.cost_usd, searched_at: research.searched_at, web_searches: research.web_searches },
      researchFull: research,
      generated_at: this.now().toISOString(),
    };
  }
}
