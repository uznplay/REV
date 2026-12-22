# REV MCP Browser (Electron)

Trình duyệt hiện đại viết bằng **Electron 35 (Chromium mới nhất)** tích hợp sẵn **MCP Server (`stdio`)** để gắn trực tiếp vào **Antigravity**, **DeepSeek harness**, **Cursor**, **Claude Desktop**, hoặc bất kỳ AI coding tool nào hỗ trợ Model Context Protocol.

## Tính năng chính
- **Xem & tương tác web trực tiếp**: Cửa sổ trình duyệt Electron đa tab đầy đủ (Back/Forward/Reload/URL/DevTools), người dùng và AI có thể thao tác song song trên cùng 1 cửa sổ.
- **Nhìn giao diện web**: Tool `browser_screenshot` chụp toàn trang hoặc từng CSS selector trả về ảnh cho AI.
- **Phân tích web tĩnh & động + DevTools (CDP)**:
  - `browser_inspect_page`: trích xuất DOM, HTML snippet và danh sách interactive elements kèm CSS selector.
  - `browser_network_requests` & `browser_network_response_body`: bắt toàn bộ request/response qua Chrome DevTools Protocol.
  - `browser_console_logs`: đọc console logs & uncaught exceptions.
  - `browser_cdp_send`: gửi trực tiếp bất kỳ lệnh Chrome DevTools Protocol (CDP) nào.
  - `browser_toggle_devtools`: mở/đóng DevTools trực quan ngay trong cửa sổ trình duyệt.
- **Thao tác phần tử**: `browser_click`, `browser_fill`, `browser_select_option`, `browser_scroll`, `browser_wait_for_selector`, `browser_evaluate`.
- **Viết & load Chrome Extension (MV3) động**:
  - `browser_extension_load` / `browser_extension_unload` / `browser_extension_list`
  - `browser_extension_create_and_load`: AI tự sinh `manifest.json` (MV3) + `content.js` / `content.css` / `background.js` vào thư mục `extensions/` và load ngay lập tức.
- **Userscript Manager (kiểu Tampermonkey)**:
  - `browser_userscript_save` / `browser_userscript_list` / `browser_userscript_toggle` / `browser_userscript_delete`
  - Tự động inject JS/CSS theo URL match pattern (`*://*.example.com/*`, `<all_urls>`, hoặc regex), hỗ trợ `GM_addStyle`, `GM_getValue`, `GM_setValue`, `GM_deleteValue`.
- **Trình duyệt hiện đại, profile thực**: Dùng Chromium mới nhất từ Electron 35, chuẩn hóa User-Agent sang Chrome chuẩn (không lộ chuỗi `Electron/`), lưu persistent profile tại `user-data/`.

---

## Cách chạy thủ công (tùy chọn)
Bạn có thể mở sẵn trình duyệt trước, hoặc cứ để AI tự động khởi chạy khi gọi MCP tool đầu tiên:
```bash
npm start              # Mở Electron browser
```

---

## Cách nhét vào Antigravity / DeepSeek harness / các AI Coding Tool khác

Thêm cấu hình MCP server sau vào file config MCP của tool (ví dụ: `mcp_config.json` của Antigravity, config MCP của DeepSeek harness, Cursor, Claude Desktop, v.v.):

```json
{
  "mcpServers": {
    "rev-browser": {
      "command": "node",
      "args": ["C:/Users/Admin/Desktop/REV/REV/src/mcp-server.js"],
      "env": {
        "REV_BROWSER_PORT": "9333"
      }
    }
  }
}
```

### Biến môi trường tùy chọn
- `REV_BROWSER_PORT`: Port WebSocket nội bộ giữa MCP Server và Electron Browser (mặc định: `9333`).
- `REV_USER_DATA_DIR`: Thư mục lưu profile trình duyệt (cookies, cache, đăng nhập). Mặc định: `C:/Users/Admin/Desktop/REV/REV/user-data`.
- `REV_START_URL`: Trang mở mặc định khi khởi chạy trình duyệt (mặc định: `https://example.com`).

---

## rev-mcp — MCP server reverse-engineering (static + Cheat Engine + x64dbg)

Một tiến trình stdio duy nhất, 73 tool, gộp 3 tầng trong `src/rev/`:

| Tầng | Tool | Nguồn |
|---|---|---|
| Static (offline) | `pe_*`, `file_hashes`, `strings_extract`, `aob_scan_file`, `entropy_scan`, `hexdump_file` (23) | `src/rev/pe.js` — parser PE thuần Node, không cần DLL |
| Cheat Engine (live) | `ce_*` (30 proxy) + `ce_status` / `ce_connect` / `ce_list_tools` / `ce_refresh_tools` / `ce_call` / `ce_install_extension` / `ce_hot_load` (7 điều khiển) | `vendor/aitools` (extension Lua + MCP socket `127.0.0.1:20000`), installer: `src/rev/ce-install.js` |
| Debug | `dbg_*` (12) | `src/rev/dbg-tools.js` — định vị x64dbg, build/install ScyllaHide + TitanHide, phiên debugger headless (`dbg_launch` / `dbg_command` / `dbg_plugin_preload` / `dbg_stop`) |
| Meta | `rev_status` | Tình trạng từng tầng, cầu nối, config |

### Dùng luôn (không cần setup rườm rà)
```bash
node src/rev/mcp-server.js          # chạy trực tiếp từ source
npm run build:rev                   # gộp 1 file -> dist/mcp/rev-mcp.cjs (esbuild, đã kèm SDK + zod)
npm run test:rev                    # pe + static(285) + ce-install(184) + ce(97) + dbg(212) + live-bridge(31) + smoke stdio(55), 0 lỗi
npm run install-ce -- --apply       # cài extension AITools vào Cheat Engine, không qua PowerShell thủ công
```

Đưa vào config MCP của tool (Antigravity, Cursor, Claude Desktop, ...):
```json
{
  "mcpServers": {
    "rev-mcp": {
      "command": "node",
      "args": ["C:/Users/uznpl/Downloads/REV/REV/REV/dist/mcp/rev-mcp.cjs"]
    }
  }
}
```
Server **không** kết nối hay quét đĩa lúc khởi động; Cheat Engine chỉ bị gọi khi chạy tool `ce_*`.

### Một REV điều khiển cả Cheat Engine lẫn x64dbg (mặc định không GUI)
Chỉ cần mở đúng **một** server REV rồi gọi tool; cả hai công cụ chạy ẩn, không bật cửa sổ:

| Việc | Cách gọi | Ghi chú |
|---|---|---|
| Bật Cheat Engine ẩn | `ce_connect` (hoặc `ce_status`) | `REV_CE_AUTOLAUNCH` mặc định tự mở `cheatengine-x86_64.exe` với `windowsHide`; CE không có chế độ console nên đây là mức "không giao diện" của CE |
| Bật x64dbg ẩn | `dbg_launch({ target })` hoặc `dbg_launch({ pid })` | ưu tiên `headless.exe` (build console của x64dbg): không cửa sổ, lệnh đọc từ stdin |
| Gửi lệnh debugger | `dbg_command({ command })` / `{ commands:[...] }` | `state`, `bp 0x401000`, `run`, `exit`, hoặc `<id>>lenh` để chọn script id |
| Nạp plugin trước khi launch | `dbg_plugin_preload` | trả cặp `-plugin <path>` cho mọi `.dp32/.dp64` đã cài; `dbg_launch` tự làm việc này (`preload` mặc định bật) |
| Tắt phiên | `dbg_stop` | headless: gửi `exit`; GUI: cần `force:true` |
| Bật giao diện (tuỳ chọn) | `REV_HEADLESS=0` hoặc `REV_CE_WINDOW=1` | đặt trong env của config MCP; `dbg_launch({ headless:false })` để mở đúng `x64dbg.exe` |

`dbg_launch` dựng đúng chuỗi mà bộ test của x64dbg dùng: `headless.exe -userdir <REV>\user-data\x64dbg\<arch> -plugin <a.dp64> ... -c 'RedirectLog "<log>"' -p <pid> <target>`; log phiên nằm ở `user-data\x64dbg\<arch>\rev-session.log`. Thêm `testing:true` để có `-testing` (self-terminate + `testassert`/`testfinalize`), `script` để truyền `-cf`, `command` để truyền `-c`. Nếu máy chưa có `headless.exe`, tool tự fallback sang exe GUI với `windowsHide` và báo rõ trong `mode`/`hint`.

### Bật tầng Cheat Engine (không phải chạy PowerShell thủ công)
Việc cài extension nằm **trong** REV (`src/rev/ce-install.js`) và dùng chung một entry point với MCP server:

```bash
node scripts\rev-install-ce.js --apply            # dry run nếu bỏ --apply
node dist\mcp\rev-mcp.cjs --install-ce --apply    # cùng việc đó, từ bundle 1 file
```

hoặc qua MCP: `ce_install_extension({ apply:true, launch:true })` — soi gương `vendor\aitools\*` vào
`<CheatEngine>\Extensions\AITools`, đặt autorun loader, ghi `user-data\rev-ce.json` (port + đường dẫn CE);
gỡ bằng `ce_install_extension({ uninstall:true })`. Nếu CE nằm trong `Program Files`, REV tự bật **đúng một**
hộp UAC rồi chạy tiếp tiến trình đã nâng quyền — không có script nào để chạy tay.

Không muốn ghi gì vào thư mục Cheat Engine: `ce_hot_load` trả về một đoạn Lua tự `dofile` script từ
`vendor\aitools` của REV; dán vào Lua Engine (Ctrl+Alt+L) là socket bật lên, rồi gọi `ce_connect`.
Sau khi nối được, `ce_refresh_tools` đồng bộ danh sách tool thật và cache vào `user-data\rev-ce-tools.json`.

Tự kiểm tra phía Cheat Engine: mở CE → Lua Engine (Ctrl+Alt+L) phải in `[REV] Cheat Engine MCP server listening on
127.0.0.1:20000`. Nếu CE không chịu chạy trên máy (crash trước khi REV kịp nối), vẫn nghiệm thu được toàn bộ tầng live
của REV bằng `node scripts\rev-live-bridge-test.js`: script dựng một MCP server giả nói đúng giao thức của
`vendor\aitools\mcpserver.lua` (JSON-RPC theo dòng trên `127.0.0.1`, cổng động), rồi cho `src/rev/mcp-server.js`
hoặc bundle thật nối vào qua stdio — 31 check phủ `ce_connect`, `ce_status`, `ce_refresh_tools`, round-trip tool proxy,
tên tool rác phải bị sanitizer và file cache offline. Đặt `REV_MCP_TARGET=dist/mcp/rev-mcp.cjs` để chạy trên bundle.

Biến môi trường: `REV_CE_PORT` (20000), `REV_CE_DIR`, `REV_CE_AUTOLAUNCH=0` (không tự mở CE), `REV_CE_TIMEOUT`, `REV_CE_CACHE`, `REV_CE_CONFIG`, `REV_X64DBG_DIR`, `REV_HEADLESS=0` (bật lại GUI cho cả CE lẫn x64dbg), `REV_CE_WINDOW=1` (chỉ bật cửa sổ CE).

### Tầng debug: ScyllaHide / TitanHide
`dbg_build_plan` đọc `need adding/ScyllaHide-master`, `need adding/TitanHide-master`, `need adding/x64dbg-development` và báo thiếu gì (MSBuild, Windows Kits, WDK kernel, git, submodule). `dbg_plugin_install` mặc định **dry-run**; thêm `apply:true` mới copy artifact vào `<x64dbg>\{x32,x64}\plugins`.
TitanHide là driver ring-0: chỉ chạy được trong **máy ảo** đã bật test signing do bạn tự làm (`bcdedit /set testsigning on`); `dbg_titanhide_status` chỉ đọc trạng thái, server không tự tắt PatchGuard hay đổi boot config.

Trạng thái trên máy này (đã build thật, không vá source upstream — chỉ dùng switch `/p:`):


| Artifact | Kết quả |
| --- | --- |
| `ScyllaHideX64DBGPlugin.dp32/.dp64`, `HookLibraryx86/x64.dll` | đã build trong `need adding\ScyllaHide-master\build\Release\` |
| `TitanHide.dp32/.dp64` | đã build trong `need adding\TitanHide-master\{Release,x64\Release}\plugins\` |
| `TitanHide.sys` | **không link được ở đây**: project pin toolset `WindowsKernelModeDriver10.0` (MSB8020) + SDK `10.0.19041.0` (MSB8036); máy chỉ có Windows SDK user-mode `10.0.26100.0`. Cài thêm tính năng **Windows Driver Kit** rồi `dbg_build_plan` sẽ xuất lệnh msbuild cho project driver. |
| x64dbg | chưa cài → `detectX64dbg` rỗng; tải bản release rồi gọi `dbg_plugin_install({apply:true})` |

`dbg_titanhide_status` và `dbg_build_plan` dùng chung một phép thăm (`detectWdk`): có `Windows Kits` ≠ build được driver; cần thêm `Lib\<ver>\km` và `build\<ver>\WindowsDriver.common.props`.


