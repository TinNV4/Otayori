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
  title Trọng số điểm (tổng 1.0, + thưởng sự kiện tối đa 0.15)
  "Thời tiết tại nơi đến" : 35
  "Đúng mùa" : 25
  "Gần nhà" : 20
  "Hợp trẻ nhỏ" : 10
  "Vắng người" : 10
```

| Thành phần | Cách tính |
|---|---|
| Thời tiết | Ngoài trời: trừ theo % mưa, lạnh < 10°C, nóng > 30°C; núi: gió > 35 km/h, tuyết. Nơi ngắm Phú Sĩ: +0.1 khi trời quang. Trong nhà: mưa càng to càng được ưu tiên |
| Mùa | Trong khung mùa của nơi đó (`data/outing/spots.json`) = 1, ngoài khung = `base` |
| Gần | ≤ 30 phút = 1 → 3 giờ = 0 (ước tính theo khoảng cách) |
| Hợp trẻ | Tuổi tối thiểu, xe nôi |
| Vắng | Độ nổi tiếng, ngày lễ / cuối tuần dài, đang mùa |
| Sự kiện (AI) | +0.08/sự kiện (tối đa 0.15); **đóng cửa −0.5** |

AI chỉ **thêm/bớt điểm** — không tự thêm địa điểm vào bảng xếp hạng. Kết quả AI được lọc: id lạ, link không phải http(s), ngày ngoài cuối tuần → bỏ.

## Bật / tắt

| Ai | Ở đâu | Tác dụng |
|---|---|---|
| Admin | Quản trị → Tổng quan → **Tự gửi mỗi tuần** | Công tắc chính (mặc định **tắt**) |
| Admin | **Tìm sự kiện bằng AI** | Tắt = chỉ thời tiết + mùa (0 đồng) |
| Admin | **Xem trước** / **Gửi ngay** | Xem tin + biểu đồ điểm (không gửi) / gửi ngay cho mọi gia đình |
| Gia đình | `đi chơi` | Xem gợi ý ngay (reply, miễn phí, dùng lại kết quả AI tuần này nếu có) |
| Gia đình | `đi chơi tắt` / `đi chơi bật` | Không nhận / nhận lại tin thứ Sáu |

Gia đình cần đặt **khu vực** (`khu vực <thành phố>`); chỉ **tên thành phố** được gửi tới GSI/Claude, không gửi 町丁目.

## Chi phí

- LINE: 1 tin chủ động / gia đình / tuần (20 nhà ≈ 80–100 tin/tháng trên 200). Hết quota → bỏ qua, báo admin.
- Claude (Opus 5.5, `OUTING_MODEL` để đổi): ~$0.05–0.3 / thành phố / tuần, tính vào ngân sách tháng; vượt ngân sách → tự bỏ research.

## Thử từ terminal

```bash
npm run outing -- --home 東京都府中市 --kids 3,6 --line --open   # báo cáo HTML ở .data/outing/ (thư mục có dấu chấm)
```

```bash
npm run outing -- --research --html      # cần ANTHROPIC_API_KEY; cache ở .data/outing/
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
