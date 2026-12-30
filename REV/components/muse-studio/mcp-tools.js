'use strict';

const { pairReferences, parseBatchLoginLines, parseCookies, parseProxy } = require('./muse-logic');

function resolveZod(injectedZ) {
  if (injectedZ) return injectedZ;
  try {
    return require('zod').z;
  } catch {
    return null;
  }
}

function textResult(obj) {
  return {
    content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
  };
}

function imageOrTextResult(res) {
  if (res && res.base64 && res.mime) {
    return {
      content: [
        { type: 'image', data: res.base64, mimeType: res.mime },
        { type: 'text', text: JSON.stringify({ ok: true, url: res.url, title: res.title }) },
      ],
    };
  }
  return textResult(res);
}

/**
 * Register the full 12-tool Muse Studio MCP surface using a unified backend adapter.
 * Works both in-process (embedded-mcp-server inside Electron) and over HTTP proxy
 * (agent-ide-mcp-server / mcp-gateway talking to http://127.0.0.1:9334/api/muse/*).
 */
function registerMuseToolsWithBackend(server, backend, z) {
  server.tool(
    'muse_status',
    'Get Muse Studio queue status, active accounts, slot pool usage, projects, settings, and recent logs.',
    { projectId: z.number().optional().describe('Optional project ID filter') },
    async ({ projectId }) => textResult(await backend.getState(projectId))
  );

  server.tool(
    'muse_create_tasks',
    'Create one or more Muse image/video tasks with optional reference pairing and immediately enqueue them.',
    {
      projectId: z.number().optional().describe('Target project ID (defaults to first project)'),
      type: z.enum(['image', 'video']).default('image'),
      prompts: z.array(z.string()).min(1).describe('List of prompts to create'),
      ratio: z.string().default('16:9'),
      count: z.number().int().min(1).max(4).default(1),
      refs: z.array(z.string()).optional().describe('Absolute local paths to reference images'),
      pairMode: z.enum(['pair', 'shared', 'named']).default('pair'),
      runImmediately: z.boolean().default(true),
    },
    async (args) => textResult(await backend.createTasks(args))
  );

  server.tool(
    'muse_run_control',
    'Start, retry errors, stop, stop_all, or delete Muse Studio tasks.',
    {
      action: z.enum(['run', 'retry_errors', 'stop', 'delete', 'stop_all']),
      ids: z.array(z.number()).optional(),
      projectId: z.number().optional(),
    },
    async (args) => textResult(await backend.runControl(args))
  );

  server.tool(
    'muse_merge_videos',
    'Merge completed Muse video clips in a project into one MP4 using ffmpeg.',
    {
      projectId: z.number().optional(),
      taskIds: z.array(z.number()).optional(),
      name: z.string().optional(),
    },
    async (args) => textResult(await backend.mergeVideos(args))
  );

  server.tool(
    'muse_library',
    'Browse generated Muse images, videos, and merged MP4 files across projects.',
    {
      projectId: z.number().optional(),
      type: z.enum(['all', 'image', 'video']).default('all'),
      search: z.string().optional(),
    },
    async (args) => textResult(await backend.getLibrary(args))
  );

  server.tool(
    'muse_accounts_manage',
    'List, add, update, or delete isolated Muse accounts.',
    {
      action: z.enum(['list', 'add', 'update', 'delete']),
      id: z.string().optional(),
      name: z.string().optional(),
      email: z.string().optional(),
      mailbox_url: z.string().optional(),
      enabled: z.boolean().optional(),
      threads: z.number().int().min(1).max(50).optional(),
      img_threads: z.number().int().min(1).max(50).optional(),
      vid_threads: z.number().int().min(1).max(50).optional(),
      proxy_id: z.string().nullable().optional(),
      count: z.number().int().min(1).max(10).optional(),
    },
    async (args) => textResult(await backend.accountsManage(args))
  );

  server.tool(
    'muse_account_action',
    'Run an action on a single Muse account (login, check_cookie, check_quota, refresh_cookie, import_cookies, dump_controls, reset_quota, close_browser).',
    {
      accountId: z.string().describe('Target Muse account ID'),
      action: z.enum(['login', 'check_cookie', 'check_quota', 'refresh_cookie', 'import_cookies', 'dump_controls', 'reset_quota', 'close_browser']),
      cookies: z.string().optional().describe('JSON or Netscape cookies string (for import_cookies)'),
    },
    async (args) => textResult(await backend.accountAction(args))
  );

  server.tool(
    'muse_accounts_bulk_action',
    'Run a bulk action across all Muse accounts (check_cookie, check_quota, refresh_cookie, reset_quota, close_browser, stop_all).',
    {
      action: z.enum(['check_cookie', 'check_quota', 'refresh_cookie', 'reset_quota', 'close_browser', 'stop_all']),
    },
    async ({ action }) => textResult(await backend.accountsBulkAction(action))
  );

  server.tool(
    'muse_batch_login',
    'Start, inspect status, or stop Auto Batch Login using "email | mailbox_url" lines.',
    {
      action: z.enum(['start', 'status', 'stop']).default('status'),
      raw: z.string().optional().describe('Lines formatted as "email | mailbox_url" (for action="start")'),
      concurrency: z.number().int().min(1).max(3).default(1),
    },
    async (args) => textResult(await backend.batchLogin(args))
  );

  server.tool(
    'muse_batch_register',
    'Auto-register new Muse accounts through healthy proxies (auto-generates @gndaihub.site emails or uses raw lines, handles OTP + DOB + proxy rotation).',
    {
      action: z.enum(['start', 'status', 'stop']).default('status'),
      count: z.number().int().min(1).max(50).default(1).describe('Number of accounts to register (when raw is omitted)'),
      domain: z.string().default('gndaihub.site').describe('Mailbox domain for auto-generated emails'),
      raw: z.string().optional().describe('Optional custom lines "email | mailbox_url"'),
      concurrency: z.number().int().min(1).max(5).default(1),
      visible: z.boolean().default(false),
    },
    async (args) => textResult(await backend.batchRegister(args))
  );

  server.tool(
    'muse_browser_control',
    'Directly control or inspect any Muse account isolated Electron BrowserWindow (navigate, inspect DOM/inputs/buttons, eval JS, screenshot, console_logs, or clear_console) to test and debug Muse live.',
    {
      accountId: z.string().describe('Target Muse account ID (get via muse_accounts_manage)'),
      action: z.enum(['inspect', 'navigate', 'eval', 'screenshot', 'console_logs', 'clear_console']).default('inspect'),
      url: z.string().optional().describe('URL for action="navigate"'),
      expression: z.string().optional().describe('JavaScript body for action="eval" (use `return ...`)'),
      visible: z.boolean().optional().describe('Show the account window while executing'),
      limit: z.number().int().min(1).max(200).optional().describe('Max console log entries for action="console_logs"'),
    },
    async (args) => imageOrTextResult(await backend.browserControl(args))
  );

  server.tool(
    'muse_proxies',
    'Manage Muse proxies (list, add bulk lines, test_all, assign_auto, unassign_all, delete_dead).',
    {
      action: z.enum(['list', 'add', 'test_all', 'assign_auto', 'unassign_all', 'delete_dead']),
      raw: z.string().optional().describe('Bulk proxy lines (for action="add")'),
    },
    async (args) => textResult(await backend.proxies(args))
  );

  server.tool(
    'muse_settings',
    'Get or update Muse Studio settings (app_url, hma_fallback_enabled, hma_auto_disconnect, max_accounts_per_proxy, hma_rotate_every_tasks, selectors JSON, timeouts, retry_count, nudge_count, schedule_mode, etc.).',
    {
      action: z.enum(['get', 'update']).default('get'),
      patch: z.record(z.any()).optional().describe('Partial settings object for action="update"'),
    },
    async (args) => textResult(await backend.settings(args))
  );

  server.tool(
    'muse_hma',
    'Inspect or control HMA VPN Canada Fallback for Muse Studio (status, connect to Canada, rotate Canada IP/city, or disconnect so Windows proxies work).',
    {
      action: z.enum(['status', 'connect', 'rotate', 'disconnect']).default('status'),
      gatewayId: z.string().optional().describe('Optional Canada gateway ID (e.g. CA-ON-TORONTO, CA-QC-MONTREAL-ULT, CA-BC-VANCOUVER-ULT, CA-AB-CALGARY)'),
    },
    async (args) => textResult(await backend.hma(args))
  );
}

/**
 * In-process registration (inside Electron embedded-mcp-server).
 */
function registerMuseMcpTools(server, { store, engine, z: injectedZ }) {
  const z = resolveZod(injectedZ);
  if (!z) return;

  const backend = {
    getState: async (projectId) => engine.getFullState(projectId),
    createTasks: async ({ projectId, type, prompts, ratio, count, refs, pairMode, runImmediately }) => {
      const pid = Number(projectId || store.ensureDefaultProject().id);
      const cleanPrompts = prompts.map((p) => p.trim()).filter(Boolean);
      const paired = pairReferences(cleanPrompts, refs || [], pairMode);
      const created = store.addTasks(
        cleanPrompts.map((prompt, i) => ({
          project_id: pid,
          type,
          prompt,
          ratio,
          count: type === 'video' ? 1 : count,
          refs: paired[i] || [],
        }))
      );
      if (runImmediately) engine.enqueueTasks(created.map((t) => t.id));
      return { ok: true, createdCount: created.length, taskIds: created.map((t) => t.id) };
    },
    runControl: async ({ action, ids, projectId }) => {
      if (action === 'run') return { ok: true, queued: engine.enqueueTasks(ids || []) };
      if (action === 'retry_errors') {
        const errs = store.listTasks({ projectId, status: 'error' }).map((t) => t.id);
        errs.forEach((id) => store.updateTask(id, { attempts: 0, error: '' }));
        return { ok: true, queued: engine.enqueueTasks(errs) };
      }
      if (action === 'stop') { engine.stopTasks(ids || []); return { ok: true }; }
      if (action === 'stop_all') { engine.stopAll(); return { ok: true }; }
      return { ok: true, deleted: store.deleteTasks(ids || []) };
    },
    mergeVideos: async ({ projectId, taskIds, name }) => ({
      ok: true,
      merge: await engine.mergeVideos({
        projectId: Number(projectId || store.ensureDefaultProject().id),
        taskIds: taskIds || [],
        name: name || '',
      }),
    }),
    getLibrary: async (args) => engine.getLibrary(args),
    accountsManage: async (args) => {
      if (args.action === 'list') return { ok: true, accounts: store.listAccounts() };
      if (args.action === 'add') {
        const created = [];
        for (let i = 0; i < (args.count || 1); i += 1) {
          created.push(store.addAccount((args.count || 1) === 1 ? args : {}));
        }
        return { ok: true, created };
      }
      if (args.action === 'update') return { ok: true, account: store.updateAccount(args.id, args) };
      return engine.deleteAccountClean(args.id);
    },
    accountAction: async ({ accountId, action, cookies }) => {
      const acc = store.getAccount(accountId);
      if (!acc) return { ok: false, error: 'Account not found' };
      if (action === 'login') return engine.driver.openForLogin(acc);
      if (action === 'check_cookie') return engine.driver.checkCookie(acc);
      if (action === 'refresh_cookie') return engine.driver.refreshCookie(acc);
      if (action === 'check_quota') return engine.driver.checkQuota(acc);
      if (action === 'dump_controls') return engine.driver.dumpControls(acc);
      if (action === 'import_cookies') return engine.driver.importCookies(acc, parseCookies(cookies || ''));
      if (action === 'reset_quota') { store.updateAccount(accountId, { quota_percent: 0, quota_exhausted: false, quota_text: '0%' }); return { ok: true }; }
      engine.driver.closeAccount(accountId);
      return { ok: true };
    },
    accountsBulkAction: async (action) => engine.accountsActionAll(action),
    batchLogin: async ({ action, raw, concurrency }) => {
      if (action === 'status') return { ok: true, ...engine.getBatchLoginStatus() };
      if (action === 'stop') return { ok: true, ...engine.stopBatchLogin() };
      return engine.startBatchLogin(parseBatchLoginLines(raw || ''), { concurrency });
    },
    batchRegister: async ({ action, count, domain, raw, concurrency, visible }) => {
      if (action === 'status') return { ok: true, ...engine.getBatchRegisterStatus() };
      if (action === 'stop') return { ok: true, ...engine.stopBatchRegister() };
      return engine.startBatchRegister({
        count,
        domain,
        entries: raw ? parseBatchLoginLines(raw) : [],
        concurrency,
        visible,
      });
    },
    browserControl: async ({ accountId, action, url, expression, visible, limit }) => {
      const acc = store.getAccount(accountId);
      if (!acc) return { ok: false, error: 'Account not found' };
      return engine.driver.browserControl(acc, { action, url, expression, visible, limit });
    },
    proxies: async ({ action, raw }) => {
      if (action === 'list') return { ok: true, proxies: store.listProxies().map(({ password, ...r }) => r) };
      if (action === 'add') {
        let added = 0;
        for (const l of String(raw || '').split(/\r?\n/)) {
          const p = parseProxy(l);
          if (p) { store.addProxy(p); added += 1; }
        }
        return { ok: true, added };
      }
      if (action === 'test_all') {
        return engine.testAllProxies();
      }
      if (action === 'assign_auto') {
        return { ok: true, ...store.autoAssignProxies() };
      }
      if (action === 'unassign_all') {
        for (const a of store.listAccounts()) store.updateAccount(a.id, { proxy_id: null });
        return { ok: true };
      }
      const dead = store.listProxies().filter((p) => p.status === 'dead');
      for (const p of dead) store.deleteProxy(p.id);
      return { ok: true, deleted: dead.length };
    },
    settings: async ({ action, patch }) => {
      if (action === 'update') return { ok: true, settings: store.updateSettings(patch || {}) };
      return { ok: true, settings: store.getSettings() };
    },
    hma: async ({ action, gatewayId }) => engine.hmaAction(action || 'status', { gatewayId }),
  };

  registerMuseToolsWithBackend(server, backend, z);
}

/**
 * HTTP proxy registration (for external REV Unified / Agent IDE MCP server on port 11436).
 */
function registerMuseProxyMcpTools(server, { baseUrl = 'http://127.0.0.1:9334', z: injectedZ } = {}) {
  const z = resolveZod(injectedZ);
  if (!z) return;

  async function req(method, apiPath, body) {
    const res = await fetch(`${baseUrl}${apiPath}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return { ok: res.ok, status: res.status, text };
    }
  }

  const backend = {
    getState: (projectId) => req('GET', `/api/muse/state${projectId ? `?projectId=${projectId}` : ''}`),
    createTasks: (args) => req('POST', '/api/muse/tasks/bulk', args),
    runControl: (args) => req('POST', '/api/muse/tasks/action', args),
    mergeVideos: (args) => req('POST', '/api/muse/merge', args),
    getLibrary: ({ projectId, type, search }) => {
      const qs = new URLSearchParams();
      if (projectId) qs.set('projectId', String(projectId));
      if (type) qs.set('type', type);
      if (search) qs.set('search', search);
      return req('GET', `/api/muse/library?${qs.toString()}`);
    },
    accountsManage: (args) => {
      if (args.action === 'list') return req('GET', '/api/muse/accounts');
      if (args.action === 'add') return req('POST', '/api/muse/accounts', args);
      if (args.action === 'update') return req('PATCH', `/api/muse/accounts/${encodeURIComponent(args.id)}`, args);
      return req('DELETE', `/api/muse/accounts/${encodeURIComponent(args.id)}`);
    },
    accountAction: ({ accountId, action, cookies }) =>
      req('POST', `/api/muse/accounts/${encodeURIComponent(accountId)}/action`, { action, cookies }),
    accountsBulkAction: (action) => req('POST', '/api/muse/accounts/action', { action }),
    batchLogin: ({ action, raw, concurrency }) => {
      if (action === 'status') return req('GET', '/api/muse/accounts/batch-login/status');
      if (action === 'stop') return req('POST', '/api/muse/accounts/batch-login/stop');
      return req('POST', '/api/muse/accounts/batch-login', { raw, concurrency });
    },
    batchRegister: ({ action, count, domain, raw, concurrency, visible }) => {
      if (action === 'status') return req('GET', '/api/muse/accounts/batch-register/status');
      if (action === 'stop') return req('POST', '/api/muse/accounts/batch-register/stop');
      return req('POST', '/api/muse/accounts/batch-register', { count, domain, raw, concurrency, visible });
    },
    browserControl: ({ accountId, action, url, expression, visible, limit }) =>
      req('POST', `/api/muse/accounts/${encodeURIComponent(accountId)}/browser`, { action, url, expression, visible, limit }),
    proxies: ({ action, raw }) => {
      if (action === 'list') return req('GET', '/api/muse/proxies');
      if (action === 'add') return req('POST', '/api/muse/proxies', { raw });
      return req('POST', '/api/muse/proxies/action', { action });
    },
    settings: ({ action, patch }) =>
      action === 'update' ? req('POST', '/api/muse/settings', patch || {}) : req('GET', '/api/muse/settings'),
    hma: ({ action, gatewayId }) =>
      action === 'status'
        ? req('GET', '/api/muse/hma/status')
        : req('POST', '/api/muse/hma/action', { action, gatewayId }),
  };

  registerMuseToolsWithBackend(server, backend, z);
}

module.exports = { registerMuseMcpTools, registerMuseProxyMcpTools };
