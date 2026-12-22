'use strict';
/**
 * rev-mcp -- one stdio MCP server for the whole reverse-engineering stack.
 *
 * Layers (all registered on a single McpServer so any MCP client gets them at once):
 *   static  pe_* / bin_*      offline PE + binary analysis (pure Node, src/rev/pe.js)
 *   live    ce_*              proxied Cheat Engine / AITools tools (src/rev/ce-bridge.js)
 *   debug   dbg_*             x64dbg + ScyllaHide/TitanHide integration state (src/rev/dbg-tools.js)
 *   meta    rev_status        what is wired up and what is reachable right now
 *
 * Nothing connects or scans at startup: Cheat Engine is only touched when a ce_* tool
 * runs, so the server is safe to leave attached with the debugger closed.
 */

const path = require('path');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const z = require('zod');

const { jsonText, guard } = require('./mcp-text');
const { registerStaticTools } = require('./static-tools');
const { registerCeTools, CONTROL_NAMES, CACHE_FILE: CE_CACHE_FILE } = require('./ce-tools');
const { registerDbgTools, CONFIG_FILE: DBG_CONFIG_FILE } = require('./dbg-tools');
const { registerUnpackTools } = require('./unpack-tools');
const { detectCheatEngineDir } = require('./ce-bridge');
const installer = require('./ce-install');

// Same process, same bundle: `rev-mcp.cjs --install-ce --apply` runs the Cheat Engine
// extension installer instead of the stdio server, so there is never a separate script
// to run by hand.  See main() below.
const INSTALL_MODE = process.argv.slice(2).includes('--install-ce');

const server = new McpServer({
  name: 'rev-mcp',
  version: '1.0.0',
});

const staticApi = registerStaticTools(server, { z });
const ceApi = registerCeTools(server, { z });
const dbgApi = registerDbgTools(server, { z });
const unpackApi = registerUnpackTools(server, { z });

server.tool(
  'rev_status',
  'Report the state of every rev-mcp layer: registered tool counts, Cheat Engine bridge (port, auto-launch, attached target), whether the AITools extension is installed in Cheat Engine, and the x64dbg/ScyllaHide/TitanHide integration. Set deep:true to also scan for x64dbg installs, build artifacts and the live extension layout',
  { deep: z.boolean().optional().describe('Run the filesystem/toolchain probes (a little slower)') },
  guard(async ({ deep }) => {
    const out = {
      server: { name: 'rev-mcp', version: '1.0.0', entry: path.join(__dirname, 'mcp-server.js') },
      layers: {
        static: { tools: staticApi.registered.length, sample: staticApi.registered.slice(0, 6) },
        cheatEngine: {
          proxied: ceApi.registered.length,
          control: [...CONTROL_NAMES],
          total: ceApi.registered.length + CONTROL_NAMES.size,
          skipped: ceApi.skipped,
          catalogHash: ceApi.catalogSource,
          cacheFile: CE_CACHE_FILE,
        },
        debug: {
          tools: dbgApi.registered.length,
          sample: dbgApi.registered,
          session: dbgApi.sessionInfo(),
        },
        unpack: {
          tools: unpackApi.registered.length,
          sample: unpackApi.registered,
        },
      },
      bridge: {
        host: ceApi.bridge.host,
        port: ceApi.bridge.port,
        connected: ceApi.bridge.connected,
        lastError: ceApi.bridge.lastError || null,
        cheatEngineDir: detectCheatEngineDir(),
      },
      config: { ceConfig: installer.CONFIG_FILE, dbgConfig: DBG_CONFIG_FILE },
    };
    // Cheap first: what REV recorded from the last install.  The full probe (running
    // process, registry) only runs when the caller asked for a deep status.
    const installCtx = installer.makeContext();
    const cfg = installer.readConfig(installCtx, installCtx.configFile);
    out.cheatEngine = {
      vendorDir: installer.VENDOR_DIR,
      port: Number(process.env.REV_CE_PORT || cfg.port || installer.DEFAULT_PORT),
      recordedDir: cfg.cheatEngineDir || null,
      extensionInstalled: cfg.extensionInstalled === true,
      installedAt: cfg.extensionInstalledAt || null,
    };
    if (deep) out.cheatEngine.status = installer.status(installCtx);
    if (deep) {
      out.debug.buildPlan = dbgApi.buildPlan();
      out.debug.headless = dbgApi.headlessInfo();
      out.debug.x64dbg = dbgApi.detectX64dbg().map((i) => ({ root: i.root, exes: i.exes, pluginDirs: i.pluginDirs }));
    }
    return jsonText(out);
  })
);

async function main() {
  if (INSTALL_MODE) {
    process.exitCode = await installer.cliMain(process.argv.slice(2));
    return;
  }
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[rev-mcp] ready: ${staticApi.registered.length} static + ${ceApi.registered.length + CONTROL_NAMES.size} cheat-engine + ${dbgApi.registered.length + 1} debug/meta tools`
  );
}

main().catch((err) => {
  console.error('[rev-mcp] Fatal error:', err);
  process.exit(1);
});

module.exports = { server, staticApi, ceApi, dbgApi };
