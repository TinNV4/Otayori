import crypto from 'crypto';
import express, { Response } from 'express';
import { AppConfig } from './config.ts';
import { Repo } from './db/repo.ts';
import { Bot, BotDeps } from './bot.ts';
import { lineText } from './outing/report.ts';
import { Extractor, MAX_IMAGE_BYTES, MAX_PDF_BYTES, MAX_PDF_PAGES, Page, pdfPageCount, SUPPORTED_IMAGE_TYPES } from './extract.ts';
import { Composer } from './renraku.ts';
import { MockTranslator, TranslationError, Translator } from './translate.ts';
import { ChatAnalyzer } from './chat.ts';
import { LineApi, RecordingLineApi, verifyLineSignature } from './line.ts';
import { AuthedRequest, authMiddleware, IdTokenVerifier, requireAdmin } from './auth.ts';
import { generateIcsCalendar } from './ics.ts';
import { generateGomiIcs } from './lens/gomi/gomiIcs.ts';
import { areaRows } from './lens/gomi/schedule.ts';
import { calendarLinks, renderCalendarPage } from './calendarPage.ts';
import { calendarPageUrl, icsUrl, makeInvite, normalizeCode, rollQuotaMonth } from './service.ts';
import { isValidHm, isValidIsoDate, jstDate, jstMonth } from './time.ts';
import { AdminMetrics, DOC_TYPES, DocType, ExtractedDocument, Family, MeResponse } from '../types/index.ts';
import { text } from './line.ts';
import { PolicyAnalyzer } from './policy/analyzer.ts';
import { PageFetcher } from './policy/fetch.ts';
import { validateProfileInput } from './policy/service.ts';
import { SEVERITY_ICON, Severity } from '../types/policy.ts';

export interface AppDeps {
  cfg: AppConfig;
  repo: Repo;
  line: LineApi;
  extractor: Extractor;
  composer: Composer;
  translator?: Translator;
  chatAnalyzer?: ChatAnalyzer;
  policyAnalyzer?: PolicyAnalyzer;
  policyFetchPage?: PageFetcher;
  verifyIdToken: IdTokenVerifier | null;
  gomi?: BotDeps['gomi'];
  cities?: BotDeps['cities'];
  grocery?: BotDeps['grocery'];
  geocoder?: BotDeps['geocoder'];
  outing?: BotDeps['outing'];
  prefsParser?: BotDeps['prefsParser'];
}

/** Client-safe family view: no LINE ids, plus derived links. */
function publicFamily(cfg: AppConfig, f: Family) {
  const { member_user_ids, line_chat_id, pending_delete_until, ...rest } = f;
  return { ...rest, members_count: f.members_count ?? member_user_ids.length, ics_url: icsUrl(cfg, f), calendar_page_url: calendarPageUrl(cfg, f) };
}

/** Admin view: metadata only. */
function adminFamily(f: Family) {
  const { member_user_ids, line_chat_id, ics_token, pending_delete_until, ...rest } = f;
  return { ...rest, ics_token: '', members_count: f.members_count ?? member_user_ids.length };
}

function safeEqual(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function createApp(deps: AppDeps) {
  const { cfg, repo, line } = deps;
  const translator = deps.translator || new MockTranslator();
  const bot = new Bot({ repo, line, extractor: deps.extractor, composer: deps.composer, translator, chatAnalyzer: deps.chatAnalyzer, policyAnalyzer: deps.policyAnalyzer, policyFetchPage: deps.policyFetchPage, cfg, gomi: deps.gomi, cities: deps.cities, geocoder: deps.geocoder, grocery: deps.grocery, outing: deps.outing, prefsParser: deps.prefsParser });
  const services = bot.services;
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
  app.set('trust proxy', true);

  // ---------- Health ----------
  // Cloud Run reserves paths ending in "z" (e.g. /healthz), so expose /health.
  app.get('/health', (_req, res) => res.json({ ok: true }));

  /** Waste-collection feed for the family's area, or null when there is no region / no schedule data for it. */
  const gomiFeed = (family: Family): string | null => {
    const book = deps.gomi?.schedule;
    if (!book || !family.region) return null;
    const { rows } = areaRows(book.rows(family.region.city_code), family.region.chome_label);
    if (!rows.length) return null;
    return generateGomiIcs(family.region, rows, book.suspensions(family.region.city_code), jstDate());
  };

  // ---------- ICS feed (secret token in URL) ----------
  app.get('/ics/:file', async (req, res) => {
    const isGomi = /\.gomi\.ics$/.test(req.params.file);
    const token = req.params.file.replace(/(\.gomi)?\.ics$/, '');
    const family = token.length >= 16 ? await repo.getFamilyByIcsToken(token) : null;
    if (!family || family.status === 'left') {
      res.status(404).type('text/plain').send('Calendar not found.');
      return;
    }
    if (isGomi) {
      const feed = gomiFeed(family);
      if (!feed) {
        res.status(404).type('text/plain').send('No waste schedule for this family yet.');
        return;
      }
      res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('Content-Disposition', 'inline; filename="lich-do-rac.ics"');
      res.send(feed);
      return;
    }
    const docs = await repo.listDocuments(family.family_id);
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('Content-Disposition', 'inline; filename="giaytonhat.ics"');
    res.send(generateIcsCalendar(family, docs));
  });

  // ---------- "Add to calendar" page (what the bot links to) ----------
  app.get('/cal/:token', async (req, res) => {
    const token = req.params.token;
    const family = token.length >= 16 ? await repo.getFamilyByIcsToken(token) : null;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (!family || family.status === 'left') {
      res.status(404).type('text/plain; charset=utf-8').send('Link lịch không tồn tại hoặc đã được đổi. Gõ "lịch" trong LINE để lấy link mới.');
      return;
    }
    const docs = await repo.listDocuments(family.family_id);
    const gomiLinks = gomiFeed(family) ? calendarLinks(cfg.publicBaseUrl, token, '.gomi.ics') : undefined;
    res.type('html').send(renderCalendarPage(family, docs, calendarLinks(cfg.publicBaseUrl, token), req.headers['user-agent'], gomiLinks));
  });

  // ---------- LINE webhook ----------
  app.post('/api/line/webhook', express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
    const raw = req.body as Buffer;
    const sig = req.headers['x-line-signature'] as string | undefined;
    const unsignedDevOk = cfg.devMode && !cfg.lineChannelSecret;
    if (!unsignedDevOk && !verifyLineSignature(cfg.lineChannelSecret, raw, sig)) {
      res.status(401).json({ error: 'invalid signature' });
      return;
    }
    let body: { events?: unknown[] };
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      res.status(400).json({ error: 'bad json' });
      return;
    }
    // Ack immediately (LINE retries on slow responses); processing continues in the background.
    // Cloud Run must run with --no-cpu-throttling for this.
    res.status(200).json({ ok: true });
    void bot.handleWebhook(body as { events?: unknown[] });
  });

  // ---------- Scheduled housekeeping (Cloud Scheduler) ----------
  app.post('/tasks/cleanup', async (req, res) => {
    if (!cfg.cronSecret || !safeEqual(req.headers['x-cron-secret'], cfg.cronSecret)) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    res.json(await services.runCleanup());
  });

  app.post('/tasks/digest', async (req, res) => {
    if (!cfg.cronSecret || !safeEqual(req.headers['x-cron-secret'], cfg.cronSecret)) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    res.json(await bot.sendDailyDigests());
  });

  /** Friday 17:05 JST: weekend outing ideas (no-op while the admin switch is off). */
  app.post('/tasks/outing', async (req, res) => {
    if (!cfg.cronSecret || !safeEqual(req.headers['x-cron-secret'], cfg.cronSecret)) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    res.json(await bot.sendWeeklyOutings());
  });

  /** Daily: read official sources → AI drafts for admin review, send approved 🔴 items, remind visa expiry. */
  app.post('/tasks/policy', async (req, res) => {
    if (!cfg.cronSecret || req.headers['x-cron-secret'] !== cfg.cronSecret) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    res.json(await bot.policy.runDaily());
  });

  // Public: lets the SPA decide between LIFF login and dev auth.
  app.get('/api/config', (_req, res) => res.json({ liff_id: cfg.liffId, dev_mode: cfg.devMode }));

  // ---------- Authenticated LIFF API ----------
  const api = express.Router();
  // Photos uploaded from the LIFF app need a bigger body; everything else stays small.
  const smallJson = express.json({ limit: cfg.devMode ? '15mb' : '100kb' });
  const uploadJson = express.json({ limit: '25mb' });
  // Authenticate from headers BEFORE reading any body, so anonymous clients can't make us buffer 25MB.
  api.use(authMiddleware(cfg, deps.verifyIdToken));
  api.use((req, res, next) => (['/documents/upload', '/translate'].includes(req.path) ? uploadJson : smallJson)(req, res, next));

  /** Per-user cap on endpoints that spend Claude budget (single instance → in-memory is enough). */
  const aiCalls = new Map<string, number[]>();
  function aiRateLimited(req: AuthedRequest, res: Response, perHour = 30): boolean {
    const now = Date.now();
    const recent = (aiCalls.get(req.userId!) || []).filter(t => now - t < 3600_000);
    if (recent.length >= perHour) {
      res.status(429).json({ error: 'Bạn thao tác quá nhiều. Vui lòng thử lại sau ít phút.' });
      return true;
    }
    aiCalls.set(req.userId!, [...recent, now]);
    if (aiCalls.size > 5000) aiCalls.clear();
    return false;
  }

  /** Resolve the family the caller may access (must be a member of the LINE chat). */
  async function memberFamily(req: AuthedRequest, res: Response): Promise<Family | null> {
    const wanted = (req.query.familyId as string) || (req.body?.familyId as string) || '';
    const families = (await repo.findFamiliesByMember(req.userId!)).filter(f => f.status !== 'left');
    const fam = wanted ? families.find(f => f.family_id === wanted) : families[0];
    if (!fam) {
      res.status(404).json({ error: 'family_not_found' });
      return null;
    }
    if (rollQuotaMonth(fam, new Date())) await repo.saveFamily(fam);
    return fam;
  }

  api.get('/me', async (req: AuthedRequest, res) => {
    const families = (await repo.findFamiliesByMember(req.userId!)).filter(f => f.status !== 'left');
    const me: MeResponse = {
      user_id: req.userId!,
      is_admin: !!req.isAdmin,
      dev_mode: cfg.devMode,
      liff_id: cfg.liffId,
      families: families.map(f => ({ family_id: f.family_id, family_name: f.family_name })),
    };
    res.json(me);
  });

  api.get('/family', async (req: AuthedRequest, res) => {
    const fam = await memberFamily(req, res);
    if (fam) res.json({ family: publicFamily(cfg, fam) });
  });

  api.patch('/family', async (req: AuthedRequest, res) => {
    const fam = await memberFamily(req, res);
    if (!fam) return;
    const name = String(req.body.family_name || '').trim().slice(0, 60);
    if (name) fam.family_name = name;
    if (typeof req.body.daily_digest === 'boolean') fam.daily_digest = req.body.daily_digest;
    await repo.saveFamily(fam);
    res.json({ family: publicFamily(cfg, fam) });
  });

  api.get('/documents', async (req: AuthedRequest, res) => {
    const fam = await memberFamily(req, res);
    if (fam) res.json({ documents: await repo.listDocuments(fam.family_id) });
  });

  async function memberDoc(req: AuthedRequest, res: Response): Promise<{ fam: Family; doc: ExtractedDocument } | null> {
    const fam = await memberFamily(req, res);
    if (!fam) return null;
    const doc = await repo.getDocument(fam.family_id, req.params.id);
    if (!doc) {
      res.status(404).json({ error: 'document_not_found' });
      return null;
    }
    return { fam, doc };
  }

  api.post('/documents/:id/action-toggle', async (req: AuthedRequest, res) => {
    const r = await memberDoc(req, res);
    if (!r) return;
    const action = r.doc.actions.find(a => a.id === req.body.actionId);
    if (!action) { res.status(404).json({ error: 'action_not_found' }); return; }
    action.completed = !action.completed;
    await repo.saveDocument(r.doc);
    res.json({ success: true, completed: action.completed });
  });

  api.post('/documents/:id/feedback', async (req: AuthedRequest, res) => {
    const r = await memberDoc(req, res);
    if (!r) return;
    const fb = req.body.feedback;
    if (fb !== 'up' && fb !== 'down') { res.status(400).json({ error: 'bad_feedback' }); return; }
    r.doc.feedback = fb;
    const note = String(req.body.note || '').trim().slice(0, 300);
    if (note) r.doc.date_corrections = [...(r.doc.date_corrections || []), note];
    await repo.saveDocument(r.doc);
    res.json({ success: true });
  });

  /** Correct dates/times the model got wrong (feeds the ICS feed immediately). */
  api.patch('/documents/:id', async (req: AuthedRequest, res) => {
    const r = await memberDoc(req, res);
    if (!r) return;
    const { doc } = r;
    for (const patch of (req.body.events || []) as Array<Record<string, string>>) {
      const e = doc.events.find(x => x.id === patch.id);
      if (!e) continue;
      if (patch.date !== undefined) { if (!isValidIsoDate(patch.date)) { res.status(400).json({ error: 'bad_date' }); return; } e.date = patch.date; e.date_uncertain = false; }
      if (patch.start_time !== undefined) e.start_time = isValidHm(patch.start_time) ? patch.start_time : undefined;
      if (patch.end_time !== undefined) e.end_time = isValidHm(patch.end_time) && e.start_time && patch.end_time > e.start_time ? patch.end_time : undefined;
      e.time = e.start_time ? (e.end_time ? `${e.start_time} - ${e.end_time}` : e.start_time) : undefined;
      if (patch.title_vi) e.title_vi = String(patch.title_vi).slice(0, 200);
    }
    for (const patch of (req.body.actions || []) as Array<Record<string, string>>) {
      const a = doc.actions.find(x => x.id === patch.id);
      if (!a) continue;
      if (patch.deadline !== undefined) {
        if (patch.deadline && !isValidIsoDate(patch.deadline)) { res.status(400).json({ error: 'bad_date' }); return; }
        a.deadline = patch.deadline || undefined;
        a.deadline_uncertain = false;
      }
      if (patch.todo_vi) a.todo_vi = String(patch.todo_vi).slice(0, 500);
    }
    doc.date_corrections = [...(doc.date_corrections || []), `edited ${new Date().toISOString()}`];
    await repo.saveDocument(doc);
    res.json({ document: doc });
  });

  api.delete('/documents/:id', async (req: AuthedRequest, res) => {
    const r = await memberDoc(req, res);
    if (!r) return;
    res.json({ success: await repo.deleteDocument(r.fam.family_id, r.doc.id) });
  });

  api.post('/family/delete-all', async (req: AuthedRequest, res) => {
    const fam = await memberFamily(req, res);
    if (!fam) return;
    const n = await services.purgeFamilyData(fam.family_id, req.userId!);
    bot.forgetChat(fam);
    res.json({ success: true, deleted: n });
  });

  api.post('/family/ics-token/rotate', async (req: AuthedRequest, res) => {
    const fam = await memberFamily(req, res);
    if (!fam) return;
    const token = await services.rotateIcsToken(fam.family_id, req.userId!);
    res.json({ success: !!token, ics_token: token, ics_url: token ? icsUrl(cfg, { ...fam, ics_token: token }) : null });
  });

  /**
   * Read a paper photographed inside the LIFF app (same pipeline as LINE photos).
   * Body: { familyId, pages: [{ data: base64, mediaType }] } — the client downsizes images first.
   */
  /** Validate `{ pages: [{ data: base64, mediaType }] }`; sends the error response and returns null if invalid. */
  function parsePages(req: AuthedRequest, res: Response): Page[] | null {
    const raw = Array.isArray(req.body.pages) ? req.body.pages : [];
    if (!raw.length || raw.length > cfg.maxPagesPerDoc) {
      res.status(400).json({ error: `1–${cfg.maxPagesPerDoc} trang` });
      return null;
    }
    const pages: Page[] = [];
    for (const p of raw) {
      const mediaType = String(p?.mediaType || '');
      const data = Buffer.from(String(p?.data || ''), 'base64');
      const isPdf = mediaType === 'application/pdf';
      if (!isPdf && !(SUPPORTED_IMAGE_TYPES as readonly string[]).includes(mediaType)) {
        res.status(400).json({ error: 'Chỉ nhận ảnh JPG/PNG/WebP hoặc PDF' });
        return null;
      }
      if (isPdf && pdfPageCount(data) > MAX_PDF_PAGES) {
        res.status(413).json({ error: `PDF tối đa ${MAX_PDF_PAGES} trang` });
        return null;
      }
      if (!data.length || data.length > (isPdf ? MAX_PDF_BYTES : MAX_IMAGE_BYTES)) {
        res.status(413).json({ error: 'File quá lớn' });
        return null;
      }
      pages.push({ data, mediaType });
    }
    return pages;
  }

  api.post('/documents/upload', async (req: AuthedRequest, res) => {
    const fam = await memberFamily(req, res);
    if (!fam) return;
    const pages = parsePages(req, res);
    if (!pages || aiRateLimited(req, res)) return;
    const r = await bot.ingest(fam.family_id, pages);
    if (r.kind === 'blocked' || r.kind === 'error') {
      res.status(r.kind === 'blocked' ? 403 : 422).json({ error: r.message });
      return;
    }
    res.json({ result: r.kind, added: r.kind === 'duplicate' ? r.added : undefined, document: r.doc });
  });

  /**
   * "Chỉ dịch": line-by-line translation of photographed pages. Nothing is stored;
   * doesn't use the family's paper quota, only the shared monthly budget.
   */
  api.post('/translate', async (req: AuthedRequest, res) => {
    const fam = await memberFamily(req, res);
    if (!fam) return;
    if (fam.status !== 'active') { res.status(403).json({ error: 'Gia đình chưa kích hoạt hoặc đang tạm dừng.' }); return; }
    const pages = parsePages(req, res);
    if (!pages || aiRateLimited(req, res)) return;
    const month = jstMonth();
    if ((await repo.getUsage(month)).cost_usd >= cfg.monthlyBudgetUsd) {
      res.status(429).json({ error: 'Hệ thống tạm dừng do đã hết ngân sách Beta tháng này.' });
      return;
    }
    try {
      const { result, cost_usd } = await translator.translate(pages);
      await bot.recordUsage(month, { cost_usd, pages: pages.length });
      res.json({ translation: result });
    } catch (err) {
      if (err instanceof TranslationError && err.cost_usd) await bot.recordUsage(month, { cost_usd: err.cost_usd });
      await services.logError(fam.family_id, 'TRANSLATE', String((err as Error).message || err));
      res.status(422).json({ error: '😥 Chưa dịch được. Bạn thử chụp lại thẳng, đủ sáng, rõ chữ nhé.' });
    }
  });

  api.post('/compose-renraku', async (req: AuthedRequest, res) => {
    const fam = await memberFamily(req, res);
    if (!fam) return;
    if (fam.status !== 'active') { res.status(403).json({ error: 'Gia đình chưa kích hoạt hoặc đang tạm dừng.' }); return; }
    const field = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);
    const content = field(req.body.content_vi, 1000);
    if (!content) { res.status(400).json({ error: 'empty' }); return; }
    if (aiRateLimited(req, res)) return;
    const usage = await repo.getUsage(jstMonth());
    if (usage.cost_usd >= cfg.monthlyBudgetUsd) { res.status(429).json({ error: 'budget_exhausted' }); return; }
    const topic = ['absence', 'lateness', 'general', 'health'].includes(req.body.topic) ? req.body.topic : 'general';
    const { result, cost_usd } = await deps.composer.compose({
      topic, content_vi: content, child_name: field(req.body.child_name, 60), class_name: field(req.body.class_name, 60),
    });
    await bot.recordUsage(jstMonth(), { cost_usd });
    res.json(result);
  });

  // ---------- Policy newsletter (per user, not per family) ----------
  /** Beta gate: only members of an active family may use it. */
  async function policyUser(req: AuthedRequest, res: Response): Promise<string | null> {
    const ok = (await repo.findFamiliesByMember(req.userId!)).some(f => f.status === 'active');
    if (!ok) {
      res.status(403).json({ error: 'Cần là thành viên một gia đình đã kích hoạt.' });
      return null;
    }
    return req.userId!;
  }

  api.get('/policy/feed', async (req: AuthedRequest, res) => {
    const uid = await policyUser(req, res);
    if (uid) res.json(await bot.policy.feed(uid));
  });

  api.put('/policy/profile', async (req: AuthedRequest, res) => {
    const uid = await policyUser(req, res);
    if (!uid) return;
    const v = validateProfileInput(req.body || {}, jstDate());
    if (!v.ok) { res.status(400).json({ error: v.error }); return; }
    await bot.policy.saveProfile(uid, v.value);
    res.json(await bot.policy.feed(uid));
  });

  api.delete('/policy/profile', async (req: AuthedRequest, res) => {
    const uid = await policyUser(req, res);
    if (uid) res.json({ success: await repo.deletePolicyProfile(uid) });
  });

  api.post('/policy/seen', async (req: AuthedRequest, res) => {
    const uid = await policyUser(req, res);
    if (!uid) return;
    await bot.policy.markSeen(uid);
    res.json({ success: true });
  });

  // ---------- Admin (metadata only — never document content) ----------
  const admin = express.Router();
  admin.use(requireAdmin);

  admin.get('/metrics', async (_req, res) => {
    const [families, meta, usage, errors] = await Promise.all([
      repo.listFamilies(), repo.listDocumentMeta(), repo.getUsage(jstMonth()), repo.listErrors(20),
    ]);
    const docsByType = Object.fromEntries(DOC_TYPES.map(t => [t, 0])) as Record<DocType, number>;
    let up = 0, down = 0, urgent = 0;
    for (const d of meta) {
      docsByType[DOC_TYPES.includes(d.doc_type) ? d.doc_type : 'other']++;
      if (d.feedback === 'up') up++;
      if (d.feedback === 'down') down++;
      if (d.is_urgent) urgent++;
    }
    const metrics: AdminMetrics = {
      total_families: families.filter(f => f.status !== 'left').length,
      active_families: families.filter(f => f.status === 'active').length,
      max_beta_families: cfg.maxBetaFamilies,
      total_documents_processed: meta.length,
      docs_by_type: docsByType,
      monthly_cost_usd: Number(usage.cost_usd.toFixed(4)),
      monthly_budget_usd: cfg.monthlyBudgetUsd,
      accuracy_rate: up + down ? Math.round((up / (up + down)) * 100) : null,
      thumbs_up: up,
      thumbs_down: down,
      push_messages_used: usage.push_messages,
      push_messages_limit: cfg.pushLimit,
      urgent_docs_count: urgent,
      recent_errors: errors,
    };
    res.json({ metrics, usage });
  });

  admin.get('/families', async (_req, res) => {
    res.json({ families: (await repo.listFamilies()).map(adminFamily) });
  });

  admin.get('/invite-codes', async (_req, res) => {
    res.json({ invite_codes: await repo.listInviteCodes() });
  });

  admin.post('/invite-codes', async (req: AuthedRequest, res) => {
    const code = normalizeCode(String(req.body.code || ''));
    if (code.length < 6) { res.status(400).json({ error: 'Mã cần ít nhất 6 ký tự (A-Z, 0-9, -).' }); return; }
    if (await repo.getInviteCode(code)) { res.status(409).json({ error: 'exists' }); return; }
    const invite = makeInvite(code, {
      quota: Number(req.body.quota) || cfg.defaultQuota,
      maxUses: Number(req.body.maxUses) || cfg.maxBetaFamilies,
      days: Number(req.body.days) || 90,
      note: req.body.note,
    }, new Date());
    await repo.saveInviteCode(invite);
    await services.audit(req.userId!, 'CREATE_INVITE_CODE', `Tạo mã ${invite.code} (max ${invite.max_uses}, quota ${invite.quota_per_family})`);
    res.json({ invite_code: invite });
  });

  admin.patch('/invite-codes/:code', async (req: AuthedRequest, res) => {
    const inv = await repo.getInviteCode(normalizeCode(req.params.code));
    if (!inv) { res.status(404).json({ error: 'not_found' }); return; }
    if (typeof req.body.is_active === 'boolean') inv.is_active = req.body.is_active;
    if (req.body.maxUses) inv.max_uses = Number(req.body.maxUses);
    await repo.saveInviteCode(inv);
    await services.audit(req.userId!, 'UPDATE_INVITE_CODE', `Cập nhật mã ${inv.code}: active=${inv.is_active}, max=${inv.max_uses}`);
    res.json({ invite_code: inv });
  });

  admin.post('/quota', async (req: AuthedRequest, res) => {
    const fam = await repo.getFamily(String(req.body.familyId || ''));
    const q = Number(req.body.newQuota);
    if (!fam || !Number.isInteger(q) || q < 0 || q > 1000) { res.status(400).json({ success: false }); return; }
    fam.quota_limit = q;
    await repo.saveFamily(fam);
    await services.audit(req.userId!, 'UPDATE_QUOTA', `Quota → ${q}/tháng`, fam.family_id);
    res.json({ success: true });
  });

  admin.post('/suspend', async (req: AuthedRequest, res) => {
    const fam = await repo.getFamily(String(req.body.familyId || ''));
    if (!fam || (fam.status !== 'active' && fam.status !== 'suspended')) { res.status(400).json({ success: false }); return; }
    fam.status = fam.status === 'suspended' ? 'active' : 'suspended';
    await repo.saveFamily(fam);
    await services.audit(req.userId!, 'TOGGLE_SUSPEND', `Trạng thái → ${fam.status}`, fam.family_id);
    res.json({ success: true, status: fam.status });
  });

  // Policy drafts are public official-source summaries (no user data) — admins review them here before anything is sent.
  admin.get('/policy', async (req, res) => {
    const status = ['pending', 'approved', 'rejected', 'ignored'].includes(String(req.query.status)) ? (req.query.status as 'pending') : undefined;
    res.json({ items: await repo.listPolicyItems(status) });
  });

  /** Why is the review list empty? Counts by status + the last read of the official sources (per-source errors). */
  admin.get('/policy-status', async (_req, res) => {
    const items = await repo.listPolicyItems();
    const counts = { pending: 0, approved: 0, rejected: 0, ignored: 0 };
    for (const i of items) counts[i.status]++;
    res.json({ counts, llm: cfg.anthropicApiKey ? 'claude' : 'mock', ...bot.policy.ingestStatus });
  });

  /** Read the official sources now (background; poll /policy-status). `dry` only lists the links. */
  admin.post('/policy-ingest', async (req: AuthedRequest, res) => {
    const started = bot.policy.startIngest({ dry: req.body?.dry === true });
    if (started) await services.audit(req.userId!, 'POLICY_INGEST', req.body?.dry === true ? 'Chạy thử (dry)' : 'Chạy đọc nguồn');
    res.status(started ? 202 : 409).json({ started });
  });

  admin.post('/policy/:id/approve', async (req: AuthedRequest, res) => {
    const sev = ['red', 'yellow', 'green'].includes(req.body?.severity) ? (req.body.severity as Severity) : undefined;
    const r = await bot.policy.approve(req.params.id, req.userId!, sev);
    if (!r) { res.status(404).json({ error: 'not_found_or_not_pending' }); return; }
    res.json({ item: r.item, dispatch: r.dispatch, icon: SEVERITY_ICON[r.item.severity] });
  });

  admin.post('/policy/:id/reject', async (req: AuthedRequest, res) => {
    const item = await bot.policy.reject(req.params.id, req.userId!);
    if (!item) { res.status(404).json({ error: 'not_found' }); return; }
    res.json({ item });
  });

  // Weekend outing: on/off switches, last run, preview (nothing sent), send now.
  admin.get('/outing', async (_req, res) => {
    const families = (await repo.listFamilies()).filter(f => f.status === 'active');
    res.json({
      settings: await repo.getSettings(),
      llm: bot.outing.researcher.enabled ? 'claude' : 'off',
      schedule: 'Thứ Sáu 17:05 (giờ Nhật)',
      families: {
        active: families.length,
        with_region: families.filter(f => bot.outingHome(f)).length,
        opted_out: families.filter(f => f.outing_weekly === false).length,
        with_prefs: families.filter(f => f.outing_prefs && f.outing_prefs.until >= new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10)).length,
        cities: new Set(families.filter(f => f.outing_weekly !== false).map(f => bot.outingHome(f)).filter(Boolean)).size,
      },
    });
  });

  admin.put('/outing', async (req: AuthedRequest, res) => {
    const s = await repo.getSettings();
    const changes: string[] = [];
    if (typeof req.body?.weekly_enabled === 'boolean' && req.body.weekly_enabled !== s.outing_weekly_enabled) {
      s.outing_weekly_enabled = req.body.weekly_enabled;
      changes.push(`gửi hằng tuần ${s.outing_weekly_enabled ? 'BẬT' : 'TẮT'}`);
    }
    if (typeof req.body?.research_enabled === 'boolean' && req.body.research_enabled !== s.outing_research_enabled) {
      s.outing_research_enabled = req.body.research_enabled;
      changes.push(`tìm sự kiện bằng AI ${s.outing_research_enabled ? 'BẬT' : 'TẮT'}`);
    }
    if (changes.length) {
      s.updated_at = new Date().toISOString();
      s.updated_by = req.userId;
      await repo.saveSettings(s);
      await services.audit(req.userId!, 'OUTING_SETTINGS', `Đi chơi cuối tuần: ${changes.join(', ')}`);
    }
    res.json({ settings: s });
  });

  /** What families in one city would receive (first active family's city when none given). Nothing is sent. */
  admin.post('/outing/preview', async (req: AuthedRequest, res) => {
    if (aiRateLimited(req, res, 10)) return;
    const families = (await repo.listFamilies()).filter(f => f.status === 'active');
    const home = String(req.body?.home || '').trim().slice(0, 60) || families.map(f => bot.outingHome(f)).find(Boolean) || '東京都府中市';
    try {
      const plan = await bot.outingPlan(home, req.body?.research === true ? true : 'cached');
      res.json({
        home: plan.home.label, dates: plan.dates, text: lineText(plan), research: plan.research || null,
        top: plan.ranked.slice(0, 8).map(r => ({ id: r.spot.id, name_vi: r.spot.name_vi, date: r.date, total: r.total, parts: r.parts, travel_min: r.travel_min, cost_yen: r.cost.total })),
      });
    } catch (err) {
      res.status(502).json({ error: String((err as Error)?.message || err).slice(0, 200) });
    }
  });

  admin.post('/outing/send', async (req: AuthedRequest, res) => {
    const result = await bot.sendWeeklyOutings({ force: true });
    await services.audit(req.userId!, 'OUTING_SEND_NOW', `Gửi ngay: ${result.sent} gia đình, ${result.cities} thành phố, $${result.cost_usd}`);
    res.json({ result });
  });

  admin.get('/audit-logs', async (_req, res) => {
    res.json({ audit_logs: await repo.listAudit(100) });
  });

  api.use('/admin', admin);

  // ---------- Dev simulator (never mounted in production) ----------
  if (cfg.devMode && line instanceof RecordingLineApi) {
    const rec = line;
    let seq = 0;
    api.post('/dev/simulate', async (req: AuthedRequest, res) => {
      const { chatType = 'group', kind = 'text', textMessage, imageBase64, mimeType = 'image/jpeg', presetId, postbackData, pages = 1, mention = false, asUserId } = req.body;
      const sender = typeof asUserId === 'string' && asUserId ? asUserId : req.userId;
      const source = chatType === 'group'
        ? { type: 'group', groupId: 'Cdev_group_0001', userId: sender }
        : { type: 'user', userId: req.userId };
      const before = rec.sent.length;
      const events: unknown[] = [];
      const mk = (extra: object) => ({ webhookEventId: `dev${Date.now()}${seq++}`, timestamp: Date.now(), source, replyToken: `rt_${seq}`, ...extra });
      if (kind === 'join') events.push(mk({ type: chatType === 'group' ? 'join' : 'follow' }));
      if (kind === 'text') {
        // `mention`: simulate tagging the bot ("@Kami Việt …") like LINE does.
        const tag = '@Kami Việt';
        const body = String(textMessage || '');
        events.push(mk({
          type: 'message',
          message: mention
            ? { id: `m${seq}`, type: 'text', text: `${tag} ${body}`.trim(), mention: { mentionees: [{ index: 0, length: tag.length, isSelf: true, type: 'user' }] } }
            : { id: `m${seq}`, type: 'text', text: body },
        }));
      }
      if (kind === 'postback') events.push(mk({ type: 'postback', postback: { data: String(postbackData || '') } }));
      if (kind === 'image') {
        const n = Math.min(Number(pages) || 1, cfg.maxPagesPerDoc);
        for (let i = 0; i < n; i++) {
          const id = `img${Date.now()}${seq++}`;
          const data = imageBase64 ? Buffer.from(imageBase64, 'base64') : Buffer.from(`preset:${presetId}:${Date.now()}:${i}`);
          rec.contents.set(id, { data, contentType: mimeType, hint: presetId });
          events.push(mk({ type: 'message', message: { id, type: mimeType === 'application/pdf' ? 'file' : 'image', fileName: mimeType === 'application/pdf' ? 'doc.pdf' : undefined, imageSet: n > 1 ? { id: 'set', index: i + 1, total: n } : undefined } }));
        }
      }
      await bot.handleWebhook({ events });
      await bot.aggregator.flushAll();
      res.json({ messages: rec.sent.slice(before).flatMap(s => s.messages.map(m => ({ ...m, via: s.kind }))) });
    });
  }

  app.use('/api', api);
  return { app, bot };
}

