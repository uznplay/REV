'use strict';
/**
 * Harness for src/rev/ce-tools.js.
 *
 * Runs the real handlers against a fake CheatEngineBridge so the module is verified
 * without Cheat Engine being up, and additionally exercises the live path when
 * REV_CE_LIVE=1 and the AITools socket answers.
 *
 *   node scripts/rev-ce-test.js
 *   $env:REV_CE_LIVE='1'; node scripts/rev-ce-test.js
 */
const path = require('path');
const os = require('os');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const SCRATCH = path.join(os.tmpdir(), 'rev-scratch');
fs.mkdirSync(SCRATCH, { recursive: true });
// Must be set before ce-tools is required: CACHE_FILE is resolved at module load.
process.env.REV_CE_CACHE = path.join(SCRATCH, 'rev-ce-tools-test.json');
try {
  fs.unlinkSync(process.env.REV_CE_CACHE);
} catch {
  /* first run */
}

const { z } = require(path.join(ROOT, 'node_modules', 'zod'));
const { registerCeTools, normalizeToolList, mcpName, CONTROL_NAMES } = require(path.join(ROOT, 'src', 'rev', 'ce-tools.js'));
const BUILTIN = require(path.join(ROOT, 'src', 'rev', 'ce-catalog.js'));

let checks = 0;
let failures = 0;
function ok(label, cond, detail) {
  checks++;
  if (cond) {
    console.log(`OK   ${label}`);
  } else {
    failures++;
    console.log(`FAIL ${label}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`);
  }
}
function eq(label, actual, expected) {
  ok(label, actual === expected, { actual, expected });
}

const tools = new Map();
const required = new Map();
const fakeServer = {
  tool(name, description, shape, handler) {
    if (typeof name !== 'string' || !name) throw new Error(`bad tool name: ${name}`);
    if (tools.has(name)) throw new Error(`duplicate tool name: ${name}`);
    if (typeof description !== 'string' || description.length < 20) throw new Error(`${name}: description too short`);
    for (const [key, node] of Object.entries(shape)) {
      if (!node || typeof node._def !== 'object') throw new Error(`${name}.${key}: not a zod schema`);
      if (!node.isOptional()) required.set(`${name}.${key}`, true);
    }
    tools.set(name, { description, shape, handler });
  },
};

function makeBridge(opts = {}) {
  return {
    host: '127.0.0.1',
    port: 20000,
    connected: !!opts.connected,
    headless: opts.headless === undefined ? null : opts.headless,
    lastError: null,
    calls: [],
    requests: [],
    async ensureConnected(o) {
      if (opts.rejectConnect) throw new Error('Cheat Engine MCP socket not listening on 127.0.0.1:20000');
      this.connected = true;
      return {};
    },
    async request(method, params, o) {
      this.requests.push({ method, o });
      if (method !== 'tools/list') throw new Error(`unsupported method ${method}`);
      return { tools: opts.live || [] };
    },
    async callTool(name, args, o) {
      this.calls.push({ name, args, o });
      if (opts.rejectConnect) throw new Error('Cheat Engine MCP socket not listening on 127.0.0.1:20000');
      if (opts.failCall) throw new Error(opts.failCall);
      return { ok: true, tool: name, echo: args };
    },
  };
}

/** Deterministic stand-in for src/rev/ce-install.js so the harness never touches the disk. */
function makeInstaller(opts = {}) {
  const calls = [];
  return {
    calls,
    DEFAULT_PORT: 20000,
    makeContext: () => ({ fake: true }),
    // Mirrors the real module: whether Cheat Engine is spawned without a window.
    headless: (env) => {
      const e = env || {};
      return !(String(e.REV_CE_WINDOW || '') === '1' || String(e.REV_HEADLESS || '') === '0');
    },
    status: () => ({
      detected: true,
      cheatEngineDir: 'C:\\Fake\\Cheat Engine',
      detectedBy: 'config',
      vendorFiles: 19,
      extensionDir: 'C:\\Fake\\Cheat Engine\\Extensions\\AITools',
      loaderInstalled: true,
      upToDate: !opts.stale,
      staleFiles: opts.stale ? ['mcpserver.lua'] : [],
      next: ['nothing to do'],
    }),
    hotLoadScript: (ctx, port) =>
      `-- rev hot load on ${port}\nlocal base = [[C:/REV/vendor/aitools/]]\npcall(dofile, base .. 'aibase.lua')\nreturn MCPServer ~= nil and MCPServer.start(${port}, true)`,
    install: (ctx, o) => {
      calls.push({ op: 'install', ctx, o });
      return {
        ok: !opts.installFails,
        apply: o.apply === true,
        blockers: opts.installFails ? ['vendor\\aitools is incomplete'] : [],
        files: [
          { rel: 'aibase.lua', state: 'current' },
          { rel: 'mcpserver.lua', state: 'written' },
          { rel: 'luaapi.lua', state: 'stale' },
        ],
      };
    },
    uninstall: (ctx, o) => {
      calls.push({ op: 'uninstall', ctx, o });
      return { ok: true, uninstalled: true, files: [{ rel: 'aibase.lua', state: 'removed' }] };
    },
  };
}

let bridge = makeBridge();
const installer = makeInstaller();
const api = registerCeTools(fakeServer, { z, bridge, catalog: undefined, installer, installCtx: { fake: true } });
// catalog defaults to loadCatalog(); rebuild explicitly with the baked-in list for determinism
const proxied = [...api.mapped.entries()];

async function call(name, args) {
  const t = tools.get(name);
  if (!t) throw new Error(`tool not registered: ${name}`);
  const parsed = z.object(t.shape).safeParse(args);
  if (!parsed.success) throw new Error(`${name} args rejected: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
  const res = await t.handler(parsed.data, {});
  if (!res || !Array.isArray(res.content) || typeof res.content[0] !== 'object') throw new Error(`${name}: malformed CallToolResult`);
  if (typeof res.content[0].text !== 'string') throw new Error(`${name}: content[0].text is not a string`);
  return JSON.parse(res.content[0].text);
}
async function callExpectThrow(name, args) {
  const t = tools.get(name);
  const parsed = z.object(t.shape).safeParse(args);
  if (!parsed.success) return { rejected: parsed.error.issues.map((i) => i.path.join('.')).join(',') };
  return await t.handler(parsed.data, {});
}
function payload(res) {
  return JSON.parse(res.content[0].text);
}

const EXPECTED = [
  'get_opened_process',
  'open_process',
  'get_process_list',
  'pause_process',
  'unpause_process',
  'read_memory',
  'read_bytes',
  'write_memory',
  'write_bytes',
  'resolve_pointer_chain',
  'create_scan',
  'refine_scan',
  'get_scan_results',
  'free_scan',
  'disassemble',
  'assemble',
  'auto_assemble',
  'check_auto_assemble_syntax',
  'enum_modules',
  'resolve_symbol',
  'get_symbol_from_address',
  'get_function_range',
  'get_address_list',
  'create_memory_record',
  'set_memory_record',
  'delete_memory_record',
  'start_watchpoint',
  'get_watchpoint_results',
  'stop_watchpoint',
  'execute_lua',
];

async function main() {
  // --- catalog integrity ---------------------------------------------------------
  eq('catalog tool count', BUILTIN.tools.length, EXPECTED.length);
  const catalogNames = BUILTIN.tools.map((t) => t.name);
  ok(
    'catalog matches expected AITools list',
    EXPECTED.every((n) => catalogNames.includes(n)),
    EXPECTED.filter((n) => !catalogNames.includes(n))
  );
  ok('catalog has a source hash', /^[0-9a-f]{16}$/.test(BUILTIN.sourceHash), BUILTIN.sourceHash);
  const rm = BUILTIN.tools.find((t) => t.name === 'read_memory');
  eq('read_memory requires address+type', rm.inputSchema.required.join(','), 'address,type');
  ok('read_memory keeps the type enum', Array.isArray(rm.inputSchema.properties.type.enum) && rm.inputSchema.properties.type.enum.includes('pointer'));
  const rpc = BUILTIN.tools.find((t) => t.name === 'resolve_pointer_chain');
  eq('resolve_pointer_chain offsets type', rpc.inputSchema.properties.offsets.type, 'array');
  const wp = BUILTIN.tools.find((t) => t.name === 'start_watchpoint');
  ok('start_watchpoint watch_type enum', (wp.inputSchema.properties.watch_type.enum || []).join('/') === 'write/access');
  ok('every catalog tool has a description', BUILTIN.tools.every((t) => t.description.length > 10));
  ok('normalizeToolList drops junk', normalizeToolList([null, { name: '' }, { name: 'a' }, { name: 'a' }]).length === 1);

  // --- registration --------------------------------------------------------------
  eq('proxied tools registered', proxied.length, EXPECTED.length);
  eq('naming scheme', mcpName('read_memory'), 'ce_read_memory');
  ok('every proxy is registered under ce_*', proxied.every(([name]) => name.startsWith('ce_')));
  for (const name of ['ce_status', 'ce_connect', 'ce_list_tools', 'ce_refresh_tools', 'ce_call', 'ce_install_extension', 'ce_hot_load']) {
    ok(`control tool ${name}`, tools.has(name));
  }
  ok('no CE tool collides with a control name', api.skipped.length === 0, api.skipped);
  ok('every proxy description mentions the CE tool', proxied.every(([, { entry }]) => tools.get(mcpName(entry.name)).description.includes(entry.name)));

  // --- schema validation happens at the MCP boundary ------------------------------
  ok('schema: ce_open_process.process required', required.get('ce_open_process.process') === true);
  ok('schema: ce_read_memory.length optional', !required.get('ce_read_memory.length'));
  const badType = await callExpectThrow('ce_read_memory', { address: '0x10', type: 'not_a_type' });
  ok('schema: bad enum rejected', !!badType.rejected || !!badType.error, badType);
  const missing = await callExpectThrow('ce_read_bytes', { address: '0x10' });
  ok('schema: missing required count rejected', !!missing.rejected, missing);

  // --- proxy behaviour (offline: bridge.connect must be lazy) ----------------------
  bridge.calls.length = 0;
  const read = await call('ce_read_memory', { address: '0x1234', type: 'int32', length: 4 });
  eq('proxy forwards CE tool name', bridge.calls[0].name, 'read_memory');
  eq('proxy forwards arguments', JSON.stringify(bridge.calls[0].args), JSON.stringify({ address: '0x1234', type: 'int32', length: 4 }));
  ok('proxy passes timeoutMs', typeof bridge.calls[0].o.timeoutMs === 'number');
  eq('proxy returns unwrapped payload', read.ok, true);
  ok('optional args are not invented', bridge.calls[0].args.is_wide === undefined);

  const scan = await call('ce_create_scan', { value: '100', var_type: 'dword', scan_option: 'exact' });
  eq('scan proxy round-trips', scan.tool, 'create_scan');
  const lua = await call('ce_execute_lua', { code: 'return getOpenedProcessID()' });
  eq('lua proxy round-trips', lua.tool, 'execute_lua');

  // --- error paths must stay MCP-valid --------------------------------------------
  const failing = makeBridge({ failCall: 'Process not opened' });
  const failTools = new Map();
  const failServer = { tool: (n, d, s, h) => failTools.set(n, { shape: s, handler: h }) };
  registerCeTools(failServer, { z, bridge: failing, catalog: [BUILTIN.tools[5]] });
  const errRes = await failTools.get('ce_read_memory').handler({ address: '0x1', type: 'byte' }, {});
  const errPayload = payload(errRes);
  ok('bridge failure becomes a readable error, not a protocol error', typeof errPayload.error === 'string' && /not opened/i.test(errPayload.error), errPayload);

  const offline = makeBridge({ rejectConnect: true });
  const offlineTools = new Map();
  registerCeTools({ tool: (n, d, s, h) => offlineTools.set(n, { shape: s, handler: h }) }, {
    z,
    bridge: offline,
    catalog: [BUILTIN.tools[1]],
  });
  const offRes = payload(await offlineTools.get('ce_open_process').handler({ process: 'notepad.exe' }, {}));
  ok('offline hint survives', /not listening|not running/i.test(offRes.error || ''), offRes);

  // --- ce_call passthrough ---------------------------------------------------------
  bridge.calls.length = 0;
  const raw = await call('ce_call', { tool: 'read_integer', arguments: { address: '0x40', type: 4 } });
  eq('ce_call forwards unmapped tool', bridge.calls[0].name, 'read_integer');
  eq('ce_call forwards args untouched', raw.echo.type, 4);

  // --- ce_list_tools ---------------------------------------------------------------
  const listed = await call('ce_list_tools', {});
  eq('ce_list_tools count', listed.count, EXPECTED.length);
  const listedFiltered = await call('ce_list_tools', { filter: 'watch' });
  eq('ce_list_tools filter works', listedFiltered.count, 3);
  ok('ce_list_tools exposes param metadata', listed.tools[1].params.some((p) => p.name === 'process' && p.required));

  // --- ce_status --------------------------------------------------------------------
  const status = await call('ce_status', {});
  eq('ce_status reports port', status.port, 20000);
  eq('ce_status mapped count', status.mappedTools, EXPECTED.length);
  ok('ce_status not connected', status.connected === false);
  eq('ce_status reports the hidden-window policy', status.window, 'hidden');
  eq('ce_status reports no headless launch yet', status.launchedHeadless, null);
  ok('ce_status cache path is inside scratch', status.cacheFile.endsWith('rev-ce-tools-test.json'), status.cacheFile);
  eq('ce_status cache empty before refresh', status.cacheTools, 0);

  // --- rev-native install plumbing -------------------------------------------------
  ok('ce_status carries the installer verdict', !!status.install, status);
  eq('ce_status reports vendor files', status.install.vendorFiles, 19);
  ok('ce_status says the loader is in place', status.install.loaderInstalled === true);
  ok('ce_status reports up to date', status.install.upToDate === true);
  eq('ce_status uses the detected CE dir', status.cheatEngineDir, 'C:\\Fake\\Cheat Engine');
  eq('ce_status names the detection source', status.detectedBy, 'config');

  installer.calls.length = 0;
  const dry = await call('ce_install_extension', {});
  eq('install defaults to a dry run', installer.calls[0].o.apply, false);
  eq('install is routed to the installer', installer.calls[0].op, 'install');
  ok('install passes the injected context', installer.calls[0].ctx && installer.calls[0].ctx.fake === true);
  eq('dry run trims unchanged files', dry.files.length, 2);
  eq('dry run still counts every tracked file', dry.trackedFiles, 3);
  ok('file entries keep rel+state', dry.files[0].rel === 'mcpserver.lua' && dry.files[0].state === 'written', dry.files);

  const applied = await call('ce_install_extension', { apply: true, launch: true, ceDir: 'C:\\CE', port: 21000, mirror: false, allowElevation: false });
  eq('apply reaches the installer', installer.calls[1].o.apply, true);
  eq('launch reaches the installer', installer.calls[1].o.launch, true);
  eq('ceDir reaches the installer', installer.calls[1].o.ceDir, 'C:\\CE');
  eq('port reaches the installer', installer.calls[1].o.port, 21000);
  eq('mirror=false reaches the installer', installer.calls[1].o.mirror, false);
  eq('allowElevation=false reaches the installer', installer.calls[1].o.allowElevation, false);
  ok('apply reply is ok', applied.ok === true);

  await call('ce_install_extension', { uninstall: true });
  eq('uninstall is routed to the installer', installer.calls[2].op, 'uninstall');
  ok('uninstall reply is ok', installer.calls[2].o.uninstall === true);

  const broken = payload(
    (await (async () => {
      const map = new Map();
      registerCeTools({ tool: (n, d, s, h) => map.set(n, { shape: s, handler: h }) }, {
        z,
        bridge: makeBridge(),
        catalog: [],
        installer: makeInstaller({ installFails: true }),
        installCtx: {},
      });
      return map.get('ce_install_extension').handler({ apply: true }, {});
    })())
  );
  ok('a blocked install is reported, not thrown', broken.ok === false && /incomplete/i.test(broken.blockers.join(' ')), broken);

  // --- ce_hot_load ------------------------------------------------------------------
  const hotCallsBefore = bridge.calls.length;
  const paste = await call('ce_hot_load', {});
  eq('hot load only hands back the chunk by default', paste.executed, false);
  ok('hot load marks the reply as paste material', paste.paste === true);
  ok('hot load hands back the script', /MCPServer/.test(paste.script), paste.script);
  eq('hot load uses the bridge port', paste.port, 20000);
  ok('hot load names the port inside the script', paste.script.includes('20000'));
  ok('hot load loads the scripts out of REV', paste.script.includes('dofile') && paste.script.includes('aibase.lua'));
  ok('hot load tells the user where to paste it', /Ctrl\+Alt\+L/.test(paste.next.join(' ')), paste.next);
  eq('paste mode never touches the bridge', bridge.calls.length, hotCallsBefore);

  const moved = await call('ce_hot_load', { port: 20500 });
  eq('hot load honours the port', moved.port, 20500);
  ok('hot load puts the port in the chunk', moved.script.includes('20500'));

  const noSocket = payload(
    (await (async () => {
      const map = new Map();
      registerCeTools({ tool: (n, d, s, h) => map.set(n, { shape: s, handler: h }) }, {
        z,
        bridge: makeBridge({ rejectConnect: true }),
        catalog: [],
        installer: makeInstaller(),
        installCtx: {},
      });
      return map.get('ce_hot_load').handler({ execute: true }, {});
    })())
  );
  eq('execute without a socket does not run', noSocket.executed, false);
  ok('execute without a socket explains itself', /not answering/i.test(noSocket.blockers.join(' ')), noSocket);
  ok('execute without a socket still gives the chunk', /MCPServer/.test(noSocket.script));

  const liveHotBridge = makeBridge({ connected: true });
  const liveHotMap = new Map();
  registerCeTools({ tool: (n, d, s, h) => liveHotMap.set(n, { shape: s, handler: h }) }, {
    z,
    bridge: liveHotBridge,
    catalog: [],
    installer: makeInstaller(),
    installCtx: {},
  });
  const ran = payload(await liveHotMap.get('ce_hot_load').handler({ execute: true }, {}));
  eq('hot load executes through execute_lua', liveHotBridge.calls[0].name, 'execute_lua');
  ok('hot load sends lua code', typeof liveHotBridge.calls[0].args.code === 'string' && liveHotBridge.calls[0].args.code.includes('MCPServer'));
  eq('hot load reports the reply', ran.executed, true);

  // --- dynamic refresh ---------------------------------------------------------------
  const liveTool = {
    name: 'get_memory_protection',
    description: 'Returns page protection flags for an address region.',
    inputSchema: { type: 'object', properties: { address: { type: 'string', description: 'Address' } }, required: ['address'] },
  };
  const liveBridge = makeBridge({ connected: true, live: [...BUILTIN.tools, liveTool] });
  const liveTools = new Map();
  const liveServer = { tool: (n, d, s, h) => liveTools.set(n, { description: d, shape: s, handler: h }) };
  const liveApi = registerCeTools(liveServer, { z, bridge: liveBridge, catalog: BUILTIN.tools });
  eq('offline start registers the baked catalog', liveApi.registered.length, EXPECTED.length);
  const refreshed = payload(await liveTools.get('ce_refresh_tools').handler({}, {}));
  eq('refresh registers everything from live list', refreshed.live, EXPECTED.length + 1);
  eq('refresh added the new tool', refreshed.added.join(','), 'ce_get_memory_protection');
  ok('new tool is callable', liveTools.has('ce_get_memory_protection'));
  ok('cache written after refresh', fs.existsSync(process.env.REV_CE_CACHE));
  const cached = JSON.parse(fs.readFileSync(process.env.REV_CE_CACHE, 'utf8'));
  eq('cache holds the live list', cached.tools.length, EXPECTED.length + 1);

  // refresh must never blank the catalog with an empty answer
  const emptyBridge = makeBridge({ connected: true, live: [] });
  const emptyTools = new Map();
  registerCeTools({ tool: (n, d, s, h) => emptyTools.set(n, { shape: s, handler: h }) }, { z, bridge: emptyBridge, catalog: [] });
  const emptyErr = payload(await emptyTools.get('ce_refresh_tools').handler({}, {}));
  ok('empty tools/list is refused', /empty tools\/list/i.test(emptyErr.error || ''), emptyErr);

  // description/signature change is reported as updated, not duplicated
  const changedTool = { ...BUILTIN.tools[1], description: 'Attaches Cheat Engine to a process (updated text).' };
  const changeBridge = makeBridge({ connected: true, live: BUILTIN.tools.map((t) => (t.name === 'open_process' ? changedTool : t)) });
  const changeTools = new Map();
  const before = changeTools.size;
  registerCeTools({ tool: (n, d, s, h) => changeTools.set(n, { shape: s, handler: h, description: d }) }, { z, bridge: changeBridge, catalog: BUILTIN.tools });
  const changeRefresh = payload(await changeTools.get('ce_refresh_tools').handler({}, {}));
  eq('changed description counts as updated', changeRefresh.updated.join(','), 'open_process');
  eq('changed description does not add a tool', changeRefresh.added.length, 0);
  ok('no duplicate registration happened', changeTools.size === before + EXPECTED.length + CONTROL_NAMES.size, changeTools.size);

  // --- ce_connect ---------------------------------------------------------------------
  const connectBridge = makeBridge({ live: BUILTIN.tools });
  const connectTools = new Map();
  registerCeTools({ tool: (n, d, s, h) => connectTools.set(n, { shape: s, handler: h }) }, { z, bridge: connectBridge, catalog: BUILTIN.tools });
  const connected = payload(await connectTools.get('ce_connect').handler({ refresh: true }, {}));
  eq('ce_connect reports connected', connected.connected, true);
  eq('ce_connect syncs tool list', connected.sync.live, EXPECTED.length);
  const refusedTools = new Map();
  registerCeTools({ tool: (n, d, s, h) => refusedTools.set(n, { shape: s, handler: h }) }, {
    z,
    bridge: makeBridge({ rejectConnect: true }),
    catalog: [],
  });
  const refused = payload(await refusedTools.get('ce_connect').handler({ autoLaunch: false }, {}));
  ok('ce_connect surfaces the setup hint', /not listening|not running|ce_install_extension/i.test(refused.error || ''), refused);

  // --- optional: talk to a real Cheat Engine --------------------------------------------
  if (process.env.REV_CE_LIVE === '1') {
    const { CheatEngineBridge } = require(path.join(ROOT, 'src', 'rev', 'ce-bridge.js'));
    const real = new CheatEngineBridge();
    try {
      await real.ensureConnected({ autoLaunch: false, timeoutMs: 4000 });
      const res = await real.request('tools/list', {}, { autoLaunch: false });
      const live = normalizeToolList(res.tools);
      ok('live CE answers tools/list', live.length > 0, live.length);
      ok('live CE list covers the baked catalog', EXPECTED.every((n) => live.some((t) => t.name === n)));
      const probe = await real.callTool('get_opened_process', {}, { autoLaunch: false });
      ok('live CE get_opened_process answers', probe && typeof probe === 'object', probe);
    } catch (err) {
      console.log(`SKIP live section: ${err.message}`);
    } finally {
      try {
        real.socket && real.socket.destroy();
      } catch {
        /* ignore */
      }
    }
  } else {
    console.log('NOTE set REV_CE_LIVE=1 to test against a running Cheat Engine');
  }
}

main()
  .then(() => {
    console.log(`\n${checks} checks, ${failures} failures`);
    console.log(failures === 0 ? 'CE TOOLS: ALL PASS' : 'CE TOOLS: FAILURES PRESENT');
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((err) => {
    console.error('HARNESS CRASH:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
