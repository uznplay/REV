'use strict';
/**
 * Live transport test for the Cheat Engine layer of rev-mcp.
 *
 * The other CE harnesses (rev-ce-test / rev-ce-install-test) stub the socket, so they cannot
 * prove that the wire format is right. This one does: it stands a fake AITools MCP server up on
 * a real 127.0.0.1 socket and lets the real server talk to it over stdio.
 *
 * The fake speaks exactly what vendor/aitools/mcpserver.lua speaks - line delimited JSON-RPC 2.0,
 * tools/list -> {tools:[{name,description,inputSchema}]} and tools/call -> {content:[{text}]} -
 * so this test also pins the contract the extension depends on. When Cheat Engine itself is not
 * runnable on a machine (crash, no install), this is still a full end-to-end check of REV.
 *
 *   node scripts/rev-live-bridge-test.js
 *   REV_MCP_TARGET=dist/mcp/rev-mcp.cjs node scripts/rev-live-bridge-test.js   # test the bundle
 */

const path = require('path');
const os = require('os');
const fs = require('fs');
const net = require('net');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TARGET = process.env.REV_MCP_TARGET
  ? path.resolve(ROOT, process.env.REV_MCP_TARGET)
  : path.join(ROOT, 'src', 'rev', 'mcp-server.js');

const scratch = path.join(os.tmpdir(), 'rev-live-bridge');
fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });
const CACHE = path.join(scratch, 'rev-ce-tools.json');
const CONFIG = path.join(scratch, 'rev-ce.json');

// ---------------------------------------------------------------- the fake CE side

const BOGUS = 'Cheat Engine/BROKEN';

const FAKE_TOOLS = [
  {
    name: 'get_opened_process',
    description: 'Which process Cheat Engine has open.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_process_list',
    description: 'Enumerate processes.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read_memory',
    description: 'Read memory.',
    inputSchema: {
      type: 'object',
      properties: { address: { type: 'string' }, size: { type: 'number' } },
      required: ['address'],
    },
  },
  {
    name: 'execute_lua',
    description: 'Run lua.',
    inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] } },
  {
    name: BOGUS,
    description: 'A name the sanitizer cannot map must be skipped, not crash the refresh.',
    inputSchema: { type: 'object', properties: {} },
  },
];

const REPLIES = {
  get_opened_process: { processid: 4242, process: 'fake.exe' },
  get_process_list: [{ pid: 4, name: 'System' }, { pid: 4242, name: 'fake.exe' }],
  read_memory: { address: '0x7ff60000', bytes: [110, 111, 112, 101] },
  execute_lua: { success: true, output: '[REV] hello from lua' },
};

let rpcCount = 0;
const seenMethods = new Set();
const server = net.createServer((sock) => {
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      rpcCount++;
      seenMethods.add(msg.method);
      let result;
      if (msg.method === 'tools/list') {
        result = { tools: FAKE_TOOLS };
      } else if (msg.method === 'tools/call') {
        const name = msg.params && msg.params.name;
        if (!Object.prototype.hasOwnProperty.call(REPLIES, name)) {
          result = { isError: true, content: [{ type: 'text', text: `no such fake tool: ${name}` }] };
        } else {
          result = { content: [{ type: 'text', text: JSON.stringify(REPLIES[name]) }] };
        }
      } else {
        result = { ok: true };
      }
      sock.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
    }
  });
});

// ---------------------------------------------------------------- harness

let checks = 0;
let failures = 0;
function ok(cond, label, detail) {
  checks++;
  if (cond) {
    console.log(`  PASS  ${label}`);
  } else {
    failures++;
    console.log(`  FAIL  ${label}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`);
  }
}
function eq(a, b, label) {
  ok(a === b, label, a === b ? undefined : { got: a, want: b });
}

class Client {
  constructor(child) {
    this.child = child;
    this.next = 1;
    this.pending = new Map();
    this.buf = '';
    this.stderr = '';
    child.stdout.on('data', (c) => this._data(c));
    child.stderr.on('data', (c) => {
      this.stderr += c.toString('utf8');
    });
  }
  _data(chunk) {
    this.buf += chunk.toString('utf8');
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id === undefined) continue;
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || 'rpc error'));
      else p.resolve(msg.result);
    }
  }
  request(method, params) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }, 30000);
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }
  async call(name, args) {
    const res = await this.request('tools/call', { name, arguments: args || {} });
    const text = ((res && res.content) || []).map((c) => c.text).join('');
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* keep raw */
    }
    return { raw: text, data: parsed, isError: !!(res && res.isError) };
  }
}

const listen = () =>
  new Promise((resolve, reject) => {
    const onError = (e) => reject(e);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve(server.address().port);
    });
  });

(async () => {
  const port = await listen();
  console.log(`target : ${path.relative(ROOT, TARGET)}`);
  console.log(`fake CE MCP server listening on 127.0.0.1:${port}\n`);

  const child = spawn(process.execPath, [TARGET], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, {
      REV_CE_PORT: String(port),
      REV_CE_AUTOLAUNCH: '0',
      REV_CE_CACHE: CACHE,
      REV_CE_CONFIG: CONFIG,
    }),
  });

  const client = new Client(child);
  let crashed = null;
  child.on('exit', (code, signal) => {
    crashed = { code, signal };
  });

  try {
    // --- handshake
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'rev-live-bridge-test', version: '1.0.0' },
    });
    ok(!!init.serverInfo, 'initialize answered', init.serverInfo && init.serverInfo.name);
    client.notify('notifications/initialized', {});

    // --- registry before connect: catalogue proxies exist but nothing is live
    const before = await client.request('tools/list', {});
    const beforeNames = before.tools.map((t) => t.name);
    console.log(`tools/list before connect: ${beforeNames.length} tools`);
    ok(beforeNames.includes('ce_connect'), 'ce_connect is registered');
    ok(beforeNames.includes('ce_refresh_tools'), 'ce_refresh_tools is registered');
    ok(!beforeNames.includes(`ce_${BOGUS.replace(/[^a-zA-Z0-9]/g, '_')}`), 'no phantom proxy for an unloaded server');

    // --- connect over the real socket
    const connect = await client.call('ce_connect', {});
    ok(!connect.isError, 'ce_connect answers without error');
    eq(connect.data && connect.data.connected, true, 'ce_connect reports connected');
    eq(connect.data && connect.data.port, port, 'ce_connect used the configured port');
    ok(connect.data && connect.data.target && connect.data.target.processid === 4242,
      'ce_connect reads the attached process through the socket', connect.data && connect.data.target);

    // --- status reflects the live session
    const status = await client.call('ce_status', { probeProcess: true });
    ok(!status.isError, 'ce_status answers while connected');
    eq(status.data && status.data.port, port, 'ce_status reports the live port');
    eq(status.data && status.data.connected, true, 'ce_status says connected');
    eq(status.data && status.data.autoLaunch, false, 'REV_CE_AUTOLAUNCH=0 is honoured');
    ok(status.data && status.data.target && status.data.target.processid === 4242,
      'ce_status probes the attached process');
    eq(status.data && status.data.cacheFile, CACHE, 'ce_status points at the REV_CE_CACHE file');

    // --- refresh pulls the tool list from the wire
    const refreshed = await client.call('ce_refresh_tools', {});
    ok(!refreshed.isError, 'ce_refresh_tools succeeds against a live server');
    const after = await client.request('tools/list', {});
    const afterNames = after.tools.map((t) => t.name);
    console.log(`tools/list after refresh: ${afterNames.length} tools`);
    ok(afterNames.includes('ce_read_memory'), 'proxied ce_read_memory is live after refresh');
    ok(afterNames.includes('ce_execute_lua'), 'proxied ce_execute_lua is live after refresh');
    // A garbage CE name must never reach the client verbatim: the sanitizer either drops it or
    // maps it onto a legal MCP tool name. Anything else would break every client on tools/list.
    const illegal = afterNames.filter((n) => !/^[A-Za-z0-9_-]{1,64}$/.test(n));
    ok(illegal.length === 0, 'every advertised tool name is a legal MCP tool name', illegal);
    const bogusForms = afterNames.filter((n) => n.toUpperCase().includes('BROKEN'));
    ok(bogusForms.length <= 1, `the bogus CE name collapses to ${bogusForms.length} sanitized form(s)`, bogusForms);
    ok(new Set(afterNames).size === afterNames.length, 'refresh cannot register the same tool twice');

    // --- round trips through the proxy
    const read = await client.call('ce_read_memory', { address: '0x7ff60000', type: 'int32', size: 4 });
    ok(!read.isError, 'ce_read_memory does not error', read.raw.slice(0, 160));
    eq(read.data && read.data.address, '0x7ff60000', 'read_memory reply survives the JSON round trip');

    const lua = await client.call('ce_execute_lua', { code: 'print("[REV] hi")' });
    ok(!lua.isError && lua.data && lua.data.success === true, 'execute_lua round trip', lua.raw.slice(0, 160));

    const list = await client.call('ce_get_process_list', {});
    ok(!list.isError && Array.isArray(list.data) && list.data.length === 2, 'get_process_list round trip',
      list.raw.slice(0, 120));

    // --- the catalogue schema must win over whatever the server advertises
    const missingArgs = await client.call('ce_read_memory', { size: 4 }).catch((e) => ({ raw: String(e), isError: true }));
    ok(missingArgs.isError, 'the built-in catalog schema still validates arguments');

    // --- the server side saw what we think it saw
    ok(rpcCount >= 6, `fake server received ${rpcCount} RPC messages`);
    ok(seenMethods.has('tools/list'), 'fake server was asked for tools/list');
    ok(seenMethods.has('tools/call'), 'fake server was asked for tools/call');
    for (const m of seenMethods) {
      if (m !== 'tools/list' && m !== 'tools/call') ok(false, `unexpected RPC method on the CE socket: ${m}`);
    }

    // --- offline cache for the next session
    ok(fs.existsSync(CACHE), 'tools/list cache file was written for offline use');
    if (fs.existsSync(CACHE)) {
      const cached = JSON.parse(fs.readFileSync(CACHE, 'utf8'));
      const arr = Array.isArray(cached) ? cached : cached && cached.tools;
      ok(Array.isArray(arr) && arr.length >= 4, `cache holds ${Array.isArray(arr) ? arr.length : 0} tools`);
    }
  } catch (err) {
    ok(false, `probe threw: ${err && err.message ? err.message : err}`);
    if (client.stderr) console.log(`  child stderr: ${client.stderr.slice(0, 400)}`);
  } finally {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    server.close();
  }

  ok(!crashed, 'the server process stayed alive for the whole session', crashed);
  console.log(`\n${checks} checks, ${failures} failures  [live bridge / ${path.relative(ROOT, TARGET)}]`);
  process.exit(failures ? 1 : 0);
})();
