/**
 * Weekend outing suggestions from the terminal — the same planner the bot uses for the weekly push.
 *
 *   npm run outing                                   # coming weekend, from $OUTING_HOME (default 東京都府中市)
 *   npm run outing -- --home 東京都府中市 --kids 3,6
 *   npm run outing -- --home 35.67,139.48 --max-min 120 --date 2026-12-12
 *   npm run outing -- --research                     # + Claude web search (events, closures, trending)
 *   npm run outing -- --html                          # chart report → .data/outing/weekend-<date>.html (note the dot)
 *   npm run outing -- --open                          # same, then open it in the browser
 *   npm run outing -- --line                          # print the LINE message
 *   npm run outing -- --json
 *   npm run outing -- --want "công viên, Takao, chủ nhật"   # this week's wishes, like "đi chơi <...>" in LINE
 *   npm run outing -- --adults 2 --kids 3,6 --car         # who goes / by car → trip cost estimate
 *   npm run outing -- --want "dưới 1 man, 2 lớn 2 bé 3 và 6 tuổi"   # budget + household in words
 *
 * --research needs ANTHROPIC_API_KEY (+ ANTHROPIC_WORKSPACE_ID for an organization-level key); results are cached
 * per area+weekend(+wishes) in .data/outing/. --want uses Claude to read the text when a key is set, keywords otherwise.
 */
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import '../src/server/config.ts'; // loads .env
import { OutingPlanner } from '../src/server/outing/planner.ts';
import { CachedResearcher, ClaudeOutingResearcher, NoResearcher } from '../src/server/outing/research.ts';
import { htmlReport, lineText, terminalReport } from '../src/server/outing/report.ts';
import { ClaudePrefsParser, KeywordPrefsParser } from '../src/server/outing/prefs.ts';
import { ensureEnvProxy } from './env-proxy.mjs';

ensureEnvProxy(); // behind HTTPS_PROXY: re-run with Node's proxy support (works on Windows cmd too)

const OUT_DIR = '.data/outing';

async function main() {
  const args = process.argv.slice(2);
  const flag = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : undefined; };
  const has = (n: string) => args.includes(`--${n}`);
  if (has('help')) { console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]); return; }

  const wantResearch = has('research');
  if (wantResearch && !process.env.ANTHROPIC_API_KEY) console.error('⚠️ --research cần ANTHROPIC_API_KEY — chạy không research.');
  const researcher = wantResearch && process.env.ANTHROPIC_API_KEY
    ? new CachedResearcher(new ClaudeOutingResearcher(process.env.ANTHROPIC_API_KEY), OUT_DIR)
    : new NoResearcher();

  const planner = new OutingPlanner({ researcher });
  const homeArg = flag('home') || process.env.OUTING_HOME || '東京都府中市';
  const want = flag('want');
  let prefs;
  let household: { adults?: number; kids?: number[]; car?: boolean } = {};
  if (want) {
    const parser = process.env.ANTHROPIC_API_KEY ? new ClaudePrefsParser(process.env.ANTHROPIC_API_KEY) : new KeywordPrefsParser();
    const home = await planner.resolveHome(homeArg);
    const parsed = await parser.parse(want, { spots: planner.spots, home })
      .catch(err => { console.error(`⚠️ Không đọc được sở thích bằng AI (${hint(err)}) — dùng từ khóa.`); return new KeywordPrefsParser().parse(want, { spots: planner.spots }); });
    const weekend = await planner.upcomingWeekend(flag('date'));
    const { cost_usd, household: hh, ...rest } = parsed;
    household = hh || {};
    prefs = { ...rest, text: want, until: weekend[weekend.length - 1], set_at: new Date().toISOString() };
    console.log(`Đọc sở thích: ${JSON.stringify(rest)}${cost_usd ? ` · $${cost_usd.toFixed(4)}` : ''}\n`);
  }
  const plan = await planner.plan({
    home: homeArg,
    prefs,
    kids: flag('kids') ? flag('kids')!.split(',').filter(Boolean).map(Number).filter(n => Number.isFinite(n)) : household.kids,
    adults: flag('adults') ? Number(flag('adults')) : household.adults,
    car: has('car') || household.car,
    maxMinutes: Number(flag('max-min') || 150),
    start: flag('date'),
    research: wantResearch,
  });

  if (plan.research_error) console.error(`⚠️ Research lỗi, xếp hạng không có sự kiện: ${hint(plan.research_error)}\n`);
  if (has('json')) { const { researchFull, ...rest } = plan; console.log(JSON.stringify({ ...rest, research_detail: researchFull }, null, 2)); return; }
  console.log(terminalReport(plan));
  if (has('line')) console.log(`\n----- LINE -----\n${lineText(plan)}`);
  if (has('html') || has('open')) {
    const file = path.resolve(flag('html') || path.join(OUT_DIR, `weekend-${plan.dates[0]}.html`));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, htmlReport(plan));
    console.log(`\n📊 HTML: ${file}`);
    if (has('open')) openInBrowser(file);
  }
}

/** Open a local file in the default browser (Windows / macOS / Linux). */
function openInBrowser(file: string) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', file]]
    : process.platform === 'darwin' ? ['open', [file]] : ['xdg-open', [file]];
  spawn(cmd, args as string[], { stdio: 'ignore', detached: true }).on('error', () => console.log('(Không mở được trình duyệt — mở file trên bằng tay)')).unref();
}

/** Short, actionable explanation for the usual API key problems. */
function hint(err: unknown): string {
  const m = String((err as Error)?.message || err);
  if (/not scoped to a workspace/.test(m)) return 'API key cấp tổ chức → thêm ANTHROPIC_WORKSPACE_ID=wrkspc_… vào .env (Console → Settings → Workspaces) hoặc tạo key trong một workspace';
  if (/401|invalid x-api-key|authentication/i.test(m)) return 'API key sai hoặc đã bị thu hồi (ANTHROPIC_API_KEY)';
  if (/429|rate/i.test(m)) return 'Bị giới hạn tốc độ — thử lại sau ít phút';
  return m.slice(0, 200);
}

main().catch(err => { console.error(err); process.exit(1); });
