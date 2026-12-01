// End-to-end check of "đi chơi cuối tuần" against a running dev server (DEV_MODE, no LIFF_ID).
//   npm run dev                       # window 1
//   node scripts/outing-smoke.mjs     # window 2  [baseUrl] [city]
// Creates a test family in the LINE simulator, sets its area, asks "đi chơi", turns the admin switch on,
// previews, sends now, and prints a ✅/❌ line per step. Uses dev users only (U_smoke_parent, U_admin_smoke).
import { ensureEnvProxy } from './env-proxy.mjs';

ensureEnvProxy();
const base = process.argv[2] || 'http://localhost:3000';
const city = process.argv[3] || '府中市';
const parent = { 'content-type': 'application/json', 'x-dev-user-id': 'U_smoke_parent' };
const admin = { 'content-type': 'application/json', 'x-dev-user-id': 'U_admin_smoke' };

let failed = 0;
const check = (ok, label, detail = '') => { if (!ok) failed++; console.log(`${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`); };
const call = async (method, path, headers, body) => {
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};
const say = async text => {
  const r = await call('POST', '/api/dev/simulate', parent, { textMessage: text, asUserId: 'U_smoke_parent' });
  return (r.json.messages || []).map(m => m.text || '').join('\n');
};

// 1. Family: join → accept terms → invite code → area
await call('POST', '/api/dev/simulate', parent, { kind: 'join' });
await call('POST', '/api/dev/simulate', parent, { kind: 'postback', postbackData: 'action=accept_terms' });
await say('BETA2026');
const area = await say(`khu vực ${city}`);
check(/khu vực/i.test(area), `Đặt khu vực ${city}`, area.split('\n')[0]);

// 2. On-demand reply
const t0 = Date.now();
const idea = await say('đi chơi');
check(idea.includes('Gợi ý đi chơi cuối tuần'), `"đi chơi" trả lời (${Date.now() - t0} ms)`, idea.split('\n').slice(0, 4).join(' | '));

// 2b. This weekend's wishes
const wish = await say('đi chơi công viên, Takao');
check(wish.includes('Đã ghi cho cuối tuần này') && /1️⃣ Núi Takao/.test(wish), '"đi chơi công viên, Takao" (sở thích)', wish.split('\n')[0]);
check((await say('đi chơi xóa')).includes('Đã xóa'), '"đi chơi xóa"');

// 3. Family opt-out / opt-in
check((await say('đi chơi tắt')).includes('ĐÃ TẮT'), '"đi chơi tắt"');
check((await say('đi chơi bật')).includes('ĐANG BẬT'), '"đi chơi bật"');

// 4. Admin switch
const off = await call('PUT', '/api/admin/outing', admin, { weekly_enabled: false });
check(off.status === 200 && off.json.settings?.outing_weekly_enabled === false, 'Admin tắt gửi hằng tuần');
const on = await call('PUT', '/api/admin/outing', admin, { weekly_enabled: true });
check(on.status === 200 && on.json.settings?.outing_weekly_enabled === true, 'Admin bật gửi hằng tuần');
const st = await call('GET', '/api/admin/outing', admin);
check(st.json.families?.with_region >= 1, 'Trạng thái admin', `AI=${st.json.llm}, ${st.json.families?.with_region} gia đình có khu vực, ${st.json.families?.cities} thành phố`);

// 5. Preview (nothing sent) → chart data
const pv = await call('POST', '/api/admin/outing/preview', admin, {});
check(pv.status === 200 && pv.json.top?.length > 0, 'Xem trước', pv.json.error || '');
for (const s of (pv.json.top || []).slice(0, 5)) {
  const bar = '█'.repeat(Math.round(s.total * 30));
  console.log(`   ${String(Math.round(s.total * 100)).padStart(3)} ${bar} ${s.name_vi} (${s.date.slice(5)}, ~${s.travel_min}′)`);
}
if (pv.json.research) console.log(`   AI: ${pv.json.research.model} · ${pv.json.research.web_searches} lượt tìm · $${pv.json.research.cost_usd.toFixed(3)}`);

// 6. Send now (same code path as the Friday job)
const sent = await call('POST', '/api/admin/outing/send', admin, {});
const r = sent.json.result || {};
check(sent.status === 200 && r.sent >= 1, 'Gửi ngay', `gửi ${r.sent}, thành phố ${r.cities}, hết quota ${r.skipped_quota}, chưa có khu vực ${r.skipped_no_region}, $${r.cost_usd}`);

console.log(failed ? `\n${failed} bước lỗi` : '\nTất cả OK. Mở http://localhost:3000 → Cài đặt → LINE Test Lab để xem tin; ?dev_user=U_admin1 → Quản trị → Tổng quan để xem công tắc.');
process.exit(failed ? 1 : 0);
