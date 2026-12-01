# 🇯🇵 Giấy Tờ Nhật — Trợ lý giấy tờ Nhật cho gia đình Việt (LINE Beta)

Chụp お便り, giấy 役所, form… gửi vào group LINE gia đình → bot trả lời tiếng Việt: **giấy gì, cần làm gì, hạn khi nào, cần chuẩn bị gì**. Hạn & sự kiện tự vào lịch điện thoại. Có chế độ **chỉ dịch** từng dòng. Beta ~20 gia đình, kiểm soát bằng mã mời.

## Tính năng

| Cho gia đình | Cho người vận hành |
|---|---|
| Đọc ảnh/PDF (1–6 trang) → tóm tắt, việc cần làm, hạn, đồ cần mang | Mã mời + giới hạn số gia đình, quota giấy/tháng |
| Lịch điện thoại (iPhone / Google) tự cập nhật, nhắc trước 1 ngày | Ngân sách Claude/tháng, tự dừng khi chạm trần |
| **Chỉ dịch**: dịch từng dòng Nhật → Việt, không lưu | Cảnh báo LINE cho admin: ngân sách 80%/100%, quota push 80%, lỗi tăng đột biến |
| Tag bot trong chat → đề xuất lưu lịch từ ~10 tin gần nhất |
| Chống trùng khi nhiều người gửi cùng một giấy | Dashboard admin chỉ có số liệu, **không xem được nội dung** |
| App trong LINE (LIFF): việc sắp tới, giấy tờ, sửa ngày, chụp giấy | CLI: mã mời, gia đình, chi phí (biểu đồ), dọn dữ liệu |
| `/soạn`: soạn tin kính ngữ gửi cô giáo | Test đầy đủ + script deploy/setup chạy lại được |
| Nhắc sáng 7:00 qua LINE (tự chọn bật) | |
| **Gợi ý đi chơi cuối tuần**: `đi chơi` hoặc tin thứ Sáu — 3 chỗ gần nhà hợp thời tiết, mùa, sự kiện ([chi tiết](docs/outing-weekend.md)) | Bật/tắt gửi hằng tuần + AI tìm sự kiện, xem trước, gửi ngay (tab Tổng quan) |
| **Bản tin chính sách cá nhân hóa**: tab "Chính sách" + `có gì mới` + push 🔴 + nhắc hạn visa, bằng lái, 住民税 + chấm đỏ rich menu ([chi tiết](docs/policy-newsletter.md)) | Đọc 8 nguồn chính thức → AI soạn nháp → **admin duyệt** mới gửi (`npm run policy`) |

## Kiến trúc

```mermaid
flowchart LR
  subgraph LINE
    G[Group / chat 1:1] -- ảnh · lệnh --> W
    L[LIFF app] -- ảnh · thao tác --> API
  end
  subgraph CR[Cloud Run · Tokyo · 1 instance]
    W[/webhook\nverify chữ ký/] --> B[Bot]
    B --> AG[Gộp trang\nimageSet / 15s]
    AG --> IN[ingest:\nquota · ngân sách · chống trùng]
    API[/api/*\nverify ID token LINE/] --> IN
    API --> TR[Chỉ dịch]
    B --> TR
    ICS[/ics + /cal/]
  end
  IN --> H[Claude Haiku 5.5]
  IN -- 役所 / form / y tế\nhoặc tin cậy < 0.7 --> S[Claude Sonnet 5.5]
  TR --> H
  IN & ICS & API <--> F[(Firestore\nTTL 90 ngày)]
  Cal[iPhone / Google Calendar] --> ICS
  Sch[Cloud Scheduler] -- mỗi giờ --> CL[/tasks/cleanup/]
  Sch -- 7:00 JST --> DG[/tasks/digest/]
```

| Thành phần | File |
|---|---|
| Lệnh LINE, onboarding, quota/ngân sách, cảnh báo admin, nhắc sáng | `src/server/bot.ts` |
| Đọc giấy bằng Claude, routing Haiku→Sonnet, chi phí | `src/server/extract.ts` |
| Chỉ dịch | `src/server/translate.ts` |
| Tag bot → đề xuất lịch từ chat (lịch sử 10 tin trong RAM) | `src/server/chat.ts` |
| Chống trùng (hash ảnh · cùng giấy · lịch) | `src/server/dedupe.ts` |
| Gộp ảnh nhiều trang | `src/server/aggregator.ts` |
| Lịch ICS (RFC 5545) + trang "Thêm vào lịch" | `src/server/ics.ts`, `src/server/calendarPage.ts` |
| Phân loại rác: nhận diện, luật quốc gia, khớp từ điển, soạn câu trả lời | `src/server/lens/gomi/*` |
| Master data rác: sync dữ liệu mở, duyệt, rollback | `src/server/lens/masterdata/*`, `scripts/data.ts`, `data/sources/*.json` |
| Đi chợ: bảng nguyên liệu/món/đồ thay thế, đọc nhãn, luật an toàn | `src/server/lens/grocery/*`, `data/grocery/*.json`, `scripts/grocery.ts` |
| Khu vực (thành phố + 町丁目), danh sách thành phố, thông tin 粗大ごみ | `src/server/lens/regions.ts`, `data/cities.json`, `data/city-info.json` |
| Lịch đổ rác: đọc "月・木 / 第2・4水", ngày kế tiếp, ICS | `src/server/lens/masterdata/scheduleRule.ts`, `src/server/lens/gomi/schedule.ts`, `gomiIcs.ts` |
| HTTP routes | `src/server/app.ts` |
| Lưu trữ: Firestore / file JSON (dev) / memory (test) | `src/server/db/*` |
| App LIFF (mobile) | `src/components/mobile/FamilyApp.tsx`, `src/App.tsx` |
| Trang quyền riêng tư (công khai) | `src/components/PrivacyAndGuideView.tsx` |

## Lệnh trong LINE

| Gõ / bấm | Tác dụng |
|---|---|
| *(gửi ảnh/PDF)* | Đọc & thêm lịch. Nhiều ảnh gửi liền nhau = 1 giấy |
| `@tên bot` + lời nhắn (vd: `@Kami Việt lưu lịch giúp`), hoặc tag khi trả lời 1 tin | Đọc ~10 tin gần nhất (chỉ RAM), đề xuất ngày/hạn → **✅ Thêm vào lịch** mới lưu |
| `rác` rồi gửi ảnh / gõ tên · `rác pin sạc` | Phân loại rác: loại, cách bỏ, cảnh báo 家電4品目/pin/bình xịt. Chế độ 5 phút, hỏi nhiều món liên tiếp; `hủy` để thoát. Tính lượt riêng (`LOOKUP_QUOTA`, mặc định 60/tháng), không trừ quota giấy |
| `đi chợ` rồi chụp nhãn / gõ tên món / `thay rau răm` · `đi chợ phở bò` · `/chợ …` | Đi chợ Nhật: đọc nhãn sản phẩm (hạn dùng, bảo quản, mục dị ứng chép nguyên văn — không bao giờ kết luận "an toàn"), danh sách đồ cần mua theo nơi bán cho 20 món Việt, đồ thay thế. Gõ chữ không gọi model, không tốn lượt; ảnh nhãn tính vào `LOOKUP_QUOTA` |
| `lịch rác` | Link thêm lịch đổ rác của khu vào lịch điện thoại (feed riêng `/ics/<token>.gomi.ics`, nhắc 20:00 tối hôm trước) |
| *(gửi vị trí LINE)* · `khu vực` · `khu vực <tên thành phố> [町丁目]` | Đặt thành phố + khu (町丁目) để tra rác đúng nơi. Từ vị trí LINE bot **đề xuất** thành phố để bạn bấm xác nhận; không lưu tọa độ/số nhà |
| `dịch` rồi gửi ảnh · `dịch <chữ Nhật>` | Chỉ dịch từng dòng (không lưu, không tính quota) |
| `lịch` | Trang "Thêm vào lịch iPhone / Google" |
| `đi chơi` · `đi chơi công viên, Takao, chủ nhật` · `đi chơi xóa` · `đi chơi bật/tắt` | Gợi ý chỗ đi cuối tuần gần nhà (cần `khu vực`) · theo sở thích tuần này · bỏ sở thích · nhận/không nhận tin thứ Sáu 17:05 ([chi tiết](docs/outing-weekend.md)) |
| `menu`, `?`, `@tên bot` | Hiện các nút bấm (trong group không có rich menu) |
| `/soạn <tiếng Việt>` | Soạn tin kính ngữ gửi cô giáo + dịch ngược |
| `trạng thái` · `đặt tên <tên>` · `nhắc sáng bật/tắt` | Quota · tên gia đình · nhắc 7:00 |
| `xóa dữ liệu` | Xóa toàn bộ (xác nhận trong 5 phút), đổi link lịch |
| `hướng dẫn` · `/whoami` | Trợ giúp · xem userId (để cấu hình admin) |

Trong group, bot **im lặng** với tin nhắn thường. Chat 1:1 có **rich menu** 6 nút (`assets/richmenu.png`).

## Chạy local (không cần LINE/Claude)

```bash
npm install
npm run dev     # http://localhost:3000 — mock Claude, dữ liệu ở .data/dev-db.json
```

Cài đặt → **LINE Test Lab**: Join → Đồng ý → `BETA2026` → gửi giấy mẫu. Đổi người dùng bằng `?dev_user=U_xxx` (`U_admin…` = admin). Có `ANTHROPIC_API_KEY` trong `.env` thì ảnh/PDF thật sẽ được Claude đọc.

## Scripts

> Windows: chạy trong **Git Bash** (không phải PowerShell). `npm run data` / `outing` tự bật proxy của Node khi có `HTTPS_PROXY` (vd. môi trường cloud); ở máy thường không làm gì.

| Lệnh | Dùng khi |
|---|---|
| `npm run check` | typecheck + test + build — chạy trước mỗi lần deploy |
| `npm run try-extract -- a.jpg b.jpg [--json] [--ics]` | Thử đọc giấy thật: reply LINE, model, token, chi phí |
| `PROJECT_ID=... bash scripts/deploy.sh` | Dựng toàn bộ GCP lần đầu (API, SA, Firestore+TTL, secrets, Cloud Run, Scheduler) |
| `PROJECT_ID=... bash scripts/deploy.sh --deploy-only` | Cập nhật code; giữ nguyên LIFF_ID/ADMIN_USER_IDS đã đặt; tạo lại job Scheduler |
| `npx tsx scripts/line-setup.ts <url>` | Gắn webhook, test chữ ký, kiểm tra chế độ Bot, quota push |
| `npx tsx scripts/richmenu.ts` | Cài rich menu (cần `LINE_CHANNEL_ACCESS_TOKEN`, `LIFF_ID`) |
| `npm run policy -- fetch --dry` · `fetch` · `list` · `show <id>` · `approve <id>` · `reject <id>` · `tier <userId> premium` · `stats` | Bản tin chính sách: xem nguồn, tạo bản nháp, duyệt, gói, biểu đồ ([docs](docs/policy-newsletter.md)) |
| `npm run data -- discover <ckan-api> --query ごみ` · `scaffold <id> --city <JIS> --kind … (--ckan <api> --dataset <tên> \| --file x.csv --url <trang>) [--write]` | Nhập dữ liệu một thành phố: tìm dataset, tự phác thảo `data/sources/<id>.json` (mã hóa, cột, loại rác, ô lịch) — xem runbook trong `docs/design-lens-garbage-grocery.md` §5. Trang HTML (không có CSV): adapter `html_items_v1` / `html_schedule_v1`, `urls` cho nhiều trang (ví dụ `data/sources/edogawa-*.json`) |
| `npm run data -- review <id>` | Trước khi `publish`: phân bố loại, nhãn của thành phố → loại, cách thành phố xếp pin/bình xịt/bật lửa |
| `npm run data -- inspect <id> [--file x.csv]` · `sync <id>\|--all [--dry-run]` · `diff` · `publish` · `reject` · `rollback` · `status` · `check-links` | Master data (từ điển rác từ dữ liệu mở): xem file nguồn, đồng bộ, duyệt/rollback — xem `docs/design-lens-garbage-grocery.md` §5 |
| `npm run lens -- "pin sạc" --city 12345` · `--file anh.jpg` | Thử module phân loại rác từ terminal (dùng Claude nếu có `ANTHROPIC_API_KEY`, không thì mock); đọc master data đã `publish` |
| `npm run grocery -- check` · `list --status draft` · `verify <id> --table <t> --by <tên>` · `export` · `ask "phở bò"` | Duyệt bảng đi chợ (Claude soạn → admin kiểm → `verified`), xuất CSV để xem bằng bảng tính, thử câu trả lời |
| `npm run outing -- --home 東京都府中市 [--kids 3,6] [--want "công viên, Takao"] [--research] [--line] [--open]` | Thử gợi ý đi chơi cuối tuần: bảng điểm + biểu đồ, tin LINE, báo cáo HTML |
| `npm run admin -- unknown [--top 30]` | Đồ người dùng hỏi mà từ điển thành phố chưa có (admin bổ sung) |
| `npm run admin -- invite:create DOT1-HOA --max 5` | Tạo mã mời (`invite:list`, `invite:disable`) |
| `npm run admin -- usage` | Biểu đồ chi phí / push / loại giấy / độ chính xác |
| `npm run admin -- families` · `quota <id> <n>` · `cleanup` | Vận hành |

Admin CLI với dữ liệu thật: `STORAGE=firestore GOOGLE_CLOUD_PROJECT=<id>` + `gcloud auth application-default login`.
Lấy token LINE đang dùng mà không cần copy: `export LINE_CHANNEL_ACCESS_TOKEN=$(gcloud secrets versions access latest --secret=line-channel-token)`.

## Deploy production

1. **LINE OA Manager** (trình duyệt máy tính) → Settings: *Account settings* → cho phép tham gia group · *Response settings* → Chat **Off**, Greeting/Auto-response **Off** · *Messaging API* → Enable.
2. **LINE Developers** → channel bot: lấy **Channel secret** (Basic settings) + **Channel access token (long-lived)** (Messaging API).
3. `PROJECT_ID=<id> bash scripts/deploy.sh` — nhập 3 khóa khi được hỏi. Key Anthropic cấp tổ chức (lỗi *"not scoped to a workspace"*): tạo key trong workspace, hoặc thêm `ANTHROPIC_WORKSPACE_ID=wrkspc_…`.
4. `npx tsx scripts/line-setup.ts <url>` → bật **Webhooks** trong Response settings.
5. **LIFF**: Provider → *Create channel* → **LINE Login** (web app) → tab LIFF → Add: Size *Full*, Endpoint = URL Cloud Run, scope `openid profile` → **Publish** channel. Rồi `LIFF_ID=… ADMIN_USER_IDS=U… bash scripts/deploy.sh --deploy-only`.
6. `python3 scripts/make-richmenu-dot.py && npx tsx scripts/richmenu.ts` (menu thường + menu chấm đỏ cho tin chính sách) · tạo mã mời · gửi `docs/invite-message.md`.

> Cloud Run `--max-instances=1 --no-cpu-throttling`: webhook trả 200 ngay rồi xử lý nền; gộp trang, chống trùng sự kiện, chế độ dịch nằm trong RAM. Đủ cho 20 gia đình; scale ngang cần Cloud Tasks.

## Chi phí ước tính (20 gia đình × 50 giấy = 1.000 giấy/tháng)

Haiku 5.5 $0.10/$0.50, Sonnet 5.5 $2/$10 per 1M token; giả định 1 trang ≈ 1.500 token vào / 600 ra, giấy chuyển Sonnet đã chạy Haiku trước. Thinking tính như output nên thực tế có thể ~1.5–2× — đo bằng `try-extract`. "Chỉ dịch" ≈ $0.001–0.003/lần.

```mermaid
xychart-beta
  title "Chi phí Claude / tháng theo tỷ lệ giấy chuyển Sonnet (USD, ngân sách $20)"
  x-axis ["0% Sonnet", "20%", "40%", "60%", "100%"]
  y-axis "USD" 0 --> 20
  bar [0.45, 2.25, 4.05, 5.85, 9.45]
  line [20, 20, 20, 20, 20]
```

**LINE push** (200 tin/tháng gói free) chỉ dùng khi: reply token hết hạn, nhắc sáng (tự chọn, giữ lại 20 tin dự phòng), cảnh báo admin. Nhắc hạn chính đi qua **lịch điện thoại**.

## Lịch ICS

- Bot gửi trang `/cal/<token>` (mở ngoài LINE): **Thêm vào lịch iPhone** (`webcal://` → Đăng ký) và **Google Calendar** (chỉ hoạt động ở giao diện máy tính — trang có hướng dẫn). Feed: `/ics/<token 192-bit>.ics`.
- Có giờ → `TZID=Asia/Tokyo`; không giờ → cả ngày. Hạn = sự kiện `[HẠN] …`, ẩn khi tick xong. Ngày không chắc có `[?]`.
- iPhone: VALARM nhắc trước 1 ngày. Google: dùng nhắc mặc định của người dùng, refresh vài giờ/lần.

## Riêng tư

Ảnh không lưu (chỉ RAM; "chỉ dịch" giữ tối đa 10 phút) · nội dung tự xóa sau 90 ngày · `xóa dữ liệu` xóa ngay + đổi link lịch · bot bị xóa khỏi group → xóa sau 7 ngày · mọi truy vấn lọc theo `family_id`, LIFF chỉ cho thành viên group · admin chỉ thấy số liệu. Hồ sơ chính sách (visa, ngày hết hạn, nơi ở, có con) là dữ liệu **theo người dùng**, tự nhập, xóa được trong tab "Chính sách"; lệnh `xóa dữ liệu` của gia đình không xóa hồ sơ này. Trang công khai cho gia đình: `/?tab=privacy`.

## Test

```bash
npm test                                                     # tất cả (memory)
gcloud emulators firestore start --host-port=127.0.0.1:8089  # cửa sổ 1 (cần: gcloud components install cloud-firestore-emulator)
FIRESTORE_EMULATOR_HOST=127.0.0.1:8089 npm test              # cửa sổ 2: chạy thêm bộ test hợp đồng cho Firestore
```

## Checklist trước khi mời gia đình

- [ ] `npm run check` xanh
- [ ] `try-extract` với 5–10 giấy thật (お便り, 献立表, 役所, form, giấy khám) — kiểm tra ngày tháng
- [ ] `line-setup` tất cả ✅, rich menu đã cài
- [ ] Group thử: đồng ý → mã mời → gửi ảnh → thêm lịch iPhone & Google → `dịch` → 2 người gửi cùng giấy
- [ ] `xóa dữ liệu` → link lịch cũ trả 404
- [ ] Spend limit trong Anthropic Console · mã mời riêng cho đợt đầu
