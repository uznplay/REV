#!/usr/bin/env node
'use strict';

/**
 * Unified stdio MCP entry point.
 *
 * Historically this file only exposed browser tools; the IDE/terminal, agent
 * swarm, OmniRoute and Ghidra/REA/dnSpy tools lived in a second server. They
 * are now composed by `platform/mcp-gateway` so a single MCP client gets the
 * complete REV2 tool surface.
 */

const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
// Ensure no tool/module accidentally writes to stdout and corrupts the stdio JSON-RPC stream.
console.log = (...args) => console.error(...args);
const { createUnifiedServer } = require('./platform/mcp-gateway');
const { workspace } = require('./platform/workspace');
const { reToolsManager } = require('./re-tools-bridge');

async function main() {
  const { server, rpc, tools } = createUnifiedServer({ surface: 'all' });
  const shutdown = async () => {
    try {
      await reToolsManager.closeAll();
    } catch {
      /* ignore */
    }
    rpc.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[rev-mcp] unified MCP ready: ${tools.size} tools, workspace=${workspace.paths.root}`
  );
}

main().catch((err) => {
  console.error('[rev-mcp] Fatal error:', err);
  process.exit(1);
});
