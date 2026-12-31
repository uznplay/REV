'use strict';

/**
 * Unified MCP gateway.
 *
 * Before this module existed REV exposed three unrelated MCP surfaces:
 *   - `src/mcp-server.js`            (browser + RE + OmniRoute, stdio)
 *   - `src/agent-ide-mcp-server.js`  (IDE + agents + a subset of browser + RE, HTTP)
 *   - `src/electron/embedded-mcp-server.js` (browser only, inside Electron)
 *
 * They duplicated tool names, transports and configuration. This factory
 * composes every tool surface into one server instance and silently skips
 * duplicate registrations, so every client sees the same complete tool set.
 */

const fs = require('fs');
const path = require('path');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { workspace } = require('./workspace');
const { BrowserRpcClient } = require('../browser-rpc-client');
const { ChromeCdpBridge } = require('../chrome-cdp-bridge');
const { registerRevBrowserTools, REV_MCP_INSTRUCTIONS } = require('../rev-mcp-tools');
const { registerAgentIdeTools } = require('../agent-ide-tools');
const { registerOfficeTools } = require('../office-tools');
const { registerArmorTools } = require('../armor-tools');

const ALLOW_ONCE_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/**
 * Make tool registration idempotent and route the legacy `server.tool(...)`
 * signature through `server.registerTool(...)` so annotations are preserved.
 * Returns the set of names that actually got registered.
 */
function instrumentServer(server) {
  const seen = new Set();
  const originalRegisterTool = server.registerTool.bind(server);
  const originalTool = server.tool.bind(server);

  server.registerTool = (name, ...rest) => {
    if (seen.has(name)) return { name, duplicate: true };
    seen.add(name);
    return originalRegisterTool(name, ...rest);
  };

  server.tool = (name, description, schema, handler) => {
    if (typeof description === 'string' && typeof handler === 'function') {
      return server.registerTool(
        name,
        { description, inputSchema: schema, annotations: ALLOW_ONCE_ANNOTATIONS },
        handler
      );
    }
    return originalTool(name, description, schema, handler);
  };

  return seen;
}

function createChromeBackend({ rpc, chromeBridge, state }) {
  const callBackend = async (method, params = {}) => {
    if (state.mode !== 'chrome') return rpc.call(method, params);

    switch (method) {
      case 'tab.list':
        return chromeBridge.listTabs();
      case 'tab.create':
        return chromeBridge.createTab(params.url);
      case 'tab.switch':
        chromeBridge.activeTargetId = params.tabId;
        return { activeTabId: params.tabId };
      case 'navigate':
        return chromeBridge.navigate(params.url, params.tabId);
      case 'screenshot':
        return chromeBridge.screenshot(params);
      case 'evaluate':
        return chromeBridge.evaluate(params.expression, params.tabId);
      case 'click':
        return chromeBridge.click(params);
      case 'fill':
        return chromeBridge.fill(params);
      case 'cdp_send':
        return chromeBridge.cdpSend(params.method, params.params || {}, params.tabId);
      default:
        throw new Error(
          `Tool "${method}" is Electron-only. Switch back with browser_mode({ mode: "electron" }).`
        );
    }
  };

  const switchBackendMode = async ({ mode, cdpPort, launchIfNeeded = true } = {}) => {
    state.mode = mode === 'chrome' ? 'chrome' : 'electron';
    if (state.mode === 'chrome') {
      if (cdpPort) chromeBridge.port = Number(cdpPort) || chromeBridge.port;
      await chromeBridge.ensureRunning({ launchIfNeeded });
      return { mode: 'chrome', cdpPort: chromeBridge.port, connected: true };
    }
    return { mode: 'electron', rpcPort: workspace.browser.rpcPort, connected: Boolean(rpc.ws) };
  };

  return { callBackend, switchBackendMode };
}

/**
 * @param {object} options
 * @param {"all"|"browser"|"ide"} [options.surface="all"]
 * @param {boolean} [options.spawnOnDemand=true] spawn Electron on first browser call
 * @param {string} [options.name="rev-unified"]
 * @returns {{server: McpServer, rpc: BrowserRpcClient, chromeBridge: ChromeCdpBridge, tools: Set<string>}}
 */
function createUnifiedServer({
  surface = 'all',
  spawnOnDemand = true,
  name = 'rev-unified',
  version = '2.0.0',
} = {}) {
  const server = new McpServer(
    { name, version },
    {
      instructions: [
        'REV2 unified MCP server: browser automation, IDE/filesystem/terminal, multi-provider sub-agent swarm (Gemini/Qwen/z.ai), specialist role library, OmniRoute AI routing, and the integrated RE toolchain (Ghidra/REA/dnSpy).',
        'Sub-agent swarm quick rules: call `agent_roles` before `agent_spawn` to route work to a Claude-style specialist (slug or "category/slug"); sub-agents are leaf workers and must not spawn or coordinate further agents; `max_agents` defaults to 1; `agent_assign` ignores `new_chat:true`; there is no `agent_read_result` tool (use `agent_status`, `gemini_peer_collect`, or the pushed `[SWARM EVENT - SUB-AGENT REPORT]`); Qwen/z.ai are chat-only advisors without MCP tools; use `goal_*` for the PASS/REVISE/FAIL state machine.',
        '',
        REV_MCP_INSTRUCTIONS,
        '',
        'Configuration is centralised in config/rev.config.json. Call `re_status` first when working with reverse engineering tools.',
      ].join('\n'),
    }
  );

  const tools = instrumentServer(server);
  const rpc = new BrowserRpcClient({ spawnOnDemand });
  const chromeBridge = new ChromeCdpBridge({
    port: Number(process.env.REV_CHROME_CDP_PORT || 9222),
    userDataDir: path.join(workspace.paths.userDataDir, 'chrome-profile'),
  });
  const state = { mode: process.env.REV_BROWSER_MODE === 'chrome' ? 'chrome' : 'electron' };
  const { callBackend, switchBackendMode } = createChromeBackend({ rpc, chromeBridge, state });

  if (surface !== 'ide') {
    registerRevBrowserTools(server, {
      callRpc: (method, params) => rpc.call(method, params),
      callBackend,
      switchBackendMode,
    });
  }

  if (surface !== 'browser') {
    registerAgentIdeTools(server, { rpc });
    registerOfficeTools(server, { z });
    registerArmorTools(server);
  }

  // Also compose REV native/dynamic reverse-engineering layers (Static PE, Cheat Engine, x64dbg, UnpackThemida)
  // when present so Antigravity only needs one unified MCP server.
  const revSrcDir =
    process.env.REV_NATIVE_MCP_DIR ||
    (fs.existsSync(path.resolve(__dirname, '..', 'rev', 'static-tools.js'))
      ? path.resolve(__dirname, '..', 'rev')
      : path.resolve(workspace.paths.root, '..', '..', 'REV', 'REV', 'REV', 'src', 'rev'));
  if (fs.existsSync(path.join(revSrcDir, 'static-tools.js'))) {
    const { registerStaticTools } = require(path.join(revSrcDir, 'static-tools.js'));
    const { registerCeTools } = require(path.join(revSrcDir, 'ce-tools.js'));
    const { registerDbgTools } = require(path.join(revSrcDir, 'dbg-tools.js'));
    const { registerUnpackTools } = require(path.join(revSrcDir, 'unpack-tools.js'));
    registerStaticTools(server, { z });
    registerCeTools(server, { z });
    registerDbgTools(server, { z });
    registerUnpackTools(server, { z });
  }

  // Optional Muse Studio component MCP tools (proxied to embedded server /api/muse/*)
  try {
    const museCfg = workspace.config?.components?.['muse-studio'];
    if (!museCfg || museCfg.enabled !== false) {
      const museDir = museCfg?.dir
        ? path.resolve(workspace.root, museCfg.dir)
        : path.join(workspace.paths.componentsDir, 'muse-studio');
      const museMcpFile = path.join(museDir, 'mcp-tools.js');
      if (fs.existsSync(museMcpFile)) {
        const { registerMuseProxyMcpTools } = require(museMcpFile);
        const port = workspace.browser?.embeddedMcpPort || 9334;
        registerMuseProxyMcpTools(server, { baseUrl: `http://127.0.0.1:${port}`, z });
      }
    }
  } catch (err) {
    console.warn('[mcp-gateway] optional muse-studio tools skipped:', err?.message || err);
  }

  return { server, rpc, chromeBridge, tools, getMode: () => state.mode };
}

module.exports = {
  createUnifiedServer,
  instrumentServer,
  ALLOW_ONCE_ANNOTATIONS,
};
