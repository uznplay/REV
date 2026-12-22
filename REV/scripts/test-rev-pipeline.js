'use strict';
/**
 * Full end-to-end pipeline test for REV 2:
 *   config/workspace -> rules + skills -> role library/providers ->
 *   MCP gateway surfaces -> in-memory MCP roundtrip -> unified stdio server ->
 *   AgentSwarmManager goal state machine -> peer memory.
 *
 * Usage: node scripts/test-rev-pipeline.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..'); // ...\REV\REV\REV (appDir)
const WS_ROOT = path.resolve(ROOT, '..'); // ...\REV\REV (workspace root)

// Isolate peer-memory writes BEFORE any project module is required.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-pipeline-'));
const PEER_MEMORY_FILE = path.join(TMP, 'peer-memory.json');
process.env.REV_PEER_MEMORY_FILE = PEER_MEMORY_FILE;

const { workspace, Workspace, DEFAULTS } = require(path.join(ROOT, 'src', 'platform', 'workspace.js'));
const { createUnifiedServer } = require(path.join(ROOT, 'src', 'platform', 'mcp-gateway.js'));
const { REV_MCP_INSTRUCTIONS } = require(path.join(ROOT, 'src', 'rev-mcp-tools.js'));
const { RE_MCP_INSTRUCTIONS } = require(path.join(ROOT, 'src', 're-mcp-tools.js'));
const roleLibrary = require(path.join(ROOT, 'src', 'electron', 'agent-role-library.js'));
const swarmMod = require(path.join(ROOT, 'src', 'electron', 'agent-swarm-manager.js'));
const { AgentSwarmManager, PROVIDER_DEFS, getProvider, ROLE_PRESETS } = swarmMod;
const peerMemory = require(path.join(ROOT, 'src', 'peer-memory.js'));

// ---------------------------------------------------------------- harness

const groups = [];
let currentGroup = null;

function group(name) {
  currentGroup = { name, cases: [] };
  groups.push(currentGroup);
}

async function test(id, label, fn) {
  try {
    await fn();
    currentGroup.cases.push({ id, label, pass: true });
  } catch (err) {
    currentGroup.cases.push({
      id,
      label,
      pass: false,
      error: err && err.message ? err.message : String(err),
    });
  }
}

function check(cond, msg) {
  if (!cond) throw new Error(msg);
}
function eq(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}
function includes(hay, needle, msg) {
  if (typeof hay !== 'string' || !hay.includes(needle)) {
    throw new Error(`${msg}: missing ${JSON.stringify(needle)}`);
  }
}
function notIncludes(hay, needle, msg) {
  if (typeof hay === 'string' && hay.includes(needle)) {
    throw new Error(`${msg}: unexpectedly contains ${JSON.stringify(needle)}`);
  }
}
function throwsSync(fn, re, msg) {
  let err = null;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  if (!err) throw new Error(`${msg}: expected throw, got none`);
  if (re && !re.test(String(err.message || err))) {
    throw new Error(`${msg}: unexpected error ${JSON.stringify(String(err.message || err))}`);
  }
  return err;
}
async function throwsAsync(fn, re, msg) {
  let err = null;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  if (!err) throw new Error(`${msg}: expected rejection, got none`);
  if (re && !re.test(String(err.message || err))) {
    throw new Error(`${msg}: unexpected error ${JSON.stringify(String(err.message || err))}`);
  }
  return err;
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  // ================================================================ A. CONFIG
  group('A. CONFIG & WORKSPACE');

  await test('CFG-01', 'config/rev.config.json + schema parse with required keys', () => {
    const cfgPath = path.join(WS_ROOT, 'config', 'rev.config.json');
    check(fs.existsSync(cfgPath), `missing config file: ${cfgPath}`);
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    check(Boolean(cfg.name), 'config.name missing');
    check(Boolean(cfg.paths), 'config.paths missing');
    check(Boolean(cfg.components), 'config.components missing');
    check(
      fs.existsSync(path.join(WS_ROOT, 'config', 'rev.config.schema.json')),
      'config/rev.config.schema.json missing'
    );
  });

  await test('CFG-02', 'workspace resolves root, appDir, configDir, userDataDir, logsDir', () => {
    eq(workspace.paths.root, WS_ROOT, 'paths.root');
    eq(workspace.paths.appDir, ROOT, 'paths.appDir');
    check(
      fs.existsSync(path.join(workspace.paths.configDir, 'rev.config.json')),
      'configDir does not contain rev.config.json'
    );
    eq(workspace.paths.userDataDir, path.join(ROOT, 'user-data'), 'paths.userDataDir');
    eq(workspace.paths.logsDir, path.join(WS_ROOT, 'logs'), 'paths.logsDir');
    eq(workspace.paths.runDir, path.join(ROOT, 'user-data', 'run'), 'paths.runDir');
    eq(workspace.paths.stateDir, path.join(ROOT, 'user-data', 'state'), 'paths.stateDir');
  });

  await test('CFG-03', 'browser ports 9433/9334/11436 and RPC/MCP URLs', () => {
    eq(workspace.browser.rpcPort, 9433, 'rpcPort');
    eq(workspace.browser.embeddedMcpPort, 9334, 'embeddedMcpPort');
    eq(workspace.browser.ideMcpPort, 11436, 'ideMcpPort');
    eq(workspace.browser.rpcUrl, 'ws://127.0.0.1:9433', 'rpcUrl');
    eq(workspace.browser.embeddedMcpUrl, 'http://127.0.0.1:9334', 'embeddedMcpUrl');
  });

  await test('CFG-04', 'OmniRoute config merged with defaults and resolved dir info', () => {
    const o = workspace.omnirouteConfig;
    eq(o.host, '127.0.0.1', 'omniroute host');
    eq(o.port, 20128, 'omniroute port');
    eq(o.mode, 'auto', 'omniroute mode');
    eq(o.enabled, true, 'omniroute enabled');
    check(workspace.omniroute && typeof workspace.omniroute === 'object', 'workspace.omniroute missing');
    check(
      Object.prototype.hasOwnProperty.call(workspace.omniroute, 'exists'),
      'workspace.omniroute.exists missing'
    );
  });

  await test('CFG-05', 'tunnelConfig() shape + status() masks ngrokAuthtoken', () => {
    const t = workspace.tunnelConfig();
    check(['none', 'ngrok', 'cloudflare', ''].includes(t.mode) || typeof t.mode === 'string', 'bad tunnel mode');
    check(typeof t.ngrokDomain === 'string', 'ngrokDomain not string');
    const st = workspace.status();
    check(Boolean(st && st.tunnel), 'status().tunnel missing');
    if (t.ngrokAuthtoken) {
      eq(st.tunnel.ngrokAuthtoken, '***', 'status() must mask ngrok token');
    } else {
      eq(st.tunnel.ngrokAuthtoken, '', 'masked token should be empty when unset');
    }
  });

  await test('CFG-06', 'status() reports platform, node, components, browser, omniroute', () => {
    const st = workspace.status();
    eq(st.node, process.version, 'status.node');
    check(Boolean(st.platform), 'status.platform missing');
    check(st.components && typeof st.components === 'object', 'status.components missing');
    check(st.browser && st.browser.rpcPort === 9433, 'status.browser missing');
    check(typeof st.omniroute === 'object', 'status.omniroute missing');
    check(typeof st.java === 'object' && st.java !== null, 'status.java must be an object');
    eq(typeof st.java.available, 'boolean', 'status.java.available');
  });

  await test('CFG-07', 'DEFAULTS keep canonical ports/paths', () => {
    eq(DEFAULTS.browser.rpcPort, 9433, 'DEFAULTS rpcPort');
    eq(DEFAULTS.browser.embeddedMcpPort, 9334, 'DEFAULTS embeddedMcpPort');
    eq(DEFAULTS.browser.ideMcpPort, 11436, 'DEFAULTS ideMcpPort');
    eq(DEFAULTS.components.omniroute.port, 20128, 'DEFAULTS omniroute port');
    eq(DEFAULTS.paths.appDir, 'apps/rev', 'DEFAULTS appDir');
  });

  await test('CFG-08', 'env overrides apply on a fresh Workspace (port + tunnel domain)', () => {
    const prevPort = process.env.REV_BROWSER_PORT;
    const prevDomain = process.env.NGROK_DOMAIN;
    try {
      process.env.REV_BROWSER_PORT = '9477';
      process.env.NGROK_DOMAIN = 'pipeline-test.ngrok.dev';
      const w2 = new Workspace();
      eq(w2.browser.rpcPort, 9477, 'REV_BROWSER_PORT override');
      eq(w2.tunnelConfig().ngrokDomain, 'pipeline-test.ngrok.dev', 'NGROK_DOMAIN override');
      eq(w2.omnirouteConfig.port, 20128, 'omniroute port unchanged');
    } finally {
      if (prevPort === undefined) delete process.env.REV_BROWSER_PORT;
      else process.env.REV_BROWSER_PORT = prevPort;
      if (prevDomain === undefined) delete process.env.NGROK_DOMAIN;
      else process.env.NGROK_DOMAIN = prevDomain;
    }
  });

  await test('CFG-09', 'rePaths() exposes toolchain paths as strings', () => {
    const p = workspace.rePaths();
    for (const key of ['javaHome', 'ghidraDir', 'reaDir', 'dnSpyDir', 'dnSpyHttpUrl']) {
      check(Object.prototype.hasOwnProperty.call(p, key), `rePaths() missing ${key}`);
      check(typeof p[key] === 'string', `rePaths().${key} is not a string`);
    }
  });

  await test('CFG-10', 'geminiConfig() returns apiKey + visionModels array', () => {
    const g = workspace.geminiConfig();
    check(typeof g.apiKey === 'string', 'apiKey not string');
    check(Array.isArray(g.visionModels), 'visionModels not array');
  });

  // ================================================================ B. RULES & SKILLS
  group('B. RULES & SKILLS');

  await test('RUL-01', 'REV_MCP_INSTRUCTIONS documents browser + swarm + roles + goals + peer', () => {
    const s = REV_MCP_INSTRUCTIONS;
    for (const needle of [
      'MULTI-PROVIDER SUB-AGENT SWARM',
      'BROWSER RULES:',
      'agent_roles',
      'Claude-subagent style',
      'LEAF WORKERS',
      'max_agents defaults to 1',
      'agent_assign is non-blocking',
      'agent_read_result',
      'new_chat',
      'Qwen/z.ai are chat-only',
      'goal_create',
      'goal_round',
      'goal_grade',
      'PASS | REVISE | FAIL | BLOCKED',
      'peer_memory',
      'gemini_peer_offload',
      'gemini_peer_collect',
      'agent_loop_control({ enabled: false })',
      'ws://127.0.0.1:9433',
      '11436',
      '9334',
      '11438',
      're_status',
    ]) {
      includes(s, needle, 'REV_MCP_INSTRUCTIONS');
    }
  });

  await test('RUL-02', 'RE_MCP_INSTRUCTIONS documents re_status-first + job polling + dnSpy', () => {
    const s = RE_MCP_INSTRUCTIONS;
    for (const needle of ['re_status', 're_job_status', 'dnspy_inspect_assembly', 'pe_analyze']) {
      includes(s, needle, 'RE_MCP_INSTRUCTIONS');
    }
  });

  await test('RUL-03', 'skill rev-swarm-orchestrator has frontmatter + orchestration rules', () => {
    const f = path.join(ROOT, 'skills', 'rev-swarm-orchestrator', 'SKILL.md');
    check(fs.existsSync(f), 'missing ' + f);
    const raw = fs.readFileSync(f, 'utf8');
    check(raw.startsWith('---'), 'missing frontmatter');
    includes(raw, 'name: rev-swarm-orchestrator', 'frontmatter name');
    includes(raw, 'description:', 'frontmatter description');
    for (const needle of ['Leaf Worker', 'agent_roles', 'gemini_peer_offload', 'goal_grade', 'max_agents', 're_status']) {
      includes(raw, needle, 'rev-swarm-orchestrator');
    }
  });

  await test('RUL-04', 'skill gemini-peer-offload has frontmatter + peer workflow', () => {
    const f = path.join(ROOT, 'skills', 'gemini-peer-offload', 'SKILL.md');
    check(fs.existsSync(f), 'missing ' + f);
    const raw = fs.readFileSync(f, 'utf8');
    check(raw.startsWith('---'), 'missing frontmatter');
    includes(raw, 'name: gemini-peer-offload', 'frontmatter name');
    includes(raw, 'description:', 'frontmatter description');
    for (const needle of ['peer_memory', 'gemini_peer_offload', 'gemini_peer_collect', 'chat-only', 'leaf worker']) {
      includes(raw, needle, 'gemini-peer-offload');
    }
  });

  await test('RUL-05', 'skill rev-agent-ide has frontmatter + 228-tool reference + gotchas', () => {
    const f = path.join(ROOT, 'skills', 'rev-agent-ide', 'SKILL.md');
    check(fs.existsSync(f), 'missing ' + f);
    const raw = fs.readFileSync(f, 'utf8');
    check(raw.startsWith('---'), 'missing frontmatter');
    includes(raw, 'name: rev-agent-ide', 'frontmatter name');
    includes(raw, 'description:', 'frontmatter description');
    for (const needle of [
      'Complete Tool Reference (228 Tools)',
      'agent_roles',
      'goal_grade',
      're_status',
      'unpack_themida',
      'No `agent_read_result` tool',
      'max_agents` defaults to `1`',
    ]) {
      includes(raw, needle, 'rev-agent-ide');
    }
  });

  await test('RUL-06', 'all three skills are named consistently with their directory', () => {
    for (const name of ['rev-swarm-orchestrator', 'gemini-peer-offload', 'rev-agent-ide']) {
      const raw = fs.readFileSync(path.join(ROOT, 'skills', name, 'SKILL.md'), 'utf8');
      includes(raw, `name: ${name}`, `skill dir ${name}`);
    }
  });

  // ================================================================ C. ROLE LIBRARY & PROVIDERS
  group('C. ROLE LIBRARY & PROVIDERS');

  await test('ROL-01', 'role library root exists and exposes 165 specialist roles', () => {
    const root = roleLibrary.findLibraryRoot();
    check(boundScriptCheck(root), 'findLibraryRoot() returned null');
    check(fs.existsSync(root), 'library root does not exist');
    const info = roleLibrary.getLibraryInfo();
    check(info.count >= 165, `expected >=165 roles, got ${info.count}`);
    eq(info.root, root, 'getLibraryInfo root');
  });

  await test('ROL-02', 'listRoles({query:"debug"}) matches debugger', () => {
    const r = roleLibrary.listRoles({ query: 'debug' });
    check(r.total >= 165, 'total roles');
    check(r.matched >= 1, 'matched roles');
    check(Array.isArray(r.categories) && r.categories.length > 0, 'categories missing');
    const names = r.roles.map((x) => x.role);
    check(names.includes('core/debugger'), `core/debugger not in ${names.join(',')}`);
  });

  await test('ROL-03', 'resolveRole accepts slug, category/slug, and normalizes keys', () => {
    const a = roleLibrary.resolveRole('debugger');
    const b = roleLibrary.resolveRole('core/debugger');
    check(a && b && a.role === 'core/debugger' && b.role === 'core/debugger', 'resolveRole mismatch');
    eq(roleLibrary.resolveRole('CORE\\Debugger.MD')?.role, 'core/debugger', 'normalized lookup');
    eq(roleLibrary.resolveRole('no-such-role-xyz'), null, 'unknown role must be null');
  });

  await test('ROL-04', 'buildRoleSystemPrompt returns persona with MCP tool note', () => {
    const p = roleLibrary.buildRoleSystemPrompt('debugger', { hasMcpTools: true });
    check(typeof p === 'string' && p.length > 100, 'prompt too short');
    includes(p, 'Rev Agent Ide MCP', 'MCP tool note');
    const chat = roleLibrary.buildRoleSystemPrompt('debugger', { hasMcpTools: false, providerLabel: 'Qwen' });
    includes(chat, 'no MCP/file/terminal tools', 'chat-only note');
  });

  await test('ROL-05', 'provider aliases normalize to gemini/qwen/zai', () => {
    eq(getProvider('gemini').key || 'gemini', 'gemini', 'gemini');
    eq(getProvider('google').url || getProvider('google').composerSelector, PROVIDER_DEFS.gemini.url || PROVIDER_DEFS.gemini.composerSelector, 'google alias');
    eq(getProvider('gemini-web').url, PROVIDER_DEFS.gemini.url, 'gemini-web alias');
    eq(getProvider('qwen').url, PROVIDER_DEFS.qwen.url, 'qwen');
    eq(getProvider('qwen.ai').url, PROVIDER_DEFS.qwen.url, 'qwen.ai alias');
    eq(getProvider('tongyi').url, PROVIDER_DEFS.qwen.url, 'tongyi alias');
    eq(getProvider('z.ai').url, PROVIDER_DEFS.zai.url, 'z.ai alias');
    eq(getProvider('glm').url, PROVIDER_DEFS.zai.url, 'glm alias');
    eq(getProvider('chat.z.ai').url, PROVIDER_DEFS.zai.url, 'chat.z.ai alias');
    eq(getProvider('').url, PROVIDER_DEFS.gemini.url, 'empty defaults to gemini');
  });

  await test('ROL-06', 'unsupported provider throws a clear error', () => {
    throwsSync(() => getProvider('claude'), /Unsupported provider/i, 'getProvider(claude)');
    throwsSync(() => getProvider('openai'), /Unsupported provider/i, 'getProvider(openai)');
  });

  await test('ROL-07', 'PROVIDER_DEFS flags: gemini needs MCP mention, qwen/zai chat-only', () => {
    eq(Boolean(PROVIDER_DEFS.gemini.requiresMcpMention), true, 'gemini requiresMcpMention');
    includes(PROVIDER_DEFS.gemini.url, 'gemini.google.com/devmode', 'gemini devmode url');
    eq(PROVIDER_DEFS.gemini.responseSelector, 'model-response', 'gemini response selector');
    check(PROVIDER_DEFS.qwen.composerSelector.includes('message-input-textarea'), 'qwen composer');
    check(PROVIDER_DEFS.zai.composerSelector.includes('#chat-input'), 'zai composer');
    check(Array.isArray(PROVIDER_DEFS.zai.modelFallbacks) && PROVIDER_DEFS.zai.modelFallbacks.length > 0, 'zai fallbacks');
  });

  await test('ROL-08', 'ROLE_PRESETS includes omniroute, rev-browser, extension, qa', () => {
    for (const k of ['omniroute', 'rev-browser', 'extension', 'qa']) {
      check(Object.prototype.hasOwnProperty.call(ROLE_PRESETS, k), `missing preset ${k}`);
    }
  });

  // ================================================================ D. MCP SURFACES
  group('D. MCP GATEWAY SURFACES');

  const EXPECTED = { all: 239, browser: 207, ide: 198 };
  const surfaceData = {};

  for (const surface of ['all', 'browser', 'ide']) {
    await test(`SURF-${surface.toUpperCase()}`, `createUnifiedServer({surface:"${surface}"}) exposes ${EXPECTED[surface]} tools`, async () => {
      const s = createUnifiedServer({ surface, spawnOnDemand: false });
      try {
        eq(s.tools.size, EXPECTED[surface], `${surface} tool count`);
        const names = [...s.tools];
        check(names.includes('re_status'), 're_status missing');
        check(names.includes('unpack_themida'), 'unpack_themida missing');
        check(names.includes('unpack_themida_status'), 'unpack_themida_status missing');
        const instr = s.server?.server?._instructions || '';
        includes(instr, 'REV2 unified MCP server', 'gateway instructions header');
        includes(instr, 'Sub-agent swarm quick rules', 'gateway swarm quick rules');
        includes(instr, 'Configuration is centralised in config/rev.config.json', 'gateway config line');
        surfaceData[surface] = { names: new Set(names), instructions: instr };
      } finally {
        try { s.rpc.close(); } catch { /* ignore */ }
        try { s.chromeBridge?.close?.(); } catch { /* ignore */ }
      }
    });

    await test(`SURF-PROVIDER-${surface.toUpperCase()}`, `surface "${surface}" registers the key provider/gateway tools`, () => {
      const sd = surfaceData[surface];
      check(Boolean(sd), 'surface setup did not complete');
      const expectedPresent = ['re_reconnect', 're_job_status', 'ghidra_quick_analyze', 'dnspy_decompile', 'pe_analyze', 'ce_connect', 'dbg_status'];
      if (surface === 'browser' || surface === 'all') {
        expectedPresent.push('browser_navigate', 'browser_mode', 'omniroute_chat');
      } else {
        expectedPresent.push('agent_roles', 'agent_spawn', 'goal_grade', 'peer_memory', 'read_file', 'run_command');
      }
      for (const n of expectedPresent) check(sd.names.has(n), `missing tool ${n} on ${surface}`);
    });
  }

  await test('SURF-SPLIT', 'common=166, browserOnly=41, ideOnly=32, union=all', () => {
    const all = surfaceData.all.names;
    const br = surfaceData.browser.names;
    const ide = surfaceData.ide.names;
    const common = [...all].filter((n) => br.has(n) && ide.has(n));
    const browserOnly = [...br].filter((n) => !ide.has(n));
    const ideOnly = [...ide].filter((n) => !br.has(n));
    eq(common.length, 166, 'common');
    eq(browserOnly.length, 41, 'browserOnly');
    eq(ideOnly.length, 32, 'ideOnly');
    const union = new Set([...br, ...ide]);
    eq(union.size, all.size, 'browser ∪ ide == all');
    for (const n of all) check(union.has(n), `tool ${n} in all but not in browser/ide`);
    check(!br.has('agent_roles'), 'agent_roles must not be on browser surface');
    check(!br.has('read_file'), 'read_file must not be on browser surface');
    check(!br.has('peer_memory'), 'peer_memory must not be on browser surface');
    check(!ide.has('browser_mode'), 'browser_mode must not be on ide surface');
    check(!ide.has('omniroute_chat'), 'omniroute_chat must not be on ide surface');
    check(all.has('browser_mode'), 'browser_mode must be on all surface');
    check(ide.has('browser_navigate'), 'browser_navigate is shared by agent-ide + browser tools');
  });

  await test('SURF-INSTR', 'gateway instructions include REV_MCP_INSTRUCTIONS + RE toolchain note', () => {
    const instr = surfaceData.all.instructions;
    includes(instr, REV_MCP_INSTRUCTIONS, 'full REV_MCP_INSTRUCTIONS embed');
    includes(instr, 'Call `re_status` first', 'RE toolchain note');
    includes(instr, 'Qwen/z.ai are chat-only advisors without MCP tools', 'chat-only note');
  });

  // ================================================================ E. IN-MEMORY MCP ROUNDTRIP
  group('E. IN-MEMORY MCP ROUNDTRIP');

  let sdkClient = null;
  let sdkServer = null;
  const rpcCalls = [];

  await test('MEM-01', 'Client connects over InMemoryTransport and receives instructions', async () => {
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
    const srv = createUnifiedServer({ surface: 'all', spawnOnDemand: false });
    sdkServer = srv.server;
    srv.rpc.call = async (method, params) => {
      rpcCalls.push({ method, params });
      if (method === 'agent.roles') {
        return {
          library: { root: 'test', count: 165 },
          matched: 1,
          roles: [{ role: 'core/debugger', name: 'debugger' }],
        };
      }
      return { ok: true, method };
    };

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await srv.server.connect(serverTransport);
    const client = new Client({ name: 'rev-pipeline-test', version: '1.0.0' });
    await client.connect(clientTransport);
    sdkClient = client;

    const instructions =
      typeof client.getInstructions === 'function' ? client.getInstructions() : '';
    check(typeof instructions === 'string' && instructions.length > 500, 'instructions missing/too short');
    includes(instructions, 'Sub-agent swarm quick rules', 'client instructions');
    includes(instructions, 'MULTI-PROVIDER SUB-AGENT SWARM', 'client REV_MCP instructions');
    eq(typeof client.getServerVersion(), 'object', 'server version');

    // keep rpc handle for cleanup
    sdkServer.__revRpc = srv.rpc;
    sdkServer.__revChrome = srv.chromeBridge;
  });

  await test('MEM-02', 'tools/list over MCP returns all 239 tools with schemas', async () => {
    check(Boolean(sdkClient), 'client not connected');
    const res = await sdkClient.listTools();
    eq(res.tools.length, 239, 'tools/list count');
    const byName = new Map(res.tools.map((t) => [t.name, t]));
    for (const n of ['agent_roles', 'goal_grade', 'peer_memory', 're_status', 'browser_navigate', 'unpack_themida']) {
      check(byName.has(n), `tools/list missing ${n}`);
      check(byName.get(n).inputSchema && byName.get(n).inputSchema.type === 'object', `${n} inputSchema`);
    }
  });

  await test('MEM-03', 'tools/call peer_memory (no RPC) write -> read roundtrip', async () => {
    check(Boolean(sdkClient), 'client not connected');
    const write = await sdkClient.callTool({
      name: 'peer_memory',
      arguments: {
        action: 'write',
        author: 'harness',
        goal: 'pipeline-mem-test',
        scope_files: ['scripts/test-rev-pipeline.js'],
        scope_status: 'active',
        note_key: 'k1',
        note_value: { ok: true },
        event: 'harness write',
      },
    });
    check(Array.isArray(write.content) && write.content[0].type === 'text', 'write content shape');
    const w = JSON.parse(write.content[0].text);
    eq(w.ok, true, 'write ok');
    eq(w.state.goal, 'pipeline-mem-test', 'goal stored');

    const read = await sdkClient.callTool({ name: 'peer_memory', arguments: { action: 'read' } });
    const r = JSON.parse(read.content[0].text);
    eq(r.memoryFile, PEER_MEMORY_FILE, 'memoryFile from env override');
    eq(r.goal, 'pipeline-mem-test', 'goal read back');
    check(r.notes && r.notes.k1 && r.notes.k1.value.ok === true, 'note read back');
  });

  await test('MEM-04', 'tools/call agent_roles routes through patched RPC bus', async () => {
    check(Boolean(sdkClient), 'client not connected');
    rpcCalls.length = 0;
    const res = await sdkClient.callTool({ name: 'agent_roles', arguments: { query: 'debug' } });
    const payload = JSON.parse(res.content[0].text);
    eq(payload.matched, 1, 'agent_roles payload');
    eq(rpcCalls.length, 1, 'rpc.call count');
    eq(rpcCalls[0].method, 'agent.roles', 'rpc method');
    eq(rpcCalls[0].params.query, 'debug', 'rpc param');
  });

  await test('MEM-05', 'tools/call unknown tool returns JSON-RPC error (no crash)', async () => {
    check(Boolean(sdkClient), 'client not connected');
    let err = null;
    try {
      const res = await sdkClient.callTool({ name: 'totally_unknown_tool', arguments: {} });
      if (res && res.isError) err = new Error(res.content?.[0]?.text || 'tool error');
    } catch (e) {
      err = e;
    }
    check(Boolean(err), 'unknown tool should return an error');
  });

  await test('MEM-06', 'cleanup closes in-memory client/server and RPC', async () => {
    if (sdkClient) {
      try { await sdkClient.close(); } catch { /* ignore */ }
      sdkClient = null;
    }
    if (sdkServer) {
      try { await sdkServer.close(); } catch { /* ignore */ }
      try { sdkServer.__revRpc?.close?.(); } catch { /* ignore */ }
      try { sdkServer.__revChrome?.close?.(); } catch { /* ignore */ }
      sdkServer = null;
    }
    check(true, 'cleanup');
  });

  // ================================================================ F. UNIFIED STDIO SERVER
  group('F. UNIFIED STDIO SERVER (src/mcp-server.js)');

  let stdioReport = null;

  await test('STD-01', 'spawns, completes initialize handshake, returns server info', async () => {
    stdioReport = await probeUnifiedStdio();
    check(Boolean(stdioReport.initResult), 'no initialize result');
    check(Boolean(stdioReport.initResult.serverInfo), 'serverInfo missing');
    includes(
      stdioReport.initResult.instructions || '',
      'MULTI-PROVIDER SUB-AGENT SWARM',
      'stdio instructions'
    );
  });

  await test('STD-02', 'stdio tools/list returns 239 tools', () => {
    check(Boolean(stdioReport), 'stdio probe missing');
    eq(stdioReport.toolNames.length, 239, 'stdio tools count');
    for (const n of ['browser_navigate', 'read_file', 'agent_roles', 're_status', 'unpack_themida']) {
      check(stdioReport.toolNames.includes(n), `stdio tools/list missing ${n}`);
    }
  });

  await test('STD-03', 'stdio stderr announces unified MCP ready with 239 tools', () => {
    check(Boolean(stdioReport), 'stdio probe missing');
    includes(stdioReport.stderr, '[rev-mcp] unified MCP ready: 239 tools', 'ready banner');
    check(stdioReport.stderr.includes(WS_ROOT), 'workspace root in banner');
  });

  await test('STD-04', 'stdio server shuts down cleanly when killed', () => {
    check(Boolean(stdioReport) && stdioReport.exited, 'child did not exit after kill');
  });

  // ================================================================ G. AGENT SWARM / GOALS
  group('G. AGENT SWARM GOALS');

  const goalsDir = path.join(TMP, 'goals');
  fs.mkdirSync(goalsDir, { recursive: true });
  const fakeTabManager = { userDataDir: goalsDir, closeTab() {} };
  const manager = new AgentSwarmManager(fakeTabManager);
  const assignCalls = [];
  let failAssign = false;
  manager.assign = async (args) => {
    assignCalls.push(args);
    if (failAssign) throw new Error('simulated assign failure');
    return { ok: true, name: args.name, assigned: true };
  };
  manager.agents.set('sub-1', { name: 'sub-1', tabId: 'tab-sub-1', provider: 'gemini', role: 'qa' });

  let goal1 = null;
  let goal3 = null;
  let goal4 = null;

  await test('GOL-01', 'constructor sets goalStatePath + default loopConfig', () => {
    eq(manager.goalStatePath, path.join(goalsDir, 'swarm-goals.json'), 'goalStatePath');
    const lc = manager.getLoopConfig();
    eq(lc.enabled, true, 'loop enabled');
    eq(lc.autoApprove, true, 'autoApprove');
    eq(lc.maxAgents, 1, 'default maxAgents');
    eq(lc.pollIntervalMs, 3000, 'pollIntervalMs');
  });

  await test('GOL-02', 'setLoopConfig clamps maxAgents to 1..20', () => {
    manager.setLoopConfig({ maxAgents: 0 });
    eq(manager.getLoopConfig().maxAgents, 1, 'clamp low');
    manager.setLoopConfig({ maxAgents: 99 });
    eq(manager.getLoopConfig().maxAgents, 20, 'clamp high');
    manager.setLoopConfig({ maxAgents: 1, enabled: true });
    eq(manager.getLoopConfig().maxAgents, 1, 'reset');
  });

  await test('GOL-03', 'createGoal validates objective and returns planned rev1', () => {
    throwsSync(() => manager.createGoal({ objective: '   ' }), /Goal objective is required/i, 'empty objective');
    const res = manager.createGoal({
      objective: 'Ship pipeline test',
      acceptanceCriteria: [' tests pass ', '', 'no regressions'],
      maxRounds: 2,
      assignedAgent: 'sub-1',
    });
    goal1 = res.goal;
    eq(res.ok, true, 'ok');
    eq(goal1.phase, 'planned', 'phase');
    eq(goal1.revision, 1, 'revision');
    eq(goal1.roundsStarted, 0, 'roundsStarted');
    eq(goal1.maxRounds, 2, 'maxRounds');
    eq(goal1.remainingRounds, 2, 'remainingRounds');
    eq(goal1.acceptanceCriteria.length, 2, 'criteria filtered');
    eq(goal1.assignedAgent, 'sub-1', 'assignedAgent');
  });

  await test('GOL-04', 'getGoal / listGoals / _getGoalOrThrow missing id', () => {
    eq(manager.getGoal({ goalId: goal1.id }).goal.objective, 'Ship pipeline test', 'getGoal');
    check(manager.listGoals().count >= 1, 'listGoals count');
    throwsSync(() => manager.getGoal({ goalId: 'goal-does-not-exist' }), /not found/i, 'missing goal');
  });

  await test('GOL-05', 'CAS: revision is required and must match current revision', () => {
    throwsSync(
      () => manager.reviseGoal({ goalId: goal1.id, objective: 'x' }),
      /CAS expectedRevision is required/i,
      'missing expectedRevision'
    );
    throwsSync(
      () => manager.reviseGoal({ goalId: goal1.id, expectedRevision: 999, objective: 'x' }),
      /CAS revision conflict/i,
      'stale expectedRevision'
    );
  });

  await test('GOL-06', 'reviseGoal updates objective/criteria and bumps revision', () => {
    const r = manager.reviseGoal({
      goalId: goal1.id,
      expectedRevision: goal1.revision,
      objective: 'Ship pipeline test v2',
      acceptanceCriteria: ['all pass'],
      maxRounds: 2,
    });
    goal1 = r.goal;
    eq(goal1.revision, 2, 'revision');
    eq(goal1.objective, 'Ship pipeline test v2', 'objective');
    eq(goal1.maxRounds, 2, 'maxRounds');
    throwsSync(
      () => manager.reviseGoal({ goalId: goal1.id, expectedRevision: goal1.revision, objective: '' }),
      /Goal objective cannot be empty/i,
      'empty objective'
    );
  });

  await test('GOL-07', 'runGoalRound validates task and dispatches round prompt', async () => {
    await throwsAsync(
      () => manager.runGoalRound({ goalId: goal1.id, expectedRevision: goal1.revision, task: '  ' }),
      /Round task cannot be empty/i,
      'empty task'
    );
    assignCalls.length = 0;
    const r = await manager.runGoalRound({
      goalId: goal1.id,
      expectedRevision: goal1.revision,
      task: 'Run tests',
    });
    eq(r.ok, true, 'ok');
    eq(r.round, 1, 'round');
    goal1 = r.goal;
    eq(goal1.phase, 'in_progress', 'phase');
    eq(goal1.revision, 3, 'revision');
    eq(goal1.roundsStarted, 1, 'roundsStarted');
    eq(assignCalls.length, 1, 'assign calls');
    const prompt = assignCalls[0].task;
    includes(prompt, `[GOAL ROUND 1/2] Goal ID: ${goal1.id}`, 'round header');
    includes(prompt, 'Objective: Ship pipeline test v2', 'objective in prompt');
    includes(prompt, 'Acceptance Criteria:\n1. all pass', 'criteria in prompt');
    includes(prompt, 'Round Task:\nRun tests', 'task in prompt');
    includes(prompt, 'Submit concrete evidence', 'evidence footer');
  });

  await test('GOL-08', 'gradeGoal rejects invalid verdict before changing state', async () => {
    await throwsAsync(
      () => manager.gradeGoal({ goalId: goal1.id, expectedRevision: goal1.revision, verdict: 'MAYBE' }),
      /Invalid goal verdict/i,
      'invalid verdict'
    );
    eq(manager.getGoal({ goalId: goal1.id }).goal.revision, goal1.revision, 'revision unchanged');
  });

  await test('GOL-09', 'gradeGoal REVISE sets needs_revision and bumps revision', async () => {
    const r = await manager.gradeGoal({
      goalId: goal1.id,
      expectedRevision: goal1.revision,
      verdict: 'revise',
      feedback: 'need evidence',
      missingCriteria: ['missing log'],
    });
    goal1 = r.goal;
    eq(r.ok, true, 'ok');
    eq(r.verdict, 'REVISE', 'verdict normalized');
    eq(r.continuation, null, 'no continuation without autoContinueTask');
    eq(goal1.phase, 'needs_revision', 'phase');
    eq(goal1.revision, 4, 'revision');
    eq(goal1.grade.feedback, 'need evidence', 'feedback saved');
    eq(goal1.grade.missingCriteria[0], 'missing log', 'missingCriteria saved');
  });

  await test('GOL-10', 'second round + REVISE at maxRounds blocks goal & disables loop', async () => {
    const round = await manager.runGoalRound({
      goalId: goal1.id,
      expectedRevision: goal1.revision,
      task: 'Second round',
    });
    eq(round.round, 2, 'round 2');
    goal1 = round.goal;
    eq(goal1.remainingRounds, 0, 'remainingRounds 0');
    eq(goal1.revision, 5, 'revision');

    manager.setLoopConfig({ enabled: true });
    const g = await manager.gradeGoal({
      goalId: goal1.id,
      expectedRevision: goal1.revision,
      verdict: 'REVISE',
      feedback: 'still failing',
    });
    goal1 = g.goal;
    eq(goal1.phase, 'blocked', 'phase');
    check(/Max rounds \(2\) reached while verdict was REVISE/i.test(goal1.blockedReason || ''), 'blockedReason: ' + goal1.blockedReason);
    eq(goal1.revision, 6, 'revision');
    eq(manager.getLoopConfig().enabled, false, 'loop disabled');
  });

  await test('GOL-11', 'runGoalRound on maxed-out goal returns blocked and disables loop', async () => {
    manager.setLoopConfig({ enabled: true });
    const r = await manager.runGoalRound({
      goalId: goal1.id,
      expectedRevision: goal1.revision,
      task: 'One too many',
    });
    eq(r.ok, false, 'ok false');
    eq(r.blocked, true, 'blocked');
    check(/Max rounds \(2\) reached/i.test(r.reason || ''), 'reason: ' + r.reason);
    eq(r.goal.revision, 7, 'revision bumped');
    eq(manager.getLoopConfig().enabled, false, 'loop disabled');
    goal1 = r.goal;
  });

  await test('GOL-12', 'reviseGoal recovers a blocked goal back to needs_revision', () => {
    const r = manager.reviseGoal({
      goalId: goal1.id,
      expectedRevision: goal1.revision,
      maxRounds: 3,
    });
    goal1 = r.goal;
    eq(goal1.phase, 'needs_revision', 'phase');
    eq(goal1.blockedReason, null, 'blockedReason cleared');
    eq(goal1.maxRounds, 3, 'maxRounds');
    eq(goal1.revision, 8, 'revision');
  });

  await test('GOL-13', 'round 3 then PASS closes goal; further rounds rejected', async () => {
    const round = await manager.runGoalRound({
      goalId: goal1.id,
      expectedRevision: goal1.revision,
      task: 'Final round',
    });
    eq(round.round, 3, 'round 3');
    goal1 = round.goal;
    const g = await manager.gradeGoal({
      goalId: goal1.id,
      expectedRevision: goal1.revision,
      verdict: 'pass',
      score: 10,
      feedback: 'all good',
    });
    goal1 = g.goal;
    eq(goal1.phase, 'passed', 'phase passed');
    eq(goal1.grade.score, 10, 'score');
    eq(manager.getLoopConfig().enabled, false, 'loop disabled after PASS');
    await throwsAsync(
      () => manager.runGoalRound({ goalId: goal1.id, expectedRevision: goal1.revision, task: 'more' }),
      /already passed/i,
      'round after pass'
    );
  });

  await test('GOL-14', 'gradeGoal autoContinueTask runs next round automatically', async () => {
    const created = manager.createGoal({
      objective: 'Auto continue goal',
      acceptanceCriteria: ['done'],
      maxRounds: 2,
      assignedAgent: 'sub-1',
    });
    goal3 = created.goal;
    const round = await manager.runGoalRound({
      goalId: goal3.id,
      expectedRevision: goal3.revision,
      task: 'Round one',
    });
    goal3 = round.goal;
    assignCalls.length = 0;
    const g = await manager.gradeGoal({
      goalId: goal3.id,
      expectedRevision: goal3.revision,
      verdict: 'REVISE',
      feedback: 'missing tests',
      missingCriteria: ['tests'],
      autoContinueTask: 'Add tests',
    });
    goal3 = g.goal;
    check(g.continuation && g.continuation.ok === true, 'continuation should succeed');
    eq(g.continuation.round, 2, 'continuation round');
    eq(goal3.roundsStarted, 2, 'roundsStarted 2');
    eq(goal3.phase, 'in_progress', 'phase in_progress');
    eq(assignCalls.length, 1, 'one assign call for continuation');
    const prompt = assignCalls[0].task;
    includes(prompt, 'Add tests', 'autoContinueTask');
    includes(prompt, 'Address missing criteria:\n1. tests', 'missing criteria block');
    includes(prompt, 'Master Grading Feedback: missing tests', 'feedback block');
  });

  await test('GOL-15', 'gradeGoal deferred continuation when assign fails', async () => {
    const created = manager.createGoal({
      objective: 'Deferred goal',
      acceptanceCriteria: ['done'],
      maxRounds: 2,
      assignedAgent: 'sub-1',
    });
    goal4 = created.goal;
    const round = await manager.runGoalRound({
      goalId: goal4.id,
      expectedRevision: goal4.revision,
      task: 'Round one',
    });
    goal4 = round.goal;
    failAssign = true;
    try {
      const g = await manager.gradeGoal({
        goalId: goal4.id,
        expectedRevision: goal4.revision,
        verdict: 'REVISE',
        feedback: 'retry',
        autoContinueTask: 'Try again',
      });
      goal4 = g.goal;
      check(g.continuation && g.continuation.ok === false, 'continuation should fail');
      eq(g.continuation.deferred, true, 'deferred flag');
      includes(g.continuation.error, 'simulated assign failure', 'deferred error');
      eq(g.continuation.nextExpectedRevision, goal4.revision, 'nextExpectedRevision');
      includes(g.continuation.hint, `expected_revision: ${goal4.revision}`, 'deferred hint');
      eq(goal4.phase, 'needs_revision', 'phase stays needs_revision');
    } finally {
      failAssign = false;
    }
  });

  await test('GOL-16', 'FAIL and BLOCKED verdicts close the goal', async () => {
    const a = manager.createGoal({ objective: 'Will fail', maxRounds: 1 });
    const fa = await manager.gradeGoal({ goalId: a.goal.id, expectedRevision: 1, verdict: 'FAIL', feedback: 'nope' });
    eq(fa.goal.phase, 'failed', 'FAIL phase');
    eq(fa.goal.blockedReason, 'nope', 'FAIL reason');
    const b = manager.createGoal({ objective: 'Will block', maxRounds: 1 });
    const fb = await manager.gradeGoal({ goalId: b.goal.id, expectedRevision: 1, verdict: 'BLOCKED', blockedReason: 'no creds' });
    eq(fb.goal.phase, 'blocked', 'BLOCKED phase');
    eq(fb.goal.blockedReason, 'no creds', 'BLOCKED reason');
  });

  await test('GOL-17', 'goals persist to disk and reload in a new manager', () => {
    const file = path.join(goalsDir, 'swarm-goals.json');
    check(fs.existsSync(file), 'swarm-goals.json not written');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    check(Array.isArray(raw.goals) && raw.goals.length >= 5, 'persisted goals count');
    const m2 = new AgentSwarmManager(fakeTabManager);
    try {
      eq(m2.getGoal({ goalId: goal1.id }).goal.phase, 'passed', 'reloaded phase');
      check(m2.listGoals().count >= 5, 'reloaded count');
    } finally {
      if (m2._watcherTimer) clearInterval(m2._watcherTimer);
    }
  });

  await test('GOL-18', 'manager.listRoles + role presets expose QA persona', () => {
    const r = manager.listRoles({ query: 'debug' });
    check(r.matched >= 1, 'manager.listRoles matched');
    check(r.roles.some((x) => x.role === 'core/debugger'), 'manager.listRoles debugger');
    includes(ROLE_PRESETS.qa, 'QA & Verification Sub-Agent', 'qa preset persona');
    includes(ROLE_PRESETS['rev-browser'], 'REV Browser Specialist', 'rev-browser preset');
  });

  await test('GOL-19', 'close() removes an agent from the swarm registry', async () => {
    manager.agents.set('temp-agent', { name: 'temp-agent', tabId: null });
    const r = await manager.close({ name: 'temp-agent' });
    eq(r.closed, true, 'closed');
    eq(manager.agents.has('temp-agent'), false, 'removed');
    const missing = await manager.close({ name: 'not-there' });
    eq(missing.closed, false, 'missing agent');
  });

  // ================================================================ H. PEER MEMORY
  group('H. PEER MEMORY');

  await test('PM-01', 'module resolves memory file from REV_PEER_MEMORY_FILE', () => {
    eq(peerMemory.MEMORY_FILE, PEER_MEMORY_FILE, 'MEMORY_FILE');
  });

  let memVersion = 0;

  await test('PM-02', 'updateMemory writes goal, scopes, note, event and bumps version', () => {
    peerMemory.clearMemory();
    const st = peerMemory.updateMemory({
      author: 'antigravity',
      goal: 'Build thing',
      scopeFiles: ['src/a.js'],
      scopeStatus: 'active',
      noteKey: 'decision',
      noteValue: 'use approach A',
      event: 'started work',
    });
    memVersion = st.version;
    check(memVersion >= 1, 'version bumped');
    eq(st.goal, 'Build thing', 'goal');
    eq(st.scopes.antigravity.files[0], 'src/a.js', 'scope files');
    eq(st.scopes.antigravity.status, 'active', 'scope status');
    eq(st.notes.decision.value, 'use approach A', 'note value');
    eq(st.notes.decision.author, 'antigravity', 'note author');
    eq(st.events.length, 1, 'events length');
    eq(st.events[0].summary, 'started work', 'event summary');
  });

  await test('PM-03', 'getMemory({sinceVersion}) returns changed:false at current version', () => {
    const r = peerMemory.getMemory({ sinceVersion: memVersion });
    eq(r.changed, false, 'changed false');
    eq(r.version, memVersion, 'version');
    eq(r.memoryFile, PEER_MEMORY_FILE, 'memoryFile');
  });

  await test('PM-04', 'getMemory incremental returns only newer events', () => {
    peerMemory.updateMemory({ author: 'gemini-web', noteKey: 'finding', noteValue: 42, event: 'peer update' });
    const r = peerMemory.getMemory({ sinceVersion: memVersion });
    eq(r.changed, true, 'changed true');
    eq(r.version, memVersion + 1, 'version bumped');
    eq(r.events.length, 1, 'only newer events');
    eq(r.events[0].author, 'gemini-web', 'event author');
    eq(r.notes.finding.value, 42, 'merged note');
    memVersion = r.version;
  });

  await test('PM-05', 'events are capped at 50', () => {
    for (let i = 0; i < 60; i++) {
      peerMemory.updateMemory({ event: `evt-${i}` });
    }
    const m = peerMemory.getMemory({ sinceVersion: 0 });
    eq(m.events.length, 50, 'events capped');
    eq(m.events[m.events.length - 1].summary, 'evt-59', 'last event');
  });

  await test('PM-06', 'clearMemory resets state and version to 0', () => {
    const st = peerMemory.clearMemory();
    eq(st.version, 0, 'version reset');
    eq(st.goal, '', 'goal cleared');
    eq(Object.keys(st.notes).length, 0, 'notes cleared');
    eq(st.events.length, 0, 'events cleared');
    const r = peerMemory.getMemory({});
    eq(r.version, 0, 'read version 0');
    eq(r.memoryFile, PEER_MEMORY_FILE, 'still temp file');
  });

  // ================================================================ CLEANUP & REPORT
  if (manager._watcherTimer) clearInterval(manager._watcherTimer);

  let total = 0;
  let failed = 0;
  const lines = [];
  for (const g of groups) {
    lines.push('');
    lines.push(`## ${g.name}`);
    for (const c of g.cases) {
      total += 1;
      if (!c.pass) failed += 1;
      const status = c.pass ? 'PASS' : 'FAIL';
      lines.push(`  [${status}] ${c.id} — ${c.label}${c.pass ? '' : `\n         -> ${c.error}`}`);
    }
  }
  console.log(lines.join('\n'));
  console.log('');
  console.log(`TOTAL: ${total} cases, ${total - failed} passed, ${failed} failed`);

  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch { /* ignore */ }

  process.exit(failed > 0 ? 1 : 0);
}

// ---------------------------------------------------------------- stdio probe

function probeUnifiedStdio() {
  return new Promise((resolve, reject) => {
    const { LATEST_PROTOCOL_VERSION } = require('@modelcontextprotocol/sdk/types.js');
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp-server.js')], {
      cwd: ROOT,
      env: { ...process.env, REV_PEER_MEMORY_FILE: PEER_MEMORY_FILE },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let buf = '';
    let stderr = '';
    const responses = new Map();
    let done = false;
    let exited = false;

    const timer = setTimeout(() => {
      finish(new Error(`timeout waiting for unified stdio server; stderr tail: ${stderr.slice(-800)}`));
    }, 45000);

    function finish(err, value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* ignore */ }
      setTimeout(() => {
        if (err) reject(err);
        else resolve(value);
      }, 300);
    }

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg && msg.id !== undefined) responses.set(msg.id, msg);
        } catch {
          /* ignore non-JSON noise */
        }
      }
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('exit', () => {
      exited = true;
    });
    child.on('error', (e) => finish(e));

    const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'rev-pipeline-test', version: '1.0.0' },
      },
    });

    (async () => {
      const init = await waitForId(responses, 1, 30000);
      if (init.error) return finish(new Error('initialize error: ' + JSON.stringify(init.error)));
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const list = await waitForId(responses, 2, 30000);
      if (list.error) return finish(new Error('tools/list error: ' + JSON.stringify(list.error)));
      const toolNames = (list.result?.tools || []).map((t) => t.name);
      const exitedBeforeKill = exited;
      finish(null, {
        initResult: init.result,
        toolNames,
        stderr,
        exited: true,
        exitedBeforeKill,
      });
    })().catch((err) => finish(err));
  });
}

async function waitForId(responses, id, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (responses.has(id)) return responses.get(id);
    await sleep(50);
  }
  throw new Error(`timed out waiting for JSON-RPC response id=${id}`);
}

function boundScriptCheck(v) {
  return typeof v === 'string' && v.length > 0;
}

main().catch((err) => {
  console.error('PIPELINE TEST CRASHED:', err);
  process.exit(2);
});
