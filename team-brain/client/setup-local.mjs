#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const syncScript = path.join(__dirname, 'team-brain-sync.mjs');
const mcpUrl = (process.env.TEAM_BRAIN_URL || 'https://hcmytb.vercel.app').replace(/\/+$/, '') + '/api/mcp';

// 1. Antigravity MCP (config, antigravity-ide, antigravity)
const agyMcpPaths = [
  path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json'),
  path.join(os.homedir(), '.gemini', 'antigravity-ide', 'mcp_config.json'),
  path.join(os.homedir(), '.gemini', 'antigravity', 'mcp_config.json'),
];
for (const mcpPath of agyMcpPaths) {
  let mcp = { mcpServers: {} };
  if (fs.existsSync(mcpPath)) {
    try {
      mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    } catch {}
  }
  mcp.mcpServers = mcp.mcpServers || {};
  mcp.mcpServers['team-brain'] = { serverUrl: mcpUrl };
  fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
  fs.writeFileSync(mcpPath, JSON.stringify(mcp, null, 2), 'utf8');
}

// 2. Antigravity Lifecycle Hooks (~/.gemini/config/hooks.json)
const hooksPath = path.join(os.homedir(), '.gemini', 'config', 'hooks.json');
let hooks = { hooks: {} };
if (fs.existsSync(hooksPath)) {
  try {
    hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  } catch {}
}
hooks.hooks = hooks.hooks || {};

function addHook(eventName, cmd) {
  hooks.hooks[eventName] = hooks.hooks[eventName] || [];
  const exists = hooks.hooks[eventName].some((g) => JSON.stringify(g).includes('team-brain-sync.mjs'));
  if (!exists) {
    hooks.hooks[eventName].push({
      hooks: [{ type: 'command', command: cmd }],
    });
  }
}

addHook('SessionStart', `node "${syncScript}" sync`);
addHook('Stop', `node "${syncScript}" harvest`);
fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
fs.writeFileSync(hooksPath, JSON.stringify(hooks, null, 2), 'utf8');

// 3. Cursor global/workspace helper (~/.cursor/mcp.json)
const cursorMcpPath = path.join(os.homedir(), '.cursor', 'mcp.json');
let cursorMcp = { mcpServers: {} };
if (fs.existsSync(cursorMcpPath)) {
  try {
    cursorMcp = JSON.parse(fs.readFileSync(cursorMcpPath, 'utf8'));
  } catch {}
}
cursorMcp.mcpServers = cursorMcp.mcpServers || {};
cursorMcp.mcpServers['team-brain'] = { url: mcpUrl };
fs.mkdirSync(path.dirname(cursorMcpPath), { recursive: true });
fs.writeFileSync(cursorMcpPath, JSON.stringify(cursorMcp, null, 2), 'utf8');

console.log('Configured Antigravity MCP, Antigravity Hooks (SessionStart + Stop), and Cursor MCP!');
