# 🗺️ Gợi ý đi chơi cuối tuần

Mỗi **thứ Sáu 17:05 (JST)** bot gửi vào group LINE 3 chỗ đi chơi cuối tuần gần nhà, hợp **thời tiết từng nơi**, **mùa** (lá đỏ, đèn, hoa…), **khoảng cách**, **độ đông** và **sự kiện tuần đó** (AI tìm web). Admin bật/tắt ở **Quản trị → Tổng quan → Gợi ý đi chơi cuối tuần**.

## Luồng

```mermaid
flowchart LR
  S[Cloud Scheduler\nT6 17:05] --> T[/tasks/outing/]
  T --> SW{Admin bật?}
  SW -- tắt --> X[không làm gì]
  SW -- bật --> G[Nhóm gia đình\ntheo thành phố]
  G --> P[Planner / thành phố]
  P --> W[Open-Meteo\nthời tiết từng nơi]
  P --> H[holidays-jp\nngày lễ]
  P --> GE[GSI\ntên TP → tọa độ]
  P --> SC[Chấm điểm\n22 địa điểm]
  SC --> R{AI research bật\n& còn ngân sách?}
  R -- có --> C[Claude + web_search\nlễ hội · đóng cửa · hot\n1 lần/TP/tuần, cache]
  C --> SC2[Chấm lại]
  R -- không --> M
  SC2 --> M[Tin LINE tiếng Việt]
  M --> L[push từng gia đình\ngiữ 20 tin dự phòng]
```

## Chấm điểm (không dùng AI → giải thích được, test được)

```mermaid
pie showData
  title Trọng số điểm (tổng 1.0, + thưởng sự kiện / sở thích)
  "Thời tiết tại nơi đến" : 30
  "Đúng mùa" : 20
  "Gần nhà" : 15
  "Chi phí (rẻ hơn = cao hơn)" : 15
  "Hợp trẻ nhỏ" : 10
  "Vắng người" : 10
```

| Thành phần | Cách tính |
|---|---|
| Thời tiết | Ngoài trời: trừ theo % mưa, lạnh < 10°C, nóng > 30°C; núi: gió > 35 km/h, tuyết. Nơi ngắm Phú Sĩ: +0.1 khi trời quang. Trong nhà: mưa càng to càng được ưu tiên |
| Mùa | Trong khung mùa của nơi đó (`data/outing/spots.json`) = 1, ngoài khung = `base` |
| Gần | ≤ 30 phút = 1 → 3 giờ = 0 (ước tính theo khoảng cách) |
| Chi phí | Cả nhà, không tính ăn trưa: 0¥ = 1 → ≥ 25.000¥ = 0 (xem "Chi phí chuyến đi"). Nơi ngoài danh sách (chưa rõ giá vé) = 0.5 |
| Hợp trẻ | Tuổi tối thiểu, xe nôi |
| Vắng | Độ nổi tiếng, ngày lễ / cuối tuần dài, đang mùa |
| Sự kiện (AI) | +0.08/sự kiện (tối đa 0.15); **đóng cửa −0.5** |
| Sở thích | Nơi gia đình muốn đi **+0.3** (luôn hiện, kể cả xa); mỗi kiểu chơi khớp +0.06 (tối đa 0.12), không khớp −0.05; muốn "trong nhà" mà nơi ngoài trời −0.1; "gần nhà" ưu tiên ≤ 60 phút |

AI chỉ **thêm/bớt điểm** — không tự thêm địa điểm vào bảng xếp hạng. Kết quả AI được lọc: id lạ, link không phải http(s), ngày ngoài cuối tuần → bỏ.

## Sở thích tuần này (`đi chơi <...>`)

```mermaid
flowchart LR
  U["đi chơi công viên, Takao, chủ nhật thôi"] --> P[Đọc sở thích\nClaude nếu có key · từ khóa nếu không]
  P --> S[(Lưu trên gia đình\nđến hết CN)]
  S --> R1[Trả lời ngay: xếp hạng theo ý]
  S --> Q{Tin thứ Sáu\ncòn chưa gửi?}
  Q -- còn --> F[T6: research riêng\ntheo sở thích + gửi]
  Q -- đã qua / tắt --> B[Research nền ngay\n→ push kết quả\ntối đa 2 lần/cuối tuần]
```

| Gõ | Hiểu thành |
|---|---|
| `đi chơi công viên` · `cong vien` | kiểu chơi: công viên |
| `đi chơi trong nhà` · `nếu mưa thì trong nhà` | trong nhà (nơi ngoài trời bị trừ điểm) |
| `đi chơi ngắm cảnh, chủ nhật thôi` | ngắm cảnh, chỉ xếp hạng ngày CN |
| `đi chơi Takao, Kawaguchiko` · `高尾山` | nơi muốn đi (trong danh sách) → lên đầu |
| `đi chơi Disneyland` | nơi ngoài danh sách: Claude cho tên Nhật + tọa độ gần đúng → có thời tiết, khoảng cách, research |
| `đi chơi xóa` | bỏ sở thích |

Kiểu chơi: công viên · trong nhà · ngắm cảnh · leo núi · biển/hồ/suối · động vật · khu vui chơi · onsen · ngắm đèn · hoa/lá · phố cổ/ăn uống · bảo tàng · gần nhà. Từ không dấu chỉ khớp khi không thể nhầm ("mua" có thể là mưa/mùa/mua → bỏ qua).

Research: mỗi thành phố 1 lần chung/tuần; gia đình có sở thích thêm 1 lần riêng (cache theo sở thích), chỉ gửi **tên nơi + kiểu chơi** cho Claude, không gửi nguyên câu chat.

## Bật / tắt

| Ai | Ở đâu | Tác dụng |
|---|---|---|
| Admin | Quản trị → Tổng quan → **Tự gửi mỗi tuần** | Công tắc chính (mặc định **tắt**) |
| Admin | **Tìm sự kiện bằng AI** | Tắt = chỉ thời tiết + mùa (0 đồng) |
| Admin | **Xem trước** / **Gửi ngay** | Xem tin + biểu đồ điểm (không gửi) / gửi ngay cho mọi gia đình |
| Gia đình | `đi chơi` | Xem gợi ý ngay (reply, miễn phí, dùng lại kết quả AI tuần này nếu có) |
| Gia đình | `đi chơi tắt` / `đi chơi bật` | Không nhận / nhận lại tin thứ Sáu |
| Gia đình | `đi chơi <sở thích>` / `đi chơi xóa` | Gợi ý theo ý tuần này (xem trên) / bỏ |

Gia đình cần đặt **khu vực** (`khu vực <thành phố>`); chỉ **tên thành phố** được gửi tới GSI/Claude, không gửi 町丁目.

## Gia đình dùng thế nào

```mermaid
sequenceDiagram
  actor F as Gia đình (group LINE)
  participant B as Bot
  Note over F,B: Lần đầu
  F->>B: khu vực Fuchu
  B-->>F: ✅ Đã đặt khu vực
  F->>B: đi chơi 2 lớn, bé 3 và 6 tuổi
  B-->>F: 👨‍👩‍👧 Đã lưu (dùng mãi cho chi phí) + 3 gợi ý + nút bấm
  Note over F,B: Mỗi tuần
  B->>F: T6 17:05 — 3 chỗ hợp thời tiết, mùa, túi tiền + nút bấm
  F->>B: [bấm 🌳 Công viên] hoặc gõ "đi chơi Takao, dưới 1 man, chủ nhật"
  B-->>F: Xếp hạng lại theo ý (ngay)
  B->>F: 🔎 Kết quả tìm sự kiện theo ý (vài phút sau, nếu tin T6 đã qua)
  F->>B: đi chơi xóa  (hoặc tự hết hạn sau CN)
```

Nút bấm dưới mỗi tin: 🌳 Công viên · 🏠 Trong nhà · 🗻 Ngắm cảnh · 🐼 Động vật · 🎢 Khu vui chơi · 🪙 Tiết kiệm · 📍 Gần nhà · 🚗 Đi ô tô · 🚃 Đi tàu (· 🧹 Bỏ sở thích). Bấm = gửi đúng câu "đi chơi …" nên không cần nhớ lệnh.

| Gõ | Lưu ở đâu |
|---|---|
| `đi chơi 2 lớn 2 bé 3, 6 tuổi` · `vợ chồng với 2 con` · `ô tô` / `đi tàu` | **Gia đình** — dùng cho mọi tuần, đến khi đổi |
| `đi chơi công viên` · `Takao` · `chủ nhật` · `dưới 1 man` / `tiết kiệm` | **Cuối tuần này** — tự hết hạn sau CN |

## Chi phí chuyến đi (cho gia đình)

Mỗi gợi ý có dòng `💴 ~6.700¥ cả nhà: tàu 1.200¥ · vé vào 900¥ · ăn trưa 4.600¥` (các phần cộng đúng bằng tổng).

| Phần | Cách ước tính |
|---|---|
| Tàu (khứ hồi) | 120 + 11¥/km (≈ tàu tư nhân/JR vùng Tokyo) + phụ thu riêng của nơi đó (Fujikyu, vòng Hakone…). Trẻ < 6 miễn phí, 6–11 nửa giá, ≥ 12 giá người lớn |
| Ô tô | Xăng (12 km/L × 175¥/L) + cao tốc (~24¥/km sau 20 km đầu) + đỗ xe — tính cho cả xe |
| Vé | Giá vé phổ biến trong `data/outing/spots.json` (`fees`: người lớn / trẻ em / miễn phí dưới N tuổi) — **cần cập nhật hằng năm** |
| Ăn trưa | 1.500¥/người lớn, 800¥/bé ≥ 3 tuổi (như nhau mọi nơi, không ảnh hưởng xếp hạng) |

Chưa khai báo gia đình → tính cho 2 người lớn + 1 bé 5 tuổi, đi tàu (tin nhắn có ghi rõ). `ngân sách`: nơi vượt bị trừ 0.3 và có cảnh báo (trừ nơi gia đình gọi tên). `tiết kiệm`: chi phí được tính gấp đôi trọng số.

## Chi phí vận hành

- LINE: 1 tin chủ động / gia đình / tuần (20 nhà ≈ 80–100 tin/tháng trên 200). Hết quota → bỏ qua, báo admin.
- Claude research: **đo thật lần đầu: ~$1,05/lần** (Opus 5.5, 8 lượt tìm — phần lớn là token kết quả tìm kiếm). Mỗi thành phố 1 lần/tuần + mỗi gia đình có sở thích 1 lần (tối đa 4 lượt tìm). Với ngân sách $20/tháng: ~4 thành phố + vài lần sở thích mỗi tuần. Giảm bằng `OUTING_MAX_SEARCHES` (mặc định 8), `OUTING_MAX_SEARCHES_PERSONAL` (4), hoặc model rẻ hơn `OUTING_MODEL=claude-sonnet-5-5`. Vượt ngân sách tháng → tự bỏ research (vẫn gửi theo thời tiết/mùa/chi phí).
- Đọc câu sở thích: đo thật ~$0,01/lần (`OUTING_PARSE_MODEL`).
- API key cấp tổ chức: thêm `ANTHROPIC_WORKSPACE_ID=wrkspc_…` vào `.env` (lỗi *"not scoped to a workspace"*). Research lỗi → vẫn gửi gợi ý theo thời tiết/mùa, lỗi ghi vào "Lỗi gần đây" (`OUTING_RESEARCH`).

## Thử từ terminal

```bash
npm run outing -- --home 東京都府中市 --kids 3,6 --line --open   # báo cáo HTML ở .data/outing/ (thư mục có dấu chấm)
```

```bash
npm run outing -- --research --html      # cần ANTHROPIC_API_KEY; cache ở .data/outing/
```

```bash
npm run outing -- --want "công viên hoặc trong nhà, chủ nhật thôi" --research --line
```

Thêm địa điểm: sửa `data/outing/spots.json` (tọa độ, loại trong/ngoài trời, khung mùa `MM-DD`), chạy `npm test`.

## Kiểm thử end-to-end (local)

```bash
npm run dev
```

```bash
npm run outing:smoke
```

Tạo gia đình thử trong LINE Test Lab → đặt khu vực → `đi chơi` → bật/tắt → admin bật công tắc → xem trước → gửi ngay; in ✅/❌ từng bước.
