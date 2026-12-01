import React, { useEffect, useState } from 'react';
import { AlertTriangle, Eye, MapPinned, Send } from 'lucide-react';
import { apiFetch } from '../lib/api.ts';
import { AppSettings } from '../types/index.ts';
import { Button, Group, Notice, Row, Section, Switch } from './ui/kit.tsx';

/**
 * Admin: weekend outing suggestions ("đi chơi cuối tuần").
 * Master switch for the Friday push, AI web research switch, last run, preview (sends nothing), send now.
 */
interface OutingStatus {
  settings: AppSettings;
  llm: 'claude' | 'off';
  schedule: string;
  families: { active: number; with_region: number; opted_out: number; cities: number; with_prefs?: number };
}

interface Preview {
  home: string;
  dates: string[];
  text: string;
  research: { model: string; cost_usd: number; web_searches: number } | null;
  top: Array<{ id: string; name_vi: string; date: string; total: number; travel_min: number; cost_yen?: number; parts: Record<Part, number> }>;
}

type Part = 'weather' | 'season' | 'travel' | 'cost' | 'kids' | 'crowd' | 'events' | 'prefs';
const PARTS: Array<{ key: Part; label: string; color: string }> = [
  { key: 'weather', label: 'Thời tiết', color: 'var(--viz-1, #257de0)' },
  { key: 'season', label: 'Mùa', color: 'var(--viz-2, #f47230)' },
  { key: 'travel', label: 'Gần', color: 'var(--viz-3, #00b894)' },
  { key: 'cost', label: 'Rẻ', color: 'var(--viz-4, #f2a600)' },
  { key: 'kids', label: 'Hợp trẻ', color: 'var(--viz-5, #ee7fac)' },
  { key: 'crowd', label: 'Vắng', color: 'var(--viz-6, #008a17)' },
  { key: 'events', label: 'Sự kiện', color: 'var(--viz-7, #6a4ce2)' },
  { key: 'prefs', label: 'Sở thích', color: 'var(--viz-8, #ec4647)' },
];

const fmtDateTime = (iso?: string) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleString('vi-VN', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' });
};
const dow = (d: string) => ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'][new Date(`${d}T00:00:00Z`).getUTCDay()];

/** Stacked bar per spot: what made the score (weights 0.35/0.25/0.2/0.1/0.1 + event bonus). */
const ScoreBars: React.FC<{ top: Preview['top'] }> = ({ top }) => (
  <div className="space-y-2 px-4 py-3">
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-caption text-ink-2">
      {PARTS.map((p) => (
        <span key={p.key} className="flex items-center gap-1"><i className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: p.color }} />{p.label}</span>
      ))}
    </div>
    {top.slice(0, 6).map((s) => (
      <div key={s.id} title={PARTS.map((p) => `${p.label} ${(s.parts[p.key] ?? 0).toFixed(2)}`).join(' · ')}>
        <div className="flex items-baseline justify-between text-footnote">
          <span className="truncate">{s.name_vi} · {dow(s.date)} · ~{s.travel_min}′{s.cost_yen ? ` · ~${s.cost_yen.toLocaleString('ja-JP')}¥` : ''}</span>
          <span className="font-semibold tabular-nums">{Math.round(s.total * 100)}</span>
        </div>
        <div className="mt-1 flex h-2 gap-[2px] overflow-hidden rounded-full bg-sunken">
          {PARTS.filter((p) => (s.parts[p.key] ?? 0) > 0).map((p) => (
            <div key={p.key} style={{ width: `${(s.parts[p.key] / 1.15) * 100}%`, background: p.color }} />
          ))}
        </div>
      </div>
    ))}
  </div>
);

export const OutingAdminPanel: React.FC<{ onToast: (msg: string) => void }> = ({ onToast }) => {
  const [status, setStatus] = useState<OutingStatus | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState<'preview' | 'send' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    const res = await apiFetch('/api/admin/outing');
    if (res.ok) setStatus(await res.json());
  };
  useEffect(() => { void load(); }, []);

  const save = async (patch: { weekly_enabled?: boolean; research_enabled?: boolean }) => {
    const res = await apiFetch('/api/admin/outing', { method: 'PUT', body: JSON.stringify(patch) });
    if (!res.ok) return onToast('Không lưu được cài đặt.');
    await load();
    if (patch.weekly_enabled !== undefined) onToast(patch.weekly_enabled ? 'Đã bật gửi gợi ý đi chơi mỗi thứ Sáu.' : 'Đã tắt gửi gợi ý đi chơi.');
    if (patch.research_enabled !== undefined) onToast(patch.research_enabled ? 'Đã bật tìm sự kiện bằng AI.' : 'Đã tắt tìm sự kiện bằng AI.');
  };

  const runPreview = async () => {
    setBusy('preview');
    setError(null);
    const res = await apiFetch('/api/admin/outing/preview', { method: 'POST', body: JSON.stringify({}) });
    setBusy(null);
    if (!res.ok) return setError((await res.json().catch(() => ({}))).error || 'Không tạo được bản xem trước.');
    setPreview(await res.json());
  };

  const sendNow = async () => {
    if (!status) return;
    const n = status.families.with_region - status.families.opted_out;
    if (!window.confirm(`Gửi gợi ý đi chơi ngay cho ~${n} gia đình? (mỗi gia đình tốn 1 tin LINE chủ động)`)) return;
    setBusy('send');
    const res = await apiFetch('/api/admin/outing/send', { method: 'POST', body: JSON.stringify({}) });
    setBusy(null);
    const j = await res.json().catch(() => ({}));
    onToast(res.ok ? `Đã gửi ${j.result?.sent ?? 0} gia đình.` : 'Gửi không thành công.');
    await load();
  };

  if (!status) return null;
  const s = status.settings;
  const run = s.outing_last_run;
  const noRegion = status.families.active - status.families.with_region;

  return (
    <Section title="Gợi ý đi chơi cuối tuần" footer="Xếp hạng theo thời tiết từng nơi, mùa, khoảng cách, độ đông. AI chỉ thêm sự kiện/đóng cửa có nguồn; 1 lần tìm/thành phố/tuần.">
      <Group>
        <Row
          leading={<MapPinned className="h-5 w-5 text-brand-600" />}
          title="Tự gửi mỗi tuần"
          subtitle={`${status.schedule} · ${status.families.with_region - status.families.opted_out} gia đình · ${status.families.cities} thành phố${status.families.with_prefs ? ` · ${status.families.with_prefs} nhà có sở thích tuần này` : ''}`}
          trailing={<Switch checked={s.outing_weekly_enabled} onChange={(v) => save({ weekly_enabled: v })} label="Tự gửi gợi ý đi chơi mỗi tuần" />}
        />
        <Row
          title="Tìm sự kiện bằng AI"
          subtitle={status.llm === 'claude' ? 'Lễ hội, đèn, đóng cửa, đang hot · vài cent/thành phố/tuần' : 'Chưa có ANTHROPIC_API_KEY — chỉ dùng thời tiết + mùa'}
          trailing={<Switch checked={s.outing_research_enabled && status.llm === 'claude'} onChange={(v) => status.llm === 'claude' && save({ research_enabled: v })} label="Tìm sự kiện bằng AI" />}
        />
        <Row
          title="Lần chạy gần nhất"
          subtitle={run
            ? `${fmtDateTime(run.at)} · gửi ${run.sent}${run.personal ? ` (${run.personal} theo sở thích)` : ''} · hết quota ${run.skipped_quota} · tắt ${run.opted_out} · chưa có khu vực ${run.skipped_no_region} · $${run.cost_usd.toFixed(3)}${run.errors ? ` · lỗi ${run.errors}` : ''}`
            : 'Chưa chạy lần nào'}
        />
      </Group>

      {noRegion > 0 && (
        <div className="mt-3">
          <Notice tone="warn" icon={AlertTriangle}>{noRegion} gia đình chưa đặt khu vực nên sẽ không nhận (gia đình gõ “khu vực &lt;thành phố&gt;”).</Notice>
        </div>
      )}

      <div className="mt-3 flex gap-2">
        <Button variant="secondary" icon={Eye} loading={busy === 'preview'} onClick={runPreview}>Xem trước</Button>
        <Button variant="secondary" icon={Send} loading={busy === 'send'} disabled={status.families.with_region === 0} onClick={sendNow}>Gửi ngay</Button>
      </div>
      {error && <div className="mt-3"><Notice tone="danger" icon={AlertTriangle}>{error}</Notice></div>}

      {preview && (
        <div className="mt-3 overflow-hidden rounded-card border border-line bg-surface">
          <div className="px-4 pt-3 text-footnote text-ink-2">
            {preview.home} · {preview.dates.map((d) => `${dow(d)} ${d.slice(8)}/${d.slice(5, 7)}`).join(', ')}
            {preview.research ? ` · AI ${preview.research.web_searches} lượt tìm` : ' · chưa có kết quả AI tuần này'}
          </div>
          <ScoreBars top={preview.top} />
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap border-t border-line px-4 py-3 font-sans text-footnote">{preview.text}</pre>
        </div>
      )}
    </Section>
  );
};
