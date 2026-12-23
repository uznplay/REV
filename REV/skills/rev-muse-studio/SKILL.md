---
name: rev-muse-studio
description: Quy trình và quy tắc bắt buộc khi AI (Antigravity, Gemini Web, Cursor, Claude) điều khiển component tùy chọn Muse Studio trong REV 2 qua 12 MCP tool `muse_*` — Auto Batch Login (email | mailbox_url), quản lý đa tài khoản/proxy/quota, chia luồng ảnh & video tách biệt, tạo ảnh/ảnh→video/video hàng loạt, ghép video FFmpeg, và soi DOM/test trực tiếp.
---

# REV Muse Studio — MCP Skill & Rule cho AI

Khi người dùng yêu cầu **tạo ảnh/video AI bằng Muse (`https://muse.ai/`), chạy Batch Login đa tài khoản, kiểm tra quota/cookie, hoặc ghép video** qua REV MCP (`http://127.0.0.1:9334/mcp` hoặc Unified IDE MCP `http://127.0.0.1:11436/mcp/...`), **BẮT BUỘC** tuân thủ đúng quy trình và 12 MCP tool sau:

## 1. Kiểm tra trạng thái & tài khoản trước khi chạy
1. Gọi **`muse_status`** để kiểm tra danh sách tài khoản, trạng thái cookie (`cookie_status`), hạn mức (`quota_percent`, `quota_exhausted`), cấu hình luồng và thư mục lưu `output_dir`.
2. Nếu chưa đủ tài khoản hoặc người dùng gửi danh sách `email | mailbox_url`:
   - Gọi **`muse_batch_login({ action: "start", raw, concurrency: 1..2 })`** để tự điền email và tự lấy mã OTP từ mailbox.
   - Theo dõi tiến trình bằng **`muse_batch_login({ action: "status" })`** (không spam vòng lặp; dùng timer/đợi nhịp 15–25s).
   - **Quy tắc CAPTCHA:** nếu gặp CAPTCHA/xác minh người dùng, tuyệt đối không tìm cách vượt — hệ thống sẽ tự hiện cửa sổ để người dùng hoàn tất thủ công.
3. Kiểm tra hạn mức / cookie hàng loạt:
   - **`muse_accounts_bulk_action({ action: "check_quota" | "check_cookie" | "refresh_cookie" | "reset_quota" | "close_browser" | "stop_all" })`**.
   - Luật quota chuẩn: khi `Free plan` đạt 100% nhưng vẫn còn `Additional tokens < 100%`, tài khoản vẫn dùng tiếp bình thường theo % của `Additional tokens`.

## 2. Cấu hình chia việc & phân luồng chuẩn (3 tầng)
- **`muse_settings({ action: "update", patch })`**:
  - `concurrent_accounts`: số tài khoản chạy song song tối đa.
  - `total_threads`: tổng luồng toàn hệ thống.
  - `schedule_mode`: `"rotate"` (luân phiên cân bằng tải ít nhất) hoặc `"sequential"` (đổ đầy TK đầu rồi sang TK sau).
  - `output_dir`: thư mục gốc lưu tất cả dự án (có thể đổi bằng nút `📁 Chọn thư mục lưu` trên UI).
  - `video_keyframe`: `"off"` | `"auto"` (từ 2 ảnh tham chiếu trở lên tự ghép khung đầu trước) | `"always"`.
- **`muse_accounts_manage({ action: "update", id, img_threads, vid_threads, proxy_id, enabled })`**:
  - Luồng ảnh (`img_threads`) và luồng video (`vid_threads`) được đếm **tách biệt** trên từng tài khoản; mỗi luồng mở 1 `BrowserWindow` độc lập trong cùng partition `persist:muse_<id>` nên không đè DOM.

## 3. Tạo ảnh, Ảnh → Video, Text → Video & Ghép Video
1. **Tạo tác vụ hàng loạt:** gọi **`muse_create_tasks`**:
   - `type`: `"image"` | `"video"`.
   - `prompts`: mảng prompt (mỗi phần tử 1 cảnh).
   - `ratio`: `"16:9"`, `"9:16"`, `"1:1"`, `"4:3"`, `"3:4"`…
   - `refs`: mảng đường dẫn tuyệt đối ảnh tham chiếu (local).
   - `pairMode`: `"pair"` (1→1), `"shared"` (dùng chung), `"named"` (khớp tên file trong prompt).
   - `runImmediately`: `true` (chạy ngay) hoặc `false` (chỉ thêm).
2. **Điều khiển hàng đợi:** **`muse_run_control({ action: "run" | "retry_errors" | "stop" | "stop_all" | "delete", ids, projectId })`**.
3. **Xem kết quả:** gọi **`muse_library({ projectId, type, search })`** để lấy đường dẫn file thật đã tải về.
4. **Ghép video hoàn chỉnh:** gọi **`muse_merge_videos({ projectId, taskIds, name })`** (dùng `ffmpeg` concat stream copy, tự fallback re-encode H.264).

## 4. Soi DOM & Debug trực tiếp khi Muse đổi giao diện
- Gọi **`muse_browser_control({ accountId, action: "inspect" | "navigate" | "eval" | "screenshot", url, expression, visible })`** hoặc **`muse_account_action({ accountId, action: "dump_controls" })`**.
- Nếu Muse đổi selector, cập nhật ngay qua **`muse_settings({ action: "update", patch: { selectors: JSON.stringify(...) } })`** — không cần build lại app.

## 5. Quy tắc cứng
- **CẤM lãng phí token:** trước khi đẩy batch lớn, luôn test 1 ảnh hoặc 1 video trước nếu vừa đổi selector/tài khoản mới.
- **Chỉ lấy media trong cột chat:** mọi ảnh/video lấy ra phải thuộc cột chat (loại trừ panel linh vật Muse bên phải và `<video>` có `loop && muted && !controls`).
- **Component tùy chọn:** nếu `muse-studio` chưa được cài, người dùng có thể tải riêng `muse-studio.zip` từ `components-v1` (qua nút `MCP → ↓ Muse Studio` hoặc ngay trên màn hình chọn chế độ 3 cột).
