'use strict';
/**
 * End-to-end smoke test for the merged rev-mcp server.
 *
 * Unlike rev-static-test / rev-ce-test / rev-dbg-test (which call registerXxxTools with a
 * fake server object), this spawns the real entry point over stdio and speaks JSON-RPC like
 * any MCP client would. That is the only way to catch wiring bugs: name collisions between
 * layers, a handler that throws outside its harness, or a bundle that lost its path anchors.
 *
 *   node scripts/rev-mcp-smoke.js                     # test src/rev/mcp-server.js
 *   REV_MCP_TARGET=dist/mcp/rev-mcp.cjs node scripts/rev-mcp-smoke.js   # test the bundle
 */

const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TARGET = process.env.REV_MCP_TARGET
  ? path.resolve(ROOT, process.env.REV_MCP_TARGET)
  : path.join(ROOT, 'src', 'rev', 'mcp-server.js');

// ---------------------------------------------------------------- expectations

const STATIC_TOOLS = [
  'pe_analyze', 'pe_headers', 'pe_sections', 'pe_imports', 'pe_exports', 'pe_resources',
  'pe_version', 'pe_debug', 'pe_tls', 'pe_loadconfig', 'pe_relocs', 'pe_certificates',
  'pe_rich', 'pe_dotnet', 'pe_overlay', 'file_hashes', 'strings_extract', 'aob_scan_file',
  'entropy_scan', 'hexdump_file', 'pe_address', 'pe_compare', 'pe_reference_tables',
];
// Taken from the modules themselves so the expectation can never drift from what is registered.
const CE_CONTROL = [...require(path.join(ROOT, 'src', 'rev', 'ce-tools.js')).CONTROL_NAMES];
const EXPECTED_CE_PROXIES = require(path.join(ROOT, 'src', 'rev', 'ce-catalog.js')).tools.length;
const DBG_TOOLS = [
  'dbg_status', 'dbg_x64dbg_find', 'dbg_plugins_installed', 'dbg_build_plan',
  'dbg_plugin_install', 'dbg_titanhide_status', 'dbg_guide', 'dbg_command_reference',
  'dbg_launch', 'dbg_command', 'dbg_bp_set', 'dbg_bp_clear', 'dbg_bp_list',
  'dbg_step', 'dbg_registers', 'dbg_disasm', 'dbg_read_mem', 'dbg_write_mem',
  'dbg_stack', 'dbg_modules', 'dbg_threads', 'dbg_eval',
  'dbg_plugin_preload', 'dbg_stop',
];
const UNPACK_TOOLS = ['unpack_themida_status', 'unpack_themida'];
const META = ['rev_status'];
const EXPECTED_TOTAL = STATIC_TOOLS.length + EXPECTED_CE_PROXIES + CE_CONTROL.length + DBG_TOOLS.length + UNPACK_TOOLS.length + META.length;

// ---------------------------------------------------------------- harness

let checks = 0;
let failures = 0;
function ok(cond, label) {
  checks += 1;
  if (!cond) { failures += 1; console.log(`FAIL ${label}`); }
}
function eq(actual, expected, label) {
  checks += 1;
  if (actual !== expected) {
    failures += 1;
    console.log(`FAIL ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}
function includesAll(list, wanted, label) {
  const set = new Set(list);
  const missing = wanted.filter((w) => !set.has(w));
  ok(missing.length === 0, `${label} (missing: ${missing.join(', ') || 'none'})`);
}

/** Result of tools/call -> parsed JSON payload (every rev tool answers with jsonText). */
function payload(res) {
  if (!res || !res.content || !res.content.length) return null;
  const text = res.content[0].text;
  try { return JSON.parse(text); } catch { return text; }
}

// ---------------------------------------------------------------- client

class Client {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.onData(chunk));
    child.stderr.on('data', (chunk) => { this.stderr += chunk; });
    child.on('exit', (code) => {
      for (const { reject } of this.pending.values()) reject(new Error(`server exited (code ${code})`));
      this.pending.clear();
      this.exited = { code };
    });
  }

  onData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code} ${msg.error.message}`));
        else resolve(msg.result);
      }
    }
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }, 45000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  call(name, args) {
    return this.request('tools/call', { name, arguments: args || {} });
  }

  waitForStderr(pattern, ms) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        if (pattern.test(this.stderr)) return resolve(true);
        if (Date.now() - started > ms) return reject(new Error(`stderr never matched ${pattern}: ${this.stderr}`));
        return setTimeout(tick, 50);
      };
      tick();
    });
  }
}

// ---------------------------------------------------------------- run

async function main() {
  ok(fs.existsSync(TARGET), `target exists: ${TARGET}`);
  if (failures) { console.log(`${checks} checks, ${failures} failures / SMOKE ABORTED`); process.exit(1); }

  const scratch = path.join(os.tmpdir(), 'rev-mcp-smoke');
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.mkdirSync(scratch, { recursive: true });

  // Fake install record. rev_status has to read it back verbatim; this is the regression guard
  // for the readConfig() call that ran without a context and always reported extensionInstalled:false.
  const ceConfig = path.join(scratch, 'rev-ce.json');
  fs.writeFileSync(ceConfig, JSON.stringify({
    port: 20000,
    cheatEngineDir: 'C:\\Fake Cheat Engine',
    extensionInstalled: true,
    extensionInstalledAt: '2020-01-02T03:04:05.000Z',
  }, null, 2) + '\n', 'utf8');

  const child = spawn(process.execPath, [TARGET], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, {
      REV_CE_CACHE: path.join(scratch, 'rev-ce-tools.json'),
      REV_CE_CONFIG: ceConfig,
      // Never let the smoke test start Cheat Engine: a closed port + autoLaunch=0 makes every
      // ce_* proxy call fail fast, which is exactly the degraded path we want to assert.
      REV_CE_AUTOLAUNCH: '0',
      REV_CE_PORT: '1',
      ELECTRON_RUN_AS_NODE: '1',
    }),
  });
  const client = new Client(child);

  try {
    const banner = await client.waitForStderr(/\[rev-mcp\] ready:[^\n]*/, 20000).then(() => client.stderr);
    const counted = banner.match(/\d+ (static|cheat-engine|debug\/meta)/g) || [];
    eq(counted.length, 3, `ready banner lists all three layers (${banner.trim().split('\n').pop()})`);

    // -- handshake
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'rev-smoke', version: '1.0.0' },
    });
    eq(init.serverInfo && init.serverInfo.name, 'rev-mcp', 'initialize serverInfo.name');
    ok(!!init.capabilities.tools, 'initialize advertises tools capability');
    ok(typeof init.protocolVersion === 'string', 'initialize protocolVersion is a string');
    client.notify('notifications/initialized', {});

    // -- tools/list
    const listed = await client.request('tools/list', {});
    const names = listed.tools.map((t) => t.name);
    eq(names.length, EXPECTED_TOTAL, `tools/list total count (${names.join(', ')})`);
    eq(new Set(names).size, names.length, 'no duplicate tool names across layers');
    includesAll(names, STATIC_TOOLS, 'all static tools exposed');
    includesAll(names, CE_CONTROL, 'all cheat-engine control tools exposed');
    includesAll(names, DBG_TOOLS, 'all debug tools exposed');
    includesAll(names, UNPACK_TOOLS, 'all unpack tools exposed');
    includesAll(names, META, 'meta tools exposed');
    eq(names.filter((n) => n.startsWith('ce_') && !CE_CONTROL.includes(n)).length, EXPECTED_CE_PROXIES, 'ce_* proxy count');
    for (const t of listed.tools) {
      if (!t.description || t.description.length < 20) { ok(false, `tool ${t.name} has a usable description`); break; }
    }
    checks += 1;
    for (const t of listed.tools) {
      if (!t.inputSchema || t.inputSchema.type !== 'object') { ok(false, `tool ${t.name} has object inputSchema`); break; }
    }
    checks += 1;
    ok(listed.tools.every((t) => Array.isArray(t.name) === false && typeof t.name === 'string'), 'tool names are strings');

    // -- meta layer
    const status = payload(await client.call('rev_status', {}));
    ok(status && typeof status === 'object', 'rev_status returns JSON');
    eq(status.layers.static.tools, STATIC_TOOLS.length, 'rev_status static count');
    eq(status.layers.cheatEngine.proxied, EXPECTED_CE_PROXIES, 'rev_status CE proxy count');
    eq(status.layers.cheatEngine.total, EXPECTED_CE_PROXIES + CE_CONTROL.length, 'rev_status CE total count');
    eq(status.layers.debug.tools, DBG_TOOLS.length, 'rev_status debug count');
    eq(status.bridge.connected, false, 'rev_status does not claim a live CE connection at boot');
    ok(fs.existsSync(path.join(scratch, 'rev-ce-tools.json')) === false, 'boot does not rewrite the CE cache file');
    // Root anchor: a bundle placed at the wrong depth loses user-data/ silently.
    eq(path.dirname(path.resolve(status.config.dbgConfig)), path.join(ROOT, 'user-data'), 'debug config is anchored at the project root');
    eq(status.layers.cheatEngine.cacheFile, path.join(scratch, 'rev-ce-tools.json'), 'REV_CE_CACHE override is honoured');

    // -- the Cheat Engine install tier is answered by REV, there is no hand-run PowerShell step
    ok(status.cheatEngine && typeof status.cheatEngine === 'object', 'rev_status reports the Cheat Engine install tier');
    eq(typeof status.cheatEngine.port, 'number', 'cheatEngine.port is numeric');
    ok(typeof status.cheatEngine.vendorDir === 'string', 'cheatEngine.vendorDir points at the vendored extension');
    ok('extensionInstalled' in status.cheatEngine, 'cheatEngine.extensionInstalled is reported');
    // The install record is the single source of truth here; an empty read would silently say false.
    eq(status.cheatEngine.extensionInstalled, true, 'cheatEngine.extensionInstalled is read from the install record');
    eq(status.cheatEngine.recordedDir, 'C:\\Fake Cheat Engine', 'cheatEngine.recordedDir is read from the install record');
    eq(status.cheatEngine.installedAt, '2020-01-02T03:04:05.000Z', 'cheatEngine.installedAt is read from the install record');
    eq(status.config.ceConfig, ceConfig, 'REV_CE_CONFIG override is honoured');
    ok(JSON.stringify(listed).includes('install.ps1') === false, 'no advertised tool sends the user to install.ps1');

    // -- debug layer against the real filesystem
    const dbg = payload(await client.call('dbg_status', {}));
    ok(dbg && !dbg.error, `dbg_status answers without error (${dbg && dbg.error})`);
    ok(Array.isArray(dbg.searchPaths) && dbg.searchPaths.length > 0, 'dbg_status reports the paths it probed');
    ok(Array.isArray(dbg.x64dbgInstalls), 'dbg_status x64dbgInstalls is an array');
    ok(dbg.sources && dbg.sources.scyllahide && dbg.sources.titanhide, 'dbg_status covers both anti-debug components');
    ok(dbg.toolchain && 'msbuild' in dbg.toolchain && 'wdk' in dbg.toolchain, 'dbg_status reports MSBuild and WDK');

    const plan = payload(await client.call('dbg_build_plan', {}));
    ok(plan && !plan.error, `dbg_build_plan answers without error (${plan && plan.error})`);
    ok(/virtual machine|\bVM\b/i.test(JSON.stringify(plan)), 'dbg_build_plan keeps the virtual-machine safety note');

    // -- static layer against a real PE (this node binary)
    const hashes = payload(await client.call('file_hashes', { path: process.execPath }));
    ok(hashes && hashes.hashes && hashes.hashes.sha256 && hashes.hashes.sha256.length === 64,
      'file_hashes returns SHA-256 for node.exe');
    ok(hashes && /^[0-9a-f]{32}$/.test(hashes.hashes.md5), 'file_hashes returns MD5');
    ok(hashes && typeof hashes.imphash === 'string', 'file_hashes adds imphash for a PE');
    const pe = payload(await client.call('pe_analyze', { path: process.execPath }));
    ok(pe && !pe.error, `pe_analyze runs on node.exe (${pe && pe.error})`);
    ok(pe && Array.isArray(pe.sections) && pe.sections.length > 0, 'pe_analyze lists sections');
    eq(pe && pe.format, 'PE32+', 'pe_analyze detects PE32+ for 64-bit node.exe');
    ok(pe && typeof pe.machine === 'string', 'pe_analyze resolves the machine name');

    // -- failure paths must not kill the server
    let rejected = null;
    try {
      rejected = await client.call('pe_analyze', { path: 'Z:\\definitely\\not\\here.exe' });
    } catch (err) { rejected = { thrown: err.message }; }
    ok(rejected && (rejected.isError || (rejected.thrown) || (payload(rejected) && payload(rejected).error)),
      `bad path is reported, not thrown (${JSON.stringify(rejected).slice(0, 120)})`);

    let unknown = null;
    let unknownErr = null;
    try { unknown = await client.call('ce_that_does_not_exist', {}); } catch (err) { unknownErr = err.message; }
    ok(unknown === null ? /-32602|not found|Unknown|unknown/i.test(unknownErr || '') : true,
      `unknown tool is refused (${unknownErr || 'answered'})`);

    const alive = await client.request('ping', {});
    ok(alive !== null, 'server still answers after error paths');

    // -- a CE proxy tool must fail fast with the bridge disabled (never launches Cheat Engine)
    const proxyName = names.find((n) => n.startsWith('ce_') && !CE_CONTROL.includes(n));
    const ceRes = payload(await client.call(proxyName, {}));
    ok(ceRes && ceRes.error && /not listening|not running|Cheat Engine/i.test(ceRes.error),
      `${proxyName} degrades cleanly without Cheat Engine (${JSON.stringify(ceRes).slice(0, 140)})`);

    const offline = payload(await client.call('ce_status', {}));
    eq(offline && offline.connected, false, 'ce_status reports offline bridge');
    eq(offline && offline.autoLaunch, false, 'ce_status honours REV_CE_AUTOLAUNCH=0');
    const mapped = payload(await client.call('ce_list_tools', {}));
    ok(mapped && Array.isArray(mapped.tools) && mapped.tools.length === EXPECTED_CE_PROXIES,
      `ce_list_tools maps ${EXPECTED_CE_PROXIES} tools (${mapped && mapped.tools && mapped.tools.length})`);
    ok(mapped && mapped.tools.every((t) => t.params && Array.isArray(t.params)),
      'every mapped ce_* tool exposes its parameter list');
  } catch (err) {
    failures += 1;
    console.log(`FAIL smoke run threw: ${err && err.stack}`);
  } finally {
    child.stdin.end();
    child.kill();
  }

  console.log(`target: ${path.relative(ROOT, TARGET)}`);
  console.log(`${checks} checks, ${failures} failures / ${failures === 0 ? 'SMOKE: ALL PASS' : 'SMOKE: FAILURES'}`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
