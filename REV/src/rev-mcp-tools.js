const { z } = require('zod');
const { registerReTools, RE_MCP_INSTRUCTIONS } = require('./re-mcp-tools');

function jsonText(data) {
  let text;
  if (data === undefined) {
    text = 'null';
  } else {
    try {
      text = JSON.stringify(data, null, 2);
    } catch (err) {
      text = JSON.stringify({ error: `Result is not JSON-serializable: ${err?.message || err}` });
    }
  }
  if (typeof text !== 'string') text = String(data);
  return {
    content: [{ type: 'text', text }],
  };
}

const REV_MCP_INSTRUCTIONS = [
  'You control a full Electron-based Chromium browser (REV 2) with DevTools/CDP, dynamic MV3 Chrome Extensions, Tampermonkey-style Userscripts, integrated OmniRoute AI Router, Multi-Provider Sub-Agent Swarm (Gemini /devmode, Qwen, z.ai), a Claude-style Specialist Role Library, and Reverse Engineering tools.',
  '',
  'BROWSER RULES:',
  '- Prefer browser_inspect_page before guessing CSS selectors.',
  '- Use browser_console_logs and browser_network_requests to verify runtime behavior.',
  '- Use browser_extension_create_and_load or browser_userscript_save to inject custom scripts/extensions on the fly.',
  '- Use omniroute_status, omniroute_models, omniroute_chat, and omniroute_open_dashboard to interact with the integrated OmniRoute AI router.',
  '',
  'MULTI-PROVIDER SUB-AGENT SWARM (16 tools: 8 agent_*, peer_memory, gemini_peer_offload/collect, 5 goal_*):',
  '- Providers for agent_spawn(provider): "gemini" (default; Gemini /devmode with Rev Unified MCP tools; requires @Rev Unified mention), "qwen" (chat.qwen.ai; chat-only advisor, no MCP tools), "zai" (chat.z.ai / GLM; chat-only advisor, no MCP tools). Aliases: google/gemini-web -> gemini, qwen.ai/tongyi -> qwen, z.ai/glm/zhipu -> zai.',
  '- Role routing (Claude-subagent style): call agent_roles FIRST to discover the 165+ specialist roles (e.g. core/debugger, core/code-reviewer, core/architect, core/refactorer, languages/typescript-expert, quality/security-auditor, orchestrators/prd-writer, orchestrators/project-manager). Large multi-step projects: orchestrators/prd-writer -> orchestrators/project-manager -> core/architect -> implementation specialists -> quality reviewers/testers. Small focused tasks: pick one specialist whose description matches (bug -> debugger + language expert; review -> code-reviewer; security -> security-auditor). Pass the slug or "category/slug" as role to agent_spawn. Built-in REV presets: omniroute | rev-browser | extension | qa. Any other role string is treated as a custom role.',
  '- Sub-agents are LEAF WORKERS: never call agent_spawn, agent_assign, agent_loop_control, or goal_* tools from a sub-agent. Only the Master Agent orchestrates.',
  '- Before spawning: call agent_list and browser_tabs to reuse existing agents/tabs (agent_spawn with an existing name reuses that agent; adopt_tab_id adopts an open tab). max_agents defaults to 1; exceeding the cap returns an explicit error listing active agents — obey the cap, never bypass it.',
  '- agent_assign is non-blocking: dispatch then monitor with agent_status({ name, wait_ms }) (up to 55000ms, auto-approves waiting_permission). Follow the full report pushed via [SWARM EVENT - SUB-AGENT REPORT]. There is NO agent_read_result MCP tool (internal RPC method is agent.result, used by gemini_peer_collect).',
  '- Quirk: agent_assign currently ignores new_chat=true and keeps the existing chat. A fresh chat requires closing and re-spawning the agent. Qwen/z.ai are chat-only advisors: they cannot call MCP tools and cannot be used for peer offload.',
  '- Goal state machine: goal_create -> goal_round -> goal_grade (verdict PASS | REVISE | FAIL | BLOCKED with optimistic concurrency / version check; deferred continuation supported) -> goal_status / goal_revise. Never report PASS before the goal is actually verified.',
  '- Peer collaboration: peer_memory (shared goal, file scopes, notes, events), gemini_peer_offload (spawns/reuses a Gemini peer with shared memory; accepts role from agent_roles, default "peer"), gemini_peer_collect (reads the peer response via agent.result). Clean up with agent_close and re-enable the loop afterwards.',
  '- Quality bar: assign clear tasks with target files and definition of done; reject bare-minimum work and verify results with tests/evidence before closing agents.',
  '- Tab isolation: Master Agent and each sub-agent live in separate tabs; keep UI labels in English. Transport: REV RPC ws://127.0.0.1:9433, IDE MCP HTTP 11436, embedded MCP 9334, Gemini bridge 11438.',
  '- When the whole project is finished call agent_loop_control({ enabled: false }) to stop the auto-wake loop.',
  '- HCMYTB TEAM BRAIN (https://hcmytb.vercel.app): call brain_search before specialized tasks (e.g. video editing, build, RE) and proactively call brain_propose when solving a tricky bug or discovering a reusable workflow (no user prompt needed). Use brain_sync / brain_status to stay synced.',
  '',
  RE_MCP_INSTRUCTIONS,
].join('\n');

/**
 * Register all REV Browser + OmniRoute + Reverse Engineering MCP tools on an McpServer instance.
 * Works both inside the embedded REV Browser HTTP MCP Server (direct in-memory RPC)
 * and inside the standalone stdio MCP bridge (WebSocket RPC).
 */
function registerRevBrowserTools(
  server,
  {
    callRpc,
    callBackend,
    switchBackendMode,
  }
) {
  const invokeRpc = callRpc;
  const invokeBackend = callBackend || callRpc;
  const registeredTools = [];

  const originalTool = server.tool.bind(server);
  const addTool = (name, description, schema, handler) => {
    registeredTools.push({ name, description });
    return originalTool(name, description, schema, handler);
  };

  // --- Backend Mode Switch (Electron vs Real Chrome CDP) ---
  if (typeof switchBackendMode === 'function') {
    addTool(
      'browser_mode',
      'Switch browser backend between "electron" (default, full Extensions/Userscripts/Network tools) and "chrome" (connects to real Google Chrome/Edge via CDP port 9222, ideal for Google Sign-In)',
      {
        mode: z.enum(['electron', 'chrome']).describe('Target browser backend'),
        cdpPort: z.number().optional().describe('Chrome remote debugging port (default: 9222)'),
        launchIfNeeded: z.boolean().optional().describe('Auto-launch Chrome if not already running on cdpPort (default: true)'),
      },
      async (params) => jsonText(await switchBackendMode(params))
    );
  }

  addTool(
    'browser_profile',
    'Switch between "account" (persistent logged-in profile with saved cookies/logins) and "guest" (clean isolated ephemeral session with zero cookies/logins for testing guest experience)',
    {
      profile: z.enum(['account', 'guest']).describe('Target profile mode: "account" or "guest"'),
      resetGuest: z.boolean().optional().describe('Clear and reset the guest session to a brand-new clean state'),
      openNewTab: z.boolean().optional().describe('Immediately open a new tab in the selected profile'),
      url: z.string().optional().describe('URL to open if openNewTab is true'),
    },
    async (params) => jsonText(await invokeRpc('profile.set', params))
  );

  // --- Navigation & Tabs ---
  addTool('browser_tabs', 'List all open tabs in the browser', {}, async () => {
    return jsonText(await invokeBackend('tab.list'));
  });

  addTool(
    'browser_new_tab',
    'Open a new browser tab and optionally navigate to a URL',
    {
      url: z.string().optional().describe('URL to open in the new tab'),
      activate: z.boolean().optional().describe('Whether to switch to the new tab (default: true)'),
      profile: z.enum(['account', 'guest']).optional().describe('Optional profile override for this tab ("account" or "guest")'),
    },
    async (params) => jsonText(await invokeBackend('tab.create', params))
  );

  addTool(
    'browser_switch_tab',
    'Switch the active browser tab',
    { tabId: z.string().describe('Tab ID (e.g. tab-1)') },
    async (params) => jsonText(await invokeBackend('tab.switch', params))
  );

  addTool(
    'browser_close_tab',
    'Close a browser tab',
    { tabId: z.string().optional().describe('Tab ID to close (defaults to active tab)') },
    async (params) => jsonText(await invokeBackend('tab.close', params))
  );

  addTool(
    'browser_navigate',
    'Navigate a tab to a URL',
    {
      url: z.string().describe('Target URL'),
      tabId: z.string().optional().describe('Target tab ID (defaults to active tab)'),
    },
    async (params) => jsonText(await invokeBackend('navigate', params))
  );

  addTool(
    'browser_back',
    'Go back in tab history',
    { tabId: z.string().optional() },
    async (params) => jsonText(await invokeRpc('go_back', params))
  );

  addTool(
    'browser_forward',
    'Go forward in tab history',
    { tabId: z.string().optional() },
    async (params) => jsonText(await invokeRpc('go_forward', params))
  );

  addTool(
    'browser_reload',
    'Reload the current page',
    {
      tabId: z.string().optional(),
      ignoreCache: z.boolean().optional().describe('Hard reload ignoring cache'),
    },
    async (params) => jsonText(await invokeRpc('reload', params))
  );

  // --- Visual & DOM Inspection ---
  addTool(
    'browser_screenshot',
    'Capture a screenshot of the visible page or a specific CSS element and return it as an image',
    {
      tabId: z.string().optional(),
      selector: z.string().optional().describe('Optional CSS selector to screenshot a specific element'),
      format: z.enum(['png', 'jpeg']).optional().describe('Image format (default: png)'),
    },
    async (params) => {
      const res = await invokeBackend('screenshot', params);
      return {
        content: [
          {
            type: 'image',
            data: res.base64,
            mimeType: res.mimeType,
          },
        ],
      };
    }
  );

  addTool(
    'browser_inspect_page',
    'Inspect page DOM, title, URL, HTML snippet, and interactive elements with ready-to-use CSS selectors',
    {
      tabId: z.string().optional(),
      selector: z.string().optional().describe('Optional root CSS selector to scope inspection'),
      maxLength: z.number().optional().describe('Max HTML snippet length (default: 30000)'),
    },
    async (params) => jsonText(await invokeRpc('inspect_page', params))
  );

  addTool(
    'browser_evaluate',
    'Execute JavaScript inside the page context and return the JSON-serializable result. Use `return ...` to return a value.',
    {
      expression: z.string().describe('JavaScript body to execute inside an async IIFE, e.g. "return document.title;"'),
      tabId: z.string().optional(),
      timeoutMs: z.number().optional().describe('Timeout in ms before failing fast (default: 25000, max: 50000) to avoid 60s MCP DEADLINE_EXCEEDED'),
    },
    async (params) => {
      const result = await invokeBackend('evaluate', params);
      if (result === undefined) {
        return {
          content: [
            {
              type: 'text',
              text: 'undefined — the expression returned no value. Add `return <expression>;` inside the JavaScript so browser_evaluate can return a result.',
            },
          ],
        };
      }
      return jsonText(result);
    }
  );

  // --- Element Interaction ---
  addTool(
    'browser_click',
    'Click an element matching a CSS selector',
    {
      selector: z.string().describe('CSS selector'),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeBackend('click', params))
  );

  addTool(
    'browser_fill',
    'Fill an input or textarea element with text and dispatch input/change events',
    {
      selector: z.string().describe('CSS selector of input/textarea'),
      value: z.string().describe('Text value to fill'),
      submit: z.boolean().optional().describe('Submit parent form if available'),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeBackend('fill', params))
  );

  addTool(
    'browser_select_option',
    'Select an option in a <select> element by value',
    {
      selector: z.string().describe('CSS selector of <select>'),
      value: z.string().describe('Option value'),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeRpc('select_option', params))
  );

  addTool(
    'browser_scroll',
    'Scroll the page by (x, y) pixels or scroll a specific element into view',
    {
      x: z.number().optional(),
      y: z.number().optional(),
      selector: z.string().optional().describe('Optional CSS selector to scroll into view'),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeRpc('scroll', params))
  );

  addTool(
    'browser_wait_for_selector',
    'Wait until an element matching the CSS selector appears in the DOM',
    {
      selector: z.string().describe('CSS selector'),
      timeoutMs: z.number().optional().describe('Timeout in milliseconds (default: 10000)'),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeRpc('wait_for_selector', params))
  );

  addTool(
    'browser_hover',
    'Move the mouse cursor over an element matching a CSS selector (real input event)',
    {
      selector: z.string().describe('CSS selector'),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeRpc('hover', params))
  );

  addTool(
    'browser_press_key',
    'Send a real keyboard key press (e.g. Enter, Escape, Tab, ArrowDown, Backspace, a) with optional modifiers',
    {
      key: z.string().describe('Key code, e.g. "Enter", "Escape", "Tab", "ArrowDown"'),
      modifiers: z.array(z.enum(['shift', 'control', 'alt', 'meta'])).optional(),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeRpc('press_key', params))
  );

  addTool(
    'browser_type_text',
    'Type text into the focused element (or click a selector first) using real Chromium text insertion',
    {
      text: z.string().describe('Text to type'),
      selector: z.string().optional().describe('Optional CSS selector to focus first'),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeRpc('type_text', params))
  );

  addTool(
    'browser_drag_and_drop',
    'Drag an element from sourceSelector and drop it onto targetSelector',
    {
      sourceSelector: z.string().describe('CSS selector of source element'),
      targetSelector: z.string().describe('CSS selector of target element'),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeRpc('drag_and_drop', params))
  );

  addTool(
    'browser_upload_file',
    'Attach one or more local files to an <input type="file"> element via CDP',
    {
      selector: z.string().describe('CSS selector of the file input'),
      files: z.array(z.string()).describe('Array of local file paths'),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeRpc('upload_file', params))
  );

  addTool(
    'browser_network_block',
    'Block outgoing network requests matching one or more URL patterns (e.g. ["*://*.doubleclick.net/*"])',
    {
      patterns: z.array(z.string()).describe('URL match patterns to block'),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeRpc('network_block', params))
  );

  addTool(
    'browser_network_mock',
    'Intercept and mock HTTP responses for requests matching a URL pattern via CDP Fetch',
    {
      pattern: z.string().describe('URL match pattern to intercept'),
      status: z.number().optional().describe('HTTP status code (default: 200)'),
      headers: z.record(z.string()).optional().describe('Response headers'),
      body: z.string().optional().describe('Response body text or JSON string'),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeRpc('network_mock', params))
  );

  addTool(
    'browser_network_clear_rules',
    'Clear all active network block and mock rules',
    { tabId: z.string().optional() },
    async (params) => jsonText(await invokeRpc('network_clear_rules', params))
  );

  addTool(
    'browser_set_proxy',
    'Set browser proxy rules (e.g. "http://127.0.0.1:8080", "socks5://127.0.0.1:1080", or "direct" to disable)',
    {
      proxyRules: z.string().describe('Proxy rules string or "direct"'),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeRpc('set_proxy', params))
  );

  addTool(
    'browser_set_cookie',
    'Set a browser cookie for a URL',
    {
      url: z.string().describe('URL associated with the cookie'),
      name: z.string().describe('Cookie name'),
      value: z.string().describe('Cookie value'),
      domain: z.string().optional(),
      path: z.string().optional(),
      httpOnly: z.boolean().optional(),
      secure: z.boolean().optional(),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeRpc('set_cookie', params))
  );

  addTool(
    'browser_export_pdf',
    'Export the current page to a PDF file',
    {
      outputPath: z.string().describe('Output PDF file path'),
      landscape: z.boolean().optional(),
      printBackground: z.boolean().optional(),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeRpc('export_pdf', params))
  );

  addTool(
    'browser_focus',
    'Show and bring the Electron browser window to the foreground',
    {},
    async () => jsonText(await invokeRpc('focus_window'))
  );

  // --- DevTools, Network, Console, Storage ---
  addTool(
    'browser_toggle_devtools',
    'Open or close Chrome DevTools for a tab',
    {
      tabId: z.string().optional(),
      mode: z.enum(['right', 'bottom', 'undocked', 'detach']).optional(),
    },
    async (params) => jsonText(await invokeRpc('toggle_devtools', params))
  );

  addTool(
    'browser_console_logs',
    'Get recent console logs and uncaught exceptions from a tab',
    {
      tabId: z.string().optional(),
      limit: z.number().optional().describe('Max entries to return (default: 100)'),
    },
    async (params) => jsonText(await invokeRpc('console_logs', params))
  );

  addTool(
    'browser_network_requests',
    'Get captured network requests/responses from a tab (via CDP)',
    {
      tabId: z.string().optional(),
      limit: z.number().optional().describe('Max entries to return (default: 100)'),
      urlFilter: z.string().optional().describe('Case-insensitive substring filter on request URL'),
    },
    async (params) => jsonText(await invokeRpc('network_requests', params))
  );

  addTool(
    'browser_network_response_body',
    'Get the response body of a captured network request by requestId (falls back to cached text/JSON/XHR/Fetch body if Chrome evicted it)',
    {
      requestId: z.string().describe('requestId from browser_network_requests'),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeRpc('network_response_body', params))
  );

  addTool(
    'browser_cdp_send',
    'Send any raw Chrome DevTools Protocol (CDP) command to a tab for deep debugging/testing',
    {
      method: z.string().describe('CDP method name, e.g. "DOM.getDocument", "Performance.getMetrics"'),
      params: z.record(z.any()).optional().describe('CDP command parameters'),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeBackend('cdp_send', params))
  );

  addTool(
    'browser_get_cookies',
    'Get browser cookies (optionally filtered by URL)',
    {
      url: z.string().optional(),
      tabId: z.string().optional(),
    },
    async (params) => jsonText(await invokeRpc('get_cookies', params))
  );

  addTool(
    'browser_get_storage',
    'Read localStorage and sessionStorage of the current page',
    { tabId: z.string().optional() },
    async (params) => jsonText(await invokeRpc('get_storage', params))
  );

  // --- Dynamic Chrome Extensions (MV3) ---
  addTool('browser_extension_list', 'List all currently loaded Chrome extensions', {}, async () => {
    return jsonText(await invokeRpc('extension.list'));
  });

  addTool(
    'browser_extension_load',
    'Load an unpacked Chrome extension from a local directory containing manifest.json',
    { path: z.string().describe('Absolute or relative path to the unpacked extension directory') },
    async (params) => jsonText(await invokeRpc('extension.load', params))
  );

  addTool(
    'browser_extension_unload',
    'Unload a loaded Chrome extension by ID',
    { extensionId: z.string().describe('Extension ID from browser_extension_list') },
    async (params) => jsonText(await invokeRpc('extension.unload', params))
  );

  addTool(
    'browser_extension_create_and_load',
    'Dynamically generate a Manifest V3 Chrome Extension (content JS/CSS + optional background service worker) and load it into the browser immediately',
    {
      name: z.string().describe('Extension name'),
      description: z.string().optional(),
      version: z.string().optional(),
      matches: z.array(z.string()).optional().describe('URL match patterns, e.g. ["https://*.example.com/*"]'),
      runAt: z.enum(['document_start', 'document_end', 'document_idle']).optional(),
      contentJs: z.string().optional().describe('Content script JavaScript source'),
      contentCss: z.string().optional().describe('Content script CSS source'),
      backgroundJs: z.string().optional().describe('Background service worker JS source'),
      permissions: z.array(z.string()).optional(),
    },
    async (params) => jsonText(await invokeRpc('extension.create_and_load', params))
  );

  // --- Tampermonkey-style Userscripts ---
  addTool('browser_userscript_list', 'List all saved Tampermonkey-style userscripts', {}, async () => {
    return jsonText(await invokeRpc('userscript.list'));
  });

  addTool(
    'browser_userscript_save',
    'Create or update a Tampermonkey-style userscript that auto-injects JS/CSS on matching URLs (supports GM_addStyle, GM_getValue, GM_setValue)',
    {
      id: z.string().optional().describe('Optional stable ID (auto-generated from name if omitted)'),
      name: z.string().describe('Userscript display name'),
      description: z.string().optional(),
      matches: z.array(z.string()).describe('URL match patterns, e.g. ["*://*.github.com/*"] or ["<all_urls>"]'),
      runAt: z.enum(['document_start', 'document_end', 'document_idle']).optional(),
      code: z.string().optional().describe('JavaScript code to inject'),
      css: z.string().optional().describe('CSS styles to inject'),
      enabled: z.boolean().optional().describe('Whether enabled (default: true)'),
    },
    async (params) => jsonText(await invokeRpc('userscript.save', params))
  );

  addTool(
    'browser_userscript_toggle',
    'Enable or disable a userscript',
    {
      id: z.string().describe('Userscript ID'),
      enabled: z.boolean().optional().describe('Set true/false (omit to toggle)'),
    },
    async (params) => jsonText(await invokeRpc('userscript.toggle', params))
  );

  addTool(
    'browser_userscript_delete',
    'Delete a saved userscript',
    { id: z.string().describe('Userscript ID') },
    async (params) => jsonText(await invokeRpc('userscript.delete', params))
  );

  // --- Reverse Engineering Toolchain (Ghidra, REA, dnSpy & dnSpy MCP) ---
  registerReTools(server);

  // --- OmniRoute Unified AI Router ---
  addTool(
    'omniroute_status',
    'Get OmniRoute server status, port, API base URL, and configuration inside REV 2',
    {},
    async () => jsonText(await invokeRpc('omniroute.status'))
  );

  addTool(
    'omniroute_control',
    'Start, stop, or restart the integrated OmniRoute server inside REV 2',
    {
      action: z.enum(['start', 'stop', 'restart']).describe('Lifecycle action to perform'),
    },
    async ({ action }) => jsonText(await invokeRpc(`omniroute.${action}`))
  );

  addTool(
    'omniroute_models',
    'List available AI models/combos from the integrated OmniRoute router',
    {
      query: z.string().optional().describe('Optional filter query'),
    },
    async (params) => jsonText(await invokeRpc('omniroute.models', params))
  );

  addTool(
    'omniroute_chat',
    'Send a chat completion request through OmniRoute, optionally including active REV Browser tab context (URL, text, console errors)',
    {
      prompt: z.string().describe('Prompt or question to send to OmniRoute'),
      model: z.string().optional().describe('Model ID or combo name (uses defaultModel if omitted)'),
      includePageContext: z.boolean().optional().describe('Attach active browser tab URL, text, and console errors'),
      tabId: z.string().optional().describe('Target tabId when includePageContext is true'),
      temperature: z.number().optional(),
      maxTokens: z.number().optional(),
    },
    async (params) => jsonText(await invokeRpc('omniroute.chat', params))
  );

  addTool(
    'omniroute_open_dashboard',
    'Open the OmniRoute web dashboard inside a new REV 2 browser tab',
    {},
    async () => jsonText(await invokeRpc('omniroute.open_dashboard'))
  );

  // --- YouTube Auto-Uploader (Multi-Account + Proxy + Full Elements) ---
  addTool(
    'browser_youtube_upload',
    'Enqueue and automatically upload a video to YouTube Studio for a specific channel/account (supports local paths AND Windows UNC LAN paths like \\\\192.168.1.2\\...)',
    {
      accountId: z.string().optional().describe('Target YouTube account/channel ID from youtube_accounts_list (defaults to "default")'),
      videoPath: z.string().describe('Absolute local path or Windows UNC LAN path (e.g. \\\\192.168.1.2\\d\\video.mp4) to the video file'),
      title: z.string().optional().describe('Video title (max 100 chars; defaults to filename)'),
      description: z.string().optional().describe('Video description (max 5000 chars)'),
      tags: z.union([z.string(), z.array(z.string())]).optional().describe('Comma-separated string or array of tags'),
      thumbnailPath: z.string().optional().describe('Optional path to custom thumbnail image (.jpg/.png/.webp — .webp is auto-converted to .jpg)'),
      madeForKids: z.boolean().optional().describe('Whether the video is made for kids (default: false)'),
      aiContent: z.enum(['no', 'yes', 'skip']).optional().describe('AI use / Altered content disclosure (default: no)'),
      endScreenMode: z.enum(['auto_best', 'import_latest', 'off']).optional().describe('End screen automation mode (default: auto_best)'),
      cardsEnabled: z.boolean().optional().describe('Enable adding evenly spaced random Cards along the timeline (default: true)'),
      cardsCount: z.number().int().min(1).max(5).optional().describe('Number of Cards to spread evenly along timeline (1-5, default: 3)'),
      cardsType: z.enum(['video', 'playlist', 'mix']).optional().describe('Type of Cards to add randomly (default: video)'),
      visibility: z.enum(['public', 'unlisted', 'private', 'schedule']).optional().describe('Visibility mode (default: private)'),
      scheduleDate: z.string().optional().describe('Schedule date YYYY-MM-DD when visibility is "schedule"'),
      scheduleTime: z.string().optional().describe('Schedule time HH:mm (24h, 15-min steps) when visibility is "schedule"'),
      autoPublish: z.boolean().optional().describe('Automatically click Publish/Schedule/Got it after upload completes (default: true)'),
      startImmediately: z.boolean().optional().describe('Start running the upload queue immediately (default: true)'),
    },
    async (params) => jsonText(await invokeRpc('youtube.enqueue', params))
  );

  addTool(
    'browser_youtube_status',
    'Get YouTube Auto-Uploader queue status, active upload progress, published URLs, post-upload youtubeState, and logs',
    {},
    async () => jsonText(await invokeRpc('youtube.status'))
  );

  addTool(
    'browser_youtube_control',
    'Control the YouTube Auto-Uploader queue (open_studio, start, stop, retry, remove, clear_finished, clear_logs, check_state)',
    {
      action: z.enum(['open_studio', 'start', 'stop', 'retry', 'remove', 'clear_finished', 'clear_logs', 'check_state']),
      jobId: z.string().optional().describe('Target jobId (required for retry, remove, check_state)'),
      accountId: z.string().optional().describe('Target accountId (optional for open_studio)'),
    },
    async ({ action, jobId, accountId }) => jsonText(await invokeRpc(`youtube.${action}`, { jobId, accountId }))
  );

  // --- YouTube Multi-Account & Proxy Management ---
  addTool(
    'youtube_accounts_list',
    'List all configured YouTube accounts/channels, real channel names, avatars, channel IDs, proxy configs, and live proxy statuses',
    {},
    async () => jsonText(await invokeRpc('youtube.accounts_list'))
  );

  addTool(
    'youtube_account_add',
    'Create a new isolated YouTube account/channel profile with optional proxy (supports host:port, host:port:user:pass, http://user:pass@host:port, socks5://...)',
    {
      name: z.string().optional().describe('Optional label (real YouTube name will auto-sync after login/cookie)'),
      proxy: z.string().optional().describe('Optional proxy string (empty for direct)'),
    },
    async (params) => jsonText(await invokeRpc('youtube.accounts_add', params))
  );

  addTool(
    'youtube_account_update',
    'Update an existing YouTube account/channel name or proxy configuration',
    {
      id: z.string().describe('Account ID from youtube_accounts_list'),
      name: z.string().optional().describe('Optional updated display name'),
      proxy: z.string().optional().describe('Updated proxy string (empty string resets to direct)'),
    },
    async (params) => jsonText(await invokeRpc('youtube.accounts_update', params))
  );

  addTool(
    'youtube_account_remove',
    'Remove a YouTube account/channel profile (cannot remove "default")',
    { id: z.string().describe('Account ID to remove') },
    async (params) => jsonText(await invokeRpc('youtube.accounts_remove', params))
  );

  addTool(
    'youtube_account_import_cookies',
    'Import YouTube/Google cookies (JSON Cookie-Editor format or Netscape cookies.txt) directly into a channel isolated session',
    {
      id: z.string().describe('Account ID from youtube_accounts_list'),
      cookies: z.string().describe('Cookie JSON array or Netscape cookies.txt text'),
    },
    async (params) => jsonText(await invokeRpc('youtube.accounts_import_cookies', params))
  );

  addTool(
    'youtube_account_check_proxy',
    'Test live internet connectivity, public IP, and latency through a specific YouTube account proxy session',
    { id: z.string().describe('Account ID from youtube_accounts_list') },
    async (params) => jsonText(await invokeRpc('youtube.accounts_check_proxy', params))
  );

  addTool(
    'youtube_account_sync_channel',
    'Read and save the real YouTube channel name, handle, channelId, and avatar URL from YouTube Studio for an account',
    { id: z.string().describe('Account ID from youtube_accounts_list') },
    async (params) => jsonText(await invokeRpc('youtube.accounts_sync_channel', params))
  );

  addTool(
    'youtube_find_media',
    'Search for video and thumbnail files inside a local folder OR a Windows UNC LAN share (e.g. \\\\192.168.1.2\\d\\Footage). Returns newest files first with full paths ready for browser_youtube_upload.',
    {
      directory: z.string().optional().describe('Local folder path or Windows UNC LAN path (defaults to user Downloads folder)'),
      query: z.string().optional().describe('Optional keyword to match filename or subfolder'),
      kind: z.enum(['all', 'video', 'image']).optional().describe('Filter by media type (default: all)'),
      recursive: z.boolean().optional().describe('Search subfolders recursively up to 4 levels (default: true)'),
      limit: z.number().int().min(1).max(100).optional().describe('Max results to return (default: 25)'),
    },
    async (params) => jsonText(await invokeRpc('youtube.find_media', params))
  );

  return registeredTools;
}

module.exports = {
  registerRevBrowserTools,
  REV_MCP_INSTRUCTIONS,
};
