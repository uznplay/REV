const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const { workspace } = require('./platform/workspace');

const ROOT_DIR = workspace.appDir;
const USER_DATA_DIR = workspace.paths.userDataDir;
const GHIDRA_SCRIPTS_DIR = path.join(USER_DATA_DIR, 'ghidra-scripts');
const GHIDRA_PROJECTS_DIR = path.join(USER_DATA_DIR, 'ghidra-projects');

function discoverRePaths() {
  return workspace.rePaths();
}

function buildReEnv(paths = discoverRePaths(), extra = {}) {
  const env = { ...process.env, ...extra };
  if (paths.javaHome) {
    env.JAVA_HOME = paths.javaHome;
    const javaBin = path.join(paths.javaHome, 'bin');
    const curPath = env.PATH || env.Path || '';
    if (!curPath.toLowerCase().includes(javaBin.toLowerCase())) {
      env.PATH = `${javaBin}${path.delimiter}${curPath}`;
      if (process.platform === 'win32') env.Path = env.PATH;
    }
  }
  if (paths.ghidraDir) {
    env.GHIDRA_HOME = paths.ghidraDir;
    env.GHIDRA_INSTALL_DIR = paths.ghidraDir;
  }
  if (!env.REA_GHIDRA_STARTUP_TIMEOUT_MS) {
    env.REA_GHIDRA_STARTUP_TIMEOUT_MS = '330000';
  }
  return env;
}

function probeHttpJson(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    try {
      const req = http.get(url, { timeout: timeoutMs }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c.toString('utf8')));
        res.on('end', () => {
          try {
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data: JSON.parse(body) });
          } catch {
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data: body });
          }
        });
      });
      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, error: 'timeout' });
      });
      req.on('error', (err) => resolve({ ok: false, error: err.message }));
    } catch (err) {
      resolve({ ok: false, error: err.message });
    }
  });
}

class ManagedMcpBridge {
  constructor(name) {
    this.name = name;
    this.client = null;
    this.transport = null;
    this.mode = null;
    this.connecting = null;
    this.cachedTools = null;
    this.lastError = null;
  }

  async close() {
    this.cachedTools = null;
    this.mode = null;
    const c = this.client;
    const t = this.transport;
    this.client = null;
    this.transport = null;
    try {
      if (c) await c.close();
    } catch {
      /* ignore */
    }
    try {
      if (t && typeof t.close === 'function') await t.close();
    } catch {
      /* ignore */
    }
  }

  async connectStdio({ command, args = [], cwd, env }) {
    await this.close();
    const transport = new StdioClientTransport({
      command,
      args,
      cwd,
      env,
      stderr: 'pipe',
    });
    const client = new Client({ name: `rev-agent-ide-${this.name}-bridge`, version: '1.0.0' }, { capabilities: {} });

    transport.onclose = () => {
      if (this.transport === transport) {
        this.client = null;
        this.transport = null;
        this.mode = null;
        this.cachedTools = null;
      }
    };
    transport.onerror = (err) => {
      this.lastError = err?.message || String(err);
    };

    await client.connect(transport);
    this.client = client;
    this.transport = transport;
    this.mode = 'stdio';
    this.lastError = null;
    return client;
  }

  async connectHttp(url) {
    await this.close();
    const transport = new StreamableHTTPClientTransport(new URL(url));
    const client = new Client({ name: `rev-agent-ide-${this.name}-bridge`, version: '1.0.0' }, { capabilities: {} });

    transport.onclose = () => {
      if (this.transport === transport) {
        this.client = null;
        this.transport = null;
        this.mode = null;
        this.cachedTools = null;
      }
    };
    transport.onerror = (err) => {
      this.lastError = err?.message || String(err);
    };

    await client.connect(transport);
    this.client = client;
    this.transport = transport;
    this.mode = 'http';
    this.lastError = null;
    return client;
  }

  async listTools({ refresh = false } = {}) {
    if (!this.client) throw new Error(`${this.name} MCP bridge is not connected`);
    if (!refresh && this.cachedTools) return this.cachedTools;
    const res = await this.client.listTools();
    this.cachedTools = res.tools || [];
    return this.cachedTools;
  }

  async callTool(toolName, args = {}, { timeoutMs = 450000 } = {}) {
    if (!this.client) throw new Error(`${this.name} MCP bridge is not connected`);
    return this.client.callTool(
      { name: toolName, arguments: args || {} },
      undefined,
      { timeout: timeoutMs }
    );
  }
}

class ReToolsManager {
  constructor() {
    this.dnSpy = new ManagedMcpBridge('dnspy');
    this.rea = new ManagedMcpBridge('rea');
    this._dnSpyConnecting = null;
    this._reaConnecting = null;
    this._jobs = new Map(); // jobId -> { id, kind, target, status, startedAt, finishedAt, result, error, child }
    this._nextJobSeq = 1;
    this._reaChain = Promise.resolve();
  }

  _enqueueRea(fn) {
    const next = this._reaChain.then(fn, fn);
    this._reaChain = next.catch(() => {});
    return next;
  }

  async runManagedReJob(kind, target, runner, { waitMs = 20000 } = {}) {
    const id = `re-job-${this._nextJobSeq++}`;
    const job = {
      id,
      kind,
      target: target || '',
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      result: null,
      error: null,
    };
    this._jobs.set(id, job);
    if (this._jobs.size > 40) {
      for (const [k, v] of this._jobs) {
        if (v.status !== 'running') {
          this._jobs.delete(k);
          if (this._jobs.size <= 30) break;
        }
      }
    }

    const donePromise = Promise.resolve()
      .then(() => runner(job))
      .then((res) => {
        if (job.status === 'running') {
          job.status = 'done';
          job.finishedAt = new Date().toISOString();
          job.result = res;
        }
        return { completed: true, job };
      })
      .catch((err) => {
        if (job.status === 'running') {
          job.status = 'error';
          job.finishedAt = new Date().toISOString();
          job.error = err?.message || String(err);
        }
        return { completed: true, job };
      });

    const cappedWait = Math.min(Math.max(Number(waitMs) || 20000, 500), 28000);
    const raced = await Promise.race([
      donePromise,
      new Promise((resolve) => setTimeout(() => resolve({ completed: false, job }), cappedWait)),
    ]);

    if (raced.completed) {
      if (job.status === 'error') {
        throw new Error(job.error || `${kind} failed`);
      }
      return {
        completed: true,
        job_id: job.id,
        status: job.status,
        result: job.result,
      };
    }

    return {
      completed: false,
      job_id: job.id,
      status: 'running',
      kind: job.kind,
      target: job.target,
      started_at: job.startedAt,
      message: `${kind} is still running in the background (avoided Gemini 60s timeout). Call re_job_status({ job_id: "${job.id}", wait_ms: 15000 }) to poll for completion.`,
    };
  }

  async getJobStatus(jobId, { waitMs = 0 } = {}) {
    if (!jobId) {
      const list = [...this._jobs.values()].map((j) => ({
        job_id: j.id,
        kind: j.kind,
        target: j.target,
        status: j.status,
        started_at: j.startedAt,
        finished_at: j.finishedAt,
        error: j.error,
      }));
      return { count: list.length, jobs: list };
    }

    const job = this._jobs.get(jobId);
    if (!job) throw new Error(`RE job "${jobId}" not found.`);

    const cappedWait = Math.min(Math.max(Number(waitMs) || 0, 0), 25000);
    if (job.status === 'running' && cappedWait > 0) {
      const deadline = Date.now() + cappedWait;
      while (job.status === 'running' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }

    return {
      job_id: job.id,
      kind: job.kind,
      target: job.target,
      status: job.status,
      started_at: job.startedAt,
      finished_at: job.finishedAt,
      error: job.error,
      result: job.status === 'done' ? job.result : null,
    };
  }

  stopJob(jobId) {
    const job = this._jobs.get(jobId);
    if (!job) throw new Error(`RE job "${jobId}" not found.`);
    if (job.child) {
      try {
        job.child.kill();
      } catch {
        /* ignore */
      }
    }
    job.status = 'stopped';
    job.finishedAt = new Date().toISOString();
    return { job_id: job.id, status: job.status };
  }

  getPaths() {
    return discoverRePaths();
  }

  async ensureDnSpyConnected({ mode = 'auto' } = {}) {
    if (this._dnSpyConnecting) {
      return this._dnSpyConnecting;
    }
    const doConnect = async () => {
      const paths = this.getPaths();

      if (mode === 'http') {
        if (this.dnSpy.client && this.dnSpy.mode === 'http') return this.dnSpy;
        const health = await probeHttpJson(`${paths.dnSpyHttpUrl}/health`);
        if (!health.ok) {
          throw new Error(
            `dnSpy GUI MCP HTTP server is not reachable at ${paths.dnSpyHttpUrl}/health. Open dnSpy.exe and enable View -> Options -> MCP Server -> Enable Server, or use mode="headless"/"auto".`
          );
        }
        await this.dnSpy.connectHttp(paths.dnSpyHttpUrl);
        return this.dnSpy;
      }

      if (mode === 'headless') {
        if (this.dnSpy.client && this.dnSpy.mode === 'stdio') return this.dnSpy;
        if (!paths.dnSpyHeadless) {
          throw new Error(
            'dnSpy.Extension.MCP.Headless.exe not found. Configure components.dnspy.dir in config/rev.config.json or set REV_DNSPY_DIR.'
          );
        }
        await this.dnSpy.connectStdio({
          command: paths.dnSpyHeadless,
          args: ['--quiet'],
          cwd: paths.dnSpyDir,
          env: buildReEnv(paths),
        });
        return this.dnSpy;
      }

      if (this.dnSpy.client) {
        if (this.dnSpy.mode === 'http') {
          const health = await probeHttpJson(`${paths.dnSpyHttpUrl}/health`, 800);
          if (health.ok) return this.dnSpy;
          await this.dnSpy.close();
        } else {
          return this.dnSpy;
        }
      }

      const health = await probeHttpJson(`${paths.dnSpyHttpUrl}/health`, 1000);
      if (health.ok) {
        await this.dnSpy.connectHttp(paths.dnSpyHttpUrl);
        return this.dnSpy;
      }

      if (!paths.dnSpyHeadless) {
        throw new Error(
          `Neither dnSpy GUI HTTP (${paths.dnSpyHttpUrl}) nor dnSpy.Extension.MCP.Headless.exe is available.`
        );
      }

      await this.dnSpy.connectStdio({
        command: paths.dnSpyHeadless,
        args: ['--quiet'],
        cwd: paths.dnSpyDir,
        env: buildReEnv(paths),
      });
      return this.dnSpy;
    };

    this._dnSpyConnecting = doConnect().finally(() => {
      this._dnSpyConnecting = null;
    });
    return this._dnSpyConnecting;
  }

  async ensureReaConnected() {
    if (this.rea.client) return this.rea;
    if (this._reaConnecting) return this._reaConnecting;
    const doConnect = async () => {
      const paths = this.getPaths();
      if (!paths.reaEntry) {
        throw new Error('REA (scripts/rea.mjs) not found. Configure components.rea.dir in config/rev.config.json or set REV_REA_DIR.');
      }
      if (!paths.reaBuilt) {
        throw new Error(
          `REA runtime is not built yet in ${paths.reaDir}. Run "npm ci --engine-strict=false && npm run build:cached" inside ${paths.reaDir}.`
        );
      }
      const env = buildReEnv(paths, {
        REA_MCP_INPUT_SCHEMA_PROFILE: process.env.REA_MCP_INPUT_SCHEMA_PROFILE || 'compact',
        REA_MCP_OUTPUT_SCHEMA_PROFILE: process.env.REA_MCP_OUTPUT_SCHEMA_PROFILE || 'compact',
      });
      await this.rea.connectStdio({
        command: process.execPath,
        args: [paths.reaEntry, '--mcp'],
        cwd: paths.reaDir,
        env,
      });
      return this.rea;
    };
    this._reaConnecting = doConnect().finally(() => {
      this._reaConnecting = null;
    });
    return this._reaConnecting;
  }

  async getStatus() {
    const paths = this.getPaths();
    const dnSpyHttpHealth = await probeHttpJson(`${paths.dnSpyHttpUrl}/health`, 1000);
    return {
      java: {
        available: Boolean(paths.javaHome),
        javaHome: paths.javaHome,
      },
      ghidra: {
        available: Boolean(paths.ghidraHeadless),
        ghidraHome: paths.ghidraDir,
        analyzeHeadless: paths.ghidraHeadless,
        ghidraGui: paths.ghidraGui,
        reaGhidraBridgeDir: paths.reaGhidraBridgeDir,
        projectsDir: GHIDRA_PROJECTS_DIR,
        scriptsDir: GHIDRA_SCRIPTS_DIR,
      },
      rea: {
        available: Boolean(paths.reaEntry && paths.reaBuilt),
        reaDir: paths.reaDir,
        entry: paths.reaEntry,
        built: paths.reaBuilt,
        connected: Boolean(this.rea.client),
        mode: this.rea.mode,
        lastError: this.rea.lastError,
      },
      dnspy: {
        available: Boolean(paths.dnSpyHeadless || dnSpyHttpHealth.ok),
        dnSpyDir: paths.dnSpyDir,
        guiExe: paths.dnSpyGui,
        headlessExe: paths.dnSpyHeadless,
        consoleExe: paths.dnSpyConsole,
        httpUrl: paths.dnSpyHttpUrl,
        guiHttpRunning: Boolean(dnSpyHttpHealth.ok),
        guiHttpHealth: dnSpyHttpHealth.ok ? dnSpyHttpHealth.data : null,
        connected: Boolean(this.dnSpy.client),
        connectedMode: this.dnSpy.mode,
        lastError: this.dnSpy.lastError,
      },
    };
  }

  ensureDnSpyGuiMcpEnabled({ host = 'localhost', port = 3000 } = {}) {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const settingsDir = path.join(appData, 'dnSpy');
    const xmlPath = path.join(settingsDir, 'dnSpy.xml');
    const guid = '352907A0-9DF5-4B2B-B47B-95E504CAC301';
    const sectionLine = `  <section _="${guid}" EnableServer="True" Host="${host}" Port="${port}" />`;

    try {
      fs.mkdirSync(settingsDir, { recursive: true });
      if (!fs.existsSync(xmlPath)) {
        const xml = `<?xml version="1.0" encoding="utf-8"?>\n<settings>\n${sectionLine}\n</settings>\n`;
        fs.writeFileSync(xmlPath, xml, 'utf8');
        return { updated: true, created: true, xmlPath };
      }

      const content = fs.readFileSync(xmlPath, 'utf8');
      const sectionRe = new RegExp(`<section\\b[^>]*_="${guid}"[^>]*\\/?>`, 'i');
      let nextContent;
      if (sectionRe.test(content)) {
        nextContent = content.replace(sectionRe, sectionLine.trim());
      } else if (content.includes('</settings>')) {
        nextContent = content.replace('</settings>', `${sectionLine}\n</settings>`);
      } else {
        return { updated: false, reason: 'Unrecognized dnSpy.xml structure', xmlPath };
      }

      if (nextContent !== content) {
        fs.writeFileSync(xmlPath, nextContent, 'utf8');
        return { updated: true, created: false, xmlPath };
      }
      return { updated: false, alreadyEnabled: true, xmlPath };
    } catch (err) {
      return { updated: false, error: err.message, xmlPath };
    }
  }

  launchDnSpyGui(files = [], { enableMcpServer = true } = {}) {
    const paths = this.getPaths();
    if (!paths.dnSpyGui) {
      throw new Error('dnSpy.exe not found. Set REV_DNSPY_DIR or place the component in components/dnspy.');
    }
    const mcpConfigResult = enableMcpServer ? this.ensureDnSpyGuiMcpEnabled() : null;
    const args = (files || []).map((f) => path.resolve(f));
    const child = spawn(paths.dnSpyGui, args, {
      cwd: paths.dnSpyDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      env: buildReEnv(paths),
    });
    child.unref();
    return {
      launched: true,
      pid: child.pid,
      exe: paths.dnSpyGui,
      files: args,
      mcpAutoEnable: mcpConfigResult,
      mcpHttpUrl: paths.dnSpyHttpUrl,
    };
  }

  async closeAll() {
    await Promise.allSettled([this.dnSpy.close(), this.rea.close()]);
  }

  async reconnect({ target = 'all', dnspyMode = 'auto' } = {}) {
    const results = {};
    if (target === 'dnspy' || target === 'all') {
      await this.dnSpy.close();
      const d = await this.ensureDnSpyConnected({ mode: dnspyMode });
      const tools = await d.listTools({ refresh: true });
      results.dnspy = { connected: true, mode: d.mode, toolCount: tools.length };
    }
    if (target === 'rea' || target === 'all') {
      await this.rea.close();
      const r = await this.ensureReaConnected();
      const tools = await r.listTools({ refresh: true });
      results.rea = { connected: true, mode: r.mode, toolCount: tools.length };
    }
    return results;
  }

  async dnspyInspectAssembly({ paths = [], nameFilter, recursive = false, pattern = '*.dll', mode = 'auto' } = {}) {
    const bridge = await this.ensureDnSpyConnected({ mode });
    let openResult = null;
    if (Array.isArray(paths) && paths.length > 0) {
      openResult = await bridge.callTool('open_files', {
        paths: paths.map((p) => path.resolve(p)),
        recursive,
        pattern,
      });
    }
    const listArgs = nameFilter ? { name_filter: nameFilter } : {};
    const assembliesResult = await bridge.callTool('list_assemblies', listArgs);
    return {
      mode: bridge.mode,
      openResult,
      assembliesResult,
    };
  }

  async dnspySearch({ kind = 'types', query, assemblyName, kinds, namesOnly = false, pageSize = 30, paths = [], mode = 'auto' } = {}) {
    const bridge = await this.ensureDnSpyConnected({ mode });
    if (Array.isArray(paths) && paths.length > 0) {
      await bridge.callTool('open_files', { paths: paths.map((p) => path.resolve(p)) });
    }
    const toolMap = {
      types: 'search_types',
      members: 'search_members',
      strings: 'search_string_literals',
    };
    const toolName = toolMap[kind] || 'search_types';
    const args = { query };
    if (assemblyName) args.assembly_name = assemblyName;
    if (pageSize) args.page_size = pageSize;
    if (kind !== 'strings') args.names_only = Boolean(namesOnly);
    if (kind === 'members' && Array.isArray(kinds) && kinds.length > 0) args.kinds = kinds;
    const result = await bridge.callTool(toolName, args);
    return { mode: bridge.mode, tool: toolName, result };
  }

  async dnspyDecompile({ assemblyName, typeFullName, methodName, methodToken, parameterTypes, il = false, includeStateMachine = true, paths = [], mode = 'auto' } = {}) {
    const bridge = await this.ensureDnSpyConnected({ mode });
    if (Array.isArray(paths) && paths.length > 0) {
      await bridge.callTool('open_files', { paths: paths.map((p) => path.resolve(p)) });
    }
    let toolName;
    let args;
    if (methodName) {
      toolName = il ? 'get_method_il' : 'decompile_method';
      args = {
        assembly_name: assemblyName,
        type_full_name: typeFullName,
        method_name: methodName,
      };
      if (methodToken !== undefined && methodToken !== null && methodToken !== '') args.method_token = methodToken;
      if (Array.isArray(parameterTypes) && parameterTypes.length > 0) args.parameter_types = parameterTypes;
      if (!il) args.include_state_machine = Boolean(includeStateMachine);
    } else {
      toolName = 'decompile_type';
      args = {
        assembly_name: assemblyName,
        type_full_name: typeFullName,
      };
    }
    const result = await bridge.callTool(toolName, args);
    return { mode: bridge.mode, tool: toolName, result };
  }

  async reaAnalyzeBinary({
    binaryPath,
    providerId,
    format,
    architecture,
    entryPoint,
    snapshotPath,
    includeOverview = true,
    timeoutMs = 450000,
  } = {}) {
    return this._enqueueRea(async () => {
      const bridge = await this.ensureReaConnected();
      const openArgs = { path: path.resolve(binaryPath) };
      if (providerId) openArgs.provider_id = providerId;
      if (format) openArgs.format = format;
      if (architecture) openArgs.architecture = architecture;
      if (entryPoint) openArgs.entry_point = entryPoint;
      if (snapshotPath) openArgs.snapshot_path = path.resolve(snapshotPath);

      const openResult = await bridge.callTool('open_binary', openArgs, { timeoutMs });
      let overviewResult = null;
      if (includeOverview && !openResult?.isError) {
        try {
          overviewResult = await bridge.callTool('binary_overview', {}, { timeoutMs });
        } catch (err) {
          overviewResult = { error: err.message };
        }
      }
      return { openResult, overviewResult };
    });
  }

  async reaAnalyzeJsApp({ inputPath, sourcePaths, detail, timeoutMs = 300000 } = {}) {
    return this._enqueueRea(async () => {
      const bridge = await this.ensureReaConnected();
      const args = { input_path: path.resolve(inputPath) };
      if (Array.isArray(sourcePaths) && sourcePaths.length > 0) args.source_paths = sourcePaths;
      if (detail) args.detail = detail;
      return bridge.callTool('analyze_javascript_application', args, { timeoutMs });
    });
  }

  launchGhidraGui() {
    const paths = this.getPaths();
    if (!paths.ghidraGui) {
      throw new Error('ghidraRun.bat not found. Set REV_GHIDRA_HOME or place the component in components/ghidra.');
    }
    if (!paths.javaHome) {
      throw new Error('Java JDK (21+) not found. Set JAVA_HOME or REV_JAVA_HOME.');
    }
    const child = spawn('cmd.exe', ['/d', '/c', paths.ghidraGui], {
      cwd: paths.ghidraDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      env: buildReEnv(paths),
    });
    child.unref();
    return {
      launched: true,
      pid: child.pid,
      exe: paths.ghidraGui,
      javaHome: paths.javaHome,
    };
  }

  runReaCli(args = [], { cwd, timeoutMs = 120000 } = {}) {
    const paths = this.getPaths();
    if (!paths.reaEntry || !paths.reaBuilt) {
      throw new Error(`REA CLI is not built or missing in ${paths.reaDir || 'unknown directory'}.`);
    }
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [paths.reaEntry, ...args], {
        cwd: cwd || paths.reaDir,
        windowsHide: true,
        env: buildReEnv(paths),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const cap = (cur, chunk) => {
        const s = cur + chunk.toString('utf8');
        return s.length > 300000 ? s.slice(-300000) : s;
      };
      child.stdout.on('data', (d) => (stdout = cap(stdout, d)));
      child.stderr.on('data', (d) => (stderr = cap(stderr, d)));
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        reject(new Error(`REA CLI timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code, stdout, stderr, args });
      });
    });
  }

  ensureQuickSummaryScript() {
    fs.mkdirSync(GHIDRA_SCRIPTS_DIR, { recursive: true });
    const scriptFile = path.join(GHIDRA_SCRIPTS_DIR, 'RevQuickSummary.java');
    const source = `// Quick structured JSON summary for REV Agent IDE
//@category REV

import ghidra.app.decompiler.DecompInterface;
import ghidra.app.decompiler.DecompileResults;
import ghidra.app.script.GhidraScript;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.FunctionIterator;
import ghidra.program.model.mem.MemoryBlock;
import ghidra.program.model.symbol.Symbol;
import ghidra.program.model.symbol.SymbolIterator;
import ghidra.program.model.symbol.SymbolTable;
import java.io.FileWriter;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

public class RevQuickSummary extends GhidraScript {
    private static String esc(String s) {
        if (s == null) return "";
        return s.replace("\\\\", "\\\\\\\\")
                .replace("\\"", "\\\\\\"")
                .replace("\\r", "\\\\r")
                .replace("\\n", "\\\\n")
                .replace("\\t", "\\\\t");
    }

    @Override
    protected void run() throws Exception {
        String[] args = getScriptArgs();
        String outPath = args.length > 0 ? args[0] : "rev-ghidra-summary.json";
        int maxFuncs = args.length > 1 ? Integer.parseInt(args[1]) : 120;
        String decompileTarget = args.length > 2 ? args[2] : "";

        StringBuilder sb = new StringBuilder();
        sb.append("{\\n");
        sb.append("  \\"name\\": \\"").append(esc(currentProgram.getName())).append("\\",\\n");
        sb.append("  \\"executablePath\\": \\"").append(esc(currentProgram.getExecutablePath())).append("\\",\\n");
        sb.append("  \\"format\\": \\"").append(esc(currentProgram.getExecutableFormat())).append("\\",\\n");
        sb.append("  \\"language\\": \\"").append(esc(currentProgram.getLanguageID().getIdAsString())).append("\\",\\n");
        sb.append("  \\"compiler\\": \\"").append(esc(currentProgram.getCompilerSpec().getCompilerSpecID().getIdAsString())).append("\\",\\n");
        sb.append("  \\"imageBase\\": \\"").append(esc(currentProgram.getImageBase().toString())).append("\\",\\n");

        sb.append("  \\"memoryBlocks\\": [");
        MemoryBlock[] blocks = currentProgram.getMemory().getBlocks();
        for (int i = 0; i < blocks.length; i++) {
            MemoryBlock b = blocks[i];
            if (i > 0) sb.append(",");
            sb.append("{\\"name\\":\\"").append(esc(b.getName()))
              .append("\\",\\"start\\":\\"").append(esc(b.getStart().toString()))
              .append("\\",\\"size\\":").append(b.getSize())
              .append(",\\"r\\":").append(b.isRead())
              .append(",\\"w\\":").append(b.isWrite())
              .append(",\\"x\\":").append(b.isExecute()).append("}");
        }
        sb.append("],\\n");

        SymbolTable st = currentProgram.getSymbolTable();
        List<String> imports = new ArrayList<>();
        SymbolIterator extIt = st.getExternalSymbols();
        while (extIt.hasNext() && imports.size() < 200) {
            Symbol sym = extIt.next();
            imports.add(sym.getName(true));
        }
        sb.append("  \\"imports\\": [");
        for (int i = 0; i < imports.size(); i++) {
            if (i > 0) sb.append(",");
            sb.append("\\"").append(esc(imports.get(i))).append("\\"");
        }
        sb.append("],\\n");

        List<Function> funcs = new ArrayList<>();
        FunctionIterator fit = currentProgram.getFunctionManager().getFunctions(true);
        int totalFuncs = 0;
        Function matchedFunc = null;
        while (fit.hasNext()) {
            Function f = fit.next();
            totalFuncs++;
            if (funcs.size() < maxFuncs) funcs.add(f);
            if (!decompileTarget.isEmpty() && matchedFunc == null) {
                if (f.getName().equalsIgnoreCase(decompileTarget) || f.getEntryPoint().toString().equalsIgnoreCase(decompileTarget)) {
                    matchedFunc = f;
                }
            }
        }
        sb.append("  \\"totalFunctions\\": ").append(totalFuncs).append(",\\n");
        sb.append("  \\"functions\\": [");
        for (int i = 0; i < funcs.size(); i++) {
            Function f = funcs.get(i);
            if (i > 0) sb.append(",");
            sb.append("{\\"name\\":\\"").append(esc(f.getName()))
              .append("\\",\\"entry\\":\\"").append(esc(f.getEntryPoint().toString()))
              .append("\\",\\"size\\":").append(f.getBody().getNumAddresses())
              .append(",\\"signature\\":\\"").append(esc(f.getPrototypeString(false, false))).append("\\"}");
        }
        sb.append("]");

        if (matchedFunc != null) {
            DecompInterface ifc = new DecompInterface();
            ifc.openProgram(currentProgram);
            DecompileResults res = ifc.decompileFunction(matchedFunc, 30, monitor);
            String cCode = (res != null && res.getDecompiledFunction() != null) ? res.getDecompiledFunction().getC() : "";
            ifc.dispose();
            sb.append(",\\n  \\"decompiled\\": {\\"name\\":\\"").append(esc(matchedFunc.getName()))
              .append("\\",\\"entry\\":\\"").append(esc(matchedFunc.getEntryPoint().toString()))
              .append("\\",\\"c\\":\\"").append(esc(cCode)).append("\\"}");
        }

        sb.append("\\n}\\n");
        try (FileWriter fw = new FileWriter(outPath, StandardCharsets.UTF_8)) {
            fw.write(sb.toString());
        }
        println("REV_QUICK_SUMMARY_WRITTEN=" + outPath);
    }
}
`;
    fs.writeFileSync(scriptFile, source, 'utf8');
    return scriptFile;
  }

  runGhidraHeadless({
    binaryPath,
    projectDir = GHIDRA_PROJECTS_DIR,
    projectName = 'rev_workspace',
    processProgram,
    postScript,
    postScriptArgs = [],
    preScript,
    preScriptArgs = [],
    scriptPaths = [],
    processor,
    overwrite = false,
    readOnly = false,
    noAnalysis = false,
    timeoutMs = 180000,
  }) {
    const paths = this.getPaths();
    if (!paths.ghidraHeadless) {
      throw new Error('Ghidra analyzeHeadless.bat not found. Set REV_GHIDRA_HOME or place the component in components/ghidra.');
    }
    if (!paths.javaHome) {
      throw new Error('Java JDK (21+) not found. Set JAVA_HOME or REV_JAVA_HOME.');
    }

    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(GHIDRA_SCRIPTS_DIR, { recursive: true });

    const args = [projectDir, projectName];
    if (binaryPath) {
      args.push('-import', path.resolve(binaryPath));
      if (overwrite) args.push('-overwrite');
    } else if (processProgram) {
      args.push('-process', processProgram);
    }
    if (readOnly) args.push('-readOnly');
    if (noAnalysis) args.push('-noanalysis');
    if (processor) args.push('-processor', processor);

    const allScriptPaths = [
      GHIDRA_SCRIPTS_DIR,
      ...(scriptPaths || []),
    ].filter(Boolean);
    // Pass each directory via its own -scriptPath flag instead of joining with ';',
    // because Windows cmd.exe splits unquoted ';' as an argument delimiter in .bat files.
    for (const sp of allScriptPaths) {
      args.push('-scriptPath', sp);
    }

    if (preScript) {
      args.push('-preScript', preScript, ...(preScriptArgs || []).map(String));
    }
    if (postScript) {
      args.push('-postScript', postScript, ...(postScriptArgs || []).map(String));
    }

    return new Promise((resolve, reject) => {
      const cmd = process.platform === 'win32' ? 'cmd.exe' : paths.ghidraHeadless;
      const cmdArgs = process.platform === 'win32' ? ['/d', '/c', paths.ghidraHeadless, ...args] : args;
      const child = spawn(cmd, cmdArgs, {
        cwd: paths.ghidraDir,
        windowsHide: true,
        env: buildReEnv(paths),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const cap = (cur, chunk) => {
        const s = cur + chunk.toString('utf8');
        return s.length > 300000 ? s.slice(-300000) : s;
      };
      child.stdout.on('data', (d) => (stdout = cap(stdout, d)));
      child.stderr.on('data', (d) => (stderr = cap(stderr, d)));

      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        reject(new Error(`Ghidra headless timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({
          exitCode: code,
          projectDir,
          projectName,
          stdout: stdout.slice(-24000),
          stderr: stderr.slice(-12000),
        });
      });
    });
  }

  async ghidraQuickAnalyze({
    binaryPath,
    projectDir = GHIDRA_PROJECTS_DIR,
    projectName = 'rev_quick',
    maxFunctions = 120,
    decompileFunction = '',
    overwrite = true,
    force = false,
    timeoutMs = 180000,
  }) {
    const resolved = binaryPath ? path.resolve(binaryPath) : '';
    if (!resolved || !fs.existsSync(resolved)) {
      throw new Error(`Binary not found: ${binaryPath}`);
    }
    const crypto = require('crypto');
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(resolved)).digest('hex');
    const cacheDir = path.join(path.dirname(GHIDRA_PROJECTS_DIR), 'ghidra-cache');
    const safeFn = String(decompileFunction || 'none').replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 48);
    const cacheFile = path.join(cacheDir, `${sha256}-${maxFunctions}-${safeFn}.json`);
    if (!force && fs.existsSync(cacheFile)) {
      try {
        const cachedSummary = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        return {
          ok: true,
          cached: true,
          sha256,
          exitCode: 0,
          summary: cachedSummary,
          stderrTail: '',
        };
      } catch {
        /* stale cache, re-run */
      }
    }
    this.ensureQuickSummaryScript();
    const outFile = path.join(GHIDRA_PROJECTS_DIR, `summary-${Date.now()}.json`);
    const postArgs = [outFile, String(maxFunctions)];
    if (decompileFunction) postArgs.push(String(decompileFunction));

    const run = await this.runGhidraHeadless({
      binaryPath: resolved,
      projectDir,
      projectName,
      postScript: 'RevQuickSummary.java',
      postScriptArgs: postArgs,
      overwrite,
      timeoutMs,
    });

    let summary = null;
    if (fs.existsSync(outFile)) {
      try {
        summary = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      } catch (err) {
        summary = { parseError: err.message, raw: fs.readFileSync(outFile, 'utf8').slice(0, 8000) };
      }
      try {
        fs.unlinkSync(outFile);
      } catch {
        /* ignore */
      }
    }

    const ok = run.exitCode === 0 && Boolean(summary);
    if (ok && summary && !summary.parseError) {
      try {
        fs.mkdirSync(cacheDir, { recursive: true });
        fs.writeFileSync(cacheFile, JSON.stringify(summary), 'utf8');
      } catch {
        /* ignore cache write error */
      }
    }

    return {
      ok,
      cached: false,
      sha256,
      exitCode: run.exitCode,
      summary,
      stderrTail: run.stderr.slice(-2000),
    };
  }
}

const reToolsManager = new ReToolsManager();

module.exports = {
  reToolsManager,
  ReToolsManager,
  discoverRePaths,
  buildReEnv,
};
