const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn, spawnSync } = require('child_process');

const MAX_LOG_LINES = 300;
const DEFAULT_PORT = Number(process.env.OMNIROUTE_PORT || 20128);

function safeLog(level, ...args) {
  const method = level === 'warn' || level === 'error' ? level : 'log';
  const stream = method === 'error' ? process.stderr : process.stdout;
  if (!stream || stream.writableEnded || stream.destroyed) return;
  try {
    console[method](...args);
  } catch (err) {
    if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED' || err.code === 'EIO')) {
      return;
    }
  }
}

function requestJson(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      return reject(err);
    }

    const lib = parsed.protocol === 'https:' ? https : http;
    const reqHeaders = { ...headers };
    let payload = null;
    if (body !== null && body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body);
      if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = lib.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = null;
          }
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode || 0,
            json,
            raw,
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Request timeout after ${timeoutMs}ms`));
    });
    req.on('error', reject);

    if (payload !== null) req.write(payload);
    req.end();
  });
}

class OmniRouteManager {
  constructor({ rootDir, userDataDir, onStatusChange, workspace: injectedWorkspace } = {}) {
    this.workspace = injectedWorkspace || require('../platform/workspace').workspace;
    this.rootDir = rootDir || this.workspace.appDir || path.resolve(__dirname, '..', '..');
    this.userDataDir = userDataDir || this.workspace.paths.userDataDir || path.join(this.rootDir, 'user-data');
    this.onStatusChange = typeof onStatusChange === 'function' ? onStatusChange : () => {};
    this.configPath = path.join(this.userDataDir, 'omniroute-config.json');
    this.pidFile = path.join(this.userDataDir, 'run', 'omniroute.pid');
    this.logFile = path.join(this.workspace?.paths?.logsDir || path.join(this.userDataDir, 'logs'), 'omniroute.log');
    this._logFd = null;
    this._detached = false;

    this.omniRouteDir = this._resolveOmniRouteDir();
    this.config = this._loadConfig();

    this.child = null;
    this.status = 'stopped'; // 'stopped' | 'starting' | 'running' | 'external' | 'error'
    this.pid = null;
    this.lastError = null;
    this.startedAt = null;
    this.logs = [];
    this._healthTimer = null;
    this._stopping = false;
  }

  _resolveOmniRouteDir() {
    if (this.workspace?.omniroute?.dir) {
      return this.workspace.omniroute.dir;
    }
    const candidates = [
      process.env.OMNIROUTE_DIR,
      path.resolve(this.rootDir, '..', 'OmniRoute-release-v3.8.56'),
      path.resolve(this.rootDir, 'OmniRoute-release-v3.8.56'),
    ].filter(Boolean);

    for (const dir of candidates) {
      if (fs.existsSync(path.join(dir, 'package.json'))) {
        return dir;
      }
    }
    return candidates[0] || '';
  }

  _loadConfig() {
    const ws = this.workspace?.omnirouteConfig || {};
    const defaults = {
      port: Number(ws.port) > 0 ? Number(ws.port) : DEFAULT_PORT,
      host: ws.host || '127.0.0.1',
      apiKey: process.env.OMNIROUTE_API_KEY || ws.apiKey || '',
      defaultModel: ws.defaultModel || '',
      autoStart:
        process.env.OMNIROUTE_AUTOSTART === '0'
          ? false
          : ws.autoStart !== false,
      mode: ws.mode || 'auto',
    };
    try {
      if (fs.existsSync(this.configPath)) {
        const saved = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
        return {
          ...defaults,
          ...saved,
          port: Number(saved.port) > 0 ? Number(saved.port) : defaults.port,
        };
      }
    } catch (err) {
      safeLog('warn', '[OmniRouteManager] Failed to load config:', err?.message || err);
    }
    return defaults;
  }

  _saveConfig() {
    try {
      fs.mkdirSync(this.userDataDir, { recursive: true });
      fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), 'utf8');
    } catch (err) {
      safeLog('warn', '[OmniRouteManager] Failed to save config:', err?.message || err);
    }
  }

  getConfig() {
    return { ...this.config };
  }

  updateConfig(partial = {}) {
    if (partial.port !== undefined) {
      const p = Number(partial.port);
      if (Number.isFinite(p) && p > 0 && p <= 65535) {
        this.config.port = p;
      }
    }
    if (typeof partial.host === 'string' && partial.host.trim()) {
      this.config.host = partial.host.trim();
    }
    if (typeof partial.apiKey === 'string') {
      this.config.apiKey = partial.apiKey.trim();
    }
    if (typeof partial.defaultModel === 'string') {
      this.config.defaultModel = partial.defaultModel.trim();
    }
    if (typeof partial.autoStart === 'boolean') {
      this.config.autoStart = partial.autoStart;
    }
    if (typeof partial.mode === 'string' && ['auto', 'dev', 'start', 'standalone'].includes(partial.mode)) {
      this.config.mode = partial.mode;
    }
    this._saveConfig();
    this._emitStatus();
    return this.getConfig();
  }

  getBaseUrl() {
    return `http://${this.config.host}:${this.config.port}`;
  }

  getApiBaseUrl() {
    return `${this.getBaseUrl()}/v1`;
  }

  _appendLog(stream, chunk) {
    const text = String(chunk || '');
    const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
    if (lines.length === 0) return;
    const ts = new Date().toISOString().slice(11, 19);
    for (const line of lines) {
      this.logs.push(`[${ts}] [${stream}] ${line}`);
    }
    if (this.logs.length > MAX_LOG_LINES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
    }
  }

  getLogs() {
    if (this._detached && this.logFile) {
      try {
        const raw = fs.readFileSync(this.logFile, 'utf8');
        return raw.split(/\r?\n/).filter(Boolean).slice(-MAX_LOG_LINES);
      } catch {
        /* fall through */
      }
    }
    return [...this.logs];
  }

  clearLogs() {
    this.logs = [];
    return [];
  }

  _effectiveMode() {
    const configured = String(this.config.mode || 'auto').toLowerCase();
    const dir = this.omniRouteDir || '';
    const has = (rel) => {
      try {
        return fs.existsSync(path.join(dir, rel));
      } catch {
        return false;
      }
    };
    const hasBuild = has(path.join('.build', 'next', 'BUILD_ID')) || has(path.join('.next', 'BUILD_ID'));
    const standalone =
      has(path.join('.build', 'next', 'standalone', 'server.js')) ||
      has(path.join('.build', 'next', 'standalone', 'apps', 'web', 'server.js')) ||
      has(path.join('.next', 'standalone', 'server.js')) ||
      has(path.join('.next', 'standalone', 'apps', 'web', 'server.js'));

    if (configured === 'standalone' && standalone) return 'standalone';
    if ((configured === 'start' || configured === 'build') && hasBuild) return 'start';
    if (configured === 'dev') return 'dev';
    if (standalone) return 'standalone';
    if (hasBuild) return 'start';
    return 'dev';
  }

  _standaloneEntry() {
    const dir = this.omniRouteDir || '';
    const candidates = [
      path.join(dir, '.build', 'next', 'standalone', 'server.js'),
      path.join(dir, '.build', 'next', 'standalone', 'apps', 'web', 'server.js'),
      path.join(dir, '.next', 'standalone', 'server.js'),
      path.join(dir, '.next', 'standalone', 'apps', 'web', 'server.js'),
    ];
    return candidates.find((p) => {
      try {
        return fs.existsSync(p);
      } catch {
        return false;
      }
    }) || null;
  }

  _writePid(child, mode) {
    try {
      fs.mkdirSync(path.dirname(this.pidFile), { recursive: true });
      fs.writeFileSync(
        this.pidFile,
        JSON.stringify({ pid: child?.pid || null, mode, startedAt: this.startedAt, port: this.config.port }, null, 2),
        'utf8'
      );
    } catch {
      /* ignore */
    }
  }

  _clearPid() {
    try {
      fs.unlinkSync(this.pidFile);
    } catch {
      /* ignore */
    }
  }

  _closeLogFd() {
    if (this._logFd) {
      try {
        fs.closeSync(this._logFd);
      } catch {
        /* ignore */
      }
      this._logFd = null;
    }
  }

  _emitStatus() {
    this.onStatusChange(this.getStatus());
  }

  getStatus() {
    return {
      installed: Boolean(this.omniRouteDir && fs.existsSync(path.join(this.omniRouteDir, 'package.json'))),
      omniRouteDir: this.omniRouteDir,
      status: this.status,
      pid: this.pid,
      port: this.config.port,
      host: this.config.host,
      baseUrl: this.getBaseUrl(),
      apiBaseUrl: this.getApiBaseUrl(),
      dashboardUrl: this.getBaseUrl(),
      defaultModel: this.config.defaultModel,
      autoStart: this.config.autoStart,
      mode: this.config.mode || 'auto',
      effectiveMode: this._effectiveMode ? this._effectiveMode() : 'dev',
      hasApiKey: Boolean(this.config.apiKey),
      startedAt: this.startedAt,
      lastError: this.lastError,
    };
  }

  async checkHealth() {
    try {
      const res = await requestJson(`${this.getBaseUrl()}/api/health`, { timeoutMs: 2500 });
      return res.ok && res.json?.status === 'ok';
    } catch {
      return false;
    }
  }

  async waitUntilReady(timeoutMs = 90000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.checkHealth()) {
        this.status = this.child ? 'running' : 'external';
        this.lastError = null;
        this._emitStatus();
        return true;
      }
      if (!this.child && this.status === 'error') {
        return false;
      }
      await new Promise((r) => setTimeout(r, 800));
    }
    return false;
  }

  startHealthMonitor() {
    if (this._healthTimer) return;
    this._healthTimer = setInterval(async () => {
      const healthy = await this.checkHealth();
      if (healthy) {
        if (this.status === 'starting') {
          this.status = 'running';
          this.lastError = null;
          this._emitStatus();
        } else if (this.status === 'stopped' && !this.child) {
          this.status = 'external';
          this.lastError = null;
          this._emitStatus();
        }
      } else {
        if (this.status === 'external') {
          this.status = 'stopped';
          this._emitStatus();
        } else if (this.status === 'running' && !this.child) {
          this.status = 'stopped';
          this._emitStatus();
        }
      }
    }, 4000);
    if (this._healthTimer.unref) this._healthTimer.unref();
  }

  stopHealthMonitor() {
    if (this._healthTimer) {
      clearInterval(this._healthTimer);
      this._healthTimer = null;
    }
  }

  async start({ detach = false } = {}) {
    this.startHealthMonitor();

    if (await this.checkHealth()) {
      if (!this.child) {
        this.status = 'external';
      } else {
        this.status = 'running';
      }
      this.lastError = null;
      this._emitStatus();
      return this.getStatus();
    }

    if (this.child && (this.status === 'starting' || this.status === 'running')) {
      return this.getStatus();
    }

    if (!this.omniRouteDir || !fs.existsSync(path.join(this.omniRouteDir, 'package.json'))) {
      this.status = 'error';
      this.lastError = `OmniRoute directory not found at ${this.omniRouteDir}`;
      this._emitStatus();
      throw new Error(this.lastError);
    }

    const mode = this._effectiveMode();
    const standaloneEntry = mode === 'standalone' ? this._standaloneEntry() : null;

    const runNextScript = path.join(this.omniRouteDir, 'scripts', 'dev', 'run-next.mjs');
    if (mode !== 'standalone' && !fs.existsSync(runNextScript)) {
      this.status = 'error';
      this.lastError = `OmniRoute runner not found: ${runNextScript}`;
      this._emitStatus();
      throw new Error(this.lastError);
    }
    if (mode === 'standalone' && !standaloneEntry) {
      this.status = 'error';
      this.lastError = 'OmniRoute standalone server.js not found (rebuild with `npm run build`).';
      this._emitStatus();
      throw new Error(this.lastError);
    }

    // Clean stale Next.js dev lockfile if server is not actually listening on port
    if (mode === 'dev') {
      const lockCandidates = [
        path.join(this.omniRouteDir, '.build', 'next', 'dev', 'lock'),
        path.join(this.omniRouteDir, '.next', 'dev', 'lock'),
      ];
      for (const lockFile of lockCandidates) {
        if (fs.existsSync(lockFile)) {
          try {
            fs.unlinkSync(lockFile);
            this._appendLog('sys', `Removed stale Next.js lockfile: ${lockFile}`);
          } catch {
            /* ignore */
          }
        }
      }
    }

    const omniDataDir = path.join(this.userDataDir, 'omniroute-data');
    const swcCacheDir = path.join(this.userDataDir, 'swc-cache');
    try {
      fs.mkdirSync(omniDataDir, { recursive: true });
      fs.mkdirSync(swcCacheDir, { recursive: true });
    } catch {
      /* ignore */
    }

    this._stopping = false;
    this.status = 'starting';
    this.lastError = null;
    this.startedAt = new Date().toISOString();
    this._appendLog('sys', `Starting OmniRoute (${mode}) on ${this.getBaseUrl()}...`);
    this._emitStatus();

    const env = {
      ...process.env,
      PORT: String(this.config.port),
      HOST: this.config.host,
      HOSTNAME: this.config.host,
      OMNIROUTE_PORT: String(this.config.port),
      OMNIROUTE_HEADLESS: '0',
      OMNIROUTE_USE_TURBOPACK: process.env.OMNIROUTE_USE_TURBOPACK || '0',
      NEXT_TELEMETRY_DISABLED: '1',
      DATA_DIR: process.env.DATA_DIR || omniDataDir,
      OMNIROUTE_DATA_DIR: process.env.OMNIROUTE_DATA_DIR || omniDataDir,
      SWC_NATIVE_BINDING_CACHE: process.env.SWC_NATIVE_BINDING_CACHE || swcCacheDir,
    };
    if (this.config.apiKey) {
      env.OMNIROUTE_API_KEY = this.config.apiKey;
    }

    const isElectron = Boolean(process.versions.electron);
    let nodeBin = process.env.OMNIROUTE_NODE_BIN || '';
    let runAsNode = false;
    if (!nodeBin) {
      if (!isElectron) {
        nodeBin = process.execPath;
      } else {
        // Prefer a real Node installation because OmniRoute may use native
        // modules built for the Node ABI. Fall back to Electron-as-Node so a
        // portable build still works on machines without Node on PATH.
        const probe = spawnSync('node', ['-v'], { encoding: 'utf8', timeout: 5000 });
        if (probe.status === 0) {
          nodeBin = 'node';
        } else {
          nodeBin = process.execPath;
          runAsNode = true;
        }
      }
    }
    if (runAsNode) env.ELECTRON_RUN_AS_NODE = '1';
    else delete env.ELECTRON_RUN_AS_NODE;

    const args =
      mode === 'standalone'
        ? ['--max-old-space-size=8192', standaloneEntry]
        : ['--max-old-space-size=8192', runNextScript, mode];

    this._detached = Boolean(detach);
    let stdio = ['ignore', 'pipe', 'pipe'];
    if (detach) {
      try {
        fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
        this._logFd = fs.openSync(this.logFile, 'a');
        stdio = ['ignore', this._logFd, this._logFd];
      } catch (err) {
        this._logFd = null;
        this._appendLog('err', `Could not open log file ${this.logFile}: ${err?.message || err}`);
      }
    }

    const child = spawn(nodeBin, args, {
      cwd: this.omniRouteDir,
      env,
      stdio,
      windowsHide: true,
      detached: Boolean(detach),
    });

    this.child = child;
    this.pid = child.pid || null;
    this._mode = mode;
    this._writePid(child, mode);
    if (detach) child.unref();

    child.stdout?.on('data', (chunk) => {
      this._appendLog('out', chunk);
    });
    child.stderr?.on('data', (chunk) => {
      this._appendLog('err', chunk);
    });

    child.on('error', (err) => {
      this._appendLog('err', `Process error: ${err?.message || err}`);
      this.lastError = err?.message || String(err);
      this.status = 'error';
      this.child = null;
      this.pid = null;
      this._clearPid();
      this._closeLogFd();
      this._emitStatus();
    });

    child.on('exit', (code, signal) => {
      this._appendLog('sys', `OmniRoute exited (code=${code}, signal=${signal})`);
      this.child = null;
      this.pid = null;
      this._clearPid();
      this._closeLogFd();
      if (!this._stopping && this.status !== 'error') {
        this.status = code === 0 ? 'stopped' : 'error';
        if (code !== 0) {
          this.lastError = `Exited with code ${code}`;
        }
      } else {
        this.status = 'stopped';
      }
      this._emitStatus();
    });

    // Wait briefly (up to 15s) to see if it becomes healthy fast, without blocking Electron forever
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (!this.child) break;
      if (await this.checkHealth()) {
        this.status = 'running';
        this.lastError = null;
        this._appendLog('sys', `OmniRoute ready at ${this.getBaseUrl()}`);
        this._emitStatus();
        return this.getStatus();
      }
      await new Promise((r) => setTimeout(r, 600));
    }

    this._emitStatus();
    return this.getStatus();
  }

  async stop() {
    this._stopping = true;
    if (this.child) {
      const proc = this.child;
      const pid = proc.pid;
      this._appendLog('sys', `Stopping OmniRoute (PID ${pid})...`);
      try {
        if (process.platform === 'win32' && pid) {
          spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
        } else {
          proc.kill('SIGTERM');
        }
      } catch (err) {
        this._appendLog('err', `Stop failed: ${err?.message || err}`);
      }
      this.child = null;
      this.pid = null;
      this._clearPid();
      this._closeLogFd();
    }
    this.status = 'stopped';
    this.lastError = null;
    this._emitStatus();
    return this.getStatus();
  }

  async restart() {
    await this.stop();
    await new Promise((r) => setTimeout(r, 500));
    return await this.start();
  }

  _authHeaders() {
    const headers = {};
    if (this.config.apiKey) {
      headers.Authorization = `Bearer ${this.config.apiKey}`;
    }
    return headers;
  }

  async listModels(query = '') {
    const url = query
      ? `${this.getApiBaseUrl()}/models?q=${encodeURIComponent(query)}`
      : `${this.getApiBaseUrl()}/models`;
    const res = await requestJson(url, { headers: this._authHeaders(), timeoutMs: 12000 });
    if (!res.ok) {
      throw new Error(res.json?.error?.message || `HTTP ${res.status} loading models`);
    }
    const items = Array.isArray(res.json?.data) ? res.json.data : [];
    return items;
  }

  async listProviders() {
    const res = await requestJson(`${this.getBaseUrl()}/api/providers`, {
      headers: this._authHeaders(),
      timeoutMs: 10000,
    });
    if (!res.ok) {
      return { ok: false, status: res.status, providers: [] };
    }
    const list = Array.isArray(res.json?.connections)
      ? res.json.connections
      : Array.isArray(res.json?.providers)
        ? res.json.providers
        : Array.isArray(res.json)
          ? res.json
          : [];
    return { ok: true, status: res.status, providers: list };
  }

  async listCombos() {
    const res = await requestJson(`${this.getBaseUrl()}/api/combos`, {
      headers: this._authHeaders(),
      timeoutMs: 10000,
    });
    if (!res.ok) {
      return { ok: false, status: res.status, combos: [] };
    }
    const list = Array.isArray(res.json?.combos)
      ? res.json.combos
      : Array.isArray(res.json)
        ? res.json
        : [];
    return { ok: true, status: res.status, combos: list };
  }

  async chatCompletion({
    model,
    messages,
    temperature = 0.4,
    maxTokens = 2048,
    timeoutMs = 90000,
  } = {}) {
    const chosenModel = (model || this.config.defaultModel || '').trim();
    if (!chosenModel) {
      throw new Error('Chưa chọn model OmniRoute. Hãy chọn hoặc nhập Model ID.');
    }
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new Error('messages must be a non-empty array');
    }

    const started = Date.now();
    const res = await requestJson(`${this.getApiBaseUrl()}/chat/completions`, {
      method: 'POST',
      headers: this._authHeaders(),
      body: {
        model: chosenModel,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: false,
      },
      timeoutMs,
    });

    if (!res.ok) {
      const errMsg =
        res.json?.error?.message ||
        res.json?.message ||
        res.raw?.slice(0, 300) ||
        `HTTP ${res.status}`;
      throw new Error(`OmniRoute error (${res.status}): ${errMsg}`);
    }

    const choice = res.json?.choices?.[0];
    const content = choice?.message?.content ?? '';
    return {
      model: res.json?.model || chosenModel,
      content: typeof content === 'string' ? content : JSON.stringify(content),
      usage: res.json?.usage || null,
      latencyMs: Date.now() - started,
      raw: res.json,
    };
  }
}

module.exports = { OmniRouteManager };
