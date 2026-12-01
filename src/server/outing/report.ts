/** Renders a plan as: LINE text (Vietnamese), terminal table + bars, and a self-contained HTML chart report. */
import { weatherLabel, WEIGHTS } from './score.ts';
import { describePrefs } from './prefs.ts';
import { OutingPlan, PREF_TAG_VI, ScoredDay, ScoreParts } from './types.ts';

const DOW = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
export const dayLabel = (d: string) => `${DOW[new Date(`${d}T00:00:00Z`).getUTCDay()]} ${d.slice(8, 10)}/${d.slice(5, 7)}`;
/** Score as 0–100 (a wished place can go past 1.0; the ranking keeps the raw value). */
const pct = (x: number) => Math.min(100, Math.round(x * 100));
const NUM = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣'];

/** The weekly LINE message (≤ 5000 chars). */
export function lineText(plan: OutingPlan, top = 3): string {
  const p: string[] = [];
  p.push(`🗺️ Gợi ý đi chơi cuối tuần (${plan.dates.map(dayLabel).join(' – ')})`);
  p.push(`📍 Từ ${plan.home.label}`);
  if (plan.prefs) p.push(`🎯 Theo ý bạn: ${describePrefs(plan.prefs, PREF_TAG_VI)}`);
  if (plan.unplaced?.length) p.push(`❔ Chưa xác định được vị trí: ${plan.unplaced.join(', ')} — mình vẫn tìm sự kiện ở đó nếu có`);
  for (const [d, name] of Object.entries(plan.holidays)) p.push(`🎌 ${dayLabel(d)} là ngày lễ (${name}) — nơi nổi tiếng sẽ đông`);
  if (!plan.ranked.length) return [...p, '', 'Chưa tìm được chỗ phù hợp tuần này.'].join('\n');

  plan.ranked.slice(0, top).forEach((s, i) => {
    p.push('', `${NUM[i]} ${s.spot.name_vi} (${s.spot.name_jp}) — ${dayLabel(s.date)} · ${pct(s.total)} điểm`);
    for (const r of s.reasons.slice(0, 5)) p.push(`   ${r}`);
    p.push(`   💴 ${s.spot.cost_vi}`);
    for (const w of s.warnings.slice(0, 2)) p.push(`   ⚠️ ${w}`);
    const link = s.events.find(e => e.url)?.url || s.spot.url;
    p.push(`   🔗 ${link}`);
  });

  const rainy = plan.all.filter(s => s.spot.type === 'indoor').sort((a, b) => b.total - a.total)[0];
  if (rainy && !plan.ranked.slice(0, top).some(s => s.spot.id === rainy.spot.id)) {
    p.push('', `☔ Nếu trời mưa: ${rainy.spot.name_vi} (trong nhà, ~${rainy.travel_min} phút)`);
  }
  if (plan.extras.length) {
    p.push('', '🎪 Sự kiện khác cuối tuần này:');
    for (const e of plan.extras) p.push(`• ${e.name_vi}${e.date ? ` (${dayLabel(e.date)})` : ''}${e.area ? ` — ${e.area}` : ''}: ${e.why_vi}${e.url ? `\n  ${e.url}` : ''}`);
  }
  p.push('', 'ℹ️ Thời gian đi là ước tính; nên xem lại giờ mở cửa trước khi đi.');
  return p.join('\n').slice(0, 4900);
}

// ---------- terminal ----------
const PART_KEYS: (keyof ScoreParts)[] = ['weather', 'season', 'travel', 'kids', 'crowd', 'events', 'prefs'];
const PART_VI: Record<keyof ScoreParts, string> = { weather: 'Thời tiết', season: 'Mùa', travel: 'Gần', kids: 'Hợp trẻ', crowd: 'Vắng', events: 'Sự kiện', prefs: 'Sở thích' };
const PART_CHAR: Record<keyof ScoreParts, string> = { weather: '█', season: '▓', travel: '▒', kids: '░', crowd: '▪', events: '★', prefs: '♥' };
const pad = (s: string, n: number) => { const w = [...s].length; return w >= n ? [...s].slice(0, n).join('') : s + ' '.repeat(n - w); };

export function terminalReport(plan: OutingPlan, top = 10): string {
  const out: string[] = [];
  out.push(`Đi chơi cuối tuần · ${plan.dates.map(dayLabel).join(', ')} · từ ${plan.home.label}`);
  if (plan.research) out.push(`Research: ${plan.research.model} · ${plan.research.web_searches} lượt tìm · $${plan.research.cost_usd.toFixed(3)}`);
  else out.push(plan.research_error ? `Research: LỖI — ${plan.research_error}` : 'Research: tắt (chỉ dùng thời tiết + mùa + khoảng cách)');
  if (plan.prefs) out.push(`Sở thích: ${describePrefs(plan.prefs, PREF_TAG_VI)}${plan.unplaced?.length ? ` · chưa định vị: ${plan.unplaced.join(', ')}` : ''}`);
  out.push('');
  out.push(`${pad('#', 3)}${pad('Địa điểm', 28)}${pad('Ngày', 9)}${pad('Điểm', 6)}${pad('Đi', 7)}Thành phần (mỗi ký tự = 0.02)`);
  plan.ranked.slice(0, top).forEach((s, i) => {
    const bar = PART_KEYS.map(k => PART_CHAR[k].repeat(Math.max(0, Math.round(s.parts[k] / 0.02)))).join('');
    out.push(`${pad(String(i + 1), 3)}${pad(s.spot.name_vi, 28)}${pad(dayLabel(s.date), 9)}${pad(String(pct(s.total)), 6)}${pad(`${s.travel_min}'`, 7)}${bar}`);
  });
  out.push('');
  out.push(`Chú thích: ${PART_KEYS.map(k => `${PART_CHAR[k]} ${PART_VI[k]}`).join('  ')}  (trọng số: ${Object.entries(WEIGHTS).map(([k, v]) => `${PART_VI[k as keyof ScoreParts]} ${v}`).join(', ')})`);
  for (const s of plan.ranked.slice(0, 3)) {
    out.push('', `▶ ${s.spot.name_vi} — ${dayLabel(s.date)}`);
    for (const r of s.reasons) out.push(`   ${r}`);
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

export function htmlReport(plan: OutingPlan, top = 12): string {
  const rows = plan.ranked.slice(0, top);
  const W = 640, labelW = 190, rowH = 30, barH = 16, maxV = 1.15;
  const x = (v: number) => (v / maxV) * (W - labelW - 50);
  const bars = rows.map((s, i) => {
    let acc = 0;
    const y = i * rowH + 6;
    const segs = PART_KEYS.filter(k => s.parts[k] > 0).map((k, j, arr) => {
      const w = Math.max(0, x(s.parts[k]) - (j < arr.length - 1 ? 2 : 0));
      const seg = `<rect x="${labelW + x(acc)}" y="${y}" width="${w}" height="${barH}" rx="${j === arr.length - 1 ? 4 : 0}" fill="var(--s${PART_KEYS.indexOf(k) + 1})"><title>${esc(s.spot.name_vi)} · ${PART_VI[k]}: ${s.parts[k].toFixed(2)}</title></rect>`;
      acc += s.parts[k];
      return seg;
    }).join('');
    const neg = s.parts.events < 0 ? `<text x="${labelW + x(acc) + 34}" y="${y + 12}" class="warn">⛔ đóng cửa</text>` : '';
    return `<text x="${labelW - 8}" y="${y + 12}" text-anchor="end" class="lbl">${esc(s.spot.name_vi)} · ${dayLabel(s.date)}</text>${segs}<text x="${labelW + x(acc) + 6}" y="${y + 12}" class="val">${pct(s.total)}</text>${neg}`;
  }).join('\n');
  const grid = [0.25, 0.5, 0.75, 1].map(v => `<line x1="${labelW + x(v)}" x2="${labelW + x(v)}" y1="0" y2="${rows.length * rowH}" class="grid"/><text x="${labelW + x(v)}" y="${rows.length * rowH + 14}" text-anchor="middle" class="axis">${pct(v)}</text>`).join('');
  const legend = PART_KEYS.map((k, i) => `<span class="key"><i style="background:var(--s${i + 1})"></i>${PART_VI[k]}${k in WEIGHTS ? ` ×${WEIGHTS[k as keyof typeof WEIGHTS]}` : ' (±)'}</span>`).join('');

  const byDay = (s: ScoredDay) => plan.dates.map(d => plan.all.find(a => a.spot.id === s.spot.id && a.date === d));
  const table = rows.map(s => `<tr><td>${esc(s.spot.name_vi)}</td>${byDay(s).map(d => d
    ? `<td class="${d.date === s.date ? 'best' : ''}">${pct(d.total)}<small>${d.weather ? `${esc(weatherLabel(d.weather.code))} ${Math.round(d.weather.tmax)}° · ${d.weather.pop}%` : '—'}</small></td>`
    : '<td>—</td>').join('')}<td>${s.travel_min}'</td><td>${esc(s.season_note || '')}</td></tr>`).join('');
  const cards = plan.ranked.slice(0, 3).map((s, i) => `<article><h3>${i + 1}. ${esc(s.spot.name_vi)} <small>${esc(s.spot.name_jp)} · ${dayLabel(s.date)} · ${pct(s.total)} điểm</small></h3><ul>${s.reasons.map(r => `<li>${esc(r)}</li>`).join('')}${s.warnings.map(w => `<li class="w">⚠️ ${esc(w)}</li>`).join('')}</ul><a href="${esc(s.events.find(e => e.url)?.url || s.spot.url)}">${esc(s.spot.url)}</a></article>`).join('');
  const extras = plan.extras.length ? `<h2>Sự kiện khác cuối tuần này</h2><ul>${plan.extras.map(e => `<li><b>${esc(e.name_vi)}</b>${e.date ? ` (${dayLabel(e.date)})` : ''} — ${esc(e.why_vi)} ${e.url ? `<a href="${esc(e.url)}">nguồn</a>` : ''}</li>`).join('')}</ul>` : '';
  const meta = (plan.research ? `Research: ${esc(plan.research.model)} · ${plan.research.web_searches} lượt tìm web · $${plan.research.cost_usd.toFixed(3)}` : plan.research_error ? `Research lỗi: ${esc(plan.research_error)}` : 'Research web: tắt — xếp hạng theo thời tiết, mùa, khoảng cách')
    + (plan.prefs ? ` · Sở thích: ${esc(describePrefs(plan.prefs, PREF_TAG_VI))}` : '');

  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Đi chơi cuối tuần</title>
<style>
:root{color-scheme:light;--bg:#fff;--ink:#191919;--ink2:#666;--line:#e5e5e5;--best:#eef5ff;--s1:#257de0;--s2:#f47230;--s3:#00b894;--s4:#f2a600;--s5:#ee7fac;--s6:#008a17;--s7:#6a4ce2}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;--bg:#191919;--ink:#efefef;--ink2:#9c9c9c;--line:#333;--best:#1d2a3d;--s1:#338ced;--s2:#e76624;--s3:#00a888;--s4:#d28e05;--s5:#e24d8b;--s6:#0aac23;--s7:#9887ef}}
:root[data-theme="dark"]{color-scheme:dark;--bg:#191919;--ink:#efefef;--ink2:#9c9c9c;--line:#333;--best:#1d2a3d;--s1:#338ced;--s2:#e76624;--s3:#00a888;--s4:#d28e05;--s5:#e24d8b;--s6:#0aac23;--s7:#9887ef}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,sans-serif}
main{max-width:720px;margin:auto;padding:16px}h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 8px}
.sub{color:var(--ink2);font-size:13px}svg{width:100%;height:auto;overflow:visible}
.lbl,.val,.axis,.warn{font-size:12px;fill:var(--ink)}.axis{fill:var(--ink2)}.warn{fill:#ec4647}.grid{stroke:var(--line)}
.legend{display:flex;flex-wrap:wrap;gap:10px;font-size:12px;color:var(--ink2);margin:6px 0 10px}.key i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px}
.tbl{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid var(--line);padding:6px;text-align:left;vertical-align:top}
td small{display:block;color:var(--ink2)}td.best{background:var(--best);font-weight:600}
article{border:1px solid var(--line);border-radius:12px;padding:10px 14px;margin:10px 0}article h3{margin:0;font-size:16px}article small{color:var(--ink2);font-weight:400}
li.w{color:var(--ink2)}a{color:var(--s1);word-break:break-all}
</style></head><body><main>
<h1>🗺️ Đi chơi cuối tuần</h1>
<div class="sub">${plan.dates.map(dayLabel).join(' – ')} · từ ${esc(plan.home.label)} · ${meta}</div>
<h2>Top 3</h2>${cards}
<h2>Điểm từng nơi (ngày tốt nhất)</h2>
<div class="legend">${legend}</div>
<svg viewBox="0 0 ${W} ${rows.length * rowH + 20}" role="img" aria-label="Điểm thành phần của từng địa điểm">${grid}${bars}</svg>
<h2>So sánh các ngày</h2>
<div class="tbl"><table><thead><tr><th>Địa điểm</th>${plan.dates.map(d => `<th>${dayLabel(d)}</th>`).join('')}<th>Đi</th><th>Mùa</th></tr></thead><tbody>${table}</tbody></table></div>
${extras}
<p class="sub">Thời gian đi là ước tính theo khoảng cách. Thời tiết: Open-Meteo · Ngày lễ: holidays-jp · Tạo lúc ${esc(plan.generated_at)}</p>
</main></body></html>`;
}
