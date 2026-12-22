'use strict';
/**
 * Cheat Engine bridge.
 *
 * The AITools extension (vendor/aitools) runs a JSON-RPC 2.0 MCP server *inside*
 * Cheat Engine and listens on 127.0.0.1:<port>.  On a raw TCP connection it speaks
 * line-delimited JSON (one JSON-RPC message per line, '\n' terminated) which is the
 * most reliable of its three transports, so that is what this client uses.
 *
 * Cheat Engine is auto-launched when it is not already running, mirroring how
 * ../mcp-server.js auto-launches the Electron browser.
 */
const net = require('net');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const CONFIG_FILE = process.env.REV_CE_CONFIG || path.join(ROOT_DIR, 'user-data', 'rev-ce.json');

/**
 * The installer module owns Cheat Engine detection and launching so that the MCP tool,
 * the CLI and this bridge all agree on where Cheat Engine lives.  Requiring it lazily
 * keeps the bridge usable on its own.
 */
let installerRef;
function installer() {
  if (installerRef === undefined) {
    try {
      installerRef = require('./ce-install');
    } catch {
      installerRef = null;
    }
  }
  return installerRef;
}

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return {};
  }
}

/** Where Cheat Engine lives: { dir, exePath } or null. `exe` from the installer is a bare name. */
function detectCheatEngine() {
  const own = installer();
  if (own) {
    try {
      const found = own.findCheatEngine(own.makeContext(), {});
      if (found) return { dir: found.dir, exePath: path.join(found.dir, found.exe) };
    } catch {
      /* fall through to the built-in scan */
    }
  }
  const dir = detectCheatEngineDir();
  return dir ? { dir, exePath: path.join(dir, 'cheatengine-x86_64.exe') } : null;
}

function detectCheatEngineDir() {
  const cfg = readConfig();
  const exeName = 'cheatengine-x86_64.exe';
  if (cfg.cheatEngineDir && fs.existsSync(path.join(cfg.cheatEngineDir, exeName))) {
    return cfg.cheatEngineDir;
  }
  if (process.env.REV_CE_DIR && fs.existsSync(path.join(process.env.REV_CE_DIR, exeName))) {
    return process.env.REV_CE_DIR;
  }
  const roots = [
    'C:\\Program Files',
    'C:\\Program Files (x86)',
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'),
  ].filter(Boolean);
  for (const root of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || !/^Cheat Engine/i.test(e.name)) continue;
      const dir = path.join(root, e.name);
      if (fs.existsSync(path.join(dir, exeName))) return dir;
    }
  }
  return null;
}

class CheatEngineBridge {
  constructor() {
    const cfg = readConfig();
    this.port = Number(process.env.REV_CE_PORT || cfg.port || 20000);
    this.host = '127.0.0.1';
    this.socket = null;
    this.nextId = 1;
    this.pending = new Map();
    this.connecting = null;
    this.buffer = '';
    this.launched = false;
    this.childPid = null;
    this.headless = null; // set when REV starts Cheat Engine itself
    this.lastError = null;
  }

  get connected() {
    return !!(this.socket && this.socket.readyState === 'open');
  }

  _connectOne(target, isPipe = false) {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(target);
      if (!isPipe) sock.setNoDelay(true);
      const onFail = (err) => {
        sock.removeAllListeners('connect');
        reject(err);
      };
      sock.once('connect', () => {
        sock.removeListener('error', onFail);
        this.socket = sock;
        this.transport = isPipe ? 'pipe' : 'tcp';
        this.buffer = '';
        sock.on('data', (chunk) => this._onData(chunk));
        sock.on('error', (err) => this._onClose(err));
        sock.on('close', () => this._onClose(null));
        resolve(sock);
      });
      sock.once('error', onFail);
    });
  }

  async _openSocket({ allowTcpFallback = true } = {}) {
    const isLocal = this.host === '127.0.0.1' || this.host === 'localhost';
    if (process.platform === 'win32' && isLocal && process.env.REV_CE_PIPE !== '0') {
      try {
        return await this._connectOne(`\\\\.\\pipe\\rev_ce_mcp_${this.port}`, true);
      } catch (err) {
        if (!allowTcpFallback) throw err;
        // Fall back to TCP socket (older CE or test mock server)
      }
    }
    return this._connectOne({ host: this.host, port: this.port }, false);
  }

  _onData(chunk) {
    this.buffer += chunk.toString('utf8');
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '').trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id === undefined || msg.id === null) continue; // notification / echo
      const entry = this.pending.get(msg.id);
      if (!entry) continue;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message || 'Cheat Engine RPC error'));
      else entry.resolve(msg.result);
    }
  }

  _onClose(err) {
    this.lastError = err ? err.message : this.lastError;
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {
        /* ignore */
      }
      this.socket = null;
    }
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Cheat Engine connection closed' + (err ? `: ${err.message}` : '')));
    }
    this.pending.clear();
  }

  _launchCheatEngine(opts = {}) {
    if (this.launched) return false;
    const found = detectCheatEngine();
    if (!found || !fs.existsSync(found.exePath)) return false;
    // Headless-first: without a window, every ce_* call goes over the AITools socket.
    // REV_CE_WINDOW=1 (or REV_HEADLESS=0) or opts.headless=false brings the GUI back.
    const own = installer();
    const defaultHidden = own && typeof own.headless === 'function' ? own.headless(process.env) : true;
    const hidden = typeof opts.headless === 'boolean' ? opts.headless : defaultHidden;
    const child = spawn(found.exePath, [], { detached: true, stdio: 'ignore', cwd: found.dir, windowsHide: hidden });
    child.unref();
    this.childPid = child.pid || null;
    this.headless = hidden;
    this.launched = true;
    return true;
  }

  async ensureConnected({ autoLaunch = true, timeoutMs = 25000, headless } = {}) {
    if (this.connected) return this.socket;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      try {
        return await this._openSocket();
      } catch {
        if (!autoLaunch) throw new Error(`Cheat Engine MCP socket not listening on ${this.host}:${this.port}`);
        if (!this._launchCheatEngine({ headless })) {
          throw new Error(
            'Cheat Engine is not running and REV could not find it. Point REV at the install folder with ' +
              'ce_install_extension({ ceDir:"C:\\...\\Cheat Engine", apply:true, launch:true }) ' +
              '(it mirrors the AITools extension and drops the autorun loader in one go).'
          );
        }
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 600));
          try {
            return await this._openSocket({ allowTcpFallback: false });
          } catch {
            /* keep waiting for named pipe */
          }
        }
        // Final attempt allowing TCP fallback in case an older CE only exposes TCP
        try {
          return await this._openSocket({ allowTcpFallback: true });
        } catch {
          /* fall through to error */
        }
        throw new Error(
          `Started Cheat Engine but the MCP socket on port ${this.port} never came up. ` +
            'Run ce_install_extension({ apply:true }) and restart Cheat Engine, or call ce_hot_load and paste ' +
            'the chunk into the Lua Engine (Ctrl+Alt+L); check that window for [REV] messages.'
        );
      }
    })();

    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  request(method, params = {}, { timeoutMs = 30000, autoLaunch = true } = {}) {
    return this.ensureConnected({ autoLaunch, timeoutMs }).then(
      (sock) =>
        new Promise((resolve, reject) => {
          const id = this.nextId++;
          const timer = setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`Timeout after ${timeoutMs}ms waiting for Cheat Engine "${method}"`));
          }, timeoutMs);
          this.pending.set(id, {
            resolve: (v) => {
              clearTimeout(timer);
              resolve(v);
            },
            reject: (e) => {
              clearTimeout(timer);
              reject(e);
            },
          });
          sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        })
    );
  }

  notify(method, params = {}) {
    if (!this.connected) return;
    try {
      this.socket.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    } catch {
      /* ignore */
    }
  }

  /**
   * Call a Cheat Engine MCP tool and unwrap the MCP CallToolResult payload.
   * AITools JSON-encodes its return values into content[].text, so parse that back.
   */
  async callTool(name, args = {}, opts = {}) {
    const res = await this.request('tools/call', { name, arguments: args }, opts);
    if (!res) return null;
    if (res.isError) {
      const text = (res.content || []).map((c) => c.text || '').join('\n');
      throw new Error(text || `Cheat Engine tool "${name}" failed`);
    }
    const parts = (res.content || []).map((c) => {
      if (c.type !== 'text') return c;
      const t = c.text;
      if (typeof t !== 'string') return t;
      const head = t.trimStart()[0];
      if (head === '{' || head === '[') {
        try {
          return JSON.parse(t);
        } catch {
          return t;
        }
      }
      return t;
    });
    return parts.length === 1 ? parts[0] : parts;
  }

  async stop({ force = false } = {}) {
    let via = 'none';
    if (this.connected) {
      try {
        await this.callTool('execute_lua', { code: 'createTimer(100, function() closeCE() end)' }, { timeoutMs: 4000, autoLaunch: false });
        via = 'lua-closeCE';
      } catch {
        /* fall through to socket close / taskkill */
      }
    }
    this._onClose(null);
    if (force) {
      const targets = this.childPid ? ['/PID', String(this.childPid), '/F'] : ['/IM', 'cheatengine-x86_64.exe', '/F'];
      try {
        execFileSync('taskkill.exe', targets, { windowsHide: true, stdio: 'ignore', timeout: 5000 });
        via = via === 'none' ? 'taskkill' : via + '+taskkill';
      } catch {
        /* process may already be gone */
      }
    }
    this.launched = false;
    this.childPid = null;
    this.headless = null;
    return { ok: true, stopped: via !== 'none', via };
  }
}

module.exports = { CheatEngineBridge, detectCheatEngineDir, CONFIG_FILE };
