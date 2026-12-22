---
name: rev-agent-ide
description: Master playbook to control the local Windows PC (filesystem, code search, PowerShell/CMD terminal, process management), automate REV Browser (tabs, navigation, DOM inspection, screenshots, clicks, typing, JavaScript execution, console and network debugging, Gemini /devmode sub-agent orchestration), and run deep Reverse Engineering via Ghidra 12.2, REA, dnSpy MCP, Static PE, Cheat Engine (ce_* + ce_kernel_mode), x64dbg (dbg_* + ScyllaHide/TitanHide), and UnpackThemida through the unified Rev Agent Ide MCP server. Use whenever the user mentions Rev Agent Ide, REV Browser, Ghidra, REA, dnSpy, Cheat Engine, x64dbg, ScyllaHide, TitanHide, UnpackThemida, .NET/native/Electron reverse engineering, local files or projects on their Windows machine, running terminal commands, checking or killing processes, or automating and inspecting web pages.
---

# Rev Agent Ide

Complete operational guide for the connected `Rev Agent Ide` MCP server (`src/agent-ide-mcp-server.js` + `src/agent-ide-tools.js` + `src/re-mcp-tools.js` + `src/re-tools-bridge.js`). It exposes **66 tools** across local IDE/OS control, live Chromium automation through REV Browser (Electron 35 listening on internal WebSocket RPC `ws://127.0.0.1:9333`), multi-tab Gemini sub-agent & goal coordination, and deep Reverse Engineering integrations (**Ghidra 12.2**, **REA**, **dnSpy**, and **dnSpy MCP**).

## When to Use

- Inspecting, reading, searching, creating, editing, moving, or deleting local files and folders on the user's Windows PC.
- Executing PowerShell or CMD commands, running build/test scripts, checking hardware/OS status, or listing and terminating processes.
- Opening URLs, managing tabs, inspecting DOM structures, capturing screenshots, filling forms, clicking UI elements, running page JavaScript, or reading console and network logs in REV Browser.
- Coordinating Gemini Web sub-agent tabs via `agent_*` and `goal_*` tools.
- Reverse engineering `.NET` assemblies (`dnspy_*`), native binaries (`ghidra_*`, `rea_analyze_binary`), and JS/Electron/ASAR apps (`rea_analyze_js_app`, `rea_call`, `rea_cli`).
- Any request mentioning `@Rev Agent Ide`, `REV Browser`, `Ghidra`, `REA`, `dnSpy`, or `REV2`.

## Environment & Architecture

- **Workspace root (`defaultCwd`):** the REV2 workspace root (the folder containing `config/rev.config.json`, normally `..\\..` from `apps/rev`). The `system_info` tool reports the exact absolute path.
- **MCP Transport:** Streamable HTTP (`127.0.0.1:11436`, stateless) tunneled over HTTPS via Ngrok or Cloudflared.
- **Browser Engine:** Electron 35 (`WebContentsView` per tab, `backgroundThrottling: false`, stealth preload hiding `navigator.webdriver` and spoofing Chrome `User-Agent` and `Sec-CH-UA`).
- **Auto-launch:** Calling any `browser_*` or `agent_*` tool automatically spawns REV Browser if port `9333` is not listening yet (allow 3-5 seconds on cold start).
- **Background tabs stay live:** Inactive tabs remain composited behind the active tab and never freeze timers or streaming, so you can target background tabs directly by `tabId` without switching focus.

## Complete Tool Reference (66 Tools)

### 1. Filesystem & Code Editing (9 Tools)

| Tool | Key Parameters | Limits & Rules |
| :--- | :--- | :--- |
| `list_dir` | `path?`, `depth?` (1-6, def 2), `show_hidden?` | Max 400 entries. Auto-skips `node_modules`, `.git`, `dist`, `build`, `__pycache__`, `.venv`. |
| `find_files` | `pattern` (glob `*`/`?` or substring), `path?`, `max_results?` (def 100, max 500) | Recursive filename search. Auto-skips ignored dirs. |
| `grep_search` | `query`, `path?`, `is_regex?`, `case_sensitive?`, `file_pattern?`, `max_results?` (def 80, max 200) | Skips binary files and files larger than 2 MB. Always set `file_pattern` (e.g. `*.js`, `*.py`) on large repos. |
| `read_files` | `paths` (1-25 paths), `max_lines_per_file?` (10-1500, def 400) | **Default choice** for reading multiple files in 1 round-trip. Skips files larger than 1 MB. |
| `read_file` | `path`, `start_line?`, `end_line?` | 1-based inclusive line numbers (default up to 800 lines). Use for large files or specific line slices. |
| `edit_file` | `path`, `target`+`replacement` OR `edits: [{ target, replacement }]`, `replace_all?` | Exact string match. Fails if target matches 0 times, or >1 time when `replace_all` is false. Prefer atomic `edits` array for multi-hunk edits. |
| `write_file` | `path`, `content`, `append?` | Auto-creates parent directories. Use for new files, full rewrites, or appending logs (`append: true`). |
| `move_path` | `source`, `destination` | Moves or renames files/folders. Auto-creates destination parent directories. |
| `delete_path` | `path`, `recursive?` | Destructive. Must pass `recursive: true` for non-empty folders. Verify exact path before calling. |

### 2. Terminal & System Control (6 Tools)

| Tool | Key Parameters | Limits & Rules |
| :--- | :--- | :--- |
| `run_command` | `command`, `cwd?`, `shell?` (`powershell` default, `cmd`), `background?`, `wait_ms?` (500-24000, def 20000), `timeout_ms?` | Auto-backgrounds after `wait_ms` (capped at 24s) and returns `task_id`. Use `background: true` for servers/watchers. |
| `task_status` | `task_id?`, `wait_ms?` (0-15000, def 0), `tail_chars?` (200-40000, def 8000) | Checks background command status and recent stdout/stderr. |
| `task_stop` | `task_id` | Terminates a background task started by `run_command`. |
| `system_info` | *(none)* | Returns OS, arch, hostname, username, homedir, `defaultCwd`, CPU, RAM, uptime, Node version. |
| `list_processes` | `filter?`, `limit?` (1-200, def 40) | Sorted by RAM descending. Returns `Id`, `ProcessName`, `MemMB`, `MainWindowTitle`. |
| `kill_process` | `pid`, `force?` (def true) | Runs `taskkill /PID <pid> /F /T`. Confirm PID via `list_processes` first. |

### 3. REV Browser Control (18 Tools)

| Category | Tools & Key Parameters | Notes |
| :--- | :--- | :--- |
| **Tabs** | `browser_tabs`, `browser_new_tab(url?, activate?)`, `browser_switch_tab(tabId)`, `browser_close_tab(tabId)` | All other `browser_*` tools accept optional `tabId` (defaults to active tab). |
| **Navigation** | `browser_navigate(url, tabId?)`, `browser_reload(tabId?, ignoreCache?)`, `browser_back(tabId?)`, `browser_forward(tabId?)` | `browser_navigate` auto-prepends `https://` for domains or runs Google search for plain text. Waits up to 4.5s for load. |
| **Inspect & Vision** | `browser_inspect_page(tabId?, maxElements?, includeHtml?)`, `browser_screenshot(tabId?, selector?, format?, question?, skip_vision?)`, `browser_wait_for_selector(selector, timeoutMs?, tabId?)`, `analyze_image(path, question?)` | `browser_inspect_page` returns URL, title, up to 150 interactive elements with CSS selectors, and HTML snippet. `browser_screenshot` and `analyze_image` support Gemini Vision analysis. |
| **Interact** | `browser_click(selector, x?, y?, tabId?)`, `browser_fill(selector, value, tabId?)`, `browser_type_text(text, selector?, tabId?)`, `browser_press_key(key, modifiers?, tabId?)`, `browser_scroll(deltaX?, deltaY?, selector?, tabId?)` | See Quirk Warnings below for `browser_click` and `browser_scroll`. |
| **Execute JS** | `browser_evaluate(expression, tabId?)` | Runs inside `(async () => { <expression> })()`. **Must include explicit `return`** to get a value back. |
| **Debug** | `browser_console_logs(tabId?, limit?)`, `browser_network_requests(tabId?, limit?, urlFilter?)`, `browser_toggle_devtools(tabId?, open?)` | Console and basic network logs are captured natively without attaching CDP debugger. |

### 4. Multi-Tab Gemini Sub-Agent Swarm (8 Tools)

| Tool | Key Parameters | Notes |
| :--- | :--- | :--- |
| `agent_spawn` | `name`, `role?`, `system_prompt?`, `activate?`, `adopt_tab_id?`, `max_agents?` (1-16, def 1) | Opens `https://gemini.google.com/devmode`, auto-selects `Rev Agent Ide` in `<dev-mode-app-picker-dialog>`, or reuses an existing Gemini tab when `max_agents` is 1. |
| `agent_assign` | `name`, `task`, `new_chat?` | Sends task to sub-agent tab when idle/composer ready; returns immediately. |
| `agent_status` | `name?`, `wait_ms?` (0-15000) | Inspects `idle \| working \| waiting_permission \| done \| error \| closed`. |
| `agent_read_result` | `name`, `max_chars?` (500-40000, def 12000) | Reads full latest response text from sub-agent tab. |
| `agent_approve` | `name`, `always?` (def true) | Clicks **Always allow** (`Luôn cho phép`) first, falling back to **Allow once** (`Cho phép một lần`). |
| `agent_list` | *(none)* | Lists active sub-agents and current status. |
| `agent_close` | `name` | Closes sub-agent tab and unregisters worker. |
| `agent_loop_control` | `enabled?`, `auto_approve?`, `max_agents?`, `adopt_existing_tab?`, `master_tab_id?` | Controls auto-wake reporting loop (`[SWARM EVENT - SUB-AGENT REPORT]`), auto-approve, and concurrency cap. |

### 5. Reverse Engineering: Ghidra, REA, dnSpy & dnSpy MCP (18 Tools)

| Tool | Key Parameters | Notes |
| :--- | :--- | :--- |
| `re_status` | *(none)* | Checks auto-discovered paths & live status for Java JDK, Ghidra, REA MCP, dnSpy GUI, and dnSpy MCP (headless + HTTP). |
| `re_reconnect` | `target?` (`all`\|`dnspy`\|`rea`), `dnspy_mode?` (`auto`\|`headless`\|`http`) | Cleanly resets/reconnects dnSpy or REA MCP bridges (e.g. switching between headless and live dnSpy GUI HTTP). |
| `re_job_status` | `job_id?`, `wait_ms?` (0-25000, def `10000`) | Polls a background RE job returned when `rea_analyze_binary`, `rea_call`, `ghidra_quick_analyze`, or `ghidra_headless` exceeds `wait_ms` (20s). |
| `re_job_stop` | `job_id` | Cancels a running background RE job. |
| `dnspy_inspect_assembly` | `paths?`, `name_filter?`, `recursive?`, `pattern?`, `mode?` | **1-call .NET shortcut**: opens `.dll`/`.exe`/folder and lists loaded assemblies. |
| `dnspy_search` | `kind` (`types`\|`members`\|`strings`), `query`, `assembly_name?`, `member_kinds?`, `names_only?`, `paths?` | **1-call .NET shortcut**: searches types, members, or string literals across loaded assemblies. |
| `dnspy_decompile` | `assembly_name`, `type_full_name`, `method_name?`, `il?`, `method_token?`, `paths?` | **1-call .NET shortcut**: decompiles a type or method to C#, or disassembles method IL (`il: true`). |
| `dnspy_list_tools` | `mode?`, `filter?`, `include_schema?`, `refresh?` | Lists all 32 dnSpy MCP tools for specialized operations (xrefs, rename, IL patch, Harmony, save). |
| `dnspy_call` | `tool`, `arguments?`, `mode?`, `timeout_ms?` | Invokes any of the 32 dnSpy MCP tools directly. |
| `dnspy_launch_gui` | `files?`, `enable_mcp_server?` (def `true`) | Launches `dnSpy.exe` GUI with MCP HTTP (`localhost:3000`) auto-enabled in `dnSpy.xml`. |
| `rea_analyze_binary` | `binary_path`, `provider_id?`, `format?`, `include_overview?`, `timeout_ms?` (def `450000`) | **1-call REA shortcut**: runs `open_binary` + `binary_overview` with 450s Ghidra-safe timeout. |
| `rea_analyze_js_app` | `input_path`, `source_paths?`, `detail?`, `timeout_ms?` | **1-call REA shortcut**: analyzes JS/Node/Electron app directory or `.asar` archive. |
| `rea_list_tools` | `filter?`, `include_schema?`, `refresh?` | Lists all 229 REA MCP tools. |
| `rea_call` | `tool`, `arguments?`, `timeout_ms?` (def `450000`) | Invokes any REA MCP tool with `GHIDRA_HOME` and `JAVA_HOME` auto-injected. |
| `rea_cli` | `args`, `cwd?`, `timeout_ms?` | Runs `components/rea/scripts/rea.mjs` CLI directly. |
| `ghidra_quick_analyze` | `binary_path`, `max_functions?`, `decompile_function?`, `project_name?`, `overwrite?` | One-shot headless Ghidra analysis returning JSON metadata, memory blocks, imports, functions, and optional C decompilation. |
| `ghidra_headless` | `binary_path?`, `process_program?`, `post_script?`, `post_script_args?`, `pre_script?`, ... | Runs `analyzeHeadless.bat` with `JAVA_HOME` and auto-added REV + REA Ghidra script paths. |
| `ghidra_launch_gui` | *(none)* | Launches Ghidra GUI (`ghidraRun.bat`) with `JAVA_HOME` auto-configured. |

### 6. Native, Dynamic & Unpacking Layers (Unified MCP: Static PE, Cheat Engine, x64dbg, UnpackThemida)

| Layer | Key Tools | Notes |
| :--- | :--- | :--- |
| **Static PE** | `pe_analyze`, `pe_headers`, `pe_sections`, `pe_imports`, `pe_exports`, `pe_resources`, `pe_version`, `pe_debug`, `pe_tls`, `pe_loadconfig`, `pe_relocs`, `pe_certificates`, `pe_rich`, `pe_dotnet`, `pe_overlay`, `file_hashes`, `strings_extract`, `aob_scan_file`, `entropy_scan`, `hexdump_file`, `pe_address`, `pe_compare`, `pe_reference_tables` | Pure Node offline PE/binary inspection. |
| **Cheat Engine** | `ce_status`, `ce_connect` (`headless: false` for CE 7.7 GUI/Named Pipe), `ce_kernel_mode`, `ce_stop`, `ce_refresh_tools`, `ce_open_process`, `ce_get_process_list`, `ce_enum_modules`, `ce_read_memory`, `ce_write_memory`, `ce_scan_memory`, `ce_disassemble`, `ce_assemble`, `ce_execute_lua`, ... | Connects via Named Pipe `\\.\pipe\rev_ce_mcp_20000` (with TCP fallback). `ce_kernel_mode` checks `CEDRIVER73` before `dbk_initialize()`. |
| **x64dbg** | `dbg_status`, `dbg_x64dbg_find`, `dbg_plugins_installed`, `dbg_build_plan`, `dbg_plugin_install`, `dbg_titanhide_status`, `dbg_launch`, `dbg_command`, `dbg_bp_set`, `dbg_bp_clear`, `dbg_bp_list`, `dbg_step`, `dbg_registers`, `dbg_disasm`, `dbg_read_mem`, `dbg_write_mem`, `dbg_stack`, `dbg_modules`, `dbg_threads`, `dbg_eval`, `dbg_stop` | Uses `headless.exe` (or `x64dbg.exe`) with `RevBridge`, `ScyllaHide` (`scylla_hide.ini` `REV Anti-Debug Standard`), and `TitanHide` plugins preloaded. |
| **UnpackThemida** | `unpack_themida_status`, `unpack_themida` | Wraps `UnpackThemida-main` (`python -m unlicense`) for Themida/WinLicense 2.x–3.x dynamic unpacking. |

## Standard Operating Playbooks

### Playbook A: Exploring & Editing a Local Codebase

1. **Map first:** Call `list_dir(path, depth=3)` to confirm exact folder paths instead of guessing.
2. **Locate targets:** Use `grep_search(path, query, file_pattern="*.js")` or `find_files(path, pattern)`.
3. **Batch read:** Pass all relevant file paths into a single `read_files` call (`max_lines_per_file: 1000` if needed).
4. **Edit safely:** Use `edit_file` with enough surrounding context lines so `target` is unique. Group multiple changes to the same file into one `edits: [...]` call.
5. **Verify:** Run tests, linters, or syntax checks via `run_command` (e.g. `node --check src/file.js`) with `cwd` set to the project root.

### Playbook B: Reliable Web Automation (Observe -> Wait -> Act -> Verify)

1. **Reuse existing tabs:** Call `browser_tabs` first. Switch to or target an existing `tabId` instead of spawning duplicate tabs.
2. **Navigate and wait:** Call `browser_navigate` or `browser_new_tab`, then call `browser_wait_for_selector` on a key container for dynamic SPAs before interacting.
3. **Inspect before clicking:** Call `browser_inspect_page` to get exact CSS selectors (`#id`, `[data-testid=...]`, or structural paths). Use `browser_screenshot` when layout, CAPTCHA, or visual state matters.
4. **Choose the right text input method:**
   - Standard `<input>` or `<textarea>` (including React/Vue controlled forms): use `browser_fill(selector, value)`.
   - Rich-text editors (`contenteditable`, AI chat prompt boxes): click with `browser_click(selector)`, then insert text with `browser_type_text(text)` and submit via `browser_press_key(key="Enter")`.
5. **Extract structured data fast:** Use focused `browser_evaluate` returning plain JSON.
6. **Verify outcome:** Confirm the action succeeded using `browser_wait_for_selector`, `browser_evaluate`, or `browser_screenshot`.

### Playbook C: Debugging Web Pages

1. Call `browser_console_logs(limit=50)` to catch runtime errors and warnings.
2. Call `browser_network_requests(urlFilter="api", limit=50)` to inspect status codes and failed endpoints.
3. Toggle DevTools with `browser_toggle_devtools()` when visual/DOM inspection is needed.

### Playbook D: Running Commands & Background Services on Windows

- Default shell is **PowerShell**. Pass `shell="cmd"` when executing `.bat` files or CMD-specific syntax.
- `run_command` auto-backgrounds after `wait_ms` (max 24s) and returns a `task_id` you can poll with `task_status(task_id)` or stop with `task_stop(task_id)`. Use `background: true` when launching persistent servers/apps.
- Always pass `cwd` explicitly when working outside the REV2 workspace root.

### Playbook E: Reverse Engineering (.NET, Native Binaries, JS/Electron)

1. **Check toolchain health:** Call `re_status()` first to verify Java JDK, Ghidra, REA MCP, and dnSpy MCP availability. Use `re_reconnect(target, dnspy_mode)` to switch dnSpy between `auto`, `headless`, and live GUI `http` (`localhost:3000`) or reset a session.
2. **.NET Assemblies (dnSpy MCP — prefer 1-call shortcuts):**
   - Load & list: `dnspy_inspect_assembly(paths=["C:\\path\\to\\App.dll"])`.
   - Search types/members/strings: `dnspy_search(kind="types"|"members"|"strings", query="...", assembly_name="...")`.
   - Decompile C# or IL: `dnspy_decompile(assembly_name="...", type_full_name="...", method_name?="...", il?=false)`.
   - Advanced (xrefs, rename, IL patch, Harmony, save): `dnspy_list_tools(filter=...)` + `dnspy_call(tool=..., arguments={...})`, or `dnspy_launch_gui(files=[...])` (auto-enables MCP HTTP server on port `3000`).
3. **Native Binaries & JS/Electron Apps (Ghidra + REA):**
   - Fast Ghidra overview + optional C decompilation: `ghidra_quick_analyze(binary_path=..., decompile_function="main")`.
   - Deep REA binary analysis (450s Ghidra-safe timeout): `rea_analyze_binary(binary_path=..., provider_id="ghidra")`.
   - JS / Node / Electron / ASAR analysis: `rea_analyze_js_app(input_path=...)`.
   - Any of the 229 REA tools or custom Ghidra scripts: `rea_list_tools(filter=...)` + `rea_call(...)`, `rea_cli(args=[...])`, or `ghidra_headless(...)`.

## Critical Gotchas & Code-Level Quirks

1. **`browser_scroll` ignores `deltaX` and `deltaY`:** `tab-manager.js` `scroll()` reads `x`/`y` (default `y = 500`) or `selector`. Pass `selector` to scroll an element into view, or use `browser_evaluate` for exact pixel scrolling (`window.scrollBy(dx, dy)`).
2. **`browser_click` ignores `(x, y)` coordinates:** `tab-manager.js` `click()` queries `document.querySelector(selector)`. Always pass a CSS `selector`; for raw coordinates use `browser_evaluate` with `document.elementFromPoint(x, y)?.click()`.
3. **`browser_toggle_devtools` toggles state:** `tab-manager.js` `toggleDevTools()` toggles open/closed rather than forcing the `open` boolean. Check `devToolsOpened` in `browser_tabs` first.
4. **`browser_inspect_page` ignores `maxElements` and `includeHtml`:** `tab-manager.js` `inspectPage()` returns up to 150 interactive elements and a 30 KB `htmlSnippet`. Use `browser_evaluate` for targeted DOM queries.
5. **`browser_evaluate` must `return` serializable JSON:** Forgetting `return` yields `undefined`. Returning DOM elements, functions, or circular objects fails serialization.
6. **Unexposed Electron RPC features:** `rpc-server.js` also implements `profile.set`, `network_mock`, `network_block`, `upload_file`, `extension.create_and_load`, `userscript.save`, `set_proxy`, `export_pdf`, and `cdp_send` (in local stdio `src/mcp-server.js`), which are not registered as standalone tools in `agent-ide-tools.js`.
7. **Protect secrets in `user-data/`:** `user-data/ide-mcp-config.json` and `user-data/ide-mcp-token.txt` contain credentials/tokens. Never output their contents unless explicitly requested, and never commit `user-data/` to version control.
8. **Master vs. Sub-Agent tab isolation:** Sub-agent tabs must never receive `[Master Agent]` / `Role: Master Agent` (or legacy `[Agent Tổng]`) badges or prefixes; register/mark sub-agent tabs as `subagent` and clean any leftover master prefix/badge when assigning a tab to a sub-agent.
