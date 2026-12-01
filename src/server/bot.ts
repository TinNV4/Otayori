import { AppConfig } from './config.ts';
import { Repo, UsageDelta } from './db/repo.ts';
import {
  ExtractionError, Extractor, MAX_IMAGE_BYTES, MAX_PDF_BYTES, MAX_PDF_PAGES, Page, pdfPageCount, SONNET_MODEL, SUPPORTED_IMAGE_TYPES, toDocument,
} from './extract.ts';
import { Composer } from './renraku.ts';
import { MockTranslator, Translator } from './translate.ts';
import { ChatAnalyzer, ChatHistory, ChatLine, ChatSuggestion, MockChatAnalyzer } from './chat.ts';
import { eventKey, normText } from './dedupe.ts';
import { LineApi, LineMessage, QuickItem, text } from './line.ts';
import { PageAggregator, PageBatch } from './aggregator.ts';
import { findExactDuplicate, findSameDocument, mergeInto, pageHash } from './dedupe.ts';
import { calendarPageUrl, familyIdForChat, liffUrl, newFamily, normalizeCode, rollQuotaMonth, Services } from './service.ts';
import { jstDate, jstMonth } from './time.ts';
import { MockPolicyAnalyzer, PolicyAnalyzer } from './policy/analyzer.ts';
import { PolicyService } from './policy/service.ts';
import { PageFetcher } from './policy/fetch.ts';
import { ExtractedDocument, Family, FamilyRegion, OutingRunResult, Translation } from '../types/index.ts';
import { OutingPlanner } from './outing/planner.ts';
import { lineText } from './outing/report.ts';
import { describePrefs, KeywordPrefsParser, prefsActive, PrefsParser } from './outing/prefs.ts';
import { Household, OutingPlan, OutingPrefs, PREF_TAG_VI } from './outing/types.ts';
import { householdLabel } from './outing/cost.ts';
import { answerGomi, GomiDeps } from './lens/gomi/core.ts';
import { GomiInput, MockRecognizer } from './lens/gomi/recognize.ts';
import { areaRows } from './lens/gomi/schedule.ts';
import { answerGrocery } from './lens/grocery/core.ts';
import { EMPTY_GROCERY } from './lens/grocery/data.ts';
import { LabelRecognizer, MockLabelRecognizer } from './lens/grocery/recognize.ts';
import { GroceryData } from './lens/grocery/types.ts';
import { chomeAfterCity, cityByMuniCd, cityFromAddress, cityNameFromAddress, City, describeRegion, findCities, Geocoder, regionFor } from './lens/regions.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
type LineEvent = any;

const MODEL_LABEL: Record<string, string> = {
  'claude-haiku-5-5': 'Haiku',
  'claude-sonnet-5-5': 'Sonnet (giấy quan trọng)',
  mock: 'Mock',
};

const DELETE_CONFIRM_MINUTES = 5;
const TRANSLATE_MODE_MS = 5 * 60_000;
const SUGGESTION_TTL_MS = 30 * 60_000;
/** Push messages kept back from digests for reply-token fallbacks and admin alerts. */
const PUSH_RESERVE = 20;
const LAST_PAGES_TTL_MS = 10 * 60_000;
const GOMI_MODE_MS = 5 * 60_000;

/** Bilingual line list split across LINE messages (≤5 per reply, 5000 chars each). Quick replies go on the last one. */
export function formatTranslation(t: Translation, quick: QuickItem[]): LineMessage[] {
  const blocks = t.lines.map(l => (l.jp && l.jp !== l.vi ? `${l.vi}\n（${l.jp}）` : l.vi));
  const header = `🌐 Bản dịch (không lưu)${t.title_jp ? `\n📄 ${t.title_jp}` : ''}`;
  const chunks: string[] = [header];
  for (const b of blocks) {
    const cur = chunks[chunks.length - 1];
    if (cur.length + b.length + 2 > 4500) chunks.push(b);
    else chunks[chunks.length - 1] = `${cur}\n\n${b}`;
  }
  if (t.notes_vi) chunks[chunks.length - 1] += `\n\n⚠️ ${t.notes_vi}`;
  if (chunks.length > 5) {
    chunks.length = 5;
    chunks[4] += '\n\n… (còn tiếp — mở app "Chụp giấy → Chỉ dịch" để xem đầy đủ)';
  }
  return chunks.map((c, i) => text(c, i === chunks.length - 1 ? quick : undefined));
}

/** Tap-to-ask buttons under every outing message (sent as the family's own text → same parser). */
export function outingQuick(hasPrefs: boolean): QuickItem[] {
  const q: QuickItem[] = [
    { label: '🌳 Công viên', text: 'đi chơi công viên' },
    { label: '🏠 Trong nhà', text: 'đi chơi trong nhà' },
    { label: '🗻 Ngắm cảnh', text: 'đi chơi ngắm cảnh' },
    { label: '🐼 Động vật', text: 'đi chơi động vật' },
    { label: '🎢 Khu vui chơi', text: 'đi chơi khu vui chơi' },
    { label: '🪙 Tiết kiệm', text: 'đi chơi tiết kiệm' },
    { label: '📍 Gần nhà', text: 'đi chơi gần nhà' },
    { label: '🚗 Đi ô tô', text: 'đi chơi ô tô' },
    { label: '🚃 Đi tàu', text: 'đi chơi đi tàu' },
  ];
  if (hasPrefs) q.push({ label: '🧹 Bỏ sở thích', text: 'đi chơi xóa' });
  return q;
}

const fullHousehold = (h?: Partial<Household>): Household => ({ adults: h?.adults ?? 2, kids: h?.kids ?? [5], car: h?.car ?? false });

export type IngestResult =
  | { kind: 'blocked'; message: string }
  | { kind: 'error'; message: string }
  | { kind: 'duplicate'; family: Family; doc: ExtractedDocument; added: number }
  | { kind: 'new'; family: Family; doc: ExtractedDocument; isFirstDoc: boolean };

/** Strip Vietnamese diacritics + lowercase, for forgiving command matching. */
export function fold(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase().trim();
}

/** "rác pin sạc" → { arg: "pin sạc" }; matches command words ignoring diacritics, longest command first. */
function commandArg(raw: string, commands: string[]): { cmd: string; arg: string } | null {
  const words = raw.trim().replace(/^\//, '').split(/\s+/);
  for (const cmd of [...commands].sort((a, b) => b.split(' ').length - a.split(' ').length)) {
    const n = cmd.split(' ').length;
    if (words.length >= n && fold(words.slice(0, n).join(' ')) === cmd) return { cmd, arg: words.slice(n).join(' ').trim() };
  }
  return null;
}

/** GSI town name ("西日暮里二丁目") is already town + chome. */
function chomeFromTown(town: string): string | undefined {
  const t = town.normalize('NFKC').trim().slice(0, 30);
  return t || undefined;
}

function chatOf(source: any): { chatId: string; chatType: Family['chat_type'] } | null {
  if (source?.groupId) return { chatId: source.groupId, chatType: 'group' };
  if (source?.roomId) return { chatId: source.roomId, chatType: 'room' };
  if (source?.userId) return { chatId: source.userId, chatType: 'user' };
  return null;
}

export function formatDocumentReply(doc: ExtractedDocument): string {
  const p: string[] = [];
  p.push(`📄 ${doc.title_vi}`);
  if (doc.title_jp) p.push(`🇯🇵 ${doc.title_jp}`);
  if (doc.issuer) p.push(`🏢 ${doc.issuer}`);
  p.push('', doc.summary_vi);

  if (doc.actions.length) {
    p.push('', '✅ Cần làm:');
    for (const a of doc.actions) {
      const dl = a.deadline ? ` — hạn ${a.deadline}${a.deadline_uncertain ? ' (?)' : ''}` : '';
      p.push(`• ${a.todo_vi}${dl}`);
    }
  }
  if (doc.items_to_bring.length) {
    p.push('', '🎒 Cần chuẩn bị:');
    doc.items_to_bring.forEach(i => p.push(`• ${i}`));
  }
  if (doc.events.length) {
    p.push('', '📅 Đã thêm vào lịch gia đình:');
    for (const e of doc.events) {
      p.push(`• ${e.date}${e.date_uncertain ? ' (?)' : ''}${e.time ? ` ${e.time}` : ''}: ${e.title_vi}${e.location ? ` @ ${e.location}` : ''}`);
    }
  }
  const warnings = [...(doc.warnings_vi || [])];
  if (doc.confidence < 0.7) warnings.unshift('Độ tin cậy thấp — hãy đối chiếu với giấy gốc.');
  if ([...doc.actions.map(a => a.deadline_uncertain), ...doc.events.map(e => e.date_uncertain)].some(Boolean)) {
    warnings.push('Ngày có dấu (?) là suy đoán — vui lòng kiểm tra lại.');
  }
  if (warnings.length) p.push('', ...warnings.map(w => `⚠️ ${w}`));
  if (doc.disclaimer) p.push('', `ℹ️ ${doc.disclaimer}`);
  p.push('', `🤖 ${MODEL_LABEL[doc.model_used] || doc.model_used} · tin cậy ${Math.round(doc.confidence * 100)}% · ${doc.pages_count} trang`);
  return p.join('\n');
}

export interface BotDeps {
  repo: Repo;
  line: LineApi;
  extractor: Extractor;
  composer: Composer;
  translator?: Translator;
  chatAnalyzer?: ChatAnalyzer;
  policyAnalyzer?: PolicyAnalyzer;
  /** Tests only: replaces the real HTTP fetch of official pages. */
  policyFetchPage?: PageFetcher;
  cfg: AppConfig;
  now?: () => Date;
  /** Waste-sorting module (recognizer + city dictionary). Offline mock with an empty dictionary when omitted. */
  gomi?: Omit<GomiDeps, 'repo' | 'now'>;
  /** "Đi chợ" tables + label reader. Empty tables and an offline mock when omitted. */
  grocery?: { data: GroceryData; recognizer?: LabelRecognizer };
  /** Cities a family can pick (data/cities.json). */
  cities?: City[];
  /** Fallback for a location pin without a usable address (see REGION_GEOCODER). */
  geocoder?: Geocoder;
  /** Weekend outing planner ("đi chơi"); weather/season/distance only when omitted. */
  outing?: OutingPlanner;
  /** Reads "đi chơi <sở thích>" (Claude when a key is set; keywords otherwise). */
  prefsParser?: PrefsParser;
}

export class Bot {
  readonly services: Services;
  readonly aggregator: PageAggregator;
  readonly policy: PolicyService;
  readonly outing: OutingPlanner;
  private prefsParser: PrefsParser;
  /** Background "đi chơi" research runs (tests await them with flushOutingJobs). */
  private outingJobs = new Set<Promise<void>>();
  private seenEvents: string[] = [];
  /** Chats that typed "dịch": the next photos are translated only (one-shot, expires). */
  private translateUntil = new Map<string, number>();
  /** Chats in "rác" mode: photos and plain text are waste-sorting questions until it expires or "hủy". */
  private gomiUntil = new Map<string, number>();
  /** Same for "đi chợ": typed questions are answered from the tables, photos are product labels. */
  private groceryUntil = new Map<string, number>();
  /** Last translated pages per chat (RAM only, 10 min) so "Đọc & thêm lịch" doesn't need a re-send. */
  private lastPages = new Map<string, { pages: Page[]; at: number }>();
  private translator: Translator;
  private chatAnalyzer: ChatAnalyzer;
  /** Recent group text (RAM only) for context when the bot is tagged. */
  readonly history = new ChatHistory();
  /** Calendar suggestions waiting for ✅ (RAM only, 30 min). */
  private suggestions = new Map<string, { familyId: string; doc: ExtractedDocument; at: number }>();
  private gomi: Omit<GomiDeps, 'repo' | 'now'>;
  private cities: City[];
  private grocery: { data: GroceryData; recognizer: LabelRecognizer };
  private repo: Repo;
  private line: LineApi;
  private cfg: AppConfig;
  private now: () => Date;

  constructor(private readonly deps: BotDeps) {
    this.translator = deps.translator || new MockTranslator();
    this.chatAnalyzer = deps.chatAnalyzer || new MockChatAnalyzer();
    this.gomi = deps.gomi || { recognizer: new MockRecognizer(), dictionary: { rows: () => [] } };
    this.cities = deps.cities || [];
    this.grocery = { data: deps.grocery?.data || EMPTY_GROCERY, recognizer: deps.grocery?.recognizer || new MockLabelRecognizer() };
    this.repo = deps.repo;
    this.line = deps.line;
    this.cfg = deps.cfg;
    this.now = deps.now || (() => new Date());
    this.services = new Services(deps.repo, deps.cfg);
    this.services.onError = (_familyId, type) => this.trackError(type);
    this.policy = new PolicyService({
      repo: deps.repo, cfg: deps.cfg, line: deps.line, analyzer: deps.policyAnalyzer || new MockPolicyAnalyzer(), fetchPage: deps.policyFetchPage,
      recordUsage: (m, d) => this.recordUsage(m, d), notify: (msg, link) => this.notifyAdmins(`🔔 [Admin] ${msg}`, link), now: this.now,
    });
    this.outing = deps.outing || new OutingPlanner({ now: this.now });
    this.prefsParser = deps.prefsParser || new KeywordPrefsParser();
    this.aggregator = new PageAggregator(deps.cfg.aggregationWindowMs, deps.cfg.maxPagesPerDoc, b => this.processBatch(b));
  }

  // ---------- usage + admin alerts ----------
  private errorTimes: number[] = [];
  private lastErrorAlert = 0;

  /** All usage writes go through here so budget/push thresholds alert the admin once per month. */
  async recordUsage(month: string, delta: UsageDelta) {
    await this.repo.addUsage(month, delta);
    if (!delta.cost_usd && !delta.push_messages) return;
    const u = await this.repo.getUsage(month);
    const budget = this.cfg.monthlyBudgetUsd;
    const checks: Array<[string, boolean, string]> = [
      ['budget100', u.cost_usd >= budget, `⛔ Đã dùng hết ngân sách tháng ${month}: $${u.cost_usd.toFixed(2)} / $${budget}. Bot đã ngừng đọc giấy cho đến tháng sau (hoặc tăng MONTHLY_BUDGET_USD rồi deploy lại).`],
      ['budget80', u.cost_usd >= budget * 0.8, `⚠️ Ngân sách tháng ${month} đã dùng 80%: $${u.cost_usd.toFixed(2)} / $${budget}.`],
      ['push80', u.push_messages >= this.cfg.pushLimit * 0.8, `⚠️ Đã dùng ${u.push_messages}/${this.cfg.pushLimit} tin LINE gửi chủ động tháng ${month}.`],
    ];
    for (const [key, hit, msg] of checks) {
      if (hit && (await this.repo.markUsageAlert(month, key))) {
        await this.notifyAdmins(`🔔 [Admin] ${msg}`);
        if (key === 'budget100') await this.repo.markUsageAlert(month, 'budget80'); // don't send both
        break;
      }
    }
  }

  /** Error spike: ≥5 reading/LINE errors within an hour → one alert (at most every 3 hours). */
  private trackError(type: string) {
    if (!/^(EXTRACT_|TRANSLATE|EVENT_HANDLER|CONTENT_DOWNLOAD)/.test(type)) return;
    const now = Date.now();
    this.errorTimes = [...this.errorTimes.filter(t => now - t < 3600_000), now];
    if (this.errorTimes.length >= 5 && now - this.lastErrorAlert > 3 * 3600_000) {
      this.lastErrorAlert = now;
      void this.notifyAdmins(`🔔 [Admin] ${this.errorTimes.length} lỗi đọc/dịch trong 1 giờ qua (mới nhất: ${type}). Xem: gcloud run services logs read giaytonhat --region asia-northeast1 --limit 100`);
    }
  }

  /** Push to admins' 1:1 chats (counts against the monthly push quota; admins must have added the bot). */
  async notifyAdmins(message: string, link?: { label: string; uri: string }) {
    for (const id of this.cfg.adminUserIds) {
      if (await this.line.push(id, [text(message, link ? [{ label: link.label, uri: link.uri }] : undefined)]).catch(() => false)) {
        await this.repo.addUsage(jstMonth(this.now()), { push_messages: 1 });
      }
    }
  }

  /**
   * 7:00 JST digest for families that opted in. Only sends when something is due today/tomorrow,
   * and keeps PUSH_RESERVE messages of the monthly quota for reply fallbacks and admin alerts.
   */
  async sendDailyDigests(now = this.now()) {
    const month = jstMonth(now);
    const today = jstDate(now);
    const tomorrow = jstDate(new Date(now.getTime() + 86400_000));
    let sent = 0;
    let skippedQuota = 0;
    for (const family of await this.repo.listFamilies()) {
      if (!family.daily_digest || family.status !== 'active') continue;
      const docs = await this.repo.listDocuments(family.family_id);
      const lines = (day: string) => {
        const out: string[] = [];
        for (const d of docs) {
          for (const a of d.actions) if (!a.completed && a.deadline === day) out.push(`• [HẠN] ${a.todo_vi}`);
          for (const e of d.events) if (e.date === day) out.push(`• ${e.time ? e.time + ' ' : ''}${e.title_vi}${e.location ? ` @ ${e.location}` : ''}`);
        }
        return out;
      };
      const weekAgo = jstDate(new Date(now.getTime() - 7 * 86400_000)); // don't nag about old items forever
      const overdue = docs.flatMap(d => d.actions.filter(a => !a.completed && a.deadline && a.deadline < today && a.deadline >= weekAgo).map(a => `• ${a.todo_vi} (hạn ${a.deadline!.slice(5).replace('-', '/')})`));
      const t = lines(today);
      const tm = lines(tomorrow);
      if (!t.length && !tm.length && !overdue.length) continue;
      const usage = await this.repo.getUsage(month);
      if (usage.push_messages >= this.cfg.pushLimit - PUSH_RESERVE) {
        skippedQuota++;
        continue;
      }
      const body = [
        '☀️ Chào buổi sáng! Việc của gia đình:',
        t.length ? `\n📌 Hôm nay:\n${t.join('\n')}` : '',
        tm.length ? `\n📅 Ngày mai:\n${tm.join('\n')}` : '',
        overdue.length ? `\n⚠️ Quá hạn chưa xong:\n${overdue.slice(0, 5).join('\n')}` : '',
        '\n(Tắt nhắc: gõ "nhắc sáng tắt")',
      ].filter(Boolean).join('\n');
      const home = liffUrl(this.cfg);
      if (await this.line.push(family.line_chat_id, [text(body, home ? [{ label: '📱 Xem & đánh dấu xong', uri: home }] : undefined)])) {
        await this.recordUsage(month, { push_messages: 1 });
        sent++;
      }
    }
    if (skippedQuota) await this.notifyAdmins(`🔔 [Admin] Nhắc sáng: bỏ qua ${skippedQuota} gia đình vì sắp hết quota tin LINE tháng này.`);
    return { sent, skippedQuota };
  }

  // ---------- weekend outing ("đi chơi") ----------
  /** "東京都府中市" for the geocoder (city level only — never the 町丁目); null when no area is set. */
  outingHome(family: Pick<Family, 'region'>): string | null {
    const r = family.region;
    if (!r) return null;
    const city = this.cities.find(c => c.code === r.city_code);
    return city ? `${city.prefecture_jp}${city.name_jp}` : r.city_name_jp || null;
  }

  /** Plan for one area. Web research only when the admin allows it and the monthly AI budget has room. */
  async outingPlan(home: string, research: boolean | 'cached', prefs?: OutingPrefs, household?: Partial<Household>) {
    const settings = await this.repo.getSettings();
    const allowed = settings.outing_research_enabled && (research === 'cached' || await this.withinBudget());
    const plan = await this.outing.plan({ home, research: allowed ? research : false, prefs, adults: household?.adults, kids: household?.kids, car: household?.car });
    if (plan.research?.cost_usd) await this.recordUsage(jstMonth(this.now()), { cost_usd: plan.research.cost_usd });
    if (plan.research_error) await this.services.logError('system', 'OUTING_RESEARCH', plan.research_error);
    return plan;
  }

  async flushOutingJobs() {
    while (this.outingJobs.size) await Promise.all([...this.outingJobs]);
  }

  private runOutingJob(job: () => Promise<void>) {
    const p = job().catch(err => this.services.logError('system', 'OUTING_JOB', String((err as Error)?.message || err).slice(0, 300))).finally(() => this.outingJobs.delete(p));
    this.outingJobs.add(p);
  }

  /**
   * Friday push: one plan per city (research shared by every family there), one message per family.
   * Runs only when the admin switch is on (`force` = admin "send now"); keeps PUSH_RESERVE like the digest.
   */
  async sendWeeklyOutings(opts: { force?: boolean } = {}): Promise<OutingRunResult> {
    const now = this.now();
    const month = jstMonth(now);
    const result: OutingRunResult = { at: now.toISOString(), weekend: [], sent: 0, skipped_quota: 0, skipped_no_region: 0, opted_out: 0, cities: 0, cost_usd: 0, errors: 0 };
    if (!(await this.repo.getSettings()).outing_weekly_enabled && !opts.force) return { ...result, note: 'Tính năng đang tắt' };

    const byHome = new Map<string, Family[]>();
    for (const f of await this.repo.listFamilies()) {
      if (f.status !== 'active') continue;
      if (f.outing_weekly === false) { result.opted_out++; continue; }
      const home = this.outingHome(f);
      if (!home) { result.skipped_no_region++; continue; }
      byHome.set(home, [...(byHome.get(home) || []), f]);
    }
    for (const [home, families] of byHome) {
      let plan;
      try {
        plan = await this.outingPlan(home, true);
      } catch (err) {
        result.errors++;
        await this.services.logError('system', 'OUTING_PLAN', String((err as Error)?.message || err).slice(0, 300));
        continue;
      }
      result.cities++;
      result.cost_usd += plan.research?.cost_usd || 0;
      result.weekend = plan.weekend;
      const footer = '\n\nKhông muốn nhận tin này: gõ "đi chơi tắt". Muốn kiểu khác: "đi chơi công viên", "đi chơi trong nhà, Takao"…';
      for (const f of families) {
        if ((await this.repo.getUsage(month)).push_messages >= this.cfg.pushLimit - PUSH_RESERVE) { result.skipped_quota++; continue; }
        // A family that told us what it wants this week gets its own plan (+ its own research).
        let mine: OutingPlan = plan;
        const wishes = prefsActive(f.outing_prefs, jstDate(now)) ? f.outing_prefs : undefined;
        if (wishes || f.outing_household) {
          try {
            mine = await this.outingPlan(home, true, wishes, f.outing_household);
            result.cost_usd += mine.research?.cost_usd || 0;
            if (wishes) result.personal = (result.personal || 0) + 1;
          } catch { mine = plan; }
        }
        if (await this.line.push(f.line_chat_id, [text(lineText(mine) + footer, outingQuick(!!wishes))]).catch(() => false)) {
          await this.recordUsage(month, { push_messages: 1 });
          result.sent++;
        } else result.errors++;
      }
    }
    result.cost_usd = Number(result.cost_usd.toFixed(4));
    if (result.skipped_quota) await this.notifyAdmins(`🔔 [Admin] Đi chơi cuối tuần: bỏ qua ${result.skipped_quota} gia đình vì sắp hết quota tin LINE tháng này.`);
    const settings = await this.repo.getSettings();
    await this.repo.saveSettings({ ...settings, outing_last_run: result });
    return result;
  }

  /** "đi chơi" = ideas now (reply, free; reuses this weekend's research if already paid) · "đi chơi bật/tắt" = weekly push for this family. */
  private async outingCommand(ev: LineEvent, family: Family, t: string, arg: string) {
    const settings = await this.repo.getSettings();
    const today = jstDate(this.now());
    if (t === 'di choi xoa' || t === 'di choi xoa so thich') {
      family.outing_prefs = undefined;
      await this.repo.saveFamily(family);
      return this.reply(ev, [text('🧹 Đã xóa sở thích tuần này. Gợi ý quay về theo thời tiết & mùa.', outingQuick(false))]);
    }
    if (t === 'di choi bat' || t === 'di choi tat') {
      family.outing_weekly = t.endsWith(' bat');
      await this.repo.saveFamily(family);
      const status = family.outing_weekly
        ? `🗺️ Gợi ý đi chơi cuối tuần: ĐANG BẬT — chiều thứ Sáu mình gửi vài chỗ hợp thời tiết & mùa gần nhà.${settings.outing_weekly_enabled ? '' : '\n(Hiện quản trị viên đang tạm dừng gửi tự động; bạn vẫn gõ "đi chơi" để xem bất cứ lúc nào.)'}`
        : '🗺️ Gợi ý đi chơi cuối tuần: ĐÃ TẮT. Gõ "đi chơi" để xem khi cần, "đi chơi bật" để nhận lại.';
      return this.reply(ev, [text(status)]);
    }
    const home = this.outingHome(family);
    if (!home) return this.reply(ev, [text('📍 Mình cần biết gia đình ở thành phố nào để gợi ý chỗ gần nhà.\nGõ: khu vực <tên thành phố> (vd: khu vực Fuchu) hoặc gửi vị trí LINE.')]);
    try {
      let head = '';
      if (arg) {
        // "đi chơi công viên, Takao, chủ nhật thôi" → this weekend's wishes.
        const weekend = await this.outing.upcomingWeekend();
        const parsed = await this.prefsParser.parse(arg, { spots: this.outing.spots, home: await this.outing.resolveHome(home) });
        if (parsed.cost_usd) await this.recordUsage(jstMonth(this.now()), { cost_usd: parsed.cost_usd });
        const { household, cost_usd: _c, ...wish } = parsed;
        const hasWish = wish.tags.length || wish.places.length || wish.days || wish.budget_yen;
        if (!hasWish && !household) {
          return this.reply(ev, [text(`🤔 Mình chưa hiểu "${arg.slice(0, 40)}". Thử: "đi chơi công viên", "đi chơi trong nhà", "đi chơi ngắm cảnh, chủ nhật", "đi chơi Takao", "đi chơi dưới 1 man", "đi chơi 2 lớn 2 bé 3, 6 tuổi".`, outingQuick(false))]);
        }
        if (household) {
          // Who goes / car: kept until changed (not just this weekend).
          family.outing_household = { ...family.outing_household, ...household };
          head += `👨‍👩‍👧 Đã lưu: ${householdLabel(fullHousehold(family.outing_household))}\n`;
        }
        if (hasWish) {
          family.outing_prefs = { ...wish, text: arg.slice(0, 120), until: weekend[weekend.length - 1], set_at: this.now().toISOString(), research_runs: 0 };
          head += `✅ Đã ghi cho cuối tuần này: ${describePrefs(family.outing_prefs, PREF_TAG_VI)}\n(Gõ "đi chơi xóa" để bỏ.)\n`;
        }
        await this.repo.saveFamily(family);
        head += '\n';
      }
      const prefs = prefsActive(family.outing_prefs, today) ? family.outing_prefs : undefined;
      const plan = await this.outingPlan(home, 'cached', prefs, family.outing_household);
      let note = family.outing_weekly === false ? '\n\nNhận gợi ý mỗi thứ Sáu: gõ "đi chơi bật".' : '';
      if (prefs && arg && (prefs.tags.length || prefs.places.length)) note += await this.planPersonalResearch(family, home, prefs, plan, settings);
      if (!family.outing_household) note += '\n\n👨‍👩‍👧 Chi phí đang tính cho 2 người lớn + 1 bé. Gõ ví dụ "đi chơi 2 lớn 2 bé 3, 6 tuổi" (thêm "ô tô" nếu đi xe) để tính đúng nhà mình.';
      return this.reply(ev, [text(head + lineText(plan) + note, outingQuick(!!prefs))]);
    } catch (err) {
      await this.services.logError(family.family_id, 'OUTING_PLAN', String((err as Error)?.message || err).slice(0, 300));
      return this.reply(ev, [text('😥 Chưa lấy được dự báo thời tiết lúc này. Bạn thử lại sau ít phút nhé.')]);
    }
  }

  /**
   * After "đi chơi <sở thích>": research the wishes on the web — on Friday's run if that is still ahead,
   * otherwise now in the background and push the result (max 2 runs per weekend, budget + push quota permitting).
   */
  private async planPersonalResearch(family: Family, home: string, prefs: OutingPrefs, plan: OutingPlan, settings: { outing_weekly_enabled: boolean; outing_research_enabled: boolean; outing_last_run?: { weekend: string[] } }): Promise<string> {
    if (!this.outing.researcher.enabled || !settings.outing_research_enabled) return '';
    if (!prefs.tags.length && !prefs.places.length) return '';
    if (await this.outing.hasCachedResearch(plan)) return '';
    const fridayRun = Date.parse(`${plan.weekend[0]}T08:05:00Z`) - 86400_000; // day before the weekend, 17:05 JST
    const friday = settings.outing_weekly_enabled && family.outing_weekly !== false
      && settings.outing_last_run?.weekend?.[0] !== plan.weekend[0] && this.now().getTime() < fridayRun;
    if (friday) return '\n\n🔎 Chiều thứ Sáu mình sẽ tìm sự kiện, giờ mở cửa theo ý bạn và gửi kèm gợi ý.';
    if ((prefs.research_runs ?? 0) >= 2) return '';
    if (!(await this.withinBudget())) return '';
    if ((await this.repo.getUsage(jstMonth(this.now()))).push_messages >= this.cfg.pushLimit - PUSH_RESERVE) return '';
    prefs.research_runs = (prefs.research_runs ?? 0) + 1;
    family.outing_prefs = prefs;
    await this.repo.saveFamily(family);
    const chatId = family.line_chat_id;
    this.runOutingJob(async () => {
      const fresh = await this.outingPlan(home, true, prefs, family.outing_household);
      if (!fresh.research) return; // research failed: the reply already had a plan
      if (await this.line.push(chatId, [text(`🔎 Đã tìm thêm theo ý bạn:\n\n${lineText(fresh)}`, outingQuick(true))]).catch(() => false)) {
        await this.recordUsage(jstMonth(this.now()), { push_messages: 1 });
      }
    });
    return '\n\n🔎 Mình đang tìm sự kiện, giờ mở cửa theo ý bạn — vài phút nữa nhắn lại.';
  }

  /** Drop everything kept in RAM for a family (chat context, pending suggestions, translate pages). */
  forgetChat(family: Pick<Family, 'family_id' | 'line_chat_id'>) {
    this.history.clear(family.line_chat_id);
    this.translateUntil.delete(family.line_chat_id);
    this.lastPages.delete(family.line_chat_id);
    for (const [id, s] of this.suggestions) if (s.familyId === family.family_id) this.suggestions.delete(id);
  }

  /** Process a verified webhook payload. Errors per event are isolated. */
  async handleWebhook(body: { events?: LineEvent[] }) {
    for (const ev of body.events || []) {
      if (ev.webhookEventId) {
        if (this.seenEvents.includes(ev.webhookEventId)) continue;
        this.seenEvents.push(ev.webhookEventId);
        if (this.seenEvents.length > 2000) this.seenEvents.splice(0, 1000);
      }
      try {
        await this.handleEvent(ev);
      } catch (err) {
        const chat = chatOf(ev.source);
        await this.services.logError(chat ? familyIdForChat(chat.chatId) : 'unknown', 'EVENT_HANDLER', String((err as Error)?.message || err));
      }
    }
  }

  private async reply(ev: LineEvent, messages: LineMessage[]) {
    if (!ev.replyToken) return;
    await this.line.reply(ev.replyToken, messages);
  }

  private async loadFamily(chatId: string, chatType: Family['chat_type'], userId?: string): Promise<Family> {
    const now = this.now();
    let family = await this.repo.getFamily(familyIdForChat(chatId));
    let dirty = false;
    if (!family) {
      family = newFamily(chatId, chatType, this.cfg, now);
      dirty = true;
    }
    if (rollQuotaMonth(family, now)) dirty = true;
    if (userId && !family.member_user_ids.includes(userId)) {
      family.member_user_ids = [...family.member_user_ids, userId].slice(-50);
      dirty = true;
    }
    if (dirty) await this.repo.saveFamily(family);
    return family;
  }

  async handleEvent(ev: LineEvent) {
    const chat = chatOf(ev.source);
    if (!chat) return;
    const userId: string | undefined = ev.source?.userId;

    switch (ev.type) {
      case 'join':
      case 'follow':
        return this.onJoin(ev, chat.chatId, chat.chatType);
      case 'leave':
      case 'unfollow':
        return this.onLeave(chat.chatId);
      case 'memberJoined': {
        const family = await this.repo.getFamily(familyIdForChat(chat.chatId));
        if (!family) return;
        const ids: string[] = (ev.joined?.members || []).map((m: { userId?: string }) => m.userId).filter(Boolean);
        family.member_user_ids = [...new Set([...family.member_user_ids, ...ids])].slice(-50);
        return this.repo.saveFamily(family);
      }
      case 'memberLeft': {
        // Someone left / was removed from the group: revoke their app access and the calendar link they may hold.
        const family = await this.repo.getFamily(familyIdForChat(chat.chatId));
        if (!family) return;
        const gone = new Set<string>((ev.left?.members || []).map((m: { userId?: string }) => m.userId).filter(Boolean));
        if (!gone.size) return;
        family.member_user_ids = family.member_user_ids.filter(id => !gone.has(id));
        await this.repo.saveFamily(family);
        await this.services.rotateIcsToken(family.family_id, 'system');
        await this.services.audit('system', 'MEMBER_LEFT', `${gone.size} thành viên rời nhóm — đã thu hồi quyền xem và đổi link lịch`, family.family_id);
        return;
      }
      case 'postback':
        return this.onPostback(ev, await this.loadFamily(chat.chatId, chat.chatType, userId), userId);
      case 'message': {
        const family = await this.loadFamily(chat.chatId, chat.chatType, userId);
        const type = ev.message?.type;
        if (type === 'text') return this.onText(ev, family, userId);
        if (type === 'image' || type === 'file') return this.onMedia(ev, family, userId);
        if (type === 'location') return this.onLocation(ev, family);
        return;
      }
      default:
        return;
    }
  }

  private welcome(family: Family): LineMessage {
    const privacy = `${this.cfg.publicBaseUrl}/?tab=privacy`;
    return text(
      '👋 Xin chào! Mình là Trợ lý giấy tờ Nhật (bản Beta).\n\n' +
        'Chụp ảnh お便り, giấy 役所, form… gửi vào nhóm, mình sẽ trả lời bằng tiếng Việt: giấy này là gì, cần làm gì, hạn khi nào, cần chuẩn bị gì. Các hạn và sự kiện tự vào lịch điện thoại của gia đình.\n\n' +
        '🔒 Ảnh không được lưu. Nội dung đã đọc tự xóa sau ' + this.cfg.retentionDays + ' ngày. Có thể xóa hết bất cứ lúc nào bằng lệnh "xóa dữ liệu".\n' +
        `Chi tiết: ${privacy}\n\n` +
        (family.status === 'pending_terms'
          ? 'Bước 1: bấm "Đồng ý" bên dưới.\nBước 2: gửi mã mời của gia đình (ví dụ: BETA2026).'
          : 'Gửi mã mời để kích hoạt.'),
      family.status === 'pending_terms' ? [{ label: '✅ Đồng ý', data: 'action=accept_terms', text: 'Đồng ý điều khoản' }] : undefined,
    );
  }

  private async onJoin(ev: LineEvent, chatId: string, chatType: Family['chat_type']) {
    const family = await this.loadFamily(chatId, chatType);
    if (family.status === 'left') {
      // Rejoined within the grace period: keep data.
      family.status = family.invite_code && family.terms_accepted_at ? 'active' : family.terms_accepted_at ? 'pending_invite' : 'pending_terms';
      family.left_at = undefined;
      await this.repo.saveFamily(family);
    }
    if (chatType === 'group') {
      const n = await this.line.getGroupMemberCount(chatId).catch(() => null);
      if (n) { family.members_count = n; await this.repo.saveFamily(family); }
    }
    if (family.status === 'active') return this.reply(ev, [text('👋 Mình đã quay lại! Gửi ảnh giấy tờ bất cứ lúc nào nhé.')]);
    return this.reply(ev, [this.welcome(family)]);
  }

  private async onLeave(chatId: string) {
    const family = await this.repo.getFamily(familyIdForChat(chatId));
    if (!family) return;
    family.status = 'left';
    family.left_at = this.now().toISOString();
    await this.repo.saveFamily(family);
    await this.services.audit('system', 'BOT_LEFT', `Bot rời nhóm — dữ liệu sẽ bị xóa sau ${this.cfg.leftGroupPurgeDays} ngày`, family.family_id);
  }

  private async acceptTerms(ev: LineEvent, family: Family) {
    if (family.status === 'pending_terms') {
      family.status = family.invite_code ? 'active' : 'pending_invite';
      family.terms_accepted_at = this.now().toISOString();
      await this.repo.saveFamily(family);
    }
    if (family.status === 'active') return this.reply(ev, [text('✅ Gia đình đã kích hoạt. Gửi ảnh giấy tờ để bắt đầu!')]);
    return this.reply(ev, [text('Cảm ơn bạn đã đồng ý ✅\nBây giờ hãy gửi mã mời của gia đình (ví dụ: BETA2026).')]);
  }

  private redeemAttempts = new Map<string, number[]>();

  private async redeem(ev: LineEvent, family: Family, rawCode: string, userId?: string) {
    const code = normalizeCode(rawCode);
    const now = Date.now();
    const recent = (this.redeemAttempts.get(family.line_chat_id) || []).filter(t => now - t < 3600_000);
    if (recent.length >= 5) return this.reply(ev, [text('⚠️ Bạn đã nhập sai mã nhiều lần. Vui lòng thử lại sau 1 giờ.')]);
    this.redeemAttempts.set(family.line_chat_id, [...recent, now]);
    if (family.status === 'pending_terms') {
      return this.reply(ev, [text('Vui lòng bấm "Đồng ý" điều khoản trước khi nhập mã mời.', [{ label: '✅ Đồng ý', data: 'action=accept_terms', text: 'Đồng ý điều khoản' }])]);
    }
    const res = await this.repo.redeemInviteCode(code, family.family_id, this.cfg.maxBetaFamilies, this.now());
    if (!res.ok) {
      const msg = {
        not_found: 'Mã mời không đúng. Vui lòng kiểm tra lại.',
        inactive: 'Mã mời này đã bị tạm dừng.',
        expired: 'Mã mời này đã hết hạn.',
        exhausted: 'Mã mời này đã hết lượt sử dụng.',
        beta_full: `Bản Beta đã đủ ${this.cfg.maxBetaFamilies} gia đình. Mình sẽ báo khi có chỗ trống.`,
      }[res.reason];
      return this.reply(ev, [text(`⚠️ ${msg}`)]);
    }
    family.status = 'active';
    family.invite_code = res.invite.code;
    family.quota_limit = res.invite.quota_per_family;
    await this.repo.saveFamily(family);
    await this.services.audit(userId || 'user', 'INVITE_REDEEMED', `Kích hoạt mã ${res.invite.code}`, family.family_id);
    return this.reply(ev, [
      text(
        `🎉 Kích hoạt thành công! Hạn mức: ${family.quota_limit} giấy/tháng.\n\n` +
          '📸 Cách dùng: chụp rõ cả trang giấy, gửi vào đây. Giấy nhiều trang thì gửi liên tiếp, mình sẽ gộp lại.\n' +
          '📅 Gõ "lịch" để thêm hạn & sự kiện vào lịch điện thoại.\n' +
          '📰 Mới: bản tin chính sách cá nhân hóa — chỉ báo thay đổi về visa, thuế, trợ cấp… ảnh hưởng tới riêng bạn. Gõ "có gì mới" (nhắn riêng với bot) hoặc bấm nút 📰 Chính sách để thiết lập 30 giây.\n' +
          '❓ Gõ "menu" bất cứ lúc nào để hiện các nút bên dưới.',
      ),
      text(
        `✏️ Đặt tên cho gia đình (hiện trên lịch điện thoại), gõ:\nđặt tên <tên>\nVí dụ: đặt tên Nhà Tuấn Mai\n(Tên hiện tại: ${family.family_name})`,
        this.menuItems(),
      ),
    ]);
  }

  private calendarMessage(family: Family): LineMessage {
    return text(
      '📅 Thêm hạn & sự kiện vào lịch điện thoại (làm 1 lần):\n' + calendarPageUrl(this.cfg, family) + '\n\n' +
        'Mở link → bấm nút "Thêm vào lịch iPhone" hoặc "Thêm vào Google Calendar". ' +
        'Sau đó lịch tự cập nhật mỗi khi mình đọc giấy mới.\n🔒 Link riêng của gia đình, đừng chia sẻ ra ngoài.',
    );
  }

  /** Tap-able command list. Rich menus don't show in groups, so quick replies carry the menu there. */
  private menuItems(): QuickItem[] {
    const items: QuickItem[] = [
      { label: '📷 Chụp giấy', camera: true },
      { label: '🖼️ Chọn ảnh', cameraRoll: true },
      { label: '📅 Lịch', data: 'action=calendar', text: 'Lịch' },
      { label: '📰 Chính sách', text: 'có gì mới' },
      { label: '🌐 Chỉ dịch', data: 'action=translate_mode', text: 'dịch' },
      { label: '🗑️ Phân loại rác', data: 'action=gomi_mode', text: 'rác' },
      { label: '🛒 Đi chợ', data: 'action=grocery_mode', text: 'đi chợ' },
      { label: '📍 Khu vực', text: 'khu vực' },
      { label: '📅 Lịch rác', text: 'lịch rác' },
      { label: '📊 Hạn mức', text: 'trạng thái' },
      { label: '✍️ Soạn tin cô', text: '/soạn' },
    ];
    const home = liffUrl(this.cfg);
    if (home) items.push({ label: '📱 Trang gia đình', uri: home });
    items.push({ label: '❓ Hướng dẫn', text: 'hướng dẫn' });
    return items;
  }

  private helpMessage(): LineMessage {
    return text(
      '❓ Hướng dẫn — bấm nút bên dưới, hoặc gõ:\n' +
        '• Gửi ảnh/PDF giấy tờ → mình đọc và tóm tắt\n' +
        '• "lịch" → thêm hạn & sự kiện vào lịch điện thoại\n' +
        '• Tag @tên bot + lời nhắn (vd: "@bot lưu lịch giúp") → mình đọc ~10 tin gần nhất, đề xuất thêm ngày/hạn vào lịch\n' +
        '• "dịch" rồi gửi ảnh → chỉ dịch từng dòng (không lưu, không thêm lịch)\n' +
        '• "dịch <chữ tiếng Nhật>" → dịch đoạn chữ đó\n' +
        '• "có gì mới" → thay đổi chính sách ảnh hưởng tới riêng bạn (nhắn riêng với bot)\n' +
        '• "rác" rồi gửi ảnh/gõ tên đồ → loại rác & cách bỏ (vd: "rác pin sạc")\n' +
        '• "đi chợ" rồi chụp nhãn sản phẩm / gõ tên món (vd: "đi chợ phở bò") / gõ "thay rau răm"\n' +
        '• "lịch rác" → thêm lịch đổ rác của khu bạn vào lịch điện thoại (nhắc 20:00 tối hôm trước)\n' +
        '• "đi chơi" → gợi ý chỗ đi cuối tuần gần nhà theo thời tiết & mùa · "đi chơi công viên / trong nhà / ngắm cảnh / Takao…" → theo ý bạn · "đi chơi bật/tắt" → nhận mỗi thứ Sáu\n' +
        '• "khu vực" → đặt thành phố/khu để tra rác đúng nơi (gửi vị trí LINE hoặc gõ tên)\n' +
        '• "trạng thái" → hạn mức tháng này\n' +
        '• "đặt tên <tên>" → đổi tên gia đình\n' +
        '• "nhắc sáng bật/tắt" → 7:00 nhắn việc hôm nay & ngày mai\n' +
        '• "/soạn <nội dung>" → soạn tin tiếng Nhật gửi cô giáo\n' +
        '  Ví dụ: /soạn Hôm nay bé bị sốt xin nghỉ học\n' +
        '• "xóa dữ liệu" → xóa toàn bộ dữ liệu gia đình\n\n' +
        '💡 Trong nhóm: gõ "menu" hoặc nhắc tên bot (@) để hiện lại các nút.',
      this.menuItems(),
    );
  }

  private async onText(ev: LineEvent, family: Family, userId?: string) {
    let raw: string = ev.message.text || '';
    const selfMentions = (ev.message.mention?.mentionees || []).filter((m: { isSelf?: boolean }) => m.isSelf)
      .sort((a: { index: number }, b: { index: number }) => b.index - a.index);
    for (const m of selfMentions) raw = raw.slice(0, m.index) + raw.slice(m.index + m.length);
    raw = raw.trim();
    const mentioned = selfMentions.length > 0;
    const quoted = ev.message.quotedMessageId ? this.history.find(family.line_chat_id, ev.message.quotedMessageId) : undefined;
    // Context = messages before this one; then remember this one for later questions.
    const context = this.history.recent(family.line_chat_id, Date.now());
    if (family.status === 'active' && raw) {
      this.history.add(family.line_chat_id, { id: ev.message.id, userId, text: raw, at: ev.timestamp || Date.now() });
    }
    if (mentioned && !raw && !quoted) raw = 'menu';
    const t = fold(raw);

    if (t === '/whoami') {
      return this.reply(ev, [text(`🆔 userId: ${userId || 'N/A'}\nfamily: ${family.family_id}`)]);
    }
    if (t === 'dong y dieu khoan' || t === 'dong y') return this.acceptTerms(ev, family);
    if (['huong dan', '/huongdan', '/help', 'help', '/start', 'menu', '/menu', '?', 'lenh'].includes(t)) return this.reply(ev, [this.helpMessage()]);
    if (t === 'xoa du lieu' || t === '/xoa') {
      family.pending_delete_until = new Date(this.now().getTime() + DELETE_CONFIRM_MINUTES * 60_000).toISOString();
      await this.repo.saveFamily(family);
      return this.reply(ev, [text(
        `⚠️ Xóa TOÀN BỘ dữ liệu gia đình (giấy tờ, việc cần làm, lịch) và vô hiệu link lịch hiện tại?\nKhông thể hoàn tác. Xác nhận trong ${DELETE_CONFIRM_MINUTES} phút.`,
        [{ label: '🗑️ Xóa ngay', data: 'action=delete_confirm', text: 'Xác nhận xóa dữ liệu' }, { label: 'Hủy', data: 'action=delete_cancel', text: 'Hủy' }],
      )]);
    }
    if (t === 'xac nhan xoa du lieu' || t === 'xac nhan xoa tat ca du lieu') return this.confirmDelete(ev, family, userId);

    // Activation flow: only consider invite codes while not active, so normal chat isn't intercepted.
    if (family.status === 'pending_terms' || family.status === 'pending_invite') {
      const m = raw.match(/^(?:m[aã]\s*(?:m[oờ]i)?\s*[:：]?\s*)?([A-Za-z0-9-]{4,16})$/i);
      if (m) return this.redeem(ev, family, m[1], userId);
      if (family.chat_type === 'user') return this.reply(ev, [this.welcome(family)]);
      return;
    }
    if (family.status === 'suspended') {
      if (family.chat_type === 'user' || t.startsWith('/')) return this.reply(ev, [text('⏸️ Tài khoản gia đình đang tạm dừng. Vui lòng liên hệ quản trị viên.')]);
      return;
    }

    if (t === 'lich' || t === '/lich') return this.reply(ev, [this.calendarMessage(family)]);
    if (/^(co gi moi|\/cogimoi|chinh sach|\/chinhsach|ban tin)\??$/.test(t)) {
      const mode = t.startsWith('co gi moi') || t === '/cogimoi' ? 'whatsnew' : 'intro';
      return this.reply(ev, await this.policy.chatReply(userId, family.chat_type === 'user', mode));
    }
    if (t === 'lich rac' || t === '/lichrac') return this.gomiCalendar(ev, family);
    if (/^\/?di ?choi(\s|$)/.test(t)) {
      const arg = raw.trim().replace(/^\/?\S+\s*/, '').replace(/^ch[ơo]i\s*/i, '').trim();
      return this.outingCommand(ev, family, t.replace(/^\/?di ?choi/, 'di choi'), /^(bat|tat|xoa|xoa so thich)$/.test(fold(arg)) ? '' : arg);
    }
    if (t === 'nhac sang bat' || t === 'nhac sang tat' || t === 'nhac sang') {
      if (t !== 'nhac sang') {
        family.daily_digest = t.endsWith('bat');
        await this.repo.saveFamily(family);
      }
      return this.reply(ev, [text(
        family.daily_digest
          ? '⏰ Nhắc sáng: ĐANG BẬT. 7:00 mỗi sáng mình gửi việc của hôm nay & ngày mai (chỉ khi có việc).\nTắt: gõ "nhắc sáng tắt".'
          : '⏰ Nhắc sáng: ĐANG TẮT. Hạn & sự kiện vẫn nhắc qua lịch điện thoại.\nBật: gõ "nhắc sáng bật".',
      )]);
    }
    if (/^\/?dat ten\s+\S/.test(t)) {
      const name = raw.replace(/^\/?\S+\s+\S+\s+/, '').trim().slice(0, 40);
      family.family_name = name;
      await this.repo.saveFamily(family);
      return this.reply(ev, [text(`✅ Đã đổi tên thành “${name}”. Lịch thêm sau này sẽ mang tên mới (lịch đã thêm trên điện thoại giữ tên cũ, đổi được trong app Lịch).`)]);
    }
    if (t === 'dich' || t === '/dich') return this.startTranslateMode(ev, family);
    if (/^\/?dich\s/.test(t)) return this.translateText(ev, family, raw.replace(/^\S+\s+/, ''));
    if ((t === 'huy' || t === '/huy') && this.translateUntil.has(family.line_chat_id)) {
      this.translateUntil.delete(family.line_chat_id);
      return this.reply(ev, [text('Đã tắt chế độ dịch. Ảnh gửi tiếp sẽ được đọc và thêm vào lịch như bình thường.')]);
    }
    if ((t === 'huy' || t === '/huy') && this.gomiActive(family)) {
      this.gomiUntil.delete(family.line_chat_id);
      return this.reply(ev, [text('Đã tắt chế độ phân loại rác. Ảnh gửi tiếp sẽ được đọc như giấy tờ.')]);
    }
    if ((t === 'huy' || t === '/huy') && this.groceryActive(family)) {
      this.groceryUntil.delete(family.line_chat_id);
      return this.reply(ev, [text('Đã tắt chế độ đi chợ. Ảnh gửi tiếp sẽ được đọc như giấy tờ.')]);
    }
    if (t === 'trang thai' || t === '/trangthai') {
      return this.reply(ev, [text(`📊 Tháng ${family.quota_month}: đã dùng ${family.quota_used}/${family.quota_limit} giấy.`)]);
    }
    const rac = commandArg(raw, ['phan loai rac', 'phan loai', 'rac']);
    if (rac) return rac.arg ? this.gomiText(ev, family, rac.arg) : this.startGomiMode(ev, family);
    const cho = raw.trim().startsWith('/') ? commandArg(raw, ['di cho', 'cho']) : commandArg(raw, ['di cho']);
    if (cho) return cho.arg ? this.groceryText(ev, family, cho.arg) : this.startGroceryMode(ev, family);
    const kv = commandArg(raw, ['khu vuc', 'khuvuc']);
    if (kv) return this.regionCommand(ev, family, kv.arg);
    if (t.startsWith('/soan')) return this.compose(ev, family, raw.replace(/^\/\S+\s*/, ''));

    if (this.gomiActive(family)) return this.gomiText(ev, family, raw); // follow-up question while in "rác" mode
    if (this.groceryActive(family)) return this.groceryText(ev, family, raw); // follow-up while in "đi chợ" mode

    // Tagged in a group (or any text in 1:1): look for dates/deadlines in the conversation and offer to save them.
    if (mentioned || family.chat_type === 'user') return this.analyzeChat(ev, family, raw, context, quoted);
    // Otherwise stay quiet in groups.
  }

  /** Read the recent conversation, propose calendar items, wait for ✅ before saving anything. */
  private async analyzeChat(ev: LineEvent, family: Family, request: string, context: ChatLine[], quoted?: ChatLine) {
    if (family.status !== 'active') return;
    const blocker = await this.translateBlocker(family);
    if (blocker) return this.reply(ev, [text(blocker)]);
    const now = this.now();
    let suggestion: ChatSuggestion;
    try {
      const r = await this.chatAnalyzer.analyze({ history: context, request, quoted, today: jstDate(now) });
      await this.recordUsage(jstMonth(now), { cost_usd: r.cost_usd });
      suggestion = r.result;
    } catch (err) {
      const cost = (err as { cost_usd?: number }).cost_usd;
      if (cost) await this.recordUsage(jstMonth(now), { cost_usd: cost });
      await this.services.logError(family.family_id, 'CHAT_ANALYZE', String((err as Error).message || err));
      return this.reply(ev, [text('😥 Mình chưa hiểu được đoạn chat này. Bạn thử ghi rõ ngày giờ rồi tag mình lại nhé.')]);
    }

    const doc = toDocument(
      {
        raw: {
          doc_type: 'other', title_jp: '', title_vi: suggestion.title_vi || 'Từ tin nhắn nhóm', issuer: '',
          summary_vi: suggestion.summary_vi, actions: suggestion.actions || [], items_to_bring: [], events: suggestion.events || [],
          warnings_vi: [], disclaimer: '', confidence: 0.9,
        },
        model: 'claude-haiku-5-5',
        runs: [],
      },
      { familyId: family.family_id, pages: 0, now, retentionDays: this.cfg.retentionDays },
    );
    doc.source = 'chat';
    const dated = doc.events.length + doc.actions.filter(a => a.deadline).length;
    if (!suggestion.found || !dated) {
      return this.reply(ev, [text(suggestion.reply_vi || 'Mình không thấy ngày hay hạn nào cần lưu trong đoạn chat này.')]);
    }

    const id = Math.random().toString(36).slice(2, 10);
    this.suggestions.set(id, { familyId: family.family_id, doc, at: Date.now() });
    for (const [k, v] of this.suggestions) if (Date.now() - v.at > SUGGESTION_TTL_MS) this.suggestions.delete(k);

    const today = jstDate(now);
    const dayLabel = (iso: string) => {
      const d = new Date(`${iso}T00:00:00Z`);
      return `${['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'][d.getUTCDay()]} ${iso.slice(8, 10)}/${iso.slice(5, 7)}${iso < today ? ' (đã qua)' : ''}`;
    };
    const lines = [
      ...doc.events.map(e => `• ${dayLabel(e.date)}${e.date_uncertain ? ' (?)' : ''}${e.time ? ` ${e.time}` : ''} — ${e.title_vi}${e.location ? ` @ ${e.location}` : ''}`),
      ...doc.actions.filter(a => a.deadline).map(a => `• [HẠN] ${dayLabel(a.deadline!)}${a.deadline_uncertain ? ' (?)' : ''} — ${a.todo_vi}`),
    ];
    return this.reply(ev, [text(
      `📅 Mình thấy trong tin nhắn:\n${lines.join('\n')}\n\nThêm vào lịch gia đình?${lines.some(l => l.includes('(?)')) ? '\n(?) = ngày mình đoán, kiểm tra lại nhé.' : ''}`,
      [{ label: '✅ Thêm vào lịch', data: `action=chat_add&id=${id}`, text: '✅ Thêm vào lịch' }, { label: '✖️ Không', data: `action=chat_skip&id=${id}`, text: 'Không' }],
    )]);
  }

  /** Save a confirmed chat suggestion, skipping items already in the family calendar. Not counted in the paper quota. */
  private async saveSuggestion(ev: LineEvent, family: Family, doc: ExtractedDocument) {
    const existing = await this.repo.listDocuments(family.family_id);
    const eventKeys = new Set(existing.flatMap(d => d.events.map(eventKey)));
    const actionKeys = new Set(existing.flatMap(d => d.actions.map(a => `${a.deadline}|${normText(a.todo_vi)}`)));
    doc.events = doc.events.filter(e => !eventKeys.has(eventKey(e)));
    doc.actions = doc.actions.filter(a => !actionKeys.has(`${a.deadline}|${normText(a.todo_vi)}`));
    if (!doc.events.length && !doc.actions.length) return this.reply(ev, [text('👌 Các mục này đã có trong lịch rồi.')]);
    doc.created_at = this.now().toISOString();
    await this.repo.addDocument(doc);
    const n = doc.events.length + doc.actions.length;
    const edit = liffUrl(this.cfg, { doc: doc.id });
    return this.reply(ev, [text(
      `✅ Đã thêm ${n} mục vào lịch gia đình.`,
      edit ? [{ label: '✏️ Xem / sửa', uri: edit }, { label: '📅 Link lịch', data: 'action=calendar', text: 'Lịch' }] : undefined,
    )]);
  }

  private async confirmDelete(ev: LineEvent, family: Family, userId?: string) {
    if (!family.pending_delete_until || Date.parse(family.pending_delete_until) < this.now().getTime()) {
      return this.reply(ev, [text('Yêu cầu xóa đã hết hạn. Gõ "xóa dữ liệu" để bắt đầu lại.')]);
    }
    const n = await this.services.purgeFamilyData(family.family_id, userId || 'user');
    this.forgetChat(family);
    return this.reply(ev, [text(`✅ Đã xóa ${n} giấy tờ và vô hiệu link lịch cũ.\nNếu muốn dùng lại: bấm Đồng ý và nhập lại mã mời.`,
      [{ label: '✅ Đồng ý', data: 'action=accept_terms', text: 'Đồng ý điều khoản' }])]);
  }

  private async compose(ev: LineEvent, family: Family, content: string) {
    if (!content) {
      return this.reply(ev, [text('Gõ: /soạn <nội dung tiếng Việt>\nVí dụ: /soạn Sáng nay con sốt 38.5 độ, xin cho con nghỉ học hôm nay')]);
    }
    if (!(await this.withinBudget())) return this.reply(ev, [text('⚠️ Hệ thống tạm dừng do đã hết ngân sách tháng này. Xin lỗi gia đình!')]);
    const { result, cost_usd } = await this.deps.composer.compose({ topic: 'general', content_vi: content });
    await this.recordUsage(jstMonth(this.now()), { cost_usd });
    return this.reply(ev, [
      text(result.japanese_text),
      text(
        `🇻🇳 ${result.vietnamese_back_translation}` +
          (result.furigana_notes ? `\n\n🔤 ${result.furigana_notes}` : '') +
          (result.etiquette_tips ? `\n\n💡 ${result.etiquette_tips}` : '') +
          '\n\n👆 Tin trên là bản tiếng Nhật — giữ để sao chép gửi cô giáo.',
      ),
    ]);
  }

  private async onPostback(ev: LineEvent, family: Family, userId?: string) {
    const params = new URLSearchParams(ev.postback?.data || '');
    const action = params.get('action');
    if (action === 'accept_terms') return this.acceptTerms(ev, family);
    if (action === 'delete_confirm') return this.confirmDelete(ev, family, userId);
    if (action === 'delete_cancel') {
      family.pending_delete_until = undefined;
      await this.repo.saveFamily(family);
      return this.reply(ev, [text('Đã hủy. Dữ liệu được giữ nguyên.')]);
    }
    if (action === 'calendar' && family.status === 'active') return this.reply(ev, [this.calendarMessage(family)]);
    if (action === 'translate_mode' && family.status === 'active') return this.startTranslateMode(ev, family);
    if ((action === 'chat_add' || action === 'chat_skip') && family.status === 'active') {
      const id = params.get('id') || '';
      const s = this.suggestions.get(id);
      this.suggestions.delete(id);
      if (!s || s.familyId !== family.family_id || Date.now() - s.at > SUGGESTION_TTL_MS) {
        return this.reply(ev, [text(action === 'chat_add' ? 'Đề xuất này đã hết hạn. Tag mình lại để xem lại nhé.' : 'OK.')]);
      }
      if (action === 'chat_skip') return this.reply(ev, [text('OK, không lưu.')]);
      return this.saveSuggestion(ev, family, s.doc);
    }
    if (action === 'gomi_mode' && family.status === 'active') return this.startGomiMode(ev, family);
    if (action === 'grocery_mode' && family.status === 'active') return this.startGroceryMode(ev, family);
    if (action === 'region_cancel') {
      return this.reply(ev, [text('Ok, chưa đổi khu vực. Gõ: khu vực <tên thành phố> (vd: khu vực Yokohama), hoặc gửi vị trí.', this.regionQuick())]);
    }
    if (action === 'region_set' && family.status === 'active') return this.applyRegion(ev, family, params);
    if (action === 'read_last' && family.status === 'active') {
      const last = this.lastPages.get(family.line_chat_id);
      if (!last || Date.now() - last.at > LAST_PAGES_TTL_MS) {
        return this.reply(ev, [text('Ảnh đã hết hạn lưu tạm (10 phút). Bạn gửi lại ảnh giấy nhé.')]);
      }
      this.lastPages.delete(family.line_chat_id);
      return this.processBatch({ chatId: family.line_chat_id, familyId: family.family_id, pages: last.pages, replyToken: ev.replyToken, userId, mode: 'read' });
    }
    if (action === 'fb') {
      const doc = await this.repo.getDocument(family.family_id, params.get('doc') || '');
      const v = params.get('v');
      if (!doc || (v !== 'up' && v !== 'down')) return;
      doc.feedback = v;
      await this.repo.saveDocument(doc);
      if (v === 'up') return this.reply(ev, [text('Cảm ơn bạn! 🙏')]);
      const edit = liffUrl(this.cfg, { doc: doc.id });
      return this.reply(ev, [text(
        'Cảm ơn đã báo sai 🙏 Bạn có thể sửa ngày/việc cần làm trong trang gia đình' + (edit ? `:\n${edit}` : '.') +
          '\nMẹo: chụp thẳng, đủ sáng, không bị cắt mép giấy sẽ giúp đọc chính xác hơn.',
      )]);
    }
  }

  private async withinBudget(): Promise<boolean> {
    const usage = await this.repo.getUsage(jstMonth(this.now()));
    return usage.cost_usd < this.cfg.monthlyBudgetUsd;
  }

  /** Gate shared by intake and processing. Returns an error message or null. */
  private async intakeBlocker(family: Family): Promise<string | null> {
    if (family.status === 'pending_terms' || family.status === 'pending_invite') {
      return '⚠️ Gia đình chưa kích hoạt. Bấm "Đồng ý" điều khoản và gửi mã mời (ví dụ: BETA2026) trước nhé.';
    }
    if (family.status !== 'active') return '⏸️ Tài khoản gia đình đang tạm dừng. Vui lòng liên hệ quản trị viên.';
    if (family.quota_used >= family.quota_limit) {
      return `⚠️ Gia đình đã dùng hết ${family.quota_limit} giấy của tháng này. Hạn mức sẽ làm mới vào ngày 1 tháng sau.`;
    }
    if (!(await this.withinBudget())) return '⚠️ Hệ thống tạm dừng đọc giấy do đã hết ngân sách Beta tháng này. Xin lỗi gia đình!';
    return null;
  }

  private async onMedia(ev: LineEvent, family: Family, userId?: string) {
    const msg = ev.message;
    const translating = (this.translateUntil.get(family.line_chat_id) || 0) > Date.now();
    const gomi = !translating && this.gomiActive(family);
    const grocery = !translating && !gomi && this.groceryActive(family);
    const blocker = translating ? await this.translateBlocker(family) : gomi || grocery ? await this.gomiBlocker(family) : await this.intakeBlocker(family);
    if (blocker) {
      // In groups, don't nag on every photo of a pending family — only active/suspended/quota cases.
      if (family.chat_type === 'user' || family.status !== 'pending_terms') await this.reply(ev, [text(blocker)]);
      return;
    }
    if ((gomi || grocery) && msg.type === 'file') return this.reply(ev, [text('Chế độ này chỉ nhận ảnh. Bạn chụp rồi gửi lại nhé.')]);
    if (msg.type === 'file' && !/\.pdf$/i.test(msg.fileName || '')) {
      return this.reply(ev, [text('Hiện mình chỉ đọc được ảnh và file PDF.')]);
    }
    if (msg.contentProvider && msg.contentProvider.type !== 'line') return;

    let content: { data: Buffer; contentType: string; hint?: string };
    try {
      content = await this.line.getContent(msg.id);
    } catch (err) {
      await this.services.logError(family.family_id, 'CONTENT_DOWNLOAD', String((err as Error).message));
      return this.reply(ev, [text('⚠️ Không tải được ảnh từ LINE. Bạn gửi lại giúp mình nhé.')]);
    }
    const mediaType = msg.type === 'file' ? 'application/pdf' : content.contentType;
    if (mediaType === 'application/pdf' && pdfPageCount(content.data) > MAX_PDF_PAGES) {
      return this.reply(ev, [text(`⚠️ PDF dài quá ${MAX_PDF_PAGES} trang. Bạn gửi riêng các trang cần đọc nhé.`)]);
    }
    if (mediaType === 'application/pdf' ? content.data.length > MAX_PDF_BYTES : content.data.length > MAX_IMAGE_BYTES) {
      return this.reply(ev, [text('⚠️ File quá lớn. Bạn chụp lại hoặc gửi file nhỏ hơn nhé.')]);
    }
    if (mediaType !== 'application/pdf' && !(SUPPORTED_IMAGE_TYPES as readonly string[]).includes(mediaType)) {
      return this.reply(ev, [text('⚠️ Định dạng ảnh không hỗ trợ. Hãy gửi ảnh JPG/PNG.')]);
    }

    await this.line.showLoading(family.line_chat_id, 30);
    const page: Page = { data: content.data, mediaType, hint: content.hint };
    const res = this.aggregator.add({
      mode: translating ? 'translate' : gomi ? 'gomi' : grocery ? 'grocery' : 'read',
      chatId: family.line_chat_id,
      familyId: family.family_id,
      page,
      replyToken: ev.replyToken,
      userId,
      imageSet: msg.imageSet,
    });
    if (res.dropped === 1) {
      await this.services.logError(family.family_id, 'TOO_MANY_PAGES', `Bỏ trang vượt quá ${this.cfg.maxPagesPerDoc}`);
    }
    // A PDF is a complete document on its own; one photo of an item is one question (no 15s wait).
    if (mediaType === 'application/pdf' || gomi || grocery) await this.aggregator.flush(family.line_chat_id);
  }

  private async send(batch: PageBatch, messages: LineMessage[]) {
    if (batch.replyToken && (await this.line.reply(batch.replyToken, messages))) return;
    // Reply token expired (slow extraction) — fall back to push, which counts against the monthly free quota.
    const usage = await this.repo.getUsage(jstMonth(this.now()));
    if (usage.push_messages >= this.cfg.pushLimit) {
      await this.services.logError(batch.familyId, 'PUSH_QUOTA', 'Không gửi được kết quả: hết quota push');
      return;
    }
    if (await this.line.push(batch.chatId, messages)) await this.recordUsage(jstMonth(this.now()), { push_messages: 1 });
  }

  private duplicateMessage(doc: ExtractedDocument, added: number): LineMessage {
    const when = new Date(Date.parse(doc.created_at) + 9 * 3600_000).toISOString();
    const stamp = `${when.slice(11, 16)} ngày ${when.slice(8, 10)}/${when.slice(5, 7)}`;
    const detail = liffUrl(this.cfg, { doc: doc.id });
    return text(
      `📌 Giấy này đã được đọc lúc ${stamp}:\n「${doc.title_vi}」\n\n` +
        (added
          ? `Đã bổ sung ${added} mục mới vào giấy cũ và lịch.`
          : 'Không thêm lại vào lịch và không tính vào hạn mức.') +
        (detail ? `\n\nXem lại chi tiết: ${detail}` : ''),
    );
  }

  /** Extract one (possibly multi-page) document and answer in the chat. */
  /**
   * Shared pipeline for LINE photos and in-app uploads: gates (status/quota/budget),
   * dedupe, Claude extraction, storage, quota + cost accounting.
   */
  async ingest(familyId: string, rawPages: Page[]): Promise<IngestResult> {
    const now = this.now();
    const family = await this.repo.getFamily(familyId);
    if (!family) return { kind: 'blocked', message: 'Không tìm thấy gia đình.' };
    rollQuotaMonth(family, now);
    const blocker = await this.intakeBlocker(family);
    if (blocker) return { kind: 'blocked', message: blocker };

    const month = jstMonth(now);

    // Layer 1: identical photos (forwarded / sent twice) — answer from storage, no Claude call, no quota.
    const seen = new Set<string>();
    const pages = rawPages.filter(p => {
      const h = pageHash(p.data);
      if (seen.has(h)) return false;
      seen.add(h);
      return true;
    });
    const hashes = [...seen];
    const existingDocs = await this.repo.listDocuments(family.family_id);
    const exact = findExactDuplicate(hashes, existingDocs);
    if (exact) return { kind: 'duplicate', family, doc: exact, added: 0 };

    let outcome;
    try {
      outcome = await this.deps.extractor.extract(pages, { today: jstDate(now) });
    } catch (err) {
      if (err instanceof ExtractionError) {
        const cost = err.runs.reduce((s, r) => s + r.cost_usd, 0);
        if (cost) await this.recordUsage(month, { cost_usd: cost });
        await this.services.logError(family.family_id, `EXTRACT_${err.code.toUpperCase()}`, err.message);
        return { kind: 'error', message: '😥 Mình chưa đọc được giấy này. Bạn thử chụp lại thẳng, đủ sáng, rõ chữ rồi gửi lại nhé.' };
      }
      await this.services.logError(family.family_id, 'EXTRACT_UNKNOWN', String((err as Error)?.message || err));
      return { kind: 'error', message: '😥 Có lỗi khi đọc giấy. Bạn thử lại sau ít phút nhé.' };
    }

    const doc = toDocument(outcome, { familyId: family.family_id, pages: pages.length, now, retentionDays: this.cfg.retentionDays });
    doc.source_hashes = hashes;

    // Layer 2: same paper, different photo — merge anything new into the stored document, no quota.
    const same = findSameDocument(doc, existingDocs, now);
    if (same) {
      const added = mergeInto(same, doc);
      await this.repo.saveDocument(same);
      await this.recordUsage(month, { cost_usd: doc.token_usage?.estimated_cost_usd || 0, pages: pages.length });
      return { kind: 'duplicate', family, doc: same, added };
    }

    await this.repo.addDocument(doc);
    family.quota_used += 1;
    family.last_active = now.toISOString();
    await this.repo.saveFamily(family);
    await this.recordUsage(month, {
      cost_usd: doc.token_usage?.estimated_cost_usd || 0,
      docs: 1,
      pages: pages.length,
      sonnet_docs: doc.model_used === SONNET_MODEL ? 1 : 0,
    });
    return { kind: 'new', family, doc, isFirstDoc: existingDocs.length === 0 };
  }

  private async startTranslateMode(ev: LineEvent, family: Family) {
    this.translateUntil.set(family.line_chat_id, Date.now() + TRANSLATE_MODE_MS);
    return this.reply(ev, [text(
      '🌐 Chế độ CHỈ DỊCH: gửi ảnh giấy (1–6 trang) trong 5 phút tới.\nMình sẽ dịch từng dòng Nhật → Việt. Không lưu, không thêm vào lịch, không tính hạn mức.',
      [{ label: '📷 Chụp giấy', camera: true }, { label: '🖼️ Chọn ảnh', cameraRoll: true }, { label: 'Hủy', text: 'hủy' }],
    )]);
  }

  /** Translation shares the monthly budget but not the paper quota. */
  private async translateBlocker(family: Family): Promise<string | null> {
    if (family.status !== 'active') return '⚠️ Gia đình chưa kích hoạt hoặc đang tạm dừng.';
    if (!(await this.withinBudget())) return '⚠️ Hệ thống tạm dừng do đã hết ngân sách Beta tháng này. Xin lỗi gia đình!';
    return null;
  }

  private async translateText(ev: LineEvent, family: Family, content: string) {
    const blocker = await this.translateBlocker(family);
    if (blocker) return this.reply(ev, [text(blocker)]);
    try {
      const { result, cost_usd } = await this.translator.translate([], content.slice(0, 3000));
      await this.recordUsage(jstMonth(this.now()), { cost_usd });
      return this.reply(ev, formatTranslation(result, [{ label: '☰ Menu', text: 'menu' }]));
    } catch (err) {
      await this.services.logError(family.family_id, 'TRANSLATE', String((err as Error).message || err));
      return this.reply(ev, [text('😥 Chưa dịch được. Bạn thử lại sau ít phút nhé.')]);
    }
  }

  /** LINE "dịch" mode: translate the batch, keep pages in RAM briefly for a one-tap full read. */
  private async translateBatch(batch: PageBatch) {
    this.translateUntil.delete(batch.chatId); // one-shot
    const family = await this.repo.getFamily(batch.familyId);
    if (!family) return;
    const blocker = await this.translateBlocker(family);
    if (blocker) return this.send(batch, [text(blocker)]);
    const seen = new Set<string>();
    const pages = batch.pages.filter(p => !seen.has(pageHash(p.data)) && seen.add(pageHash(p.data)));
    try {
      const { result, cost_usd } = await this.translator.translate(pages);
      await this.recordUsage(jstMonth(this.now()), { cost_usd, pages: pages.length });
      this.lastPages.set(batch.chatId, { pages, at: Date.now() });
      setTimeout(() => {
        const last = this.lastPages.get(batch.chatId);
        if (last && Date.now() - last.at >= LAST_PAGES_TTL_MS) this.lastPages.delete(batch.chatId);
      }, LAST_PAGES_TTL_MS + 1000).unref?.();
      return this.send(batch, formatTranslation(result, [
        { label: '📋 Đọc & thêm lịch', data: 'action=read_last', text: '📋 Đọc & thêm vào lịch' },
        { label: '🌐 Dịch tiếp', data: 'action=translate_mode', text: 'dịch' },
        { label: '☰ Menu', text: 'menu' },
      ]));
    } catch (err) {
      await this.services.logError(family.family_id, 'TRANSLATE', String((err as Error).message || err));
      return this.send(batch, [text('😥 Chưa dịch được. Bạn thử chụp lại thẳng, đủ sáng, rõ chữ rồi gõ "dịch" và gửi lại nhé.')]);
    }
  }

  /** LINE path: ingest a batch from the chat and answer there. */
  async processBatch(batch: PageBatch) {
    if (batch.mode === 'translate') return this.translateBatch(batch);
    if (batch.mode === 'gomi') return this.gomiBatch(batch);
    if (batch.mode === 'grocery') return this.groceryBatch(batch);
    const r = await this.ingest(batch.familyId, batch.pages);
    if (r.kind === 'blocked' || r.kind === 'error') return this.send(batch, [text(r.message)]);
    if (r.kind === 'duplicate') return this.send(batch, [this.duplicateMessage(r.doc, r.added)]);

    const { doc, family } = r;
    const quick: QuickItem[] = [
      { label: '👍 Đúng', data: `action=fb&doc=${doc.id}&v=up`, text: '👍 Đúng' },
      { label: '👎 Sai', data: `action=fb&doc=${doc.id}&v=down`, text: '👎 Có chỗ sai' },
    ];
    const detail = liffUrl(this.cfg, { doc: doc.id });
    if (detail) quick.push({ label: '✏️ Sửa / chi tiết', uri: detail });
    quick.push({ label: '📅 Link lịch', data: 'action=calendar', text: 'Lịch' });
    quick.push({ label: '📷 Giấy khác', camera: true }, { label: '☰ Menu', text: 'menu' });

    // Quick replies only render on the last message of a reply.
    const body = formatDocumentReply(doc);
    const messages = r.isFirstDoc && (doc.events.length || doc.actions.some(a => a.deadline))
      ? [text(body), { ...this.calendarMessage(family), quickReply: text('', quick).quickReply }]
      : [text(body, quick)];
    await this.send(batch, messages);
  }

  // ---------- waste sorting (rác) + region ----------

  private gomiActive(family: Family) {
    return (this.gomiUntil.get(family.line_chat_id) || 0) > Date.now();
  }

  /** Lookups share the monthly Claude budget but have their own (cheap) counter, not the paper quota. */
  private async gomiBlocker(family: Family): Promise<string | null> {
    if (family.status !== 'active') return '⚠️ Gia đình chưa kích hoạt hoặc đang tạm dừng.';
    if ((family.lookup_used || 0) >= this.cfg.lookupQuota) {
      return `⚠️ Gia đình đã hỏi hết ${this.cfg.lookupQuota} lượt tra cứu (rác, nhãn sản phẩm) của tháng này (tính riêng với giấy tờ). Lượt hỏi làm mới vào ngày 1 tháng sau.`;
    }
    if (!(await this.withinBudget())) return '⚠️ Hệ thống tạm dừng do đã hết ngân sách Beta tháng này. Xin lỗi gia đình!';
    return null;
  }

  private regionQuick(withLocation = true): QuickItem[] {
    return [...(withLocation ? [{ label: '📍 Gửi vị trí', location: true }] : []), { label: '☰ Menu', text: 'menu' }];
  }

  private regionPrompt(): LineMessage {
    return text(
      '📍 Mình cần biết bạn ở đâu để tra đúng quy định rác của thành phố.\n\n' +
        '• Bấm "Gửi vị trí" bên dưới rồi chọn nơi bạn ở (mình chỉ lưu tên thành phố và khu, không lưu tọa độ hay số nhà), hoặc\n' +
        '• Gõ: khu vực <tên thành phố>, ví dụ: khu vực Yokohama / khu vực 荒川区\n\n' +
        'Xong thì hỏi lại món đồ nhé.',
      this.regionQuick(),
    );
  }

  private scheduleFor(family: Family) {
    const book = this.gomi.schedule;
    if (!book || !family.region) return { rows: [], ambiguous: false };
    return areaRows(book.rows(family.region.city_code), family.region.chome_label);
  }

  private async gomiCalendar(ev: LineEvent, family: Family) {
    if (family.status !== 'active') return;
    if (!family.region) return this.reply(ev, [this.regionPrompt()]);
    const { rows, ambiguous } = this.scheduleFor(family);
    if (!rows.length) {
      return this.reply(ev, [text(
        ambiguous
          ? '📅 Lịch đổ rác khác nhau theo từng 丁目. Gõ "khu vực" kèm số 丁目 (vd: khu vực 荒川区 西日暮里2丁目) để mình lấy đúng lịch.'
          : `📅 Mình chưa có lịch đổ rác của ${describeRegion(family.region)}. Bạn vẫn hỏi từng món được: gõ "rác".`,
        this.regionQuick(false),
      )]);
    }
    return this.reply(ev, [text(
      `🗑️ Lịch đổ rác — ${describeRegion(family.region)}\n` + calendarPageUrl(this.cfg, family) + '\n\n' +
        'Mở link → kéo xuống thẻ "Lịch đổ rác" → bấm thêm vào lịch iPhone / Google. App lịch tự nhắc 20:00 tối hôm trước (không tốn tin nhắn LINE).\n🔒 Link riêng của gia đình, đừng chia sẻ ra ngoài.',
      this.regionQuick(false),
    )]);
  }

  private async startGomiMode(ev: LineEvent, family: Family) {
    this.groceryUntil.delete(family.line_chat_id);
    this.gomiUntil.set(family.line_chat_id, Date.now() + GOMI_MODE_MS);
    const where = family.region ? `📍 Khu vực: ${describeRegion(family.region)}` : '📍 Chưa đặt khu vực — gõ "khu vực" hoặc gửi vị trí để tra theo thành phố.';
    return this.reply(ev, [text(
      '🗑️ PHÂN LOẠI RÁC: chụp ảnh món đồ, hoặc gõ tên (vd: pin sạc, tủ lạnh, chai nhựa) trong 5 phút tới. Hỏi được nhiều món liên tiếp.\n' + where,
      [{ label: '📷 Chụp đồ', camera: true }, { label: '🖼️ Chọn ảnh', cameraRoll: true }, ...(family.region ? [] : [{ label: '📍 Gửi vị trí', location: true }]), { label: 'Hủy', text: 'hủy' }],
    )]);
  }

  /** One question → answer. Never throws; always returns something to say. */
  private async lookupGomi(family: Family, input: GomiInput): Promise<LineMessage[]> {
    const blocker = await this.gomiBlocker(family);
    if (blocker) return [text(blocker)];
    const now = this.now();
    try {
      const a = await answerGomi(input, family.region ? { city_code: family.region.city_code, chome_label: family.region.chome_label } : undefined, { ...this.gomi, repo: this.repo, now: () => now });
      if (a.cost_usd) await this.recordUsage(jstMonth(now), { cost_usd: a.cost_usd });
      if (a.cost_usd && a.outcome !== 'no_region') { // an answer was given: count it (free typed lookups and "where do you live?" prompts don't count)
        family.lookup_used = (family.lookup_used || 0) + 1;
        family.lookup_month = jstMonth(now);
        family.last_active = now.toISOString();
        await this.repo.saveFamily(family);
      }
      this.gomiUntil.set(family.line_chat_id, Date.now() + GOMI_MODE_MS);
      return a.outcome === 'no_region' ? [this.regionPrompt()] : a.messages;
    } catch (err) {
      await this.services.logError(family.family_id, 'GOMI_LOOKUP', String((err as Error)?.message || err));
      return [text('😥 Chưa tra được món này. Bạn thử lại sau ít phút, hoặc gõ tên món bằng chữ nhé.')];
    }
  }

  private async gomiText(ev: LineEvent, family: Family, item: string) {
    if (family.status !== 'active') return;
    return this.reply(ev, await this.lookupGomi(family, { text: item.slice(0, 200) }));
  }

  private async gomiBatch(batch: PageBatch) {
    const family = await this.repo.getFamily(batch.familyId);
    if (!family) return;
    rollQuotaMonth(family, this.now());
    return this.send(batch, await this.lookupGomi(family, { pages: batch.pages.slice(0, 3) }));
  }

  private async regionCommand(ev: LineEvent, family: Family, arg: string) {
    if (family.status !== 'active') return;
    if (!arg) {
      return this.reply(ev, [text(
        (family.region ? `📍 Khu vực hiện tại: ${describeRegion(family.region)}\n\n` : '📍 Chưa đặt khu vực.\n\n') +
          'Đổi/đặt: bấm "Gửi vị trí" (mình chỉ lưu tên thành phố + khu, không lưu tọa độ/số nhà) hoặc gõ: khu vực <tên thành phố>.\n' +
          (this.cities.length ? `Đang có dữ liệu riêng: ${this.cities.map(c => c.name_jp).join(', ')}. Thành phố khác vẫn hỏi được theo quy tắc chung.` : ''),
        this.regionQuick(),
      )]);
    }
    const hits = findCities(this.cities, arg);
    if (hits.length === 1) return this.setRegion(ev, family, hits[0], arg, chomeAfterCity(hits[0], arg), 'text');
    if (hits.length > 1) {
      return this.reply(ev, [text(
        `Bạn ở thành phố nào?`,
        hits.slice(0, 8).map(c => ({ label: c.name_jp, data: new URLSearchParams({ action: 'region_set', c: c.code, v: 'text', ...(chomeAfterCity(c, arg) ? { t: chomeAfterCity(c, arg)! } : {}) }).toString(), text: c.name_jp })),
      )]);
    }
    return this.offerUnsupported(ev, arg.slice(0, 30), undefined, 'text');
  }

  /** The city isn't in data/cities.json: let the family opt into generic answers (explicit choice, so typos don't become regions). */
  private offerUnsupported(ev: LineEvent, name: string, chome: string | undefined, via: FamilyRegion['via']) {
    return this.reply(ev, [text(
      `Mình chưa có dữ liệu riêng cho 「${name}」. Bạn vẫn hỏi rác được: mình trả lời theo quy tắc chung (tivi/tủ lạnh/pin… luôn có cảnh báo đúng luật) và ghi rõ "chưa chắc, kiểm tra lại quy định của thành phố".`,
      [
        { label: '✅ Dùng quy tắc chung', data: new URLSearchParams({ action: 'region_set', c: 'unsupported', n: name, ...(chome ? { t: chome } : {}), v: via }).toString(), text: 'Dùng quy tắc chung' },
        { label: 'Không', data: 'action=region_cancel', text: 'Không' },
      ],
    )]);
  }

  private async applyRegion(ev: LineEvent, family: Family, params: URLSearchParams) {
    const code = params.get('c') || '';
    const via = params.get('v') === 'location' ? 'location' : 'text';
    const chome = (params.get('t') || '').slice(0, 30) || undefined;
    if (code === 'unsupported') {
      const name = (params.get('n') || '').slice(0, 30);
      if (!name) return;
      return this.setRegion(ev, family, null, name, chome, via);
    }
    const city = this.cities.find(c => c.code === code);
    if (!city) return;
    return this.setRegion(ev, family, city, city.name_jp, chome, via);
  }

  private async setRegion(ev: LineEvent, family: Family, city: City | null, name: string, chome: string | undefined, via: FamilyRegion['via']) {
    family.region = regionFor(city, name, chome, via, this.now());
    await this.repo.saveFamily(family);
    // Demand signal for which cities to add next (name only, no user).
    if (!city) await this.repo.logUnknownItem('region', name, '', this.now());
    const rows = city ? this.gomi.dictionary.rows(city.code).length : 0;
    const sched = this.scheduleFor(family);
    return this.reply(ev, [text(
      `✅ Đã đặt khu vực: ${describeRegion(family.region)}\n` +
        (rows
          ? `Dữ liệu phân loại rác của thành phố: ${rows} mục.`
          : 'Thành phố này chưa có dữ liệu riêng: mình trả lời theo quy tắc chung và ghi rõ "chưa chắc".') +
        (sched.rows.length ? '\n📅 Có lịch đổ rác của khu bạn — gõ "lịch rác" để thêm vào lịch điện thoại (nhắc 20:00 tối hôm trước).' : '') +
        (sched.ambiguous ? '\n📅 Lịch đổ rác khác nhau theo từng 丁目: gõ "khu vực" kèm số 丁目 (vd: khu vực 荒川区 西日暮里2丁目) để có lịch đúng.' : '') +
        '\n🔒 Chỉ lưu tên thành phố và khu (町丁目), không lưu tọa độ hay số nhà. Đổi: gõ "khu vực <tên>". Xóa: "xóa dữ liệu".\n\nHỏi thử: gõ "rác" rồi gửi ảnh hoặc tên món.',
      [{ label: '🗑️ Hỏi rác', data: 'action=gomi_mode', text: 'rác' }, { label: '☰ Menu', text: 'menu' }],
    )]);
  }

  /** LINE location message → suggest the city (and town) for the family to confirm. Coordinates are never stored. */
  private async onLocation(ev: LineEvent, family: Family) {
    if (family.status !== 'active') return;
    const { address = '', latitude, longitude } = ev.message || {};
    let city: City | null = null;
    let chome: string | undefined;
    const fromAddress = cityFromAddress(this.cities, String(address));
    if (fromAddress) ({ city, chome_label: chome } = fromAddress);
    let name = city?.name_jp ?? cityNameFromAddress(String(address));

    if (!name && this.deps.geocoder && typeof latitude === 'number' && typeof longitude === 'number') {
      const g = await this.deps.geocoder(latitude, longitude);
      if (g) {
        city = cityByMuniCd(this.cities, g.muniCd) ?? null;
        name = city?.name_jp;
        chome = g.town ? chomeFromTown(g.town) : undefined;
      }
    }
    if (!name) {
      return this.reply(ev, [text('Mình chưa đọc được thành phố từ vị trí này. Bạn gõ: khu vực <tên thành phố> (vd: khu vực Yokohama) nhé.', this.regionQuick(false))]);
    }
    if (!city) return this.offerUnsupported(ev, name, chome, 'location');
    return this.reply(ev, [text(
      `📍 Có phải bạn ở ${describeRegion(regionFor(city, name, chome, 'location', this.now()))}?\n(Mình chỉ giữ tên thành phố và khu, bỏ tọa độ và số nhà.)`,
      [
        { label: '✅ Đúng', data: new URLSearchParams({ action: 'region_set', c: city.code, v: 'location', ...(chome ? { t: chome } : {}) }).toString(), text: 'Đúng' },
        { label: 'Không phải', data: 'action=region_cancel', text: 'Không phải' },
      ],
    )]);
  }

  // ---------- grocery (đi chợ) ----------

  private groceryActive(family: Family) {
    return (this.groceryUntil.get(family.line_chat_id) || 0) > Date.now();
  }

  private async startGroceryMode(ev: LineEvent, family: Family) {
    if (family.status !== 'active') return;
    this.gomiUntil.delete(family.line_chat_id);
    this.groceryUntil.set(family.line_chat_id, Date.now() + GOMI_MODE_MS);
    return this.reply(ev, [text(
      '🛒 ĐI CHỢ NHẬT (5 phút tới):\n• Chụp NHÃN sản phẩm → đọc nhãn, hạn dùng, cách bảo quản.\n• Gõ tên MÓN (vd: phở bò, bún bò và canh chua) → danh sách đồ cần mua + nơi mua.\n• Gõ "thay rau răm" → đồ thay thế.\n• Gõ tên nguyên liệu → tên tiếng Nhật & nơi bán.',
      [{ label: '📷 Chụp nhãn', camera: true }, { label: '🖼️ Chọn ảnh', cameraRoll: true }, { label: 'Hủy', text: 'hủy' }],
    )]);
  }

  /** Typed questions are answered from the tables: no model, no quota. */
  private async groceryText(ev: LineEvent, family: Family, input: string) {
    if (family.status !== 'active') return;
    this.groceryUntil.set(family.line_chat_id, Date.now() + GOMI_MODE_MS);
    const a = await answerGrocery({ text: input }, { data: this.grocery.data, repo: this.repo, now: this.now });
    return this.reply(ev, a.messages);
  }

  /** A label photo: Claude transcribes it; counts as one lookup. */
  private async groceryBatch(batch: PageBatch) {
    const family = await this.repo.getFamily(batch.familyId);
    if (!family) return;
    rollQuotaMonth(family, this.now());
    const blocker = await this.gomiBlocker(family);
    if (blocker) return this.send(batch, [text(blocker)]);
    const now = this.now();
    try {
      const a = await answerGrocery({ pages: batch.pages.slice(0, 3) }, { data: this.grocery.data, recognizer: this.grocery.recognizer, repo: this.repo, now: () => now });
      if (a.cost_usd) {
        await this.recordUsage(jstMonth(now), { cost_usd: a.cost_usd });
        family.lookup_used = (family.lookup_used || 0) + 1;
        family.lookup_month = jstMonth(now);
        family.last_active = now.toISOString();
        await this.repo.saveFamily(family);
      }
      this.groceryUntil.set(batch.chatId, Date.now() + GOMI_MODE_MS);
      return this.send(batch, a.messages);
    } catch (err) {
      await this.services.logError(family.family_id, 'GROCERY_LABEL', String((err as Error)?.message || err));
      return this.send(batch, [text('😥 Chưa đọc được nhãn này. Bạn thử chụp lại gần hơn, đủ sáng, rõ cả mặt sau (chỗ ghi thành phần và hạn dùng) nhé.')]);
    }
  }
}
