/** Puts the signals, the scoring and the (optional) web research together into one weekend plan. */
import { jstDate } from '../time.ts';
import { PrefsMatch, rankSpots } from './score.ts';
import { Fetch, fetchHolidays, fetchWeather, geocode, loadSpots, travelMinutes, weekendDates } from './signals.ts';
import { mergeResearch, NoResearcher, OutingResearcher, ResearchInput } from './research.ts';
import { adhocSpot } from './prefs.ts';
import { DEFAULT_HOUSEHOLD, Home, Household, OutingPlan, OutingPrefs, PREF_TAG_VI, Research, Spot } from './types.ts';

export interface PlanOptions {
  /** Place name ("東京都府中市") or "lat,lon". */
  home: string | Home;
  kids?: number[];
  /** For the cost estimate (default 2 adults, by train; kids default to one 5-year-old when none given). */
  adults?: number;
  car?: boolean;
  maxMinutes?: number;
  /** Force a Saturday (YYYY-MM-DD); default = the coming weekend. */
  start?: string;
  /**
   * Web research (costs money when it is Claude). true = run it (reusing the cache), 'cached' = only reuse a result
   * already paid for, false = none. With prefs, the shared city run is only ever reused; the personal run follows this flag.
   */
  research?: boolean | 'cached';
  /** How many top spots the researcher checks. */
  candidates?: number;
  /** This family's wishes for the weekend. */
  prefs?: OutingPrefs;
}

export interface PlannerDeps {
  spots?: Spot[];
  researcher?: OutingResearcher;
  fetchFn?: Fetch;
  now?: () => Date;
}

const hasWishes = (p?: OutingPrefs): p is OutingPrefs => !!p && (p.tags.length > 0 || p.places.length > 0);

export class OutingPlanner {
  readonly spots: Spot[];
  readonly researcher: OutingResearcher;
  private fetchFn: Fetch;
  private now: () => Date;
  private homes = new Map<string, Home>();
  private holidays: { day: string; data: Record<string, string> } | null = null;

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

  private async getHolidays(): Promise<Record<string, string>> {
    const day = jstDate(this.now());
    if (this.holidays?.day !== day) this.holidays = { day, data: await fetchHolidays(this.fetchFn) };
    return this.holidays.data;
  }

  /** The weekend a request made now is about (Sat+Sun, + adjacent holiday). */
  async upcomingWeekend(start?: string): Promise<string[]> {
    return weekendDates(jstDate(this.now()), await this.getHolidays(), start);
  }

  /** Research inputs for a plan: the shared city run, and the personal one when the family has wishes. */
  researchInputs(args: { home: Home; weekend: string[]; dates: string[]; kids: number[]; ranked: Spot[]; wishedSpots: Spot[]; prefs?: OutingPrefs; candidates?: number }) {
    const today = jstDate(this.now());
    // The shared city run always covers the whole weekend (one cache entry per city).
    const city: ResearchInput = { areaLabel: args.home.label, dates: args.weekend, kids: [], today, candidates: args.ranked.slice(0, args.candidates ?? 8) };
    if (!hasWishes(args.prefs)) return { city };
    const candidates = [...args.wishedSpots, ...args.ranked.filter(s => !args.wishedSpots.includes(s)).slice(0, 5)];
    const personal: ResearchInput = {
      ...city, dates: args.dates, kids: args.kids, candidates,
      wishes: { interests: args.prefs.tags.map(t => PREF_TAG_VI[t]), places: args.prefs.places.map(p => p.name_jp || p.name) },
    };
    return { city, personal };
  }

  async plan(opts: PlanOptions): Promise<OutingPlan & { researchFull?: Research }> {
    const profile = { kids: opts.kids || [], maxMinutes: opts.maxMinutes ?? 150 };
    const prefs = opts.prefs;
    const household: Household = { adults: opts.adults ?? DEFAULT_HOUSEHOLD.adults, kids: opts.kids?.length ? opts.kids : DEFAULT_HOUSEHOLD.kids, car: !!opts.car };
    const home = await this.resolveHome(opts.home);
    const holidays = await this.getHolidays();
    const weekend = weekendDates(jstDate(this.now()), holidays, opts.start);
    let dates = weekend;
    if (prefs?.days?.length) {
      const want = new Set<number>(prefs.days.map(d => (d === 'sat' ? 6 : 0)));
      const only = dates.filter(d => want.has(new Date(`${d}T00:00:00Z`).getUTCDay()));
      if (only.length) dates = only;
    }

    // Wished places: catalog spots (even if far) + places outside the catalog that have a location.
    const adhoc = (prefs?.places || []).map(adhocSpot).filter((s): s is Spot => !!s);
    const wishedIds = new Set([...(prefs?.places || []).map(p => p.spot_id).filter((x): x is string => !!x), ...adhoc.map(s => s.id)]);
    const unplaced = (prefs?.places || []).filter(p => !p.spot_id && p.lat === undefined).map(p => p.name);
    const spots = [...this.spots.filter(s => wishedIds.has(s.id) || travelMinutes(home, s) <= profile.maxMinutes), ...adhoc];
    const weather = await fetchWeather(spots, dates, this.fetchFn);
    const match: PrefsMatch | undefined = prefs ? { tags: prefs.tags, wished: wishedIds, budget_yen: prefs.budget_yen } : undefined;

    let { ranked, all } = rankSpots({ spots, dates, home, weather, profile, holidays, prefs: match, household });
    let research: Research | undefined;
    let research_error: string | undefined;
    if (opts.research !== false && this.researcher.enabled && ranked.length) {
      const inputs = this.researchInputs({
        home, weekend, dates, kids: profile.kids, prefs, candidates: opts.candidates,
        ranked: ranked.map(r => r.spot), wishedSpots: spots.filter(s => wishedIds.has(s.id)),
      });
      const run = (i: ResearchInput) => (opts.research === 'cached' ? this.researcher.cached?.(i).then(r => r ?? undefined) : this.researcher.research(i));
      try {
        if (inputs.personal) {
          const shared = await this.researcher.cached?.(inputs.city);
          research = mergeResearch(shared ?? undefined, await run(inputs.personal));
        } else {
          research = await run(inputs.city);
        }
      } catch (err) {
        research_error = String((err as Error)?.message || err).slice(0, 300);
      }
      if (research) ({ ranked, all } = rankSpots({ spots, dates, home, weather, profile, holidays, research, prefs: match, household }));
    }
    const dayHolidays = Object.fromEntries(dates.filter(d => holidays[d]).map(d => [d, holidays[d]]));
    return {
      home, dates, weekend, holidays: dayHolidays, ranked, all,
      extras: research?.extras || [],
      research: research && { model: research.model, cost_usd: research.cost_usd, searched_at: research.searched_at, web_searches: research.web_searches },
      research_error,
      prefs, unplaced: unplaced.length ? unplaced : undefined, household,
      researchFull: research,
      generated_at: this.now().toISOString(),
    };
  }

  /** Is a paid result for this plan's research already in the cache? (decides whether to research in the background) */
  async hasCachedResearch(plan: OutingPlan, kids: number[] = []): Promise<boolean> {
    if (!this.researcher.enabled || !this.researcher.cached) return false;
    const wishedIds = new Set(plan.ranked.filter(r => r.parts.prefs >= 0.3).map(r => r.spot.id));
    const inputs = this.researchInputs({
      home: plan.home, weekend: plan.weekend, dates: plan.dates, kids, prefs: plan.prefs,
      ranked: plan.ranked.map(r => r.spot), wishedSpots: plan.ranked.map(r => r.spot).filter(s => wishedIds.has(s.id)),
    });
    return !!(await this.researcher.cached(inputs.personal || inputs.city));
  }
}
