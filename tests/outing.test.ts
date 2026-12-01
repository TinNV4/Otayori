import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { activate, group, lastText, setup, textEv, testConfig } from './helpers.ts';
import { familyIdForChat, makeInvite } from '../src/server/service.ts';
import { City } from '../src/server/lens/regions.ts';
import { OutingPlanner } from '../src/server/outing/planner.ts';
import { inWindow, rankSpots } from '../src/server/outing/score.ts';
import { loadSpots, weekendDates } from '../src/server/outing/signals.ts';
import { extractJson, OutingResearcher, ResearchInput, sanitizeResearch } from '../src/server/outing/research.ts';
import { keywordBudget, keywordDays, keywordHousehold, keywordTags, KeywordPrefsParser, matchCatalog, sanitizeParsed } from '../src/server/outing/prefs.ts';
import { estimateCost, yen } from '../src/server/outing/cost.ts';
import { OutingPrefs } from '../src/server/outing/types.ts';
import { lineText } from '../src/server/outing/report.ts';
import { DayWeather, Research } from '../src/server/outing/types.ts';
import { createApp } from '../src/server/app.ts';
import { MemoryRepo } from '../src/server/db/memory.ts';
import { RecordingLineApi } from '../src/server/line.ts';
import { MockExtractor } from '../src/server/extract.ts';
import { TemplateComposer } from '../src/server/renraku.ts';

const SPOTS = loadSpots();
const THURSDAY = new Date('2026-12-03T03:00:00Z'); // 12:00 JST
const FUCHU = { label: '東京都府中市', lat: 35.6694, lon: 139.4776 };
const day = (date: string, over: Partial<DayWeather> = {}): DayWeather => ({ date, code: 1, tmax: 16, tmin: 6, pop: 0, cloud: 20, wind: 10, ...over });

/** Offline stand-in for GSI / Open-Meteo / holidays-jp. */
function fakeFetch(weather: (date: string) => Partial<DayWeather> = () => ({})) {
  const calls: string[] = [];
  const f = (async (input: string | URL) => {
    const url = String(input);
    calls.push(url);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('gsi.go.jp')) return json([{ geometry: { coordinates: [139.4776, 35.6694] }, properties: { title: '東京都府中市' } }]);
    if (url.includes('holidays-jp')) return json({ '2027-01-11': '成人の日' });
    const u = new URL(url);
    const n = u.searchParams.get('latitude')!.split(',').length;
    const start = u.searchParams.get('start_date')!;
    const end = u.searchParams.get('end_date')!;
    const dates: string[] = [];
    for (let d = start; d <= end; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10)) dates.push(d);
    const loc = () => {
      const w = dates.map(d => day(d, weather(d)));
      return { daily: {
        time: dates, weather_code: w.map(x => x.code), temperature_2m_max: w.map(x => x.tmax), temperature_2m_min: w.map(x => x.tmin),
        precipitation_probability_max: w.map(x => x.pop), cloud_cover_mean: w.map(x => x.cloud), wind_speed_10m_max: w.map(x => x.wind),
      } };
    };
    return json(n === 1 ? loc() : Array.from({ length: n }, loc));
  }) as typeof fetch;
  return { f, calls };
}

class SpyResearcher implements OutingResearcher {
  readonly enabled = true;
  calls = 0;
  inputs: ResearchInput[] = [];
  constructor(private readonly result: Partial<Research>) {}
  async research(input: ResearchInput): Promise<Research> {
    this.calls++;
    this.inputs.push(input);
    return { spots: {}, extras: [], model: 'spy', cost_usd: 0.05, searched_at: '', web_searches: 2, ...this.result };
  }
  async cached() { return null; }
}

describe('dates and seasons', () => {
  it('picks the coming weekend and stretches it over a holiday Monday', () => {
    expect(weekendDates('2026-12-03')).toEqual(['2026-12-05', '2026-12-06']);
    expect(weekendDates('2026-12-06')).toEqual(['2026-12-06']); // Sunday: only today is left
    expect(weekendDates('2027-01-07', { '2027-01-11': '成人の日' })).toEqual(['2027-01-09', '2027-01-10', '2027-01-11']);
  });

  it('handles season windows across New Year', () => {
    const w = { from: '11-20', to: '02-28', note_vi: 'x' };
    expect(inWindow('2027-01-15', w)).toBe(true);
    expect(inWindow('2026-12-01', w)).toBe(true);
    expect(inWindow('2026-06-01', w)).toBe(false);
  });
});

describe('ranking', () => {
  const rank = (w: Partial<DayWeather>, research?: Research) => rankSpots({
    spots: SPOTS, dates: ['2026-12-05'], home: FUCHU, profile: { kids: [], maxMinutes: 150 }, holidays: {}, research,
    weather: new Map(SPOTS.map(s => [s.id, [day('2026-12-05', w)]])),
  }).ranked;

  it('prefers indoor places when it pours and outdoor ones when it is sunny', () => {
    expect(rank({ pop: 95, code: 63, cloud: 100 })[0].spot.type).toBe('indoor');
    expect(rank({ pop: 0 })[0].spot.type).not.toBe('indoor');
  });

  it('drops spots beyond the travel limit', () => {
    const near = rankSpots({ spots: SPOTS, dates: ['2026-12-05'], home: FUCHU, profile: { kids: [], maxMinutes: 45 }, holidays: {}, weather: new Map() }).ranked;
    expect(near.length).toBeGreaterThan(0);
    expect(near.every(s => s.travel_min <= 45)).toBe(true);
    expect(near.some(s => s.spot.id === 'kawaguchiko')).toBe(false);
  });

  it('a closure found by research sinks the spot; an event lifts it', () => {
    const base = rank({});
    const top = base[0].spot.id;
    const second = base[1].spot.id;
    const research: Research = {
      spots: {
        [top]: { events: [], closures: [{ title_vi: 'Tạm đóng cửa bảo trì', kind: 'closure' }] },
        [second]: { events: [{ title_vi: 'Lễ hội đèn', kind: 'festival' }], closures: [] },
      },
      extras: [], model: 't', cost_usd: 0, searched_at: '', web_searches: 0,
    };
    const after = rank({}, research);
    expect(after[0].spot.id).toBe(second);
    expect(after.find(s => s.spot.id === top)!.warnings[0]).toContain('Tạm đóng cửa');
  });
});

describe('research output is validated', () => {
  it('keeps only known spots, http links and weekend dates', () => {
    const raw = extractJson('blah\n```json\n{"spots":[{"id":"takao","events":[{"title_vi":"Lễ hội","date":"2026-12-05","url":"https://x.jp"},{"title_vi":"Sai ngày","date":"2027-03-01"}],"closures":[],"trending_vi":""},{"id":"made-up","events":[{"title_vi":"x"}]}],"extras":[{"name_vi":"Chợ đêm","why_vi":"vui","url":"javascript:alert(1)"}]}\n```');
    const r = sanitizeResearch(raw, { dates: ['2026-12-05', '2026-12-06'], candidates: SPOTS.filter(s => s.id === 'takao') });
    expect(Object.keys(r.spots)).toEqual(['takao']);
    expect(r.spots.takao.events).toEqual([{ title_vi: 'Lễ hội', date: '2026-12-05', url: 'https://x.jp', kind: 'event' }]);
    expect(r.extras).toEqual([{ name_vi: 'Chợ đêm', name_jp: undefined, area: undefined, date: undefined, why_vi: 'vui', url: undefined }]);
    expect(sanitizeResearch(extractJson('no json here'), { dates: [], candidates: [] })).toEqual({ spots: {}, extras: [] });
  });
});

describe('planner', () => {
  it('builds a LINE message from real-shaped API answers', async () => {
    const { f } = fakeFetch();
    const plan = await new OutingPlanner({ fetchFn: f, now: () => THURSDAY }).plan({ home: '府中市' });
    expect(plan.dates).toEqual(['2026-12-05', '2026-12-06']);
    expect(plan.home.label).toBe('東京都府中市');
    const msg = lineText(plan);
    expect(msg).toMatch(/^🗺️ Gợi ý đi chơi cuối tuần \(T7 05\/12 – CN 06\/12\)/);
    expect(msg).toContain('1️⃣');
    expect(msg.length).toBeLessThan(5000);
  });
});

// ---------- bot: weekly push + chat commands ----------
const CITIES: City[] = [{ code: '13206', prefecture_jp: '東京都', name_jp: '府中市', name_vi: 'thành phố Fuchu (Tokyo)', aliases: ['fuchu'] }];

async function boot(researcher?: OutingResearcher) {
  const { f, calls } = fakeFetch();
  const outing = new OutingPlanner({ fetchFn: f, now: () => THURSDAY, researcher });
  const t = await setup({}, { cities: CITIES, outing, now: () => THURSDAY });
  await activate(t.bot);
  const say = async (msg: string) => { await t.bot.handleWebhook({ events: [textEv(group(), msg)] }); return lastText(t.line); };
  const fam = () => t.repo.getFamily(familyIdForChat('Cgroup1'));
  return { ...t, say, fam, calls };
}

describe('bot', () => {
  it('asks for the area first, then answers "đi chơi" with ideas', async () => {
    const b = await boot();
    expect(await b.say('đi chơi')).toMatch(/khu vực/);
    await b.say('khu vực fuchu');
    const t = await b.say('Đi chơi');
    expect(t).toContain('Gợi ý đi chơi cuối tuần');
    expect(t).toContain('東京都府中市');
    expect(b.calls.some(u => u.includes('gsi.go.jp') && u.includes(encodeURIComponent('東京都府中市')))).toBe(true);
    // Only the city goes to the geocoder, never the town/chome.
    expect(b.calls.every(u => !u.includes('%E4%B8%81%E7%9B%AE'))).toBe(true);
  });

  it('weekly push: off by default, on via settings, respects a family opt-out', async () => {
    const spy = new SpyResearcher({ extras: [{ name_vi: 'Chợ Giáng sinh', why_vi: 'vui cho bé' }] });
    const b = await boot(spy);
    await b.say('khu vực fuchu');
    const before = b.line.sent.length;

    expect((await b.bot.sendWeeklyOutings()).note).toMatch(/tắt/);
    expect(b.line.sent.length).toBe(before);

    await b.repo.saveSettings({ ...(await b.repo.getSettings()), outing_weekly_enabled: true });
    const r1 = await b.bot.sendWeeklyOutings();
    expect(r1).toMatchObject({ sent: 1, cities: 1, opted_out: 0, weekend: ['2026-12-05', '2026-12-06'] });
    expect(spy.calls).toBe(1);
    const pushed = b.line.sent.at(-1)!;
    expect(pushed).toMatchObject({ kind: 'push', target: 'Cgroup1' });
    expect(lastText(b.line)).toContain('Chợ Giáng sinh');
    expect(lastText(b.line)).toContain('đi chơi tắt');
    expect((await b.repo.getUsage('2026-12')).cost_usd).toBeCloseTo(0.05);
    expect((await b.repo.getSettings()).outing_last_run?.sent).toBe(1);

    expect(await b.say('đi chơi tắt')).toContain('ĐÃ TẮT');
    expect((await b.fam())!.outing_weekly).toBe(false);
    const r2 = await b.bot.sendWeeklyOutings();
    expect(r2).toMatchObject({ sent: 0, opted_out: 1 });
  });

  it('skips the AI research when the admin turns it off', async () => {
    const spy = new SpyResearcher({});
    const b = await boot(spy);
    await b.say('khu vực fuchu');
    await b.repo.saveSettings({ ...(await b.repo.getSettings()), outing_weekly_enabled: true, outing_research_enabled: false });
    await b.bot.sendWeeklyOutings();
    expect(spy.calls).toBe(0);
  });
});

// ---------- admin HTTP ----------
describe('admin API', () => {
  let server: Server;
  let base: string;
  const repo = new MemoryRepo();
  const line = new RecordingLineApi();
  const { f } = fakeFetch();
  const tokens: Record<string, string> = { tokA: 'Ua', tokAdmin: 'U_admin' };
  const { app } = createApp({
    cfg: testConfig({ cronSecret: 'cron' }), repo, line, extractor: new MockExtractor(), composer: new TemplateComposer(),
    outing: new OutingPlanner({ fetchFn: f, now: () => THURSDAY }),
    verifyIdToken: async t => (tokens[t] ? { sub: tokens[t], exp: Date.now() / 1000 + 600 } : null),
  });
  const auth = (t: string) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });

  beforeAll(async () => {
    await repo.saveInviteCode(makeInvite('BETA2026', { quota: 50, maxUses: 20 }, new Date()));
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  it('only admins see or change the switch; changes are audited', async () => {
    expect((await fetch(`${base}/api/admin/outing`, { headers: auth('tokA') })).status).toBe(403);
    const get = await (await fetch(`${base}/api/admin/outing`, { headers: auth('tokAdmin') })).json();
    expect(get.settings.outing_weekly_enabled).toBe(false);

    const put = await fetch(`${base}/api/admin/outing`, { method: 'PUT', headers: auth('tokAdmin'), body: JSON.stringify({ weekly_enabled: true }) });
    expect((await put.json()).settings.outing_weekly_enabled).toBe(true);
    expect((await repo.getSettings()).outing_weekly_enabled).toBe(true);
    expect((await repo.listAudit(5))[0]).toMatchObject({ action: 'OUTING_SETTINGS', admin_id: 'U_admin' });
  });

  it('preview returns the message without sending anything', async () => {
    const before = line.sent.length;
    const res = await fetch(`${base}/api/admin/outing/preview`, { method: 'POST', headers: auth('tokAdmin'), body: '{}' });
    const j = await res.json();
    expect(res.status).toBe(200);
    expect(j.text).toContain('Gợi ý đi chơi cuối tuần');
    expect(j.top.length).toBeGreaterThan(0);
    expect(line.sent.length).toBe(before);
  });

  it('the scheduler endpoint needs the cron secret', async () => {
    expect((await fetch(`${base}/tasks/outing`, { method: 'POST' })).status).toBe(403);
    const ok = await fetch(`${base}/tasks/outing`, { method: 'POST', headers: { 'x-cron-secret': 'cron' } });
    expect(ok.status).toBe(200);
    expect((await ok.json()).skipped_no_region).toBe(0);
  });
});

// ---------- "đi chơi <sở thích>" ----------
describe('reading wishes', () => {
  it('maps Vietnamese (with or without accents) to interests without false hits', () => {
    expect(keywordTags('cuối tuần muốn đi công viên, bé thích động vật')).toEqual(['park', 'animals']);
    expect(keywordTags('cong vien hoac cho ngam canh')).toEqual(['park', 'scenery']);
    expect(keywordTags('đi công viên giải trí')).toEqual(['rides']);
    expect(keywordTags('nếu mưa thì trong nhà')).toEqual(['indoor']);
    // "mua" alone is mưa/mùa/mua and "den" is đèn/đến/đền: never guessed.
    expect(keywordTags('mua sắm rồi đến nhà bạn')).toEqual(['culture']);
    expect(keywordTags('mua do')).toEqual([]);
  });

  it('reads the day and catalog places', () => {
    expect(keywordDays('chủ nhật thôi')).toEqual(['sun']);
    expect(keywordDays('thu 7 hoac chu nhat')).toBeUndefined();
    expect(matchCatalog('muon di takao, hoặc 河口湖', SPOTS).map(p => p.spot_id)).toEqual(['takao', 'kawaguchiko']);
  });

  it('keeps model places only inside Japan and within a day trip', () => {
    const r = sanitizeParsed({
      tags: ['rides', 'bogus'], catalog_ids: ['hakone', 'nope'], days: ['sun'],
      other_places: [
        { name_vi: 'Disneyland', name_jp: '東京ディズニーランド', lat: 35.6329, lon: 139.8804, type: 'outdoor', tags: ['rides'] },
        { name_vi: 'Paris', name_jp: 'パリ', lat: 48.85, lon: 2.35, type: 'outdoor', tags: [] },
      ],
    }, { spots: SPOTS, home: FUCHU }, { tags: ['park'], places: [] });
    expect(r.tags).toEqual(['park', 'rides']);
    expect(r.days).toEqual(['sun']);
    expect(r.places.map(p => p.spot_id || p.name)).toEqual(['hakone', 'Disneyland', 'Paris']);
    expect(r.places[1]).toMatchObject({ lat: 35.6329, lon: 139.8804 });
    expect(r.places[2].lat).toBeUndefined(); // kept as a wish, but no location
  });
});

describe('planning with wishes', () => {
  const prefs = (over: Partial<OutingPrefs>): OutingPrefs => ({ tags: [], places: [], text: 't', until: '2026-12-06', set_at: '', ...over });

  it('puts a wished place on top even beyond the travel limit, and keeps to the chosen day', async () => {
    const { f } = fakeFetch();
    const planner = new OutingPlanner({ fetchFn: f, now: () => THURSDAY });
    const plan = await planner.plan({ home: FUCHU, maxMinutes: 60, prefs: prefs({ places: [{ name: 'Hồ Kawaguchi', spot_id: 'kawaguchiko' }], days: ['sun'] }) });
    expect(plan.dates).toEqual(['2026-12-06']);
    expect(plan.weekend).toEqual(['2026-12-05', '2026-12-06']);
    expect(plan.ranked[0].spot.id).toBe('kawaguchiko');
    expect(plan.ranked[0].reasons[0]).toBe('🎯 Nơi bạn muốn đi');
    expect(lineText(plan)).toContain('🎯 Theo ý bạn: muốn đi: Hồ Kawaguchi · chỉ chủ nhật');
  });

  it('scores a place outside the catalog and lists the ones it cannot locate', async () => {
    const { f } = fakeFetch();
    const plan = await new OutingPlanner({ fetchFn: f, now: () => THURSDAY }).plan({
      home: FUCHU,
      prefs: prefs({ places: [
        { name: 'Disneyland', name_jp: '東京ディズニーランド', lat: 35.6329, lon: 139.8804, type: 'outdoor', tags: ['rides'] },
        { name: 'Chỗ bí mật' },
      ] }),
    });
    expect(plan.ranked[0].spot).toMatchObject({ name_vi: 'Disneyland', adhoc: true });
    expect(plan.unplaced).toEqual(['Chỗ bí mật']);
  });

  it('sends the wishes to the researcher; interests re-rank the list', async () => {
    const spy = new SpyResearcher({});
    const { f } = fakeFetch(d => (d === '2026-12-05' ? { pop: 90, code: 63 } : {}));
    const planner = new OutingPlanner({ fetchFn: f, now: () => THURSDAY, researcher: spy });
    const plain = await planner.plan({ home: FUCHU, research: false });
    const animals = await planner.plan({ home: FUCHU, research: true, prefs: prefs({ tags: ['animals'] }) });
    expect(animals.ranked[0].spot.tags).toContain('animals');
    expect(plain.ranked[0].spot.id).not.toBe(animals.ranked[0].spot.id);
    expect(spy.inputs[0].wishes).toEqual({ interests: ['động vật'], places: [] });
  });
});

describe('bot: "đi chơi <sở thích>"', () => {
  it('saves this weekend\'s wishes, answers with them, and clears them', async () => {
    const b = await boot();
    await b.say('khu vực fuchu');
    const t = await b.say('đi chơi công viên, Takao');
    expect(t).toContain('✅ Đã ghi cho cuối tuần này: công viên · muốn đi: Núi Takao');
    expect(t).toMatch(/1️⃣ Núi Takao/);
    expect((await b.fam())!.outing_prefs).toMatchObject({ tags: ['park'], until: '2026-12-06', places: [{ spot_id: 'takao' }] });
    // Plain "đi chơi" keeps using them this weekend.
    expect(await b.say('đi chơi')).toContain('🎯 Theo ý bạn');
    expect(await b.say('đi chơi xóa')).toContain('Đã xóa sở thích');
    expect((await b.fam())!.outing_prefs).toBeUndefined();
    expect(await b.say('đi chơi abc xyz')).toContain('chưa hiểu');
  });

  it('researches the wishes in the background and pushes the result when Friday\'s run will not', async () => {
    const spy = new SpyResearcher({ extras: [{ name_vi: 'Lễ hội thú cưng', why_vi: 'hợp sở thích' }] });
    const b = await boot(spy);
    await b.say('khu vực fuchu');
    const reply = await b.say('đi chơi sở thú');
    expect(reply).toContain('vài phút nữa nhắn lại');
    await b.bot.flushOutingJobs();
    expect(spy.inputs.at(-1)!.wishes!.interests).toEqual(['động vật']);
    const pushed = b.line.sent.at(-1)!;
    expect(pushed.kind).toBe('push');
    expect(lastText(b.line)).toContain('🔎 Đã tìm thêm theo ý bạn');
    expect(lastText(b.line)).toContain('Lễ hội thú cưng');
  });

  it('leaves the research to Friday\'s run when that is still ahead, and Friday uses the wishes', async () => {
    const spy = new SpyResearcher({});
    const b = await boot(spy);
    await b.say('khu vực fuchu');
    await b.repo.saveSettings({ ...(await b.repo.getSettings()), outing_weekly_enabled: true });
    expect(await b.say('đi chơi trong nhà')).toContain('Chiều thứ Sáu mình sẽ tìm');
    await b.bot.flushOutingJobs();
    expect(spy.calls).toBe(0);
    const r = await b.bot.sendWeeklyOutings();
    expect(r).toMatchObject({ sent: 1, personal: 1 });
    expect(spy.inputs.some(i => i.wishes?.interests.includes('trong nhà'))).toBe(true);
    expect(lastText(b.line)).toContain('🎯 Theo ý bạn: trong nhà');
  });
});

// ---------- trip cost ----------
describe('trip cost estimate', () => {
  const takao = SPOTS.find(s => s.id === 'takao')!;
  const showa = SPOTS.find(s => s.id === 'showa-kinen')!;

  it('prices kids by age: train under 6 free / 6–11 half; tickets by the spot rules', () => {
    const two = estimateCost(takao, FUCHU, { adults: 2, kids: [], car: false });
    const withKids = estimateCost(takao, FUCHU, { adults: 2, kids: [3, 8], car: false });
    // Ropeway 950 adult / 470 child, free under 6 → 2×950 + 470.
    expect(withKids.tickets).toBe(2400);
    expect(withKids.transport).toBeGreaterThan(two.transport); // the 8-year-old pays half fare
    expect(withKids.total).toBe(withKids.transport + withKids.tickets! + withKids.food);
    // Showa Kinen: kids under 15 free.
    expect(estimateCost(showa, FUCHU, { adults: 2, kids: [3, 8], car: false }).tickets).toBe(900);
  });

  it('by car: fuel + tolls + parking for the whole car, not per person', () => {
    const one = estimateCost(takao, FUCHU, { adults: 1, kids: [], car: true });
    const four = estimateCost(takao, FUCHU, { adults: 2, kids: [12, 14], car: true });
    expect(one.mode).toBe('car');
    expect(four.transport).toBe(one.transport);
  });

  it('a place outside the catalog has an unknown ticket price (not "free")', () => {
    const c = estimateCost({ ...takao, fees: undefined }, FUCHU, { adults: 2, kids: [], car: false });
    expect(c.tickets).toBeNull();
    expect(yen(12345)).toBe('12.345¥');
  });

  it('reads budget and household from Vietnamese', () => {
    expect(keywordBudget('dưới 1 man')).toBe(10000);
    expect(keywordBudget('tối đa 10.000 yên')).toBe(10000);
    expect(keywordBudget('khoảng 8k thôi')).toBe(8000);
    expect(keywordBudget('duoi 7000')).toBe(7000);
    expect(keywordBudget('2 bé 3 tuổi')).toBeUndefined();
    expect(keywordHousehold('2 lớn 2 bé 3 và 6 tuổi, đi ô tô')).toEqual({ adults: 2, kids: [3, 6], car: true });
    expect(keywordHousehold('vợ chồng với 2 con')).toEqual({ adults: 2, kids: [5, 5] });
    expect(keywordHousehold('công viên')).toBeUndefined();
  });

  it('a budget sinks places that go over it (but keeps a place asked for by name)', async () => {
    const { f } = fakeFetch();
    const planner = new OutingPlanner({ fetchFn: f, now: () => THURSDAY });
    const prefs: OutingPrefs = { tags: ['cheap'], places: [{ name: 'Yomiuriland', spot_id: 'yomiuriland' }], budget_yen: 8000, text: 't', until: '2026-12-06', set_at: '' };
    const plan = await planner.plan({ home: FUCHU, adults: 2, kids: [3, 6], prefs });
    const top3 = plan.ranked.slice(0, 3);
    expect(top3.filter(s => s.spot.id !== 'yomiuriland').every(s => s.cost.total <= 8000)).toBe(true);
    const yomi = plan.ranked.find(s => s.spot.id === 'yomiuriland')!;
    expect(yomi.warnings.some(w => w.startsWith('Vượt ngân sách'))).toBe(true);
    expect(lineText(plan)).toContain('💴 tính cho 2 người lớn + 2 bé (3, 6 tuổi), đi tàu');
    expect(lineText(plan)).toMatch(/💴 ~[\d.]+¥ cả nhà: tàu/);
  });
});

describe('bot: household, budget and quick replies', () => {
  it('keeps the household on the family and shows tap-to-ask buttons', async () => {
    const b = await boot();
    await b.say('khu vực fuchu');
    const first = await b.say('đi chơi');
    expect(first).toContain('Chi phí đang tính cho 2 người lớn + 1 bé');
    const t = await b.say('đi chơi 2 lớn, bé 3 và 6 tuổi, ô tô');
    expect(t).toContain('👨‍👩‍👧 Đã lưu: 2 người lớn + 2 bé (3, 6 tuổi), đi ô tô');
    expect(t).not.toContain('Đã ghi cho cuối tuần này'); // household only: no weekly wish
    expect((await b.fam())!.outing_household).toEqual({ adults: 2, kids: [3, 6], car: true });
    expect(await b.say('đi chơi')).toContain('xăng+cầu đường+đỗ xe');
    const quick = (b.line.sent.at(-1)!.messages.at(-1) as { quickReply?: { items: Array<{ action: { label: string; text: string } }> } }).quickReply!.items.map(i => i.action);
    expect(quick.map(q => q.text)).toContain('đi chơi tiết kiệm');
    expect(await b.say('đi chơi dưới 1 man')).toContain('ngân sách 10.000¥');
  });
});
