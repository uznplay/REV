---
name: rev-youtube-autopost
description: Quy trình và quy tắc bắt buộc khi AI (Gemini Web, Cursor, Claude, Antigravity) điều khiển REV Auto YouTube Studio qua MCP — tìm video/thumbnail trên máy local hoặc mạng LAN (UNC \\IP\...), quản lý nhiều kênh & proxy riêng, nạp cookie, đăng video tự động (AI Use, End Screen, Cards rải đều timeline, hẹn giờ 15 phút), và kiểm tra trạng thái thật trên YouTube Studio sau khi đăng.
---

# REV Auto YouTube Studio — MCP Skill & Rule cho Gemini / AI

Khi người dùng yêu cầu **tìm video, quản lý kênh/proxy, hoặc đăng/hẹn giờ video YouTube** qua REV MCP (`http://127.0.0.1:9334/mcp` hoặc URL ngrok `https://.../mcp`), **BẮT BUỘC** tuân thủ đúng quy trình và 11 MCP tool sau:

## 1. Quy trình chuẩn (4 bước)
1. **Kiểm tra kênh đích trước khi đăng**:
   - Gọi `youtube_accounts_list` để xem đúng `id` (`accountId`), tên kênh YouTube thật, proxy và trạng thái mạng (`proxyStatus`).
   - Nếu kênh mới hoặc chưa rõ tên/ảnh đại diện → gọi `youtube_account_sync_channel({ id })`.
   - Nếu có dùng proxy → gọi `youtube_account_check_proxy({ id })` xác nhận `ok: true` trước khi đăng.
2. **Tìm file video & thumbnail (Local hoặc mạng LAN)**:
   - Nếu người dùng chưa đưa đường dẫn đầy đủ, gọi **`youtube_find_media`** với `directory` (hỗ trợ cả `C:\...` lẫn đường dẫn mạng LAN Windows **`\\192.168.1.2\d\Footage\...`**), `query`, `kind: "video"` / `"image"`.
   - Không bịa đường dẫn file — luôn dùng đúng `path` do `youtube_find_media` trả về (mới nhất xếp trước).
3. **Đăng hoặc hẹn giờ video**:
   - Gọi **`browser_youtube_upload`** kèm đầy đủ:
     - `accountId`: ID kênh đích (`"default"` nếu không chỉ định).
     - `videoPath`: đường dẫn tuyệt đối hoặc UNC LAN (tự bóc dấu ngoặc kép).
     - `thumbnailPath`: đường dẫn ảnh bìa (`.webp` tự chuyển sang `.jpg`).
     - `title`, `description`, `tags`, `madeForKids` (mặc định `false`).
     - `aiContent`: `"no"` | `"yes"` | `"skip"` (mặc định `"no"`).
     - `endScreenMode`: `"auto_best"` | `"import_latest"` | `"off"` (mặc định `"auto_best"`).
     - `cardsEnabled`: `true`/`false`, `cardsCount`: `1–5` (mặc định `3`), `cardsType`: `"video"` | `"playlist"` | `"mix"`.
     - `visibility`: `"private"` | `"unlisted"` | `"public"` | `"schedule"`.
     - Nếu `schedule`: truyền `scheduleDate` (`YYYY-MM-DD`) và `scheduleTime` (`HH:mm`, bước 15 phút).
     - `autoPublish`: `true` (tự bấm nút **`Got it`** nếu hiện cảnh báo `"We're still checking your content"` để KHÔNG bị kẹt `Draft`).
     - `startImmediately`: `true` (chạy ngay) hoặc `false` (lưu chờ).
4. **Theo dõi & báo kết quả thật**:
   - Gọi `browser_youtube_status` để chờ đến khi job chuyển sang `done` / `error`.
   - Kiểm tra `videoUrl` và `youtubeState` (`visibility`, `processing`, `restrictions`, `hasThumbnail`). Nếu cần kiểm tra lại sau vài phút → gọi `browser_youtube_control({ action: "check_state", jobId })`.

## 2. Quản lý nhiều kênh, Cookie & Proxy
- Thêm kênh mới: `youtube_account_add({ proxy })` (không cần đặt tên tay).
- Đăng nhập bằng Cookie (JSON Cookie-Editor hoặc Netscape `cookies.txt`): `youtube_account_import_cookies({ id, cookies })` → sau đó gọi `youtube_account_sync_channel({ id })`.
- Đăng nhập trực tiếp: `browser_youtube_control({ action: "open_studio", accountId })`.
- Đổi/gỡ Proxy: `youtube_account_update({ id, proxy })` (hỗ trợ `host:port`, `host:port:user:pass`, `http://user:pass@host:port`, `socks5://...`, để trống = mạng máy).
- Xóa kênh: `youtube_account_remove({ id })` (không xóa được `"default"`).

## 3. Quy tắc cứng
- **CẤM tự ý đăng `public`** nếu người dùng chưa nói rõ công khai (mặc định an toàn là `private` hoặc `schedule` theo yêu cầu).
- **Mọi câu trả lời về trạng thái đăng video** phải trích đúng dữ liệu từ `browser_youtube_status` / `youtubeState`, không đoán.
- **Giữ nguyên 100% đường dẫn UNC LAN** (`\\IP\share\...`) khi truyền vào `youtube_find_media` và `browser_youtube_upload`.
