/** Renders a plan as: LINE text (Vietnamese), terminal table + bars, and a self-contained HTML chart report. */
import { weatherLabel, WEIGHTS } from './score.ts';
import { describePrefs } from './prefs.ts';
import { costLine, householdLabel, yen } from './cost.ts';
import { OutingPlan, PREF_TAG_VI, ScoredDay, ScoreParts } from './types.ts';

const DOW = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
export const dayLabel = (d: string) => `${DOW[new Date(`${d}T00:00:00Z`).getUTCDay()]} ${d.slice(8, 10)}/${d.slice(5, 7)}`;
/** Score ×100 (a wished place or an event can go past 100 — shown as is to the admin). */
const pct = (x: number) => Math.round(x * 100);
/** Families see stars, not a number that can pass 100. */
export const stars = (total: number) => { const n = total >= 1 ? 5 : total >= 0.9 ? 4 : total >= 0.8 ? 3 : total >= 0.7 ? 2 : 1; return '★'.repeat(n) + '☆'.repeat(5 - n); };
const NUM = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣'];
const kyen = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k¥` : `${n}¥`);

function spotLines(s: ScoredDay, maxReasons = 4): string[] {
  const out = s.reasons.slice(0, maxReasons).map(r => `   ${r}`);
  out.push(`   🚃 ~${s.travel_min} phút${s.cost.mode === 'car' ? ' (ô tô)' : ''}`);
  out.push(`   ${costLine(s.cost)}`);
  for (const w of s.warnings.slice(0, 2)) out.push(`   ⚠️ ${w}`);
  out.push(`   🔗 ${s.events.find(e => e.url)?.url || s.spot.url}`);
  return out;
}

/** The weekly LINE message (≤ 5000 chars). */
export function lineText(plan: OutingPlan, top = 3): string {
  const p: string[] = [];
  p.push(`🗺️ Gợi ý đi chơi cuối tuần (${plan.dates.map(dayLabel).join(' – ')})`);
  p.push(`📍 Từ ${plan.home.label} · 💴 tính cho ${householdLabel(plan.household)}`);
  if (plan.prefs) p.push(`🎯 Theo ý bạn: ${describePrefs(plan.prefs, PREF_TAG_VI)}`);
  if (plan.unplaced?.length) p.push(`❔ Chưa xác định được vị trí: ${plan.unplaced.join(', ')} — mình vẫn tìm sự kiện ở đó nếu có`);
  for (const [d, name] of Object.entries(plan.holidays)) p.push(`🎌 ${dayLabel(d)} là ngày lễ (${name}) — nơi nổi tiếng sẽ đông`);
  if (!plan.ranked.length) return [...p, '', 'Chưa tìm được chỗ phù hợp tuần này.'].join('\n');

  const shown = plan.ranked.slice(0, top);
  shown.forEach((s, i) => {
    p.push('', `${NUM[i]} ${s.spot.name_vi} (${s.spot.name_jp}) — ${dayLabel(s.date)} ${stars(s.total)}`);
    p.push(...spotLines(s));
  });

  // A place the family asked for is never dropped silently: show it with the reason it ranked lower.
  const wishedLow = plan.ranked.filter(s => s.parts.prefs >= 0.25 && !shown.includes(s));
  for (const s of wishedLow.slice(0, 2)) {
    p.push('', `📌 Nơi bạn muốn đi: ${s.spot.name_vi} — ${dayLabel(s.date)} ${stars(s.total)}`);
    p.push(...spotLines(s, 2));
  }

  const cheapest = [...plan.ranked].sort((a, b) => a.cost.total - b.cost.total)[0];
  if (cheapest && !shown.includes(cheapest) && !wishedLow.includes(cheapest)) {
    p.push('', `🪙 Tiết kiệm nhất: ${cheapest.spot.name_vi} (~${yen(cheapest.cost.total)} cả nhà, ~${cheapest.travel_min} phút)`);
  }
  const rainy = plan.all.filter(s => s.spot.type === 'indoor').sort((a, b) => b.total - a.total)[0];
  if (rainy && !shown.some(s => s.spot.id === rainy.spot.id)) {
    p.push(`☔ Nếu trời mưa: ${rainy.spot.name_vi} (trong nhà, ~${rainy.travel_min} phút, ~${yen(rainy.cost.total)})`);
  }
  if (plan.extras.length) {
    p.push('', '🎪 Sự kiện khác cuối tuần này:');
    for (const e of plan.extras) p.push(`• ${e.name_vi}${e.date ? ` (${dayLabel(e.date)})` : ''}${e.area ? ` — ${e.area}` : ''}: ${e.why_vi}${e.url ? `\n  ${e.url}` : ''}`);
  }
  p.push('', 'ℹ️ Giờ đi & chi phí là ước tính (vé phổ biến, tàu theo khoảng cách); xem lại trang chính thức trước khi đi.');
  return p.join('\n').slice(0, 4900);
}

// ---------- terminal ----------
const PART_KEYS: (keyof ScoreParts)[] = ['weather', 'season', 'travel', 'cost', 'kids', 'crowd', 'events', 'prefs'];
const PART_VI: Record<keyof ScoreParts, string> = { weather: 'Thời tiết', season: 'Mùa', travel: 'Gần', cost: 'Rẻ', kids: 'Hợp trẻ', crowd: 'Vắng', events: 'Sự kiện', prefs: 'Sở thích' };
const PART_CHAR: Record<keyof ScoreParts, string> = { weather: '█', season: '▓', travel: '▒', cost: '$', kids: '░', crowd: '▪', events: '★', prefs: '♥' };
const pad = (s: string, n: number) => { const w = [...s].length; return w >= n ? [...s].slice(0, n).join('') : s + ' '.repeat(n - w); };

export function terminalReport(plan: OutingPlan, top = 10): string {
  const out: string[] = [];
  out.push(`Đi chơi cuối tuần · ${plan.dates.map(dayLabel).join(', ')} · từ ${plan.home.label} · chi phí cho ${householdLabel(plan.household)}`);
  if (plan.research) out.push(`Research: ${plan.research.model} · ${plan.research.web_searches} lượt tìm · $${plan.research.cost_usd.toFixed(3)}`);
  else out.push(plan.research_error ? `Research: LỖI — ${plan.research_error}` : 'Research: tắt (chỉ dùng thời tiết + mùa + khoảng cách)');
  if (plan.prefs) out.push(`Sở thích: ${describePrefs(plan.prefs, PREF_TAG_VI)}${plan.unplaced?.length ? ` · chưa định vị: ${plan.unplaced.join(', ')}` : ''}`);
  out.push('');
  out.push(`${pad('#', 3)}${pad('Địa điểm', 28)}${pad('Ngày', 9)}${pad('Điểm', 6)}${pad('Đi', 6)}${pad('Chi phí', 9)}Thành phần (mỗi ký tự = 0.02)`);
  plan.ranked.slice(0, top).forEach((s, i) => {
    const bar = PART_KEYS.map(k => PART_CHAR[k].repeat(Math.max(0, Math.round(s.parts[k] / 0.02)))).join('');
    out.push(`${pad(String(i + 1), 3)}${pad(s.spot.name_vi, 28)}${pad(dayLabel(s.date), 9)}${pad(String(pct(s.total)), 6)}${pad(`${s.travel_min}'`, 6)}${pad(`~${kyen(s.cost.total)}${s.cost.tickets === null ? '?' : ''}`, 9)}${bar}`);
  });
  out.push('');
  out.push(`Chú thích: ${PART_KEYS.map(k => `${PART_CHAR[k]} ${PART_VI[k]}`).join('  ')}  (trọng số: ${Object.entries(WEIGHTS).map(([k, v]) => `${PART_VI[k as keyof ScoreParts]} ${v}`).join(', ')}; ? = chưa rõ giá vé)`);
  for (const s of plan.ranked.slice(0, 3)) {
    out.push('', `▶ ${s.spot.name_vi} — ${dayLabel(s.date)}`);
    for (const r of s.reasons) out.push(`   ${r}`);
    out.push(`   🚃 ~${s.travel_min} phút`, `   ${costLine(s.cost)}`);
    for (const w of s.warnings) out.push(`   ⚠️ ${w}`);
  }
  if (plan.extras.length) {
    out.push('', 'Sự kiện khác:');
    for (const e of plan.extras) out.push(`  • ${e.name_vi}${e.date ? ` (${dayLabel(e.date)})` : ''}: ${e.why_vi} ${e.url || ''}`);
  }
  return out.join('\n');
}

// ---------- HTML (inline SVG, light + dark) ----------
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** Horizontal stacked bars: one row per spot, segments in categorical slots 1..n. */
function stackedBars(rows: Array<{ label: string; parts: number[]; tip: string[]; value: string; note?: string }>, maxV: number, ticks: Array<{ v: number; label: string }>): string {
  const W = 640, labelW = 190, rowH = 30, barH = 16;
  const x = (v: number) => (v / maxV) * (W - labelW - 60);
  const body = rows.map((r, i) => {
    const y = i * rowH + 6;
    let acc = 0;
    const live = r.parts.map((v, k) => ({ v, k })).filter(p => p.v > 0);
    const segs = live.map((p, j) => {
      const w = Math.max(0, x(p.v) - (j < live.length - 1 ? 2 : 0));
      const seg = `<rect x="${labelW + x(acc)}" y="${y}" width="${w}" height="${barH}" rx="${j === live.length - 1 ? 4 : 0}" fill="var(--s${p.k + 1})"><title>${esc(r.label)} · ${esc(r.tip[p.k])}</title></rect>`;
      acc += p.v;
      return seg;
    }).join('');
    return `<text x="${labelW - 8}" y="${y + 12}" text-anchor="end" class="lbl">${esc(r.label)}</text>${segs}<text x="${labelW + x(acc) + 6}" y="${y + 12}" class="val">${esc(r.value)}</text>${r.note ? `<text x="${labelW + x(acc) + 52}" y="${y + 12}" class="warn">${esc(r.note)}</text>` : ''}`;
  }).join('\n');
  const grid = ticks.map(t => `<line x1="${labelW + x(t.v)}" x2="${labelW + x(t.v)}" y1="0" y2="${rows.length * rowH}" class="grid"/><text x="${labelW + x(t.v)}" y="${rows.length * rowH + 14}" text-anchor="middle" class="axis">${esc(t.label)}</text>`).join('');
  return `<svg viewBox="0 0 ${W} ${rows.length * rowH + 20}" role="img">${grid}${body}</svg>`;
}

export function htmlReport(plan: OutingPlan, top = 12): string {
  const rows = plan.ranked.slice(0, top);
  const scoreChart = stackedBars(rows.map(s => ({
    label: `${s.spot.name_vi} · ${dayLabel(s.date)}`,
    parts: PART_KEYS.map(k => s.parts[k]),
    tip: PART_KEYS.map(k => `${PART_VI[k]}: ${s.parts[k].toFixed(2)}`),
    value: String(pct(s.total)),
    note: s.parts.events < 0 ? '⛔ đóng cửa' : undefined,
  })), 1.45, [0.25, 0.5, 0.75, 1].map(v => ({ v, label: String(pct(v)) })));
  const scoreLegend = PART_KEYS.map((k, i) => `<span class="key"><i style="background:var(--s${i + 1})"></i>${PART_VI[k]}${k in WEIGHTS ? ` ×${WEIGHTS[k as keyof typeof WEIGHTS]}` : ' (±)'}</span>`).join('');

  const byCost = [...rows].sort((a, b) => a.cost.total - b.cost.total);
  const maxCost = Math.max(10000, ...byCost.map(s => s.cost.total));
  const step = maxCost > 30000 ? 10000 : 5000;
  const costChart = stackedBars(byCost.map(s => ({
    label: s.spot.name_vi,
    parts: [s.cost.transport, s.cost.tickets ?? 0, s.cost.food],
    tip: [`${s.cost.mode === 'car' ? 'Xăng+cầu đường+đỗ xe' : 'Tàu'}: ${yen(s.cost.transport)}`, `${s.cost.tickets_note || 'Vé'}: ${s.cost.tickets === null ? 'chưa rõ' : yen(s.cost.tickets)}`, `Ăn trưa: ${yen(s.cost.food)}`],
    value: `~${yen(s.cost.total)}`,
    note: s.cost.tickets === null ? '+ vé?' : undefined,
  })), maxCost * 1.05, Array.from({ length: Math.floor(maxCost / step) }, (_, i) => ({ v: (i + 1) * step, label: kyen((i + 1) * step) })));
  const costLegend = [`${rows[0]?.cost.mode === 'car' ? 'Xăng + cầu đường + đỗ xe' : 'Tàu (khứ hồi)'}`, 'Vé vào / cáp treo / trò chơi', 'Ăn trưa'].map((l, i) => `<span class="key"><i style="background:var(--s${i + 1})"></i>${l}</span>`).join('');

  const byDay = (s: ScoredDay) => plan.dates.map(d => plan.all.find(a => a.spot.id === s.spot.id && a.date === d));
  const table = rows.map(s => `<tr><td>${esc(s.spot.name_vi)}</td>${byDay(s).map(d => d
    ? `<td class="${d.date === s.date ? 'best' : ''}">${pct(d.total)}<small>${d.weather ? `${esc(weatherLabel(d.weather.code))} ${Math.round(d.weather.tmax)}° · ${d.weather.pop}%` : '—'}</small></td>`
    : '<td>—</td>').join('')}<td>${s.travel_min}'</td><td>~${yen(s.cost.total)}${s.cost.tickets === null ? ' + vé?' : ''}</td><td>${esc(s.season_note || '')}</td></tr>`).join('');
  const cards = plan.ranked.slice(0, 3).map((s, i) => `<article><h3>${i + 1}. ${esc(s.spot.name_vi)} <small>${esc(s.spot.name_jp)} · ${dayLabel(s.date)} · ${stars(s.total)}</small></h3><ul>${s.reasons.map(r => `<li>${esc(r)}</li>`).join('')}<li>🚃 ~${s.travel_min} phút</li><li>${esc(costLine(s.cost))}</li>${s.warnings.map(w => `<li class="w">⚠️ ${esc(w)}</li>`).join('')}</ul><a href="${esc(s.events.find(e => e.url)?.url || s.spot.url)}">${esc(s.spot.url)}</a></article>`).join('');
  const extras = plan.extras.length ? `<h2>Sự kiện khác cuối tuần này</h2><ul>${plan.extras.map(e => `<li><b>${esc(e.name_vi)}</b>${e.date ? ` (${dayLabel(e.date)})` : ''} — ${esc(e.why_vi)} ${e.url ? `<a href="${esc(e.url)}">nguồn</a>` : ''}</li>`).join('')}</ul>` : '';
  const meta = (plan.research ? `Research: ${esc(plan.research.model)} · ${plan.research.web_searches} lượt tìm web · $${plan.research.cost_usd.toFixed(3)}` : plan.research_error ? `Research lỗi: ${esc(plan.research_error)}` : 'Research web: tắt — xếp hạng theo thời tiết, mùa, khoảng cách')
    + (plan.prefs ? ` · Sở thích: ${esc(describePrefs(plan.prefs, PREF_TAG_VI))}` : '');

  const light = '--s1:#257de0;--s2:#f47230;--s3:#00b894;--s4:#f2a600;--s5:#ee7fac;--s6:#008a17;--s7:#6a4ce2;--s8:#ec4647';
  const dark = '--s1:#338ced;--s2:#e76624;--s3:#00a888;--s4:#d28e05;--s5:#e24d8b;--s6:#0aac23;--s7:#9887ef;--s8:#eb6263';
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Đi chơi cuối tuần</title>
<style>
:root{color-scheme:light;--bg:#fff;--ink:#191919;--ink2:#666;--line:#e5e5e5;--best:#eef5ff;${light}}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;--bg:#191919;--ink:#efefef;--ink2:#9c9c9c;--line:#333;--best:#1d2a3d;${dark}}}
:root[data-theme="dark"]{color-scheme:dark;--bg:#191919;--ink:#efefef;--ink2:#9c9c9c;--line:#333;--best:#1d2a3d;${dark}}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,sans-serif}
main{max-width:720px;margin:auto;padding:16px}h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 8px}
.sub{color:var(--ink2);font-size:13px}svg{width:100%;height:auto;overflow:visible}
.lbl,.val,.axis,.warn{font-size:12px;fill:var(--ink)}.axis{fill:var(--ink2)}.warn{fill:var(--s8)}.grid{stroke:var(--line)}
.legend{display:flex;flex-wrap:wrap;gap:10px;font-size:12px;color:var(--ink2);margin:6px 0 10px}.key i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px}
.tbl{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid var(--line);padding:6px;text-align:left;vertical-align:top}
td small{display:block;color:var(--ink2)}td.best{background:var(--best);font-weight:600}
article{border:1px solid var(--line);border-radius:12px;padding:10px 14px;margin:10px 0}article h3{margin:0;font-size:16px}article small{color:var(--ink2);font-weight:400}
li.w{color:var(--ink2)}a{color:var(--s1);word-break:break-all}
</style></head><body><main>
<h1>🗺️ Đi chơi cuối tuần</h1>
<div class="sub">${plan.dates.map(dayLabel).join(' – ')} · từ ${esc(plan.home.label)} · chi phí cho ${esc(householdLabel(plan.household))} · ${meta}</div>
<h2>Top 3</h2>${cards}
<h2>Điểm từng nơi (ngày tốt nhất)</h2>
<div class="legend">${scoreLegend}</div>
${scoreChart}
<h2>Chi phí ước tính cả nhà (rẻ → đắt)</h2>
<div class="legend">${costLegend}</div>
${costChart}
<h2>So sánh các ngày</h2>
<div class="tbl"><table><thead><tr><th>Địa điểm</th>${plan.dates.map(d => `<th>${dayLabel(d)}</th>`).join('')}<th>Đi</th><th>Chi phí</th><th>Mùa</th></tr></thead><tbody>${table}</tbody></table></div>
${extras}
<p class="sub">Giờ đi & chi phí là ước tính (tàu theo khoảng cách, vé phổ biến, ăn trưa ~1.500¥/người lớn). Thời tiết: Open-Meteo · Ngày lễ: holidays-jp · Tạo lúc ${esc(plan.generated_at)}</p>
</main></body></html>`;
}
