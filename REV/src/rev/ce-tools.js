'use strict';
/**
 * Cheat Engine (AITools) MCP tool layer.
 *
 * The AITools extension inside Cheat Engine exposes its own MCP tool list over the
 * JSON-RPC socket (see vendor/aitools/mcpserver.lua).  This module mirrors that list as
 * `ce_*` tools on the rev-mcp server:
 *
 *   - the catalog is baked in from the Lua source (src/rev/ce-catalog.js) so the server
 *     starts and advertises everything even when Cheat Engine is closed;
 *   - the last live `tools/list` reply is cached in user-data/rev-ce-tools.json and merged
 *     on top (extra AITools-bridge tools, refreshed descriptions);
 *   - `ce_refresh_tools` re-reads the live list at any time; McpServer.tool() emits
 *     tools/list_changed by itself once a client is connected.
 *
 * Every proxied handler is lazy: it connects (auto-launching Cheat Engine unless
 * REV_CE_AUTOLAUNCH=0) only when the tool is actually called.
 */
const fs = require('fs');
const path = require('path');
const { jsonText, guard } = require('./mcp-text');
const { jsonSchemaToZodShape } = require('./schema');
const BUILTIN_CATALOG = require('./ce-catalog');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const CACHE_FILE = process.env.REV_CE_CACHE || path.join(ROOT_DIR, 'user-data', 'rev-ce-tools.json');
const PREFIX = 'ce_';
const TIMEOUT_MS = Number(process.env.REV_CE_TIMEOUT || 60000);
const AUTOLAUNCH = process.env.REV_CE_AUTOLAUNCH !== '0';

/** Names owned by this module itself; a CE tool may never shadow them. */
const CONTROL_NAMES = new Set([
  'ce_status',
  'ce_connect',
  'ce_stop',
  'ce_list_tools',
  'ce_refresh_tools',
  'ce_call',
  'ce_install_extension',
  'ce_hot_load',
  'ce_kernel_mode',
]);

function sanitize(raw) {
  return String(raw || '')
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function mcpName(ceName) {
  const name = PREFIX + sanitize(ceName);
  if (!name) return null;
  return name.length > 64 ? name.slice(0, 64) : name;
}

function normalizeToolList(list) {
  const out = [];
  const seen = new Set();
  for (const t of Array.isArray(list) ? list : []) {
    if (!t || typeof t.name !== 'string' || !t.name) continue;
    if (seen.has(t.name)) continue;
    seen.add(t.name);
    const schema = t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : {};
    out.push({
      name: t.name,
      description: typeof t.description === 'string' ? t.description : '',
      inputSchema: {
        type: 'object',
        properties: schema.properties && typeof schema.properties === 'object' ? schema.properties : {},
        required: Array.isArray(schema.required) ? schema.required : [],
      },
    });
  }
  return out;
}

function readCache() {
  try {
    const raw = fs.readFileSync(CACHE_FILE, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return normalizeToolList(parsed && parsed.tools);
  } catch {
    return [];
  }
}

function writeCache(tools) {
  const payload = { updatedAt: new Date().toISOString(), port: null, tools };
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(payload, null, 2), 'utf8');
  return payload.tools.length;
}

/** Baked-in catalog, overlaid with whatever the last live CE handshake reported. */
function loadCatalog() {
  const merged = new Map();
  for (const t of normalizeToolList(BUILTIN_CATALOG.tools)) merged.set(t.name, t);
  for (const t of readCache()) merged.set(t.name, t);
  return [...merged.values()];
}

function signature(entry) {
  return (
    entry.description +
    '|' +
    Object.keys(entry.inputSchema.properties).join(',') +
    '|' +
    entry.inputSchema.required.join(',')
  );
}

/**
 * @param {object} server  McpServer (or a test double exposing .tool())
 * @param {object} deps    { z, bridge, catalog }
 */
function registerCeTools(server, deps = {}) {
  const z = deps.z || require('zod');
  const bridge = deps.bridge || new (require('./ce-bridge').CheatEngineBridge)();
  const catalog = deps.catalog || loadCatalog();
  const installer = deps.installer || require('./ce-install');
  const installCtx = deps.installCtx || installer.makeContext();

  /** mcpToolName -> { ceName, entry } */
  const mapped = new Map();
  const skipped = [];

  const describe = (entry) => {
    const base = entry.description ? entry.description.trim() : `Cheat Engine tool ${entry.name}.`;
    return `${base} (proxied to Cheat Engine / AITools as "${entry.name}"; requires an attached process for memory tools)`;
  };

  const registerOne = (entry) => {
    const name = mcpName(entry.name);
    if (!name) return null;
    if (CONTROL_NAMES.has(name) || mapped.has(name)) {
      skipped.push({ tool: entry.name, mcpName: name, reason: 'reserved or duplicate name' });
      return null;
    }
    const shape = jsonSchemaToZodShape(entry.inputSchema);
    const ceName = entry.name;
    server.tool(
      name,
      describe(entry),
      shape,
      guard(async (args) => jsonText(await bridge.callTool(ceName, args || {}, { timeoutMs: TIMEOUT_MS, autoLaunch: AUTOLAUNCH })))
    );
    mapped.set(name, { ceName, entry });
    return name;
  };

  /** Keep the tool reply small: only files that would actually change are listed. */
  function briefInstall(res) {
    if (!res || !Array.isArray(res.files)) return res;
    const changed = res.files.filter((f) => f.state !== 'current').map((f) => ({ rel: f.rel, state: f.state }));
    return Object.assign({}, res, { files: changed, trackedFiles: res.files.length });
  }

  for (const entry of catalog) registerOne(entry);

  // --- control plane -------------------------------------------------------------

  server.tool(
    'ce_status',
    'Report the Cheat Engine MCP bridge: socket state, configured port, detected install dir, attached process and how many ce_* tools are mapped',
    { probeProcess: z.boolean().optional().describe('Also ask Cheat Engine which process is open (default: true, only when connected)') },
    guard(async (args) => {
      const { detectCheatEngineDir } = require('./ce-bridge');
      const install = installer.status(installCtx);
      const out = {
        connected: bridge.connected,
        host: bridge.host,
        port: bridge.port,
        autoLaunch: AUTOLAUNCH,
        window: installer.headless(process.env) ? 'hidden' : 'visible',
        launchedHeadless: bridge.headless,
        timeoutMs: TIMEOUT_MS,
        cheatEngineDir: install.cheatEngineDir || detectCheatEngineDir(),
        detectedBy: install.detectedBy,
        cacheFile: CACHE_FILE,
        cacheTools: readCache().length,
        catalogTools: catalog.length,
        mappedTools: mapped.size,
        lastError: bridge.lastError || null,
        install: {
          vendorFiles: install.vendorFiles,
          extensionDir: install.extensionDir || null,
          loaderInstalled: !!install.loaderInstalled,
          upToDate: !!install.upToDate,
          staleFiles: install.staleFiles || [],
          next: install.next,
        },
      };
      if (out.connected && args.probeProcess !== false) {
        try {
          out.target = await bridge.callTool('get_opened_process', {}, { timeoutMs: 8000, autoLaunch: false });
        } catch (err) {
          out.targetError = err.message;
        }
      }
      return jsonText(out);
    })
  );

  server.tool(
    'ce_connect',
    'Connect to (and if needed launch) Cheat Engine with the AITools MCP server, then sync the live tool list',
    {
      autoLaunch: z.boolean().optional().describe('Launch Cheat Engine if the socket is not listening (default: true)'),
      headless: z.boolean().optional().describe('Hide Cheat Engine window when auto-launching (default: true, or false when REV_CE_WINDOW=1 / REV_HEADLESS=0)'),
      timeoutMs: z.number().int().min(1000).max(180000).optional().describe('How long to wait for the MCP socket (default: 25000)'),
      refresh: z.boolean().optional().describe('Sync tools/list after connecting (default: true)'),
    },
    guard(async (args) => {
      await bridge.ensureConnected({
        autoLaunch: args.autoLaunch !== false,
        headless: args.headless,
        timeoutMs: args.timeoutMs || 25000,
      });
      const info = { connected: true, port: bridge.port, headless: bridge.headless, processID: null, tools: null };
      try {
        info.target = await bridge.callTool('get_opened_process', {}, { timeoutMs: 10000, autoLaunch: false });
      } catch (err) {
        info.targetError = err.message;
      }
      if (args.refresh !== false) info.sync = await refresh();
      return jsonText(info);
    })
  );

  server.tool(
    'ce_stop',
    'Close the connected Cheat Engine instance cleanly (via Lua closeCE) or force-terminate it with force:true',
    {
      force: z.boolean().optional().describe('Force-terminate Cheat Engine via taskkill if needed (default: false)'),
    },
    guard(async (args) => {
      if (typeof bridge.stop === 'function') {
        return jsonText(await bridge.stop({ force: args.force === true }));
      }
      return jsonText({ ok: false, error: 'Bridge does not implement stop()' });
    })
  );

  server.tool(
    'ce_list_tools',
    'List every ce_* tool exposed by this server, with the Cheat Engine tool it maps to and its parameters',
    {
      filter: z.string().optional().describe('Case-insensitive substring filter on tool name or description'),
      live: z.boolean().optional().describe('Ask Cheat Engine for the authoritative list instead of the local map (default: false)'),
    },
    guard(async (args) => {
      if (args.live) {
        const res = await bridge.request('tools/list', {}, { timeoutMs: TIMEOUT_MS, autoLaunch: AUTOLAUNCH });
        return jsonText({ source: 'live', tools: normalizeToolList(res && res.tools) });
      }
      const needle = args.filter ? String(args.filter).toLowerCase() : null;
      const rows = [...mapped.entries()]
        .map(([name, { ceName, entry }]) => ({
          name,
          ceTool: ceName,
          params: Object.entries(entry.inputSchema.properties).map(([p, def]) => ({
            name: p,
            type: def.type || 'any',
            required: entry.inputSchema.required.includes(p),
            description: def.description || '',
          })),
          description: entry.description,
        }))
        .filter((row) => !needle || row.name.toLowerCase().includes(needle) || row.description.toLowerCase().includes(needle));
      return jsonText({ source: 'local', count: rows.length, skipped, tools: rows });
    })
  );

  async function refresh() {
    const res = await bridge.request('tools/list', {}, { timeoutMs: TIMEOUT_MS, autoLaunch: AUTOLAUNCH });
    const live = normalizeToolList(res && res.tools);
    if (!live.length) throw new Error('Cheat Engine returned an empty tools/list - refusing to overwrite the catalog');
    const byName = new Map(live.map((t) => [t.name, t]));
    const added = [];
    const updated = [];
    for (const t of live) {
      const existing = [...mapped.values()].find((m) => m.ceName === t.name);
      if (!existing) {
        if (registerOne(t)) added.push(mcpName(t.name));
        continue;
      }
      if (signature(existing.entry) !== signature(t)) {
        updated.push(t.name);
        existing.entry = t;
      }
    }
    const gone = [...mapped.values()].filter((m) => !byName.has(m.ceName)).map((m) => m.ceName);
    try {
      writeCache(live);
    } catch {
      /* the cache is a nicety; never fail the refresh over it */
    }
    return { live: live.length, added, updated, notInCheatEngine: gone, cachedTo: CACHE_FILE };
  }

  server.tool(
    'ce_refresh_tools',
    'Re-read Cheat Engine tools/list and register any tool that appeared since startup (needs Cheat Engine running); also refreshes the offline cache',
    {},
    guard(async () => jsonText(await refresh()))
  );

  server.tool(
    'ce_call',
    'Call any Cheat Engine MCP tool by its original name, including tools this server has not mapped',
    {
      tool: z.string().describe('Cheat Engine tool name, e.g. "read_memory"'),
      arguments: z.record(z.any()).optional().describe('Arguments object passed through unchanged'),
      timeoutMs: z.number().int().min(1000).max(600000).optional(),
    },
    guard(async (args) =>
      jsonText(
        await bridge.callTool(String(args.tool), args.arguments || {}, {
          timeoutMs: args.timeoutMs || TIMEOUT_MS,
          autoLaunch: AUTOLAUNCH,
        })
      )
    )
  );

  server.tool(
    'ce_install_extension',
    'Install, update or remove the AITools MCP extension inside Cheat Engine straight from REV: mirrors vendor\\aitools to <CheatEngine>\\Extensions\\AITools and drops the autorun loader. Program Files needs one UAC prompt, which the tool raises itself -- there is never a script to run by hand',
    {
      apply: z.boolean().optional().describe('Actually copy the files (default: false = dry run reporting what would change)'),
      uninstall: z.boolean().optional().describe('Remove the extension folder and the autorun loader instead of installing'),
      launch: z.boolean().optional().describe('Start Cheat Engine right after a successful install (default: false)'),
      ceDir: z.string().optional().describe('Cheat Engine folder; auto-detected when omitted'),
      port: z.number().int().min(1).max(65535).optional().describe('MCP port written into the autorun loader (default: 20000)'),
      overwrite: z.boolean().optional().describe('Re-copy files even when they already match'),
      mirror: z.boolean().optional().describe('Delete files under Extensions\\AITools that REV no longer ships (default: true)'),
      allowElevation: z.boolean().optional().describe('Permit the single UAC prompt for a protected install (default: true)'),
    },
    guard(async (args) => {
      const opts = {
        apply: args.apply === true,
        uninstall: args.uninstall === true,
        launch: args.launch === true,
        overwrite: args.overwrite === true,
      };
      if (args.ceDir) opts.ceDir = String(args.ceDir);
      if (args.port) opts.port = Number(args.port);
      if (args.mirror === false) opts.mirror = false;
      if (args.allowElevation === false) opts.allowElevation = false;
      const res = opts.uninstall ? installer.uninstall(installCtx, opts) : installer.install(installCtx, opts);
      return jsonText(briefInstall(res));
    })
  );

  server.tool(
    'ce_hot_load',
    'Zero-install path to the Cheat Engine MCP socket: hands back one self-contained Lua chunk that dofiles the AITools scripts straight out of REV and starts the server. Nothing is copied into the Cheat Engine folder and there is no UAC prompt -- paste it into Cheat Engine (Lua Engine, Ctrl+Alt+L) and ce_connect works. When Cheat Engine already answers on the socket the chunk is executed for you instead',
    {
      port: z.number().int().min(1).max(65535).optional().describe('Port the embedded MCP server should listen on (default: the bridge port)'),
      execute: z.boolean().optional().describe('Push the chunk through execute_lua instead of only returning it (default: false, needs a live socket)'),
    },
    guard(async (args) => {
      const port = Number(args.port) || bridge.port || installer.DEFAULT_PORT;
      const script = installer.hotLoadScript(installCtx, port);
      const howto = [
        'in Cheat Engine press Ctrl+Alt+L (Lua Engine), paste the script field and press Execute',
        'then call ce_connect -- nothing had to be written inside the Cheat Engine folder',
      ];
      if (!args.execute) return jsonText({ port, executed: false, paste: true, script, next: howto });
      if (!bridge.connected) {
        try {
          await bridge.ensureConnected({ autoLaunch: false, timeoutMs: 3000 });
        } catch {
          /* reported below */
        }
      }
      if (!bridge.connected) {
        return jsonText({
          port,
          executed: false,
          script,
          blockers: [`Cheat Engine is not answering on 127.0.0.1:${port}, so REV has no channel to run the chunk`, `paste it instead: ${howto[0]}`],
        });
      }
      return jsonText({ port, executed: true, reply: await bridge.callTool('execute_lua', { code: script }, { timeoutMs: 30000, autoLaunch: false }) });
    })
  );

  server.tool(
    'ce_kernel_mode',
    'Initialize Cheat Engine DBK kernel driver (dbk_initialize) and toggle kernel-mode OpenProcess, Read/WriteProcessMemory, debugger interface, or write-protection bypass',
    {
      enable: z.boolean().optional().describe('Initialize DBK and apply requested kernel-mode hooks (default: true)'),
      openProcess: z.boolean().optional().describe('Use kernel-mode OpenProcess via DBK (default: true)'),
      memoryAccess: z.boolean().optional().describe('Use kernel-mode Read/WriteProcessMemory via DBK (default: true)'),
      debugger: z.boolean().optional().describe('Use kernel-mode debugger interface via DBK (default: false)'),
      ignoreWriteProtection: z.boolean().optional().describe('Ignore CR0 write protection during kernel writes (default: false)'),
      force: z.boolean().optional().describe('Attempt dbk_initialize() even if CEDRIVER73 previously failed with CERT_E_REVOKED (0x800b010c)'),
    },
    guard(async (args) => {
      const enable = args.enable !== false;
      if (enable && args.force !== true && process.platform === 'win32') {
        try {
          const { execFileSync } = require('child_process');
          const scOut = execFileSync('sc.exe', ['query', 'CEDRIVER73'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
          if (/0x800b010c|2148204812/i.test(scOut)) {
            return jsonText({
              available: true,
              initialized: false,
              service: 'CEDRIVER73',
              win32ExitCode: '0x800b010c (CERT_E_REVOKED)',
              error: 'Windows blocked Cheat Engine DBK driver (CEDRIVER73) with CERT_E_REVOKED (0x800b010c). Calling dbk_initialize() would show a blocking modal dialog in CE; pass force:true to retry anyway, or use user-mode / VM with test-signing.',
            });
          }
        } catch {
          /* service not created yet, proceed */
        }
      }
      await bridge.ensureConnected({ autoLaunch: AUTOLAUNCH, timeoutMs: 25000 });
      const useOpen = args.openProcess !== false;
      const useMem = args.memoryAccess !== false;
      const useDbg = args.debugger === true;
      const ignoreWp = args.ignoreWriteProtection === true;
      const lua = [
        'local res = { available = (type(dbk_initialize) == "function"), initialized = false, openProcess = false, memoryAccess = false, debugger = false, ignoreWriteProtection = false, errors = {} }',
        'if not res.available then',
        '  res.errors[#res.errors+1] = "dbk_initialize is not available in this Cheat Engine build"',
        '  return res',
        'end',
        `local wantEnable = ${enable ? 'true' : 'false'}`,
        'if wantEnable then',
        '  local ok, initRet = pcall(dbk_initialize)',
        '  if not ok then',
        '    res.errors[#res.errors+1] = "dbk_initialize error: " .. tostring(initRet)',
        '  elseif initRet == false then',
        '    res.errors[#res.errors+1] = "dbk_initialize returned false (driver blocked by Secure Boot / HVCI / Vulnerable Driver Blocklist or missing admin)"',
        '  else',
        '    res.initialized = true',
        '  end',
        '  if res.initialized then',
        `    if ${useOpen ? 'true' : 'false'} and type(dbk_useKernelmodeOpenProcess) == "function" then local ok2, e2 = pcall(dbk_useKernelmodeOpenProcess); res.openProcess = ok2; if not ok2 then res.errors[#res.errors+1] = tostring(e2) end end`,
        `    if ${useMem ? 'true' : 'false'} and type(dbk_useKernelmodeProcessMemoryAccess) == "function" then local ok3, e3 = pcall(dbk_useKernelmodeProcessMemoryAccess); res.memoryAccess = ok3; if not ok3 then res.errors[#res.errors+1] = tostring(e3) end end`,
        `    if ${useDbg ? 'true' : 'false'} and type(dbk_useKernelmodeDebuggerInterface) == "function" then local ok4, e4 = pcall(dbk_useKernelmodeDebuggerInterface); res.debugger = ok4; if not ok4 then res.errors[#res.errors+1] = tostring(e4) end end`,
        `    if ${ignoreWp ? 'true' : 'false'} and type(dbk_writesIgnoreWriteProtection) == "function" then local ok5, e5 = pcall(dbk_writesIgnoreWriteProtection, true); res.ignoreWriteProtection = ok5; if not ok5 then res.errors[#res.errors+1] = tostring(e5) end end`,
        '  end',
        'else',
        '  if type(dbk_writesIgnoreWriteProtection) == "function" then pcall(dbk_writesIgnoreWriteProtection, false) end',
        'end',
        'return res',
      ].join('\n');
      const reply = await bridge.callTool('execute_lua', { code: lua }, { timeoutMs: 30000, autoLaunch: false });
      return jsonText(reply);
    })
  );

  return {
    registered: [...mapped.keys()],
    skipped,
    mapped,
    refresh,
    bridge,
    catalogSource: BUILTIN_CATALOG.sourceHash,
  };
}

module.exports = { registerCeTools, loadCatalog, normalizeToolList, mcpName, CACHE_FILE, CONTROL_NAMES };
