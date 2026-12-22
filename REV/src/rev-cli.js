#!/usr/bin/env node
'use strict';

/**
 * REV2 unified CLI.
 *
 *   rev doctor            resolve + verify every component
 *   rev status            JSON snapshot of the whole workspace
 *   rev start [--detach]  start OmniRoute (and the Electron browser)
 *   rev stop              stop the managed OmniRoute process
 *   rev mcp               unified stdio MCP (all tool surfaces)
 *   rev serve             unified HTTP MCP with token + optional tunnel
 *   rev open [url]        open the browser UI
 *
 * Everything reads `config/rev.config.json` through `platform/workspace`.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { workspace } = require('./platform/workspace');
const { RevSupervisor } = require('./platform/supervisor');

const HELP_TEXT = `REV2 unified CLI

  rev doctor            resolve + verify every component
  rev status [--json]   snapshot of the whole workspace
  rev start [--detach]  start OmniRoute (and the Electron browser)
                        flags: --no-browser --no-omniroute --url=<url>
  rev stop              stop the managed OmniRoute process
  rev mcp               unified stdio MCP server (all tools)
  rev serve             unified HTTP MCP server (127.0.0.1:11436)
  rev open [url]        open the browser UI

Everything reads config/rev.config.json through platform/workspace.
`;

function parseArgs(argv) {
  const args = { _: [] };
  for (const raw of argv) {
    if (raw.startsWith('--')) {
      const [key, value] = raw.slice(2).split('=');
      args[key] = value === undefined ? true : value;
    } else {
      args._.push(raw);
    }
  }
  return args;
}

function isProcessAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

function printHumanStatus(report) {
  const w = report.workspace;
  const rows = [
    ['workspace', w.paths.root],
    ['app', w.paths.appDir],
    ['user-data', w.paths.userDataDir],
    ['components', w.paths.componentsDir],
    ['omniroute', `${w.omniroute.dir} (${w.omniroute.version || 'missing'}, mode=${w.omniroute.mode})`],
    ['ghidra', w.ghidra.dir],
    ['rea', `${w.rea.dir}${w.rea.built ? '' : ' (not built)'}`],
    ['dnspy', w.dnspy.dir],
    ['java', w.java.home || '(not found)'],
  ];
  const width = Math.max(...rows.map(([k]) => k.length));
  for (const [key, value] of rows) {
    console.log(`${key.padEnd(width)}  ${value}`);
  }
  console.log(`omniroute health  ${report.omniroute.healthy ? 'UP' : 'DOWN'}`);
  console.log(`dnspy http        ${report.dnspyHttp.ok ? 'UP' : 'DOWN'}`);
}

async function commandDoctor() {
  const supervisor = new RevSupervisor();
  const report = await supervisor.doctor();
  printHumanStatus(report.status);
  console.log('');
  if (report.warnings?.length) {
    console.log('WARNINGS:');
    for (const warning of report.warnings) console.log(` - ${warning}`);
    console.log('');
  }
  if (report.ok) {
    console.log('OK: every component is resolved and ready.');
    process.exit(0);
  }
  console.log('BLOCKERS:');
  for (const problem of report.problems) console.log(` - ${problem}`);
  process.exit(1);
}

async function commandStatus(jsonOnly) {
  const supervisor = new RevSupervisor();
  const status = await supervisor.status();
  if (jsonOnly) {
    console.log(JSON.stringify(status, null, 2));
  } else {
    printHumanStatus(status);
    console.log('');
    console.log(JSON.stringify(status, null, 2));
  }
}

async function commandStart(args) {
  workspace.ensureDirs();
  const supervisor = new RevSupervisor({
    onOmniRouteStatus: (status) => {
      if (status.status === 'running' || status.status === 'error') {
        console.error(`[omniroute] ${status.status}${status.lastError ? `: ${status.lastError}` : ''}`);
      }
    },
  });

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    console.error('\n[rev] stopping OmniRoute...');
    await supervisor.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  const shouldStartOmniRoute =
    args.omniroute === true ||
    (!args['no-omniroute'] && Boolean(supervisor.omniRoute.getConfig().autoStart));

  if (shouldStartOmniRoute) {
    const pidFile = path.join(workspace.paths.runDir, 'omniroute.pid');
    let existingPid = null;
    try {
      existingPid = JSON.parse(fs.readFileSync(pidFile, 'utf8'))?.pid || null;
    } catch {
      /* no managed process */
    }
    if (existingPid && isProcessAlive(existingPid)) {
      console.log(`[rev] OmniRoute is already managed (pid=${existingPid}); reusing it.`);
    } else {
      try {
        const status = await supervisor.startOmniRoute({ detach: Boolean(args.detach || args.d) });
        console.log(
          `[rev] OmniRoute: ${status.status} -> ${status.baseUrl} (mode=${status.effectiveMode || status.mode})`
        );
      } catch (err) {
        console.error(`[rev] OmniRoute failed to start: ${err?.message || err}`);
        if (!args['no-browser']) process.exitCode = 1;
      }
    }
  } else if (!args['no-omniroute']) {
    console.log('[rev] OmniRoute autoStart is disabled; skipping startup (start it from REV UI when needed).');
  }

  let mcpChild = null;
  if (!args['no-mcp']) {
    const net = require('net');
    const portBusy = await new Promise((resolve) => {
      const s = net.createConnection({ host: '127.0.0.1', port: workspace.browser.ideMcpPort || 11436 });
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => resolve(false));
    });
    if (portBusy) {
      console.log(`[rev] HTTP MCP + Ngrok already listening on 127.0.0.1:${workspace.browser.ideMcpPort || 11436}; reusing it.`);
    } else {
      const mcpEntry = path.join(__dirname, 'agent-ide-mcp-server.js');
      mcpChild = spawn(process.execPath, [mcpEntry], {
        cwd: workspace.paths.root,
        detached: Boolean(args.detach || args.d),
        stdio: args.detach || args.d ? 'ignore' : 'inherit',
        windowsHide: true,
      });
      if (args.detach || args.d) mcpChild.unref();
      console.log(`[rev] HTTP MCP + Ngrok: launched pid=${mcpChild.pid}`);
    }
  }

  if (!args['no-browser']) {
    try {
      const res = supervisor.spawnBrowser({ startUrl: args.url });
      console.log(`[rev] browser: ${res.spawned ? `launched pid=${res.pid}` : res.reason}`);
    } catch (err) {
      console.error(`[rev] browser launch failed: ${err?.message || err}`);
    }
  }

  if (args.detach || args.d) {
    console.log('[rev] detached mode: leaving components running in the background.');
    return process.exit(process.exitCode || 0);
  }

  const origStop = stop;
  process.removeAllListeners('SIGINT');
  process.removeAllListeners('SIGTERM');
  const fullStop = async () => {
    if (mcpChild && !mcpChild.killed) {
      try { mcpChild.kill(); } catch {}
    }
    await origStop();
  };
  process.on('SIGINT', fullStop);
  process.on('SIGTERM', fullStop);

  console.log('[rev] Ctrl+C to stop the managed components.');
  await new Promise(() => {});
}

async function commandStop() {
  const pidFile = path.join(workspace.paths.runDir, 'omniroute.pid');
  let record = null;
  try {
    record = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  } catch {
    /* ignore */
  }
  if (!record?.pid) {
    console.log('No managed OmniRoute process recorded.');
    return;
  }
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(record.pid), '/T', '/F'], { stdio: 'inherit', windowsHide: true });
  } else {
    try {
      process.kill(record.pid, 'SIGTERM');
    } catch {
      /* ignore */
    }
  }
  try {
    fs.unlinkSync(pidFile);
  } catch {
    /* ignore */
  }
  console.log(`Stopped OmniRoute (pid=${record.pid}).`);
}

async function commandMcp() {
  const { createUnifiedServer } = require('./platform/mcp-gateway');
  const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
  const { reToolsManager } = require('./re-tools-bridge');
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
  await server.connect(new StdioServerTransport());
  console.error(`[rev mcp] unified MCP ready: ${tools.size} tools, workspace=${workspace.paths.root}`);
}

function commandServe() {
  // Run the HTTP MCP server in-process so it also works inside the Node SEA
  // single-file build (where spawning `node <script>` is impossible).
  require('./agent-ide-mcp-server');
}

async function commandOpen(args) {
  const supervisor = new RevSupervisor();
  const res = supervisor.spawnBrowser({ startUrl: args._[0] || args.url });
  console.log(res.spawned ? `Browser launched (pid=${res.pid})` : res.reason);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] || 'status';

  switch (command) {
    case 'doctor':
    case 'verify':
      await commandDoctor();
      break;
    case 'status':
    case 'info':
      await commandStatus(Boolean(args.json));
      break;
    case 'start':
      await commandStart(args);
      break;
    case 'stop':
      await commandStop();
      break;
    case 'mcp':
      await commandMcp();
      break;
    case 'serve':
    case 'ide-mcp':
      commandServe();
      break;
    case 'open':
      await commandOpen(args);
      break;
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP_TEXT);
      break;
    default:
      console.error(`Unknown command: ${command}`);
      console.error('Run: rev help');
      process.exit(1);
  }
}

main().catch((err) => {
  console.error('[rev] Fatal:', err?.stack || err?.message || err);
  process.exit(1);
});
